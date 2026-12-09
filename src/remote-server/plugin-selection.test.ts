/*
 * @Description: 插件白名单 / 禁用列表的语义测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/plugin-selection.test.ts
 *
 * 这里的每条断言都对应一个「会让用户困惑」的边界：
 * 未设置白名单 ≠ 白名单为空、禁用列表不写回 = 全部启用、归因失败不能被过滤。
 */
import { describe, expect, it } from 'vitest'
import {
  disabledPluginSet,
  filterByWhitelist,
  normalizeServerConfig,
  pluginEnabled,
  pluginInWhitelist,
  pluginListOf,
  PLUGIN_LIST_MAX,
  serializeServerConfig
} from './config.js'
import { selectOffloadTools } from './offload.js'
import type { RemoteToolSchema } from './offload.js'
import { groupToolsByPlugin } from './host.js'
import { UNKNOWN_PLUGIN } from '../wire/remote-server.js'

const schema = (name: string, pluginName?: string): RemoteToolSchema => ({
  name,
  description: `${name} tool`,
  parameters: { type: 'object', properties: {} },
  ...(pluginName === undefined ? {} : { pluginName })
})

describe('pluginListOf', () => {
  it('非数组一律视为「未设置」，而不是空列表', () => {
    expect(pluginListOf(undefined)).toBeUndefined()
    expect(pluginListOf(null)).toBeUndefined()
    expect(pluginListOf('dsh-code-index')).toBeUndefined()
    expect(pluginListOf(42)).toBeUndefined()
    expect(pluginListOf({ 0: 'a' })).toBeUndefined()
  })

  it('空数组保留为 []，与 undefined 语义完全不同', () => {
    expect(pluginListOf([])).toEqual([])
    expect(pluginListOf([''])).toEqual([])
    expect(pluginListOf(['  '])).toEqual([])
  })

  it('trim、去空、去重、保序', () => {
    expect(pluginListOf([' b ', 'a', 'b', '', '  '])).toEqual(['b', 'a'])
  })

  it('超出上限时截断而不是丢弃整份清单', () => {
    const many = Array.from({ length: PLUGIN_LIST_MAX + 10 }, (_, i) => `p${i}`)
    expect(pluginListOf(many)).toHaveLength(PLUGIN_LIST_MAX)
  })

  it('非字符串元素被忽略', () => {
    expect(pluginListOf(['a', 1, null, { x: 1 }, 'b'])).toEqual(['a', 'b'])
  })
})

describe('同步清单的并集语义', () => {
  const base = { enabled: true, submode: 'tool-offload' as const }
  const available = ['dsh-code-index', 'dsh-code-graph', 'dsh-free-search']
  const defaults = ['dsh-free-search']

  it('未保存额外勾选 = 本地自动同步清单', () => {
    const config = normalizeServerConfig(base)
    expect(pluginInWhitelist(config, 'dsh-code-index', defaults, available)).toBe(true)
    expect(pluginInWhitelist(config, 'dsh-free-search', defaults, available)).toBe(false)
    expect(filterByWhitelist(config, ['dsh-free-search', 'dsh-code-index'], defaults, available)).toEqual(['dsh-code-index'])
  })

  it('额外勾选可以把本地关掉自动同步的插件补回来', () => {
    const config = normalizeServerConfig({ ...base, syncPlugins: ['dsh-free-search'] })
    expect(pluginInWhitelist(config, 'dsh-free-search', defaults, available)).toBe(true)
    expect(pluginInWhitelist(config, 'dsh-code-index', defaults, available)).toBe(true)
    expect(pluginInWhitelist(config, 'dsh-code-graph', defaults, available)).toBe(true)
  })

  it('额外勾选不会把本地自动同步的插件挤掉', () => {
    const config = normalizeServerConfig({ ...base, syncPlugins: ['only-extra'] })
    expect(filterByWhitelist(config, available, defaults, available)).toEqual(['dsh-code-index', 'dsh-code-graph'])
  })

  it('空额外勾选不写回文件（空数组 = 没有额外项）', () => {
    const none = normalizeServerConfig(base)
    expect(serializeServerConfig(none)).not.toHaveProperty('syncPlugins')
    const empty = normalizeServerConfig({ ...base, syncPlugins: [] })
    expect(empty?.syncPlugins).toEqual([])
    expect(serializeServerConfig(empty)).not.toHaveProperty('syncPlugins')
  })
})

describe('禁用列表语义', () => {
  const config = normalizeServerConfig({ enabled: true, submode: 'tool-offload', disabledPlugins: ['dsh-code-graph'] })

  it('未设置 = 空集合（全部启用）', () => {
    expect(disabledPluginSet(undefined).size).toBe(0)
    expect(pluginEnabled(undefined, 'anything')).toBe(true)
  })

  it('命中禁用集合的插件为 false', () => {
    expect(disabledPluginSet(config).has('dsh-code-graph')).toBe(true)
    expect(pluginEnabled(config, 'dsh-code-graph')).toBe(false)
    expect(pluginEnabled(config, 'dsh-code-index')).toBe(true)
  })

  it('禁用列表不写进序列化（空数组 = 没有禁用项）', () => {
    const cleared = normalizeServerConfig({ enabled: true, submode: 'tool-offload', disabledPlugins: [] })
    expect(serializeServerConfig(cleared)).not.toHaveProperty('disabledPlugins')
  })
})

describe('selectOffloadTools 的插件过滤', () => {
  const schemas = [schema('code_index', 'dsh-code-index'), schema('codegraph', 'dsh-code-graph'), schema('mystery')]

  it('不传禁用集合时全部保留（底座工具除外）', () => {
    expect(selectOffloadTools(schemas).map((s) => s.name)).toEqual(['code_index', 'codegraph', 'mystery'])
  })

  it('禁用某插件后它的工具被过滤', () => {
    const picked = selectOffloadTools(schemas, { disabledPlugins: new Set(['dsh-code-graph']) })
    expect(picked.map((s) => s.name)).toEqual(['code_index', 'mystery'])
  })

  it('未归因的工具永远保留 —— 归因失败不能让工具消失', () => {
    const picked = selectOffloadTools(schemas, { disabledPlugins: new Set([UNKNOWN_PLUGIN, 'dsh-code-index']) })
    // codegraph 属于 dsh-code-graph，没被禁用；mystery 未归因，禁用 unknown 也不该让它消失。
    expect(picked.map((s) => s.name)).toEqual(['codegraph', 'mystery'])
  })

  it('底座工具始终排除（由本插件自己的远程实现负责）', () => {
    const withBase = [...schemas, schema('read', 'dsh-code-index'), schema('bash', 'dsh-code-index')]
    const picked = selectOffloadTools(withBase, { disabledPlugins: new Set() })
    expect(picked.map((s) => s.name)).toEqual(['code_index', 'codegraph', 'mystery'])
  })
})

describe('groupToolsByPlugin', () => {
  it('按插件聚合、组内排序、未归因归到 unknown 且始终启用', () => {
    const groups = groupToolsByPlugin(
      [schema('b', 'p2'), schema('a', 'p2'), schema('x'), schema('c', 'p1')],
      undefined
    )
    expect(groups.map((g) => g.pluginName)).toEqual(['p1', 'p2', UNKNOWN_PLUGIN])
    const p2 = groups.find((g) => g.pluginName === 'p2')
    expect(p2?.tools).toEqual(['a', 'b'])
    expect(p2?.enabled).toBe(true)
    expect(groups.find((g) => g.pluginName === UNKNOWN_PLUGIN)?.enabled).toBe(true)
  })

  it('禁用插件在分组结果里 enabled=false，但工具仍然列出来', () => {
    const config = normalizeServerConfig({ enabled: true, submode: 'tool-offload', disabledPlugins: ['p1'] })
    const groups = groupToolsByPlugin([schema('c', 'p1'), schema('d', 'p2')], config)
    expect(groups.find((g) => g.pluginName === 'p1')).toMatchObject({ enabled: false, tools: ['c'] })
    expect(groups.find((g) => g.pluginName === 'p2')?.enabled).toBe(true)
  })

  it('即使把 unknown 写进禁用列表，它也不会被关掉', () => {
    const config = normalizeServerConfig({ enabled: true, submode: 'tool-offload', disabledPlugins: [UNKNOWN_PLUGIN] })
    const groups = groupToolsByPlugin([schema('x')], config)
    expect(groups[0]).toMatchObject({ pluginName: UNKNOWN_PLUGIN, enabled: true })
  })

  it('空清单得到空分组', () => {
    expect(groupToolsByPlugin([], undefined)).toEqual([])
  })
})
