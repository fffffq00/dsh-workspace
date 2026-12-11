/*
 * @Description: open_in_sidebar 宿主端单测 —— 网址 / 唯一解析器（绝对、相对、占位目录）/ 拒绝协议 / 执行结果带 uri
 * @Author: YangHeng
 * @Date: 2026-10-10 16:00:00
 * @FilePath: /dsh-workspace/src/agent/open-tool.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { RemoteBinding } from '../workspace/bindings.js'
import { localWorkspaceRoot, workspaceRootOf, type WorkspaceRoot } from '../workspace/path-resolver.js'
import { FakeBackend } from './fake-backend.js'
import { executeOpen, planOpenTarget, type OpenSession, type OpenToolDeps } from './open-tool.js'
import { formatOpenResult, hasOtherScheme, parseOpenResult } from '../wire/open-in-sidebar.js'

const binding: RemoteBinding = {
  localPath: path.resolve('/tmp-dshws-placeholder/app'),
  hostId: 'h1',
  remotePath: '/srv/app',
  title: 'app',
  createdAt: '2026-10-10T00:00:00.000Z'
}
const remoteRoot: WorkspaceRoot = workspaceRootOf(binding)

let sandbox: string
beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-open-'))
})
afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

describe('planOpenTarget', () => {
  const local: WorkspaceRoot = { localPath: '/tmp', remoteRoot: '/tmp', title: 'tmp' }

  it('http(s) → 网址，标题取主机名；非法网址报错', async () => {
    expect(await planOpenTarget('https://example.com/a?b=1', { roots: [], root: local })).toEqual({ type: 'url', url: 'https://example.com/a?b=1', title: 'example.com' })
    expect(await planOpenTarget('  HTTP://localhost:5173/  ', { roots: [], root: local })).toMatchObject({ type: 'url', title: 'localhost' })
    await expect(planOpenTarget('http://[bad', { roots: [], root: local })).rejects.toThrow(/not a valid URL/)
  })

  it('拒绝其他协议；空目标报错', async () => {
    for (const raw of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://file/x', 'ftp://h/x']) {
      await expect(planOpenTarget(raw, { roots: [], root: local })).rejects.toThrow(/only accepts http/)
    }
    expect(hasOtherScheme('C:\\x\\y')).toBe(false)
    expect(hasOtherScheme('C:/x/y')).toBe(false)
    await expect(planOpenTarget('   ', { roots: [], root: local })).rejects.toThrow(/non-empty/)
  })

  it('远程会话：相对路径一次拼接，绝对路径原样，占位目录路径换算到远程根', async () => {
    const opts = { roots: [remoteRoot], root: remoteRoot }
    expect(await planOpenTarget('src/main.ts', opts)).toEqual({ type: 'path', hostKey: 'h1', absPath: '/srv/app/src/main.ts', remote: true })
    expect(await planOpenTarget('/srv/app/README.md', opts)).toEqual({ type: 'path', hostKey: 'h1', absPath: '/srv/app/README.md', remote: true })
    expect(await planOpenTarget(path.join(binding.localPath, 'lib', 'x.js'), opts)).toEqual({ type: 'path', hostKey: 'h1', absPath: '/srv/app/lib/x.js', remote: true })
    expect(await planOpenTarget('../other', opts)).toMatchObject({ absPath: '/srv/other' })
    // 远程根以外的绝对路径原样透传（不按工作区根裁剪）。
    expect(await planOpenTarget('/etc/hosts', opts)).toMatchObject({ absPath: '/etc/hosts', remote: true })
  })

  it('远程会话里的本机盘符路径直接拒绝（解析器唯一的规则）', async () => {
    await expect(planOpenTarget('D:\\shots\\a.png', { roots: [remoteRoot], root: remoteRoot })).rejects.toThrow(/不能访问本机路径/)
  })

  it('本机会话：相对路径与 cwd 一次拼接，绝对路径原样', async () => {
    const root = localWorkspaceRoot(sandbox)
    const opts = { roots: [root], root }
    expect(await planOpenTarget('docs/a.md', opts)).toMatchObject({ hostKey: 'local', absPath: path.posix.join(root.remoteRoot, 'docs/a.md'), remote: false })
    expect(await planOpenTarget(path.join(sandbox, 'b.md'), opts)).toMatchObject({ hostKey: 'local', remote: false })
  })
})

describe('executeOpen', () => {
  const exec = (cwd: string) => ({ agent: { session: { header: { cwd } } }, signal: new AbortController().signal })
  const localSession = (cwd: string): OpenSession => ({ root: localWorkspaceRoot(cwd) })

  it('本机：文件 / 文件夹按 stat 区分，标题默认取文件名，自定义标题优先；结果带 uri；不存在报错', async () => {
    mkdirSync(path.join(sandbox, 'docs'))
    writeFileSync(path.join(sandbox, 'docs', 'a.md'), '# a')
    const root = localWorkspaceRoot(sandbox)
    const deps: OpenToolDeps = { roots: [], resolveSession: (cwd) => (cwd === sandbox ? localSession(sandbox) : undefined), remoteStat: async () => undefined }
    expect(await executeOpen(deps, { target: 'docs/a.md' }, exec(sandbox))).toEqual({
      kind: 'file',
      target: path.posix.join(root.remoteRoot, 'docs/a.md'),
      uri: 'dsh-resource://dshws/local' + root.remoteRoot + '/docs/a.md',
      title: 'a.md',
      delivered: true
    })
    expect(await executeOpen(deps, { target: 'docs', title: ' 文档 ' }, exec(sandbox))).toMatchObject({ kind: 'folder', title: '文档' })
    await expect(executeOpen(deps, { target: 'nope.md' }, exec(sandbox))).rejects.toThrow(/does not exist/)
    // 网址：uri 就是该网址本身。
    expect(await executeOpen(deps, { target: 'https://example.com' }, exec(sandbox))).toEqual({
      kind: 'url',
      target: 'https://example.com',
      uri: 'https://example.com',
      title: 'example.com',
      delivered: true
    })
  })

  it('远程：SFTP stat 区分文件 / 文件夹，结果带 uri 与 remoteHost；不存在报错', async () => {
    const backend = new FakeBackend()
    backend.addDir('/srv/app')
    backend.addDir('/srv/app/src')
    backend.put('/srv/app/src/main.ts', 'x')
    const deps: OpenToolDeps = {
      roots: [remoteRoot],
      resolveSession: (cwd) => (cwd === binding.localPath ? { root: remoteRoot, binding } : undefined),
      remoteStat: (_b, p) => backend.stat(p)
    }
    expect(await executeOpen(deps, { target: 'src/main.ts' }, exec(binding.localPath))).toEqual({
      kind: 'file',
      target: '/srv/app/src/main.ts',
      uri: 'dsh-resource://dshws/h1/srv/app/src/main.ts',
      title: 'main.ts',
      delivered: true,
      remoteHost: 'h1'
    })
    expect(await executeOpen(deps, { target: '/srv/app/src' }, exec(binding.localPath))).toMatchObject({ kind: 'folder', uri: 'dsh-resource://dshws/h1/srv/app/src', remoteHost: 'h1' })
    await expect(executeOpen(deps, { target: 'missing.ts' }, exec(binding.localPath))).rejects.toThrow(/does not exist on the remote host/)
  })

  it('远程 exec 视角（issue #17）：uri 用换回 SFTP 视角的终值', async () => {
    const backend = new FakeBackend()
    backend.put('/home/ps/app/a.md', '# a')
    const execBinding: RemoteBinding = { ...binding, execPath: '/home/ps/app', remotePath: '/volume1/app' }
    const execRoot = workspaceRootOf(execBinding, 'exec')
    const deps: OpenToolDeps = {
      roots: [execRoot],
      resolveSession: () => ({ root: execRoot, binding: execBinding }),
      remoteStat: (_b, p) => backend.stat(p),
      clientPath: async (_b, p) => p.replace('/home/ps/app', '/volume1/app')
    }
    const value = await executeOpen(deps, { target: 'a.md' }, exec(execBinding.localPath))
    expect(value).toMatchObject({ target: '/volume1/app/a.md', uri: 'dsh-resource://dshws/h1/volume1/app/a.md' })
  })

  it('没有发起 Agent / 会话不在任何工作区 → 报错', async () => {
    const deps: OpenToolDeps = { roots: [], resolveSession: () => undefined, remoteStat: async () => undefined }
    await expect(executeOpen(deps, { target: 'a' }, {})).rejects.toThrow(/initiating agent/)
    await expect(executeOpen(deps, { target: 'a' }, exec('/nowhere'))).rejects.toThrow(/not a known workspace/)
  })
})

describe('结果文本', () => {
  it('formatOpenResult / parseOpenResult 往返一致；缺 uri 的旧结果与别家格式都解析为 undefined', () => {
    const value = { kind: 'folder' as const, target: '/srv/app/src', uri: 'dsh-resource://dshws/h1/srv/app/src', title: 'src "x"\nnew', delivered: true, remoteHost: 'h1' }
    const text = formatOpenResult(value)
    expect(text.split('\n')[0]).toContain('Opened folder')
    expect(parseOpenResult(text)).toEqual(value)
    expect(parseOpenResult('Opened file "a" (C:\\a) in the sidebar.')).toBeUndefined()
    expect(parseOpenResult('dsh-workspace:open {"kind":"exe","target":"x"}')).toBeUndefined()
    expect(parseOpenResult('dsh-workspace:open {broken')).toBeUndefined()
    // 旧版本宿主写的、没有 uri 的结果：不做兼容。
    expect(parseOpenResult('dsh-workspace:open {"kind":"file","target":"/srv/app/a.md","title":"a.md","delivered":true}')).toBeUndefined()
  })
})
