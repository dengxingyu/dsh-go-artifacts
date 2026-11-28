#!/usr/bin/env node
// 一键发布 dsh-go-artifacts：建仓库 → 推代码 → 打 topic → 发 Release（可选 npm）→ 向 awesome-dsh-plugin 提条目 PR。
//
// 用法（先导出 token，其余都可省略）：
//   export GH_TOKEN=ghp_xxx                 # 需要 repo + workflow 权限（classic）或 Contents/Administration 写权限（fine-grained）
//   node scripts/publish.mjs                # 全流程
//   node scripts/publish.mjs --step repo    # 只建仓库并推代码
//   node scripts/publish.mjs --step release # 只发 Release（顺便生成 tarball）
//   node scripts/publish.mjs --step pr      # 只提条目 PR
//   node scripts/publish.mjs --npm          # 额外 npm publish（需要 NPM_TOKEN）
//
// 可选环境变量：
//   GH_OWNER   目标账号/组织，缺省取 token 自己的登录名
//   REPO_NAME  仓库名，缺省 dsh-go-artifacts
//   RELEASE_TAG 缺省 v0.1.0
//   DRY_RUN=1  只打印将要做的请求，不发
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_DIR = resolve(HERE, '..')
const LIST_REPO = 'awesome-dsh-plugin/awesome-dsh-plugin'
const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const TOKEN_FILE = join(HOME, 'github-token')
/** token 优先级：环境变量 > node scripts/login.mjs 存下的文件。 */
const readToken = () => {
  const fromEnv = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv.trim()
  try {
    const saved = readFileSync(TOKEN_FILE, 'utf8').trim()
    return saved === '' ? undefined : saved
  } catch {
    return undefined
  }
}
const TOKEN = readToken()
const DRY = process.env.DRY_RUN === '1'
const REPO_NAME = process.env.REPO_NAME ?? 'dsh-go-artifacts'
const TAG = process.env.RELEASE_TAG ?? 'v0.1.0'
const PKG = JSON.parse(readFileSync(join(REPO_DIR, 'package.json'), 'utf8'))

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i === -1 ? null : process.argv[i + 1]
}
const STEP = arg('--step') ?? 'all'
const WANT_NPM = process.argv.includes('--npm')

if (TOKEN === undefined) {
  console.error('还没登录。先跑：node scripts/login.mjs（手机浏览器里输一个 8 位码即可）')
  console.error('或者 export GH_TOKEN=ghp_xxx 再跑本脚本。')
  process.exit(1)
}

const RETRIES = Number(process.env.GH_RETRIES ?? 5)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const api = async (method, path, body, { raw = false, headers = {} } = {}) => {
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`
  if (DRY) {
    console.log(`[dry] ${method} ${url}`)
    return undefined
  }
  let last
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      return await apiOnce(method, url, body, { raw, headers })
    } catch (error) {
      last = error
      // 只在网络层失败时重试；4xx 直接抛给调用方。
      if (!/fetch failed|CONNECT_TIMEOUT|ECONNRESET|EAI_AGAIN|UND_ERR|aborted/i.test(error.message)) throw error
      console.error(`  网络第 ${attempt + 1}/${RETRIES} 次失败，重试……`)
      await sleep(1000 * (attempt + 1))
    }
  }
  throw last
}

const apiOnce = async (method, url, body, { raw = false, headers = {} } = {}) => {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(60_000),
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-go-artifacts-publish',
      ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status}\n${text.slice(0, 800)}`)
  return text === '' ? undefined : JSON.parse(text)
}

const AUTH_HEADER = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`

/** 带 token 的一次性 git 调用：token 只在进程参数里，不写进仓库配置。 */
const authArgs = (sub, rest) => ['-c', `http.extraheader=${AUTH_HEADER}`, sub, ...rest]
const gitPush = (cwd, args) => {
  const attempts = Number(process.env.GH_RETRIES ?? 5)
  for (let i = 0; i < attempts; i += 1) {
    try {
      execFileSync('git', authArgs(args[0], args.slice(1)), { cwd, stdio: 'inherit' })
      return
    } catch (error) {
      if (i === attempts - 1) throw error
      console.error(`  git ${args[0]} 第 ${i + 1}/${attempts} 次失败，重试……`)
      execFileSync('sleep', [String(i + 2)])
    }
  }
}

const git = (args, cwd = REPO_DIR) => execFileSync('git', args, { cwd, stdio: 'inherit' })

/** token 属于谁。 */
const whoami = async () => {
  if (process.env.GH_OWNER) return process.env.GH_OWNER
  const me = await api('GET', '/user')
  return me?.login ?? (() => { throw new Error('拿不到登录名，请设置 GH_OWNER') })()
}

/** 1. 建仓库（已存在就跳过）+ 推到 main。 */
const stepRepo = async (owner) => {
  const repo = `${owner}/${REPO_NAME}`
  try {
    await api('GET', `/repos/${repo}`)
    console.log(`仓库已存在：${repo}`)
  } catch {
    await api('POST', owner === (await whoami()) ? '/user/repos' : `/orgs/${owner}/repos`, {
      name: REPO_NAME,
      description: PKG.description,
      homepage: `https://github.com/${repo}`,
      private: false,
      has_issues: true,
      has_wiki: false,
    })
    console.log(`已建仓库：${repo}`)
  }

  if (DRY) {
    console.log(`[dry] 将写入 data/plugins 的仓库地址：${repo}`)
    return
  }

  // 作者的 GitHub 用户名写进 package.json 与 README，别把占位符推上去。
  const fill = (file) => {
    const p = join(REPO_DIR, file)
    const before = readFileSync(p, 'utf8')
    const after = before.replaceAll('[GITHUB_OWNER]', owner)
    if (after !== before) {
      writeFileSync(p, after)
      console.log(`已替换占位符：${file}`)
    }
  }
  for (const f of ['package.json', 'README.md', 'README.en.md', 'LICENSE']) fill(f)


  git(['add', '-A'])
  try {
    git(['-c', 'user.name=' + owner, '-c', 'user.email=' + `${owner}@users.noreply.github.com`, 'commit', '-m', `${PKG.name} ${PKG.version}: publish`])
  } catch {
    console.log('没有新改动需要提交')
  }
  // remote 只存干净 URL，token 走一次性 http.extraheader，不落进 .git/config。
  const cleanRemote = `https://github.com/${repo}.git`
  const remotes = execFileSync('git', ['remote'], { cwd: REPO_DIR, encoding: 'utf8' }).split('\n')
  if (remotes.includes('origin')) git(['remote', 'set-url', 'origin', cleanRemote])
  else git(['remote', 'add', 'origin', cleanRemote])
  gitPush(REPO_DIR, ['push', '-u', 'origin', 'HEAD:main', '--force'])
  console.log(`已推送：https://github.com/${repo}`)

  // 2. dsh-plugin topic（收录要求）。
  await api('PUT', `/repos/${repo}/topics`, { names: ['dsh', 'dsh-plugin', 'dsh-go', 'deepseek-harness'] })
  console.log('已加 topic：dsh-plugin')
}

/** 3. Release 附件：资产名不带版本号，latest/download 永不过期。 */
const stepRelease = async (owner) => {
  const repo = `${owner}/${REPO_NAME}`
  const distDir = join(REPO_DIR, '..', 'dist')
  execFileSync('mkdir', ['-p', distDir])
  const out = execFileSync('npm', ['pack', '--pack-destination', distDir, '--silent'], { cwd: REPO_DIR, encoding: 'utf8' }).trim()
  const tgz = join(distDir, out.split('\n').pop())
  let release
  try {
    release = await api('GET', `/repos/${repo}/releases/tags/${TAG}`)
    console.log(`Release ${TAG} 已存在`)
  } catch {
    release = await api('POST', `/repos/${repo}/releases`, {
      tag_name: TAG,
      name: `${PKG.name} ${PKG.version}`,
      body: `预构建包：\`dsh plugin --profile web add github:${repo}\` 或直接装附件。`,
      draft: false,
      prerelease: false,
    })
    console.log(`已发 Release：${TAG}`)
  }
  if (DRY) return console.log('[dry] 跳过附件上传')
  // 重发版时同名附件会 already_exists：先删掉旧的再传，资产名保持不带版本。
  for (const asset of release.assets ?? []) {
    if (asset.name === `${REPO_NAME}.tgz`) {
      await api('DELETE', `/repos/${repo}/releases/assets/${asset.id}`)
      console.log(`已删旧附件：${asset.name}`)
    }
  }
  await api('POST', `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${REPO_NAME}.tgz`, readFileSync(tgz), {
    raw: true,
    headers: { 'content-type': 'application/gzip' },
  })
  console.log(`附件：https://github.com/${repo}/releases/latest/download/${REPO_NAME}.tgz`)
}

/** 4. 条目 PR：fork 列表仓库 → 加一个 yml → 开 PR。 */
const stepPr = async (owner) => {
  const repo = `${owner}/${REPO_NAME}`
  const slug = `${owner}__${REPO_NAME}`
  const entry = {
    url: `https://github.com/${repo}`,
    name: repo,
    category: 'tools',
    description: {
      en: 'Chat artifacts panel for the dsh-go native phone UI: intermediate files in the workspace grouped by the conversation that produced them, multi-select and batch delete, and a confirmed clean-up of the current scope. Session logs are read locally to attribute a file to a chat; deletion is limited to regular files inside the workspace root and refuses symlinks and escaping paths.',
      zh: '给 dsh-go 手机原生界面的「对话产物」面板：把工作区里的中间文件按产出它的对话归类，可多选批量删除，也能确认后清空当前范围。归属靠本机会话日志比对，删除只限工作区根目录内的普通文件，符号链接与越界路径一律拒绝。',
    },
    icon: `https://raw.githubusercontent.com/${repo}/main/assets/icon-180.png`,
    tarball: `https://github.com/${repo}/releases/latest/download/${REPO_NAME}.tgz`,
  }
  const yaml = [
    `url: '${entry.url}'`,
    `name: '${entry.name}'`,
    `category: ${entry.category}`,
    'description:',
    `  en: '${entry.description.en.replaceAll("'", "''")}'`,
    `  zh: '${entry.description.zh.replaceAll("'", "''")}'`,
    `icon: '${entry.icon}'`,
    `tarball: '${entry.tarball}'`,
    '',
  ].join('\n')

  if (DRY) {
    console.log(`[dry] PR 内容 data/plugins/${slug}.yml\n${yaml}`)
    return
  }

  await api('POST', `/repos/${LIST_REPO}/forks`)
  // fork 不是瞬间可用，等它出现。
  for (let i = 0; i < 30; i += 1) {
    try {
      await api('GET', `/repos/${owner}/${LIST_REPO.split('/')[1]}`)
      break
    } catch {
      await new Promise((r) => setTimeout(r, 3000))
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), 'awesome-'))
  try {
    const forkUrl = `https://github.com/${owner}/${LIST_REPO.split('/')[1]}.git`
    execFileSync('git', authArgs('clone', ['--depth', '1', forkUrl, tmp]), { stdio: 'inherit' })
    execFileSync('git', ['checkout', '-b', `entry/${REPO_NAME}`], { cwd: tmp, stdio: 'inherit' })
    execFileSync('mkdir', ['-p', join(tmp, 'data', 'plugins')])
    writeFileSync(join(tmp, 'data', 'plugins', `${slug}.yml`), yaml)

    const body = [
      `- [x] Added **one file** at \`data/plugins/${slug}.yml\` — that single file is the whole submission.`,
      `- [x] \`package.json\` declares \`dsh.bundle\` (\`${PKG.dsh.bundle.patch}\`) — and \`dshGo\` for the native phone UI.`,
      '- [x] The repo has the `dsh-plugin` topic.',
      `- [x] \`category: tools\` — it lists and cleans workspace files.`,
      `- [x] Description states what the plugin does: one panel, four actions, no superlatives.`,
      `- [x] Release tarball \`${REPO_NAME}.tgz\` is attached, asset name version-free so \`latest/download/\` does not rot.`,
      '',
      `Preview: \`dsh plugin --profile web add github:${repo}\` then chat detail → Plugins → 对话产物.`,
    ].join('\n')
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'inherit' })
    execFileSync('git', ['-c', 'user.name=' + owner, '-c', 'user.email=' + `${owner}@users.noreply.github.com`, 'commit', '-m', `Add ${repo}`], { cwd: tmp, stdio: 'inherit' })
    gitPush(tmp, ['push', 'origin', `HEAD:entry/${REPO_NAME}`])

    const pr = await api('POST', `/repos/${LIST_REPO}/pulls`, {
      title: `Add ${repo}`,
      head: `${owner}:entry/${REPO_NAME}`,
      base: 'main',
      body,
      maintainer_can_modify: true,
    })
    console.log(`PR：${pr.html_url}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const owner = await whoami()
console.log(`账号：${owner}，仓库：${owner}/${REPO_NAME}，步骤：${STEP}`)
if (STEP === 'all' || STEP === 'repo') await stepRepo(owner)
if (STEP === 'all' || STEP === 'release') await stepRelease(owner)
if (STEP === 'npm' || (STEP === 'all' && WANT_NPM)) {
  execFileSync('npm', ['publish', '--access', 'public'], { cwd: REPO_DIR, stdio: 'inherit' })
}
if (STEP === 'all' || STEP === 'pr') await stepPr(owner)
console.log('完成。CI 会核 dsh.bundle / 仓库年龄（满 1 天）/ awesome-lint；仓库刚建时年龄那一项要等，gate 会自己重跑。')
