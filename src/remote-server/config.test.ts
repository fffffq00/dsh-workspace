/*
 * @Description: serverMode 配置归一化与同步开关判定的测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/config.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SERVER_CONFIG,
  disabledPluginSet,
  effectiveSyncPlugins,
  filterByWhitelist,
  hostKeyOf,
  looksLikeWindowsPath,
  normalizeServerConfig,
  pluginInWhitelist,
  shouldRegisterWorkspace,
  shouldSyncProfile,
  toggleExcludePlugin,
  type RemoteServerConfig
} from './config.js'

describe('同步开关判定', () => {
  const base: RemoteServerConfig = { enabled: true, submode: 'full-proxy' }

  it('full-proxy 缺省两项都同步', () => {
    expect(shouldSyncProfile(base)).toBe(true)
    expect(shouldRegisterWorkspace(base)).toBe(true)
  })

  it('tool-offload 永不把凭据 / 工作区推到远端', () => {
    const offload: RemoteServerConfig = { ...base, submode: 'tool-offload' }
    expect(shouldSyncProfile(offload)).toBe(false)
    expect(shouldRegisterWorkspace(offload)).toBe(false)
    // 即使显式写了 true 也不生效（子模式优先级更高）
    expect(shouldSyncProfile({ ...offload, autoSyncProfile: true })).toBe(false)
    expect(shouldRegisterWorkspace({ ...offload, autoRegisterWorkspace: true })).toBe(false)
  })

  it('用户显式关闭时不���步', () => {
    expect(shouldSyncProfile({ ...base, autoSyncProfile: false })).toBe(false)
    expect(shouldRegisterWorkspace({ ...base, autoRegisterWorkspace: false })).toBe(false)
  })

  it('未启用的配置不做任何同步', () => {
    const disabled: RemoteServerConfig = { enabled: false, submode: 'full-proxy' }
    expect(shouldSyncProfile(disabled)).toBe(false)
    expect(shouldRegisterWorkspace(disabled)).toBe(false)
  })

  it('默认配置与判定一致', () => {
    const config = { ...DEFAULT_SERVER_CONFIG }
    expect(shouldSyncProfile(config)).toBe(true)
    expect(shouldRegisterWorkspace(config)).toBe(true)
  })
})

describe('normalizeServerConfig 向后兼容', () => {
  it('缺字段 / 非法字段归一成默认值', () => {
    expect(normalizeServerConfig(undefined)).toBeUndefined()
    expect(normalizeServerConfig(null)).toBeUndefined()
    expect(normalizeServerConfig('nope')).toBeUndefined()
    const normalized = normalizeServerConfig({})
    expect(normalized).toBeDefined()
    expect(normalized?.submode).toBe('full-proxy')
    expect(normalized?.enabled).toBe(true)
    // 开关缺省时保持 undefined：默认值由使用侧（gateway / shouldSyncProfile）决定，
    // 这样「老绑定没有该字段」与「用户显式写了 false」在存储上可区分。
    expect(normalized?.autoSyncPlugins).toBeUndefined()
    expect(normalized?.autoSyncProfile).toBeUndefined()
    expect(normalized?.autoRegisterWorkspace).toBeUndefined()
  })

  it('保留显式关闭的开关', () => {
    const normalized = normalizeServerConfig({
      enabled: true,
      submode: 'full-proxy',
      autoSyncProfile: false,
      autoRegisterWorkspace: false,
      syncMemory: true
    })
    expect(normalized?.autoSyncProfile).toBe(false)
    expect(normalized?.autoRegisterWorkspace).toBe(false)
    expect(normalized?.syncMemory).toBe(true)
  })

  it('非法 submode 退回 full-proxy', () => {
    expect(normalizeServerConfig({ enabled: true, submode: 'weird' })?.submode).toBe('full-proxy')
    expect(normalizeServerConfig({ enabled: true, submode: 'tool-offload' })?.submode).toBe('tool-offload')
  })
})

describe('路径与主机键工具', () => {
  it('looksLikeWindowsPath 识别盘符与反斜杠', () => {
    expect(looksLikeWindowsPath('C:\\Users\\x')).toBe(true)
    expect(looksLikeWindowsPath('D:/data')).toBe(true)
    expect(looksLikeWindowsPath('\\\\server\\share')).toBe(true)
    expect(looksLikeWindowsPath('/root/test')).toBe(false)
  })

  it('hostKeyOf 规范化 user@host:port', () => {
    expect(hostKeyOf({ hostname: '10.7.30.150', port: 32093, username: 'root' })).toBe('root@10.7.30.150:32093')
    // 缺 username 时补默认 root，缺 port 时补 22（与远端引导器的判断保持一致）
    expect(hostKeyOf({ hostname: 'h', port: 22 })).toBe('root@h:22')
    expect(hostKeyOf({ hostname: 'H' })).toBe('root@h:22')
  })
})

describe('全局默认排除与生效清单（并集）', () => {
  const available = ['dsh-code-index', 'dsh-code-graph', 'dsh-free-search', 'billion-context']
  const defaults = ['dsh-free-search', 'billion-context']

  it('主机没有额外勾选时 = 全量减去全局排除', () => {
    expect(effectiveSyncPlugins({ enabled: true, submode: 'tool-offload' }, defaults, available)).toEqual([
      'dsh-code-index',
      'dsh-code-graph'
    ])
  })

  it('全局排除为空时回到全量（老行为）', () => {
    expect(effectiveSyncPlugins(undefined, [], available)).toEqual(available)
  })

  it('本地新增自动同步的插件会自动进入已有主机的最终清单', () => {
    const before = effectiveSyncPlugins({ enabled: true, submode: 'tool-offload', syncPlugins: ['dsh-extra'] }, defaults, available)
    // 本地把 dsh-free-search 打开自动同步：从全局排除名单里移出。
    const after = effectiveSyncPlugins({ enabled: true, submode: 'tool-offload', syncPlugins: ['dsh-extra'] }, ['billion-context'], available)
    expect(before).toEqual(['dsh-code-index', 'dsh-code-graph', 'dsh-extra'])
    expect(after).toEqual(['dsh-code-index', 'dsh-code-graph', 'dsh-free-search', 'dsh-extra'])
  })

  it('主机额外勾选与本地清单取并集，互不覆盖', () => {
    const explicit: RemoteServerConfig = {
      enabled: true,
      submode: 'tool-offload',
      syncPlugins: ['dsh-free-search', 'dsh-extra']
    }
    // dsh-free-search 本来就在本地排除里 → 由主机额外勾选补回；其余保持本地基线。
    expect(effectiveSyncPlugins(explicit, defaults, available)).toEqual([
      'dsh-code-index',
      'dsh-code-graph',
      'dsh-free-search',
      'dsh-extra'
    ])
  })

  it('老数据里的白名单快照会被减掉基线，只留真正额外的部分', () => {
    const legacy: RemoteServerConfig = {
      enabled: true,
      submode: 'tool-offload',
      syncPlugins: ['dsh-code-index', 'dsh-code-graph', 'dsh-extra']
    }
    const effective = effectiveSyncPlugins(legacy, defaults, available)
    // 结果与基线相同，不会把已移出自动同步的插件继续装回去。
    expect(effective).toEqual(['dsh-code-index', 'dsh-code-graph', 'dsh-extra'])
    expect(effective.filter((name) => !['dsh-code-index', 'dsh-code-graph'].includes(name))).toEqual(['dsh-extra'])
  })

  it('主机空白名单 + 本地排除全部 = 一个都不装', () => {
    expect(effectiveSyncPlugins({ enabled: true, submode: 'tool-offload', syncPlugins: [] }, available, available)).toEqual([])
  })

  it('候选为空时只剩主机额外勾选；都没有则空清单', () => {
    expect(effectiveSyncPlugins(undefined, defaults, [])).toEqual([])
    expect(effectiveSyncPlugins({ enabled: true, submode: 'tool-offload', syncPlugins: ['x'] }, defaults, [])).toEqual(['x'])
  })

  it('pluginInWhitelist / filterByWhitelist 按并集判定', () => {
    const config: RemoteServerConfig = { enabled: true, submode: 'tool-offload', syncPlugins: ['dsh-free-search'] }
    expect(pluginInWhitelist(config, 'dsh-code-index', defaults, available)).toBe(true)
    expect(pluginInWhitelist(config, 'dsh-free-search', defaults, available)).toBe(true)
    expect(pluginInWhitelist(config, 'billion-context', defaults, available)).toBe(false)
    expect(filterByWhitelist(config, available, defaults, available)).toEqual([
      'dsh-code-index',
      'dsh-code-graph',
      'dsh-free-search'
    ])
  })

  it('toggleExcludePlugin 增删去重且保持顺序', () => {
    expect(toggleExcludePlugin(defaults, 'dsh-skill-hub', true)).toEqual([...defaults, 'dsh-skill-hub'])
    expect(toggleExcludePlugin(defaults, 'dsh-free-search', true)).toEqual(defaults)
    expect(toggleExcludePlugin(defaults, 'dsh-free-search', false)).toEqual(['billion-context'])
    expect(toggleExcludePlugin(defaults, '  ', true)).toEqual(defaults)
  })

  it('disabledPluginSet 与工作区禁用集合为空', () => {
    expect(disabledPluginSet(undefined).size).toBe(0)
    expect(disabledPluginSet({ enabled: true, submode: 'tool-offload', disabledPlugins: ['x'] }).has('x')).toBe(true)
  })
})
