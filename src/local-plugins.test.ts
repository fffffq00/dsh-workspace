/*
 * @Description: 「插件 → 本地」视图的过滤与开关逻辑单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/local-plugins.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isInternalEntry, isSystemPlugin, LocalPluginError, readInstalledPlugins, readLocalPlugins, setLocalPluginEnabled } from './local-plugins.js'
import type { PluginManagerToggleLike, PluginRowLike } from './better-sidebar.js'

/** 一行宿主插件（moduleName 必填，其余按需覆盖）。 */
function row(moduleName: string, extra: Partial<PluginRowLike> = {}): PluginRowLike {
  return { entryId: `entry-${moduleName}`, moduleName, enabled: true, ...extra }
}

function manager(rows: PluginRowLike[]): PluginManagerToggleLike {
  return {
    listPlugins: async () => rows,
    setPluginEnabled: async () => ({ application: 'applied' })
  }
}

/** 造一个临时 profile 目录（只写 package.json）。 */
const dirs: string[] = []
function profile(dependencies: Record<string, string>, bundles?: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dshws-profile-'))
  dirs.push(dir)
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-web', private: true, dependencies, ...(bundles === undefined ? {} : { dsh: { profile: { bundles } } }) }, null, 2)
  )
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('isSystemPlugin', () => {
  it('@deepseek-ai/* 全部算内置系统组件', () => {
    expect(isSystemPlugin('@deepseek-ai/dsh-client-ui-sidebar-files')).toBe(true)
    expect(isSystemPlugin('@deepseek-ai/dsh-client-ui-settings-plugins')).toBe(true)
    expect(isSystemPlugin('@deepseek-ai/dsh-plugin-manager')).toBe(true)
  })

  it('第三方包不算内置（含带 scope 的第三方）', () => {
    expect(isSystemPlugin('dsh-code-index')).toBe(false)
    expect(isSystemPlugin('billion-context')).toBe(false)
    expect(isSystemPlugin('@lovedolove/dsh-codebase-memory-mcp')).toBe(false)
    expect(isSystemPlugin('@yh4922/dsh-workspace')).toBe(false)
  })

  it('宿主若给出 isBuiltin: true，一律按内置处理', () => {
    expect(isSystemPlugin('dsh-code-index', true)).toBe(true)
    expect(isSystemPlugin('dsh-code-index', false)).toBe(false)
    expect(isSystemPlugin('dsh-code-index', undefined)).toBe(false)
  })

  it('只有 @deepseek-ai 前缀才算内置，相似前缀不误杀', () => {
    expect(isSystemPlugin('@deepseek-ai-extra/x')).toBe(false)
    expect(isSystemPlugin('deepseek-ai-x')).toBe(false)
  })
})

describe('isInternalEntry', () => {
  it('cordis: 保留前缀与空名都是宿主内部项', () => {
    expect(isInternalEntry('cordis:include')).toBe(true)
    expect(isInternalEntry('cordis:group')).toBe(true)
    expect(isInternalEntry('   ')).toBe(true)
  })

  it('真实插件名不算内部项', () => {
    expect(isInternalEntry('dsh-code-index')).toBe(false)
    expect(isInternalEntry('@yh4922/dsh-workspace')).toBe(false)
  })
})

describe('readInstalledPlugins', () => {
  it('只取第三方依赖：排除 @deepseek-ai/*、本插件自身与本机路径包', () => {
    const dir = profile({
      '@deepseek-ai/dsh-base': '0.2.0',
      '@yh4922/dsh-workspace': 'link:E:/GitHub/dsh-workspace',
      'dsh-code-index': '^0.14.1',
      'dsh-stochastic-thinking': 'link:E:/GitHub/dsh-stochastic-thinking',
      '@lovedolove/dsh-codebase-memory-mcp': '0.1.10'
    })
    expect(readInstalledPlugins(dir).map((entry) => entry.name)).toEqual(['@lovedolove/dsh-codebase-memory-mcp', 'dsh-code-index'])
  })

  it('bundles 里出现、dependencies 没有的第三方包也算已安装', () => {
    const dir = profile({}, ['dsh-skill-hub'])
    expect(readInstalledPlugins(dir).map((entry) => entry.name)).toEqual(['dsh-skill-hub'])
  })

  it('profile 不存在时返回空数组', () => {
    expect(readInstalledPlugins(path.join(tmpdir(), 'dshws-not-exist-xyz'))).toEqual([])
  })
})

describe('readLocalPlugins', () => {
  it('宿主 pluginManager 缺席时返回 available:false，但仍给出磁盘清单', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1' })
    const view = await readLocalPlugins(undefined, ['a'], { profileDir: dir })
    expect(view.available).toBe(false)
    expect(view.excluded).toEqual(['a'])
    expect(view.rows.map((item) => item.name)).toEqual(['dsh-code-index'])
    expect(view.rows[0]).toMatchObject({ enabled: true, running: false })
  })

  it('listPlugins 抛错时同样退化为 unavailable，不把异常抛给界面', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1' })
    const pm: PluginManagerToggleLike = {
      listPlugins: async () => {
        throw new Error('boom')
      }
    }
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.available).toBe(false)
    expect(view.rows.map((item) => item.name)).toEqual(['dsh-code-index'])
  })

  it('过滤掉全部 @deepseek-ai/* 内置组件与 cordis: 内部项', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1' })
    const pm = manager([
      row('cordis:include'),
      row('@deepseek-ai/dsh-client-ui-sidebar-files'),
      row('@deepseek-ai/dsh-client-ui-settings-plugins'),
      row('dsh-code-index')
    ])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.available).toBe(true)
    expect(view.rows.map((item) => item.name)).toEqual(['dsh-code-index'])
  })

  it('【Bug1 回归】插件被禁用、运行时条目消失后，仍留在本地列表里显示为未启动', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1', 'dsh-skill-hub': '0.3.40' })
    // 运行时只剩 dsh-skill-hub：dsh-code-index 已被禁用并被 HMR 摘掉。
    const pm = manager([row('dsh-skill-hub')])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows.map((item) => [item.name, item.enabled, item.running])).toEqual([
      ['dsh-code-index', true, false],
      ['dsh-skill-hub', true, true]
    ])
  })

  it('运行时给出 enabled:false 时按禁用展示', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1' })
    const pm = manager([row('dsh-code-index', { enabled: false })])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows[0]).toMatchObject({ name: 'dsh-code-index', enabled: false, running: false })
  })

  it('磁盘清单为空时退回纯运行时视图', async () => {
    const dir = profile({})
    const pm = manager([row('dsh-plugin'), row('cordis:include')])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows.map((item) => item.name)).toEqual(['dsh-plugin'])
  })

  it('自动同步 = 在磁盘清单里且不在排除名单里；排除名单原样回传', async () => {
    const dir = profile({ 'dsh-code-index': '^0.14.1', 'dsh-skill-hub': '0.3.40' })
    const pm = manager([row('dsh-code-index'), row('dsh-skill-hub')])
    const view = await readLocalPlugins(pm, ['dsh-skill-hub', 'not-installed-here'], { profileDir: dir })
    expect(view.rows.map((item) => [item.name, item.sync, item.syncable])).toEqual([
      ['dsh-code-index', true, true],
      ['dsh-skill-hub', false, true]
    ])
    expect(view.excluded).toEqual(['dsh-skill-hub', 'not-installed-here'])
  })

  it('本地启用状态与只读原因透传', async () => {
    const dir = profile({ 'dsh-plugin': '^2.4.4' })
    const pm = manager([row('dsh-plugin', { enabled: false, readOnlyReason: 'management-required' })])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows[0]).toMatchObject({ name: 'dsh-plugin', enabled: false, readOnlyReason: 'management-required' })
  })

  it('展示元数据：字符串与多语言对象都保留，脏值丢弃', async () => {
    const dir = profile({ a: '1.0.0', b: '1.0.0' })
    const pm = manager([
      { ...row('a'), meta: { title: '标题', description: { zh: '描述', en: 'desc' } } } as PluginRowLike,
      { ...row('b'), meta: { title: 42, description: { zh: 1 } } } as unknown as PluginRowLike
    ])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows.find((item) => item.name === 'a')).toMatchObject({ title: '标题', description: { zh: '描述', en: 'desc' } })
    expect(view.rows.find((item) => item.name === 'b')).not.toHaveProperty('title')
    expect(view.rows.find((item) => item.name === 'b')).not.toHaveProperty('description')
  })

  it('按包名排序，结果稳定', async () => {
    const dir = profile({ 'z-plugin': '1.0.0', 'a-plugin': '1.0.0', 'm-plugin': '1.0.0' })
    const pm = manager([row('z-plugin'), row('a-plugin'), row('m-plugin')])
    const view = await readLocalPlugins(pm, [], { profileDir: dir })
    expect(view.rows.map((item) => item.name)).toEqual(['a-plugin', 'm-plugin', 'z-plugin'])
  })
})

describe('setLocalPluginEnabled', () => {
  it('pluginManager 缺席时抛 LocalPluginError', async () => {
    await expect(setLocalPluginEnabled(undefined, 'x', true)).rejects.toBeInstanceOf(LocalPluginError)
  })

  it('找不到该行时拒绝（列表已变化）', async () => {
    await expect(setLocalPluginEnabled(manager([row('a')]), 'nope', true)).rejects.toBeInstanceOf(LocalPluginError)
  })

  it('只读行拒绝修改', async () => {
    const pm = manager([row('a', { readOnlyReason: 'unaddressable' })])
    await expect(setLocalPluginEnabled(pm, 'entry-a', false)).rejects.toBeInstanceOf(LocalPluginError)
  })

  it('正常路径返回 application，失败时带上诊断', async () => {
    const ok = manager([row('a')])
    await expect(setLocalPluginEnabled(ok, 'entry-a', false)).resolves.toEqual({ application: 'applied' })

    const failing: PluginManagerToggleLike = {
      listPlugins: async () => [row('a')],
      setPluginEnabled: async () => ({ application: 'failed', error: { code: 'host-module', diagnostic: 'restart required' } })
    }
    await expect(setLocalPluginEnabled(failing, 'entry-a', false)).resolves.toEqual({
      application: 'failed',
      error: 'host-module: restart required'
    })
  })

  it('【Bug1 回归】传入的是包名（禁用后 entryId 已不存在）时，按包名找到条目再切换', async () => {
    const calls: Array<[string, boolean]> = []
    const pm: PluginManagerToggleLike = {
      listPlugins: async () => [row('dsh-code-index')],
      setPluginEnabled: async (entryId, enabled) => {
        calls.push([entryId, enabled])
        return { application: 'applied' }
      }
    }
    await expect(setLocalPluginEnabled(pm, 'dsh-code-index', true)).resolves.toEqual({ application: 'applied' })
    expect(calls).toEqual([['entry-dsh-code-index', true]])
  })

  it('拒绝禁用本插件自身（绕过 UI 时的兜底，且不会真的调用宿主）', async () => {
    const calls: string[] = []
    const pm: PluginManagerToggleLike = {
      listPlugins: async () => [row('@yh4922/dsh-workspace')],
      setPluginEnabled: async (entryId) => {
        calls.push(entryId)
        return { application: 'applied' }
      }
    }
    await expect(setLocalPluginEnabled(pm, 'entry-@yh4922/dsh-workspace', false)).rejects.toThrow(/不能在这里禁用/)
    expect(calls).toEqual([])
  })
})

describe('本插件自身的只读保护', () => {
  it('列表里本插件带 readOnlyReason（前端据此置灰并显示「必需」）', async () => {
    const dir = profile({ '@yh4922/dsh-workspace': 'file:/x', 'dsh-code-index': '^0.14.1' })
    const view = await readLocalPlugins(manager([row('@yh4922/dsh-workspace'), row('dsh-code-index')]), [], { profileDir: dir })
    const self = view.rows.find((item) => item.name === '@yh4922/dsh-workspace')
    const other = view.rows.find((item) => item.name === 'dsh-code-index')
    expect(self?.readOnlyReason).toContain('远程')
    // 其它插件不受影响。
    expect(other?.readOnlyReason).toBeUndefined()
  })

  it('本插件不在自动同步清单里（同步开关本就是灰的）', async () => {
    const dir = profile({ '@yh4922/dsh-workspace': 'file:/x' })
    const view = await readLocalPlugins(manager([row('@yh4922/dsh-workspace')]), [], { profileDir: dir })
    const self = view.rows.find((item) => item.name === '@yh4922/dsh-workspace')
    expect(self?.syncable).toBe(false)
    expect(self?.sync).toBe(false)
  })
})
