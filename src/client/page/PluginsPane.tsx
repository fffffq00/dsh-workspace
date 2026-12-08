/*
 * @Description: 「插件」标签页 —— 主机按需同步白名单 + 工作区插件启用开关
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/PluginsPane.tsx
 *
 * 布局对齐「记忆」标签页：左侧工作区树，右侧分区卡片。
 *
 * 两层的职责严格分开：
 *   - 上半部分写**主机级**白名单（`sync-plugins-config`）：决定远端装哪些插件。
 *   - 下半部分写**工作区级**禁用列表（`workspace-plugins`）：决定本地注册哪些远端工具。
 * 远端进程完全不知道工作区开关，所以切换开关即时生效、不需要重启。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemotePluginsView, RemoteServerStatusView } from '../../wire/remote-server.js'
import type { RemoteWorkspaceView } from '../../wire/dto.js'
import { isChecked, localOnlyReasonOf, setAllPlugins, splitGroups, toggleDisabled, toggleExclude, togglePlugin, whitelistState } from '../workspace/plugin-view.js'

export interface PluginsPaneProps {
  t: Translate
  call: WorkspaceApi['call']
  notify(text: string): void
  onError(error: unknown): void
}

export function PluginsPane(props: PluginsPaneProps) {
  const { t, call } = props
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceView[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [view, setView] = useState<RemotePluginsView | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  /** 同步期间的实时进度文案（轮询 status 得到）；null = 未在同步。 */
  const [syncStep, setSyncStep] = useState<string | null>(null)
  /** 同步失败原因：留在页面顶部，直到用户下次点同步或手动关闭。 */
  const [syncError, setSyncError] = useState<string | null>(null)

  // 只关心 Server 模式工作区：agentless 工作区没有插件可谈。
  const serverWorkspaces = useMemo(
    () => workspaces.filter((workspace) => workspace.server?.enabled === true),
    [workspaces]
  )

  const refreshList = useCallback(async () => {
    try {
      const result = await call('remoteWorkspaces', {})
      setWorkspaces(result.workspaces)
      setActive((current) => {
        if (current !== null) return current
        const first = result.workspaces.find((workspace) => workspace.server?.enabled === true)
        return first?.localPath ?? null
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

  const selected = serverWorkspaces.find((workspace) => workspace.localPath === active) ?? serverWorkspaces[0]

  const load = useCallback(
    async (workspace: RemoteWorkspaceView | undefined) => {
      const hostKey = workspace?.server?.hostKey
      if (workspace === undefined || hostKey === undefined) {
        setView(null)
        return
      }
      try {
        const result = await call('remoteServer', { op: 'plugin-tools', hostKey, localPath: workspace.localPath })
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
    void load(selected)
  }, [selected, load])

  const hostKey = selected?.server?.hostKey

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
        const status: RemoteServerStatusView | undefined = result.statuses.find((item) => item.hostKey === hostKey)
        if (status === undefined) return
        if (status.step !== undefined && status.step !== '') setSyncStep(status.step)
        else if (status.phase === 'ready') setSyncStep(null)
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
  const split = splitGroups(view?.groups ?? [])
  const disabled = view?.disabledPlugins ?? []
  /** 该插件是否在全局「默认不同步」清单里。 */
  const globallyExcluded = (name: string): boolean => (view?.defaultExcludeSyncPlugins ?? []).includes(name)

  /** 写主机级白名单（null = 恢复全量）。 */
  const saveWhitelist = async (plugins: string[] | null) => {
    if (hostKey === undefined || selected === undefined) return
    setBusy('sync')
    try {
      await call('remoteServer', { op: 'sync-plugins-config', hostKey, plugins })
      // 同主机所有工作区都变了，重新拉一次列表 + 视图。
      await refreshList()
      await load(selected)
      props.notify(t('plugins.saved'))
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(null)
    }
  }

  /** 写工作区级禁用列表。 */
  const saveDisabled = async (next: string[]) => {
    if (selected === undefined) return
    setBusy('enable')
    // 乐观更新：开关必须立刻响应，失败再回滚。
    setView((current) => (current === null ? current : { ...current, disabledPlugins: next }))
    try {
      await call('remoteServer', { op: 'workspace-plugins', localPath: selected.localPath, disabled: next })
      await load(selected)
    } catch (error) {
      props.onError(error)
      await load(selected)
    } finally {
      setBusy(null)
    }
  }

  /** 写全局「默认不同步」清单（快捷操作：把某个插件加入 / 移出全局排除）。 */
  const saveGlobalExclude = async (next: string[]) => {
    setBusy('global')
    try {
      await call('setDefaultExcludeSyncPlugins', { plugins: next })
      await load(selected)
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
      await load(selected)
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error))
      props.onError(error)
      // 失败也刷新一次：服务端已尽力把隧道拉回来，界面要反映真实状态。
      await load(selected)
    } finally {
      setSyncStep(null)
      setBusy(null)
    }
  }

  if (loading) return <div className="dshws-mem-page">{t('plugins.loading')}</div>

  if (serverWorkspaces.length === 0) {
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
          {serverWorkspaces.map((workspace) => (
            <button
              key={workspace.localPath}
              type="button"
              className="dshws-mem-node"
              data-active={workspace.localPath === selected?.localPath}
              title={workspace.remotePath}
              onClick={() => setActive(workspace.localPath)}
            >
              <span className="dshws-mem-node-label">{workspace.title}</span>
              {(workspace.server?.disabledPlugins?.length ?? 0) > 0 ? (
                <span className="dshws-mem-panel-count">{workspace.server?.disabledPlugins?.length}</span>
              ) : null}
            </button>
          ))}
        </nav>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <section className="dshws-mem-hero">
            <div className="dshws-mem-hero-text">
              <div className="dshws-mem-hero-title">{selected?.title}</div>
              <div className="dshws-mem-hero-sub">{selected?.remotePath}</div>
              <div className="dshws-mem-hero-sub">
                {t('plugins.host')}：{hostKey ?? '—'} · {stateLabel}
              </div>
            </div>
            <div className="dshws-mem-toolbar">
              <Button size="sm" disabled={busy !== null} onClick={() => void syncNow()}>
                {busy === 'install' ? t('plugins.syncing') : t('plugins.syncNow')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void load(selected)}>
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
          </section>

          <section className="dshws-mem-settings">
            <div className="dshws-mem-hero-title">{t('plugins.section.enable')}</div>
            <div className="dshws-mem-hint">{t('plugins.section.enableHint')}</div>
            {split.plugins.length === 0 ? (
              <div className="dshws-mem-hint">{t('plugins.toolsNone')}</div>
            ) : (
              <div className="dshws-plugins-list">
                {split.plugins.map((group) => (
                  <div key={group.pluginName} className="dshws-plugins-item">
                    <div className="dshws-plugins-meta">
                      <div className="dshws-plugins-name">{group.pluginName}</div>
                      <div className="dshws-plugins-desc">
                        {t('plugins.tools').replace('{count}', String(group.tools.length))} · {group.tools.join(', ')}
                      </div>
                    </div>
                    <div className="dshws-plugins-actions">
                      <Switch
                        checked={!disabled.includes(group.pluginName)}
                        label={group.pluginName}
                        disabled={busy !== null}
                        onChange={(next) => void saveDisabled(toggleDisabled(disabled, group.pluginName, next))}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            {split.unknown !== undefined ? (
              <>
                <div className="dshws-mem-hero-title" style={{ marginTop: 12 }}>
                  {t('plugins.section.unknown')}
                </div>
                <div className="dshws-mem-hint">{t('plugins.section.unknownHint')}</div>
                <div className="dshws-mem-hint">
                  {t('plugins.tools').replace('{count}', String(split.unknown.tools.length))} · {split.unknown.tools.join(', ')}
                </div>
              </>
            ) : null}
            <div className="dshws-mem-hint" style={{ marginTop: 10 }}>
              {t('plugins.applyHint')}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
