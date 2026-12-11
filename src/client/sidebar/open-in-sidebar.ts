/*
 * @Description: 侧栏打开入口（浏览器端）—— open_in_sidebar 结果的原样透传 + 对外客户端服务 dshWorkspace
 * @Author: YangHeng
 * @Date: 2026-10-10 16:00:00
 * @FilePath: /dsh-workspace/src/client/sidebar/open-in-sidebar.ts
 *
 * 为什么在工具卡片里执行「打开」：宿主没有宿主 → 浏览器的推送通道，工具在宿主端执行完只能把结果写进会话；
 * 浏览器端的 tool.call.toolview 插槽（key = 工具名）能看到这次调用的状态变化，结果 ok 时在侧栏打开。
 * 限制：只有当前显示该会话的页面会打开（方案 3.6）。
 *
 * 路径规则：宿主在工具结果里给的就是已确定的终值 —— openResult 直接把 uri 原样交给 openResource，
 * 不拼路径、不判断前缀、不回退（规则只有宿主端 src/workspace/path-resolver.ts 一份）。
 * 去重（历史重放不重复打开）：只有「本页亲眼看到过它在进行中」的调用，在变成 ok 时才打开，且每个 callId 只打开一次。
 * 已打开的 callId 同时记在模块级 Set 与 sessionStorage（插件热重载后模块状态丢失也不重复）。
 */
import { isHttpUrl, type OpenValue } from '../../wire/open-in-sidebar.js'
import { encodePathUri, parsePathUri } from '../../wire/path-uri.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'
import { absoluteOf } from '../workspace/root-view.js'
import { BROWSER_KIND, GIT_ID, SIDECHAT_KIND, SSH_ID, TASKS_KIND } from './kinds.js'
import { revealParams } from './reveal-params.js'

// ------------------------------------------------------------------ 去重

/** 工具卡片看到的调用状态。 */
export type CallState = 'running' | 'ok' | 'error' | 'stopped'

export interface CallDedupe {
  /** 报告一次状态；返回 true = 这一次应当执行打开。 */
  observe(callId: string, state: CallState): boolean
  /**
   * 报告一次打开的结果。只有 succeeded 才记为「已处理」：
   * 右侧栏 / 查看器晚一步注册时打开会失败，此时不能记账 —— 否则重新渲染后去重器认为已处理，
   * 这条调用就被永久吞掉，自动打开再也不会发生。
   */
  settle(callId: string, succeeded: boolean): void
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const HANDLED_KEY = 'dshws.openInSidebar.handled'
/** sessionStorage 里最多记多少个已处理的 callId（只是防重，不必永久）。 */
const HANDLED_MAX = 200

function defaultStorage(): StorageLike | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

/**
 * 去重器：
 * - 进行中（含参数生成中）→ 记为「本页看到过的实时调用」；
 * - 变成 ok → 只有看到过进行中、且没处理过，才返回 true（并记为已处理）；
 * - 一挂载就是 ok（历史重放、切回会话）→ 永远不打开。
 */
export function createCallDedupe(storage: StorageLike | undefined = defaultStorage()): CallDedupe {
  const live = new Set<string>()
  const handled = new Set<string>()
  const read = (): string[] => {
    try {
      const raw = JSON.parse(storage?.getItem(HANDLED_KEY) ?? '[]') as unknown
      return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  }
  const persist = (callId: string): void => {
    try {
      const list = read().filter((x) => x !== callId)
      list.push(callId)
      storage?.setItem(HANDLED_KEY, JSON.stringify(list.slice(-HANDLED_MAX)))
    } catch {
      /* 存储不可用（隐私模式 / 配额）：只靠模块级 Set */
    }
  }
  /** 已经返回过「该打开」但还没拿到打开结果的调用：重新渲染时不能把它当成历史重放丢掉。 */
  const awaiting = new Set<string>()
  return {
    observe(callId, state) {
      if (callId === '') return false
      if (state === 'running') {
        live.add(callId)
        return false
      }
      if (state !== 'ok') {
        live.delete(callId)
        awaiting.delete(callId)
        return false
      }
      // 重新渲染 / 服务就绪后的再次上报：之前已经放行过、还没确认成功 → 再试一次。
      if (awaiting.has(callId)) return true
      if (!live.delete(callId)) return false
      if (handled.has(callId) || read().includes(callId)) return false
      awaiting.add(callId)
      return true
    },
    settle(callId, succeeded) {
      if (callId === '') return
      if (!succeeded) {
        // 打开失败（右侧栏 / 查看器晚一步注册）：留着在途标记，下一次上报继续尝试。
        return
      }
      awaiting.delete(callId)
      if (handled.has(callId)) return
      handled.add(callId)
      persist(callId)
    }
  }
}

/** 页内唯一：同一调用在多个视图里出现（主区 + 子代理查看器）也只打开一次。 */
export const sharedDedupe = createCallDedupe()

// ------------------------------------------------------------------ 打开器

type OpenFileMode = 'preview' | 'edit'
export type WorkspaceTabKind = 'files' | 'git' | 'ssh' | 'tasks' | 'sidechat'

export interface OpenFileOptions {
  /** 打开后定位到的行（1 起）；会切到代码视图。 */
  line?: number
  mode?: OpenFileMode
  /** 路径所属会话（决定用哪个工作区根把绝对路径变成 URI）；缺省 = 当前显示的会话。 */
  sessionId?: string
}

/** 对外客户端服务（ctx.get('dshWorkspace')）。方法返回 true = 已交给侧栏打开。 */
export interface DshWorkspaceService {
  /** 打开一个绝对路径（远程 POSIX / 本机原生或本地 POSIX 形式）；相对路径需要 sessionId 提供工作区根。 */
  openFile(path: string, options?: OpenFileOptions): boolean
  openTab(kind: WorkspaceTabKind): boolean
  reveal(path: string, options?: { sessionId?: string }): boolean
}

export interface SidebarOpener extends DshWorkspaceService {
  openUrl(url: string): boolean
  /** 执行一次 open_in_sidebar 的结果：uri 原样透传。 */
  openResult(value: OpenValue): boolean
}

interface SidebarRightLike {
  openResource?(address: string, options?: { params?: unknown; revealIfOpened?: boolean }): void
  openTab?(kind: string, options?: { params?: unknown; revealIfOpened?: boolean }): void
}

export interface OpenerDeps {
  /** 宿主给的工作区根（同步查表，不做推导）。 */
  rootOf(sessionId: string): WorkspaceRootView | undefined
  right(): SidebarRightLike | undefined
  /** 该 kind 的标签是否已注册（未注册时 openTab 什么都不会发生，返回 false 让调用方知道）。 */
  hasKind(kind: string): boolean
  /** 当前显示的会话。 */
  currentSession(): string | undefined
  /** 文件管理的 kind（接管了宿主「文件」侧栏时是 files）。 */
  filesKind(): string
  now?(): number
}

export function createSidebarOpener(deps: OpenerDeps): SidebarOpener {
  const now = deps.now ?? Date.now
  const openTabKind = (kind: string, params?: Record<string, unknown>): boolean => {
    const right = deps.right()
    if (typeof right?.openTab !== 'function' || !deps.hasKind(kind)) return false
    right.openTab(kind, { ...(params !== undefined ? { params } : {}), revealIfOpened: true })
    return true
  }
  /** URI 原样交给宿主：宿主按 URI 认领查看器，不在这里做任何路径处理。 */
  const openUri = (uri: string, params?: Record<string, unknown>): boolean => {
    const right = deps.right()
    if (typeof right?.openResource !== 'function') return false
    right.openResource(uri, { revealIfOpened: true, ...(params !== undefined ? { params } : {}) })
    return true
  }
  const fileParams = (options: OpenFileOptions | undefined): Record<string, unknown> | undefined => {
    const line = options?.line
    const params: Record<string, unknown> = {}
    if (typeof line === 'number' && Number.isInteger(line) && line > 0) params.line = line
    if (options?.mode === 'preview' || options?.mode === 'edit') params.mode = options.mode
    // nonce：同一文件再次带参数打开时，查看器据此判断是新的导航（旧宿主没有 navigation.revision）。
    return Object.keys(params).length === 0 ? undefined : { ...params, nonce: now() }
  }
  /**
   * 绝对路径 → URI。用哪个根由会话决定（宿主 workspaceRoots 给的根）；
   * 相对路径不在这里拼：交给宿主解析（工具层），这里返回 undefined 让调用方放弃。
   */
  const uriOf = (sessionId: string | undefined, input: string): string | undefined => {
    if (sessionId === undefined) return undefined
    const root = deps.rootOf(sessionId)
    if (root === undefined) return undefined
    const abs = absoluteOf(root, input)
    return abs === undefined ? undefined : encodePathUri(root.hostKey, abs)
  }
  /**
   * 定位到「文件管理」：目标必须在该会话的根的同一主机、且位于根下，否则按 URI 打开由查看器提示。
   * @param hostKey 目标所属主机（来自工具结果的 uri）；缺省 = 该会话根的主机。
   */
  const revealIn = (sessionId: string | undefined, hostKey: string | undefined, input: string, expand: boolean): boolean => {
    if (sessionId === undefined) return false
    const root = deps.rootOf(sessionId)
    const abs = root === undefined ? undefined : absoluteOf(root, input)
    if (root === undefined || abs === undefined) return false
    if (hostKey !== undefined && hostKey !== root.hostKey) return openUri(encodePathUri(hostKey, abs))
    const base = root.root.length > 1 ? root.root.replace(/\/+$/, '') : root.root
    const target = abs.length > 1 ? abs.replace(/\/+$/, '') : abs
    const inside = base === '/' ? target.startsWith('/') : target === base || target.startsWith(`${base}/`)
    // 不在根下（别的目录 / 别的主机）：不在树里定位，改按 URI 打开，由查看器给出提示与复制 / 系统打开。
    if (!inside) return openUri(encodePathUri(root.hostKey, abs))
    // 目标就是工作区根：只打开「文件管理」，不定位。
    return openTabKind(deps.filesKind(), revealParams(target === base ? undefined : target, expand, now()))
  }

  return {
    openFile(path, options) {
      const sessionId = options?.sessionId ?? deps.currentSession()
      const uri = uriOf(sessionId, path)
      return uri !== undefined && openUri(uri, fileParams(options))
    },
    openTab(kind) {
      switch (kind) {
        case 'files':
          return openTabKind(deps.filesKind())
        case 'git':
          return openTabKind(GIT_ID)
        case 'ssh':
          return openTabKind(SSH_ID)
        // 任务页 / 侧边对话：标签被偏好关闭（未注册）时 hasKind 为 false，返回 false。侧边对话无参数打开 = 当前会话的线程列表。
        case 'tasks':
          return openTabKind(TASKS_KIND)
        case 'sidechat':
          return openTabKind(SIDECHAT_KIND)
        default:
          return false
      }
    },
    reveal(path, options) {
      return revealIn(options?.sessionId ?? deps.currentSession(), undefined, path, false)
    },
    openUrl(url) {
      if (!isHttpUrl(url)) return false
      return openTabKind(BROWSER_KIND, { url })
    },
    openResult(value) {
      // 网址与文件夹之外的打开目标都是宿主给的 uri：原样透传，不拼接、不判断前缀。
      if (value.kind === 'url') return isHttpUrl(value.target) && openTabKind(BROWSER_KIND, { url: value.target })
      // 文件夹：URI 里的 hostKey 是宿主判定的主机，必须带上 —— 只拿 target 去「当前会话的根」里找，
      // 别的会话 / 别的主机的文件夹会被判成不在树里，退化成打开一个读不了文件的查看器标签。
      if (value.kind === 'folder') {
        const parsed = parsePathUri(value.uri)
        if (parsed === undefined) return false
        return revealIn(deps.currentSession(), parsed.hostKey, parsed.absPath, true)
      }
      return openUri(value.uri)
    }
  }
}

// ------------------------------------------------------------------ 客户端服务（ctx.provide('dshWorkspace')）

let currentOpener: SidebarOpener | undefined

/** 右侧栏接入完成后设置真正的打开器；返回撤销函数（只撤自己设置的那个）。 */
export function setWorkspaceOpener(opener: SidebarOpener): () => void {
  currentOpener = opener
  return () => {
    if (currentOpener === opener) currentOpener = undefined
  }
}

/**
 * 对外服务对象：在插件入口就 provide（早于右侧栏接入），方法调用时转给当前打开器；
 * 右侧栏还没接入（或宿主不支持）时返回 false，而不是抛错。
 */
export const workspaceService: DshWorkspaceService = Object.freeze({
  openFile: (path: string, options?: OpenFileOptions) => currentOpener?.openFile(path, options) ?? false,
  openTab: (kind: WorkspaceTabKind) => currentOpener?.openTab(kind) ?? false,
  reveal: (path: string, options?: { sessionId?: string }) => currentOpener?.reveal(path, options) ?? false
})
