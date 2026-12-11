/*
 * @Description: 路径解析的唯一事实来源（宿主 Node 端）—— 输入路径 → (hostKey, 绝对终值)，以及 URI 编解码
 * @Author: YangHeng
 * @Date: 2026-12-11 20:00:00
 * @FilePath: /dsh-workspace/src/workspace/path-resolver.ts
 *
 * 规则只有两条：
 *   1. 绝对路径直接用（POSIX 判定），原样传递，禁止拆解 / 截断 / 再拼前缀；
 *   2. 相对路径 path.posix.join(工作区根, p)，一次性生成终值。
 * 唯一例外：模型照抄会话占位目录的绝对路径时，按 path.relative 换成工作区根下的相对路径再拼接。
 *
 * 浏览器 / 移动端不得自己实现这些规则：一律走 resolveWorkspacePath 或 workspaceRoots RPC。
 * 方案：.docs/远程工作区/路径唯一事实来源.md
 */
import path from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { execRootOf, type RemoteBinding } from './bindings.js'
import { LOCAL_HOST_KEY, encodePathUri, parsePathUri } from '../wire/path-uri.js'

const posix = path.posix

/**
 * URI 编解码只有一份实现：src/wire/path-uri.ts（纯字符串，浏览器 / 移动端共用）。
 * 这里 re-export，宿主侧调用方照旧从本模块取，不会出现两套格式。
 */
export { LOCAL_HOST_KEY, PATH_URI_SCHEME, encodePathUri, parsePathUri } from '../wire/path-uri.js'

/** 一个工作区的唯一权威根。 */
export interface WorkspaceRoot {
  /** 占位目录 / 会话 cwd（本机原生形式）。 */
  localPath: string
  /** 远程主机 id；本机工作区为 undefined。 */
  remoteHost?: string
  /** 权威根：远程为 SFTP 视角绝对路径；本机为本地 POSIX 形式（/C:/x）。 */
  remoteRoot: string
  title: string
}

/** 解析结果：hostKey + 绝对终值。 */
export interface ResolvedPath {
  /** 远程主机 id，或 'local'。 */
  hostKey: string
  /** 绝对终值：远程为 POSIX 绝对路径；本机为本地 POSIX 形式。 */
  absPath: string
  remote: boolean
}

function isWindowsAbsolute(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

/** 本机原生路径 → 本地 POSIX 形式（C:\x → /C:/x；/x 原样），去结尾斜杠。 */
export function toLocalPosix(p: string): string {
  const s = p.replace(/\\/g, '/')
  const trimmed = s.length > 1 ? s.replace(/\/+$/, '') : s
  return /^[A-Za-z]:/.test(trimmed) ? '/' + trimmed : trimmed
}

/** 本地 POSIX 形式 → 宿主原生写法（/C:/x → C:/x；/home/a 原样）。 */
export function fromLocalPosix(p: string): string {
  return /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p
}

/** 比较键：Windows 风格忽略大小写，POSIX 区分大小写。 */
function keyOf(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(s) || s.startsWith('//') ? s.toLowerCase() : s
}

function realOrSelf(p: string): string {
  if (p.startsWith('\\\\')) return p
  try {
    return existsSync(p) ? realpathSync.native(p) : p
  } catch {
    return p
  }
}

/**
 * input 位于 root 之下时返回相对路径（root 本身为 ''），否则 undefined。
 * 字面与 realpath 两种写法都试：家目录 / DSH_HOME 可能是符号链接。
 */
function relativeTo(root: string, target: string): string | undefined {
  for (const r of [root, realOrSelf(root)]) {
    for (const t of [target, realOrSelf(target)]) {
      const rel = path.relative(r, t)
      if (rel === '') return ''
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/')
      if (process.platform === 'darwin') {
        const rr = r.replace(/\/+$/, '')
        const lower = t.toLowerCase()
        if (lower === rr.toLowerCase()) return ''
        if (lower.startsWith(rr.toLowerCase() + '/')) return t.slice(rr.length + 1)
      }
    }
  }
  return undefined
}

/** 该路径位于哪个已登记工作区之下（取最深的那个）；都不在时返回 undefined。 */
function ownerOf(roots: readonly WorkspaceRoot[], input: string): { root: WorkspaceRoot; rel: string } | undefined {
  const key = keyOf(input)
  let hit: { root: WorkspaceRoot; rel: string } | undefined
  for (const root of roots) {
    const base = keyOf(root.localPath)
    if (key !== base && !key.startsWith(base + '/')) continue
    if (hit !== undefined && root.localPath.length <= hit.root.localPath.length) continue
    hit = { root, rel: relativeTo(root.localPath, input) ?? '' }
  }
  return hit
}

/**
 * 唯一入口：把输入路径解析成 (hostKey, 绝对终值)。
 * @param roots 全部已登记工作区（用于识别「模型照抄的占位目录路径」属于哪个工作区）。
 * @param root 当前会话所属工作区（相对路径的基准）。
 */
export function resolveWorkspacePath(roots: readonly WorkspaceRoot[], root: WorkspaceRoot, input: string): ResolvedPath {
  const raw = input.trim()
  if (raw === '') throw new Error('路径不能为空。')

  // 1) 占位目录下的绝对路径：换成所属工作区根下的相对路径（本地 ⇄ 远程的唯一对应关系）。
  if (isWindowsAbsolute(raw) || path.isAbsolute(raw)) {
    const owner = ownerOf(roots, path.resolve(raw))
    if (owner !== undefined) {
      const remoteRoot = owner.root.remoteRoot
      return finalize(owner.root, owner.rel === '' ? remoteRoot : posix.join(remoteRoot, owner.rel))
    }
  }

  // 2) 绝对路径：直接用，原样传递。
  if (posix.isAbsolute(raw) && !isWindowsAbsolute(raw)) {
    return finalize(root, posix.normalize(raw.replace(/\\/g, '/')))
  }
  if (isWindowsAbsolute(raw)) {
    // 本机工作区：盘符 / UNC 就是本机路径，换成本地 POSIX 形式直接用（工作区外的本机文件也走这条）。
    if (root.remoteHost === undefined) return finalize(root, toLocalPosix(raw))
    throw new Error('远程工作区中不能访问本机路径：' + raw + '。请使用远程路径（如 ' + root.remoteRoot + '/...）或相对路径。')
  }

  // 3) 相对路径：与权威根一次性拼接。
  return finalize(root, posix.join(root.remoteRoot, raw))
}

function finalize(root: WorkspaceRoot, abs: string): ResolvedPath {
  const remote = root.remoteHost !== undefined
  const cleaned = remote ? (abs.length > 1 ? abs.replace(/\/+$/, '') : abs) : toLocalPosix(abs)
  return { hostKey: root.remoteHost ?? LOCAL_HOST_KEY, absPath: cleaned, remote }
}

/** 解析结果 → 资源 URI。 */
export function uriOf(resolved: ResolvedPath): string {
  return encodePathUri(resolved.hostKey, resolved.absPath)
}

/**
 * 远程绑定 → 工作区根。占位目录就是会话 cwd；根用 SFTP 视角的 remotePath
 * （exec 视角只在执行层内部消化，见规格书「execPath 边界」）。
 * @param view 'exec'：根换成 SSH exec 视角（agent 工具内部识别模型输入用，不进 URI / 前端）。
 */
export function workspaceRootOf(binding: RemoteBinding, view: 'sftp' | 'exec' = 'sftp'): WorkspaceRoot {
  return {
    localPath: binding.localPath,
    remoteHost: binding.hostId,
    remoteRoot: view === 'exec' ? execRootOf(binding) : binding.remotePath,
    title: binding.title
  }
}

/** 本机工作区 → 工作区根（root 为本地 POSIX 形式，与 resolveWorkspacePath 的输出同一口径）。 */
export function localWorkspaceRoot(localPath: string, title?: string): WorkspaceRoot {
  const abs = path.resolve(localPath)
  return { localPath: abs, remoteRoot: toLocalPosix(abs), title: title ?? path.basename(abs) }
}

/** 全部已登记工作区 + 本机工作区（同一 localPath 只留一条，本机在前）。 */
export function workspaceRootsOf(
  bindings: readonly RemoteBinding[],
  localPaths: readonly string[] = [],
  view: 'sftp' | 'exec' = 'sftp'
): WorkspaceRoot[] {
  const out = new Map<string, WorkspaceRoot>()
  for (const p of localPaths) {
    const root = localWorkspaceRoot(p)
    out.set(keyOf(root.localPath), root)
  }
  for (const binding of bindings) {
    const root = workspaceRootOf(binding, view)
    const key = keyOf(root.localPath)
    if (!out.has(key)) out.set(key, root)
  }
  return [...out.values()]
}

/** 「本机 vs 远程」分类结果：本机交还宿主处理，远程带上解析好的终值。 */
export type WorkspacePathKind = { kind: 'local' } | { kind: 'remote'; resolved: ResolvedPath }

/** 分类时的环境：平台与存在性判断（宿主平台 / 文件系统，测试可替换）。 */
export interface ClassifyWorkspaceOptions {
  /** 宿主平台，默认 process.platform。 */
  platform?: NodeJS.Platform
  /** 本机是否存在（默认 existsSync）。 */
  localExists?: (nativePath: string) => boolean
  /** 远端是否存在（异步；缺省 = 不做存在性判断，一律当远程）。 */
  remoteExists?: (absPath: string) => Promise<boolean>
}

/**
 * 唯一入口的「本机 vs 远程」分类：present 这类既可能收到本机文件、又可能收到工作区文件的场景用它。
 *
 * - 远程工作区里的 Windows 盘符 / UNC 路径：resolveWorkspacePath 直接报错 → 本机文件。
 * - macOS / Linux 宿主上 `/ 开头且不在远程工作区根下` 的路径有歧义（/Users/me/a.png 也是 / 开头）：
 *   只对这类路径做一次存在性判断 —— 本机存在且远端不存在 → 本机；其余（含判断不了的情况）一律远程。
 * - 在远程根下、相对路径、占位目录下的路径没有歧义，一律走 resolveWorkspacePath。
 */
export async function classifyWorkspacePath(
  roots: readonly WorkspaceRoot[],
  root: WorkspaceRoot,
  input: string,
  options: ClassifyWorkspaceOptions = {}
): Promise<WorkspacePathKind> {
  let resolved: ResolvedPath
  try {
    resolved = resolveWorkspacePath(roots, root, input)
  } catch {
    // resolveWorkspacePath 只对「远程工作区里的本机绝对路径」（盘符 / UNC）抛错。
    return { kind: 'local' }
  }
  if (!resolved.remote) return { kind: 'local' }
  const platform = options.platform ?? process.platform
  const raw = input.trim()
  if (platform !== 'win32' && raw.startsWith('/') && !insideRoot(root.remoteRoot, resolved.absPath)) {
    const localExists = options.localExists ?? ((p: string) => existsSync(p))
    if (localExists(raw) && options.remoteExists !== undefined && !(await options.remoteExists(resolved.absPath))) return { kind: 'local' }
  }
  return { kind: 'remote', resolved }
}

function insideRoot(root: string, p: string): boolean {
  const r = root.length > 1 ? root.replace(/\/+$/, '') : root
  return r === '/' || p === r || p.startsWith(`${r}/`)
}
