/*
 * @Description: 宿主 dsh-resource://file/ 地址的解析 —— 聊天里的 Markdown 链接 / @ 引用经此换成 本插件终值 URI
 * @Author: YangHeng
 * @Date: 2026-12-11 21:00:00
 * @FilePath: /dsh-workspace/src/workspace/resource-address.ts
 *
 * 为什么需要：宿主聊天正文里的文件链接不是工具结果，宿主按自己的规则生成
 *   dsh-resource://file/session/<会话>/<相对路径>   （会话工作区内）
 *   dsh-resource://file/absolute/<绝对路径>          （工作区外）
 * 远程工作区的会话里，这两类地址的路径都是「相对占位目录」的，必须由宿主用唯一解析器换算成
 * (hostKey, 绝对终值)。浏览器只做地址格式解析，不拼路径、不反查工作区。
 *
 * 规则与宿主 dsh-client-ui-chat 的 parseFileAddress 保持一致（只解析格式，不推导路径）。
 */

/** 宿主文件资源地址前缀。 */
export const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

export type ResourceAddress =
  | { scope: 'session'; sessionId: string; path: string }
  | { scope: 'absolute'; path: string }

function isDriveSegment(segment: string | undefined): boolean {
  return segment !== undefined && /^[A-Za-z]:$/.test(segment)
}

/** 解析宿主地址；不是宿主文件地址返回 undefined。 */
export function parseFileAddress(address: string): ResourceAddress | undefined {
  if (!address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  // 宿主会在 # ? 处截断（地址里不会有这两个字符的路径段）。
  const end = address.search(/[?#]/)
  const parts = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end).split('/')
  const scope = parts[0]
  const rest = parts.slice(1)
  try {
    if (scope === 'session') {
      const [id, ...segments] = rest
      if (id === undefined || id === '' || segments.length === 0) return undefined
      return { scope, sessionId: decodeURIComponent(id), path: segments.map((s) => decodeURIComponent(s)).join('/') }
    }
    if (scope === 'absolute') {
      const unc = rest[0] === '' && rest.length > 1
      const segments = (unc ? rest.slice(1) : rest).map((s) => decodeURIComponent(s))
      if (segments.length === 0 || segments[0] === '') return undefined
      if (unc) return { scope, path: '//' + segments.join('/') }
      return { scope, path: isDriveSegment(segments[0]) ? segments.join('/') : '/' + segments.join('/') }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** 一个路径段编码（与宿主 dsh-client-ui-chat 的 encodeSegment 一致）。 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 构造「会话范围」的宿主地址：路径相对会话 cwd（占位目录）。
 * 只做地址格式化，不做任何路径解析 —— 解析一律由宿主 resolveResource → resolveWorkspacePath 完成。
 */
export function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const tail = normalized.split('/').map(encodeSegment).join('/')
  return FILE_ADDRESS_PREFIX + 'session/' + encodeSegment(sessionId) + '/' + tail
}
