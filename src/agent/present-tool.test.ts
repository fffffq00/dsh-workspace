/*
 * @Description: 远程 present —— 唯一解析器分类（远程 / 本机交还宿主）与事件追加（每个文件带 uri）
 * @Author: YangHeng
 * @Date: 2026-09-30 00:00:00
 * @FilePath: /dsh-workspace/src/agent/present-tool.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { RemoteBinding } from '../workspace/bindings.js'
import { workspaceRootOf } from '../workspace/path-resolver.js'
import { FakeBackend } from './fake-backend.js'
import { createRemotePresent } from './present-tool.js'

const binding: RemoteBinding = { localPath: 'C:\\ph\\app', hostId: 'h1', remotePath: '/srv/app', title: 'app', createdAt: '' }
const root = workspaceRootOf(binding)
const macBinding: RemoteBinding = { ...binding, localPath: '/Users/me/.dsh/workspaces/remote/h1/app' }
const macRoot = workspaceRootOf(macBinding)

const setup = (opts: { root?: typeof root; binding?: RemoteBinding; classify?: Record<string, unknown> } = {}) => {
  const backend = new FakeBackend()
  backend.put('/srv/app/a.md', '# a')
  backend.put('/srv/app/docs/中文.md', '# b')
  const appended: Array<{ type: string; data: unknown }> = []
  const session = { append: (type: string, data: unknown) => void appended.push({ type, data }) }
  const builtin: unknown[] = []
  const present = createRemotePresent({
    roots: [opts.root ?? root],
    root: opts.root ?? root,
    backend,
    projections: { stateOf: () => ({ openTurnStartSeq: 1, lastTurn: 2 }) },
    builtinExecute: async (args) => {
      builtin.push(args)
      return { turn: 2, files: [] }
    },
    ...(opts.classify === undefined ? {} : { classify: opts.classify })
  })
  return { present, session, appended, builtin }
}

describe('createRemotePresent', () => {
  it('成功 → 事件里每个文件带 uri；结果被判为错误（isError）或没有结果 → 不追加', async () => {
    const s = setup()
    const ok = { callId: 'c1', agent: { session: s.session } }
    expect(await s.present.execute({ files: [{ path: 'a.md' }] }, ok)).toEqual({ turn: 2, files: [{ path: '/srv/app/a.md' }] })
    s.present.onResult(ok, { isError: false })
    expect(s.appended).toEqual([
      {
        type: 'deliverables/presented',
        data: {
          turn: 2,
          callId: 'c1',
          files: [{ path: '/srv/app/a.md', uri: 'dsh-resource://dshws/h1/srv/app/a.md' }]
        }
      }
    ])

    const failed = { callId: 'c2', agent: { session: s.session } }
    await s.present.execute({ files: [{ path: 'a.md' }] }, failed)
    s.present.onResult(failed, { isError: true })
    const none = { callId: 'c3', agent: { session: s.session } }
    await s.present.execute({ files: [{ path: 'a.md' }] }, none)
    s.present.onResult(none, undefined)
    expect(s.appended).toHaveLength(1)
  })

  it('uri 逐段编码（中文）；绝对路径原样、相对路径一次拼接、占位目录路径换算', async () => {
    const s = setup()
    const exec = { callId: 'c5', agent: { session: s.session } }
    await s.present.execute({ files: [{ path: 'docs/中文.md' }, { path: '/srv/app/a.md' }, { path: binding.localPath + '/docs/中文.md' }] }, exec)
    s.present.onResult(exec, { isError: false })
    const data = s.appended[0]?.data as { files: Array<{ path: string; uri: string }> }
    expect(data.files.map((f) => [f.path, f.uri])).toEqual([
      ['/srv/app/docs/中文.md', 'dsh-resource://dshws/h1/srv/app/docs/%E4%B8%AD%E6%96%87.md'],
      ['/srv/app/a.md', 'dsh-resource://dshws/h1/srv/app/a.md'],
      ['/srv/app/docs/中文.md', 'dsh-resource://dshws/h1/srv/app/docs/%E4%B8%AD%E6%96%87.md']
    ])
  })

  it('macOS 宿主：远程根外且本机存在的 / 路径 → 交还宿主；两边都有 / 在远程根下 → 远程', async () => {
    const s = setup({
      root: macRoot,
      binding: macBinding,
      classify: { platform: 'darwin', localExists: (p: string) => p === '/Users/me/pic.png' }
    })
    await s.present.execute({ files: [{ path: '/Users/me/pic.png' }] }, { callId: 'c4', agent: { session: s.session } })
    expect(s.builtin).toEqual([{ files: [{ path: '/Users/me/pic.png' }] }])
    const ok = await s.present.execute({ files: [{ path: 'a.md' }] }, { callId: 'c8', agent: { session: s.session } })
    expect(ok).toEqual({ turn: 2, files: [{ path: '/srv/app/a.md' }] })
  })

  it('远程会话里本机盘符路径 → 交还宿主；与远程文件混用 → 报错', async () => {
    const s = setup({ classify: { platform: 'win32', localExists: () => false } })
    await s.present.execute({ files: [{ path: 'C:\\pic\\a.png' }] }, { callId: 'c6', agent: { session: s.session } })
    expect(s.builtin).toEqual([{ files: [{ path: 'C:\\pic\\a.png' }] }])
    await expect(
      s.present.execute({ files: [{ path: 'C:\\pic\\a.png' }, { path: 'a.md' }] }, { callId: 'c9', agent: { session: s.session } })
    ).rejects.toThrow(/two separate calls/)
  })

  it('文件不存在 → FS_NOT_FOUND（文案与宿主一致）', async () => {
    const s = setup()
    await expect(s.present.execute({ files: [{ path: 'nope.md' }] }, { callId: 'c7', agent: { session: s.session } })).rejects.toThrow(/file not found/)
  })
})
