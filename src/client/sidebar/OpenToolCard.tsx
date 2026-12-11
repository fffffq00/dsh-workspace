/*
 * @Description: open_in_sidebar 工具卡片的 UI 与注册 —— 自动打开 + 简洁卡片 +「再次打开」
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/OpenToolCard.tsx
 *
 * 逻辑（去重器、打开器、URI 透传）在 open-in-sidebar.ts；本文件只有渲染与插槽注册。
 * 注册失败只记日志：同 key 同 priority 已被别的插件占用时不再降级重试（旧版会退到更小 priority 抢渲染）。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ClientContext, Translate } from '../context.js'
import { BS_OPEN_TOOL_NAME, OPEN_TOOL_NAME, isHttpUrl, parseOpenResult, type OpenValue } from '../../wire/open-in-sidebar.js'
import { getSidebarPrefs, subscribeSidebarPrefs } from '../sidebar-prefs.js'
import { displayPath } from '../workspace/root-view.js'
import { sharedDedupe, type CallState, type SidebarOpener } from './open-in-sidebar.js'

interface ToolBlockLike {
  callId?: string
  name?: string
  argsRaw?: string
  kind?: string
  call?: { name?: string; argsRaw?: string }
  content?: Array<{ type?: string; text?: string }>
  isError?: boolean
  error?: { name?: string; code?: string }
}

interface OpenToolRowProps {
  callId?: string
  toolName?: string
  phase?: 'preparing' | 'start' | 'result'
  block: ToolBlockLike
  t: Translate
  opener: () => SidebarOpener | undefined
}

/** 卡片状态（纯函数，便于单测）。 */
export function rowStateOf(phase: OpenToolRowProps['phase'], block: ToolBlockLike): CallState {
  const settled = phase === 'result' || (block !== null && typeof block === 'object' && 'kind' in block)
  if (!settled) return 'running'
  if (block.error?.code === 'interrupted') return 'stopped'
  return block.isError === true ? 'error' : 'ok'
}

/** 解析参数（生成中的参数可能是不完整的 JSON：解析失败时用正则兜底取 target）。 */
export function targetOfArgs(argsRaw: string | undefined): string | undefined {
  if (argsRaw === undefined || argsRaw === '') return undefined
  try {
    const parsed = JSON.parse(argsRaw) as { target?: unknown }
    return typeof parsed.target === 'string' ? parsed.target : undefined
  } catch {
    const m = /"target"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(argsRaw)
    if (m === null) return undefined
    try {
      return JSON.parse(`"${m[1] as string}"`) as string
    } catch {
      return m[1]
    }
  }
}

function resultText(block: ToolBlockLike): string {
  return (block.content ?? []).map((item) => (item.type === 'text' ? item.text ?? '' : '')).join('\n')
}

type Outcome = 'opened' | 'unavailable' | null

function OpenGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10 2.5v11" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/** open_in_sidebar（及被遮蔽的 sidebar_open）的工具卡片：自动打开 + 简洁卡片 +「再次打开」。 */
export function OpenToolRow(props: OpenToolRowProps) {
  const { t, block } = props
  const callId = props.callId ?? block.callId ?? ''
  const state = rowStateOf(props.phase, block)
  const argsRaw = state === 'running' ? block.argsRaw : block.call?.argsRaw ?? block.argsRaw
  const text = state === 'running' ? '' : resultText(block)
  const value = useMemo(() => (state === 'ok' ? parseOpenResult(text) : undefined), [state, text])
  const target = value?.target ?? targetOfArgs(argsRaw)
  const [outcome, setOutcome] = useState<Outcome>(null)

  useEffect(() => {
    if (!sharedDedupe.observe(callId, state) || value === undefined) return
    const ok = props.opener()?.openResult(value) ?? false
    // 只有真的打开了才记账：右侧栏 / 查看器晚一步注册时这里会失败，
    // 不记账的话下一次重新渲染还能再试（否则这条调用被永久吞掉）。
    sharedDedupe.settle(callId, ok)
    setOutcome(ok ? 'opened' : 'unavailable')
    // value 由 state + text 决定，依赖它们即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callId, state, value])

  const reopen = (): void => {
    const opener = props.opener()
    if (opener === undefined || target === undefined) return
    let ok: boolean
    if (value !== undefined) ok = opener.openResult(value)
    // 旧格式结果（BS 的 sidebar_open）：只有参数，网址 / 路径按当前会话的工作区根换算。
    else ok = isHttpUrl(target) ? opener.openUrl(target) : opener.openFile(target)
    setOutcome(ok ? 'opened' : 'unavailable')
  }

  const kindLabel =
    value?.kind === 'url' ? t('oisb.kindUrl') : value?.kind === 'folder' ? t('oisb.kindFolder') : value?.kind === 'file' ? t('oisb.kindFile') : ''
  let status: string
  if (state === 'running') status = t('oisb.running')
  else if (state === 'stopped') status = t('oisb.stopped')
  else if (state === 'error') status = t('oisb.failed')
  else if (outcome === 'opened') status = t('oisb.opened')
  else if (outcome === 'unavailable') status = t('oisb.unavailable')
  else status = t('oisb.requested')
  const errorLine = state === 'error' ? (text.split('\n').find((l) => l.trim() !== '') ?? '') : ''
  const shown = target === undefined ? '' : value?.kind === 'url' ? target : displayPath(target)

  return (
    <div className="dshws-oisb" data-tool={props.toolName ?? OPEN_TOOL_NAME} data-state={state}>
      <div className="dshws-oisb-row">
        <span className="dshws-oisb-icon">
          <OpenGlyph />
        </span>
        <span className="dshws-oisb-title">{t('oisb.title')}</span>
        {kindLabel !== '' ? <span className="dshws-oisb-kind">{kindLabel}</span> : null}
        <span className="dshws-oisb-target" title={shown}>
          {value?.title !== undefined && value.title !== shown ? `${value.title} · ${shown}` : shown}
        </span>
        <span className="dshws-oisb-status">{status}</span>
        {state === 'ok' && target !== undefined ? (
          <button type="button" className="dshws-oisb-btn" onClick={reopen}>
            {t('oisb.reopen')}
          </button>
        ) : null}
      </div>
      {errorLine !== '' ? <div className="dshws-oisb-error">{errorLine}</div> : null}
    </div>
  )
}

const TOOLVIEW_SLOT = 'tool.call.toolview'

/**
 * 注册 open_in_sidebar 与 sidebar_open 两个 key 的工具卡片，受偏好 openInSidebar 控制（切换即时生效）。
 * 同 key 同 priority 已被占用（BS 或别的插件也注册了卡片）时宿主会抛错：只记日志，不再降级抢渲染。
 */
export function registerOpenToolViews(
  ctx: ClientContext,
  deps: { t: Translate; opener: () => SidebarOpener | undefined },
  log: (message: string, error?: unknown) => void
): () => void {
  const inject = () => ({ t: deps.t, opener: deps.opener })
  const registerKey = (key: string): (() => void) => {
    try {
      return ctx.slots.inject(TOOLVIEW_SLOT, () => {
        try {
          return ctx.slots.register({ name: TOOLVIEW_SLOT, key, inject }, OpenToolRow as never)
        } catch (error) {
          log(`注册工具卡片「${key}」失败`, error)
          return () => undefined
        }
      })
    } catch (error) {
      log(`注入工具卡片插槽失败（${key}）`, error)
      return () => undefined
    }
  }
  let off: (() => void) | undefined
  const sync = (): void => {
    const on = getSidebarPrefs().openInSidebar
    if (on && off === undefined) {
      const a = registerKey(OPEN_TOOL_NAME)
      // 被遮蔽后的同名 sidebar_open 调用（restrict 不可用时以同一实现注册）也用本卡片执行。
      const b = registerKey(BS_OPEN_TOOL_NAME)
      off = () => {
        b()
        a()
      }
    } else if (!on && off !== undefined) {
      off()
      off = undefined
    }
  }
  sync()
  const unsubscribe = subscribeSidebarPrefs(sync)
  return () => {
    unsubscribe()
    off?.()
    off = undefined
  }
}
