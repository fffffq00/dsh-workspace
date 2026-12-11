/*
 * @Description: 标签导航参数里「定位到某个绝对路径」的编码 —— 路径原样透传，不拆成会话 + 相对路径
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/reveal-params.ts
 *
 * 宿主 openTab / openResource 的 params 只带一个绝对路径（远程 POSIX / 本机本地 POSIX 形式），
 * 「文件管理」标签（RemoteFilesTab）拿到后直接与宿主给的工作区根比较是否同一根，不在浏览器侧重算路径。
 * 定位是否已处理按宿主导航 revision 判断（见 RemoteFilesTab）；nonce 供没有 revision 的旧宿主兜底。
 */

/** 「文件管理」标签的定位导航参数。 */
export interface RevealParams {
  /** 要定位的绝对路径；缺省 = 目标就是工作区根，只打开不定位。 */
  reveal?: string
  /** 定位的是文件夹：连目标本身一起展开。 */
  expand?: boolean
  nonce: number
}

export function revealParams(target: string | undefined, expand: boolean, nonce: number): Record<string, unknown> {
  return { ...(target !== undefined ? { reveal: target } : {}), ...(target !== undefined && expand ? { expand: true } : {}), nonce }
}

/** 从导航参数里读定位目标（只接受字符串，其余一律忽略）。 */
export function parseRevealParams(params: unknown): RevealParams | undefined {
  if (params === null || typeof params !== 'object') return undefined
  const p = params as { reveal?: unknown; expand?: unknown; nonce?: unknown }
  if (typeof p.reveal !== 'string' || p.reveal === '') return undefined
  return { reveal: p.reveal, expand: p.expand === true, nonce: typeof p.nonce === 'number' ? p.nonce : 0 }
}
