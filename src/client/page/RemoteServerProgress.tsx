/*
 * @Description: 远端 Server 的进度条与顶部状态条（初始化 / 建隧道时给用户明确反馈）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/RemoteServerProgress.tsx
 *
 * 引导可能要几十秒（装 dsh、装插件、拉起守护进程）。只有一句「初始化远端中…」时
 * 用户会以为程序卡死，所以这里统一画：百分比 + 阶段名 + 当前命令 / 日志行。
 *
 * 两个使用点共用同一套渲染：
 *   - RemoteServerPane：每个主机卡片里的内联进度条
 *   - WorkspacePage 顶部状态条：整个页面最醒目的位置
 */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WireServerPhase, WireServerStage } from '../../wire/remote-server.js'

/** 进度条需要的最小状态集合（RemoteServerStatusView 与工作区摘要都满足）。 */
export interface ProgressLike {
  phase: WireServerPhase
  progress?: number
  stage?: WireServerStage
  detail?: string
  step?: string
  /** 当前步骤已耗时（毫秒）。宿主每秒补报一次，进度条据此显示「已用 42 秒」。 */
  elapsedMs?: number
  lastError?: string
  logTail?: string
  errorStage?: WireServerStage
}

/** 毫秒 → 「12 秒」/「1 分 05 秒」。不足 1 秒不显示（刚切换步骤时会闪）。 */
function elapsedLabel(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return undefined
  const total = Math.floor(ms / 1000)
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`
}

/** 该状态是否值得显示进度条（进行中或刚失败）。 */
export function showsProgress(status: ProgressLike | undefined): boolean {
  if (status === undefined) return false
  if (status.phase === 'ready' || status.phase === 'idle') return false
  return true
}

/** 阶段文案（缺省回落到阶段标识本身，绝不显示空）。 */
function stageLabel(t: Translate, stage: WireServerStage | undefined): string {
  if (stage === undefined) return t('rs.phase.bootstrapping')
  return t(`rs.stage.${stage}`)
}

export interface ServerProgressProps {
  t: Translate
  status: ProgressLike
  /** 紧凑模式（卡片内联）。 */
  compact?: boolean
  /** 已就绪时也画（创建弹窗要在 100% 时给出「在新标签页打开」）。 */
  showReady?: boolean
  onRetry?(): void
}

/** 进度条本体：百分比 + 阶段 + 明细。 */
export function ServerProgress(props: ServerProgressProps) {
  const { t, status } = props
  const failed = status.phase === 'error'
  const ready = status.phase === 'ready'
  const percent = Math.max(0, Math.min(100, status.progress ?? (failed ? 100 : ready ? 100 : 0)))
  const stage = failed ? (status.errorStage ?? status.stage) : status.stage
  const detail = status.detail ?? status.step
  // 只有进行中才显示秒数：失败后停在错误态，再涨秒数会误导。
  const elapsed = failed || ready ? undefined : elapsedLabel(status.elapsedMs)
  return (
    <div
      className="dshws-rs-progress"
      data-failed={failed}
      data-ready={ready && !failed}
      data-compact={props.compact === true}
    >
      <div className="dshws-rs-progress-head">
        <span className="dshws-rs-progress-title">
          {failed ? t('rs.progress.failed', { stage: stageLabel(t, stage) }) : stageLabel(t, stage)}
        </span>
        <span className="dshws-rs-progress-percent dshws-mono">
          {elapsed === undefined ? null : <span className="dshws-rs-progress-elapsed">{elapsed}</span>}
          {t('rs.progress.percent', { percent: String(percent) })}
        </span>
      </div>
      <div
        className="dshws-rs-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={stageLabel(t, stage)}
      >
        <div className="dshws-rs-progress-fill" style={{ width: `${percent}%` }} />
      </div>
      {detail !== undefined && detail !== '' ? (
        <div className="dshws-rs-progress-detail dshws-mono" title={detail}>
          {detail}
        </div>
      ) : null}
      {failed && status.lastError !== undefined ? (
        <div className="dshws-rs-progress-error">{status.lastError}</div>
      ) : null}
      {failed && status.logTail !== undefined && status.logTail !== '' ? (
        <pre className="dshws-rs-progress-log dshws-mono">{status.logTail}</pre>
      ) : null}
      {failed && props.onRetry !== undefined ? (
        <div className="dshws-rs-progress-actions">
          <Button size="sm" variant="outline" onClick={props.onRetry}>
            {t('rs.progress.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export interface ServerBannerProps {
  t: Translate
  /** 需要展示的主机状态（取第一个进行中 / 出错的）。 */
  statuses: readonly (ProgressLike & { hostKey: string })[]
  onRetry?(hostKey: string): void
  onDetails?(): void
}

/**
 * 工作区页面顶部的醒目状态条。
 * 只在「正在引导 / 建隧道 / 重连 / 出错」时出现，ready 后自动消失，不打扰正常使用。
 */
export function RemoteServerBanner(props: ServerBannerProps) {
  const { t } = props
  const busy = props.statuses.find((s) => s.phase === 'bootstrapping' || s.phase === 'connecting' || s.phase === 'reconnecting')
  const failed = props.statuses.find((s) => s.phase === 'error')
  const target = busy ?? failed
  if (target === undefined) return null
  const isError = busy === undefined
  return (
    <div className="dshws-banner dshws-rs-banner" data-tone={isError ? 'error' : 'busy'}>
      <div className="dshws-banner-text">
        <div className="dshws-banner-title dshws-rs-banner-title">
          {isError
            ? t('rs.banner.error', { message: target.lastError ?? t('rs.phase.error') })
            : t('rs.banner.busy', {
                stage: t(`rs.stage.${target.stage ?? 'check-env'}`),
                percent: String(Math.max(0, Math.min(100, target.progress ?? 0)))
              })}
        </div>
        <ServerProgress
          t={t}
          status={target}
          compact
          {...(props.onRetry === undefined ? {} : { onRetry: () => props.onRetry?.(target.hostKey) })}
        />
      </div>
      {props.onDetails !== undefined ? (
        <div className="dshws-rs-banner-actions">
          <Button size="sm" variant="ghost" onClick={props.onDetails}>
            {t('rs.banner.action')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
