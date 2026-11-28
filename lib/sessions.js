// 从会话日志里找出「哪个对话造了哪个文件」。
//
// 会话日志是 $DSH_HOME/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd（zstd 压缩的 JSONL），
// 里面记录了每条 tool/call 的参数。只要一次调用提到了工作区里的某个文件（绝对路径或
// 相对路径），就认为这个对话碰过它；完全没提到的文件再按时间窗口兜底。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** 日志目录最大下探层数。 */
const MAX_DEPTH = 3
/** 单个日志最多读这么多字节，超了就跳过（避免卡引擎）。 */
const MAX_LOG_BYTES = 32 * 1024 * 1024
/** 一个对话最多记多少个提及。 */
const MAX_MENTIONS = 4000

/** 递归找会话日志文件。 */
function findLogs(dir, depth = 0, out = []) {
  if (depth > MAX_DEPTH) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      findLogs(abs, depth + 1, out)
    } else if (entry.isFile() && entry.name.startsWith('session.v4.jsonl')) {
      out.push(abs)
    }
  }
  return out
}

/** 路径样子：绝对路径，或带 / 的相对路径。 */
const ABS_PATH = /^\/[^\s"'`]*$/
const REL_PATH = /^[^\s"'`]*\/[^\s"'`]*$/

/**
 * 从一行 JSON 里收集所有可能被当作路径的字符串。
 * 绝对路径收原样；相对路径只收看起来像路径的（含 / 且不像句子）。
 */
function collectPaths(value, out) {
  if (typeof value === 'string') {
    if (value.length > 0 && value.length < 512 && !value.includes('\n')) {
      if (ABS_PATH.test(value)) out.add(value)
      else if (REL_PATH.test(value) && !value.includes(' ')) out.add(value)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out)
    return
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPaths(item, out)
  }
}

/**
 * 读一个会话日志，返回 { id, title, start, end, mentions: Set<string> }。
 * 读不动就返回 undefined。
 */
export function readSessionLog(file) {
  let raw
  try {
    const st = statSync(file)
    if (st.size > MAX_LOG_BYTES) return undefined
    raw = zstdDecompressSync(readFileSync(file)).toString('utf8')
  } catch {
    return undefined
  }
  const lines = raw.split('\n')
  let title = ''
  let id = ''
  let start = 0
  let end = 0
  const mentions = new Set()
  for (const line of lines) {
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const time = typeof event.time === 'number' ? event.time : 0
    if (time > 0) {
      if (start === 0 || time < start) start = time
      if (time > end) end = time
    }
    if (event.type === 'session') {
      if (typeof event.id === 'string') id = event.id
      if (typeof event.createdAt === 'number') start = start === 0 ? event.createdAt : Math.min(start, event.createdAt)
    } else if (event.type === 'session/title') {
      const t = event.data?.title
      // 取最后一次的标题；provider 生成的比 fallback 准。
      if (typeof t === 'string' && t !== '') title = t
    } else if (event.type === 'tool/call') {
      const args = event.data?.arguments
      if (mentions.size < MAX_MENTIONS) {
        if (typeof args === 'string') {
          try {
            collectPaths(JSON.parse(args), mentions)
          } catch {
            collectPaths(args, mentions)
          }
        } else {
          collectPaths(args, mentions)
        }
      }
    }
  }
  if (id === '') {
    const m = /session-([0-9a-f-]{36})/.exec(file)
    id = m ? `session-${m[1]}` : file
  }
  return { id, title, start, end, mentions }
}

/**
 * 扫描所有会话日志，返回按时间倒序的会话列表。
 * home 是 DSH_HOME。
 */
export function listSessions(home, { limit = 60 } = {}) {
  const files = findLogs(join(home, 'sessions'))
  const sessions = []
  for (const file of files) {
    const session = readSessionLog(file)
    if (session === undefined) continue
    sessions.push(session)
  }
  sessions.sort((a, b) => (b.end ?? b.start ?? 0) - (a.end ?? a.start ?? 0))
  return sessions.slice(0, limit)
}

/** 日志解析结果按文件修改时间缓存：日志没变就不重读。 */
const cache = new Map()

export function listSessionsCached(home, { limit = 60 } = {}) {
  const files = findLogs(join(home, 'sessions'))
  const stamp = files.map((file) => {
    try {
      const st = statSync(file)
      return `${file}:${st.mtimeMs}:${st.size}`
    } catch {
      return `${file}:0:0`
    }
  }).join('|')
  const hit = cache.get(home)
  if (hit !== undefined && hit.stamp === stamp) return hit.sessions
  const sessions = listSessions(home, { limit })
  cache.set(home, { stamp, sessions })
  return sessions
}

/** 把绝对路径换算成工作区内的相对路径；不是工作区内的返回 undefined。 */
function toRel(root, abs) {
  const prefix = root.endsWith(sep) ? root : root + sep
  if (!abs.startsWith(prefix)) return undefined
  return abs.slice(prefix.length)
}

/**
 * 给产物找归属对话。
 * root 是工作区绝对路径；items 是 [{rel, mtime}]；sessions 来自 listSessions。
 * 返回 Map<rel, { id, title }[]>，以及一份「没有归属」的 rel 集合。
 */
export function attributeBySession(root, items, sessions) {
  /** 会话提及的相对路径（统一成 / 分隔）。 */
  const relMentions = sessions.map((session) => {
    const set = new Set()
    for (const mention of session.mentions) {
      const rel = toRel(root, mention)
      if (rel !== undefined) set.add(rel)
      else if (!mention.startsWith('/')) set.add(mention.replace(/\\/g, '/'))
    }
    return set
  })

  const byRel = new Map()
  const unresolved = new Set()
  for (const item of items) {
    const hits = []
    for (let i = 0; i < sessions.length; i += 1) {
      const set = relMentions[i]
      if (set.size === 0) continue
      if (set.has(item.rel) || set.has(item.name) || [...set].some((m) => m.endsWith(`/${item.rel}`) || m.endsWith(`/${item.name}`))) {
        hits.push({ id: sessions[i].id, title: sessions[i].title || '未命名对话' })
      }
    }
    if (hits.length === 0) unresolved.add(item.rel)
    else byRel.set(item.rel, hits)
  }

  // 时间兜底：文件修改时间落在某个对话的活跃窗口（含 5 分钟余量）里。
  for (const item of items) {
    if (!unresolved.has(item.rel)) continue
    const hits = sessions.filter((session) => {
      const from = (session.start ?? 0) - 5 * 60_000
      const to = (session.end ?? 0) + 5 * 60_000
      if (from <= 0 || to <= 0) return false
      return item.mtime >= from && item.mtime <= to
    })
    if (hits.length === 0) continue
    const best = hits.sort((a, b) => (b.end ?? 0) - (a.end ?? 0))[0]
    byRel.set(item.rel, [{ id: best.id, title: best.title || '未命名对话' }])
  }

  return byRel
}
