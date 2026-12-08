/*
 * @Description: 全局「默认不同步插件」偏好的读写与回退测试
 * @FilePath: /dsh-workspace/src/prefs.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { defaultExcludeNames } from './remote-server/plugin-catalog.js'
import { PrefsStore, prefsFile } from './prefs.js'

let sandbox: string

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-prefs-'))
  process.env.DSH_HOME = sandbox
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(sandbox, { recursive: true, force: true })
})

describe('defaultExcludeSyncPlugins 偏好', () => {
  it('首次未设置时预填内置默认排除名单', () => {
    const prefs = new PrefsStore()
    expect(prefs.get().defaultExcludeSyncPlugins).toEqual(defaultExcludeNames())
    expect(prefs.get().defaultExcludeSyncPlugins).toContain('dsh-progress-rules')
    expect(prefs.get().defaultExcludeSyncPlugins).toContain('dsh-turn-rewind')
  })

  it('显式 [] 保持为空，不会被默认值覆盖', () => {
    const store = new PrefsStore()
    store.setDefaultExcludeSyncPlugins([])
    expect(store.get().defaultExcludeSyncPlugins).toEqual([])
    // 新实例从磁盘重读也必须是 []。
    expect(new PrefsStore().get().defaultExcludeSyncPlugins).toEqual([])
  })

  it('缺失字段的老 prefs.json 回退到默认名单', () => {
    mkdirSync(path.dirname(prefsFile()), { recursive: true })
    writeFileSync(prefsFile(), JSON.stringify({ ignore: [], takeoverAddWorkspace: false }))
    expect(new PrefsStore().get().defaultExcludeSyncPlugins).toEqual(defaultExcludeNames())
  })

  it('损坏的 prefs.json 整体回退默认值', () => {
    mkdirSync(path.dirname(prefsFile()), { recursive: true })
    writeFileSync(prefsFile(), '{ not json')
    expect(new PrefsStore().get().defaultExcludeSyncPlugins).toEqual(defaultExcludeNames())
  })

  it('保存剔除非字符串、去空去重，并原子落盘', () => {
    const store = new PrefsStore()
    store.setDefaultExcludeSyncPlugins(['a', '', '  b  ', 'a', 42 as unknown as string])
    expect(store.get().defaultExcludeSyncPlugins).toEqual(['a', 'b'])
    const onDisk = JSON.parse(readFileSync(prefsFile(), 'utf8')) as { defaultExcludeSyncPlugins: string[] }
    expect(onDisk.defaultExcludeSyncPlugins).toEqual(['a', 'b'])
    expect(existsSync(prefsFile())).toBe(true)
  })

  it('恢复默认名单', () => {
    const store = new PrefsStore()
    store.setDefaultExcludeSyncPlugins([])
    store.resetDefaultExcludeSyncPlugins()
    expect(store.get().defaultExcludeSyncPlugins).toEqual(defaultExcludeNames())
  })
})
