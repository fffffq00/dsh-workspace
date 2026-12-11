/*
 * @Description: Markdown 链接解析测试 —— 相对 / 上级 / 锚点 / 外链的分类与目标绝对路径
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/md-link.test.ts
 */
import { describe, expect, it } from 'vitest'
import { dirName, normalizeAbs, resolveMdLink } from './md-link.js'

const CUR = '/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md'
const ROOT = '/root/workspace/mani_skill2/DexGS/reverse-trajectory'

describe('resolveMdLink：相对文件链接', () => {
  it('同级文件（README.md）解析到当前文件所在目录', () => {
    expect(resolveMdLink('README.md', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md'
    })
  })

  it('./ 前缀与子目录', () => {
    expect(resolveMdLink('./train.py', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/train.py'
    })
    expect(resolveMdLink('scripts/train.py', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/scripts/train.py'
    })
  })

  it('上级目录 ../docs/guide.md', () => {
    expect(resolveMdLink('../docs/guide.md', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/docs/guide.md'
    })
  })

  it('/ 开头按工作区根解析（与内联图片规则一致）', () => {
    expect(resolveMdLink('/docs/a.md', CUR, ROOT)).toEqual({ kind: 'file', path: `${ROOT}/docs/a.md` })
  })

  it('带 #anchor：保留 hash，路径不带', () => {
    expect(resolveMdLink('README.md#install', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md',
      hash: 'install'
    })
  })

  it('带 #L10 行号与 ?query：query 丢弃、hash 保留', () => {
    expect(resolveMdLink('src/a.py#L10', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/src/a.py',
      hash: 'L10'
    })
    expect(resolveMdLink('src/a.py?v=1', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/src/a.py'
    })
  })

  it('中文 / 空格经 URL 解码后落到真实路径', () => {
    expect(resolveMdLink('%E8%AF%B4%E6%98%8E.md', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/说明.md'
    })
    expect(resolveMdLink('a%20b.md', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/a b.md'
    })
  })

  it('反斜杠按分隔符处理（Windows 风格链接）', () => {
    expect(resolveMdLink('docs\\guide.md', CUR, ROOT)).toEqual({
      kind: 'file',
      path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/docs/guide.md'
    })
  })
})

describe('resolveMdLink：外链与锚点放行', () => {
  it('http / https / mailto 是外链', () => {
    expect(resolveMdLink('https://example.com/a', CUR, ROOT)).toEqual({ kind: 'external', href: 'https://example.com/a' })
    expect(resolveMdLink('http://example.com', CUR, ROOT)).toEqual({ kind: 'external', href: 'http://example.com' })
    expect(resolveMdLink('mailto:a@b.c', CUR, ROOT)).toEqual({ kind: 'external', href: 'mailto:a@b.c' })
  })

  it('# 开头是页内锚点', () => {
    expect(resolveMdLink('#install', CUR, ROOT)).toEqual({ kind: 'anchor', id: 'install' })
    expect(resolveMdLink('#L10', CUR, ROOT)).toEqual({ kind: 'anchor', id: 'L10' })
  })

  it('空链接 / 协议相对地址不处理', () => {
    expect(resolveMdLink('', CUR, ROOT)).toEqual({ kind: 'ignore' })
    expect(resolveMdLink('   ', CUR, ROOT)).toEqual({ kind: 'ignore' })
    expect(resolveMdLink('//example.com/a', CUR, ROOT)).toEqual({ kind: 'ignore' })
  })
})

describe('路径工具', () => {
  it('dirName 与 path.posix.dirname 同义', () => {
    expect(dirName('/a/b/c.md')).toBe('/a/b')
    expect(dirName('/c.md')).toBe('/')
    expect(dirName('c.md')).toBe('/')
  })

  it('normalizeAbs 处理 . / .. / 重复斜杠，且始终以 / 开头', () => {
    expect(normalizeAbs('/a//b/./c/../d')).toBe('/a/b/d')
    expect(normalizeAbs('/a/b/../../c')).toBe('/c')
    expect(normalizeAbs('/a')).toBe('/a')
  })
})
