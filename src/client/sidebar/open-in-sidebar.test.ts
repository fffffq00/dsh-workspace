/*
 * @Description: 侧栏打开入口（浏览器端）单测 —— callId 去重、URI 原样透传、结果分派
 * @Author: YangHeng
 * @Date: 2026-10-10 16:00:00
 * @FilePath: /dsh-workspace/src/client/sidebar/open-in-sidebar.test.ts
 */
import { describe, expect, it } from 'vitest'
import { createCallDedupe, createSidebarOpener, type OpenerDeps } from './open-in-sidebar.js'
import { rowStateOf, targetOfArgs } from './OpenToolCard.js'
import { navOf } from './remote-file-tab.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'

function memoryStorage() {
  const map = new Map<string, string>()
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) }
}

const REMOTE: WorkspaceRootView = { localPath: 'C:\\Users\\me\\.dsh\\remote\\h1\\app', hostKey: 'h1', remoteHost: 'h1', root: '/srv/app', title: 'app' }
const LOCAL: WorkspaceRootView = { localPath: 'C:\\work\\proj', hostKey: 'local', root: '/C:/work/proj', title: 'proj' }

/** 宿主给根：会话 → 根（查表，不推导）。 */
const rootOf = (sessionId: string): WorkspaceRootView | undefined =>
  sessionId === 'remote' ? REMOTE : sessionId === 'local' ? LOCAL : undefined

describe('createCallDedupe', () => {
  it('只有本页看到过进行中的调用，变成 ok 时才打开一次', () => {
    const d = createCallDedupe(memoryStorage())
    expect(d.observe('c1', 'running')).toBe(false)
    expect(d.observe('c1', 'running')).toBe(false)
    expect(d.observe('c1', 'ok')).toBe(true)
    d.settle('c1', true)
    // 重新渲染 / 重新挂载再报一次 ok：不再打开。
    expect(d.observe('c1', 'ok')).toBe(false)
  })

  it('历史重放（一挂载就是 ok）不打开；失败 / 中止不打开', () => {
    const d = createCallDedupe(memoryStorage())
    expect(d.observe('old', 'ok')).toBe(false)
    d.observe('e', 'running')
    expect(d.observe('e', 'error')).toBe(false)
    d.observe('s', 'running')
    expect(d.observe('s', 'stopped')).toBe(false)
    expect(d.observe('', 'running')).toBe(false)
    expect(d.observe('', 'ok')).toBe(false)
  })

  it('打开失败（右侧栏 / 查看器晚一步注册）不记账，下一次重新渲染还能再打开', () => {
    const d = createCallDedupe(memoryStorage())
    d.observe('race', 'running')
    expect(d.observe('race', 'ok')).toBe(true)
    // 第一次打开失败：不记为已处理。
    d.settle('race', false)
    // 重新渲染 / 服务就绪后再报一次 ok → 还要再尝试打开。
    expect(d.observe('race', 'ok')).toBe(true)
    // 这次成功：之后不再打开。
    d.settle('race', true)
    expect(d.observe('race', 'ok')).toBe(false)
  })

  it('已处理记录落在 storage：模块状态丢失（热重载）后同一 callId 不重复打开', () => {
    const storage = memoryStorage()
    const a = createCallDedupe(storage)
    a.observe('c2', 'running')
    expect(a.observe('c2', 'ok')).toBe(true)
    a.settle('c2', true)
    const b = createCallDedupe(storage)
    b.observe('c2', 'running')
    expect(b.observe('c2', 'ok')).toBe(false)
  })

  it('storage 不可用时只靠内存去重，不抛错', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      }
    }
    const d = createCallDedupe(broken)
    d.observe('c3', 'running')
    expect(d.observe('c3', 'ok')).toBe(true)
    d.settle('c3', true)
    expect(d.observe('c3', 'ok')).toBe(false)
  })
})

describe('createSidebarOpener', () => {
  const make = (current: string | undefined, kinds: string[] = ['dsh-workspace:remote-files', 'dsh-workspace:git', 'browser']) => {
    const calls: Array<[string, string, unknown]> = []
    const deps: OpenerDeps = {
      rootOf,
      right: () => ({
        openResource: (address, options) => void calls.push(['resource', address, options]),
        openTab: (kind, options) => void calls.push(['tab', kind, options])
      }),
      hasKind: (k) => kinds.includes(k),
      currentSession: () => current,
      filesKind: () => 'dsh-workspace:remote-files',
      now: () => 42
    }
    return { opener: createSidebarOpener(deps), calls, deps }
  }

  it('openResult：文件用宿主给的 uri 原样打开；文件夹在文件管理里定位；网址开浏览器标签', () => {
    const { opener, calls } = make('remote')
    expect(opener.openResult({ kind: 'file', target: '/srv/app/a.md', uri: 'dsh-resource://dshws/h1/srv/app/a.md', title: 'a.md', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(opener.openResult({ kind: 'folder', target: '/srv/app/src', uri: 'dsh-resource://dshws/h1/srv/app/src', title: 'src', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(opener.openResult({ kind: 'url', target: 'https://example.com', uri: 'https://example.com', title: 'example.com', delivered: true })).toBe(true)
    expect(calls).toEqual([
      ['resource', 'dsh-resource://dshws/h1/srv/app/a.md', { revealIfOpened: true }],
      ['tab', 'dsh-workspace:remote-files', { params: { reveal: '/srv/app/src', expand: true, nonce: 42 }, revealIfOpened: true }],
      ['tab', 'browser', { params: { url: 'https://example.com' }, revealIfOpened: true }]
    ])
  })

  it('文件结果不做任何路径拼接：uri 是别的会话 / 别的根也原样透传', () => {
    const { opener, calls } = make('local')
    const uri = 'dsh-resource://dshws/h9/elsewhere/a.md'
    expect(opener.openResult({ kind: 'file', target: '/elsewhere/a.md', uri, title: 'a', delivered: true, remoteHost: 'h9' })).toBe(true)
    expect(calls).toEqual([['resource', uri, { revealIfOpened: true }]])
  })

  it('openFile：绝对路径按会话的根换成 URI；相对路径 / 未知会话返回 false', () => {
    const { opener, calls } = make('local')
    expect(opener.openFile('/C:/work/proj/src/a.ts', { line: 12, mode: 'edit' })).toBe(true)
    expect(calls[0]).toEqual(['resource', 'dsh-resource://dshws/local/C:/work/proj/src/a.ts', { revealIfOpened: true, params: { line: 12, mode: 'edit', nonce: 42 } }])
    // 相对路径不拼：交给宿主解析，这里放弃。
    expect(opener.openFile('src/a.ts')).toBe(false)
    expect(make('nope').opener.openFile('/x/a.ts')).toBe(false)
    expect(opener.openTab('git')).toBe(true)
    expect(opener.openTab('tasks')).toBe(false)
    expect(opener.openTab('sidechat')).toBe(false)
    expect(opener.openTab('ssh')).toBe(false)
    expect(opener.openUrl('javascript:alert(1)')).toBe(false)
  })

  it('reveal：根下定位到文件管理；根外按 URI 打开交给查看器提示', () => {
    const { opener, calls } = make('local')
    expect(opener.reveal('/C:/work/proj/src')).toBe(true)
    expect(calls.at(-1)).toEqual(['tab', 'dsh-workspace:remote-files', { params: { reveal: '/C:/work/proj/src', nonce: 42 }, revealIfOpened: true }])
    expect(opener.reveal('/C:/work/proj2')).toBe(true)
    expect(calls.at(-1)).toEqual(['resource', 'dsh-resource://dshws/local/C:/work/proj2', { revealIfOpened: true }])
  })

  it('文件夹指向工作区根：只打开文件管理不定位', () => {
    const local = make('local')
    for (const target of ['/C:/work/proj', '/C:/work/proj/']) {
      expect(local.opener.openResult({ kind: 'folder', target, uri: 'dsh-resource://dshws/local/C:/work/proj', title: 'proj', delivered: true }), target).toBe(true)
      expect(local.calls.at(-1), target).toEqual(['tab', 'dsh-workspace:remote-files', { params: { nonce: 42 }, revealIfOpened: true }])
    }
    const remote = make('remote')
    expect(remote.opener.openResult({ kind: 'folder', target: '/srv/app/', uri: 'dsh-resource://dshws/h1/srv/app', title: 'app', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(remote.calls.at(-1)).toEqual(['tab', 'dsh-workspace:remote-files', { params: { nonce: 42 }, revealIfOpened: true }])
    expect(remote.opener.openResult({ kind: 'folder', target: '/srv/app2', uri: 'dsh-resource://dshws/h1/srv/app2', title: 'app2', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(remote.calls.at(-1)).toEqual(['resource', 'dsh-resource://dshws/h1/srv/app2', { revealIfOpened: true }])
  })

  it('文件夹结果按 uri 里的 hostKey 判定：别的会话 / 别的主机的文件夹不会被误当成本会话树里的目录', () => {
    const { opener, calls } = make('local')
    // 当前会话是本机，但文件夹属于远程主机 h1：不能在本地树里定位，按 URI 打开由查看器提示。
    expect(opener.openResult({ kind: 'folder', target: '/srv/app/src', uri: 'dsh-resource://dshws/h1/srv/app/src', title: 'src', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(calls.at(-1)).toEqual(['resource', 'dsh-resource://dshws/h1/srv/app/src', { revealIfOpened: true }])
    // 路径字符串相同但主机不同：仍然按 URI 打开，不能拿本地同名路径去定位。
    const same = make('local')
    expect(same.opener.openResult({ kind: 'folder', target: '/C:/work/proj', uri: 'dsh-resource://dshws/h1/C:/work/proj', title: 'proj', delivered: true, remoteHost: 'h1' })).toBe(true)
    expect(same.calls.at(-1)).toEqual(['resource', 'dsh-resource://dshws/h1/C:/work/proj', { revealIfOpened: true }])
  })

  it('没有当前会话 / 没有侧栏服务时返回 false', () => {
    expect(make(undefined).opener.reveal('/x')).toBe(false)
    const bare = createSidebarOpener({ rootOf, right: () => undefined, hasKind: () => true, currentSession: () => 'local', filesKind: () => 'files' })
    expect(bare.openFile('/C:/work/proj/a.md')).toBe(false)
    expect(bare.openTab('files')).toBe(false)
  })
})

describe('卡片辅助', () => {
  it('rowStateOf：进行中 / ok / 出错 / 中止', () => {
    expect(rowStateOf('preparing', {})).toBe('running')
    expect(rowStateOf('start', {})).toBe('running')
    expect(rowStateOf('result', { kind: 'result' })).toBe('ok')
    expect(rowStateOf('result', { kind: 'result', isError: true })).toBe('error')
    expect(rowStateOf('result', { kind: 'result', isError: true, error: { code: 'interrupted' } })).toBe('stopped')
  })

  it('targetOfArgs：完整 JSON 与生成中的半截 JSON 都能取到 target', () => {
    expect(targetOfArgs('{"target":"C:\\\\a\\\\b.md","title":"x"}')).toBe('C:\\a\\b.md')
    expect(targetOfArgs('{"target":"src/ma')).toBe('src/ma')
    expect(targetOfArgs('{"title":"x"}')).toBeUndefined()
    expect(targetOfArgs(undefined)).toBeUndefined()
  })

  it('navOf：取 line / mode，导航身份随 revision / nonce 变化', () => {
    expect(navOf(undefined)).toBeUndefined()
    expect(navOf({ params: { reveal: '/x' } })).toBeUndefined()
    expect(navOf({ params: { line: 3, mode: 'edit', nonce: 7 }, revision: 2 })).toEqual({ line: 3, mode: 'edit', key: '2|7' })
    expect(navOf({ params: { line: 0, mode: 'bad' } })).toBeUndefined()
  })
})
