/*
 * @Description: 文件查看器遇到「文件夹」时的重定向界面 —— 能在「文件管理」里定位就原位替换本标签，否则提示
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/FolderRedirect.tsx
 */
import { useEffect, useRef, useState } from 'react'
import type { Translate } from '../context.js'
import { displayPath } from '../workspace/root-view.js'
import { openInApp, openInAppAvailable } from './host-bridge.js'
import { copyText } from './ContextMenu.js'
import { revealParams } from './reveal-params.js'
import type { FolderAction } from './folder-redirect.js'
import type { SidebarTabInfo } from './remote-file-tab.js'

export interface FolderRedirectProps {
  t: Translate
  tab: SidebarTabInfo['tab']
  path: string
  local: boolean
  action: FolderAction
  filesKind: string | undefined
  openFilesTab?(kind: string, params: Record<string, unknown>): void
}

/**
 * 目标是文件夹：能在「文件管理」里定位就原位替换本标签（tab.actions.openTab + replaceTab，同一窗格、同一位置，无闪烁）；
 * 不在工作区内 / 文件管理未启用时提示，并提供「在系统文件管理器中打开」（仅本机且宿主支持）与「复制路径」。
 */
export function FolderRedirect(props: FolderRedirectProps) {
  const { t, tab, action, filesKind } = props
  const shown = displayPath(props.path)
  const redirect = action.kind === 'reveal' && filesKind !== undefined
  const done = useRef(false)
  const [failed, setFailed] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [osOpen, setOsOpen] = useState(false)

  useEffect(() => {
    if (!redirect || done.current || action.kind !== 'reveal' || filesKind === undefined) return
    done.current = true
    const params = revealParams(action.target, true, Date.now())
    try {
      if (typeof tab.actions?.openTab === 'function') {
        tab.actions.openTab(filesKind, { replaceTab: true, params })
      } else if (props.openFilesTab !== undefined) {
        // 旧宿主：没有原位替换，只能另开「文件管理」；本标签留着提示（也关不掉自己）。
        props.openFilesTab(filesKind, params)
      } else {
        setFailed(true)
      }
    } catch {
      setFailed(true)
    }
    // 只在挂载时执行一次：标签被替换后本组件随之卸载
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!props.local) return
    let live = true
    void openInAppAvailable().then((ok) => live && setOsOpen(ok))
    return () => {
      live = false
    }
  }, [props.local])

  if (redirect && !failed) return <div className="dshws-tree-note">{t('side.folderOpened')}</div>
  const reason = action.kind === 'outside' ? t('side.folderOutside') : t('side.folderNoTree')
  return (
    <div className="dshws-side">
      <div className="dshws-subbar dshws-mono" title={shown}>
        {shown}
      </div>
      <div className="dshws-tree-note">{reason}</div>
      <div className="dshws-tree-note">
        {props.local && osOpen ? (
          <button
            type="button"
            className="dshws-link-btn"
            onClick={() => void openInApp(shown).then((ok) => setNotice(ok ? null : t('side.folderOsFailed')))}
          >
            {t('side.folderOpenInOs')}
          </button>
        ) : null}
        <button
          type="button"
          className="dshws-link-btn"
          onClick={() => void copyText(shown).then(() => setNotice(t('ctx.copiedPath')), () => setNotice(t('side.folderCopyFailed')))}
        >
          {t('side.folderCopyPath')}
        </button>
      </div>
      {notice !== null ? <div className="dshws-tree-note">{notice}</div> : null}
    </div>
  )
}
