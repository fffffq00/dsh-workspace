/*
 * @Description: 「插件」页纯展示逻辑的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/plugin-view.test.ts
 */
import { describe, expect, it } from 'vitest'
import { isChecked, setAllPlugins, splitGroups, toggleDisabled, toggleExclude, togglePlugin, toolCount, whitelistState } from './plugin-view.js'
import { UNKNOWN_PLUGIN, type RemotePluginGroup, type RemotePluginsView } from '../../wire/remote-server.js'

const available = ['a', 'b', 'c']

describe('whitelistState', () => {
  it('未设置白名单 = 全部勾选（老行为）', () => {
    expect(whitelistState(undefined, available)).toBe('all')
  })

  it('空白名单 = 全部未勾选', () => {
    expect(whitelistState([], available)).toBe('none')
  })

  it('部分勾选', () => {
    expect(whitelistState(['a'], available)).toBe('partial')
    expect(whitelistState(['a', 'b', 'c'], available)).toBe('all')
  })

  it('候选为空时是 none（没有可勾的东西）', () => {
    expect(whitelistState(undefined, [])).toBe('none')
  })

  it('白名单里含候选之外的名字时，只按候选内命中数判断', () => {
    expect(whitelistState(['a', 'b', 'c', 'gone'], available)).toBe('all')
    expect(whitelistState(['gone'], available)).toBe('none')
  })
})

describe('isChecked', () => {
  it('未设置时一律勾上', () => {
    expect(isChecked(undefined, 'a')).toBe(true)
  })

  it('设置后按名单判断', () => {
    expect(isChecked(['a'], 'a')).toBe(true)
    expect(isChecked(['a'], 'b')).toBe(false)
  })
})

describe('togglePlugin', () => {
  it('从未设置状态取消一个，剩下的仍然勾着（不能变成只剩取消的那个）', () => {
    expect(togglePlugin(undefined, available, 'b', false)).toEqual(['a', 'c'])
  })

  it('从未设置状态再勾一个，等价于全选', () => {
    expect(togglePlugin(undefined, available, 'b', true)).toEqual(['a', 'b', 'c'])
  })

  it('从空白名单勾上一个', () => {
    expect(togglePlugin([], available, 'b', true)).toEqual(['b'])
  })

  it('输出顺序跟随候选顺序，不跟随点击顺序', () => {
    expect(togglePlugin(['c', 'a'], available, 'b', true)).toEqual(['a', 'b', 'c'])
  })

  it('候选外的历史残留项保留在末尾', () => {
    expect(togglePlugin(['gone', 'a'], available, 'b', true)).toEqual(['a', 'b', 'gone'])
  })
})

describe('setAllPlugins', () => {
  it('全选与全不选', () => {
    expect(setAllPlugins(available, true)).toEqual(['a', 'b', 'c'])
    expect(setAllPlugins(available, false)).toEqual([])
  })
})

describe('toggleDisabled', () => {
  it('关闭 = 加入禁用列表', () => {
    expect(toggleDisabled([], 'a', false)).toEqual(['a'])
  })

  it('打开 = 移出禁用列表', () => {
    expect(toggleDisabled(['a', 'b'], 'a', true)).toEqual(['b'])
  })

  it('重复加入不会产生重复项，且结果有序', () => {
    expect(toggleDisabled(['b'], 'a', false)).toEqual(['a', 'b'])
    expect(toggleDisabled(['a', 'a'], 'a', false)).toEqual(['a'])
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

describe('toggleExclude', () => {
  it('加入 / 移出全局排除，去重并保持插入顺序', () => {
    expect(toggleExclude(['a', 'b'], 'c', true)).toEqual(['a', 'b', 'c'])
    expect(toggleExclude(['a', 'b'], 'a', true)).toEqual(['a', 'b'])
    expect(toggleExclude(['a', 'b'], 'a', false)).toEqual(['b'])
    expect(toggleExclude([], 'a', false)).toEqual([])
  })
})
