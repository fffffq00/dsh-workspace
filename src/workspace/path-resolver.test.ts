/*
 * @Description: 路径解析唯一事实来源的契约测试 —— 绝对路径原样、相对路径一次拼接、占位目录换算、URI 往返
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/workspace/path-resolver.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  LOCAL_HOST_KEY,
  classifyWorkspacePath,
  encodePathUri,
  parsePathUri,
  resolveWorkspacePath,
  toLocalPosix,
  uriOf,
  type WorkspaceRoot
} from './path-resolver.js'

const outer: WorkspaceRoot = {
  localPath: 'C:\\Users\\me\\.dsh\\workspaces\\remote\\h-22\\root\\workspace',
  remoteHost: 'h1',
  remoteRoot: '/root/workspace',
  title: 'workspace'
}
const inner: WorkspaceRoot = {
  localPath: 'C:\\Users\\me\\.dsh\\workspaces\\remote\\h-22\\root\\workspace\\proj',
  remoteHost: 'h1',
  remoteRoot: '/root/workspace/proj',
  title: 'proj'
}
const local: WorkspaceRoot = {
  localPath: 'C:\\Work\\app',
  remoteRoot: '/C:/Work/app',
  title: 'app'
}
const all = [outer, inner]

describe('路径规则', () => {
  it('绝对路径原样传递，不拼接、不截断', () => {
    expect(resolveWorkspacePath(all, inner, '/root/workspace/proj/a/b.txt')).toEqual({
      hostKey: 'h1',
      absPath: '/root/workspace/proj/a/b.txt',
      remote: true
    })
    // 绝对路径即使落在别的目录也原样传递（不按工作区根裁剪）。
    expect(resolveWorkspacePath(all, inner, '/etc/hosts').absPath).toBe('/etc/hosts')
  })

  it('相对路径与权威根一次性拼接', () => {
    expect(resolveWorkspacePath(all, inner, 'reverse-trajectory/AGENTS.md').absPath).toBe('/root/workspace/proj/reverse-trajectory/AGENTS.md')
    expect(resolveWorkspacePath(all, inner, './a/../b.md').absPath).toBe('/root/workspace/proj/b.md')
    expect(resolveWorkspacePath(all, outer, 'x.txt').absPath).toBe('/root/workspace/x.txt')
  })

  it('嵌套工作区：照抄的占位目录路径按最深的那个工作区换算', () => {
    const copied = inner.localPath + '\\reverse-trajectory\\AGENTS.md'
    expect(resolveWorkspacePath(all, inner, copied)).toEqual({
      hostKey: 'h1',
      absPath: '/root/workspace/proj/reverse-trajectory/AGENTS.md',
      remote: true
    })
    // 外层工作区里的路径仍归外层。
    const outerCopied = outer.localPath + '\\other\\a.txt'
    expect(resolveWorkspacePath(all, inner, outerCopied).absPath).toBe('/root/workspace/other/a.txt')
  })

  it('本机工作区：本地 POSIX 形式，hostKey 为 local', () => {
    const got = resolveWorkspacePath([local], local, 'src/a.ts')
    expect(got).toEqual({ hostKey: LOCAL_HOST_KEY, absPath: '/C:/Work/app/src/a.ts', remote: false })
    expect(resolveWorkspacePath([local], local, 'C:\\Work\\app\\src\\a.ts').absPath).toBe('/C:/Work/app/src/a.ts')
  })

  it('远程工作区里的本机盘符路径直接报错', () => {
    expect(() => resolveWorkspacePath(all, inner, 'D:\\tmp\\a.txt')).toThrow(/不能访问本机路径/)
  })
})

describe('资源 URI', () => {
  it('编码完整终值并可往返（含中文与冒号）', () => {
    const uri = encodePathUri('h1', '/root/workspace/proj/文档/说明.md')
    expect(uri).toBe('dsh-resource://dshws/h1/root/workspace/proj/%E6%96%87%E6%A1%A3/%E8%AF%B4%E6%98%8E.md')
    expect(parsePathUri(uri)).toEqual({ hostKey: 'h1', absPath: '/root/workspace/proj/文档/说明.md' })
    expect(parsePathUri(encodePathUri(LOCAL_HOST_KEY, '/C:/Work/app/a.txt'))).toEqual({ hostKey: 'local', absPath: '/C:/Work/app/a.txt' })
  })

  it('不是本插件的 URI / 缺主机 / 缺路径都返回 undefined', () => {
    expect(parsePathUri('dsh-resource://file/session/s/a.txt')).toBeUndefined()
    expect(parsePathUri('dsh-resource://dshws/')).toBeUndefined()
    expect(parsePathUri('dsh-resource://dshws/h1')).toBeUndefined()
  })

  it('uriOf 与 encodePathUri 一致', () => {
    const resolved = resolveWorkspacePath(all, inner, 'a.txt')
    expect(uriOf(resolved)).toBe('dsh-resource://dshws/h1/root/workspace/proj/a.txt')
  })

  it('toLocalPosix 幂等', () => {
    expect(toLocalPosix('C:\\a\\b\\')).toBe('/C:/a/b')
    expect(toLocalPosix('/C:/a/b')).toBe('/C:/a/b')
  })
})

describe('本机 vs 远程分类（classifyWorkspacePath）', () => {
  /** macOS / Linux 宿主：远程根是 /srv/app，占位目录也在 /Users 下。 */
  const macRoot: WorkspaceRoot = {
    localPath: '/Users/me/.dsh/workspaces/remote/h-22/srv/app',
    remoteHost: 'h1',
    remoteRoot: '/srv/app',
    title: 'app'
  }
  const macAll = [macRoot]

  it('远程根下、相对路径、占位目录路径一律远程，终值来自 resolveWorkspacePath', async () => {
    const inside = await classifyWorkspacePath(macAll, macRoot, '/srv/app/a.png', { platform: 'darwin' })
    expect(inside).toEqual({ kind: 'remote', resolved: { hostKey: 'h1', absPath: '/srv/app/a.png', remote: true } })
    expect(await classifyWorkspacePath(macAll, macRoot, 'docs/c.md', { platform: 'darwin' })).toEqual({
      kind: 'remote',
      resolved: { hostKey: 'h1', absPath: '/srv/app/docs/c.md', remote: true }
    })
    // 占位目录下照抄的路径：换成远程根下的相对路径（POSIX 占位目录只在 POSIX 宿主上成立）。
    if (process.platform !== 'win32') {
      expect(await classifyWorkspacePath(macAll, macRoot, macRoot.localPath + '/x/y.md', { platform: 'darwin' })).toEqual({
        kind: 'remote',
        resolved: { hostKey: 'h1', absPath: '/srv/app/x/y.md', remote: true }
      })
    }
  })

  it('远程工作区里的盘符 / UNC 是本机文件（不抛错）', async () => {
    expect(await classifyWorkspacePath(macAll, macRoot, 'C:\\pic\\b.png', { platform: 'win32' })).toEqual({ kind: 'local' })
    expect(await classifyWorkspacePath(macAll, macRoot, '\\\\srv\\share\\a.png', { platform: 'win32' })).toEqual({ kind: 'local' })
  })

  it('macOS / Linux：根外的 / 开头路径本机存在且远端不存在 → 本机', async () => {
    const options = {
      platform: 'darwin' as NodeJS.Platform,
      localExists: (p: string) => p === '/Users/me/pic.png',
      remoteExists: async (p: string) => p === '/tmp/report.md'
    }
    expect(await classifyWorkspacePath(macAll, macRoot, '/Users/me/pic.png', options)).toEqual({ kind: 'local' })
    // 两端都在：远程优先（与安装本插件前一致的「先远程」）。
    expect(await classifyWorkspacePath(macAll, macRoot, '/tmp/report.md', options)).toMatchObject({ kind: 'remote' })
    // 本机不存在：远程。
    expect(await classifyWorkspacePath(macAll, macRoot, '/tmp/none.png', options)).toMatchObject({ kind: 'remote' })
    // 没有远端存在性判断（拿不到连接）：不做猜测，一律远程。
    expect(await classifyWorkspacePath(macAll, macRoot, '/Users/me/pic.png', { platform: 'darwin', localExists: () => true })).toMatchObject({
      kind: 'remote'
    })
  })

  it('Windows 宿主不做存在性判断：根外的 / 开头路径就是远程', async () => {
    let called = false
    const options = {
      platform: 'win32' as NodeJS.Platform,
      localExists: () => true,
      remoteExists: async () => {
        called = true
        return false
      }
    }
    expect(await classifyWorkspacePath(macAll, macRoot, '/Users/me/pic.png', options)).toMatchObject({ kind: 'remote' })
    expect(called).toBe(false)
  })

  it('本机工作区：非远程工作区里的一切都是本机', async () => {
    const localRoot: WorkspaceRoot = { localPath: 'C:\\Work\\app', remoteRoot: '/C:/Work/app', title: 'app' }
    expect(await classifyWorkspacePath([localRoot], localRoot, 'src/a.ts', { platform: 'win32' })).toEqual({ kind: 'local' })
    expect(await classifyWorkspacePath([localRoot], localRoot, '/C:/Work/app/src/a.ts', { platform: 'win32' })).toEqual({ kind: 'local' })
  })
})

describe('URI 编解码的字符边界', () => {
  it('文件名里的 # ? 空格 完整保留（不被 URL 的 hash / query 吞掉）', () => {
    const abs = '/srv/app/docs/a#1 ?q.txt'
    const uri = encodePathUri('h1', abs)
    expect(uri).not.toContain('#')
    expect(uri).not.toContain('?')
    expect(uri).not.toContain(' ')
    expect(parsePathUri(uri)).toEqual({ hostKey: 'h1', absPath: abs })
    // 宿主可能把它当 URL 处理：URL 解析后也不能丢字符。
    const viaUrl = new URL(uri)
    expect(viaUrl.hash).toBe('')
    expect(viaUrl.search).toBe('')
    expect(parsePathUri(viaUrl.href)).toEqual({ hostKey: 'h1', absPath: abs })
  })

  it('Windows 本地路径往返后盘符前不会多出前导 /', () => {
    const uri = encodePathUri(LOCAL_HOST_KEY, '/E:/GitHub/a.ts')
    expect(uri).toBe('dsh-resource://dshws/local/E:/GitHub/a.ts')
    expect(parsePathUri(uri)?.absPath).toBe('/E:/GitHub/a.ts')
    expect(parsePathUri(uri)?.absPath.startsWith('//')).toBe(false)
    // 解析结果再编码必须完全一致（标签按地址去重，写法必须稳定）。
    expect(encodePathUri('local', parsePathUri(uri)?.absPath ?? '')).toBe(uri)
  })

  it('hostKey 含 @ 与 : 时不被拆坏，端口不丢', () => {
    const uri = encodePathUri('root@10.0.0.1:2222', '/srv/app/a.md')
    expect(parsePathUri(uri)).toEqual({ hostKey: 'root@10.0.0.1:2222', absPath: '/srv/app/a.md' })
    // hostKey 整体编码（@ 与 : 都编码），但绝不按 / 拆分，端口不会丢。
    expect(uri).toBe('dsh-resource://dshws/root%4010.0.0.1%3A2222/srv/app/a.md')
  })

  it('同一路径只产出一种写法（重复 / 结尾斜杠都被归一）', () => {
    const a = encodePathUri('h1', '/srv//app/a.md/')
    expect(a).toBe('dsh-resource://dshws/h1/srv/app/a.md')
    expect(encodePathUri('h1', '/srv/app/a.md')).toBe(a)
  })

  it('中文与 emoji 往返', () => {
    const abs = '/srv/文档/😀 表情.md'
    expect(parsePathUri(encodePathUri('h1', abs))).toEqual({ hostKey: 'h1', absPath: abs })
  })
})
