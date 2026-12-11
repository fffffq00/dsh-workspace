import { describe, expect, it } from 'vitest'
import { resolveWorkspacePath, encodePathUri, parsePathUri } from './path-resolver.js'
const outer = { localPath: 'C:\\Users\\26249\\.dsh\\workspaces\\remote\\10.7.30.150-root-32093\\root\\workspace', remoteHost: 'h1', remoteRoot: '/root/workspace', title: 'workspace' }
const inner = { localPath: 'C:\\Users\\26249\\.dsh\\workspaces\\remote\\10.7.30.150-root-32093\\root\\workspace\\mani_skill2\\DexGS', remoteHost: 'h1', remoteRoot: '/root/workspace/mani_skill2/DexGS', title: 'DexGS' }
const all = [outer, inner]
describe('【回归】嵌套工作区下的 AGENTS.md 路径', () => {
  it('相对路径 / 占位目录绝对路径 / 远程绝对路径 三种写法都得到同一终值', () => {
    const expected = '/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md'
    expect(resolveWorkspacePath(all, inner, 'reverse-trajectory/AGENTS.md').absPath).toBe(expected)
    expect(resolveWorkspacePath(all, inner, inner.localPath + '\\reverse-trajectory\\AGENTS.md').absPath).toBe(expected)
    expect(resolveWorkspacePath(all, inner, expected).absPath).toBe(expected)
    expect(parsePathUri(encodePathUri('h1', expected))).toEqual({ hostKey: 'h1', absPath: expected })
  })
  it('父工作区不能再抢走子工作区会话的路径（原 bug）', () => {
    const got = resolveWorkspacePath(all, inner, 'reverse-trajectory/AGENTS.md')
    expect(got.absPath.startsWith('/root/workspace/mani_skill2/reverse-trajectory')).toBe(false)
    expect(got.absPath).toContain('/DexGS/')
  })
})