/*
 * @Description: 全局状态条的纯判定逻辑（与 React 无关，便于单测）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/global-status-logic.ts
 *
 * 抽出来的原因：这些判断是「什么时候该打扰用户」的全部规则，
 * 用组件测试验证成本太高（要跑 React + 宿主 UI 原语），而它们本身是纯函数。
 */
import type { RemoteServerStatusView } from '../../wire/remote-server.js'

/** 需要全局提示的状态：ready / idle 不打扰。 */
export function needsAttention(status: RemoteServerStatusView): boolean {
  return (
    status.phase === 'bootstrapping' ||
    status.phase === 'connecting' ||
    status.phase === 'reconnecting' ||
    status.phase === 'error'
  )
}

export interface AttentionTarget {
  /** 取哪一条来显示。 */
  target: RemoteServerStatusView
  /** 全部处于 error（没有进行中的）。 */
  isError: boolean
}

/**
 * 从全部主机状态里挑一条来展示：
 * 优先「进行中」的（用户在等它），只有全都失败时才显示错误。
 * 进行中的内部顺序也固定：bootstrapping > connecting > reconnecting，
 * 免得两次轮询之间标题在几条主机之间来回跳。
 */
export function pickAttentionTarget(statuses: readonly RemoteServerStatusView[]): AttentionTarget | undefined {
  const order: Array<RemoteServerStatusView['phase']> = ['bootstrapping', 'connecting', 'reconnecting']
  for (const phase of order) {
    const hit = statuses.find((s) => s.phase === phase)
    if (hit !== undefined) return { target: hit, isError: false }
  }
  const failed = statuses.find((s) => s.phase === 'error')
  if (failed !== undefined) return { target: failed, isError: true }
  return undefined
}

/** 有几台主机需要提示（用于决定是否显示整条）。 */
export function attentionCount(statuses: readonly RemoteServerStatusView[]): number {
  return statuses.filter(needsAttention).length
}
