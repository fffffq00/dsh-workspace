/*
 * @Description: 文件查看器的「URI → 查看器目标」映射 —— 直接使用 URI 里的 hostKey 与绝对路径，不做任何路径计算
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/remote-file-tab.ts
 *
 * 宿主交给右侧栏的资源地址只有一种格式：dsh-resource://dshws/<hostKey>/<absPath>（见 src/wire/path-uri.ts）。
 * hostKey 与绝对路径都已是终值：这里只把它们搬进查看器需要的数据结构，
 * 唯一的「判断」是「这个文件在不在宿主给的某个工作区根之下」—— 只用于标题、可写性与内联资源基准。
 */
import { LOCAL_HOST_KEY, parsePathUri } from '../../wire/path-uri.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'
import { LOCAL_HOST_PREFIX, isUnderRoot } from '../workspace/root-view.js'

/** 宿主标签自身的动作（dsh-client-ui-sidebar-right 的 tabActions；旧宿主没有）。 */
interface SidebarTabActions {
  /** replaceTab: true = 在本标签所在窗格原位替换本标签（宿主 place() 把它换成本标签 id）。 */
  openTab?(kind: string, options?: { replaceTab?: boolean; params?: unknown; revealIfOpened?: boolean }): void
  close?(): void
}

export interface SidebarTabInfo {
  tab: {
    id: string
    kind: string
    title: string
    contentId: string
    visible?: boolean
    navigation?: { params?: unknown; revision?: number }
    actions?: SidebarTabActions
  }
}

/** 查看器目标：主机 id + 绝对路径 + 显示信息。 */
export interface ViewerTarget {
  /** RPC 主机 id：远程 = 主机 id；本机工作区内 = local:<会话>；本机其他路径 = local:*（只读）。 */
  hostId: string
  /** 线上路径（远程绝对路径 / 本地 POSIX 形式），原样来自 URI。 */
  path: string
  title: string
  /** 工作区根（预览内联时 / 开头的引用以它为基准）；缺省用文件所在目录。 */
  root: string
  local: boolean
}

function baseName(p: string): string {
  const s = p.replace(/[\\/]+$/, '')
  return s.slice(s.lastIndexOf('/') + 1) || s
}

function parentOf(p: string): string {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

/** 在宿主给出的全部工作区根里找包含该绝对路径的那一个（取最长的根，仅用于标题 / 可写性）。 */
function ownerOf(roots: readonly WorkspaceRootView[], hostKey: string, absPath: string): WorkspaceRootView | undefined {
  let hit: WorkspaceRootView | undefined
  for (const root of roots) {
    if (root.hostKey !== hostKey) continue
    if (!isUnderRoot(root.root, absPath)) continue
    if (hit === undefined || root.root.length > hit.root.length) hit = root
  }
  return hit
}

/**
 * 资源 URI → 查看器目标；不是本插件的 URI 返回 undefined（交还宿主或其他插件的查看器）。
 * @param roots 宿主 workspaceRoots 给出的全部根（只用于标题 / 可写性判断，不参与路径解析）。
 * @param sessionId 标签所在会话（本机文件的可写性按它的根判断）。
 * @param localFileLabel 本机工作区外文件的标题（来自词典）。
 */
export function viewerTargetOf(
  uri: string,
  roots: readonly WorkspaceRootView[],
  sessionId: string,
  localFileLabel: string
): ViewerTarget | undefined {
  const parsed = parsePathUri(uri)
  if (parsed === undefined) return undefined
  const owner = ownerOf(roots, parsed.hostKey, parsed.absPath)
  if (parsed.hostKey !== LOCAL_HOST_KEY) {
    return {
      hostId: parsed.hostKey,
      path: parsed.absPath,
      title: owner?.title ?? baseName(parsed.absPath),
      root: owner?.root ?? parentOf(parsed.absPath),
      local: false
    }
  }
  // 本机：只有落在某个本机工作区根之下才可写（宿主按会话 cwd 限定范围）。
  const sessionRoot = owner
  if (sessionRoot !== undefined) {
    return {
      hostId: `${LOCAL_HOST_PREFIX}${sessionId}`,
      path: parsed.absPath,
      title: sessionRoot.title,
      root: sessionRoot.root,
      local: true
    }
  }
  return { hostId: 'local:*', path: parsed.absPath, title: localFileLabel, root: parentOf(parsed.absPath), local: true }
}

/** 打开文件时带的导航参数（dshWorkspace.openFile 的 line / mode，经 sidebarRight.openResource 的 params 传入）。 */
export interface FileNav {
  line?: number
  mode?: 'preview' | 'edit'
  /** 这次导航的身份：宿主 navigation.revision，旧宿主退回 params.nonce。 */
  key: string
}

/** 从标签导航里取 line / mode；都没有返回 undefined。 */
export function navOf(navigation: { params?: unknown; revision?: number } | undefined): FileNav | undefined {
  const p = navigation?.params as { line?: unknown; mode?: unknown; nonce?: unknown } | undefined
  if (p === undefined || p === null || typeof p !== 'object') return undefined
  const line = typeof p.line === 'number' && Number.isInteger(p.line) && p.line > 0 ? p.line : undefined
  const mode = p.mode === 'preview' || p.mode === 'edit' ? p.mode : undefined
  if (line === undefined && mode === undefined) return undefined
  return {
    ...(line !== undefined ? { line } : {}),
    ...(mode !== undefined ? { mode } : {}),
    key: `${navigation?.revision ?? ''}|${typeof p.nonce === 'number' ? p.nonce : ''}`
  }
}
