// dsh-go-artifacts：dsh-go 手机里的「对话产物」原生面板。
//
// 按对话把工作区里的中间文件（截图、缓存图、临时文件）归类：
// 先列出对话，点进去看这个对话产出的文件，可以多选批量删除。
// 通用文件浏览交给 dsh-go-files，这里只管产物。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { attributeBySession, listSessionsCached } from './sessions.js'
import { humanSize, relativeOf, removeFile, resolveInside, rootOf, scanArtifacts, shortTime, workspaceRoot } from './scan.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const name = PKG.name

const ROOT = rootOf(workspaceRoot())
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

const isZh = (locale) => !/^en/i.test(String(locale ?? ''))

const toast = (event, zh, en) => ({ toast: isZh(event?.locale) ? zh : en })

const failToast = (event, code) => {
  const zh = isZh(event?.locale)
  const messages = {
    denied: [zh ? '没有权限' : 'Not allowed'],
    missing: [zh ? '文件已经不见了' : 'It is gone'],
    link: [zh ? '符号链接不动' : 'Symlinks are left alone'],
    'not-file': [zh ? '不是文件' : 'Not a file'],
    empty: [zh ? '没有选中文件' : 'Nothing selected'],
    none: [zh ? '这个对话没有产物' : 'No artifacts in this chat'],
  }
  return { toast: (messages[code] ?? [zh ? '操作失败' : 'Failed'])[0] }
}

const KIND_LABEL = {
  image: { zh: '图片', en: 'image' },
  temp: { zh: '临时文件', en: 'temp' },
  other: { zh: '其他', en: 'other' },
}

const UNASSIGNED = '__unassigned__'

export function apply(ctx, options = {}) {
  const root = options.root ? rootOf(options.root) : ROOT

  ctx.inject(['dshGo'], (ctx) => {
    /** 每个对话各记一份状态：{ view, group, selected:Set<rel> }。 */
    const states = new Map()
    const keyOf = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : 'default')
    const stateOf = (scope) => {
      const key = keyOf(scope)
      let state = states.get(key)
      if (state === undefined) {
        state = { view: 'groups', group: undefined, selected: new Set() }
        states.set(key, state)
      }
      return state
    }

    /** 扫工作区并把产物按对话归类。 */
    const collect = () => {
      const scan = scanArtifacts(root)
      const sessions = listSessionsCached(HOME)
      const owners = attributeBySession(root, scan.items, sessions)

      /** groupKey -> { id, title, items, bytes } */
      const groups = new Map()
      const ensure = (key, title, id) => {
        let group = groups.get(key)
        if (group === undefined) {
          group = { key, id, title, items: [], bytes: 0 }
          groups.set(key, group)
        }
        return group
      }

      for (const item of scan.items) {
        const hits = owners.get(item.rel)
        if (hits === undefined || hits.length === 0) {
          const group = ensure(UNASSIGNED, '未归类', UNASSIGNED)
          group.items.push(item)
          group.bytes += item.size
          continue
        }
        // 一个文件可能被多个对话提到：归给最近结束的对话（列表已按时间倒序）。
        const hit = hits[0]
        const group = ensure(hit.id, hit.title, hit.id)
        group.items.push(item)
        group.bytes += item.size
      }

      const list = [...groups.values()].sort((a, b) => {
        if (a.key === UNASSIGNED) return 1
        if (b.key === UNASSIGNED) return -1
        return b.bytes - a.bytes
      })
      return { scan, list }
    }

    /** 删一个工作区内的相对路径文件。 */
    const remove = (rel) => {
      const abs = resolveInside(root, rel)
      if (abs === undefined) return { error: 'denied' }
      return removeFile(root, relativeOf(root, abs))
    }

    ctx.dshGo.panel('artifacts', {
      view: (scope, caps) => {
        const zh = isZh(caps?.locale)
        const state = stateOf(scope)
        const { scan, list } = collect()

        // 清掉已经不存在的勾选。
        const live = new Set(scan.items.map((item) => item.rel))
        for (const rel of [...state.selected]) if (!live.has(rel)) state.selected.delete(rel)

        if (state.view === 'files' && typeof state.group === 'string') {
          const group = list.find((item) => item.key === state.group)
          return filesView({ zh, state, group, scan })
        }
        return groupsView({ zh, state, list, scan })
      },
      actions: {
        /** 进一个对话，看它的产物。 */
        enterGroup(scope, event) {
          const key = typeof event?.value?.key === 'string' ? event.value.key : undefined
          if (key === undefined) return toast(event, '没有拿到对话', 'No chat selected')
          const state = stateOf(scope)
          state.view = 'files'
          state.group = key
          state.selected.clear()
          return { refresh: true }
        },

        /** 回到对话列表。 */
        back(scope) {
          const state = stateOf(scope)
          state.view = 'groups'
          state.group = undefined
          state.selected.clear()
          return { refresh: true }
        },

        /** 点一行：勾上 / 取消勾选。 */
        toggle(scope, event) {
          const rel = typeof event?.value?.rel === 'string' ? event.value.rel : undefined
          if (rel === undefined) return toast(event, '没有拿到路径', 'No path received')
          const selected = stateOf(scope).selected
          if (selected.has(rel)) selected.delete(rel)
          else selected.add(rel)
          return { refresh: true }
        },

        /** 删掉所有勾选的文件。 */
        deleteSelected(scope, event) {
          const selected = stateOf(scope).selected
          if (selected.size === 0) return failToast(event, 'empty')
          const rels = [...selected]
          let done = 0
          let bytes = 0
          for (const rel of rels) {
            const result = remove(rel)
            if (!result.error) {
              done += 1
              bytes += result.bytes ?? 0
              selected.delete(rel)
            }
          }
          if (done === 0) return failToast(event, 'missing')
          const zh = isZh(event?.locale)
          return {
            toast: zh
              ? `已删除 ${done} 个文件，腾出 ${humanSize(bytes)}`
              : `Deleted ${done} files, freed ${humanSize(bytes)}`,
            refresh: true,
          }
        },

        /** 清掉当前对话（或全部）的产物。 */
        deleteAll(scope, event) {
          if (event?.value?.confirmed !== true) return toast(event, '已取消', 'Cancelled')
          const state = stateOf(scope)
          const { scan, list } = collect()
          const targets = state.view === 'files' && typeof state.group === 'string'
            ? (list.find((item) => item.key === state.group)?.items ?? [])
            : scan.items
          let done = 0
          let bytes = 0
          for (const item of targets) {
            const result = remove(item.rel)
            if (!result.error) {
              done += 1
              bytes += result.bytes ?? 0
              state.selected.delete(item.rel)
            }
          }
          const zh = isZh(event?.locale)
          return {
            toast: done === 0
              ? (zh ? '没有可删的产物' : 'Nothing to delete')
              : (zh ? `已删除 ${done} 个文件，腾出 ${humanSize(bytes)}` : `Deleted ${done} files, freed ${humanSize(bytes)}`),
            refresh: true,
          }
        },

        refresh() {
          return { refresh: true }
        },
      },
    })
  })
}

/** 顶层：按对话列出的产物统计。 */
function groupsView({ zh, state, list, scan }) {
  const children = []

  children.push({ type: 'row', children: [
    { type: 'metric', label: zh ? '产物文件' : 'Artifacts', value: String(scan.total) },
    { type: 'metric', label: zh ? '占用' : 'Size', value: humanSize(scan.bytes) },
    { type: 'metric', label: zh ? '对话' : 'Chats', value: String(list.length) },
  ] })
  children.push({ type: 'text', text: zh
    ? '按对话归类的中间文件：截图、缓存图、临时文件。点进去可以逐个清理。'
    : 'Intermediate files grouped by chat: screenshots, cached images, temp files. Tap one to clean it up.', tone: 'muted' })

  if (list.length === 0) {
    children.push({ type: 'callout', text: zh ? '工作区里没有发现中间产物。' : 'No intermediate artifacts found in the workspace.', tone: 'good' })
  } else {
    children.push({
      type: 'list',
      items: list.map((group) => ({
        title: group.title,
        subtitle: `${group.items.length} 个文件 · ${humanSize(group.bytes)}`,
        trailing: group.key === UNASSIGNED ? (zh ? '未归类' : 'unassigned') : undefined,
        icon: group.key === UNASSIGNED ? 'file' : 'chat',
        action: { id: 'enterGroup', args: { key: group.key } },
      })),
    })
  }
  if (scan.truncated) {
    children.push({ type: 'text', text: zh ? '文件太多，只扫了前面一部分。' : 'Too many files; only the first part was scanned.', tone: 'muted' })
  }

  children.push({ type: 'actions', items: [
    { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh', style: 'plain' },
  ] })
  if (scan.total > 0) {
    children.push({ type: 'confirm', id: 'deleteAll', confirmLabel: zh ? '全部删除' : 'Delete all', cancelLabel: zh ? '取消' : 'Cancel' })
  }

  void state
  return { type: 'stack', title: zh ? '对话产物' : 'Artifacts', children }
}

/** 单个对话的产物列表。 */
function filesView({ zh, state, group, scan }) {
  const children = []
  if (group === undefined) {
    children.push({ type: 'callout', text: zh ? '这个对话已经没有产物了。' : 'This chat has no artifacts left.', tone: 'good' })
    children.push({ type: 'actions', items: [
      { label: zh ? '返回' : 'Back', action: 'back', style: 'primary' },
    ] })
    return { type: 'stack', title: zh ? '对话产物' : 'Artifacts', children }
  }

  children.push({ type: 'row', children: [
    { type: 'text', text: group.title },
  ] })
  children.push({ type: 'text', text: `${group.items.length} 个文件 · ${humanSize(group.bytes)}`, tone: 'muted' })

  if (group.items.length === 0) {
    children.push({ type: 'callout', text: zh ? '这个对话没有产物。' : 'No artifacts in this chat.', tone: 'good' })
  } else {
    children.push({
      type: 'list',
      items: group.items.slice(0, 50).map((item) => ({
        title: item.name,
        subtitle: `${humanSize(item.size)} · ${shortTime(item.mtime)} · ${KIND_LABEL[item.kind]?.[zh ? 'zh' : 'en'] ?? item.kind}`,
        trailing: state.selected.has(item.rel) ? (zh ? '已选' : 'picked') : undefined,
        icon: item.kind === 'image' ? 'image' : item.kind === 'temp' ? 'storage' : 'file',
        tone: state.selected.has(item.rel) ? 'good' : undefined,
        action: { id: 'toggle', args: { rel: item.rel } },
      })),
    })
  }

  children.push({ type: 'actions', items: [
    { label: zh ? '删除选中' : 'Delete picked', action: 'deleteSelected', icon: 'delete', style: 'primary' },
    { label: zh ? '返回' : 'Back', action: 'back', style: 'plain' },
  ] })
  if (group.items.length > 0) {
    children.push({ type: 'confirm', id: 'deleteAll', confirmLabel: zh ? '全部删除' : 'Delete all', cancelLabel: zh ? '取消' : 'Cancel' })
  }

  void scan
  return { type: 'stack', title: group.title, children }
}

export const workspaceRootPath = ROOT
