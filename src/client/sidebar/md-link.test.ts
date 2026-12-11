/*
 * @Description: Markdown 链接解析测试 —— 相对 / 上级 / 锚点 / 外链的分类与目标绝对路径
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/md-link.test.ts
 */
import { describe, expect, it } from 'vitest'
import { RAW_HREF_ATTR, dirName, linkActionOf, normalizeAbs, planLinkRewrite, rawHrefOf, resolveMdLink, rewriteLinks } from './md-link.js'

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

// ---------------------------------------------------------------- href 改写

/** 极简假 DOM：只实现 rewriteLinks 用到的 get/setAttribute 与 querySelectorAll。 */
function fakeDoc(hrefs: readonly string[]) {
  const attrs = hrefs.map((h) => new Map<string, string>([['href', h]]))
  const nodes = attrs.map((m) => ({
    getAttribute: (n: string) => m.get(n) ?? null,
    setAttribute: (n: string, v: string) => void m.set(n, v)
  }))
  return {
    nodes,
    container: { querySelectorAll: () => nodes }
  }
}

const download = (absPath: string): string =>
  `/dsh-workspace/sftp/download?host=root%4010.7.30.150%3A32093&path=${encodeURIComponent(absPath)}`

const DEPS = { currentAbsPath: CUR, root: ROOT, downloadUrl: download }

describe('rewriteLinks：相对链接改写为下载地址', () => {
  it('相对文件链接的 href 变成 SFTP 下载地址，原始值存进 data-dshws-href', () => {
    const { nodes, container } = fakeDoc(['README.md'])
    expect(rewriteLinks(container, DEPS)).toBe(1)
    expect(nodes[0]?.getAttribute(RAW_HREF_ATTR)).toBe('README.md')
    expect(nodes[0]?.getAttribute('href')).toBe(download('/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md'))
    expect(nodes[0]?.getAttribute('href')).toMatch(/^\/dsh-workspace\/sftp\/download\?/)
    // 不带 inline：右键「链接另存为 / 在新标签页打开」拿到的是附件下载，不是内联渲染。
    expect(nodes[0]?.getAttribute('href')).not.toContain('inline=1')
  })

  it('带 #anchor 的相对链接同样改写（hash 不进入下载地址）', () => {
    const { nodes, container } = fakeDoc(['README.md#install'])
    rewriteLinks(container, DEPS)
    expect(nodes[0]?.getAttribute(RAW_HREF_ATTR)).toBe('README.md#install')
    expect(nodes[0]?.getAttribute('href')).toBe(download('/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md'))
  })

  it('外链与页内锚点保持原 href，不写 data 属性', () => {
    const { nodes, container } = fakeDoc(['https://example.com/a', 'mailto:a@b.c', '#install'])
    expect(rewriteLinks(container, DEPS)).toBe(0)
    expect(nodes[0]?.getAttribute('href')).toBe('https://example.com/a')
    expect(nodes[1]?.getAttribute('href')).toBe('mailto:a@b.c')
    expect(nodes[2]?.getAttribute('href')).toBe('#install')
    expect(nodes[0]?.getAttribute(RAW_HREF_ATTR)).toBeNull()
    expect(nodes[2]?.getAttribute(RAW_HREF_ATTR)).toBeNull()
  })

  it('幂等：重复改写不会把下载地址当成原始 href', () => {
    const { nodes, container } = fakeDoc(['README.md'])
    rewriteLinks(container, DEPS)
    const first = nodes[0]?.getAttribute('href')
    expect(rewriteLinks(container, DEPS)).toBe(1)
    expect(nodes[0]?.getAttribute(RAW_HREF_ATTR)).toBe('README.md')
    expect(nodes[0]?.getAttribute('href')).toBe(first)
  })
})

describe('planLinkRewrite', () => {
  it('只有 file 类链接产出改写计划', () => {
    expect(planLinkRewrite('README.md', DEPS)).toEqual({
      raw: 'README.md',
      download: download('/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md')
    })
    expect(planLinkRewrite('https://example.com', DEPS)).toBeUndefined()
    expect(planLinkRewrite('#install', DEPS)).toBeUndefined()
    expect(planLinkRewrite('//example.com/a', DEPS)).toBeUndefined()
  })
})

describe('左键点击仍按原始 href 判定', () => {
  it('rawHrefOf 优先读 data-dshws-href', () => {
    const { nodes, container } = fakeDoc(['README.md'])
    rewriteLinks(container, DEPS)
    expect(rawHrefOf(nodes[0] as never)).toBe('README.md')
    // 未改写的元素退回 href
    expect(rawHrefOf({ getAttribute: (n: string) => (n === 'href' ? 'https://x.y' : null) })).toBe('https://x.y')
  })

  it('改写后的链接左键点击仍然 open 到绝对路径（不会当成外链）', () => {
    const { nodes, container } = fakeDoc(['README.md'])
    rewriteLinks(container, DEPS)
    const action = linkActionOf(rawHrefOf(nodes[0] as never), CUR, ROOT)
    expect(action).toEqual({ kind: 'open', path: '/root/workspace/mani_skill2/DexGS/reverse-trajectory/README.md' })
    // 若误用改写后的 href：下载地址是 / 开头的站内路径，会被当成「工作区根下的文件」，
    // 打开一个不存在的 dsh-workspace/sftp/download —— 这正是必须读原始值的原因。
    expect(linkActionOf(nodes[0]?.getAttribute('href') ?? '', CUR, ROOT)).toEqual({
      kind: 'open',
      path: `${ROOT}/dsh-workspace/sftp/download`
    })
  })

  it('外链 → external、锚点 → scroll、相对路径 → open', () => {
    expect(linkActionOf('https://example.com/a', CUR, ROOT)).toEqual({ kind: 'external', href: 'https://example.com/a' })
    expect(linkActionOf('#install', CUR, ROOT)).toEqual({ kind: 'scroll', id: 'install' })
    expect(linkActionOf('', CUR, ROOT)).toEqual({ kind: 'ignore' })
  })
})
