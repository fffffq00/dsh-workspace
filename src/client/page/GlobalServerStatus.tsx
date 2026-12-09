/*
 * @Description: 全局远端 Server 状态条 —— 不在「远程工作区」页面时也能看到引导 / 重连 / 失败
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/GlobalServerStatus.tsx
 *
 * 场景：用户在「添加工作区」里选了 Server 模式，弹窗点了「后台运行」就跑去跟模型聊天了。
 * 引导要几十秒甚至几分钟（下载 Node、装 dsh、同步插件、拉起进程、建隧道），
 * 这期间如果什么都不显示，用户会以为没生效；失败时更无从得知。
 *
 * 所以这里注册到宿主的 shell.overlay 插槽：固定浮在顶部中间，
 * 只在「有 Server 工作区正在初始化 / 重连 / 出错」且**当前不在**远程工作区页面时出现。
 * 全部 ready / idle 时自动消失，正常使用时完全不可见。
 */
import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemoteServerStatusView } from '../../wire/remote-server.js'
import { ServerProgress, type ProgressLike } from './RemoteServerProgress.js'
import { attentionCount, pickAttentionTarget } from './global-status-logic.js'
import { isPanelMounted, subscribePanelPresence } from './panel-presence.js'

/** 轮询间隔：进度条要动起来，但没必要太密（宿主端每步都会更新 detail）。 */
const POLL_MS = 1500

export interface GlobalServerStatusProps {
  t: Translate
  api: WorkspaceApi
  /**
   * 「查看详情」：切到远程工作区页面的远端服务分区。
   * 带上 hostId —— 用户要看的是**这一台**主机卡在哪，而不是页面默认选中的那台。
   */
  onDetails(hostId?: string): void
}

export function GlobalServerStatus(props: GlobalServerStatusProps) {
  const { t, api } = props
  const [statuses, setStatuses] = useState<RemoteServerStatusView[]>([])
  const [onPanel, setOnPanel] = useState(isPanelMounted)
  /**
   * 用户点了「×」时记住是**哪一条**（主机 + 阶段）被关掉的。
   * 只记布尔值会让「关掉引导中的提示后它失败了」永远看不见，
   * 记 key 则阶段一变（bootstrapping → error / ready）提示自动回来。
   */
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)

  useEffect(() => subscribePanelPresence(() => setOnPanel(isPanelMounted())), [])

  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const r = await api.call('remoteServer', { op: 'status' })
        if (alive) setStatuses(r.statuses)
      } catch {
        // 宿主未装配远端服务 / 老版本：静默，不显示任何东西。
      }
    }
    void load()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void load()
    }, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [api])

  // 在远程工作区页面里：页面自己顶部已有醒目进度条，不重复打扰。
  if (onPanel) return null
  if (attentionCount(statuses) === 0) return null

  const picked = pickAttentionTarget(statuses)
  if (picked === undefined) return null
  const { target, isError } = picked
  const key = `${target.hostKey}:${target.phase}`
  if (dismissedKey === key) return null

  return (
    <div className="dshws-global-rs" data-tone={isError ? 'error' : 'busy'} role="status" aria-live="polite">
      <div className="dshws-global-rs-body">
        <div className="dshws-global-rs-head">
          <span className="dshws-global-rs-title">
            {isError
              ? t('rs.global.error', { host: target.hostKey, message: target.lastError ?? t('rs.phase.error') })
              : t('rs.global.busy', { host: target.hostKey })}
          </span>
          <button
            type="button"
            className="dshws-global-rs-close"
            aria-label={t('rs.global.dismiss')}
            title={t('rs.global.dismiss')}
            onClick={() => setDismissedKey(key)}
          >
            ×
          </button>
        </div>
        <ServerProgress t={t} status={target as ProgressLike} compact />
      </div>
      <div className="dshws-global-rs-actions">
        <Button size="sm" variant="ghost" onClick={() => props.onDetails(target.hostId)}>
          {t('rs.banner.action')}
        </Button>
      </div>
    </div>
  )
}
