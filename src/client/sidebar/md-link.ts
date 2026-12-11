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
