/*
 * @Description: 工作区根索引测试 —— 只查表：根全部来自宿主 workspaceRoots，浏览器不做任何路径推导
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/roots-index.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRootsOutput, WorkspaceRootView } from '../../wire/root-view.js'
import { WorkspaceRootsIndex } from './roots-index.js'

const remote: WorkspaceRootView = {
  localPath: 'C:\\Users\\me\\.dsh\\workspaces\\remote\\h-22\\root\\workspace\\proj',
  hostKey: 'h1',
  remoteHost: 'h1',
  root: '/root/workspace/proj',
  title: 'proj'
}
const outer: WorkspaceRootView = {
  localPath: 'C:\\Users\\me\\.dsh\\workspaces\\remote\\h-22\\root\\workspace',
  hostKey: 'h1',
  remoteHost: 'h1',
  root: '/root/workspace',
  title: 'workspace'
}
const local: WorkspaceRootView = { localPath: 'C:\\Work\\app', hostKey: 'local', root: '/C:/Work/app', title: 'app' }

/** 按会话返回固定结果的假宿主。 */
function fakeHost(table: Record<string, WorkspaceRootView | null>) {
  const calls: string[] = []
  const api = {
    call: async (_m: 'workspaceRoots', payload: { sessionId: string }): Promise<WorkspaceRootsOutput> => {
      calls.push(payload.sessionId)
      const root = table[payload.sessionId] ?? null
      return { root, all: Object.values(table).filter((r): r is WorkspaceRootView => r !== null) }
    }
  }
  return { api, calls }
}

describe('WorkspaceRootsIndex', () => {
  it('根来自宿主 RPC，按会话查表；没有工作区的会话为 undefined', async () => {
    const host = fakeHost({ s1: remote, s2: local, none: null })
    const index = new WorkspaceRootsIndex(host.api)
    expect(index.rootOf('s1')).toBeUndefined()
    await index.refresh('s1')
    expect(index.rootOf('s1')).toEqual(remote)
    expect(index.rootOf('s1')?.hostKey).toBe('h1')
    expect(index.rootOf('s1')?.root).toBe('/root/workspace/proj')
    await index.refresh('s2')
    expect(index.rootOf('s2')?.remoteHost).toBeUndefined()
    await index.refresh('none')
    expect(index.rootOf('none')).toBeUndefined()
    expect(host.calls).toEqual(['s1', 's2', 'none'])
  })

  it('内容没变时不通知、沿用旧对象；变了才通知并递增版本', async () => {
    const table: Record<string, WorkspaceRootView> = { s: remote }
    const api = {
      call: async (_m: 'workspaceRoots', payload: { sessionId: string }): Promise<WorkspaceRootsOutput> => ({ root: table[payload.sessionId] ?? null, all: [] })
    }
    const index = new WorkspaceRootsIndex(api)
    let notified = 0
    index.subscribe(() => notified++)
    await index.refresh('s')
    const first = index.rootOf('s')
    await index.refresh('s')
    await index.refresh('s')
    expect(notified).toBe(1)
    expect(index.rootOf('s')).toBe(first)
    expect(index.versionOf('s')).toBe(1)
    table.s = { ...remote, title: '改名', root: '/root/workspace/proj' }
    await index.refresh('s')
    expect(notified).toBe(2)
    expect(index.rootOf('s')?.title).toBe('改名')
    expect(index.versionOf('s')).toBe(2)
  })

  it('并发刷新合并成一次 RPC', async () => {
    const host = fakeHost({ s: remote })
    const index = new WorkspaceRootsIndex(host.api)
    await Promise.all([index.refresh('s'), index.refresh('s'), index.refresh('s')])
    expect(host.calls).toEqual(['s'])
  })

  it('宿主未就绪 / 旧宿主没有该 RPC：保留旧值，不抛错', async () => {
    const failing = new WorkspaceRootsIndex({
      call: async () => {
        throw new Error('not ready')
      }
    })
    await expect(failing.refresh('s')).resolves.toBeNull()
    expect(failing.rootOf('s')).toBeUndefined()
  })

  it('allOf 给出宿主上次返回的全部根', async () => {
    const api = { call: async () => ({ root: remote, all: [outer, remote] }) }
    const index = new WorkspaceRootsIndex(api)
    expect(index.allOf('s')).toEqual([])
    await index.refresh('s')
    expect(index.allOf('s').map((r) => r.title)).toEqual(['workspace', 'proj'])
  })
})
