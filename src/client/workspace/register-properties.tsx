/*
 * @Description: 原生工作区「属性」—— 三点菜单加一项，弹窗只描述被点的这一个工作区
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/register-properties.tsx
 *
 * DSH 原生工作区行的菜单由 contextMenus 服务声明（target 'workspace'，值含 workspaceId / path /
 * displayTitle），宿主原本只有「重命名」「删除」。这里注册一项「属性」。
 *
 * 懒加载：点开菜单项才去读数据（宿主注册表 + 插件绑定表各查一条），读完就渲染。
 * 没有缓存、没有监听、没有后台任务 —— 低频操作每次现取。
 */
import { useEffect, useState } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from '../locale.js'
import type { ClientContext, Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import type { RemoteWorkspaceView } from '../../wire/dto.js'

interface WorkspaceTarget {
  workspaceId?: string
  path?: string
  displayTitle?: string
}

/** 宿主 contextMenus 服务里本插件用到的部分。 */
interface ContextMenusLike {
  register?(input: {
    id: string
    target: string
    order: number
    resolve(target: WorkspaceTarget | undefined): Array<{
      id: string
      label: string
      separatorBefore?: boolean
      run?: () => void
    }>
  }): () => void
}

/**
 * 浏览器端的工作区服务（ctx.get('workspaces')，与「添加工作区」用的是同一个）。
 *
 * 注意不能用宿主端的 workspaceRegistry —— 那是 cordis 宿主服务，浏览器里不存在，
 * 取到的永远是 undefined，创建时间就会一直显示「未记录」。
 * WorkspaceView 字段：workspaceId / path / title / sessionIds / createdAt / updatedAt。
 */
interface WorkspacesLike {
  list: {
    getSnapshot(): {
      items: Array<{ workspaceId: string; path: string; title: string; createdAt: string; updatedAt: string; sessionIds: readonly string[] }>
    }
  }
}

/** 打开属性时现读到的一条数据。 */
export interface WorkspaceFacts {
  title: string
  path: string
  createdAt: string
  /** 该路径在插件绑定表里的记录；本机工作区为 undefined。 */
  remote: RemoteWorkspaceView | undefined
  /** 所属主机（user@host:port），本机工作区或主机已删除时为 undefined。 */
  hostKey: string | undefined
  /** 归属的会话数。 */
  sessionCount: number
  /** 最后一次变更时间（ISO），工作区服务给的 updatedAt。 */
  updatedAt: string
  /** 连接模式（仅远程）。 */
  mode: string | undefined
  /** 端口映射（仅远程且已分配）。 */
  ports: { local: number; remote: number } | undefined
  /** 是否开启插件自动同步（仅远程）。 */
  autoSyncPlugins: boolean | undefined
}

/** 时间戳 → 本地可读写法（YYYY-MM-DD HH:mm），解析失败原样返回。 */
function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function Row(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="dshws-props-row">
      <span className="dshws-props-label">{props.label}</span>
      <span className="dshws-props-value">{props.children}</span>
    </div>
  )
}

/** 弹窗内容：只有被点的那一个工作区。 */
function PropertiesBody(props: { t: Translate; facts: WorkspaceFacts }) {
  const { t, facts } = props
  const modeLabel =
    facts.mode === undefined
      ? undefined
      : facts.mode === 'full-proxy'
        ? t('props.mode.fullProxy')
        : facts.mode === 'tool-offload'
          ? t('props.mode.toolOffload')
          : t('props.mode.agentless')
  return (
    <div className="dshws-props">
      <section className="dshws-props-section">
        <Row label={t('props.name')}>{facts.title}</Row>
        <Row label={t('props.path.local')}>
          <span className="dshws-mono dshws-props-path" title={facts.path}>
            {facts.path}
          </span>
        </Row>
        <Row label={t('wp.sessions')}>{t('wp.sessionsValue', { count: String(facts.sessionCount) })}</Row>
        <Row label={t('props.createdAt')}>
          {facts.createdAt === '' ? (
            <span className="dshws-props-muted">{t('wp.createdUnknown')}</span>
          ) : (
            <span title={facts.createdAt}>{formatTime(facts.createdAt)}</span>
          )}
        </Row>
        <Row label={t('wp.updatedAt')}>
          {facts.updatedAt === '' ? <span className="dshws-props-muted">{t('wp.unknown')}</span> : formatTime(facts.updatedAt)}
        </Row>
      </section>
      {facts.remote === undefined ? null : (
        <section className="dshws-props-section">
          <h4 className="dshws-props-title">{t('wp.section.remote')}</h4>
          <Row label={t('props.path.remote')}>
            <span className="dshws-mono dshws-props-path" title={facts.remote.remotePath}>
              {facts.remote.remotePath}
            </span>
          </Row>
          <Row label={t('props.host')}>
            {facts.hostKey === undefined ? (
              <span className="dshws-props-muted">{t('wp.hostUnknown')}</span>
            ) : (
              <span className="dshws-mono">{facts.hostKey}</span>
            )}
          </Row>
          <Row label={t('props.section.mode')}>{modeLabel ?? t('wp.unknown')}</Row>
          <Row label={t('props.ports')}>
            {facts.ports === undefined ? (
              <span className="dshws-props-muted">{t('props.portsUnknown')}</span>
            ) : (
              <span className="dshws-mono">
                {t('props.portsValue', { local: String(facts.ports.local), remote: String(facts.ports.remote) })}
              </span>
            )}
          </Row>
          <Row label={t('props.plugins')}>
            {facts.autoSyncPlugins === undefined ? (
              <span className="dshws-props-muted">{t('props.pluginsEmpty')}</span>
            ) : facts.autoSyncPlugins ? (
              t('wp.autoSyncOn')
            ) : (
              t('wp.autoSyncOff')
            )}
          </Row>
        </section>
      )}
    </div>
  )
}

/** 弹窗数据的唯一存放处：菜单点开时写入，关闭时清空。 */
interface OverlayStore {
  get(): WorkspaceFacts | null
  set(facts: WorkspaceFacts | null): void
  subscribe(listener: () => void): () => void
}

function createOverlayStore(): { store: OverlayStore; push(facts: WorkspaceFacts): void } {
  let facts: WorkspaceFacts | null = null
  const listeners = new Set<() => void>()
  const set = (next: WorkspaceFacts | null): void => {
    facts = next
    for (const listener of listeners) listener()
  }
  return {
    store: {
      get: () => facts,
      set,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    push: (next) => set(next)
  }
}

/** overlay 组件：菜单点开后才拿到数据，关闭即清空。 */
export function WorkspacePropertiesOverlay(props: { t: Translate; store: OverlayStore }) {
  const { t, store } = props
  const [facts, setFacts] = useState<WorkspaceFacts | null>(store.get)
  useEffect(() => store.subscribe(() => setFacts(store.get())), [store])
  return (
    <Modal open={facts !== null} onClose={() => store.set(null)} title={t('wp.title')} closeLabel={t('props.close')}>
      {facts === null ? null : <PropertiesBody t={t} facts={facts} />}
    </Modal>
  )
}

/** 现读一条：工作区服务取名称 / 路径 / 创建时间，插件绑定表补远端路径与主机。 */
async function readWorkspace(api: WorkspaceApi, workspaces: WorkspacesLike | undefined, target: WorkspaceTarget): Promise<WorkspaceFacts> {
  const hit = workspaces
    ?.list.getSnapshot()
    .items.find((w) => w.workspaceId === target.workspaceId || (target.path !== undefined && w.path === target.path))
  const path = hit?.path ?? target.path ?? ''
  const remote = await api
    .call('remoteWorkspaces', {})
    .then((r) => r.workspaces.find((w) => w.localPath === path))
    .catch(() => undefined)
  // 主机名现取：state 里就有，不为这个再加接口。
  const hosts = remote === undefined ? [] : await api.call('state', {}).then((s) => s.hosts).catch(() => [])
  const host = remote === undefined ? undefined : hosts.find((h) => h.id === remote.hostId)
  return {
    title: hit?.title ?? target.displayTitle ?? '',
    path,
    createdAt: hit?.createdAt ?? '',
    remote,
    hostKey: host === undefined ? undefined : `${host.username ?? 'root'}@${host.hostname}:${host.port}`,
    sessionCount: hit?.sessionIds.length ?? 0,
    updatedAt: hit?.updatedAt ?? '',
    mode: remote === undefined ? undefined : remote.server === undefined || !remote.server.enabled ? 'agentless' : remote.server.submode,
    ports:
      remote?.server?.localPort === undefined || remote.server.remotePort === undefined
        ? undefined
        : { local: remote.server.localPort, remote: remote.server.remotePort },
    autoSyncPlugins: remote?.server?.autoSyncPlugins
  }
}

/**
 * 装配：注册菜单项 + 弹窗（挂在 shell.overlay），返回撤销函数。
 * 数据只在菜单点开时读一次写进 store —— 这就是全部「懒加载」，没有缓存与监听。
 */
export function mountWorkspaceProperties(
  ctx: ClientContext,
  t: Translate,
  api: WorkspaceApi,
  log: (message: string, error?: unknown) => void
): () => void {
  const overlay = createOverlayStore()
  const offMenu = registerWorkspaceProperties(ctx, t, api, overlay.push, log)
  const offOverlay = ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'dsh-workspace-properties',
        locale: NS,
        inject: () => ({ t, store: overlay.store })
      },
      WorkspacePropertiesOverlay as never
    )
  )
  return () => {
    offMenu()
    offOverlay()
  }
}

/** 注册「属性」菜单项。宿主没有 contextMenus 服务（旧版）时是空操作。 */
function registerWorkspaceProperties(
  ctx: ClientContext,
  t: Translate,
  api: WorkspaceApi,
  onOpen: (facts: WorkspaceFacts) => void,
  log: (message: string, error?: unknown) => void
): () => void {
  const menus = ctx.get('contextMenus') as ContextMenusLike | undefined
  if (typeof menus?.register !== 'function') return () => undefined
  return menus.register({
    id: 'dshws-workspace-properties',
    target: 'workspace',
    order: 200,
    resolve: (target) => {
      if (target === undefined) return []
      return [
        {
          id: 'properties',
          label: t('host.properties'),
          run: () => {
            const workspaces = ctx.get('workspaces') as WorkspacesLike | undefined
            void readWorkspace(api, workspaces, target)
              .then(onOpen)
              .catch((error: unknown) => log('读取工作区属性失败', error))
          }
        }
      ]
    }
  })
}
