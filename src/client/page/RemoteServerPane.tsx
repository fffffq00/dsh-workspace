/*
 * @Description: 远端 Server 状态面板（状态、端口、运维菜单、日志）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/RemoteServerPane.tsx
 *
 * 只做展示与调用：所有动作都走网关的 remoteServer op，绝不在浏览器里直接连远端。
 * 状态点与端口映射是「这个工作区到底跑在哪」的唯一可见信号，所以放在独立分区里，
 * 而不是塞进主机列表。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemoteServerAction, RemoteServerStatusView, WireServerPhase } from '../../wire/remote-server.js'
import { ServerProgress, showsProgress } from './RemoteServerProgress.js'
import { messageOf } from './useWorkspace.js'

export interface RemoteServerPaneProps {
  t: Translate
  api: WorkspaceApi
  notify(text: string): void
  onError(error: unknown): void
  /** 状态变化时回调（侧边栏 / 工作区列表据此刷新）。 */
  onStatuses?(statuses: RemoteServerStatusView[]): void
}

/** 状态点颜色（与阶段一一对应）。 */
function toneOf(phase: WireServerPhase): string {
  switch (phase) {
    case 'ready':
      return 'ok'
    case 'error':
      return 'error'
    case 'bootstrapping':
    case 'connecting':
    case 'reconnecting':
      return 'busy'
    default:
      return 'idle'
  }
}

export function RemoteServerPane(props: RemoteServerPaneProps) {
  const { t, api } = props
  const [statuses, setStatuses] = useState<RemoteServerStatusView[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [logs, setLogs] = useState<{ hostKey: string; text: string } | null>(null)
  const [loaded, setLoaded] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const result = await api.call('remoteServer', { op: 'status' })
      setStatuses(result.statuses)
      props.onStatuses?.(result.statuses)
    } catch (error) {
      props.onError(error)
    } finally {
      setLoaded(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  useEffect(() => {
    void refresh()
    // 进行中的阶段会自己推进，轮询保证界面最终收敛（不依赖宿主推送）。
    const timer = setInterval(() => {
      void api
        .call('remoteServer', { op: 'status' })
        .then((result) => {
          setStatuses(result.statuses)
          props.onStatuses?.(result.statuses)
        })
        .catch(() => undefined)
    }, 3000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh])

  const run = async (hostKey: string, action: RemoteServerAction): Promise<void> => {
    setBusy(`${hostKey}:${action}`)
    try {
      const result = await api.call('remoteServer', { op: 'action', action, hostKey })
      setStatuses(result.statuses)
      props.onStatuses?.(result.statuses)
      if (action === 'logs') setLogs({ hostKey, text: result.result?.log ?? '' })
      if (action === 'sync-plugins') props.notify(result.result?.step ?? t('rs.action.done'))
      if (action === 'restart' || action === 'ensure') props.notify(t('rs.action.done'))
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(null)
    }
  }

  if (!loaded) return <div className="dshws-pane-note">{t('rs.phase.bootstrapping')}</div>
  if (statuses.length === 0) return <div className="dshws-pane-note">{t('rs.empty')}</div>

  return (
    <div className="dshws-remote-server">
      {statuses.map((status) => {
        const working = busy?.startsWith(`${status.hostKey}:`) === true
        const phaseLabel = t(`rs.phase.${status.phase}`)
        return (
          <section key={status.hostKey} className="dshws-rs-card">
            <header className="dshws-rs-head">
              <span className="dshws-rs-dot" data-tone={toneOf(status.phase)} aria-hidden="true" />
              <span className="dshws-rs-host dshws-mono">{status.hostKey}</span>
              <span className="dshws-rs-phase">{phaseLabel}</span>
              {status.phase === 'ready' && status.localPort !== undefined ? (
                <span className="dshws-rs-ports dshws-mono">
                  {t('rs.status.ports', { local: status.localPort, remote: status.remotePort ?? '?' })}
                </span>
              ) : null}
              {status.workspaces > 1 ? <span className="dshws-rs-shared">{t('rs.workspaces', { count: status.workspaces })}</span> : null}
            </header>

            {status.step !== undefined ? <div className="dshws-rs-step">{status.step}</div> : null}
            {showsProgress(status) ? (
              <ServerProgress
                t={t}
                status={status}
                onRetry={() => void run(status.hostKey, 'ensure')}
              />
            ) : null}
            {status.lastError !== undefined && status.phase !== 'error' ? (
              <div className="dshws-rs-error">
                <strong>{t('rs.error.title')}</strong>
                <span>{status.lastError}</span>
              </div>
            ) : null}

            <div className="dshws-rs-actions">
              {status.phase === 'ready' && status.url !== undefined ? (
                <Button size="sm" variant="primary" onClick={() => window.open(status.url as string, '_blank', 'noopener,noreferrer')}>
                  {t('rs.action.open')}
                </Button>
              ) : (
                <Button size="sm" variant="primary" disabled={working} onClick={() => void run(status.hostKey, 'ensure')}>
                  {t('rs.action.ensure')}
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={working} onClick={() => void run(status.hostKey, 'restart')}>
                {t('rs.action.restart')}
              </Button>
              <Button size="sm" variant="outline" disabled={working} onClick={() => void run(status.hostKey, 'logs')}>
                {t('rs.action.logs')}
              </Button>
              <Button size="sm" variant="outline" disabled={working} onClick={() => void run(status.hostKey, 'sync-plugins')}>
                {t('rs.action.sync')}
              </Button>
              {status.phase === 'ready' ? (
                <Button size="sm" variant="outline" disabled={working} onClick={() => void run(status.hostKey, 'disconnect')}>
                  {t('rs.action.disconnect')}
                </Button>
              ) : null}
              {working ? <span className="dshws-rs-working">{t('rs.action.working')}</span> : null}
            </div>

            {logs !== null && logs.hostKey === status.hostKey ? (
              <div className="dshws-rs-logs">
                <div className="dshws-rs-logs-title">{t('rs.logs.title', { host: status.hostKey })}</div>
                <pre className="dshws-mono">{logs.text === '' ? '—' : logs.text}</pre>
              </div>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}

/** 供其它组件复用的状态摘要（侧边栏徽标 / 工作区列表）。 */
export function serverBadgeText(t: Translate, status: RemoteServerStatusView | undefined): string | undefined {
  if (status === undefined || status.phase === 'idle') return undefined
  if (status.phase === 'ready' && status.localPort !== undefined) {
    return t('rs.status.ports', { local: status.localPort, remote: status.remotePort ?? '?' })
  }
  return t(`rs.phase.${status.phase}`)
}

/** 把网关异常变成一句话（与页面其它地方一致）。 */
export function describeRemoteError(error: unknown): string {
  return messageOf(error)
}
