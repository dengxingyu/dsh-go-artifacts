#!/usr/bin/env node
// GitHub 设备码登录：在手机浏览器里输一个 8 位码即可，拿到的 token 存到 ~/.dsh/github-token（600）。
//
//   node scripts/login.mjs            # 起登录，打印码，然后等待你在浏览器里确认
//   node scripts/login.mjs --status   # 只看现在存了什么 token、属于谁、有没有过期
//   node scripts/login.mjs --logout   # 删掉存下来的 token
//
// 走的是 GitHub OAuth Device Flow（RFC 8628），scope = repo read:org。
// token 只写本机文件，不打印完整值，不进 git 配置。
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const TOKEN_FILE = join(HOME, 'github-token')
// gh CLI 的公开 client id，支持 device flow；只用来换 user token，不涉及任何第三方服务。
const CLIENT_ID = process.env.GH_CLIENT_ID ?? '178c6fc778ccc68e1d6a'
const SCOPE = process.env.GH_SCOPE ?? 'repo read:org'

const argv = process.argv.slice(2)

/** 本机网络会瞬断（UND_ERR_CONNECT_TIMEOUT / 连接被 abort），所以每个请求都重试几次。 */
const RETRIES = Number(process.env.GH_RETRIES ?? 6)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const request = async (url, init = {}) => {
  let last
  for (let i = 0; i < RETRIES; i += 1) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
      return res
    } catch (error) {
      last = error
      const code = error?.cause?.code ?? error?.code ?? error?.name
      console.error(`  网络第 ${i + 1}/${RETRIES} 次失败（${code}），重试……`)
      await sleep(1000 * (i + 1))
    }
  }
  throw last
}

const readToken = () => {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim()
  return undefined
}

const apiGet = async (path) => {
  const token = readToken()
  if (token === undefined) throw new Error('还没有登录')
  const res = await request(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'dsh-go-artifacts-login' },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 200)}`)
  return JSON.parse(text)
}

if (argv.includes('--logout')) {
  if (existsSync(TOKEN_FILE)) {
    unlinkSync(TOKEN_FILE)
    console.log(`已删除 ${TOKEN_FILE}`)
  } else console.log('本来就没有存 token')
  process.exit(0)
}

if (argv.includes('--status')) {
  const token = readToken()
  if (token === undefined) {
    console.log('未登录：没有 GH_TOKEN，也没有 ~/.dsh/github-token')
    process.exit(1)
  }
  try {
    const me = await apiGet('/user')
    const scopes = await request('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'dsh-go-artifacts-login' },
    }).then((r) => r.headers.get('x-oauth-scopes'))
    console.log(`已登录：${me.login}${me.name ? ` (${me.name})` : ''}`)
    console.log(`scope：${scopes === null ? 'fine-grained / 未报告' : scopes || '（空）'}`)
    console.log(`来源：${process.env.GH_TOKEN ? 'GH_TOKEN 环境变量' : process.env.GITHUB_TOKEN ? 'GITHUB_TOKEN 环境变量' : TOKEN_FILE}`)
    process.exit(0)
  } catch (error) {
    console.log(`token 不可用：${error.message}`)
    process.exit(1)
  }
}

// ---- device flow ----
const post = async (url, body) => {
  const res = await request(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'dsh-go-artifacts-login' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${url} → ${res.status} ${text.slice(0, 300)}`)
  }
}

const start = await post('https://github.com/login/device/code', { client_id: CLIENT_ID, scope: SCOPE })
if (start.error) {
  console.error(`起不来：${start.error_description ?? start.error}`)
  process.exit(1)
}

console.log('在浏览器里打开：', start.verification_uri)
console.log('输入这个码：', start.user_code)
console.log(`（${Math.round(start.expires_in / 60)} 分钟内有效；登录页会问你要不要授权 scopes: ${SCOPE}，点同意）`)
console.log('等着你确认……')

let interval = (start.interval ?? 5) * 1000
const deadline = Date.now() + start.expires_in * 1000

for (;;) {
  if (Date.now() > deadline) {
    console.error('码过期了，重新跑一次 node scripts/login.mjs')
    process.exit(1)
  }
  await new Promise((r) => setTimeout(r, interval))
  const poll = await post('https://github.com/login/oauth/access_token', {
    client_id: CLIENT_ID,
    device_code: start.device_code,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })

  if (poll.access_token) {
    writeFileSync(TOKEN_FILE, `${poll.access_token}\n`, { mode: 0o600 })
    chmodSync(TOKEN_FILE, 0o600)
    const me = await apiGet('/user')
    console.log(`登录成功：${me.login}`)
    console.log(`token 已存到 ${TOKEN_FILE}（600）`)
    console.log('下一步：node scripts/publish.mjs')
    process.exit(0)
  }

  if (poll.error === 'authorization_pending') continue
  if (poll.error === 'slow_down') {
    interval += 5000
    continue
  }
  console.error(`登录失败：${poll.error_description ?? poll.error}`)
  process.exit(1)
}
