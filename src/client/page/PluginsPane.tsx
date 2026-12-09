/*
 * @Description: 「插件」标签页 —— 本地插件 + 按远程主机管理远端实际安装的插件
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/PluginsPane.tsx
 *
 * 分层心智模型：
 * - **本地**：本机已装插件（数据源 = 磁盘 / 配置里的安装清单，合并运行时状态），
 *   每行两个开关 —— ① 本地启用；② 自动同步。**禁用不会让行消失**，方便随时重开；
 *   本地页不提供卸载。
 * - **远程主机**：一台远程主机只跑一个远端 DSH 进程、只装一份插件，所以左侧是「远程主机」。
 *   右侧**只列该主机实际已安装的插件**，每个插件可独立启停、可卸载（二次确认）。
 *
 * 同步规则：点「立即同步插件」只把本地勾了「自动同步」的插件增量推上去，
 * 远端其它插件与它们的启停状态一律不动。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { LocalPluginRow, LocalPluginsView, RemoteHostPluginRow, RemotePluginsView, RemoteServerStatusView, WireLocalizedText } from '../../wire/remote-server.js'
import type { RemoteWorkspaceView } from '../../wire/dto.js'
import { canRemove, canToggle, groupHosts, hostCounts } from '../workspace/plugin-view.js'

export interface PluginsPaneProps {
  t: Translate
  call: WorkspaceApi['call']
  notify(text: string): void
  onError(error: unknown): void
}

/** 左栏「本地」这一行的键；远程主机用 hostKey，不会与它冲突。 */
const LOCAL_KEY = '\u0000local'

/** 本地化文案取一份可读文本：优先中文，其次英文，最后任一首个非空值。 */
function textOf(value: WireLocalizedText | undefined): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value === '' ? undefined : value
  const preferred = value.zh ?? value.en
  if (typeof preferred === 'string' && preferred !== '') return preferred
  const first = Object.values(value).find((item) => typeof item === 'string' && item !== '')
  return first === undefined || first === '' ? undefined : first
}

export function PluginsPane(props: PluginsPaneProps) {
  const { t, call } = props
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceView[]>([])
  const [statuses, setStatuses] = useState<RemoteServerStatusView[]>([])
  const [active, setActive] = useState<string | null>(LOCAL_KEY)
  const [view, setView] = useState<RemotePluginsView | null>(null)
  const [local, setLocal] = useState<LocalPluginsView | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  /** 同步期间的实时进度文案（轮询 status 得到）；null = 未在同步。 */
  const [syncStep, setSyncStep] = useState<string | null>(null)
  /** 同步失败原因：留在页面顶部，直到用户下次点同步或手动关闭。 */
  const [syncError, setSyncError] = useState<string | null>(null)
  /** 待确认卸载的插件名（二次确认）。 */
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  // 主机列表由「Server 模式工作区」归并而来：同一 hostKey 只出现一次。
  const hosts = useMemo(() => groupHosts(workspaces), [workspaces])

  const refreshList = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([call('remoteWorkspaces', {}), call('remoteServer', { op: 'status' })])
      setWorkspaces(list.workspaces)
      setStatuses(status.statuses)
    } catch (error) {
      props.onError(error)
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call])

  useEffect(() => {
    void refreshList()
  }, [refreshList])

  const showLocal = active === LOCAL_KEY
  const selected = hosts.find((entry) => entry.hostKey === active)
  const hostKey = selected?.hostKey

  const load = useCallback(
    async (key: string | undefined) => {
      if (key === undefined) {
        setView(null)
        return
      }
      try {
        const result = await call('remoteServer', { op: 'plugin-tools', hostKey: key })
        setView(result.plugins ?? null)
      } catch (error) {
        // 远端不可达不是致命错误：给用户一个可重试的空视图，而不是红条。
        props.onError(error)
        setView(null)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [call]
  )

  const loadLocal = useCallback(async () => {
    try {
      setLocal(await call('localPlugins', {}))
    } catch (error) {
      // 宿主 pluginManager 缺席是常态（精简部署）：给空视图，不弹红条。
      props.onError(error)
      setLocal({ available: false, rows: [], excluded: [] })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call])

  useEffect(() => {
    void load(hostKey)
  }, [hostKey, load])

  useEffect(() => {
    void loadLocal()
  }, [loadLocal])

  const status = statuses.find((item) => item.hostKey === hostKey)

  // 同步期间每秒轮询一次 status：远端装插件 + 重启可能要几十秒，没有进度用户只会
  // 看到按钮转圈然后突然变「未连接」。文案直接取 status.step（引导器每步都会写）。
  const syncing = busy === 'install'
  useEffect(() => {
    if (!syncing || hostKey === undefined) return
    let cancelled = false
    const poll = async (): Promise<void> => {
      try {
        const result = await call('remoteServer', { op: 'status' })
        if (cancelled) return
        setStatuses(result.statuses)
        const item = result.statuses.find((entry) => entry.hostKey === hostKey)
        if (item === undefined) return
        if (item.step !== undefined && item.step !== '') setSyncStep(item.step)
        else if (item.phase === 'ready') setSyncStep(null)
      } catch {
        // 轮询失败不打扰用户：真正的失败会由 syncNow 的返回值报出来。
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncing, hostKey, call])

  /**
   * 本机启用开关。
   *
   * 宿主会写 profile 补丁并热重载，整个 profile 生效（所有窗口、所有会话），
   * 所以这里写完后用服务端返回的最新清单覆盖本地状态，避免界面与真实状态漂移。
   * 禁用后该行**仍在列表里**（清单来自磁盘安装记录），只显示为「未启动」。
   */
  const setEnabled = async (row: LocalPluginRow, enabled: boolean) => {
    setBusy(`enable:${row.entryId}`)
    try {
      setLocal(await call('setLocalPluginEnabled', { entryId: row.entryId, enabled }))
      props.notify(t(enabled ? 'plugins.localEnabled' : 'plugins.localDisabled').replace('{name}', row.name))
    } catch (error) {
      props.onError(error)
      await loadLocal()
    } finally {
      setBusy(null)
    }
  }

  /** 自动同步开关：写全局「默认不同步」名单（关 = 加入名单，开 = 移出）。 */
  const setAutoSync = async (row: LocalPluginRow, sync: boolean) => {
    // 必须用服务端回传的整份名单：从 rows 反推会丢掉「没装在本机」的排除项。
    const set = new Set(local?.excluded ?? [])
    if (sync) set.delete(row.name)
    else set.add(row.name)
    setBusy(`sync:${row.entryId}`)
    try {
      await call('setDefaultExcludeSyncPlugins', { plugins: [...set] })
      await loadLocal()
      if (hostKey !== undefined) await load(hostKey)
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(null)
    }
  }

  /** 远端独立启停：只动这一台机器上这个插件自己的配置。 */
  const toggleRemote = async (row: RemoteHostPluginRow, enabled: boolean) => {
    if (hostKey === undefined) return
    setBusy(`toggle:${row.name}`)
    try {
      const result = await call('remoteServer', { op: 'remote-plugin-toggle', hostKey, name: row.name, enabled })
      if (result.plugins !== undefined) setView(result.plugins)
      props.notify(t(enabled ? 'plugins.remoteEnabled' : 'plugins.remoteDisabled').replace('{name}', row.name))
    } catch (error) {
      props.onError(error)
      await load(hostKey)
    } finally {
      setBusy(null)
    }
  }

  /** 远端卸载（已二次确认）：只删目标包，随后刷新远端列表。 */
  const removeRemote = async (row: RemoteHostPluginRow) => {
    if (hostKey === undefined) return
    setConfirmRemove(null)
    setBusy(`remove:${row.name}`)
    try {
      const result = await call('remoteServer', { op: 'remote-plugin-remove', hostKey, name: row.name })
      if (result.plugins !== undefined) setView(result.plugins)
      props.notify(t('plugins.remoteRemoved').replace('{name}', row.name))
    } catch (error) {
      props.onError(error)
      await load(hostKey)
    } finally {
      setBusy(null)
    }
  }

  /** 触发一次远端插件安装（只装本地勾了「自动同步」的）。 */
  const syncNow = async () => {
    if (hostKey === undefined) return
    setBusy('install')
    setSyncError(null)
    setSyncStep(t('plugins.syncing'))
    try {
      const result = await call('remoteServer', { op: 'action', action: 'sync-plugins', hostKey })
      const outcome = result.result
      const text = outcome?.step ?? ''
      // ok=false 或带失败明细都算失败：必须留在页面顶部，不能只弹一个一闪而过的 toast。
      const failedCount = outcome?.plugins?.failed.length ?? 0
      if (failedCount > 0 || text.includes('失败')) {
        setSyncError(text === '' ? t('plugins.syncFailed') : text)
      } else if (text !== '') {
        props.notify(text)
      }
      await load(hostKey)
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error))
      props.onError(error)
      // 失败也刷新一次：服务端已尽力把隧道拉回来，界面要反映真实状态。
      await load(hostKey)
    } finally {
      setSyncStep(null)
      setBusy(null)
    }
  }

  if (loading) return <div className="dshws-mem-page">{t('plugins.loading')}</div>

  /** 左栏：顶部「本地」+ 分隔线 + 远程主机。 */
  const tree = (
    <nav className="dshws-mem-tree" aria-label={t('plugins.treeTitle')}>
      <button
        type="button"
        className="dshws-mem-node"
        data-active={showLocal}
        onClick={() => setActive(LOCAL_KEY)}
        title={t('plugins.localHint')}
      >
        <span className="dshws-mem-node-label">{t('plugins.local')}</span>
      </button>
      <div className="dshws-plugins-divider" role="separator" />
      <div className="dshws-mem-tree-title">{t('plugins.treeTitle')}</div>
      {hosts.length === 0 ? (
        <div className="dshws-mem-hint">{t('plugins.treeEmpty')}</div>
      ) : (
        hosts.map((entry) => (
          <button
            key={entry.hostKey}
            type="button"
            className="dshws-mem-node"
            data-active={entry.hostKey === hostKey && !showLocal}
            title={entry.titles.join('、')}
            onClick={() => setActive(entry.hostKey)}
          >
            <span className="dshws-mem-node-label">{entry.hostKey}</span>
            {entry.workspaces > 1 ? <span className="dshws-mem-panel-count">{entry.workspaces}</span> : null}
          </button>
        ))
      )}
    </nav>
  )

  /** 本地插件面板：每行「本地启用」+「自动同步」两个开关（不提供卸载）。 */
  const localRows = local?.rows ?? []
  const localPane = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
      <section className="dshws-mem-hero">
        <div className="dshws-mem-hero-main">
          <div className="dshws-mem-hero-text">
            <div className="dshws-mem-hero-title">{t('plugins.local')}</div>
            <div className="dshws-mem-hero-sub">{t('plugins.localSub')}</div>
          </div>
        </div>
        <div className="dshws-mem-toolbar">
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void loadLocal()}>
            {t('plugins.refresh')}
          </Button>
        </div>
      </section>

      {local !== null && !local.available ? (
        <section className="dshws-mem-hero">
          <div className="dshws-mem-hero-text">
            <div className="dshws-mem-hero-title">{t('plugins.localUnavailable')}</div>
            <div className="dshws-mem-hero-sub">{t('plugins.localUnavailableHint')}</div>
          </div>
        </section>
      ) : null}

      <section className="dshws-mem-settings">
        <div className="dshws-mem-hero-title">{t('plugins.localSection')}</div>
        <div className="dshws-mem-hint">{t('plugins.localSectionHint')}</div>
        {local !== null && localRows.length === 0 ? (
          <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
            {t('plugins.empty')}
          </div>
        ) : (
          <div className="dshws-plugins-list" style={{ marginTop: 10 }}>
            {localRows.map((row) => {
              const title = textOf(row.title)
              const description = textOf(row.description)
              // 本插件自身由宿主强制保护：整行置灰，只展示不可改，避免用户以为能关掉。
              const locked = row.readOnlyReason !== undefined
              return (
                <div
                  key={row.entryId}
                  className="dshws-plugins-item"
                  data-disabled={!row.enabled}
                  data-locked={locked}
                >
                  <div className="dshws-plugins-meta">
                    <div className="dshws-plugins-name">
                      {title ?? row.name}
                      {!row.enabled ? <span className="dshws-plugins-badge">{t('plugins.state.disabled')}</span> : null}
                      {locked ? <span className="dshws-plugins-badge">{t('plugins.required')}</span> : null}
                    </div>
                    {description !== undefined ? <div className="dshws-plugins-desc">{description}</div> : null}
                    {title !== undefined && title !== row.name ? <div className="dshws-plugins-desc dshws-mono">{row.name}</div> : null}
                    {locked ? <div className="dshws-plugins-desc">{t('plugins.requiredHint')}</div> : null}
                  </div>
                  <div className="dshws-plugins-actions">
                    <label className="dshws-plugins-switch">
                      <span className="dshws-plugins-switch-label">{t('plugins.localEnable')}</span>
                      <Switch
                        checked={row.enabled}
                        label={`${row.name} ${t('plugins.localEnable')}`}
                        disabled={busy !== null || locked}
                        {...(locked ? { title: t('plugins.requiredHint') } : {})}
                        onChange={(next) => void setEnabled(row, next)}
                      />
                    </label>
                    <label className="dshws-plugins-switch">
                      <span className="dshws-plugins-switch-label">{t('plugins.localSync')}</span>
                      <Switch
                        checked={row.sync}
                        label={`${row.name} ${t('plugins.localSync')}`}
                        disabled={busy !== null || !row.syncable}
                        {...(row.syncable ? {} : { title: t('plugins.notSyncable') })}
                        onChange={(next) => void setAutoSync(row, next)}
                      />
                    </label>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )

  /** 远程主机面板：只列远端实际已安装的插件，每行「启用」+「卸载」。 */
  const counts = hostCounts(view?.rows ?? [])
  const hostPane =
    selected === undefined ? null : (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
        <section className="dshws-mem-hero">
          <div className="dshws-mem-hero-text">
            <div className="dshws-mem-hero-title">{selected.hostKey}</div>
            <div className="dshws-mem-hero-sub">
              {t('plugins.hostWorkspaces').replace('{count}', String(selected.workspaces))}
              {' · '}
              {status === undefined ? t('rs.phase.idle') : t(`rs.phase.${status.phase}` as const)}
              {status?.localPort !== undefined && status.remotePort !== undefined
                ? ` · ${t('rs.status.ports').replace('{local}', String(status.localPort)).replace('{remote}', String(status.remotePort))}`
                : ''}
            </div>
            <div className="dshws-mem-hero-sub">
              {t('plugins.hostSummary')
                .replace('{total}', String(counts.total))
                .replace('{enabled}', String(counts.enabled))
                .replace('{disabled}', String(counts.disabled))}
            </div>
          </div>
          <div className="dshws-mem-toolbar">
            <Button size="sm" disabled={busy !== null} onClick={() => void syncNow()}>
              {busy === 'install' ? t('plugins.syncing') : t('plugins.syncNow')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void load(hostKey)}>
              {t('plugins.refresh')}
            </Button>
          </div>
        </section>

        {syncing ? (
          <section className="dshws-mem-hero" data-tone="progress">
            <div className="dshws-mem-hero-text">
              <div className="dshws-mem-hero-title">{t('plugins.syncProgressTitle')}</div>
              <div className="dshws-mem-hero-sub dshws-mono">{syncStep ?? t('plugins.syncing')}</div>
            </div>
          </section>
        ) : null}

        {syncError !== null ? (
          <section className="dshws-mem-hero" data-tone="error">
            <div className="dshws-mem-hero-text">
              <div className="dshws-mem-hero-title">{t('plugins.syncFailedTitle')}</div>
              <div className="dshws-mem-hero-sub">{syncError}</div>
            </div>
            <div className="dshws-mem-toolbar">
              <Button size="sm" variant="ghost" onClick={() => setSyncError(null)}>
                {t('plugins.dismiss')}
              </Button>
            </div>
          </section>
        ) : null}

        {view !== null && !view.reachable ? (
          <section className="dshws-mem-hero">
            <div className="dshws-mem-hero-text">
              <div className="dshws-mem-hero-title">{t('plugins.notReachable')}</div>
              <div className="dshws-mem-hero-sub">{view.unreachableReason ?? t('plugins.notReachableHint')}</div>
            </div>
          </section>
        ) : null}

        <section className="dshws-mem-settings">
          <div className="dshws-mem-hero-title">{t('plugins.section.installed')}</div>
          <div className="dshws-mem-hint">{t('plugins.section.installedHint')}</div>
          {view !== null && view.rows.length === 0 ? (
            <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
              {t('plugins.hostEmpty')}
            </div>
          ) : (
            <div className="dshws-plugins-list" style={{ marginTop: 10 }}>
              {(view?.rows ?? []).map((row) => {
                const title = textOf(row.title)
                const description = textOf(row.description)
                const confirming = confirmRemove === row.name
                return (
                  <div key={row.name} className="dshws-plugins-item" data-disabled={!row.enabled}>
                    <div className="dshws-plugins-meta">
                      <div className="dshws-plugins-name">
                        {title ?? row.name}
                        {row.autoSync ? <span className="dshws-plugins-badge">{t('plugins.autoSyncBadge')}</span> : null}
                      </div>
                      {description !== undefined ? <div className="dshws-plugins-desc">{description}</div> : null}
                      <div className="dshws-plugins-desc dshws-mono">
                        {row.name}
                        {row.version === undefined ? '' : ` · ${row.version}`}
                      </div>
                      {confirming ? <div className="dshws-plugins-desc">{t('plugins.removeConfirm').replace('{name}', row.name)}</div> : null}
                    </div>
                    <div className="dshws-plugins-actions">
                      <label className="dshws-plugins-switch">
                        <span className="dshws-plugins-switch-label">{t('plugins.remoteEnable')}</span>
                        <Switch
                          checked={row.enabled}
                          label={`${row.name} ${t('plugins.remoteEnable')}`}
                          disabled={busy !== null || !canToggle(row)}
                          {...(row.toggleBlockedReason === undefined ? {} : { title: row.toggleBlockedReason })}
                          onChange={(next) => void toggleRemote(row, next)}
                        />
                      </label>
                      {confirming ? (
                        <>
                          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmRemove(null)}>
                            {t('plugins.cancel')}
                          </Button>
                          <Button size="sm" disabled={busy !== null} onClick={() => void removeRemote(row)}>
                            {t('plugins.removeConfirmYes')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null || !canRemove(row)}
                          {...(row.uninstallBlockedReason === undefined ? {} : { title: row.uninstallBlockedReason })}
                          onClick={() => setConfirmRemove(row.name)}
                        >
                          {t('plugins.remove')}
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {view !== null && view.pending.length > 0 ? (
            <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
              {t('plugins.hostPending').replace('{names}', view.pending.join('、'))}
            </div>
          ) : null}
          <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
            {t('plugins.syncOnlyAuto')}
          </div>
        </section>
      </div>
    )

  return (
    <div className="dshws-mem-page">
      <section className="dshws-mem-hero">
        <div className="dshws-mem-hero-main">
          <div className="dshws-mem-hero-text">
            <div className="dshws-mem-hero-title">{t('plugins.hero')}</div>
            <div className="dshws-mem-hero-sub">{t('plugins.heroSub')}</div>
          </div>
        </div>
      </section>

      <div className="dshws-mem-split">
        {tree}
        {showLocal || selected === undefined ? localPane : hostPane}
      </div>
    </div>
  )
}
