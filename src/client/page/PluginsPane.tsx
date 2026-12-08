/*
 * @Description: 「插件」标签页 —— 按远程主机管理插件同步清单
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/PluginsPane.tsx
 *
 * 对齐 VS Code Remote-SSH 的分层心智模型：**插件是主机级的**。
 *
 * 一台远程主机只跑一个远端 DSH 进程、只装一份插件，所以这里的左侧列表是「远程主机」
 * （如 `root@10.7.30.150:32093`），右侧只维护该主机的同步清单与增量同步。
 * 工作区级插件开关的数据结构（`disabledPlugins`）保留在绑定里，但界面不开放入口 ——
 * 同一主机的多个工作区共享同一个进程，按工作区屏蔽插件在现有 DSH 加载模型下不可靠：
 * 插件在进程启动时就已注册，工作区级屏蔽只能做到「本地不转发这些工具」，
 * 而用户看到的会是「工具莫名消失」。所以开关只在主机维度提供。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemotePluginsView, RemoteServerStatusView } from '../../wire/remote-server.js'
import type { RemoteWorkspaceView } from '../../wire/dto.js'
import { groupHosts, isChecked, localOnlyReasonOf, setAllPlugins, toggleExclude, togglePlugin, whitelistState } from '../workspace/plugin-view.js'

export interface PluginsPaneProps {
  t: Translate
  call: WorkspaceApi['call']
  notify(text: string): void
  onError(error: unknown): void
}

export function PluginsPane(props: PluginsPaneProps) {
  const { t, call } = props
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceView[]>([])
  const [statuses, setStatuses] = useState<RemoteServerStatusView[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [view, setView] = useState<RemotePluginsView | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  /** 同步期间的实时进度文案（轮询 status 得到）；null = 未在同步。 */
  const [syncStep, setSyncStep] = useState<string | null>(null)
  /** 同步失败原因：留在页面顶部，直到用户下次点同步或手动关闭。 */
  const [syncError, setSyncError] = useState<string | null>(null)

  // 主机列表由「Server 模式工作区」归并而来：同一 hostKey 只出现一次。
  const hosts = useMemo(() => groupHosts(workspaces), [workspaces])

  const refreshList = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([
        call('remoteWorkspaces', {}),
        call('remoteServer', { op: 'status' })
      ])
      setWorkspaces(list.workspaces)
      setStatuses(status.statuses)
      setActive((current) => {
        if (current !== null) return current
        const first = list.workspaces.find((workspace) => workspace.server?.enabled === true)
        return first?.server?.hostKey ?? null
      })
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

  const selected = hosts.find((entry) => entry.hostKey === active) ?? hosts[0]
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

  useEffect(() => {
    void load(hostKey)
  }, [hostKey, load])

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

  const available = view?.available ?? []
  // 用「生效清单」而不是原始 syncPlugins：主机未定制白名单时，生效清单 = 全量减全局排除。
  const checkedList = view?.effectiveSyncPlugins
  const state = whitelistState(checkedList, available)
  /** 该插件是否在全局「默认不同步」清单里。 */
  const globallyExcluded = (name: string): boolean => (view?.defaultExcludeSyncPlugins ?? []).includes(name)

  /** 写主机级白名单（null = 恢复跟随全局默认）。 */
  const saveWhitelist = async (plugins: string[] | null) => {
    if (hostKey === undefined) return
    setBusy('sync')
    try {
      await call('remoteServer', { op: 'sync-plugins-config', hostKey, plugins })
      // 同主机所有工作区都变了，重新拉一次列表 + 视图。
      await refreshList()
      await load(hostKey)
      props.notify(t('plugins.saved'))
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(null)
    }
  }

  /** 写全局「新主机默认同步清单」（快捷操作：把某个插件加入 / 移出全局默认）。 */
  const saveGlobalExclude = async (next: string[]) => {
    setBusy('global')
    try {
      await call('setDefaultExcludeSyncPlugins', { plugins: next })
      await load(hostKey)
      props.notify(t('plugins.saved'))
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(null)
    }
  }

  /** 触发一次远端插件安装（只装白名单内的）。 */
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

  if (hosts.length === 0) {
    return (
      <div className="dshws-mem-page">
        <section className="dshws-mem-hero">
          <div className="dshws-mem-hero-text">
            <div className="dshws-mem-hero-title">{t('plugins.title')}</div>
            <div className="dshws-mem-hero-sub">{t('plugins.treeEmpty')}</div>
          </div>
        </section>
      </div>
    )
  }

  const stateLabel = state === 'all' ? t('plugins.state.all') : state === 'none' ? t('plugins.state.none') : t('plugins.state.partial')
  const phaseLabel = status === undefined ? t('rs.phase.idle') : t(`rs.phase.${status.phase}` as const)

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
        <nav className="dshws-mem-tree" aria-label={t('plugins.treeTitle')}>
          <div className="dshws-mem-tree-title">{t('plugins.treeTitle')}</div>
          {hosts.map((entry) => (
            <button
              key={entry.hostKey}
              type="button"
              className="dshws-mem-node"
              data-active={entry.hostKey === hostKey}
              title={entry.titles.join('、')}
              onClick={() => setActive(entry.hostKey)}
            >
              <span className="dshws-mem-node-label">{entry.hostKey}</span>
              {entry.workspaces > 1 ? <span className="dshws-mem-panel-count">{entry.workspaces}</span> : null}
            </button>
          ))}
        </nav>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <section className="dshws-mem-hero">
            <div className="dshws-mem-hero-text">
              <div className="dshws-mem-hero-title">{selected?.hostKey}</div>
              <div className="dshws-mem-hero-sub">
                {t('plugins.hostWorkspaces').replace('{count}', String(selected?.workspaces ?? 0))}
                {' · '}
                {phaseLabel}
                {status?.localPort !== undefined && status.remotePort !== undefined
                  ? ` · ${t('rs.status.ports').replace('{local}', String(status.localPort)).replace('{remote}', String(status.remotePort))}`
                  : ''}
              </div>
              <div className="dshws-mem-hero-sub">{stateLabel}</div>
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
                <div className="dshws-mem-hero-sub">{t('plugins.notReachableHint')}</div>
              </div>
            </section>
          ) : null}

          <section className="dshws-mem-settings">
            <div className="dshws-mem-hero-title">{t('plugins.section.sync')}</div>
            <div className="dshws-mem-hint">
              {view?.syncPlugins !== undefined ? t('plugins.section.syncHintCustom') : t('plugins.section.syncHint')}
            </div>
            <div className="dshws-mem-toolbar" style={{ marginTop: 8 }}>
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void saveWhitelist(setAllPlugins(available, true))}>
                {t('plugins.all')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void saveWhitelist(setAllPlugins(available, false))}>
                {t('plugins.none')}
              </Button>
              {view?.syncPlugins !== undefined ? (
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void saveWhitelist(null)}>
                  {t('plugins.followDefault')}
                </Button>
              ) : null}
            </div>
            {available.length === 0 ? (
              <div className="dshws-mem-hint">{t('plugins.empty')}</div>
            ) : (
              <div className="dshws-plugins-list">
                {available.map((name) => {
                  const reason = localOnlyReasonOf(view ?? undefined, name)
                  const excluded = globallyExcluded(name)
                  const custom = view?.syncPlugins !== undefined
                  return (
                    <div key={name} className="dshws-plugins-item">
                      <div className="dshws-plugins-meta">
                        <div className="dshws-plugins-name">{name}</div>
                        {reason !== undefined ? (
                          <div className="dshws-plugins-desc">
                            {t('plugins.localOnly')}：{reason}
                          </div>
                        ) : null}
                      </div>
                      <div className="dshws-plugins-actions">
                        <button
                          type="button"
                          className="dshws-plugins-pill"
                          data-active={excluded}
                          disabled={busy !== null}
                          title={custom ? t('plugins.globalExcludeShadowed') : undefined}
                          onClick={() =>
                            void saveGlobalExclude(toggleExclude(view?.defaultExcludeSyncPlugins ?? [], name, !excluded))
                          }
                        >
                          {excluded ? t('plugins.inGlobalExclude') : t('plugins.addGlobalExclude')}
                        </button>
                        <Switch
                          checked={isChecked(checkedList, name)}
                          label={name}
                          disabled={busy !== null}
                          onChange={(next) => void saveWhitelist(togglePlugin(checkedList, available, name, next))}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
              {t('plugins.applyHint')}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
