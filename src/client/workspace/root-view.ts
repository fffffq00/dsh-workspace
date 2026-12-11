/*
 * @Description: 浏览器端的「工作区根」视图与显示辅助 —— 只承载宿主 workspaceRoots RPC 给出的结论，不做路径推导
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/root-view.ts
 *
 * 浏览器 / 移动端不再自己拼路径、反查工作区：根目录一律来自宿主 RPC workspaceRoots，
 * 绝对路径一律来自工具结果里的 uri（dsh-resource://dshws/<hostKey>/<absPath>）或宿主给出的绝对路径。
 *
 * 本文件里只有两类东西：
 * 1. 纯格式转换（本机原生写法 ⇄ 本地 POSIX 形式、显示用路径）；
 * 2. 界面判定（这个文件是否在「宿主给的这个根」之下）—— 只影响按钮显隐与树内定位，
 *    不参与任何路径解析；解析只在宿主 src/workspace/path-resolver.ts 里做。
 */
import { LOCAL_HOST_KEY } from '../../wire/path-uri.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'

export type { WorkspaceRootView }

/** 本机会话的 RPC 主机 id 前缀（与宿主 local/local-fs.ts 一致）。 */
export const LOCAL_HOST_PREFIX = 'local:'

/** 路径 → 界面显示 / 复制用的写法：本机 Windows 路径还原成 C:\\x\\y，其余原样。 */
export function displayPath(p: string): string {
  return /^\/[A-Za-z]:(\/|$)/.test(p) ? p.slice(1).replace(/\//g, '\\') : p
}

/** 本机路径 → 宿主地址里的写法（正斜杠原生路径）：/C:/x/a → C:/x/a；/home/a 原样。 */
export function nativeSlashPath(p: string): string {
  return /^\/[A-Za-z]:(\/|$)/.test(p) ? p.slice(1) : p
}

/** 本机原生路径 → 本地 POSIX 形式（C:\\x → /C:/x；/x 原样），去结尾斜杠。只做格式转换。 */
export function toLocalPosix(p: string): string {
  const s = p.replace(/\\/g, '/')
  const trimmed = s.length > 1 ? s.replace(/\/+$/, '') : s
  return /^[A-Za-z]:/.test(trimmed) ? '/' + trimmed : trimmed
}

/** hostKey 是否本机（宿主统一用 'local' 表示本机工作区）。 */
export function isLocalHostKey(hostKey: string): boolean {
  return hostKey === LOCAL_HOST_KEY
}

/** 远程（SFTP）侧的根；本机根返回 undefined。 */
export function remoteRootOf(view: WorkspaceRootView | undefined): { hostId: string; root: string; title: string } | undefined {
  if (view === undefined || view.remoteHost === undefined) return undefined
  return { hostId: view.remoteHost, root: view.root, title: view.title }
}

/** 两个根是否同一个工作区（主机 + 根路径都由宿主给出，这里只比较相等）。 */
export function sameRoot(a: WorkspaceRootView | undefined, b: WorkspaceRootView | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.hostKey === b.hostKey && a.root === b.root
}

/**
 * 文件读写用的 RPC 主机 id。
 * 远程 = 主机 id；本机 = local:<会话>（宿主按会话 cwd 限定范围），工作区外只读文件用 local:*。
 * 这是 RPC 寻址约定，不是路径计算。
 */
export function rpcHostIdOf(view: WorkspaceRootView, sessionId: string): string {
  return view.remoteHost ?? `${LOCAL_HOST_PREFIX}${sessionId}`
}

/**
 * 绝对路径是否就在宿主给的这个根之下（含根本身）。
 * 只用于界面判定：可写按钮、树内定位；路径解析一律在宿主端完成。
 */
export function isUnderRoot(root: string, absPath: string): boolean {
  const r = trimSlash(root)
  const p = trimSlash(absPath)
  if (r === '/' || r === '') return p.startsWith('/')
  return p === r || p.startsWith(`${r}/`)
}

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

/**
 * 把「绝对路径」规范成 URI 里用的终值；相对路径 / UNC 返回 undefined（浏览器不拼路径）。
 * - 盘符写法（C:\\x）→ 本地 POSIX 形式（/C:/x）；
 * - 已确定的 POSIX 绝对路径原样；
 * - 远程工作区里出现盘符路径视为无效（那不是远程路径）。
 */
export function absoluteOf(view: WorkspaceRootView, input: string): string | undefined {
  const raw = input.trim()
  if (raw === '') return undefined
  if (raw.startsWith('//')) return undefined
  const slashed = raw.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(slashed)) {
    // 盘符路径只属于本机工作区。
    return view.remoteHost === undefined ? toLocalPosix(slashed) : undefined
  }
  return slashed.startsWith('/') ? trimSlash(slashed) : undefined
}
