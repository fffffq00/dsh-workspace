/*
 * @Description: 右侧栏文件标签 —— 资源 URI（dsh-resource://dshws/…）→ 查看器；目标是文件夹时改开「文件管理」
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/RemoteFileTab.tsx
 *
 * 路径规则只在宿主端：标签的 contentId 是宿主给的 dsh-resource://dshws/<hostKey>/<absPath>，
 * 这里用 URI 里的值直接打开（remote-file-tab.ts），不做地址解析、不拼路径、不反查工作区。
 */
import { useEffect, useRef, useState } from 'react'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'
import type { WorkspaceRootsIndex } from '../workspace/roots-index.js'
import { LOCAL_HOST_KEY, encodePathUri, parsePathUri } from '../../wire/path-uri.js'
import { navOf, viewerTargetOf, type SidebarTabInfo } from './remote-file-tab.js'
import { folderAction, probeDirectory, type FolderAction } from './folder-redirect.js'
import { RemoteFileViewer } from './RemoteFileView.js'
import { FolderRedirect } from './FolderRedirect.js'

export interface SidebarBodyProps {
  t: Translate
  api: WorkspaceApi
  /** 宿主给的工作区根（同步查表）。 */
  roots: WorkspaceRootsIndex
  /** 在右侧栏打开一个资源地址（原样透传）。 */
  openResource(address: string): void
  /** 宿主地址（dsh-resource://file/…）→ 本插件终值 URI（问宿主，前端不拼路径）。 */
  resolveAddress(address: string): Promise<string | undefined>
  sessionId: string
  /** 右侧栏标签才有；会话顶部标签没有。 */
  useTabInfo?(): SidebarTabInfo
  /** 「文件管理」标签的 kind（接管宿主「文件」侧栏时是 files）；未启用返回 undefined。查看器遇到文件夹时用。 */
  folderFilesKind?(): string | undefined
  /** 旧宿主没有 tab.actions 时打开「文件管理」的退路。 */
  openFilesTab?(kind: string, params: Record<string, unknown>): void
}

/** 探测超时：后台卡住时不能让查看器一直停在「加载中」，超时按文件处理（与探测失败相同）。 */
const PROBE_TIMEOUT_MS = 4000

type Probe = 'pending' | 'dir' | 'file'

function useDirectoryProbe(api: WorkspaceApi, hostId: string | undefined, path: string | undefined): Probe {
  const key = hostId === undefined || path === undefined ? undefined : `${hostId}\n${path}`
  const [result, setResult] = useState<{ key: string; value: Probe } | undefined>(undefined)
  useEffect(() => {
    if (hostId === undefined || path === undefined || key === undefined) return
    let alive = true
    const timer = setTimeout(() => alive && setResult({ key, value: 'file' }), PROBE_TIMEOUT_MS)
    void probeDirectory(api, hostId, path).then((dir) => {
      clearTimeout(timer)
      if (alive) setResult((prev) => (prev?.key === key ? prev : { key, value: dir ? 'dir' : 'file' }))
    })
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [api, hostId, path, key])
  // 地址变了（同一标签被导航到别的目标）：旧结果作废，重新探测。
  return result !== undefined && result.key === key ? result.value : 'pending'
}

/** 标签所在会话的工作区根（异步拉取；根变化时重新渲染）。 */
function useSessionRoot(roots: WorkspaceRootsIndex, sessionId: string): WorkspaceRootView | undefined {
  const [, setVersion] = useState(0)
  useEffect(() => roots.subscribe(() => setVersion((v) => v + 1)), [roots])
  useEffect(() => {
    void roots.refresh(sessionId)
  }, [roots, sessionId])
  return roots.rootOf(sessionId)
}

/** 文件夹动作：目标与标签所在会话的根由宿主给出，只做界面判定。 */
function actionOf(root: WorkspaceRootView | undefined, target: { path: string; hostId: string }): FolderAction {
  if (root === undefined) return { kind: 'outside' }
  if (root.remoteHost !== undefined) {
    return root.remoteHost === target.hostId ? folderAction(root.root, target.path) : { kind: 'outside' }
  }
  // 本机根：只有本会话工作区里的文件（local:<会话>）能在树里定位。
  return folderAction(root.root, target.path)
}

/**
 * 右侧栏文件标签：URI 直接交给查看器（见 viewerTargetOf）；目标是文件夹时改开「文件管理」（见 folder-redirect.ts）。
 */
/**
 * 标签地址 → 本插件终值 URI。
 * 宿主聊天链接是 dsh-resource://file/…（相对占位目录），要问宿主换算；
 * 已是本插件终值 URI 时同步返回 —— 不需要 RPC 的地址不该先闪一帧「加载中」。
 * 解析中返回 'pending'（不要闪「路径已失效」）；解析不了返回 undefined。
 */
function useResolvedUri(resolve: SidebarBodyProps['resolveAddress'], address: string, sessionId: string): string | 'pending' | undefined {
  const terminal = parsePathUri(address) !== undefined ? address : undefined
  const [state, setState] = useState<{ key: string; uri: string | null } | undefined>(undefined)
  const key = `${sessionId}\n${address}`
  const settled = state !== undefined && state.key === key
  const settledUri = settled ? (state.uri === null ? undefined : state.uri) : undefined
  useEffect(() => {
    // 终值地址 / 已经解析过的地址：不发 RPC，也不会进入解析态。
    if (terminal !== undefined || settled) return
    let live = true
    void resolve(address).then(
      (uri) => live && setState({ key, uri: uri ?? null }),
      () => live && setState({ key, uri: null })
    )
    return () => {
      live = false
    }
  }, [resolve, address, sessionId, key, terminal, settled])
  if (terminal !== undefined) return terminal
  if (settled) return settledUri
  return 'pending'
}

export function RemoteFileTab(props: SidebarBodyProps) {
  const { t, api, roots } = props
  // 宿主 slots 的 inject(sessionId) 提供 useTabInfo（见 dsh-client-ui-sidebar-right 的 tabInfoFactory）。
  // 它必须在组件顶层无条件调用：宿主在 tab 未提交时会 throw，交给 SlotErrorBoundary 兜底，
  // 不能把它塞进条件分支 —— 否则同一组件两次渲染的 hook 数量不同，React 会直接抛错。
  const info = (props.useTabInfo as () => SidebarTabInfo)()
  const root = useSessionRoot(roots, props.sessionId)
  const resolved = useResolvedUri(props.resolveAddress, info.tab.contentId, props.sessionId)
  const nav = navOf(info.tab.navigation)
  // 目标只在解析完成后才有；解析中 / 解析失败时 target 为 undefined，
  // 但 useDirectoryProbe 仍然无条件调用（传 undefined 时它自己不动），保证 hook 顺序恒定。
  const target =
    resolved === 'pending' || resolved === undefined
      ? undefined
      : viewerTargetOf(resolved, root === undefined ? [] : [root, ...roots.allOf(props.sessionId)], props.sessionId, t('viewer.localFile'))
  const probe = useDirectoryProbe(api, target?.hostId, target?.path)
  const keyRef = useRef<string>('')
  if (target !== undefined) keyRef.current = `${target.hostId}:${target.path}`

  // 以下每个分支都必须渲染可见内容：绝不 return null（宿主会画出一个 0 子节点的空容器）。
  if (resolved === 'pending') {
    return (
      <div className="dshws-side" data-dshws-tab="file" data-dshws-phase="resolving">
        <div className="dshws-tree-note">{t('files.loading')}</div>
      </div>
    )
  }
  if (target === undefined) {
    return (
      <div className="dshws-side" data-dshws-tab="file" data-dshws-phase="unresolved">
        <div className="dshws-tree-note">{t('side.notRemote')}</div>
        <div className="dshws-tree-note dshws-mono" data-dshws-diagnostic="address">
          [dsh-workspace] {info.tab.contentId}
        </div>
      </div>
    )
  }
  if (probe === 'pending') {
    return (
      <div className="dshws-side" data-dshws-tab="file" data-dshws-phase="probing">
        <div className="dshws-tree-note">{t('files.loading')}</div>
      </div>
    )
  }
  if (probe === 'dir') {
    return (
      <FolderRedirect
        key={keyRef.current}
        t={t}
        tab={info.tab}
        path={target.path}
        local={target.local}
        action={actionOf(root, target)}
        filesKind={props.folderFilesKind?.()}
        openFilesTab={props.openFilesTab}
      />
    )
  }
  return (
    <RemoteFileViewer
      key={keyRef.current}
      nav={nav}
      t={t}
      api={api}
      hostId={target.hostId}
      remotePath={target.path}
      workspaceTitle={target.title}
      workspaceRoot={target.root}
      // Markdown 正文里的相对链接（[README.md](README.md)）→ 用同一个 hostKey 换算出终值 URI，
      // 交给侧栏打开；不在预览 iframe 里导航（那是空白页）。
      // hostKey 取自 viewerTargetOf 已经算好的目标（本机是 local:<会话> / local:*，远程就是主机 id）。
      openLink={(absPath) => props.openResource(encodePathUri(target.local ? LOCAL_HOST_KEY : target.hostId, absPath))}
    />
  )
}
