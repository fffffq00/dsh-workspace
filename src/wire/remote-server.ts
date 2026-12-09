/*
 * @Description: 远端 Server 模式的线缆类型（宿主与浏览器共享，纯类型 + 纯常量）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/wire/remote-server.ts
 *
 * 浏览器 bundle 会 import 本文件，所以这里不能出现任何 node: 模块。
 */

/** 连接模式（UI 三选一）。 */
export type WireConnectionMode = 'agentless' | 'full-proxy' | 'tool-offload'

/** 前端展示的 Server 状态。 */
export type WireServerPhase = 'idle' | 'bootstrapping' | 'connecting' | 'ready' | 'reconnecting' | 'error'

/** 引导阶段标识（文案在 locale 里按 `rs.stage.<id>` 查）。 */
export type WireServerStage =
  | 'check-env'
  | 'install-dsh'
  | 'install-workspace'
  | 'sync-plugins'
  | 'sync-profile'
  | 'register-workspace'
  | 'reuse'
  | 'launch'
  | 'tunnel'
  | 'ready'
  | 'error'

/** 单个主机（hostKey）的 Server 状态。 */
export interface RemoteServerStatusView {
  /** 规范化主机键 `user@host:port`。 */
  hostKey: string
  hostId: string
  phase: WireServerPhase
  submode: 'full-proxy' | 'tool-offload'
  remotePort?: number
  localPort?: number
  /** 已连接时的直接访问地址（新标签页入口，含 token）。 */
  url?: string
  /** 引导 / 连接过程的最新一步。 */
  step?: string
  /** 进度百分比（0–100）。 */
  progress?: number
  /** 当前阶段标识。 */
  stage?: WireServerStage
  /** 当前正在执行的命令 / 最近一行日志。 */
  detail?: string
  /** 当前步骤已耗时（毫秒）；进行中才上报，前端据此显示「已用 42 秒」。 */
  elapsedMs?: number
  reconnectCount: number
  lastError?: string
  /** 失败时远端日志尾部。 */
  logTail?: string
  /** 失败发生在哪个阶段。 */
  errorStage?: WireServerStage
  /**
   * 当前生效的远端安装代理（`HTTP_PROXY` / `HTTPS_PROXY`），空 = 不用代理。
   * 注意这是「远端装 dsh / 插件时」用的代理，与主机 SSH 连接自身的出站代理无关。
   */
  proxy?: string
  /** 该主机下挂了多少个工作区（多工作区复用提示）。 */
  workspaces: number
}

/** 运维动作。 */
export type RemoteServerAction = 'ensure' | 'restart' | 'logs' | 'sync-plugins' | 'disconnect'

/** 一次插件同步的结果（前端展示「成功 / 失败 / 跳过」明细）。 */
export interface WirePluginSyncReport {
  installed: string[]
  failed: Array<{ name: string; reason: string }>
  skipped: string[]
}

export interface RemoteServerActionResult {
  status: RemoteServerStatusView
  /** logs 动作的日志正文。 */
  log?: string
  /** logs 动作的元信息（日志面板头部：路径 / 进程状态 / PID / 最后写入时间）。 */
  logInfo?: WireRemoteLogInfo
  /** sync-plugins 的结果说明。 */
  step?: string
  /** sync-plugins 的逐包结果。 */
  plugins?: WirePluginSyncReport
}

/** 「查看远端日志」面板头部要展示的元信息。 */
export interface WireRemoteLogInfo {
  /** 远端日志文件路径（`~` 开头，仅用于展示）。 */
  path: string
  /** 远端 dsh web 是否在跑。 */
  running: boolean
  /** 在跑时的 PID。 */
  pid?: number
  /** 日志文件最后写入时间（原样展示）。 */
  updatedAt?: string
}

/** 工作区视图里附带的 Server 摘要（侧边栏据此显示状态点与菜单）。 */
export interface RemoteWorkspaceServerView {
  enabled: boolean
  submode: 'full-proxy' | 'tool-offload'
  /**
   * 规范化的 `user@host:port`（与 `remoteServer` 的 hostKey 同一取值）。
   * 前端要用它发 `plugin-tools` / `sync-plugins-config`，所以随视图一起下发。
   */
  hostKey?: string
  remotePort?: number
  localPort?: number
  autoSyncPlugins: boolean
  /** 实时状态（未懒加载时为 idle）。 */
  phase: WireServerPhase
  /** 新标签页入口（ready 时才有）。 */
  url?: string
  lastError?: string
  /** 进度百分比（0–100），未连接时为 undefined。 */
  progress?: number
  /** 当前阶段标识。 */
  stage?: WireServerStage
  /** 当前正在执行的命令 / 最近一行日志。 */
  detail?: string
  /** 当前步骤已耗时（毫秒）。 */
  elapsedMs?: number
  /** 引导失败时的远端日志尾部。 */
  logTail?: string
  /** 该主机下挂了多少个工作区（含本工作区；用于「N 个工作区共用此实例」）。 */
  workspaces?: number
  /** 安装用 HTTP 代理（属性面板展示）。 */
  proxy?: string
  /** 自动同步时会安装的插件清单（属性面板展示）。 */
  plugins?: string[]
  /**
   * 该主机**额外勾选**的插件（本地自动同步之外的部分）。
   * 与 `plugins` 的区别：`plugins` 是「本机可同步的候选」，这里是「这台机器额外补的」。
   */
  syncPlugins?: string[]
  /** 该工作区已禁用的插件（工作区级开关）。 */
  disabledPlugins?: string[]
}

/** 归因失败（工具不知道属于哪个插件）时使用的占位包名。 */
export const UNKNOWN_PLUGIN = 'unknown'

/** 一个远端工具的元数据（`/_dshws_tools/list` 的对外投影）。 */
export interface RemoteToolInfo {
  name: string
  /** 注册该工具的插件包名；归因失败时为 `'unknown'`。 */
  pluginName: string
  description: string
}

/** 按插件聚合的远端工具组（「插件」页的卡片数据）。 */
export interface RemotePluginGroup {
  /** 插件包名；归因失败的工具统一归到 `'unknown'`。 */
  pluginName: string
  /** 该插件注册的工具名（已排序）。 */
  tools: string[]
  /** 该插件是否已同步到远端（false = 远端没装，属于「候选但未生效」）。 */
  installed: boolean
  /** 该插件在此工作区是否启用。 */
  enabled: boolean
}

/**
 * 远端主机上**实际已安装**的一个插件。
 *
 * 与「本机候选清单」无关：远端页只展示这台机器上真实存在的插件，
 * 启停与卸载都是远端自己的状态，不受本地「自动同步」影响。
 */
export interface RemoteHostPluginRow {
  /** 插件包名（远端 profile 依赖名）。 */
  name: string
  title?: WireLocalizedText
  description?: WireLocalizedText
  /** 远端当前是否启用。 */
  enabled: boolean
  /** 已安装版本（读不到时为 undefined）。 */
  version?: string
  /** 远端不允许在界面里卸载的原因（如本插件自身、DSH 内置组件）。 */
  uninstallBlockedReason?: string
  /** 远端不允许在界面里启停的原因。 */
  toggleBlockedReason?: string
  /** 本机「自动同步」清单里也有它（仅作提示：下次同步会确保它仍被安装）。 */
  autoSync: boolean
}

/**
 * 「插件」页「远程主机」视图。
 *
 * **主机级视图**：一台主机一个远端进程、一份插件安装清单，所以这里不再按工作区区分。
 * 同一主机下挂的多个工作区只体现在 `workspaces` 数量上。
 *
 * 语义已从「全量镜像 + 并集继承锁定」改为「远端实际安装清单 + 独立管理」：
 * 列表只含远端真实安装的插件，每行可独立启停 / 卸载。
 */
export interface RemotePluginsView {
  hostKey: string
  /** 主机显示名（如 `root@10.7.30.150:32093`）。 */
  hostLabel: string
  /** 该主机下挂了多少个 Server 模式工作区。 */
  workspaces: number
  /** 远端**实际已安装**的第三方插件（已过滤 DSH 内置 `@deepseek-ai/*`）。 */
  rows: RemoteHostPluginRow[]
  /** 本地「自动同步」清单（= 点「立即同步插件」时会推送的插件）。 */
  autoSyncPlugins: string[]
  /** 本地自动同步里、远端尚未安装的插件（同步后会出现在 `rows` 里）。 */
  pending: string[]
  /** 远端已注册的工具按插件聚合（仅供展示，不作为开关依据）。 */
  groups: RemotePluginGroup[]
  /** 远端是否可达（false 时 `rows` 为空，UI 展示「未连接」）。 */
  reachable: boolean
  /** 远端不可达的原因（可达时为 undefined）。 */
  unreachableReason?: string
}

/** 文案既可以是纯字符串，也可以是按语言分列的对象（宿主 `LocalizedText`）。 */
export type WireLocalizedText = string | Record<string, string>

/**
 * 「插件」页「本地」视图的一行：本机已装的插件。
 *
 * 数据源是**磁盘 / 配置里的已安装清单**（profile `package.json` 的 dependencies），
 * 再合并运行时状态。这一点很关键：宿主的 `listPlugins()` 只列「Loader 里还活着」的条目，
 * 插件被禁用后会被 HMR 摘掉、从列表里消失，用户就再也无法把它重新打开。
 *
 * 每行两个开关：`enabled`（本机启用，写 profile 补丁）
 * 与 `sync`（是否自动同步到远端，映射全局 `defaultExcludeSyncPlugins`）。
 */
export interface LocalPluginRow {
  /** 宿主 Loader 的稳定条目 id（启用 / 禁用要用它）；运行时缺席时回落为包名。 */
  entryId: string
  /** 模块名（包名）；取不到时回落到 entryId。 */
  name: string
  title?: WireLocalizedText
  description?: WireLocalizedText
  /** 本机是否启用（读 profile 补丁；运行时缺席时以磁盘配置为准）。 */
  enabled: boolean
  /** 运行时是否真的在跑（fiber active）。禁用后为 false，但该行仍会留在列表里。 */
  running: boolean
  /** 宿主不允许经 profile 补丁修改的原因（只读行）。 */
  readOnlyReason?: string
  /** 是否在「自动同步到远端」名单里（true = 会同步）。 */
  sync: boolean
  /** 该插件是否是远端同步候选（内置 `@deepseek-ai/*`、本机路径包不是，自动同步开关要禁用）。 */
  syncable: boolean
  /** 纯本地插件（默认不自动同步，见 remote-server/plugin-catalog.ts）。 */
  localOnly: boolean
}

/** 「本地」视图：本机插件清单。`available: false` = 宿主 pluginManager 缺席。 */
export interface LocalPluginsView {
  available: boolean
  rows: LocalPluginRow[]
  /**
   * 全局「默认不同步」名单的权威副本。
   *
   * 必须整份回传：开关只翻一个插件，但保存时要用整份名单重写 ——
   * 若前端从 `rows` 反推，未装在本机的排除项会在保存时被悄悄丢掉。
   */
  excluded: string[]
}

/** 新建 / 编辑工作区时的 serverMode 输入。 */
export interface SaveServerModeInput {
  enabled: boolean
  submode: 'full-proxy' | 'tool-offload'
  autoSyncPlugins?: boolean
  /** 同步本机登录凭据与模型配置（默认 true）。 */
  autoSyncProfile?: boolean
  /** 把本次远程目录注册进远端注册表并设为默认（默认 true）。 */
  autoRegisterWorkspace?: boolean
  /** 同步本机全局记忆（默认 false）。 */
  syncMemory?: boolean
  /** 安装 dsh 与插件时内联的 HTTP 代理。 */
  proxy?: string
  /** 远端 dsh 安装命令（留空用默认）。 */
  installCommand?: string
  /** 远端 dsh-workspace 安装来源。 */
  workspaceSource?: { kind: 'tarball' } | { kind: 'git'; url: string } | { kind: 'npm'; spec: string }
  /**
   * 主机级插件同步白名单。`null` = 恢复全量（删字段）；数组 = 只同步这些。
   * 只在「主机」维度生效：同一主机下的所有 Server 工作区共享。
   */
  syncPlugins?: string[] | null
  /** 工作区级禁用插件（`[]` = 全部启用）。 */
  disabledPlugins?: string[]
}

/** 三种模式的展示名（UI 与日志共用）。 */
export const CONNECTION_MODE_LABELS: Record<WireConnectionMode, { zh: string; en: string }> = {
  agentless: { zh: '轻量 SSH 模式', en: 'Lightweight SSH' },
  'full-proxy': { zh: '远端 DSH Server（完整代理）', en: 'Remote DSH Server (full proxy)' },
  'tool-offload': { zh: '远端 DSH Server（仅工具卸载）', en: 'Remote DSH Server (tool offload)' }
}
