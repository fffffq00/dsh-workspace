/*
 * @Description: Markdown 预览里的链接解析 —— 相对路径 / 锚点 / 外链的分类与目标绝对路径计算
 * @Author: YangHeng
 * @Date: 2026-12-11 22:40:00
 * @FilePath: /dsh-workspace/src/client/sidebar/md-link.ts
 *
 * 为什么需要：Markdown 正文里的 `[README.md](README.md)` 是相对当前文件的路径。
 * 预览在无脚本沙箱 iframe 里渲染，点这类链接会尝试在 iframe 内导航 —— 结果是一张空白页。
 * 这里只做「链接 → 目标绝对路径」的纯计算，真正的打开由调用方交给 sidebarRight.openResource。
 *
 * 路径一律是 POSIX 形式（远程绝对路径 / 本地 POSIX /C:/x），与 wire/path-uri.ts 的约定一致。
 */

/** 链接分类。 */
export type MdLinkTarget =
  /** 外链（http / https / mailto 等带协议的地址）：不拦截，交给浏览器。 */
  | { kind: 'external'; href: string }
  /** 页内锚点（#section）：在当前预览里滚动定位。 */
  | { kind: 'anchor'; id: string }
  /** 工作区内的文件：target 是解析后的绝对路径，hash 是可能带的锚点。 */
  | { kind: 'file'; path: string; hash?: string }
  /** 无法解析（空链接 / 协议相对 //host/x 等）：不拦截。 */
  | { kind: 'ignore' }

/** 带协议的地址（http:、https:、mailto:、tel:、ftp: 等）。 */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

/** 去掉 ?query 与 #hash，返回 [路径部分, hash]。 */
function splitHash(href: string): [string, string | undefined] {
  const hashAt = href.indexOf('#')
  const withoutHash = hashAt === -1 ? href : href.slice(0, hashAt)
  const hash = hashAt === -1 ? undefined : href.slice(hashAt + 1)
  const queryAt = withoutHash.indexOf('?')
  return [queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt), hash === '' ? undefined : hash]
}

/** 目录部分（与 path.posix.dirname 同义，浏览器侧不引 node:path）。 */
export function dirName(p: string): string {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

/** 逐段归一化绝对路径：处理 . / .. / 重复斜杠；结果始终以 / 开头。 */
export function normalizeAbs(p: string): string {
  const out: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      out.pop()
      continue
    }
    out.push(part)
  }
  return '/' + out.join('/')
}

/**
 * 解析 Markdown 链接。
 * @param href 原始 href（已做 HTML 实体解码，未做 URL 解码）
 * @param currentAbsPath 当前打开文件的绝对路径（相对路径以它的目录为基准）
 * @param root 工作区根（`/` 开头的链接以它为基准，与预览里图片的解析规则一致）
 */
export function resolveMdLink(href: string, currentAbsPath: string, root: string): MdLinkTarget {
  const raw = href.trim()
  if (raw === '') return { kind: 'ignore' }
  // 页内锚点：只有 # 开头才是（#L10 也算）。
  if (raw.startsWith('#')) return { kind: 'anchor', id: decodeURIComponentSafe(raw.slice(1)) }
  // 协议相对（//example.com/a）与带协议的地址都交还浏览器。
  if (raw.startsWith('//')) return { kind: 'ignore' }
  if (SCHEME.test(raw)) return { kind: 'external', href: raw }
  const [pathPart, hash] = splitHash(raw)
  const decoded = decodeURIComponentSafe(pathPart).replace(/\\/g, '/')
  if (decoded === '') return { kind: 'ignore' }
  // / 开头按工作区根解析（与内联图片的规则一致）；其余相对当前文件所在目录。
  const joined = decoded.startsWith('/') ? `${root}/${decoded}` : `${dirName(currentAbsPath)}/${decoded}`
  const path = normalizeAbs(joined)
  return hash === undefined ? { kind: 'file', path } : { kind: 'file', path, hash }
}

/** 解码 URL 转义；非法转义按原样返回（不抛错）。 */
function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** 相对文件链接在 DOM 上保存原始 href 的属性名（dataset 形式即 data-dshws-href）。 */
export const RAW_HREF_ATTR = 'data-dshws-href'

/** 只用到 get/setAttribute 的最小元素接口（真实 DOM 与测试替身都满足）。 */
export interface AttrElement {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

/** 能按选择器取元素的最小容器接口（真实 Document / Element 与测试替身都满足）。 */
export interface QueryContainer {
  querySelectorAll(selector: string): ArrayLike<AttrElement>
}

/** 读取元素上的原始 href（改写过的链接优先取保存值）。 */
export function rawHrefOf(el: Pick<AttrElement, 'getAttribute'>): string {
  return el.getAttribute(RAW_HREF_ATTR) ?? el.getAttribute('href') ?? ''
}

/** 点击一个链接应当做什么。 */
export type MdLinkAction =
  | { kind: 'ignore' }
  /** 页内锚点：在当前预览里滚动定位。 */
  | { kind: 'scroll'; id: string }
  /** 外链：交给浏览器新标签打开。 */
  | { kind: 'external'; href: string }
  /** 工作区内的文件：交给侧栏打开（不在预览里导航）。 */
  | { kind: 'open'; path: string }

/**
 * 链接点击的最终裁决（纯函数，便于单测）。
 * 传入的必须是**原始** href：改写后的下载地址是外链形态，会被判成 external。
 */
export function linkActionOf(href: string, currentAbsPath: string, root: string): MdLinkAction {
  const link = resolveMdLink(href, currentAbsPath, root)
  if (link.kind === 'ignore') return { kind: 'ignore' }
  if (link.kind === 'anchor') return { kind: 'scroll', id: link.id }
  if (link.kind === 'external') return { kind: 'external', href: link.href }
  return { kind: 'open', path: link.path }
}

/** 改写所需的两个外部能力：解析链接、按绝对路径生成下载地址。 */
export interface MdLinkRewriteDeps {
  /** 当前打开文件的绝对路径（相对链接的基准）。 */
  currentAbsPath: string
  /** 工作区根（`/` 开头的链接的基准）。 */
  root: string
  /** 绝对路径 → 下载地址（不带 inline，浏览器按附件处理）。 */
  downloadUrl(absPath: string): string
}

/** 改写结果：命中时返回原始 href 与新 href，未命中返回 undefined（保持原样）。 */
export interface MdLinkRewrite {
  raw: string
  download: string
}

/**
 * 计算一个 `<a>` 的 href 是否要改写为下载地址。
 *
 * 为什么要改写：预览在无脚本沙箱 iframe 里，右键「复制链接地址 / 在新标签页中打开 / 链接另存为」
 * 读的是 DOM 上的 href。相对链接（`README.md`）在 iframe 里没有意义 —— 复制出来是相对路径，
 * 另存为会请求 iframe 自身的地址。改写成 SFTP 下载地址后，这三个右键动作直接拿到可下载的绝对地址；
 * 左键点击仍由点击委托读原始 href（见 RAW_HREF_ATTR），在右侧栏预览。
 *
 * 外链与页内锚点不改写：它们的 href 本身就是有效的绝对地址 / 片段。
 */
export function planLinkRewrite(href: string, deps: MdLinkRewriteDeps): MdLinkRewrite | undefined {
  const link = resolveMdLink(href, deps.currentAbsPath, deps.root)
  if (link.kind !== 'file') return undefined
  return { raw: href, download: deps.downloadUrl(link.path) }
}

/**
 * 把容器里所有相对文件链接的 href 改写为下载地址，原始 href 存进 data-dshws-href。
 * 幂等：重复调用时按保存的原始 href 重新计算，不会把下载地址当成原始值。
 * @returns 改写的链接数量（便于测试与诊断）
 */
export function rewriteLinks(container: QueryContainer, deps: MdLinkRewriteDeps): number {
  let count = 0
  const anchors = container.querySelectorAll('a[href]')
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i] as AttrElement
    const plan = planLinkRewrite(rawHrefOf(a), deps)
    if (plan === undefined) continue
    a.setAttribute(RAW_HREF_ATTR, plan.raw)
    a.setAttribute('href', plan.download)
    count += 1
  }
  return count
}
