/*
 * @Description: 「正在准备远端环境」弹窗的完成态交互判定（纯函数，便于单测）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/prep-completion.ts
 *
 * 为什么单独成模块：完成态该显示什么按钮、什么文案，取决于连接子模式。
 * 规则长在 JSX 里没法测，抽成纯函数后既能单测，也让「full-proxy 才开新标签页」
 * 这条规则只写一遍。
 */
import type { WireConnectionMode } from '../../wire/remote-server.js'

/** 主按钮的动作。 */
export type PrepPrimaryAction =
  /** 还在引导中，按钮禁用。 */
  | 'waiting'
  /** full-proxy：就绪后在新标签页打开远端 Web 页面。 */
  | 'open-remote'
  /** tool-offload：就绪后只进入本地工作区，不访问远端页面。 */
  | 'enter-workspace'

export interface PrepCompletion {
  /** 进度条下方的提示文案 key。 */
  hintKey: string
  /** 主按钮文案 key。 */
  primaryLabelKey: string
  /** 主按钮是否禁用。 */
  primaryDisabled: boolean
  /** 主按钮点击行为。 */
  primaryAction: PrepPrimaryAction
}

/**
 * 按连接模式与就绪状态决定完成态交互。
 *
 * - 未就绪：主按钮显示「准备中…」并禁用；`hasUrl` 不参与判定（此时还没有 url）。
 * - full-proxy 且已就绪：提示「已就绪，可在新标签页打开」，主按钮「在新标签页打开」。
 * - tool-offload 已就绪：提示「远端工具节点已就绪…」，主按钮「进入工作区」。
 *   该模式不打开远端 Web 页面，也没同步登录凭据，开新标签页只会撞上「开始使用」。
 *
 * 兜底：full-proxy 已就绪但拿不到 url 时（`statuses` 里没有 url，理论上 ready 一定有），
 * 退化为「进入工作区」，绝不显示一个点了没反应的「在新标签页打开」。
 */
export function prepCompletion(
  mode: WireConnectionMode,
  ready: boolean,
  hasUrl: boolean
): PrepCompletion {
  if (!ready) {
    return {
      hintKey: 'add.prep.hint',
      primaryLabelKey: 'add.prep.waiting',
      primaryDisabled: true,
      primaryAction: 'waiting'
    }
  }
  if (mode === 'full-proxy' && hasUrl) {
    return {
      hintKey: 'add.prep.doneHint',
      primaryLabelKey: 'add.prep.open',
      primaryDisabled: false,
      primaryAction: 'open-remote'
    }
  }
  return {
    hintKey: 'add.prep.offloadDoneHint',
    primaryLabelKey: 'add.prep.enter',
    primaryDisabled: false,
    primaryAction: 'enter-workspace'
  }
}
