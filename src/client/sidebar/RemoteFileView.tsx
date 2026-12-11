/*
 * @Description: 右侧栏文件查看器组件 —— 按扩展名分派 Monaco / Markdown / HTML / 图片 / 音视频 / file-viewer / 仅下载
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/RemoteFileView.tsx
 *
 * 分派规则见 viewers/dispatch.ts（文件关联、大文件阈值、HTML 沙箱等偏好的默认值在 viewers/defaults.ts）。
 * 读写通道见 viewers/io.ts：远程走 SFTP；本机任意路径可读、写入只限会话工作区内。
 * 路径一律是宿主给的终值（URI 里的绝对路径 / 文件树里的绝对路径），本组件不拼路径。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import { RemoteCallError } from '../api.js'
import { ERROR_CODES } from '../../wire/contract.js'
import type { ReadResult } from '../../wire/dto.js'
import { CodeEditor } from '../files/CodeEditor.js'
import { displayPath } from '../workspace/root-view.js'
import { isDesktopRenderer } from '../host-url.js'
import { isLight, resolveColor } from '../terminal/theme.js'
import { FileIcon, IconButton, IconClose, IconDownload, IconRefresh } from './ui.js'
import { fileIO } from '../viewers/io.js'
import { initialViewMode, planViewer } from '../viewers/dispatch.js'
import { getViewerPrefs, subscribeViewerPrefs } from '../viewers/prefs.js'
import { MarkdownPreview } from '../viewers/MarkdownPreview.js'
import { HtmlPreview } from '../viewers/HtmlPreview.js'
import { DownloadPane, FileViewerPane, ImagePane, MediaPane } from '../viewers/BinaryPanes.js'
import type { FileNav } from './remote-file-tab.js'

export interface RemoteFileViewerProps {
  t: Translate
  api: WorkspaceApi
  /** 远程主机 id；本机为 local:<会话>（工作区内，可保存）或 local:*（只读）。 */
  hostId: string
  /** 线上路径（远程绝对路径 / 本地 POSIX 形式），宿主给的终值。 */
  remotePath: string
  workspaceTitle: string
  /** 工作区根（预览内联时 / 开头的引用以它为基准）；缺省用文件所在目录。 */
  workspaceRoot?: string
  /** 嵌在分栏右侧时提供：显示关闭按钮。 */
  onClose?(): void
  /** 保存成功后通知（Git 面板据此刷新改动列表）。 */
  onSaved?(): void
  /** 外部要求的定位行 / 打开方式（见 navOf）。 */
  nav?: FileNav
  /**
   * 打开 Markdown 正文里链接指向的文件（相对路径已解析成绝对路径）。
   * 不传时相对链接不拦截（内嵌场景，例如 Git 面板里的只读预览）。
   */
  openLink?(absPath: string): void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1) || p
}

function useViewerPrefs() {
  const [prefs, setPrefs] = useState(getViewerPrefs)
  useEffect(() => subscribeViewerPrefs(() => setPrefs(getViewerPrefs())), [])
  return prefs
}

type Mode = 'preview' | 'code'

/** 文件查看 / 编辑器（右侧栏标签与分栏右侧共用）。 */
export function RemoteFileViewer(props: RemoteFileViewerProps) {
  const { t, api, hostId, remotePath } = props
  const io = useMemo(() => fileIO(api, hostId, remotePath), [api, hostId, remotePath])
  const prefs = useViewerPrefs()
  const name = baseName(remotePath)
  const plan = useMemo(() => planViewer(name, prefs), [name, prefs])
  const desktop = isDesktopRenderer()
  const dark = !isLight(resolveColor('var(--dsw-alias-bg-layer-1)', '#ffffff'))
  const root = props.workspaceRoot ?? (remotePath.slice(0, remotePath.lastIndexOf('/')) || '/')

  const [chosen, setChosen] = useState<Mode | null>(null)
  // 外部导航（openFile 带 line / mode）：每次新的导航切一次视图；指定了行号就进代码视图才能定位。
  const navKey = props.nav?.key
  const navLine = props.nav?.line
  const navMode = props.nav?.mode
  useEffect(() => {
    if (navKey === undefined) return
    if (navMode === 'preview' && navLine === undefined) setChosen('preview')
    else setChosen('code')
  }, [navKey, navLine, navMode])
  let mode: Mode = chosen ?? initialViewMode(plan)
  if (!plan.textual) mode = 'preview'

  const needsText = plan.viewer === 'monaco' || plan.viewer === 'markdown' || plan.viewer === 'html' || mode === 'code'
  const [file, setFile] = useState<ReadResult | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [editorKey, setEditorKey] = useState(0)
  const [conflict, setConflict] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setFile(await io.readText())
      setDraft(null)
      setEditorKey((k) => k + 1)
      setConflict(null)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [io])

  useEffect(() => {
    if (needsText && file === null) void load()
  }, [load, needsText, file])

  const save = async (value: string, force = false): Promise<void> => {
    if (file === null) return
    try {
      const saved = await io.write(value, force ? undefined : file.mtime)
      // 内容一并更新：预览直接用它渲染，保存后切到预览看到的就是新内容。
      setFile({ ...file, content: value, mtime: saved.mtime, size: saved.size })
      setDraft(value)
      setConflict(null)
      setNonce((n) => n + 1)
      props.onSaved?.()
    } catch (err) {
      if (err instanceof RemoteCallError && err.code === ERROR_CODES.conflict) setConflict(value)
      else setError(messageOf(err))
      throw err
    }
  }

  const editable = file !== null && !file.binary && !file.truncated && !file.lossy && io.writable
  const current = draft ?? file?.content ?? ''
  const dirty = file !== null && draft !== null && draft !== file.content
  const showsEditor = mode === 'code'

  const editor =
    file === null ? null : (
      <CodeEditor
        // 导航身份进 key：同一文件再次带行号打开时重建编辑器并重新定位。
        key={`${remotePath}#${editorKey}#${mode}#${navKey ?? ''}`}
        t={t}
        path={remotePath}
        line={navLine}
        content={current}
        readOnly={!editable}
        onDirtyChange={() => undefined}
        onChange={setDraft}
        fetchAsset={(assetName, i) => api.call('editorAsset', { name: assetName, index: i })}
        onSave={(value) => save(value)}
        registerSave={() => undefined}
      />
    )

  // Markdown 与 HTML 等可预览的文本共用同一组「预览 / 代码」切换，样式一致。
  const segments: Array<[Mode, string]> =
    plan.textual && plan.viewer !== 'monaco'
      ? [['preview', t('side.preview')], ['code', t('side.code')]]
      : []

  let body: ReactNode
  if (needsText && file === null) {
    // 读取失败时 error 已经在工具栏下方渲染出来；这里仍要给一个可见节点，绝不返回空。
    body = loading || error === null ? <div className="dshws-tree-note">{t('files.loading')}</div> : <div className="dshws-tree-note" data-tone="error">{t('files.loadFailed')}</div>
  } else if (needsText && file !== null && file.binary) {
    body = <DownloadPane t={t} io={io} reason="binary" />
  } else if (mode === 'code') {
    body = editor
  } else if (plan.viewer === 'markdown') {
    // 预览渲染当前内容（含代码视图里未保存的草稿），切回预览即可看到改动效果。
    body = (
      <MarkdownPreview
        t={t}
        io={io}
        content={current}
        path={remotePath}
        root={root}
        inline={desktop}
        dark={dark}
        source={displayPath(remotePath)}
        nonce={nonce}
        openLink={(absPath) => props.openLink?.(absPath)}
      />
    )
  } else if (plan.viewer === 'html') {
    body = <HtmlPreview t={t} io={io} content={file?.content ?? null} path={remotePath} root={root} desktop={desktop} nonce={nonce} />
  } else if (plan.viewer === 'file-viewer') {
    body = <FileViewerPane key={nonce} t={t} io={io} name={name} plan={plan} dark={dark} nonce={nonce} />
  } else if (plan.viewer === 'image') {
    body = <ImagePane t={t} io={io} name={name} nonce={nonce} />
  } else if (plan.viewer === 'media') {
    body = <MediaPane t={t} io={io} ext={plan.ext} nonce={nonce} />
  } else if (plan.viewer === 'download') {
    body = <DownloadPane t={t} io={io} reason="format" />
  } else {
    body = editor
  }

  return (
    <div className="dshws-side">
      <div className="dshws-toolbar">
        <FileIcon name={name} />
        <span className="dshws-toolbar-title" title={`${props.workspaceTitle}: ${displayPath(remotePath)}`}>
          {name}
          {dirty ? <span className="dshws-dirty" title={t('editor.saveHint')}> ●</span> : null}
        </span>
        {segments.length > 0 ? (
          <span className="dshws-side-seg">
            {segments.map(([m, label]) => (
              <button key={m} type="button" data-active={mode === m} onClick={() => setChosen(m)}>
                {label}
              </button>
            ))}
          </span>
        ) : null}
        {showsEditor && editable ? (
          <button type="button" className="dshws-link-btn" disabled={!dirty} onClick={() => void save(current).catch(() => undefined)}>
            {t('form.save')}
          </button>
        ) : null}
        <IconButton title={t('viewer.download')} onClick={() => io.download()}>
          <IconDownload />
        </IconButton>
        <IconButton
          title={t('editor.reload')}
          onClick={() => {
            setNonce((n) => n + 1)
            if (needsText) void load()
          }}
        >
          <IconRefresh />
        </IconButton>
        {props.onClose !== undefined ? (
          <IconButton title={t('common.close')} onClick={props.onClose}>
            <IconClose />
          </IconButton>
        ) : null}
      </div>
      <div className="dshws-subbar dshws-mono" title={displayPath(remotePath)}>
        {displayPath(remotePath)}
      </div>
      {conflict !== null ? (
        <div className="dshws-side-banner" data-tone="warn">
          {t('editor.conflictTitle')}
          <button type="button" className="dshws-link-btn" onClick={() => void save(conflict, true).catch(() => undefined)}>
            {t('editor.overwrite')}
          </button>
          <button type="button" className="dshws-link-btn" onClick={() => void load()}>
            {t('editor.reload')}
          </button>
        </div>
      ) : null}
      {error !== null ? (
        <div className="dshws-tree-note" data-tone="error">
          {error}
        </div>
      ) : null}
      {showsEditor && file !== null && !file.binary ? (
        <>
          {file.truncated ? <div className="dshws-tree-note" data-tone="warn">{t('side.truncated')}</div> : null}
          {file.lossy ? <div className="dshws-tree-note" data-tone="warn">{t('editor.lossy')}</div> : null}
          {!io.writable ? <div className="dshws-tree-note">{t('viewer.readOnlyOutside')}</div> : null}
        </>
      ) : null}
      {body}
    </div>
  )
}
