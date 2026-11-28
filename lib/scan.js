// 扫描工作区里的「对话中间产物」：截图、工具生成的临时图、缓存文件。
//
// 只做纯函数：找候选文件、算占用、删文件（路径必须留在工作区根内）。
// 不碰源码、配置和用户交付物；判定规则故意保守，宁可少列也不要误删。
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** 一屏最多列这么多条。 */
export const LIST_LIMIT = 50
/** 扫描最多下探这么多层。 */
const MAX_DEPTH = 6
/** 最多扫这么多文件，防止大工作区卡住引擎。 */
const MAX_FILES = 800
/** 超过这个大小不当中间产物列出来。 */
const MAX_BYTES = 64 * 1024 * 1024

/** 不进去的目录：工具链、依赖、版本库。 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'site-packages',
  '.dsh-vision-toolkit', '.gradle', '.idea', '.vscode', '.pnpm-store',
])

/** 算作中间产物的扩展名。 */
const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.svg', '.heic', '.avif'])
const TEMP_EXT = new Set(['.tmp', '.temp', '.log', '.part', '.crdownload', '.cache', '.bak', '.swp', '.pyc'])

/** 文件名像临时产物的。 */
const NAME_HINT = /^(g8se|gs|img|image|shot|screenshot|screen|crop|thumb|ocr|vision|tool|tmp|temp|preview|render)[_\-.]/i

/** 路径里出现这些片段，整个目录都当产物区。 */
const DIR_HINT = /(^|\/)(tmp|temp|artifacts|cache|\.cache)(\/|$)/i

/** 工作区根目录：环境变量 > DSH 注册表里的第一个工作区 > 引擎 cwd。 */
export function workspaceRoot(env = process.env, homeDir = homedir()) {
  const explicit = env.DSH_WORKSPACE_ROOT
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const home = env.DSH_HOME || join(homeDir, '.dsh')
  try {
    const registry = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
    const ids = registry?.global?.workspaceIds
    const id = Array.isArray(ids) ? ids[0] : undefined
    const path = id === undefined ? undefined : registry?.tables?.workspaces?.[id]?.path
    if (typeof path === 'string' && path !== '' && existsSafe(path)) return path
  } catch {
    // 没有注册表就用 cwd。
  }
  return process.cwd()
}

const existsSafe = (path) => {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** 取真实路径（展开符号链接）。 */
export function rootOf(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const isInside = (root, path) => path === root || path.startsWith(root + sep)

/** 相对路径 -> 绝对路径；越界返回 undefined。 */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.includes('\0') || /^[/\\]/.test(rel)) return undefined
  const abs = resolve(root, rel || '.')
  if (!isInside(root, abs)) return undefined
  try {
    const real = realpathSync(abs)
    return isInside(root, real) ? real : undefined
  } catch {
    return abs
  }
}

/** 绝对路径 -> 工作区内的相对路径（用 / 分隔）。 */
export function relativeOf(root, abs) {
  if (abs === root) return ''
  const rel = abs.startsWith(root + sep) ? abs.slice(root.length + 1) : abs
  return rel.split(sep).join('/')
}

/** 改动类操作：父目录 realpath 必须落在 realpath 过的根目录内；拒绝符号链接。 */
function mutatePath(root, rel) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || /^[/\\]/.test(rel)) return undefined
  const abs = resolve(root, rel)
  if (!isInside(root, abs)) return undefined
  try {
    const realRoot = realpathSync(root)
    const parent = realpathSync(dirname(abs))
    if (!isInside(realRoot, parent)) return undefined
    return join(parent, basename(abs))
  } catch {
    return undefined
  }
}

/** 判断一个文件像不像对话中间产物。 */
export function looksGenerated(rel, name, size) {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  if (MEDIA_EXT.has(ext)) return true
  if (TEMP_EXT.has(ext)) return true
  if (NAME_HINT.test(name)) return true
  if (DIR_HINT.test(rel)) return true
  void size
  return false
}

/**
 * 扫描工作区里的候选产物。
 * 返回 { items: [{rel, name, size, mtime, kind}], total, bytes, more, truncated }。
 */
export function scanArtifacts(root, { maxAgeMs = 0, now = Date.now() } = {}) {
  const items = []
  let total = 0
  let bytes = 0
  let seen = 0
  let truncated = false

  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || truncated) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (truncated) return
      const name = entry.name
      if (name.startsWith('.') && name !== '.cache') continue
      const abs = join(dir, name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        walk(abs, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      seen += 1
      if (seen > MAX_FILES) {
        truncated = true
        return
      }
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.size > MAX_BYTES) continue
      const rel = relativeOf(root, abs)
      if (!looksGenerated(rel, name, st.size)) continue
      const mtime = st.mtimeMs
      if (maxAgeMs > 0 && now - mtime > maxAgeMs) continue
      total += 1
      bytes += st.size
      items.push({ rel, name, size: st.size, mtime, kind: kindOf(name) })
    }
  }

  walk(root, 0)
  items.sort((a, b) => b.mtime - a.mtime)
  return {
    items,
    total,
    bytes,
    more: Math.max(0, items.length - LIST_LIMIT),
    truncated,
  }
}

function kindOf(name) {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  if (MEDIA_EXT.has(ext)) return 'image'
  if (TEMP_EXT.has(ext)) return 'temp'
  if (NAME_HINT.test(name)) return 'image'
  return 'other'
}

/** 删一个工作区内的文件（不跟随符号链接）。返回 { name } 或 { error }。 */
export function removeFile(root, rel) {
  const abs = mutatePath(root, rel)
  if (abs === undefined) return { error: 'denied' }
  let st
  try {
    st = lstatSync(abs)
  } catch {
    return { error: 'missing' }
  }
  if (st.isSymbolicLink()) return { error: 'link' }
  if (!st.isFile()) return { error: 'not-file' }
  try {
    unlinkSync(abs)
    return { name: basename(abs), bytes: st.size }
  } catch {
    return { error: 'denied' }
  }
}

/** 人类可读大小。 */
export function humanSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 相对时间。 */
export function shortTime(ms) {
  if (!ms) return ''
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(ms).toISOString().slice(0, 10)
}
