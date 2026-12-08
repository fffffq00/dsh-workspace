/*
 * @Description: 「插件」页的纯展示逻辑（分组、勾选状态推导）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/plugin-view.ts
 *
 * 全部是纯函数，方便单测；组件只负责渲染与发请求。
 */
import type { RemotePluginGroup, RemotePluginsView } from '../../wire/remote-server.js'
import { UNKNOWN_PLUGIN } from '../../wire/remote-server.js'

/** 白名单勾选状态：未设置（全量）/ 部分勾选 / 全部勾选。 */
export type WhitelistState = 'all' | 'none' | 'partial'

/**
 * 由「生效白名单」与「候选清单」推出整体勾选状态。
 *
 * `undefined` 表示「未设置 = 全量」，此时所有候选都算勾上（与老行为一致）。
 */
export function whitelistState(syncPlugins: readonly string[] | undefined, available: readonly string[]): WhitelistState {
  if (available.length === 0) return 'none'
  if (syncPlugins === undefined) return 'all'
  const allowed = new Set(syncPlugins)
  const checked = available.filter((name) => allowed.has(name)).length
  if (checked === 0) return 'none'
  return checked === available.length ? 'all' : 'partial'
}

/** 某插件在界面上是否显示为「已勾选」（未设置白名单时一律勾选）。 */
export function isChecked(syncPlugins: readonly string[] | undefined, name: string): boolean {
  return syncPlugins === undefined ? true : syncPlugins.includes(name)
}

/**
 * 点一次勾选框后的新白名单。
 *
 * 关键：从未设置（全量）状态开始操作时，必须先「具体化成 available 全选」再增删，
 * 否则取消勾选一个会得到 `[那一个]`（语义完全反了）。
 */
export function togglePlugin(
  syncPlugins: readonly string[] | undefined,
  available: readonly string[],
  name: string,
  checked: boolean
): string[] {
  const base = new Set(syncPlugins === undefined ? available : syncPlugins)
  if (checked) base.add(name)
  else base.delete(name)
  // 保持候选顺序，输出稳定；候选外的名字（历史残留）追加在末尾。
  const ordered = available.filter((item) => base.has(item))
  for (const item of base) if (!available.includes(item)) ordered.push(item)
  return ordered
}

/** 全选 / 全不选。 */
export function setAllPlugins(available: readonly string[], checked: boolean): string[] {
  return checked ? [...available] : []
}

/** 禁用列表的增删（返回新数组，保持排序稳定）。 */
export function toggleDisabled(disabled: readonly string[], name: string, enabled: boolean): string[] {
  const set = new Set(disabled)
  if (enabled) set.delete(name)
  else set.add(name)
  return [...set].sort()
}

/**
 * 全局排除列表的增删（插件页「加入 / 移出全局排除」快捷按钮用）。
 *
 * 与 `toggleDisabled` 的区别：这里保持插入顺序（不排序），因为设置页里
 * 列表顺序就是用户添加的顺序，排序会让刚加的条目跳位置。
 */
export function toggleExclude(current: readonly string[], name: string, add: boolean): string[] {
  const set = new Set(current)
  if (add) {
    if (set.has(name)) return [...current]
    return [...current, name]
  }
  return current.filter((item) => item !== name)
}

/**
 * 把工具组拆成「可切换的插件组」与「未归因组」。
 *
 * 未归因组单独展示且不可关闭：归因失败时用户至少能看到「这些工具还在，只是不知道
 * 属于谁」，而不是以为工具丢了。
 */
export function splitGroups(groups: readonly RemotePluginGroup[]): {
  plugins: RemotePluginGroup[]
  unknown?: RemotePluginGroup
} {
  const unknown = groups.find((group) => group.pluginName === UNKNOWN_PLUGIN)
  return {
    plugins: groups.filter((group) => group.pluginName !== UNKNOWN_PLUGIN),
    ...(unknown === undefined ? {} : { unknown })
  }
}

/** 工具总数（卡片角标用）。 */
export function toolCount(view: RemotePluginsView | undefined): number {
  if (view === undefined) return 0
  return view.groups.reduce((sum, group) => sum + group.tools.length, 0)
}

/** 该插件是否属于「默认不建议同步」名单（UI 显示提示）。 */
export function localOnlyReasonOf(view: RemotePluginsView | undefined, name: string): string | undefined {
  return view?.localOnly.find((entry) => entry.name === name)?.reason
}

/** 「插件」页左侧的一台远程主机。 */
export interface HostEntry {
  hostKey: string
  /** 该主机下挂的 Server 模式工作区数。 */
  workspaces: number
  /** 工作区标题（悬停提示用）。 */
  titles: string[]
}

/**
 * 把 Server 模式工作区按主机归并（同一 hostKey 只保留一行）。
 *
 * 插件是主机级的：一台机器一个远端进程、一份安装清单，所以左侧列表必须按主机去重，
 * 否则同一台机器的多个工作区会各显示一行、看起来像多份插件清单。
 * 只收 `server.enabled === true` 且带 `hostKey` 的工作区；结果按 hostKey 排序保证稳定。
 */
export function groupHosts(
  workspaces: ReadonlyArray<{ title: string; server?: { enabled: boolean; hostKey?: string } | undefined }>
): HostEntry[] {
  const map = new Map<string, HostEntry>()
  for (const workspace of workspaces) {
    const server = workspace.server
    if (server === undefined || !server.enabled) continue
    const hostKey = server.hostKey
    if (hostKey === undefined) continue
    const entry = map.get(hostKey)
    if (entry === undefined) map.set(hostKey, { hostKey, workspaces: 1, titles: [workspace.title] })
    else {
      entry.workspaces += 1
      entry.titles.push(workspace.title)
    }
  }
  return [...map.values()].sort((a, b) => a.hostKey.localeCompare(b.hostKey))
}
