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
  /** sync-plugins 的结果说明。 */
  step?: string
  /** sync-plugins 的逐包结果。 */
  plugins?: WirePluginSyncReport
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
  /** 引导失败时的远端日志尾部。 */
  logTail?: string
  /** 该主机下挂了多少个工作区（含本工作区；用于「N 个工作区共用此实例」）。 */
  workspaces?: number
  /** 安装用 HTTP 代理（属性面板展示）。 */
  proxy?: string
  /** 自动同步时会安装的插件清单（属性面板展示）。 */
  plugins?: string[]
  /**
   * 该主机生效的同步白名单；undefined = 全量（老行为）。
   * 与 `plugins` 的区别：`plugins` 是「本机可同步的候选」，这里是「用户勾选后的结果」。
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
 * 「插件」页的一次完整查询结果。
 *
 * **主机级视图**：一台主机一个远端进程、一份插件安装清单，所以这里不再按工作区区分。
 * 同一主机下挂的多个工作区只体现在 `workspaces` 数量上。
 */
export interface RemotePluginsView {
  hostKey: string
  /** 主机显示名（如 `root@10.7.30.150:32093`）。 */
  hostLabel: string
  /** 该主机下挂了多少个 Server 模式工作区。 */
  workspaces: number
  /** 该主机生效的同步白名单（undefined = 未定制，跟随「新主机默认同步清单」）。 */
  syncPlugins?: string[]
  /** 本机可同步的插件候选（已排除本插件自身与 `@deepseek-ai/*`）。 */
  available: string[]
  /** 默认建议不同步的插件及原因。 */
  localOnly: Array<{ name: string; reason: string }>
  /** 远端已注册的工具按插件聚合（仅供展示，不作为开关依据）。 */
  groups: RemotePluginGroup[]
  /**
   * 界面真正勾选的那份清单：
   * 主机已保存显式 `syncPlugins` → 就是它；否则 = `available` 减去 `defaultExcludeSyncPlugins`。
   */
  effectiveSyncPlugins: string[]
  /** 全局「新主机默认同步清单」（设置页维护，只对未定制白名单的主机生效）。 */
  defaultExcludeSyncPlugins: string[]
  /** 远端是否可达（false 时 `groups` 为空，UI 展示「未连接」）。 */
  reachable: boolean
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
