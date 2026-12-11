/*
 * @Description: H5 抽屉 · 文件面板 —— 复用 RemoteFilesTab（目录树）与 RemoteFileViewer（查看器，含行定位）
 * @Author: YangHeng
 * @Date: 2026-11-19 15:50:00
 * @FilePath: /dsh-workspace/src/mobile/sheet/FilesPanel.tsx
 *
 * openSheet({tab:'files', path, line})：path 可以是资源 URI（dsh-resource://dshws/…）或绝对路径。
 * URI 直接用（viewerTargetOf）；绝对路径用宿主给的工作区根（workspaceRoots）换算成 URI —— 移动端不拼路径。
 * 目录树在窄屏下点文件会在树内整页打开查看器（✕ 返回），不需要这里接管。
 */
import { useEffect, useState } from 'react'
import { LOCAL_ANY_HOST } from '../../wire/contract.js'
import { RemoteFilesTab } from '../../client/sidebar/RemoteFilesTab.js'
import { RemoteFileViewer } from '../../client/sidebar/RemoteFileView.js'
import { viewerTargetOf, type FileNav } from '../../client/sidebar/remote-file-tab.js'
import { encodePathUri, parsePathUri } from '../../wire/path-uri.js'
import { absoluteOf } from '../../client/workspace/root-view.js'
import type { WorkspaceRootsIndex } from '../../client/workspace/roots-index.js'
import { api, resolver, roots, t, useWorkspaceReady } from './env.js'
import type { PanelProps } from './panel.js'
import { Icon } from '../icons.js'

export interface FileTarget {
  hostId: string
  path: string
  title: string
  root: string
}

/**
 * 会话里的输入 → 资源 URI：本来就是 URI 的原样返回；绝对路径用宿主给的根换算；相对路径返回 undefined（不拼路径）。
 */
export function uriFor(idx: WorkspaceRootsIndex, sessionId: string, input: string): string | undefined {
  if (parsePathUri(input) !== undefined) return input
  const root = idx.rootOf(sessionId)
  if (root === undefined) return undefined
  const abs = absoluteOf(root, input)
  return abs === undefined ? undefined : encodePathUri(root.hostKey, abs)
}

/** 会话里的输入（URI 或绝对路径）→ 查看器目标；解析不了返回 undefined。 */
export function fileTargetOf(idx: WorkspaceRootsIndex, sessionId: string, input: string): FileTarget | undefined {
  const uri = uriFor(idx, sessionId, input)
  if (uri === undefined) return undefined
  const root = idx.rootOf(sessionId)
  const target = viewerTargetOf(uri, root === undefined ? [] : [root, ...idx.allOf(sessionId)], sessionId, t('viewer.localFile'))
  return target === undefined ? undefined : { hostId: target.hostId, path: target.path, title: target.title, root: target.root }
}

interface Opened {
  input: string
  nav?: FileNav
}

export default function FilesPanel(props: PanelProps) {
  const { sessionId, state } = props
  const ready = useWorkspaceReady(sessionId)
  const [opened, setOpened] = useState<Opened | null>(null)

  // 每次 openSheet({tab:'files', path}) 打开一次（seq 区分重复跳转到同一文件同一行）。
  useEffect(() => {
    if (state.tab !== 'files' || state.path === undefined || state.path === '') return
    const line = state.line !== undefined && Number.isInteger(state.line) && state.line > 0 ? state.line : undefined
    setOpened({ input: state.path, ...(line !== undefined ? { nav: { line, key: `h5-${state.seq}` } } : {}) })
  }, [state.seq, state.tab, state.path, state.line])

  if (ready !== 'ready') return <div className="m-sheet-note">{t('files.loading')}</div>

  if (opened !== null) {
    const target = fileTargetOf(roots, sessionId, opened.input)
    return (
      <div className="m-sheet-files">
        <div className="m-sheet-crumb">
          <button type="button" className="m-sheet-link" onClick={() => setOpened(null)}>
            <Icon name="chevronLeft" size={16} />
            文件树
          </button>
          <span className="m-sheet-crumb-path">{opened.input}</span>
        </div>
        {target === undefined ? (
          <div className="m-sheet-note">无法解析路径：{opened.input}</div>
        ) : (
          <div className="m-sheet-fill">
            <RemoteFileViewer
              key={`${target.hostId}:${target.path}`}
              t={t}
              api={api}
              hostId={target.hostId}
              remotePath={target.path}
              workspaceTitle={target.title}
              workspaceRoot={target.root}
              {...(opened.nav !== undefined ? { nav: opened.nav } : {})}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="m-sheet-fill">
      <RemoteFilesTab
        t={t}
        api={api}
        roots={roots}
        sessionId={sessionId}
        openResource={(address) => {
          // 只在带 useTabInfo 的右侧栏窄面板里调用；H5 不传 useTabInfo，这里仅作兜底：按地址直接打开查看器。
          setOpened({ input: address })
        }}
        // 宿主地址 → 本插件终值 URI：问宿主，前端不拼路径。
        resolveAddress={(address) => resolver.resolve(address, sessionId)}
      />
    </div>
  )
}
