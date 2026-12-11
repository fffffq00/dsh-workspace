/*
 * @Description: 资源 URI（dsh-resource://dshws/…）的纯编解码 —— 宿主与浏览器 / 移动端共用的唯一实现
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/wire/path-uri.ts
 *
 * 为什么单独一份：src/workspace/path-resolver.ts 是宿主端的唯一路径实现，但它 import 了 node:path / node:fs，
 * 不能进浏览器 bundle。URI 的编解码是纯字符串运算，抽到这里后两端共用同一份，格式不会漂移；
 * 宿主端 path-resolver.ts 直接从这里 re-export，全系统只有这一份实现。
 *
 * 格式：dsh-resource://dshws/<encodeURIComponent(hostKey)>/<逐段编码的绝对路径>
 * 为什么以 dsh-resource:// 开头：宿主右侧栏 dsh-client-ui-sidebar-right 的 placeResource() 有硬约束
 *   if (!address.startsWith('dsh-resource://')) throw new Error(...)
 * 传 dshws:// 会在 Promise 回调里抛错、静默吞掉点击。所以本插件的终值地址必须包在宿主的 scheme 里，
 * 用 dshws 这一段做命名空间，把 (hostKey, absPath) 一起编进去 —— 不能退化成无主机的 file/absolute/…，
 * 否则多台 SSH 服务器同名路径会串台。
 * 整串是 URI 而不是 URL：右侧栏、标签去重都把它当字符串原样比较，
 * 所以 # ? 空格 等字符必须编码 —— 否则宿主把它当 URL 解析时 hash / query 会把路径吞掉。
 *
 * 本文件会进浏览器 bundle：不得 import zod 或任何 node: 模块。
 */

/** 本机工作区的 hostKey。 */
export const LOCAL_HOST_KEY = 'local'

/** 宿主的资源 scheme：右侧栏 placeResource() 只接受这个前缀。 */
export const HOST_RESOURCE_SCHEME = 'dsh-resource://'
/** 本插件在宿主 scheme 下的命名空间段：紧跟 dsh-resource:// 之后。 */
export const PATH_URI_NAMESPACE = 'dshws'
/** 本插件终值 URI 的完整前缀。 */
export const PATH_URI_SCHEME = HOST_RESOURCE_SCHEME + PATH_URI_NAMESPACE + '/'

/** 资源 URI 的解析结果。 */
export interface PathUri {
  /** 远程主机 id，或 'local'。 */
  hostKey: string
  /** 已确定的绝对终值（远程 POSIX / 本机本地 POSIX 形式）。 */
  absPath: string
}

/** 一个路径段的编码：encodeURIComponent 已覆盖 # ? 空格 等；冒号（盘符）保留可读性。 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** 绝对终值 → 资源 URI。hostKey 整体编码：含 @ : 的地址（root@10.0.0.1:2222）也能完整往返。 */
export function encodePathUri(hostKey: string, absPath: string): string {
  const segments = absPath.split('/').filter((s) => s !== '')
  const tail = segments.map(encodeSegment).join('/')
  return PATH_URI_SCHEME + encodeURIComponent(hostKey) + '/' + tail
}

/** 资源 URI → { hostKey, absPath }；不是本插件的 URI 返回 undefined。 */
export function parsePathUri(uri: string): PathUri | undefined {
  if (!uri.startsWith(PATH_URI_SCHEME)) return undefined
  const rest = uri.slice(PATH_URI_SCHEME.length)
  const at = rest.indexOf('/')
  if (at <= 0) return undefined
  try {
    const hostKey = decodeURIComponent(rest.slice(0, at))
    const tail = rest
      .slice(at)
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/')
    return { hostKey, absPath: tail }
  } catch {
    return undefined
  }
}

/** 本插件的终值 URI 判定（宿主 scheme + 本插件命名空间）。 */
export function isPathUri(uri: string): boolean {
  return uri.startsWith(PATH_URI_SCHEME)
}
