/*
 * @Description: 向 DSH 原生右侧栏注册远程工作区的三种标签
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/register.tsx
 *
 * - dsh-workspace:remote-file：文件查看器。pattern 为 'dsh-resource://dshws/**'（本插件唯一的资源地址格式，见 src/wire/path-uri.ts），
 *   canOpen 用 parsePathUri 判断：URI 里的 hostKey 与绝对路径都已是宿主给的终值，浏览器不再解析工作区。
 * - dsh-workspace:remote-files：远程文件树（页面标签，出现在右侧栏引导列表）。
 * - dsh-workspace:ssh：SSH 终端（可开多个）。
 *
 * 右侧栏注册表是 DSH 0.1.7 的内部接口：每项单独 try，失败只记日志，不影响插件其他功能。
 * 注意等的是 sidebarRightTabs 服务而不是插槽声明：宿主先声明插槽、后提供服务（better-sidebar 踩过）。
 */
import { createElement } from 'react'
import { FitView } from './fit-height.js'
import type { ClientContext, Translate } from '../context.js'
import type { WorkspaceApi } from '../api.js'
import { WorkspaceRootsIndex } from '../workspace/roots-index.js'
import { rootsApiOf } from '../workspace/roots-api.js'
import { parsePathUri } from '../../wire/path-uri.js'
import { createBridgeRewrite, createResourceResolver, installOpenResourceBridge, type OpenResourceTarget, type ResolverApi } from './resource-resolver.js'
import { registerRemoteCopyPath } from './remote-copy-path.js'
import { RemoteFileTab } from './RemoteFileTab.js'
import type { SidebarTabInfo } from './remote-file-tab.js'
import { RemoteFilesTab } from './RemoteFilesTab.js'
import { SshTab } from './SshTab.js'
import { GitTab } from './GitTab.js'
import { CommitPopoverSideContext } from './CommitPopover.js'
import { installPresentActions } from './present-actions.js'
import { revealPlan } from '../workspace/tree-plan.js'
import { FILES_KIND, TAKEOVER_FILES_ID, filesTakeover, manageFilesTakeover, onFilesTakeoverToggle, type FilesRegistry } from './files-takeover.js'
import { getSidebarPrefs, subscribeSidebarPrefs } from '../sidebar-prefs.js'
import type { SidebarTabKey } from '../../wire/sidebar-prefs.js'
import { FILE_ID, FILES_ID, GIT_ID, SSH_ID, TASKS_KIND } from './kinds.js'
import { TasksTab } from '../tasks/TasksTab.js'
import { createTasksHost } from '../tasks/host.js'
import { installTasksAutoOpen } from '../tasks/auto-open.js'
import { createSidebarOpener, setWorkspaceOpener } from './open-in-sidebar.js'
import { registerOpenToolViews } from './OpenToolCard.js'
import { setSidebarHost } from './host-bridge.js'
import { turnCount, useAiChanges } from './ai-changes.js'
import { registerSidechat } from '../sidechat/register.js'
import { registerSshTabType, registerTerminalTakeover } from './terminal-takeover.js'
import { registerTabEnhance } from '../tabs/register.js'
import { copyText } from './ContextMenu.js'

interface TabRegistry {
  register(definition: {
    id: string
    kind: string
    multiple?: boolean
    patterns?: readonly string[]
    priority?: 'extension' | 'builtin' | 'fallback'
    canOpen?: (address: string) => boolean
    title: (address: string) => string
    guide?: ReadonlyArray<{ id: string; order: number; title: () => string; description?: () => string; icon?: (p: { size?: number }) => unknown }>
  }): () => void
  get?(kind: string): { id: string } | undefined
  subscribe?(listener: () => void): () => void
}

interface SidebarRight {
  openResource?(address: string, options?: { params?: unknown; revealIfOpened?: boolean }): void
  /** 按类型打开页面标签（宿主 sidebarRight.openTab），params 进入该标签的导航参数。 */
  openTab?(kind: string, options?: { params?: unknown; revealIfOpened?: boolean }): void
  /** 某会话已打开的标签（控制器方法，不在公开类型里，按结构探测）。 */
  tabsIn?(sessionId: string): ReadonlyArray<{ kind?: string }>
  /** 用户显式关闭某类标签前的回调（每个 kind 只能注册一个）。 */
  registerCloseHandler?(kind: string, handler: (sessionId: string, tab: unknown) => void): () => void
}

const CONV_FILES_ID = 'dsh-workspace-remote-files'
const CONV_GIT_ID = 'dsh-workspace-remote-git'

function Glyph(props: { size?: number; d: string }) {
  const size = typeof props.size === 'number' ? props.size : 16
  return createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
    createElement('path', { d: props.d, stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' })
  )
}
const FOLDER_ICON = (p: { size?: number }) => createElement(Glyph, { ...p, d: 'M2 4.5h4l1.5 1.5H14v6.5H2z M10.5 9.5l1.5 1.5 1.5-1.5' })
const SSH_ICON = (p: { size?: number }) => createElement(Glyph, { ...p, d: 'M2.5 3h11v10h-11z M4.5 6l2 2-2 2 M8 10.5h3' })
const TASKS_ICON = (p: { size?: number }) =>
  createElement(Glyph, { ...p, d: 'M3 4h2 M3 8h2 M3 12h2 M7 4h6 M7 8h6 M7 12h6' })
const GIT_ICON = (p: { size?: number }) =>
  createElement(Glyph, { ...p, d: 'M5 3v10 M5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M5 13.5a1.5 1.5 0 1 0 0-3 M11 7.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M11 7.5c0 2.5-6 1.5-6 4' })

function TabTitle(props: { useTabInfo(): SidebarTabInfo }) {
  return createElement('span', null, props.useTabInfo().tab.title)
}

/**
 * 「Git 仓库」标签标题：标题后带本轮 AI 改动文件数角标（与正文共用 aiChanges 轮询，见 ai-changes.ts）。
 * 标题插槽是会话作用域，sessionId / api 由注册时的 inject 提供；拿不到时退化为纯标题。
 */
function GitTabTitle(props: { useTabInfo(): SidebarTabInfo; api?: WorkspaceApi; sessionId?: string; t?: Translate }) {
  const title = props.useTabInfo().tab.title
  const state = useAiChanges(props.api as WorkspaceApi, props.api === undefined ? undefined : props.sessionId)
  const count = turnCount(state.data)
  if (count === 0) return createElement('span', null, title)
  return createElement(
    'span',
    { className: 'dshws-tab-title' },
    title,
    createElement('span', { className: 'dshws-tab-badge', title: props.t?.('git.ai.badge', { count }) }, String(count))
  )
}

export function registerRemoteSidebar(ctx: ClientContext, t: Translate, api: WorkspaceApi, log: (m: string, e?: unknown) => void): () => void {
  const c = ctx as unknown as ClientContext & {
    inject(
      deps: string[],
      cb: (sub: { get(name: string): unknown; effect(f: () => () => void, label?: string): unknown }) => void
    ): { dispose(): void } | (() => void)
  }
  // 宿主没有 inject（旧版 / 精简环境）：右侧栏接入整体跳过，其余功能不受影响。
  if (typeof c.inject !== 'function') {
    log('宿主不支持 ctx.inject，跳过右侧栏接入')
    return () => undefined
  }
  // 文件树的 @ 引用 / 系统打开要用宿主服务（见 host-bridge.ts）。
  setSidebarHost(ctx)
  // 工作区根只有一个来源：宿主 RPC workspaceRoots（浏览器不推导、不缓存工作区列表）。
  const roots = new WorkspaceRootsIndex(rootsApiOf(api))
  // 新建会话 / 新建工作区都会改变会话列表：借此重新向宿主要根（合并连续变化）。
  let timer: ReturnType<typeof setTimeout> | undefined
  let offSessions: (() => void) | undefined
  const watchSessions = (): void => {
    const sessions = ctx.get('sessions') as { list?: { subscribe(l: () => void): () => void } } | undefined
    if (offSessions !== undefined || sessions?.list === undefined) return
    offSessions = sessions.list.subscribe(() => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => void refreshRoots(), 500)
    })
  }
  watchSessions()

  const currentSessionId = (): string | undefined =>
    (ctx.get('uiSession') as { adapter?: { current?: CurrentSession } } | undefined)?.adapter?.current?.getSnapshot()?.key

  /** 会话列表变化时重新向宿主要根（当前显示的会话；已拉过的会话在用到时各自刷新）。 */
  const refreshRoots = async (): Promise<void> => {
    const current = currentSessionId()
    if (current === undefined) return
    await roots.refresh(current)
  }

  /** 资源 URI 原样交给宿主：宿主按 URI 认领查看器。 */
  const openResource = (uri: string): void => {
    const right = ctx.get('sidebarRight') as SidebarRight | undefined
    right?.openResource?.(uri, { revealIfOpened: true })
  }
  const hasKind = (kind: string): boolean => {
    const tabs = ctx.get('sidebarRightTabs') as TabRegistry | undefined
    if (tabs === undefined) return false
    // 旧宿主的注册表没有 get：无法判断时照常打开（未注册的 kind 宿主自己忽略）。
    return typeof tabs.get === 'function' ? tabs.get(kind) !== undefined : true
  }
  // 接管了 DSH「文件」侧栏时打开接管的那个标签，避免同时出现两个文件树。
  const filesKind = (): string => (filesTakeover.status().state === 'active' ? FILES_KIND : FILES_ID)
  // 查看器遇到文件夹地址时改开「文件管理」（见 folder-redirect.ts）：文件管理被偏好关闭（未注册）时返回 undefined，查看器改为提示。
  const folderFilesKind = (): string | undefined => {
    const kind = filesKind()
    return hasKind(kind) ? kind : undefined
  }
  // 旧宿主的标签没有 tab.actions（无法原位替换）时的退路：照常在当前会话打开「文件管理」。
  const openFilesTab = (kind: string, params: Record<string, unknown>): void => {
    ;(ctx.get('sidebarRight') as SidebarRight | undefined)?.openTab?.(kind, { params, revealIfOpened: true })
  }
  // 宿主聊天链接（dsh-resource://file/…）→ 本插件终值 URI：问宿主，前端不拼路径（见 resource-resolver.ts）。
  const resolver = createResourceResolver(api as unknown as ResolverApi)
  // 交付卡片 / 聊天正文的点击由宿主自己调 sidebarRight.openResource：在这一层把宿主地址换成终值 uri，
  // 否则会落到宿主的 workspace-files 查看器上（远端文件必然 workspace-file/not-found）。
  const NOOP = (): void => undefined
  let offOpenBridge: () => void = NOOP
  const attachOpenBridge = (get: (name: string) => unknown): boolean => {
    const right = get('sidebarRight') as (SidebarRight & OpenResourceTarget) | undefined
    if (right === undefined) return false
    if (offOpenBridge === NOOP) {
      offOpenBridge = installOpenResourceBridge(right, createBridgeRewrite(resolver), currentSessionId, (m, e) => log(m, e))
    }
    return true
  }
  const inject = (sessionId: string) => ({ t, api, roots, openResource, resolveAddress: (address: string) => resolver.resolve(address, sessionId), sessionId, folderFilesKind, openFilesTab })
  // 任务页用到的宿主客户端服务：每次调用现取并做结构探测（服务可能晚于本插件提供）。
  const tasksHost = createTasksHost(ctx)

  // 侧栏打开入口（方案 3.6）：open_in_sidebar 工具卡片的执行 + 对外服务 dshWorkspace 的实现。
  const opener = createSidebarOpener({
    rootOf: (sessionId) => roots.rootOf(sessionId),
    right: () => ctx.get('sidebarRight') as SidebarRight | undefined,
    hasKind,
    currentSession: currentSessionId,
    filesKind
  })
  const offOpener = setWorkspaceOpener(opener)
  let offToolViews: () => void = () => undefined
  try {
    offToolViews = registerOpenToolViews(ctx, { t, opener: () => opener }, log)
  } catch (error) {
    log('注册 open_in_sidebar 工具卡片失败', error)
  }

  // 交付卡片 ▾ 菜单：远程文件的「打开」→ 侧栏预览，「显示文件位置」→ 在「文件管理」里定位。
  let offPresent: () => void = () => undefined
  try {
    offPresent = installPresentActions({
      roots,
      api,
      openResource,
      previewLabel: () => t('side.presentPreview'),
      canReveal: (sessionId, remotePath) => {
        const root = roots.rootOf(sessionId)
        if (root === undefined || revealPlan(root.root, remotePath) === undefined) return false
        // openTab 作用于当前显示的会话：卡片可能在子代理等其他会话的视图里，要求是同一个远程工作区。
        const current = currentSessionId()
        if (current === undefined) return true
        const shown = roots.rootOf(current)
        return shown !== undefined && shown.hostKey === root.hostKey && shown.root === root.root
      },
      revealInFiles: (_sessionId, remotePath) => {
        const kind = filesKind()
        const right = ctx.get('sidebarRight') as SidebarRight | undefined
        // 定位是否已处理按宿主导航的 revision 判断（见 RemoteFilesTab）；nonce 供没有 revision 的旧宿主兜底。
        right?.openTab?.(kind, { params: { reveal: remotePath, nonce: Date.now() }, revealIfOpened: true })
      }
    })
  } catch (error) {
    log('接管交付卡片菜单失败', error)
  }

  const seat = c.inject(['sidebarRightTabs', 'contextMenus'], (sub) => {
    watchSessions()
    // 右侧栏服务就绪后接管它的 openResource（交付卡片 / 聊天正文的点击都从这里进来）。
    sub.effect(() => {
      attachOpenBridge((name) => sub.get(name))
      return () => {
        offOpenBridge()
        offOpenBridge = NOOP
      }
    }, 'dsh-workspace: openResource bridge')
    // 远程工作区下「复制远端路径」：宿主 open-in-app 的 copyPath 写的是本机占位路径。
    // 必须在本作用域里注册：contextMenus 与 sidebarRightTabs 由同一批宿主 fiber 提供，
    // 顶层 ctx.get 在服务未就绪时返回 undefined，会静默装不上。
    sub.effect(() => {
      try {
        return registerRemoteCopyPath({
          get: (name) => sub.get(name),
          api,
          resolve: (address, sessionId) => resolver.resolve(address, sessionId),
          label: () => t('side.copyRemotePath'),
          notify: (text) => copyText(text).then(() => undefined, () => undefined),
          log
        })
      } catch (error) {
        log('注册「复制远端路径」菜单失败', error)
        return () => undefined
      }
    }, 'dsh-workspace: remote copy path')
    const tabs = sub.get('sidebarRightTabs') as TabRegistry | undefined
    if (tabs === undefined) return
    const attempt = (label: string, fn: () => () => void): void => {
      try {
        // 挂在本子作用域上：右侧栏服务撤下 / 重建时注册随之释放，重建后重新注册。
        sub.effect(() => fn(), `dsh-workspace: sidebar ${label}`)
      } catch (error) {
        log(`注册右侧栏「${label}」失败`, error)
      }
    }
    const slots = (id: string, body: unknown, title: unknown = TabTitle): (() => void) => {
      const a = ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id, inject: inject as never }, body as never)
      )
      // 标题插槽与正文同为会话作用域：自定义标题（Git 的 AI 改动角标）需要同一份 inject 拿到 sessionId / api。
      const b = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: id, ...(title === TabTitle ? {} : { inject: inject as never }) },
          title as never
        )
      )
      return () => {
        b()
        a()
      }
    }

    /**
     * 受「侧边栏」管理页标签开关控制的注册：开 → 注册，关 → 撤销，偏好变化时即时切换（不用刷新）。
     * 同样挂在本子作用域上，右侧栏服务重建时随之释放并重新按偏好注册。
     */
    const toggled = (key: SidebarTabKey, label: string, fn: () => () => void): void => {
      let off: (() => void) | undefined
      const sync = (): void => {
        const on = getSidebarPrefs().tabs[key]
        if (on && off === undefined) {
          try {
            off = fn()
          } catch (error) {
            log(`注册右侧栏「${label}」失败`, error)
          }
        } else if (!on && off !== undefined) {
          const dispose = off
          off = undefined
          try {
            dispose()
          } catch (error) {
            log(`撤销右侧栏「${label}」失败`, error)
          }
        }
      }
      try {
        sub.effect(() => {
          sync()
          const unsubscribe = subscribeSidebarPrefs(sync)
          return () => {
            unsubscribe()
            off?.()
            off = undefined
          }
        }, `dsh-workspace: sidebar ${label}`)
      } catch (error) {
        log(`注册右侧栏「${label}」失败`, error)
      }
    }

    attempt(t('side.fileViewer'), () => {
      const off = tabs.register({
        id: FILE_ID,
        kind: FILE_ID,
        priority: 'extension',
        // 只认本插件的终值地址 dsh-resource://dshws/<hostKey>/<absPath>（见 src/wire/path-uri.ts）。
        // 不劫持宿主的 dsh-resource://file/…：那是宿主自己的地址空间，非工作区的本地文件必须交还宿主原生查看器；
        // 远程文件在到达这里之前已经被 openResource 桥换算成上面的终值形式。
        patterns: ['dsh-resource://dshws/**'],
        // 是本插件的 URI 就认领（hostKey + 绝对路径都已是终值，不需要再解析工作区）；
        // 「文件查看器」开关关闭时一律不认领，文件交还宿主（或其他插件）的查看器；保持注册是为了开关切回时无需重注册。
        canOpen: (address) => getSidebarPrefs().tabs.viewer && parsePathUri(address) !== undefined,
        title: (address) => {
          const abs = parsePathUri(address)?.absPath ?? address
          return abs.slice(abs.lastIndexOf('/') + 1) || abs
        }
      })
      const offSlots = slots(FILE_ID, RemoteFileTab)
      return () => {
        offSlots()
        off()
      }
    })
    toggled('files', t('side.remoteFiles'), () => {
      const off = tabs.register({
        id: FILES_ID,
        kind: FILES_ID,
        priority: 'extension',
        title: () => t('side.remoteFiles'),
        guide: [{ id: FILES_ID, order: 11, title: () => t('side.remoteFiles'), description: () => t('side.remoteFilesHint'), icon: FOLDER_ICON }]
      })
      const offSlots = slots(FILES_ID, RemoteFilesTab)
      return () => {
        offSlots()
        off()
      }
    })
    toggled('git', t('side.git'), () => {
      const off = tabs.register({
        id: GIT_ID,
        kind: GIT_ID,
        priority: 'extension',
        title: () => t('side.git'),
        guide: [{ id: GIT_ID, order: 12, title: () => t('side.git'), description: () => t('side.gitHint'), icon: GIT_ICON }]
      })
      const offSlots = slots(GIT_ID, GitTab, GitTabTitle)
      return () => {
        offSlots()
        off()
      }
    })
    // 接管 DSH 自带的「文件」侧栏（kind files）：Mod+P、旧「文件」标签都改开「文件管理」。
    // 不带引导入口：自己的「文件管理」入口已在（order 11），DSH 的「文件」入口随被遮蔽的定义一起隐藏。
    // 延迟判断：给先加载的插件（better-sidebar）留出注册时间，它已接管就不抢。
    try {
      let enabled = true
      let ready = false
      const takeover = manageFilesTakeover({
        tabs: tabs as unknown as FilesRegistry,
        title: () => t('side.remoteFiles'),
        mount: () => slots(TAKEOVER_FILES_ID, RemoteFilesTab),
        enabled: () => enabled,
        ready: () => ready,
        log
      })
      sub.effect(() => {
        const offToggle = onFilesTakeoverToggle((next) => {
          enabled = next
          takeover.evaluate()
        })
        const timer = setTimeout(() => {
          void api
            .call('getPrefs', {})
            .then((p) => p.takeoverFilesSidebar, () => true)
            .then((next) => {
              enabled = next
              ready = true
              takeover.evaluate()
            })
        }, 1500)
        return () => {
          clearTimeout(timer)
          offToggle()
          takeover.dispose()
          filesTakeover.set({ state: 'pending' })
        }
      }, 'dsh-workspace: files sidebar takeover')
    } catch (error) {
      log('接管「文件」侧栏失败', error)
    }
    // 任务页（方案 3.7）：正文需要宿主客户端服务（ctx.jobs / ctx.sessions / 打开子代理），用单独的 inject 带上 host。
    toggled('tasks', t('side.tasks'), () => {
      const off = tabs.register({
        id: TASKS_KIND,
        kind: TASKS_KIND,
        priority: 'extension',
        title: () => t('side.tasks'),
        guide: [{ id: TASKS_KIND, order: 42, title: () => t('side.tasks'), description: () => t('side.tasksHint'), icon: TASKS_ICON }]
      })
      const tasksInject = (sessionId: string) => ({ t, api, host: tasksHost, sessionId })
      const a = ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TASKS_KIND, inject: tasksInject as never }, TasksTab as never)
      )
      const b = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TASKS_KIND }, TabTitle as never)
      )
      return () => {
        b()
        a()
        off()
      }
    })
    toggled('ssh', t('side.ssh'), () => {
      // 标签类型始终保留（接管后的「新建终端」卡片要打开它），只有引导卡片随接管开关显隐，见 registerSshTabType。
      const off = registerSshTabType(
        (showGuide) =>
          tabs.register({
            id: SSH_ID,
            kind: SSH_ID,
            multiple: true,
            priority: 'extension',
            title: () => t('side.ssh'),
            ...(showGuide ? { guide: [{ id: SSH_ID, order: 41, title: () => t('side.ssh'), description: () => t('side.sshHint'), icon: SSH_ICON }] } : {})
          }),
        log
      )
      const offSlots = slots(SSH_ID, SshTab)
      return () => {
        offSlots()
        off()
      }
    })
  })

  // 新子代理 / 新后台任务出现时自动打开任务页（偏好 tasksAutoOpen，窄屏不开）。等 uiSession 出现再挂（见 registerConversationTabs 的同类说明）。
  let offAutoOpen: () => void = () => undefined
  try {
    const fiber = c.inject(['uiSession'], (sub) => {
      const current = (sub.get('uiSession') as { adapter?: { current?: CurrentSession } } | undefined)?.adapter?.current
      if (current === undefined) return
      // 切到别的会话：向宿主要那个会话的根（查表数据，不推导）。
      const offRoots = current.subscribe(() => void refreshRoots())
      void refreshRoots()
      sub.effect(
        () =>
          installTasksAutoOpen({
            get: (name) => ctx.get(name),
            currentSession: () => current.getSnapshot()?.key,
            subscribeCurrent: (listener) => current.subscribe(listener),
            open: () => {
              const registry = ctx.get('sidebarRightTabs') as TabRegistry | undefined
              if (typeof registry?.get === 'function' && registry.get(TASKS_KIND) === undefined) return
              // 为什么不再 revealIfOpened: true：已打开时会切换激活抢焦点。宿主对页面标签会忽略该参数，
              // 真正的「不抢激活」靠 isTabOpen 先判断（已打开就根本不调 openTab）。
              ;(ctx.get('sidebarRight') as SidebarRight | undefined)?.openTab?.(TASKS_KIND, { revealIfOpened: false })
            },
            isTabOpen: (sessionId) => {
              const right = ctx.get('sidebarRight') as SidebarRight | undefined
              if (typeof right?.tabsIn !== 'function') return undefined
              return right.tabsIn(sessionId).some((tab) => tab?.kind === TASKS_KIND)
            },
            subscribeClose: (listener) => {
              const right = ctx.get('sidebarRight') as SidebarRight | undefined
              if (typeof right?.registerCloseHandler !== 'function') return undefined
              return right.registerCloseHandler(TASKS_KIND, (sessionId) => listener(sessionId))
            },
            log
          }),
        'dsh-workspace: tasks auto open'
      )
      return offRoots
    })
    offAutoOpen = () => {
      if (typeof fiber === 'function') fiber()
      else fiber.dispose()
    }
  } catch (error) {
    log('安装任务页自动打开失败', error)
  }

  // 标签右键菜单增强与固定标签（偏好 tabEnhance）：作用于所有停靠窗格标签（含宿主自带的文件 / 浏览器 / 终端等）。
  let offTabEnhance: () => void = () => undefined
  try {
    offTabEnhance = registerTabEnhance(ctx, { t, index: roots, filesKind: folderFilesKind }, log)
  } catch (error) {
    log('接入标签右键菜单增强失败', error)
  }

  let offConversation: () => void = () => undefined
  try {
    offConversation = registerConversationTabs(ctx, { t, api, roots, openResource, resolveAddress: (address, sessionId) => resolver.resolve(address, sessionId) }, log)
  } catch (error) {
    log('注册会话顶部标签失败', error)
  }

  // 侧边对话（方案 3.8）：受偏好开关控制，缺宿主能力时只记日志不出入口。
  let offSidechat: () => void = () => undefined
  try {
    offSidechat = registerSidechat(ctx, { t, api }, log)
  } catch (error) {
    log('注册侧边对话失败', error)
  }
  // 远程会话的「新建终端」引导卡片改开插件 SSH 终端（偏好 remoteSshTerminal；本机会话原样渲染宿主卡片）。
  let offTerminal: () => void = () => undefined
  try {
    offTerminal = registerTerminalTakeover(ctx, { t, api, roots }, log)
  } catch (error) {
    log('接管远程会话的终端入口失败', error)
  }

  return () => {
    offTerminal()
    offSidechat()
    offTabEnhance()
    setSidebarHost(undefined)
    offToolViews()
    offOpener()
    offPresent()
    offConversation()
    offAutoOpen()
    if (timer !== undefined) clearTimeout(timer)
    offSessions?.()
    if (typeof seat === 'function') seat()
    else seat.dispose()
  }
}

interface CurrentSession {
  getSnapshot(): { key?: string } | undefined
  subscribe(listener: () => void): () => void
}

/** 会话顶部标签的注册器（抽出来便于单测）。 */
interface ConversationTabsDeps {
  t: Translate
  api: WorkspaceApi
  roots: WorkspaceRootsIndex
  openResource(address: string): void
  /** 宿主地址（dsh-resource://file/…）→ 本插件终值 URI。 */
  resolveAddress(address: string, sessionId: string): Promise<string | undefined>
}

/**
 * 会话顶部「对话 / 轨迹」后面的「文件管理」「Git 仓库」。
 *
 * 顶部标签列表是全局的（不分会话），也没有按会话显示的条件字段 —— 所以跟着「当前会话」动态注册：
 * 当前会话有工作区（远程或本地）就注册，否则撤下（切换会话时标签会随之出现 / 消失）。
 * 撤下时若正停在这两个标签上，宿主会自动回到「对话」。
 * 组件拿到的 sessionId 是标签所在会话：已挂载的其他会话里也会看到，此时组件显示「不是远程工作区」。
 */
export function registerConversationTabs(ctx: ClientContext, deps: ConversationTabsDeps, log: (m: string, e?: unknown) => void): () => void {
  // 插件启动时 uiSession 服务往往还没提供：只取一次会取不到，标签就永远不注册（用户实测踩到）。
  // 改为等服务出现再挂；服务重建时随子作用域撤下并重挂。
  const c = ctx as unknown as {
    inject?(deps: string[], cb: (sub: { get(name: string): unknown; effect(f: () => () => void, label?: string): unknown }) => void): { dispose(): void } | (() => void)
  }
  if (typeof c.inject === 'function') {
    const fiber = c.inject(['uiSession'], (sub) => {
      const current = (sub.get('uiSession') as { adapter?: { current?: CurrentSession } } | undefined)?.adapter?.current
      if (current === undefined) {
        log('uiSession 没有 adapter.current，跳过会话顶部标签')
        return
      }
      sub.effect(() => mountConversationTabs(ctx, current, deps, log), 'dsh-workspace: conversation tabs')
    })
    return () => {
      if (typeof fiber === 'function') fiber()
      else fiber.dispose()
    }
  }
  const current = (ctx.get('uiSession') as { adapter?: { current?: CurrentSession } } | undefined)?.adapter?.current
  if (current === undefined) {
    log('宿主未提供 uiSession.adapter.current，跳过会话顶部标签')
    return () => undefined
  }
  return mountConversationTabs(ctx, current, deps, log)
}

function mountConversationTabs(ctx: ClientContext, current: CurrentSession, deps: ConversationTabsDeps, log: (m: string, e?: unknown) => void): () => void {
  // 会话顶部标签的视图区高度随内容增长：把面板钉成可视高度，左右两列才能各自滚动（见 fit-height.ts）。
  const make = (Body: typeof RemoteFilesTab) => (props: { sessionId: string }) =>
    createElement(FitView, null, createElement(Body, { ...deps, resolveAddress: (address: string) => deps.resolveAddress(address, props.sessionId), sessionId: props.sessionId }))
  const FilesView = make(RemoteFilesTab)
  const GitBody = make(GitTab)
  // 会话顶部标签在主区：列表靠左、右边是详情区，提交说明浮窗改放行的右侧（右侧栏里默认放左侧伸进主区）。
  const GitView = (props: { sessionId: string }) => createElement(CommitPopoverSideContext.Provider, { value: 'right' }, createElement(GitBody, props))

  // 两个标签各自受「侧边栏」管理页的「文件管理」「Git」开关控制（与右侧栏同一开关）。
  const views = [
    { tab: 'files' as const, id: CONV_FILES_ID, order: 20, label: () => deps.t('side.remoteFiles'), body: FilesView },
    { tab: 'git' as const, id: CONV_GIT_ID, order: 21, label: () => deps.t('side.git'), body: GitView }
  ]
  const registered = new Map<string, () => void>()
  const sync = (): void => {
    const key = current.getSnapshot()?.key
    // 本地会话也有「文件管理」「Git 仓库」：只要会话有工作区（cwd）就注册。
    const remote = key !== undefined && deps.roots.rootOf(key) !== undefined
    const tabs = getSidebarPrefs().tabs
    for (const view of views) {
      const want = remote && tabs[view.tab]
      const off = registered.get(view.id)
      if (want && off === undefined) {
        try {
          registered.set(
            view.id,
            ctx.slots.inject('conversation.view', () =>
              ctx.slots.register({ name: 'conversation.view', id: view.id, order: view.order, label: view.label }, view.body as never)
            )
          )
        } catch (error) {
          log('注册会话顶部标签失败', error)
        }
      } else if (!want && off !== undefined) {
        off()
        registered.delete(view.id)
      }
    }
  }
  const offCurrent = current.subscribe(sync)
  // 工作区根是异步拉取的：拉到 / 换了根之后再判断一次。
  const offIndex = deps.roots.subscribe(sync)
  const offPrefs = subscribeSidebarPrefs(sync)
  sync()
  return () => {
    offCurrent()
    offIndex()
    offPrefs()
    for (const off of registered.values()) off()
    registered.clear()
  }
}