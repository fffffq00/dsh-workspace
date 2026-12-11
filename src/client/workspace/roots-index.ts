/*
 * @Description: 浏览器端的「会话 → 宿主给的工作区根」缓存 —— 只查表，不做任何路径推导
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/roots-index.ts
 *
 * 数据只有一个来源：宿主 RPC workspaceRoots({ sessionId })。本类负责：
 * - 按会话缓存该会话的根（异步拉取、并发合并）；
 * - 根变化时通知订阅者（面板据此重载 / 重新拉取）；
 * - 提供同步查询接口给 canOpen、标题等同步场景。
 *
 * 这里没有字符串前缀判断、没有「哪个工作区包含这个路径」的反查 —— 那些规则只存在于宿主端的
 * src/workspace/path-resolver.ts，浏览器不得重新实现（见 .docs/远程工作区/路径唯一事实来源.md）。
 */
import type { WorkspaceRootView, WorkspaceRootsOutput } from '../../wire/root-view.js'


/** 只用到 call 的窄接口：桌面端 api 与移动端 wsApi 替身都满足。 */
export interface RootsApi {
  call(method: 'workspaceRoots', payload: { sessionId: string }): Promise<WorkspaceRootsOutput>
}

/** 一个会话的工作区根缓存项。 */
interface Entry {
  root: WorkspaceRootView | null
  all: WorkspaceRootView[]
  /** 内容版本：根变化时递增，订阅者据此判断是否需要重载。 */
  version: number
}

const EMPTY: Entry = { root: null, all: [], version: 0 }

/** 会话 → 宿主给的根。 */
export class WorkspaceRootsIndex {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  private inflight = new Map<string, Promise<WorkspaceRootView | null>>()

  constructor(private readonly api: RootsApi) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 同步查询：该会话的根（未拉取 / 没有工作区时为 undefined）。 */
  rootOf(sessionId: string): WorkspaceRootView | undefined {
    return this.entries.get(sessionId)?.root ?? undefined
  }

  /** 同步查询：全部已登记工作区（宿主上次给出的快照）。 */
  allOf(sessionId: string): readonly WorkspaceRootView[] {
    return this.entries.get(sessionId)?.all ?? []
  }

  /** 内容版本：订阅回调里用它判断「是不是真的换了根」。 */
  versionOf(sessionId: string): number {
    return this.entries.get(sessionId)?.version ?? 0
  }

  /**
   * 拉取某会话的根（并发合并）。内容没变时不通知订阅者，且沿用旧对象 ——
   * 会话列表在 Agent 运行时变化频繁，若每次都换新对象，依赖根的面板会反复整页重载。
   */
  refresh(sessionId: string): Promise<WorkspaceRootView | null> {
    const running = this.inflight.get(sessionId)
    if (running !== undefined) return running
    const task = this.load(sessionId).finally(() => {
      // 必须在 await 之前清掉：finally 里的回调先于调用方的 await 恢复执行。
      if (this.inflight.get(sessionId) === task) this.inflight.delete(sessionId)
    })
    this.inflight.set(sessionId, task)
    return task
  }

  private async load(sessionId: string): Promise<WorkspaceRootView | null> {
    let next: WorkspaceRootsOutput
    try {
      next = await this.api.call('workspaceRoots', { sessionId })
    } catch {
      // 宿主未就绪 / 旧宿主没有该 RPC：保留旧值，下次会话变化时再试。
      return this.entries.get(sessionId)?.root ?? null
    }
    const prev = this.entries.get(sessionId) ?? EMPTY
    const root = next.root ?? null
    const all = next.all ?? []
    const changed = !sameView(prev.root, root) || !sameList(prev.all, all)
    if (!changed) return prev.root
    this.entries.set(sessionId, { root, all, version: prev.version + 1 })
    for (const listener of this.listeners) listener()
    return root
  }
}

/** 两个根视图的每个字段都相同（标题 / 占位目录变了也算变化，面板要跟着刷新）。 */
function sameView(a: WorkspaceRootView | null, b: WorkspaceRootView | null): boolean {
  if (a === null || b === null) return a === b
  return a.localPath === b.localPath && a.hostKey === b.hostKey && a.remoteHost === b.remoteHost && a.root === b.root && a.title === b.title
}

function sameList(a: readonly WorkspaceRootView[], b: readonly WorkspaceRootView[]): boolean {
  if (a.length !== b.length) return false
  return a.every((x, i) => sameView(x, b[i] ?? null))
}
