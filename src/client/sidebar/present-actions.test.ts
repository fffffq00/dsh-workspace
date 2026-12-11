/*
 * @Description: 交付卡片 ▾ 菜单接管：只接管工作区会话里的远程文件，打开用宿主给的 uri 原样透传
 * @Author: YangHeng
 * @Date: 2026-09-30 00:00:00
 * @FilePath: /dsh-workspace/src/client/sidebar/present-actions.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRootView } from '../../wire/root-view.js'
import { WorkspaceRootsIndex } from '../workspace/roots-index.js'
import { SIDEBAR_PREVIEW_APP_ID, installPresentActions, parsePresentRequest, type PresentActionDeps } from './present-actions.js'

const ws: WorkspaceRootView = { localPath: 'C:\\ph\\app', hostKey: 'h1', remoteHost: 'h1', root: '/srv/app', title: 'app' }
const local: WorkspaceRootView = { localPath: 'C:\\DshChat', hostKey: 'local', root: '/C:/DshChat', title: 'DshChat' }
const BASE = 'http://127.0.0.1:43120/'

async function setup(lookup: (seq: number, index: number) => { hostId: string; remotePath: string; uri: string } | null | Error = () => ({ hostId: 'h1', remotePath: '/srv/app/a.png', uri: 'dsh-resource://dshws/h1/srv/app/a.png' })) {
  const roots = new WorkspaceRootsIndex({
    call: async (_m, payload) => ({ root: payload.sessionId === 'remote' ? ws : payload.sessionId === 'local' ? local : null, all: [ws, local] })
  })
  await Promise.all([roots.refresh('remote'), roots.refresh('local'), roots.refresh('none')])
  const calls: string[] = []
  const rpc: Array<{ seq: number; index: number }> = []
  const deps: PresentActionDeps = {
    roots,
    api: {
      call: (async (_m: string, p: { seq: number; index: number }) => {
        rpc.push(p)
        const r = lookup(p.seq, p.index)
        if (r instanceof Error) throw r
        return { remote: r }
      }) as never
    },
    openResource: (a) => calls.push(`open ${a}`),
    revealInFiles: (s, p) => calls.push(`reveal ${s} ${p}`),
    canReveal: (_s, p) => p.startsWith('/srv/app/'),
    previewLabel: () => '侧栏预览'
  }
  const original: string[] = []
  const target = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      original.push(`${init?.method ?? 'GET'} ${String(input)}`)
      return new Response('host', { status: 500 })
    }
  }
  const uninstall = installPresentActions(deps, target as never)
  return { target, calls, rpc, original, uninstall, deps }
}

const url = (session: string, extra = ''): string => `api/present.open?sessionId=${session}&seq=5&index=0${extra}`

describe('parsePresentRequest', () => {
  it('只识别卡片文件动作路由', () => {
    expect(parsePresentRequest(url('s', '&action=reveal'), { method: 'POST' }, BASE)).toEqual({ method: 'POST', sessionId: 's', seq: 5, index: 0, action: 'reveal' })
    expect(parsePresentRequest(url('s', '&application=x'), { method: 'POST' }, BASE)).toMatchObject({ action: 'open', application: 'x' })
    expect(parsePresentRequest('api/changes.open?sessionId=s&seq=5&index=0', undefined, BASE)).toBeUndefined()
    expect(parsePresentRequest('api/present.open?sessionId=s&seq=x&index=0', undefined, BASE)).toBeUndefined()
    expect(parsePresentRequest(new Request(new URL(url('s'), BASE)), undefined, BASE)).toBeUndefined()
    expect(parsePresentRequest(url('s'), { method: 'DELETE' }, BASE)).toBeUndefined()
  })
})

describe('installPresentActions', () => {
  it('工作区会话的远程文件：GET 返回「侧栏预览」应用；打开 → 宿主给的 uri 原样交给侧栏；显示位置 → 文件管理定位', async () => {
    const s = await setup()
    const apps = await (await s.target.fetch(url('remote'))).json()
    expect(apps).toEqual([{ id: SIDEBAR_PREVIEW_APP_ID, name: '侧栏预览', default: true, icon: null }])
    expect((await s.target.fetch(url('remote'), { method: 'POST' })).status).toBe(204)
    expect((await s.target.fetch(url('remote', `&application=${SIDEBAR_PREVIEW_APP_ID}`), { method: 'POST' })).status).toBe(204)
    expect((await s.target.fetch(url('remote', '&action=reveal'), { method: 'POST' })).status).toBe(204)
    expect(s.calls).toEqual(['open dsh-resource://dshws/h1/srv/app/a.png', 'open dsh-resource://dshws/h1/srv/app/a.png', 'reveal remote /srv/app/a.png'])
    expect(s.original).toEqual([])
    // 同一坐标只查一次。
    expect(s.rpc).toHaveLength(1)
  })

  it('没有工作区的会话：不发 RPC，原样交给宿主', async () => {
    const s = await setup()
    await s.target.fetch(url('none', '&action=reveal'), { method: 'POST' })
    expect(s.rpc).toEqual([])
    expect(s.original).toEqual([`POST ${url('none', '&action=reveal')}`])
  })

  it('工作区会话里交付的本机文件（remote 为 null）、查询失败：交还宿主；失败不缓存', async () => {
    let fail = true
    const s = await setup((_seq, index) =>
      index === 1 ? null : fail ? new Error('offline') : { hostId: 'h1', remotePath: '/srv/app/a.png', uri: 'dsh-resource://dshws/h1/srv/app/a.png' }
    )
    await s.target.fetch('api/present.open?sessionId=remote&seq=5&index=1', { method: 'POST' })
    await s.target.fetch(url('remote'), { method: 'POST' })
    expect(s.original).toHaveLength(2)
    fail = false
    expect((await s.target.fetch(url('remote'), { method: 'POST' })).status).toBe(204)
    expect(s.rpc.filter((r) => r.index === 0)).toHaveLength(2)
  })

  it('其他请求原样放行；卸载只还原自己的包装', async () => {
    const s = await setup()
    await s.target.fetch('api/present.host')
    expect(s.original).toEqual(['GET api/present.host'])
    const mine = s.target.fetch
    s.uninstall()
    expect(s.target.fetch).not.toBe(mine)

    const t = await setup()
    const later = async () => new Response('other')
    t.target.fetch = later as never
    t.uninstall()
    expect(t.target.fetch).toBe(later)
  })

  it('定位不了（工作区根以外 / 当前显示的是别的工作区）→ 422（宿主提示在侧边栏预览），不假装成功', async () => {
    const s = await setup(() => ({ hostId: 'h1', remotePath: '/tmp/report.md', uri: 'dsh-resource://dshws/h1/tmp/report.md' }))
    expect((await s.target.fetch(url('remote', '&action=reveal'), { method: 'POST' })).status).toBe(422)
    expect(s.calls).toEqual([])
    // 「打开」不受影响：照常在侧栏预览
    expect((await s.target.fetch(url('remote'), { method: 'POST' })).status).toBe(204)
    expect(s.calls).toEqual(['open dsh-resource://dshws/h1/tmp/report.md'])
  })

  it('热更新：新实例先装、旧实例后卸 → 只套一层、用新依赖；最后卸载才还原', async () => {
    const s = await setup()
    const hostFetch = (s.target as { fetch: unknown }).fetch
    const first = s.target.fetch
    const calls2: string[] = []
    const off2 = installPresentActions({ ...s.deps, revealInFiles: (_i, p) => void calls2.push(p) }, s.target as never)
    expect(s.target.fetch).toBe(first) // 没有再套一层
    s.uninstall() // 旧实例卸载：依赖已不是它的，什么都不做
    expect(s.target.fetch).toBe(first)
    await s.target.fetch(url('remote', '&action=reveal'), { method: 'POST' })
    expect(calls2).toEqual(['/srv/app/a.png'])
    expect(s.calls).toEqual([])
    off2()
    expect(s.target.fetch).not.toBe(first)
    void hostFetch
  })
})
