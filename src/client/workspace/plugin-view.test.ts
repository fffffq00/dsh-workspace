/*
 * @Description: 「插件」页纯展示逻辑的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/plugin-view.test.ts
 */
import { describe, expect, it } from 'vitest'
import { canRemove, canToggle, groupHosts, hostCounts, rowState, splitGroups, toolCount } from './plugin-view.js'
import { UNKNOWN_PLUGIN, type RemoteHostPluginRow, type RemotePluginGroup, type RemotePluginsView } from '../../wire/remote-server.js'

/** 一行远端插件。 */
function row(name: string, extra: Partial<RemoteHostPluginRow> = {}): RemoteHostPluginRow {
  return { name, enabled: true, autoSync: false, ...extra }
}

describe('rowState / canToggle / canRemove', () => {
  it('启用 / 禁用状态', () => {
    expect(rowState(row('a'))).toBe('enabled')
    expect(rowState(row('a', { enabled: false }))).toBe('disabled')
  })

  it('没有阻断原因时允许启停与卸载', () => {
    expect(canToggle(row('a'))).toBe(true)
    expect(canRemove(row('a'))).toBe(true)
  })

  it('带阻断原因时不允许', () => {
    expect(canToggle(row('a', { toggleBlockedReason: 'x' }))).toBe(false)
    expect(canRemove(row('a', { uninstallBlockedReason: 'y' }))).toBe(false)
  })
})

describe('hostCounts', () => {
  it('统计总数与启用 / 禁用数', () => {
    expect(hostCounts([row('a'), row('b', { enabled: false })])).toEqual({ total: 2, enabled: 1, disabled: 1 })
    expect(hostCounts([])).toEqual({ total: 0, enabled: 0, disabled: 0 })
  })
})

describe('splitGroups', () => {
  const group = (pluginName: string, tools: string[]): RemotePluginGroup => ({ pluginName, tools, installed: true, enabled: true })

  it('把 unknown 单独拆出来', () => {
    const { plugins, unknown } = splitGroups([group('a', ['x']), group(UNKNOWN_PLUGIN, ['y'])])
    expect(plugins.map((g) => g.pluginName)).toEqual(['a'])
    expect(unknown?.tools).toEqual(['y'])
  })

  it('没有 unknown 时不返回该字段', () => {
    const { plugins, unknown } = splitGroups([group('a', ['x'])])
    expect(plugins).toHaveLength(1)
    expect(unknown).toBeUndefined()
  })
})

describe('toolCount', () => {
  it('未加载时为 0', () => {
    expect(toolCount(undefined)).toBe(0)
  })

  it('累加所有组的工具数', () => {
    const view = {
      groups: [
        { pluginName: 'a', tools: ['x', 'y'], installed: true, enabled: true },
        { pluginName: 'b', tools: ['z'], installed: true, enabled: true }
      ]
    } as unknown as RemotePluginsView
    expect(toolCount(view)).toBe(3)
  })
})

describe('groupHosts', () => {
  const server = (hostKey?: string, enabled = true) => ({ enabled, hostKey })

  it('同一主机的多个工作区合并为一行并计数', () => {
    const rows = groupHosts([
      { title: 'a', server: server('root@h:22') },
      { title: 'b', server: server('root@h:22') },
      { title: 'c', server: server('root@other:22') }
    ])
    expect(rows).toEqual([
      { hostKey: 'root@h:22', workspaces: 2, titles: ['a', 'b'] },
      { hostKey: 'root@other:22', workspaces: 1, titles: ['c'] }
    ])
  })

  it('轻量 SSH 工作区与本地工作区都不出现', () => {
    const rows = groupHosts([
      { title: 'local' },
      { title: 'agentless', server: { enabled: false } },
      { title: 'off', server: server('root@h:22', false) }
    ])
    expect(rows).toEqual([])
  })

  it('没有 hostKey 的残缺视图被跳过', () => {
    expect(groupHosts([{ title: 'x', server: server(undefined) }])).toEqual([])
  })

  it('按 hostKey 排序，输入顺序不影响结果', () => {
    const rows = groupHosts([
      { title: 'z', server: server('root@z:22') },
      { title: 'a', server: server('root@a:22') }
    ])
    expect(rows.map((row) => row.hostKey)).toEqual(['root@a:22', 'root@z:22'])
  })
})
