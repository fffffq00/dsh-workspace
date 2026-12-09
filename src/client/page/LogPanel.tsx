/*
 * @Description: 连接日志面板 + 远端 Server 日志
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/LogPanel.tsx
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconRefresh } from '../icons.js'
import type { ConnectionLogEntry, HostView } from '../../types.js'
import type { Translate } from '../context.js'
import type { WireRemoteLogInfo, RemoteServerStatusView } from '../../wire/remote-server.js'
import { stripAnsi } from '../../remote-server/state.js'
import type { WorkspaceModel } from './useWorkspace.js'

const POLL_MS = 3000

type LogTab = 'local' | 'remote'

export function LogPanel(props: {
  t: Translate
  model: WorkspaceModel
  hosts: HostView[]
  /** 选中某台主机时只看它的日志；null 表示全部。 */
  hostId: string | null
  onHostChange: (id: string | null) => void
  /** 「查看详情」跳过来时要聚焦的主机（消费一次就回调 onFocusHandled 清空）。 */
  focusHostId?: string | null
  onFocusHandled?: () => void
  /** 远端 Server 状态：用来把 hostId 映射成 hostKey，并显示运行阶段。 */
  serverStatuses?: readonly RemoteServerStatusView[]
}) {
  const { t, model } = props
  const call = model.call
  const [entries, setEntries] = useState<ConnectionLogEntry[]>([])
  const [tab, setTab] = useState<LogTab>('local')

  // 依赖稳定的 call 而不是整个 model：model 每次状态轮询都换身份，
  // 依赖它会让本面板每 3 秒额外重启一次定时器并多拉一次日志。
  const load = useCallback(async () => {
    try {
      const list = await call('logs', {
        ...(props.hostId !== null ? { hostId: props.hostId } : {}),
        limit: 200
      })
      setEntries(list)
    } catch {
      // 日志拉取失败不打扰用户，下一轮轮询自动重试。
    }
  }, [call, props.hostId])

  useEffect(() => {
    void load()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void load()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const labelOf = useCallback(
    (id: string): string => (id === '' ? 'system' : (props.hosts.find((h) => h.id === id)?.label ?? id.slice(0, 8))),
    [props.hosts]
  )

  // 「查看详情」带着 hostId 跳进来：直接落到远端 Server 日志页签。
  const focusHostId = props.focusHostId ?? null
  const onFocusHandled = props.onFocusHandled
  useEffect(() => {
    if (focusHostId === null || focusHostId === undefined) return
    setTab('remote')
    onFocusHandled?.()
  }, [focusHostId, onFocusHandled])

  // 本页没有主机下拉框：只看当前选中主机（全局状态卡片的「查看详情」会带上 hostId）。
  const hostOptions = props.hostId === null ? [] : props.hosts.filter((h) => h.id === props.hostId)

  // ---------------------------------------------------------------- 远端 Server 日志

  /** 当前选中主机的 hostKey（宿主按 hostKey 找 Server）。没有选中主机时不请求。 */
  const hostKey =
    props.hostId === null ? undefined : props.serverStatuses?.find((s) => s.hostId === props.hostId)?.hostKey
  const serverStatus = props.serverStatuses?.find((s) => s.hostKey === hostKey)

  const [remote, setRemote] = useState<{ text: string; info?: WireRemoteLogInfo } | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  /**
   * 只有「还没有任何内容」时才算加载中。
   *
   * 之前每次轮询都 `setRemoteLoading(true)`，面板于是在正文和「正在读取远端日志…」
   * 之间每秒闪一次。现在后台刷新完全静默：内容照旧显示，文本与元信息原地更新，
   * 只有手动点「刷新」才把按钮切成「刷新中」。
   */
  const [initialLoading, setInitialLoading] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  /** 自动滚到底部：用户手动往上翻就关掉，翻回底部再打开。 */
  const [follow, setFollow] = useState(true)
  const preRef = useRef<HTMLPreElement | null>(null)
  /** 上一次请求的主机：换主机要清空内容（旧机器的日志不能留在新主机名下）。 */
  const loadedHost = useRef<string | undefined>(undefined)
  /** 上一次拿到的文本：内容没变就保持同一个对象，避免正文整块重渲染。 */
  const lastText = useRef<string | null>(null)

  const callRemote = model.call
  const loadRemote = useCallback(
    async (reason: 'auto' | 'manual', key: string | undefined, hasContent: boolean): Promise<void> => {
      if (key === undefined) {
        setRemote(null)
        setRemoteError(null)
        setInitialLoading(false)
        setManualRefreshing(false)
        loadedHost.current = undefined
        lastText.current = null
        return
      }
      // 换主机或首次进入：显示占位；同一主机的后台轮询不碰任何 loading 状态。
      const fresh = loadedHost.current !== key || !hasContent
      if (fresh) setInitialLoading(true)
      if (reason === 'manual') setManualRefreshing(true)
      try {
        const result = await callRemote('remoteServer', { op: 'action', action: 'logs', hostKey: key })
        const payload = result.result
        const text = payload?.log ?? ''
        loadedHost.current = key
        const info = payload?.logInfo
        // 文本没变就不 setState，React 直接跳过这次渲染（轮询静默的另一半）。
        if (lastText.current !== text) {
          lastText.current = text
          setRemote({ text: text === '' ? '' : text, ...(info === undefined ? {} : { info }) })
        } else if (info !== undefined) {
          setRemote((prev) => (prev === null ? { text, info } : { ...prev, info }))
        }
        setRemoteError(null)
      } catch (error) {
        // 后台轮询失败不清空已有内容：网络抖一下就整块变红比留着旧日志更糟。
        if (fresh || reason === 'manual') setRemoteError(error instanceof Error ? error.message : String(error))
      } finally {
        setInitialLoading(false)
        setManualRefreshing(false)
      }
    },
    // 只依赖稳定的调用函数：progress.elapsedMs 每秒变化不应重建回调、重启拉取。
    [callRemote]
  )

  const remoteText = remote === null ? '' : remote.text
  /**
   * 主机没连上（空闲 / 引导中 / 断开 / 出错）时暂停后台轮询。
   *
   * 「远端日志」这条命令本身要经 SSH 去读文件，断开状态下每 3 秒拨一次号，
   * 几个共用同一容器的工作区叠起来就是握手风暴 —— 正是把主机重新拖进
   * `Timed out while waiting for handshake` 的路径。这里只在 ready 时轮询；
   * 手动点「刷新」仍然放行（用户明确要看一次）。
   */
  const connected = serverStatus?.phase === 'ready'
  useEffect(() => {
    if (tab !== 'remote') return
    setRemote(null)
    setRemoteError(null)
    loadedHost.current = undefined
    lastText.current = null
    void loadRemote('auto', hostKey, false)
    if (!connected) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadRemote('auto', hostKey, true)
    }, POLL_MS)
    return () => clearInterval(timer)
    // 只依赖「切到远端页」「主机变化」「连接状态」：elapsedMs 每秒变化不应重启定时器。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, hostKey, connected])

  // 内容更新后滚到底部（只在这一刻滚动，用户往上翻不会被拽回来）。
  useEffect(() => {
    const node = preRef.current
    if (node === null || !follow) return
    node.scrollTop = node.scrollHeight
  }, [remoteText, follow])

  const onScroll = (): void => {
    const node = preRef.current
    if (node === null) return
    // 距底部 24px 以内视为「跟随中」，容忍行高与舍入误差。
    setFollow(node.scrollHeight - node.scrollTop - node.clientHeight < 24)
  }

  // ---------------------------------------------------------------- 渲染

  return (
    <section className="dshws-log">
      <div className="dshws-log-head">
        <span className="dshws-log-title">{t('log.title')}</span>
        <div className="dshws-log-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'local'}
            className="dshws-log-tab"
            data-active={tab === 'local'}
            onClick={() => setTab('local')}
          >
            {t('log.tab.local')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'remote'}
            className="dshws-log-tab"
            data-active={tab === 'remote'}
            onClick={() => setTab('remote')}
          >
            {t('log.tab.remote')}
          </button>
        </div>
        {tab === 'local' ? (
          <>
            <select
              className="dshws-select"
              style={{ width: 200 }}
              value={props.hostId ?? ''}
              onChange={(e) => props.onHostChange(e.target.value === '' ? null : e.target.value)}
            >
              <option value="">{t('log.all')}</option>
              {hostOptions.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </select>
            <button type="button" className="dshws-icon-btn" title={t('log.refresh')} onClick={() => void load()}>
              <IconRefresh size={14} />
            </button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void model
                  .call('clearLogs', props.hostId !== null ? { hostId: props.hostId } : {})
                  .then(load)
              }}
            >
              {t('log.clear')}
            </Button>
          </>
        ) : null}
      </div>
      {tab === 'local' ? (
        <div className="dshws-log-body">
          {entries.length === 0 ? (
            <div className="dshws-log-empty">{t('log.empty')}</div>
          ) : (
            entries.map((entry) => (
              <div className="dshws-log-row" data-level={entry.level} key={entry.id}>
                <span className="dshws-log-time">{new Date(entry.at).toLocaleTimeString()}</span>
                <span className="dshws-log-level">{entry.level.toUpperCase()}</span>
                <span className="dshws-log-stage">{props.hostId === null ? labelOf(entry.hostId) : entry.stage}</span>
                <div className="dshws-log-msg">
                  {entry.message}
                  {entry.detail !== undefined ? (
                    // 只展示首行 + 首个 at 帧：完整栈对用户无用，但根因必须可见。
                    <div className="dshws-log-detail">{summarize(entry.detail)}</div>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <RemoteLogView
          t={t}
          hostLabel={props.hostId === null ? undefined : labelOf(props.hostId)}
          phase={serverStatus?.phase}
          connected={connected}
          remote={remote}
          error={remoteError}
          loading={initialLoading}
          refreshing={manualRefreshing}
          follow={follow}
          onToggleFollow={setFollow}
          onRefresh={() => void loadRemote('manual', hostKey, remote !== null)}
          preRef={preRef}
          onScroll={onScroll}
        />
      )}
    </section>
  )
}

/** 远端日志视图：头部元信息 + 等宽正文。 */
function RemoteLogView(props: {
  t: Translate
  hostLabel?: string
  phase?: string
  /** 主机是否已连上：只用于把「暂停自动刷新」说明白，不改变手动刷新的可用性。 */
  connected: boolean
  remote: { text: string; info?: WireRemoteLogInfo } | null
  error: string | null
  /** 首次加载（还没有任何内容）：只有这时正文才显示占位文案。 */
  loading: boolean
  /** 手动点「刷新」中：只影响按钮文案，不动正文。 */
  refreshing: boolean
  follow: boolean
  onToggleFollow: (next: boolean) => void
  onRefresh: () => void
  preRef: React.Ref<HTMLPreElement>
  onScroll: () => void
}) {
  const { t } = props
  const info = props.remote?.info
  // 远端进程（尤其插件）会把 ANSI 颜色码直接写进 stdout：`\x1b[36m[codebase-memory]\x1b[0m`。
  // 宿主已剥过一遍，这里再兜一层 —— 老日志文件、其它来源的日志同样会被过滤。
  const lines =
    props.remote === null
      ? []
      : stripAnsi(props.remote.text)
          .split('\n')
          .filter((line) => line.trim() !== '')
  // 空态要说明原因：没选主机 / 首次读取中 / 文件为空，三者给的建议完全不同。
  // 注意：后台轮询（已有内容）绝不会走到这里，否则面板会每秒闪一次。
  const emptyReason =
    props.hostLabel === undefined
      ? t('log.remote.pickHost')
      : props.error !== null
        ? props.error
        : props.remote === null && props.loading
          ? t('log.remote.loading')
          : t('log.remote.empty')

  return (
    <div className="dshws-remote-log">
      <div className="dshws-remote-log-meta">
        <span className="dshws-remote-log-meta-item">
          <span className="dshws-remote-log-meta-key">{t('log.remote.path')}</span>
          <span className="dshws-mono">{info?.path ?? '~/.dsh/remote-server.log'}</span>
        </span>
        <span className="dshws-remote-log-meta-item">
          <span className="dshws-remote-log-meta-key">{t('log.remote.state')}</span>
          {info === undefined ? (
            <span>{props.phase ?? '—'}</span>
          ) : info.running ? (
            <span data-tone="ok">
              {t('log.remote.running')}
              {info.pid === undefined ? '' : ` · PID ${info.pid}`}
            </span>
          ) : (
            <span data-tone="error">{t('log.remote.stopped')}</span>
          )}
        </span>
        <span className="dshws-remote-log-meta-item">
          <span className="dshws-remote-log-meta-key">{t('log.remote.updated')}</span>
          <span>{info?.updatedAt === undefined ? '—' : relativeTime(info.updatedAt)}</span>        </span>
        <span className="dshws-remote-log-actions">
          <label className="dshws-remote-log-follow">
            <input type="checkbox" checked={props.follow} onChange={(e) => props.onToggleFollow(e.target.checked)} />
            {t('log.remote.follow')}
          </label>
          {props.connected ? null : (
            <span className="dshws-remote-log-meta-key" title={props.phase ?? '—'}>
              {t('log.remote.paused')}
            </span>
          )}
          <Button size="sm" variant="ghost" onClick={props.onRefresh} disabled={props.refreshing}>
            {props.refreshing ? t('log.remote.refreshing') : t('log.refresh')}
          </Button>
        </span>
      </div>
      {lines.length === 0 ? (
        <div className="dshws-log-empty">{emptyReason}</div>
      ) : (
        <pre className="dshws-remote-log-body" ref={props.preRef} onScroll={props.onScroll}>
          {lines.join('\n')}
        </pre>
      )}
      {props.error !== null && lines.length > 0 ? (
        <div className="dshws-remote-log-error">{props.error}</div>
      ) : null}
    </div>
  )
}

/** 「3 分钟前」这种相对时间：粗粒度足够，日志元信息不需要秒级精确。字符串解析不了就原样显示。 */
function relativeTime(text: string): string {
  // 宿主的 `stat` 给的是原始字符串（不同平台格式不一），能解析才换算成相对时间。
  const at = Number.isFinite(Number(text)) ? Number(text) : Date.parse(text)
  if (!Number.isFinite(at) || at <= 0) return text
  const diff = Date.now() - at
  if (!Number.isFinite(diff) || diff < 0) return new Date(at).toLocaleTimeString()
  const sec = Math.round(diff / 1000)
  if (sec < 60) return `${sec} 秒前`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hour = Math.round(min / 60)
  if (hour < 48) return `${hour} 小时前`
  return new Date(at).toLocaleString()
}

function summarize(detail: string): string {
  const lines = detail.split('\n').filter((l) => l.trim() !== '')
  return lines.slice(0, 2).join('\n')
}
