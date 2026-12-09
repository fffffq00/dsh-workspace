/*
 * @Description: 「插件」页的纯展示逻辑（主机分组、行状态推导）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/plugin-view.ts
 *
 * 全部是纯函数，方便单测；组件只负责渲染与发请求。
 *
 * 语义已从「全量镜像 + 并集继承锁定」改为「远端实际安装清单 + 独立管理」：
 * 这里不再有「勾选 / 继承 / 额外勾选」的概念，只剩「远端这一行现在是什么状态」。
 */
import type { RemoteHostPluginRow, RemotePluginGroup, RemotePluginsView } from '../../wire/remote-server.js'
import { UNKNOWN_PLUGIN } from '../../wire/remote-server.js'

/** 某一行在界面上的状态文案键。 */
export type RowState = 'enabled' | 'disabled' | 'pending'

/** 一行插件的展示状态：远端已启用 / 远端已禁用 / 本地自动同步但远端还没装。 */
export function rowState(row: RemoteHostPluginRow): RowState {
  return row.enabled ? 'enabled' : 'disabled'
}

/** 是否允许在界面里切换这一行的启停。 */
export function canToggle(row: RemoteHostPluginRow): boolean {
  return row.toggleBlockedReason === undefined
}

/** 是否允许在界面里卸载这一行。 */
export function canRemove(row: RemoteHostPluginRow): boolean {
  return row.uninstallBlockedReason === undefined
}

/** 远端列表里已启用 / 已禁用的数量（页头摘要用）。 */
export function hostCounts(rows: readonly RemoteHostPluginRow[]): { total: number; enabled: number; disabled: number } {
  const enabled = rows.filter((row) => row.enabled).length
  return { total: rows.length, enabled, disabled: rows.length - enabled }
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
