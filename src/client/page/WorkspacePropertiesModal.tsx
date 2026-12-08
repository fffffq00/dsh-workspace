/*
 * @Description: 工作区「属性」弹窗 —— 一览当前工作区的路径、连接模式与端口
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/WorkspacePropertiesModal.tsx
 *
 * 为什么单独做一个弹窗：连接模式、端口映射、共用实例数、同步插件这些信息散在
 * 「远端服务」面板与添加工作区流程里，排查「这个工作区到底跑在哪」时要翻三处。
 * 这里一次读完，且只读：所有修改入口都跳到对应面板，避免两处写状态。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemoteWorkspaceView } from '../../wire/dto.js'
import type { RemoteServerStatusView, WireConnectionMode, WireServerPhase } from '../../wire/remote-server.js'
import { ServerProgress, showsProgress } from './RemoteServerProgress.js'
import { messageOf } from './useWorkspace.js'

export interface WorkspacePropertiesModalProps {
  t: Translate
  api: WorkspaceApi
  open: boolean
  onClose(): void
  /** 预选的工作区（本地占位路径）。未指定时用列表第一个。 */
  localPath?: string
  /** 预选的工作区所在主机（主机列表里选中某台时用）。 */
  hostId?: string
  /** 「修改连接模式」：跳到远端服务面板。 */
  onChangeMode?(): void
  /** 「打开远端服务面板」。 */
  onOpenPanel?(): void
  notify(text: string): void
}

/** 连接模式的展示文案键（与添加工作区弹窗同一套）。 */
function modeOf(workspace: RemoteWorkspaceView): WireConnectionMode {
  const server = workspace.server
  if (server === undefined || !server.enabled) return 'agentless'
  return server.submode
}

function modeLabelKey(mode: WireConnectionMode): string {
  switch (mode) {
    case 'full-proxy':
      return 'props.mode.fullProxy'
    case 'tool-offload':
      return 'props.mode.toolOffload'
    default:
      return 'props.mode.agentless'
  }
}

function phaseKey(phase: WireServerPhase): string {
  return `rs.phase.${phase}`
}

/** 复制到剪贴板：navigator.clipboard 在非安全上下文里不可用，回退到隐藏 textarea。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 继续走回退 */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

/** 一行「标签 : 值」。值可以带复制按钮。 */
function Row(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="dshws-props-row">
      <span className="dshws-props-label">{props.label}</span>
      <span className="dshws-props-value">{props.children}</span>
    </div>
  )
}

export function WorkspacePropertiesModal(props: WorkspacePropertiesModalProps) {
  const { t, api } = props
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceView[] | null>(null)
  const [statuses, setStatuses] = useState<RemoteServerStatusView[]>([])
  const [current, setCurrent] = useState<string | undefined>(props.localPath)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([
        api.call('remoteWorkspaces', {}),
        api.call('remoteServer', { op: 'status' })
      ])
      setWorkspaces(list.workspaces)
      setStatuses(status.statuses)
      setError(null)
    } catch (err) {
      setError(messageOf(err))
    }
  }, [api])

  // 只在打开时加载；进行中的引导会自己推进，所以打开期间也轮询（不依赖宿主推送）。
  useEffect(() => {
    if (!props.open) return
    void load()
    const timer = setInterval(() => {
      void load()
    }, 2000)
    return () => clearInterval(timer)
  }, [props.open, load])

  const list = workspaces ?? []
  const selected =
    list.find((w) => w.localPath === current) ??
    list.find((w) => w.localPath === props.localPath) ??
    list[0]
  const status = selected?.server === undefined ? undefined : statuses.find((s) => s.hostId === selected.hostId)

  const copy = async (text: string, tag: string): Promise<void> => {
    if (await copyText(text)) {
      setCopied(tag)
      props.notify(t('props.copied'))
      setTimeout(() => setCopied(null), 1500)
    }
  }

  const close = (): void => {
    setCopied(null)
    props.onClose()
  }

  const body = (): React.ReactNode => {
    if (error !== null) return <div className="dshws-props-error">{error}</div>
    if (workspaces === null) return <div className="dshws-props-note">{t('props.loading')}</div>
    if (selected === undefined) return <div className="dshws-props-note">{t('props.unavailable')}</div>

    const mode = modeOf(selected)
    const server = selected.server
    const phase: WireServerPhase = server?.phase ?? 'idle'
    const localPort = server?.localPort ?? status?.localPort
    const remotePort = server?.remotePort ?? status?.remotePort
    const shared = server?.workspaces ?? status?.workspaces
    const plugins = server?.plugins ?? []

    return (
      <div className="dshws-props">
        {list.length > 1 ? (
          <label className="dshws-props-picker">
            <span className="dshws-props-label">{t('props.name')}</span>
            <select
              className="dshws-select"
              value={selected.localPath}
              onChange={(e) => setCurrent(e.target.value)}
            >
              {list.map((w) => (
                <option key={w.localPath} value={w.localPath}>
                  {w.title} — {w.remotePath}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <section className="dshws-props-section">
          <h4 className="dshws-props-title">{t('props.section.general')}</h4>
          <Row label={t('props.name')}>{selected.title}</Row>
          <Row label={t('props.path.remote')}>
            <span className="dshws-mono dshws-props-path" title={selected.remotePath}>
              {selected.remotePath}
            </span>
            <button
              type="button"
              className="dshws-link-btn"
              onClick={() => void copy(selected.remotePath, 'remote')}
            >
              {copied === 'remote' ? t('props.copied') : t('props.copy')}
            </button>
          </Row>
          <Row label={t('props.path.local')}>
            <span className="dshws-mono dshws-props-path" title={selected.localPath}>
              {selected.localPath}
            </span>
            <button type="button" className="dshws-link-btn" onClick={() => void copy(selected.localPath, 'local')}>
              {copied === 'local' ? t('props.copied') : t('props.copy')}
            </button>
          </Row>
          <Row label={t('props.host')}>
            <span className="dshws-mono">{status?.hostKey ?? selected.hostId}</span>
          </Row>
        </section>

        <section className="dshws-props-section">
          <h4 className="dshws-props-title">{t('props.section.mode')}</h4>
          <Row label={t('props.section.mode')}>{t(modeLabelKey(mode))}</Row>
        </section>

        <section className="dshws-props-section">
          <h4 className="dshws-props-title">{t('props.section.connection')}</h4>
          <Row label={t('props.status')}>
            <span className="dshws-props-phase" data-phase={phase}>
              {t(phaseKey(phase))}
            </span>
          </Row>
          <Row label={t('props.ports')}>
            {localPort === undefined || remotePort === undefined ? (
              <span className="dshws-props-muted">{t('props.portsUnknown')}</span>
            ) : (
              <span className="dshws-mono">
                {t('props.portsValue', { local: String(localPort), remote: String(remotePort) })}
              </span>
            )}
          </Row>
          {shared !== undefined && shared > 1 ? (
            <Row label={t('props.shared')}>
              <span className="dshws-props-muted">{t('props.sharedValue', { count: String(shared) })}</span>
            </Row>
          ) : null}
          {status !== undefined && showsProgress(status) ? (
            <ServerProgress t={t} status={status} compact />
          ) : null}
        </section>

        {server !== undefined && server.enabled ? (
          <section className="dshws-props-section">
            <h4 className="dshws-props-title">{t('props.section.plugins')}</h4>
            <Row label={t('props.plugins')}>
              {!server.autoSyncPlugins || plugins.length === 0 ? (
                <span className="dshws-props-muted">{t('props.pluginsEmpty')}</span>
              ) : (
                <span className="dshws-props-chips">
                  {plugins.map((name) => (
                    <span key={name} className="dshws-chip dshws-mono">
                      {name}
                    </span>
                  ))}
                </span>
              )}
            </Row>
            <Row label={t('props.proxy')}>
              {server.proxy === undefined || server.proxy === '' ? (
                <span className="dshws-props-muted">{t('props.proxyEmpty')}</span>
              ) : (
                <span className="dshws-mono">{server.proxy}</span>
              )}
            </Row>
          </section>
        ) : null}

        <section className="dshws-props-section">
          <h4 className="dshws-props-title">{t('props.section.actions')}</h4>
          <div className="dshws-props-actions">
            {props.onChangeMode !== undefined ? (
              <Button size="sm" variant="outline" onClick={props.onChangeMode}>
                {t('props.changeMode')}
              </Button>
            ) : null}
            {props.onOpenPanel !== undefined ? (
              <Button size="sm" variant="outline" onClick={props.onOpenPanel}>
                {t('props.manage')}
              </Button>
            ) : null}
            {mode === 'full-proxy' && server?.url !== undefined ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => window.open(server.url as string, '_blank', 'noopener,noreferrer')}
              >
                {t('props.openRemote')}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" disabled title={t('props.openRemoteHint')}>
                {t('props.openRemote')}
              </Button>
            )}
          </div>
        </section>
      </div>
    )
  }

  return (
    <Modal open={props.open} onClose={close} title={t('props.title')} closeLabel={t('props.close')}>
      {body()}
    </Modal>
  )
}
