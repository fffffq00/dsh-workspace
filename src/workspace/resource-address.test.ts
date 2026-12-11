/*
 * @Description: 宿主 dsh-resource://file/ 地址解析测试 —— 只解析格式，不推导路径
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/workspace/resource-address.test.ts
 */
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { parseFileAddress, sessionFileAddress } from './resource-address.js'

describe('宿主文件资源地址', () => {
  it('session 范围：解码会话与相对路径（中文逐段编码）', () => {
    expect(parseFileAddress('dsh-resource://file/session/s1/docs/%E8%AF%B4%E6%98%8E.md')).toEqual({
      scope: 'session',
      sessionId: 's1',
      path: 'docs/说明.md'
    })
    // 空相对路径 = 工作区根（宿主对根生成空路径）。
    expect(parseFileAddress('dsh-resource://file/session/s1/')).toEqual({ scope: 'session', sessionId: 's1', path: '' })
  })

  it('absolute 范围：盘符不加前导 /，POSIX 加，UNC 保留 //', () => {
    expect(parseFileAddress('dsh-resource://file/absolute/C:/x/y.txt')).toEqual({ scope: 'absolute', path: 'C:/x/y.txt' })
    expect(parseFileAddress('dsh-resource://file/absolute/home/a')).toEqual({ scope: 'absolute', path: '/home/a' })
    expect(parseFileAddress('dsh-resource://file/absolute//srv/share/a')).toEqual({ scope: 'absolute', path: '//srv/share/a' })
  })

  it('不是宿主地址 / 结构不全 / 编码损坏都返回 undefined', () => {
    expect(parseFileAddress('dsh-resource://dshws/h1/a.txt')).toBeUndefined()
    expect(parseFileAddress('https://x')).toBeUndefined()
    expect(parseFileAddress('dsh-resource://file/')).toBeUndefined()
    expect(parseFileAddress('dsh-resource://file/session/')).toBeUndefined()
    expect(parseFileAddress('dsh-resource://file/session/s1')).toBeUndefined()
    expect(parseFileAddress('dsh-resource://file/absolute/')).toBeUndefined()
    expect(parseFileAddress('dsh-resource://file/session/s1/%E0%A4%A')).toBeUndefined()
  })

  it('# ? 处截断（宿主自己生成的地址不会带这两个字符）', () => {
    expect(parseFileAddress('dsh-resource://file/absolute/home/a#frag')).toEqual({ scope: 'absolute', path: '/home/a' })
    expect(parseFileAddress('dsh-resource://file/absolute/home/a?q=1')).toEqual({ scope: 'absolute', path: '/home/a' })
  })
})


/** 与 gateway.resolveResource 相同的拼接规则（会话范围地址的路径相对会话 cwd）。 */
function targetOf(cwd: string, rel: string): string {
  if (path.posix.isAbsolute(rel)) return rel
  return rel === '' ? cwd : path.join(cwd, rel)
}

describe('会话范围地址的路径拼接', () => {
  it('相对路径拼到会话 cwd 上（占位目录）', () => {
    expect(targetOf('C:\\Users\\me\\.dsh\\ws\\proj', 'docs/a.md')).toBe('C:\\Users\\me\\.dsh\\ws\\proj\\docs\\a.md')
  })

  it('【回归】绝对路径不能被拼到 cwd 上', () => {
    // 聊天里打开远程文件时，宿主生成的是 session 范围 + 绝对路径：
    // path.join(cwd, '/root/...') 会得到 cwd/root/...（Windows 上还会丢盘符分隔），文件就不存在了。
    const cwd = 'C:\\Users\\me\\.dsh\\workspaces\\remote\\h\\root\\workspace\\proj'
    expect(targetOf(cwd, '/root/workspace/proj/a.md')).toBe('/root/workspace/proj/a.md')
    expect(targetOf(cwd, '/srv/app/a.md')).toBe('/srv/app/a.md')
  })
})

describe('会话范围地址的绝对路径（双斜杠开头）', () => {
  it('//root/... 解码后得到完整的 /root/...（不是双斜杠）', () => {
    // 宿主对会话工作区外的路径生成 session/<id>//abs/path，split('/') 后首段是空串。
    const parsed = parseFileAddress('dsh-resource://file/session/s1//root/workspace/proj/a.md')
    expect(parsed).toEqual({ scope: 'session', sessionId: 's1', path: '/root/workspace/proj/a.md' })
    expect(parsed?.path.startsWith('//')).toBe(false)
  })

  it('# ? 空格与中文：解码后原样保留', () => {
    const parsed = parseFileAddress('dsh-resource://file/session/s1/a%23b%20c%3Fd%20%E4%B8%AD.md')
    expect(parsed?.path).toBe('a#b c?d 中.md')
  })

  it('sessionFileAddress 与 parseFileAddress 往返（相对路径）', () => {
    const addr = sessionFileAddress('s1', 'docs/说明.md')
    expect(addr).toBe('dsh-resource://file/session/s1/docs/%E8%AF%B4%E6%98%8E.md')
    expect(parseFileAddress(addr)).toEqual({ scope: 'session', sessionId: 's1', path: 'docs/说明.md' })
  })
})

describe('【回归】交付卡片给出的 Windows 占位目录地址', () => {
  // 用户实测：点击 present 卡片时宿主 fileAddressFor() 拼出的就是这条地址。
  const ADDRESS =
    'dsh-resource://file/absolute/C:/Users/26249/.dsh/workspaces/remote/10.7.30.150-root-32093/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md'

  it('解析成 absolute 范围 + 完整本机占位路径（不丢盘符、不丢段）', () => {
    expect(parseFileAddress(ADDRESS)).toEqual({
      scope: 'absolute',
      path: 'C:/Users/26249/.dsh/workspaces/remote/10.7.30.150-root-32093/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md'
    })
  })

  it('占位路径的目录前缀可以被工作区根稳定识别（供 resolveWorkspacePath 换算）', () => {
    const parsed = parseFileAddress(ADDRESS)
    const placeholderRoot = 'C:/Users/26249/.dsh/workspaces/remote/10.7.30.150-root-32093'
    expect(parsed?.scope).toBe('absolute')
    expect(parsed?.scope === 'absolute' && parsed.path.startsWith(placeholderRoot + '/')).toBe(true)
  })
})
