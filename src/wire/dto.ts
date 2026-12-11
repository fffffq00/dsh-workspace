/*
 * @Description: 远程方法的入参 / 出参类型（宿主与浏览器共享，不依赖 zod）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/wire/dto.ts
 */
import type {
  ConnectionLogEntry,
  ConnectionStatus,
  GroupRecord,
  GroupView,
  HostRecord,
  HostView,
  KnownHostKey
} from '../types.js'
// 仅类型导入：编译后被擦除，浏览器 bundle 不会因此引入 node: 模块。
import type { RecentTerminal, TerminalView } from '../terminal/registry.js'
import type { ListResult, ReadResult, RemoteEntry, RemoveResult, SearchResult } from '../sftp/remote-fs.js'

import type { UpdateStatus, UploadView } from '../update/updater.js'
import type { BetterSidebarStatus, BetterSidebarToggleOutput } from '../better-sidebar.js'
import type { LocalPluginsView } from './remote-server.js'
import type { SidebarPrefs, SidebarPrefsPatch } from './sidebar-prefs.js'
import type { AiChangeBase, AiChangesResult } from './ai-changes.js'
import type { SubagentLiveResult, TeamTaskCreateInput, TeamTaskMutationResult, TeamTaskUpdateInput, WorkflowRunsResult } from './tasks.js'
import type { MemoryInput, MemoryOp, MemoryOutputs } from './memory.js'
import type { LanInput, LanOutput } from './lan.js'
import type {
  RemotePluginsView,
  RemoteServerAction,
  RemoteServerActionResult,
  RemoteServerStatusView,
  RemoteWorkspaceServerView,
  SaveServerModeInput
} from './remote-server.js'

export type { RecentTerminal, TerminalView, ListResult, ReadResult, RemoteEntry, RemoveResult, SearchResult, UpdateStatus, UploadView }
export type { BetterSidebarStatus, BetterSidebarToggleOutput, SidebarPrefs, SidebarPrefsPatch, LocalPluginsView }

/**
 * 认证输入。
 *
 * 凭据字段（password / keyContent / passphrase）留空表示「沿用已保存的值」——
 * 浏览器拿不到原文，编辑表单不可能回填，所以「不填 = 不改」是唯一合理的语义。
 * 要清除私钥口令，必须显式传 clearPassphrase。
 */
export type AuthInput =
  | { kind: 'password'; password?: string }
  | { kind: 'keyPath'; keyPath: string; passphrase?: string; clearPassphrase?: boolean }
  | { kind: 'keyContent'; keyContent?: string; passphrase?: string; clearPassphrase?: boolean }
  | { kind: 'agent' }

/** 代理输入。password 留空表示沿用；clearPassword 显式清除。 */
export interface ProxyInput {
  kind: 'socks5' | 'http'
  host: string
  port: number
  username?: string
  password?: string
  clearPassword?: boolean
}

/**
 * 保存主机。id 缺省即新建。
 * auth / proxy：键缺省 = 不改；null = 移除（改为继承分组）；对象 = 设置。
 */
export interface SaveHostInput {
  id?: string
  label: string
  hostname: string
  port: number
  username?: string
  groupPath: string
  jumpHostIds: string[]
  startupCommand?: string
  environmentVariables?: Record<string, string>
  notes?: string
  /** 远程会话保留本机 shell（命令在本机执行）。键缺省 = 不改（编辑时保留原值）。 */
  allowLocalShell?: boolean
  /** 远程会话可用内置文件工具读写本机文件。键缺省 = 不改（编辑时保留原值）。 */
  allowLocalFiles?: boolean
  auth?: AuthInput | null
  proxy?: ProxyInput | null
}

export interface SaveGroupInput {
  path: string
  /** 重命名时传原路径。 */
  previousPath?: string
  username?: string
  port?: number
  jumpHostIds?: string[]
  startupCommand?: string
  environmentVariables?: Record<string, string>
  auth?: AuthInput | null
  proxy?: ProxyInput | null
}

export interface StateOutput {
  initialized: boolean
  unlocked: boolean
  /** 自动解锁：enabled = 本机已记住主密钥；scheme = dpapi（Windows 加密）/ file（仅本人可读文件）。 */
  autoUnlock: { enabled: boolean; scheme: 'dpapi' | 'file' }
  ssh2: { available: boolean; error?: string }
  hosts: HostView[]
  groups: GroupView[]
  statuses: ConnectionStatus[]
  knownHosts: KnownHostKey[]
  /** 当前打开着的终端（管理页面与侧边栏共享同一份）。 */
  terminals: TerminalView[]
  /** 上次运行时打开、本次可一键重开的终端。 */
  recentTerminals: RecentTerminal[]
  /**
   * 终端 WebSocket 与文件上传 / 下载依赖宿主 webServer 上的 HTTP 路由。
   * false 表示路由尚未挂载（宿主 webServer / webRuntime 服务未就绪），界面据此提示。
   */
  webRoutes: boolean
}

export interface EditorAssetOutput {
  index: number
  total: number
  chunk: string
  /** 资源版本（构建产物大小 + 修改时间），前端据此判断是否可复用已加载的脚本。 */
  version: string
}

interface OpenTerminalInput {
  hostId: string
  cols: number
  rows: number
  /** 登录后 cd 到的目录（从文件树「在此处打开终端」进入时传）。 */
  cwd?: string
  title?: string
}

export interface TestConnectionOutput {
  ok: boolean
  latencyMs?: number
  message: string
  /** 远端 `uname -srm` 的输出，用于在 UI 上确认连对了机器。 */
  system?: string
}

export interface MethodIO {
  state: [Record<string, never>, StateOutput]
  initVault: [{ password: string }, { ok: true }]
  unlock: [{ password: string }, { ok: boolean }]
  lock: [Record<string, never>, { ok: true }]
  changePassword: [{ oldPassword: string; newPassword: string }, { ok: boolean }]
  saveHost: [SaveHostInput, HostView]
  deleteHost: [{ id: string }, { ok: true }]
  saveGroup: [SaveGroupInput, GroupView]
  deleteGroup: [{ path: string }, { ok: true }]
  testConnection: [{ id: string }, TestConnectionOutput]
  disconnect: [{ id: string }, { ok: true }]
  logs: [{ hostId?: string; limit?: number }, ConnectionLogEntry[]]
  clearLogs: [{ hostId?: string }, { ok: true }]
  forgetHostKey: [{ id: string }, { ok: true }]
  exportVault: [Record<string, never>, { hosts: HostRecord[]; groups: GroupRecord[] }]
  importVault: [{ hosts?: HostRecord[]; groups?: GroupRecord[] }, { hosts: number; groups: number }]
  openTerminal: [OpenTerminalInput, TerminalView]
  closeTerminal: [{ id: string }, { ok: true }]
  renameTerminal: [{ id: string; title: string }, TerminalView]
  setTerminalKeepAlive: [{ id: string; keepAlive: boolean }, TerminalView]
  clearRecentTerminals: [Record<string, never>, { ok: true }]
  /**
   * 远程家目录。execPrefix：该主机 SFTP 根在 SSH 命令里的位置（issue #17，如群晖 DSM 的 /volume1）；
   * 两视角一致或检测不到时省略。
   */
  sftpHome: [{ hostId: string }, { path: string; execPrefix?: string }]
  sftpList: [{ hostId: string; path: string }, ListResult]
  sftpRead: [{ hostId: string; path: string }, ReadResult]
  sftpMkdir: [{ hostId: string; parent: string; name: string }, { path: string }]
  sftpCreateFile: [{ hostId: string; parent: string; name: string }, { path: string }]
  sftpRename: [{ hostId: string; path: string; name: string }, { path: string }]
  sftpRemove: [{ hostId: string; path: string }, RemoveResult]
  /** 复制文件 / 目录到目标目录（同名时自动改名为「名称 copy」）；返回新路径。 */
  sftpCopy: [{ hostId: string; source: string; targetDir: string }, { path: string }]
  sftpSearch: [{ hostId: string; root: string; query: string }, SearchResult]
  getPrefs: [Record<string, never>, PrefsOutput]
  setIgnore: [{ rules: string[] }, PrefsOutput]
  /** 用表单里尚未保存的配置测试连接。 */
  testDraft: [SaveHostInput, TestConnectionOutput]
  sftpWrite: [SftpWriteInput, { path: string; size: number; mtime: number }]
  editorAsset: [{ name: 'monaco.js' | 'editor.worker.js'; index: number }, EditorAssetOutput]
  /** 开关「接管添加工作区」。 */
  setTakeover: [{ enabled: boolean }, PrefsOutput]
  /**
   * 为远程目录建本地占位目录并登记绑定；返回的 localPath 交给 DSH 创建工作区。
   * remotePath 可以是 SFTP 或 SSH 视角（宿主按路径映射归一化为 SFTP 视角存储）。
   */
  createRemoteWorkspace: [
    { hostId: string; remotePath: string; title: string; serverMode?: SaveServerModeInput },
    { localPath: string; title: string; hostKey: string }
  ]
  /** 全部远程工作区（侧边栏据此判断某个会话是不是远程工作区）。 */
  remoteWorkspaces: [Record<string, never>, { workspaces: RemoteWorkspaceView[] }]
  /** 为远程文件签发预览地址（令牌绑定该文件所在的远程工作区根目录）。 */
  previewUrl: [{ hostId: string; path: string; trusted?: boolean }, { url: string }]
  /** 远程 Git 面板：所有 git 操作经此一个入口（按 op 区分）。 */
  git: [GitInput, unknown]
  /** 自动解锁开关；开启时需要主密码。 */
  setAutoUnlock: [{ enabled: boolean; password?: string }, { ok: boolean; enabled: boolean }]
  /** 宿主机本地目录浏览（宿主目录选择器只有 native 能力时，「添加工作区」用它做应用内浏览）。 */
  localList: [{ path?: string }, LocalListOutput]
  localMkdir: [{ parent: string; name: string }, { path: string }]
  /** 读整个文件为 base64（桌面版预览内联资源用；有大小上限）。 */
  sftpReadData: [{ hostId: string; path: string }, { path: string; size: number; base64: string }]
  /** 插件自更新：当前版本、待重启版本、上次查询结果与任务进度。 */
  updateStatus: [Record<string, never>, UpdateStatus]
  /** 查询最新版本（GitHub 直连，失败回退 npm 官方源）；force 跳过 5 分钟缓存。 */
  updateCheck: [{ force?: boolean }, UpdateStatus]
  /** 开始安装（后台执行）：latest = 下载最新版；upload = 安装已上传并确认的离线包。 */
  updateInstall: [{ source: 'latest' } | { source: 'upload'; token: string }, UpdateStatus]
  /** 开关「接管 DSH 文件侧栏」。 */
  setFilesTakeover: [{ enabled: boolean }, PrefsOutput]
  /**
   * 交付卡片（deliverables/presented 事件）里某个文件是否远程工作区文件。
   * 卡片 ▾ 菜单的请求只带「会话 + 事件序号 + 文件下标」，浏览器据此决定接管还是交还宿主。
   * 路径一律取事件里已解析好的 uri，网关不做任何推算（事件没有 uri = 不是本插件的远程文件）。
   */
  presentedFile: [{ sessionId: string; seq: number; index: number }, { remote: PresentedRemoteFile | null }]
  /** 会话所属工作区（浏览器据此拿根目录，不做任何推导）；会话不存在时 root=null、all 仍给全部工作区。 */
  workspaceRoots: [{ sessionId: string }, WorkspaceRootsOutput]
  /** 宿主 dsh-resource://file/… 地址 → 本插件终值 URI（聊天里的 Markdown 链接 / @ 引用）。不属于本插件时为 null。 */
  resolveResource: [{ address: string; sessionId?: string }, { uri: string | null }]
  /** 本机任意路径只读（文本，超过 maxReadBytes 截断）；路径为原生绝对路径或本地 POSIX 形式，返回本地 POSIX 形式。写入仍走 sftpWrite（local:<会话> 限工作区内）。 */
  localRead: [{ path: string }, ReadResult]
  /** 本机任意路径只读（字节，base64，上限 8MB）。 */
  localReadData: [{ path: string }, { path: string; size: number; mtime: number; base64: string }]
  /** 「侧边栏」管理页偏好的局部更新（只传要改的字段）。 */
  setSidebarPrefs: [SidebarPrefsPatch, PrefsOutput]
  /**
   * 全局「默认不同步到远端」的插件清单。
   * `plugins: null` = 恢复内置默认名单；`[]` = 什么都不排除。
   */
  setDefaultExcludeSyncPlugins: [{ plugins: string[] | null }, PrefsOutput]
  /** dsh-better-sidebar 的安装 / 启用状态（宿主 pluginManager 不可用时 available=false）。 */
  betterSidebarStatus: [Record<string, never>, BetterSidebarStatus]
  /** 禁用 / 启用 dsh-better-sidebar（整个 profile 生效，界面先确认）。 */
  betterSidebarSetEnabled: [{ enabled: boolean }, BetterSidebarToggleOutput]
  /**
   * 「插件」页「本地」视图：本机已装插件清单（含本机启用状态与是否自动同步）。
   *
   * 数据源是宿主 pluginManager 的 listPlugins()，与宿主「插件」页同一份；
   * 宿主缺席时返回 `available: false`，界面引导用户去宿主插件页处理。
   */
  localPlugins: [Record<string, never>, LocalPluginsView]
  /** 启用 / 禁用某个本机插件（写 profile 补丁并热重载，整个 profile 生效）。 */
  setLocalPluginEnabled: [{ entryId: string; enabled: boolean }, LocalPluginsView]
  /**
   * 文件树自动刷新：一批目录的修改时间（毫秒；不存在 / 无权限为 null）。目录增删改名条目时 mtime 变化，
   * 浏览器轮询比对后只重载变了的目录。本机限会话工作区内，远程沿用其余 sftp* 方法的规则。
   */
  sftpDirStamps: [{ hostId: string; paths: string[] }, { stamps: Record<string, number | null> }]
  /**
   * 「打开方式」：由宿主调用系统 URL 处理程序打开编辑器 URL（vscode:// 等）。桌面版渲染进程拒绝打开非 http(s) 的新窗口，只能经宿主。
   * 只放行内置编辑器协议与用户在「侧边栏」页配置过的模板协议。
   */
  openExternalUrl: [{ url: string }, { ok: true }]
  /**
   * 「AI 改动」：从会话事件折叠出模型写入 / 编辑 / 删除过的文件（含本轮与全部轮次的操作数）。
   * 路径已换算成侧栏工作区的写法（远程 POSIX / 本地 POSIX 形式），不属于该会话工作区的不计入。
   */
  aiChanges: [{ sessionId: string }, AiChangesResult]
  /**
   * 远程会话里某文件「本会话第一次被改之前」的内容（远程写入工具存下的原文）。
   * 本机会话 / 没有存档 / 存档超过上限时 base 为 null，浏览器退回相对 HEAD 比较。
   */
  aiChangeBase: [{ sessionId: string; path: string }, { base: AiChangeBase | null }]
  /** 任务页：任务树（根 + 全部子代理）每个会话的实时活动摘要（宿主无子代理运行时则 available=false）。 */
  tasksSubagentLive: [{ rootSessionId: string }, SubagentLiveResult]
  /** 任务页：任务树内各会话发起的工作流 run（折叠会话事件里的 tool-workflow/* 事件）。 */
  tasksWorkflowRuns: [{ rootSessionId: string }, WorkflowRunsResult]
  /** 团队看板：新建任务（代表树根 Lead 调 agentTeams.createTask）。 */
  teamsTaskCreate: [TeamTaskCreateInput, TeamTaskMutationResult]
  /** 团队看板：修改任务（CAS；revision 过期返回 reason:'conflict'）。 */
  teamsTaskUpdate: [TeamTaskUpdateInput, TeamTaskMutationResult]
  /** 作用域记忆：单方法按 op 分派（输出类型见 MemoryOutputs[op]，浏览器端用 memoryCall 取精确类型）。 */
  memory: [MemoryInput, MemoryOutputs[MemoryOp]]
  /** 局域网访问（远程访问）：单方法按 op 分派，每个 op 都返回最新状态。 */
  lan: [LanInput, LanOutput]
  /** 远端 DSH Server 模式：状态查询 / 运维动作 / 修改某个工作区的连接模式。 */
  remoteServer: [RemoteServerInput, RemoteServerOutput]
}

interface LocalListOutput {
  path: string
  home: string
  entries: Array<{ name: string; path: string; hidden: boolean }>
  truncated: boolean
  /** Windows 列起始目录时附带的盘符根。 */
  drives?: string[]
}

export type GitOp =
  | { op: 'status' }
  | { op: 'log'; skip: number; limit: number; ref?: string }
  | { op: 'tree'; ref: string; dir: string }
  | { op: 'file'; ref: string; path: string }
  | { op: 'compare'; base: string; target: string }
  | { op: 'branches' }
  | { op: 'show'; hash: string; parent: string | null }
  | { op: 'diff'; target: import('../git/remote-git.js').DiffTarget }
  | { op: 'stage'; paths: string[] }
  | { op: 'unstage'; paths: string[] }
  | { op: 'discard'; tracked: string[]; untracked: string[] }
  | { op: 'commit'; message: string }
  | { op: 'branchInfo'; ref: string }
  | { op: 'branchChanges'; ref: string }
  | { op: 'branchSave'; ref: string; path: string; content: string }
  | { op: 'branchRevert'; ref: string; paths: string[] }
  | { op: 'branchDiscard'; ref: string }
  | { op: 'branchCommit'; ref: string; message: string }
  | { op: 'createBranch'; name: string; from: string }

/** worktree：分支检出在另一个 git 工作目录时，在那个目录里执行（网关校验属于同一仓库）。 */
type GitInput = { hostId: string; root: string; worktree?: string } & GitOp

/** 交付卡片里一个已解析的远程文件（uri 来自 present 事件，原样透传）。 */
export interface PresentedRemoteFile {
  hostId: string
  /** 远程绝对路径（SFTP 视角，POSIX）。 */
  remotePath: string
  /** 资源 URI：dsh-resource://dshws/<hostKey>/<absPath>。 */
  uri: string
}

/**
 * 一个会话可用的工作区根（路径唯一事实来源：浏览器只读这里的字段，不拼、不匹配、不反查）。
 * root 为 SFTP 视角绝对路径（远程）或本地 POSIX 形式（本机，/C:/x）。
 */
export interface WorkspaceRootView {
  /** 占位目录 / 会话 cwd（本机原生形式）。 */
  localPath: string
  /** 远程主机 id，或 'local'。 */
  hostKey: string
  /** 远程主机 id（仅远程工作区）。 */
  remoteHost?: string
  /** 权威根：远程为 SFTP 视角绝对路径；本机为本地 POSIX 形式（/C:/x）。 */
  root: string
  title: string
}

export interface WorkspaceRootsOutput {
  /** 会话所属工作区；会话不存在 / 没有 cwd 时为 null。 */
  root: WorkspaceRootView | null
  /** 全部远程工作区 + 当前本机工作区。 */
  all: WorkspaceRootView[]
}

export interface RemoteWorkspaceView {
  /** 本地占位目录。 */
  localPath: string
  hostId: string
  remotePath: string
  title: string
  /**
   * 远端 DSH Server 摘要（连接模式 + 实时状态）。缺省 = agentless 工作区，
   * 前端据此决定是否显示状态点与运维菜单。
   */
  server?: RemoteWorkspaceServerView
}

/** 远端 Server 模式的输入（按 op 分派，见 wire/manifest.ts 的 remoteServerSchema）。 */
type RemoteServerInput =
  | { op: 'status' }
  | { op: 'action'; action: RemoteServerAction; hostKey: string }
  | { op: 'configure'; localPath: string; serverMode: SaveServerModeInput | null }
  /**
   * 不等待结果地开始引导（「添加工作区」弹窗确认后立刻调用）。
   * 返回时引导已经在后台跑，前端靠 status 轮询看进度；不阻塞创建流程。
   */
  | { op: 'warm'; hostKey: string }
  /**
   * 设置某主机的「远端安装代理」（`HTTP_PROXY` / `HTTPS_PROXY`，只在远端装 dsh / 插件时内联）。
   * 按 hostKey 一次性写回该主机下所有 Server 模式工作区 —— 代理是主机级设置，同主机共享一个远端进程。
   * 传空串表示清除代理。
   */
  | { op: 'proxy'; hostKey: string; proxy: string }
  /** 写某工作区禁用的插件（`[]` = 全部启用）。工作区级设置，只影响本地 offload 过滤。 */
  | { op: 'workspace-plugins'; localPath: string; disabled: string[] }
  /**
   * 查询「插件」页所需的全部数据（主机级）：远端**实际已安装**的插件清单 / 本地自动同步清单 /
   * 远端已注册分组。
   *
   * 只按 hostKey 查询：同一台主机只有一个远端进程、一份插件安装清单，
   * 工作区维度不再是插件安装的单位（工作区级开关保留数据结构，暂不开放界面）。
   */
  | { op: 'plugin-tools'; hostKey: string }
  /** 独立启用 / 禁用**远端主机上**的某个插件（只动这一台机器，不受本地「自动同步」影响）。 */
  | { op: 'remote-plugin-toggle'; hostKey: string; name: string; enabled: boolean }
  /** 从**远端主机**卸载某个插件（二次确认由前端负责；返回卸载后的最新视图）。 */
  | { op: 'remote-plugin-remove'; hostKey: string; name: string }

/** 远端 Server 模式的输出。 */
interface RemoteServerOutput {
  statuses: RemoteServerStatusView[]
  /** action 的结果（status 查询时为 undefined）。 */
  result?: RemoteServerActionResult
  /** configure 之后该工作区的最新视图。 */
  workspace?: RemoteWorkspaceView
  /** 「插件」页的完整数据（`plugin-tools` op）。 */
  plugins?: RemotePluginsView
}

interface SftpWriteInput {
  hostId: string
  path: string
  content: string
  /**
   * 打开文件时读到的修改时间（毫秒）。远端当前值不同则拒绝保存（conflict），
   * 防止覆盖掉别人（或终端里）在此期间做的改动。不传 = 强制覆盖。
   */
  expectedMtime?: number
}

interface PrefsOutput {
  /** 用户自定义的忽略规则。 */
  ignore: string[]
  /** 内置默认规则（只读，供界面展示）。 */
  defaultIgnore: string[]
  /** 接管「添加工作区」（默认开启）。 */
  takeoverAddWorkspace: boolean
  /** 接管 DSH 自带的「文件」侧栏（默认开启）。 */
  takeoverFilesSidebar: boolean
  /** 「侧边栏」管理页偏好（完整、已规范化）。 */
  sidebar: SidebarPrefs
  /**
   * 全局「默认不同步到远端」的插件包名。
   * 这是插件同步清单的**唯一**来源（见 `host.localAutoSyncPlugins`）。
   */
  defaultExcludeSyncPlugins: string[]
}
