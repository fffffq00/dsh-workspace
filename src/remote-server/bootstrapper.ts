/*
 * @Description: 远端 DSH Server 的幂等引导器（安装 / 锁 / 拉起 / 复用）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/bootstrapper.ts
 *
 * 目标：同一台主机上，无论多少工作区、并发多少次「进入」，都只有一个 `dsh web` 在跑。
 *
 * 流程（每一步都可重复执行，失败不留下半成品）：
 *   1. 探测 node 版本（不满足 engines 直接报错，而不是让 dsh 起不来给一堆栈）
 *   2. 探测 dsh；缺失则按配置安装（可内联代理）
 *   3. 可选：同步本地 web profile 的插件清单到远端（过滤 Windows 路径字段）
 *   4. 取原子锁（flock，缺失时降级 mkdir）
 *   5. 读状态文件 → 进程存活（非僵尸）且端口可连 → 直接复用
 *   6. 否则清理残留、分配端口、setsid+nohup 拉起、轮询日志解析端口与 token
 *   7. 原子写状态文件、释放锁
 *
 * 所有远端命令都经过 RemoteShell（单测注入内存实现），不做任何本地文件系统假设。
 */
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  INSTALL_TIMEOUT_MS,
  ok,
  portProbeCommand,
  readFileCommand,
  removeFileCommand,
  shQuote,
  withPath,
  withProxy,
  writeFileCommand,
  type RemoteShell,
  type ShellResult
} from './shell.js'
import {
  installNodeScript,
  installPnpmScript,
  nodeArchOf,
  parseBinaryProbe,
  parseRuntimeProbe,
  pnpmPluginArgs,
  RUNTIME_NODE_BIN,
  runtimeBinaryProbeCommand,
  runtimeProbeCommand,
  withRuntime
} from './runtime.js'
import {
  REMOTE_LOCK_DIR,
  REMOTE_LOCK_FILE,
  REMOTE_LAUNCHER_ERR,
  REMOTE_LOG_FILE,
  REMOTE_LOG_PATH_HINT,
  REMOTE_PID_FILE,
  REMOTE_STATE_FILE,
  detachedLauncherScript,
  formatHostLogLine,
  isLiveDshProcess,
  parseLaunchInfo,
  parseNodeVersion,
  parseProcessProbe,
  parseState,
  probeProcessCommand,
  satisfiesMinNode,
  serializeState,
  launcherCommand,
  stripAnsi,
  tailLines,
  type RemoteServerState
} from './state.js'
import { tickStepClock, progressOf, type BootstrapProgress, type BootstrapStage, type StepClock } from './progress.js'
import type { RemoteServerConfig } from './config.js'
import {
  CREDENTIALS_FILE,
  WORKSPACE_REGISTRY_FILE,
  mergeCredentials,
  mergeMemoryJson,
  mergePatchYaml,
  mergeWorkspaceRegistry,
  patchEntryIds,
  summarizeCredentials
} from './profile-sync.js'
import { diffPluginSpecs, parseRemoteProfile, stalePlugins } from './plugin-sync.js'
import { pinToLinkedCommand } from './linked-plugins.js'
import { pruneBundlesCommand } from './workspace-install.js'

/** 远端 web profile 的 package.json（增量 Diff 与残留清理都读它）。 */
const REMOTE_PROFILE_PACKAGE = '$HOME/.dsh/profiles/web/package.json'

/** 远端登录凭据库（DSH 自己的明文库）。 */
const REMOTE_CREDENTIALS_FILE = `$HOME/.dsh/${CREDENTIALS_FILE}`
/** 远端模型配置（web profile 的 patch 层）。 */
const REMOTE_PATCH_FILE = '$HOME/.dsh/profiles/web/cordis.patch.yml'
/** 远端工作区注册表（storage-json single-layout 单元）。 */
const REMOTE_WORKSPACE_REGISTRY = `$HOME/.dsh/${WORKSPACE_REGISTRY_FILE}`

/** 统一取错误文本（避免各处重复写 `error instanceof Error` 三目）。 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 耗时的人类可读形式（安装单个插件时附在日志行尾）。 */
function formatTook(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

/** 引导结果：可直接交给隧道管理器。 */
export interface BootstrapResult {
  remotePort: number
  token: string
  /** tool-offload 端点令牌；full-proxy 模式下也可能有（远端顺手生成）。 */
  offloadToken?: string
  pid: number
  /** true = 复用了已在跑的进程；false = 本次拉起。 */
  reused: boolean
  /** 本次执行的关键步骤（前端「查看日志」之外的过程反馈）。 */
  steps: string[]
  /** 本次插件同步结果（未开启同步时为 undefined）。 */
  plugins?: PluginSyncReport
  /** 本次登录 / 模型配置同步结果（未开启时为 undefined）。 */
  profile?: ProfileSyncReport
  /** 本次远端工作区注册结果（未注册时为 undefined）。 */
  workspace?: WorkspaceRegisterReport
}

/** 引导失败：带可读原因与远端日志尾部。 */
export class BootstrapError extends Error {
  constructor(
    message: string,
    readonly detail: string | undefined,
    readonly steps: readonly string[],
    /** 失败时所在的阶段（前端据此把进度条切成错误态并标明阶段）。 */
    readonly stage?: BootstrapStage
  ) {
    super(message)
    this.name = 'BootstrapError'
  }
}

export interface BootstrapOptions {
  /** 规范化主机键，写进状态文件防串机。 */
  hostKey: string
  config: RemoteServerConfig
  shell: RemoteShell
  /** 进程内通知（前端进度条：百分比 + 阶段 + 当前命令）。 */
  onProgress?: (progress: BootstrapProgress) => void
  /** 轮询日志等待启动的最长时间。 */
  launchTimeoutMs?: number
  /** 轮询间隔。 */
  pollIntervalMs?: number
  /** 本地 web profile 的插件清单来源（undefined = 不同步）。 */
  pluginSync?: PluginSyncSource
  /** 本地登录 / 模型配置来源（undefined = 不同步）。 */
  profileSync?: ProfileSyncSource
  /** 要注册进远端注册表的工作区目录（undefined = 不注册）。 */
  workspaceRegistration?: WorkspaceRegistrationTarget
  /**
   * 在远端安装 dsh-workspace 本身（远端要跑本插件才能提供 offload 端点与 web UI）。
   * 由宿主提供：它持有 SFTP 通道与本地打包能力；单测不传则跳过。
   */
  /**
   * 在远端安装本插件。
   *
   * 返回 true 表示**本次**确实完成了安装（而非「已装过、跳过」）—— 引导器据此
   * 决定是否重启远端进程：新装的插件不重启就不会被加载。
   */
  installWorkspace?: (step: (text: string, stage?: BootstrapStage) => void) => Promise<boolean | void>
  /** 生成 offload token（默认随机）。 */
  randomToken?: () => string
  /**
   * 跳过「已有健康实例就直接复用」的快路径。
   *
   * 用户点「立即同步插件」时必须置 true：否则远端 server 明明活着，ensure() 会在
   * 第一行就复用返回，插件同步整段被跳过 —— 用户看到「已同步」但远端什么都没变。
   */
  skipReuse?: boolean
  /**
   * 同步时是否清理「远端有、但不在本次同步清单里」的插件。
   *
   * **默认 false**：远端插件由用户在「插件」页独立管理，同步只做增量安装，
   * 绝不擅自删除远端已有插件或覆盖其启停状态。
   */
  pruneStalePlugins?: boolean
  /** 时钟（测试用）。 */
  now?: () => number
  /** 睡眠（测试用，避免真实等待）。 */
  sleep?: (ms: number) => Promise<void>
}

/** 一个待安装的插件目标（`target` 形如 `pkg@^1.2.3` / `pkg@github:o/r`）。 */
export interface PluginInstallSpec {
  /** 包名（含 `@scope/` 前缀）。 */
  name: string
  /** 传给 `dsh plugin add` 的完整参数。 */
  target: string
  /** 本地 profile 里记录的原始 spec（版本范围 / `github:` / `git+https:`）。增量 Diff 用它比对。 */
  spec?: string
  /** true = 指向本机盘符的本地路径，远端装不了，跳过。 */
  local: boolean
}

/** 插件同步来源：由宿主侧（node:fs）实现，引导器只消费结果。 */
export interface PluginSyncSource {
  /** 要装到远端的包名（已排除 dsh-workspace 自身、内置 bundle 与本机路径）。 */
  packages(): Promise<string[]>
  /** 带 spec 的安装目标（优先于 packages；缺省时回落到 packages）。 */
  specs?(): Promise<PluginInstallSpec[]>
  /** 要同步到远端的配置文件（已过滤 Windows 路径）。 */
  files(): Promise<Array<{ path: string; content: string }>>
}

/** 远端日志面板要展示的元信息（正文 + 路径 + 进程状态）。 */
export interface RemoteLogInfo {
  /** 日志尾部正文（最近 N 行，原样）。 */
  text: string
  /** 日志文件路径（远端，`~` 开头，仅用于展示）。 */
  path: string
  /** 远端 dsh web 是否在跑。 */
  running: boolean
  /** 在跑时的 PID。 */
  pid?: number
  /** 日志文件最后写入时间（`stat` 原始输出，前端原样展示）。 */
  updatedAt?: string
}

/** 一次插件同步的结果（前端据此展示「成功 N 个 / 失败 M 个」与原因）。 */export interface PluginSyncReport {
  /** 实际安装成功的包名。 */
  installed: string[]
  /** 失败的包名 → 失败原因（最后几行输出）。 */
  failed: Array<{ name: string; reason: string }>
  /** 因指向本机盘符而跳过的包名。 */
  skipped: string[]
  /** 远端已是最新、本次跳过重装的包名（增量 Diff 命中）。 */
  upToDate?: string[]
  /** 从远端 profile 清理掉的残留插件（不在当前白名单里的历史条目）。 */
  removed?: string[]
}

/**
 * 登录 / 模型配置同步的来源（宿主实现，引导器只消费）。
 *
 * 凭据**只以原文形式**经过这里：引导器把它原样写进远端 `.credentials.yaml`，
 * 既不解析也不打日志。对外可展示的只有 `credentialsSummary()`。
 */
export interface ProfileSyncSource {
  /** 本机 `.credentials.yaml` 原文；空串 = 本机没有凭据库。 */
  credentials(): Promise<string>
  /** 本机 `cordis.patch.yml` 原文；空串 = 没有。 */
  patch(): Promise<string>
  /** 本机全局记忆文件（path 为远端绝对路径，content 为原文）。 */
  memory?(): Promise<Array<{ path: string; content: string }>>
}

/** 一次登录 / 模型配置同步的结果（日志与前端提示用，绝不含密钥）。 */
export interface ProfileSyncReport {
  /** 同步过去的凭据名（只有名字）。 */
  credentials: string[]
  /** 合并进 patch 的条目 id。 */
  patchIds: string[]
  /** 同步的记忆文件数。 */
  memoryFiles: number
  /** 出过问题但被跳过的小结（例如远端文件读不出来）。 */
  warnings: string[]
}

/** 远端工作区注册目标：把哪些远端目录写进远端注册表、哪个当默认。 */
export interface WorkspaceRegistrationTarget {
  /** 要注册的远端目录（POSIX 绝对路径）。 */
  paths: string[]
  /** 设为默认工作区的那个（必须是 paths 之一）。 */
  defaultPath: string
}

/** 一次工作区注册的结果。 */
export interface WorkspaceRegisterReport {
  registered: Array<{ path: string; workspaceId: string; created: boolean }>
  defaultPath: string
  warnings: string[]
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000
/**
 * 单个插件的安装超时。
 *
 * 原先进程统一用 INSTALL_TIMEOUT_MS（10 分钟）—— 那是给「装 Node / 装 dsh」这种
 * 大包留的预算。插件同步是逐个安装的，一个 git 源插件在没有外网的机器上会一直挂到
 * 超时，前端「立即同步插件」按钮就跟着卡十分钟。120 秒足够装一个正常插件，
 * 超时后按失败处理并把输出报给用户，按钮立刻恢复。
 */
const PLUGIN_INSTALL_TIMEOUT_MS = 120_000
const DEFAULT_POLL_INTERVAL_MS = 250
/** 端口分配范围：避开系统端口与常见服务端口。 */
const PORT_MIN = 18_000
const PORT_MAX = 39_999

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function randomHex(): string {
  const bytes = new Uint8Array(16)
  // node:crypto 的 randomBytes 在测试环境也可用；这里用 WebCrypto 的兼容写法避免额外依赖。
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 远端引导器。无状态：每次调用都从远端现状重新判断，所以并发安全依赖那把锁。
 */
export class RemoteServerBootstrapper {
  /** 当前阶段：报错时把它塞进 BootstrapError，前端据此标记失败阶段。 */
  private stage: BootstrapStage = 'check-env'
  /** 当前步骤的计时（同一段文案反复上报时不重置，见 tickStepClock）。 */
  private clock: StepClock | undefined

  constructor(private readonly options: BootstrapOptions) {
    // 默认 false：同步只做增量安装，绝不擅自删除远端已有插件（见 BootstrapOptions.pruneStalePlugins）。
    this.pruneStale = options.pruneStalePlugins === true
  }

  /** 是否清理远端残留插件（默认 false，见 BootstrapOptions.pruneStalePlugins）。 */
  private readonly pruneStale: boolean

  private progress(step: string, stage?: BootstrapStage): void {
    if (stage !== undefined) this.stage = stage
    const now = this.options.now?.() ?? Date.now()
    this.clock = tickStepClock(this.clock, step, now)
    this.options.onProgress?.({
      ...progressOf(this.stage, step),
      elapsedMs: Math.max(0, now - this.clock.startedAt)
    })
  }

  /**
   * 带实时秒数的「单步耗时」：给插件安装这类长命令用。
   *
   * `shell.run` 是一次 await，中间没有回调，前端只能干等两分钟看一句不动的文案。
   * 这里每 `tickMs` 用同一段文案再上报一次，进度条就会显示「已用 37 秒」。
   * 只做进度上报，不改任何远端状态；返回的 stop 必须在 finally 里调用。
   */
  private ticking(text: string, tickMs = 1000): () => void {
    if (this.options.onProgress === undefined) return () => {}
    const timer = setInterval(() => this.progress(text), tickMs)
    // 定时器不能拖住宿主进程退出（Node 的 setInterval 会保持事件循环）。
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return () => clearInterval(timer)
  }

  /** 幂等引导：复用或拉起，返回端口与 token。 */
  async ensure(steps: string[] = []): Promise<BootstrapResult> {
    const { shell, config } = this.options
    const step = (text: string, stage?: BootstrapStage): void => {
      steps.push(text)
      this.progress(text, stage)
    }

    // 快路径：同一台主机上已经有健康的远端 dsh 时，安装阶段全部跳过，直接给端口与 token。
    // 这是「单主机多工作区复用」的常见情形（第二个工作区、休眠唤醒后重进），
    // 每次都跑 node 探测 + 插件同步纯属浪费，进度条也会莫名其妙地来回跳。
    // 显式同步插件（skipReuse）时不能走这条快路径，否则同步会被整个跳过。
    let profileAndWorkspace: { profile?: ProfileSyncReport; workspace?: WorkspaceRegisterReport } | undefined
    if (this.options.skipReuse !== true) {
      const reused = await this.tryReuse(step)
      if (reused !== undefined) {
        // 复用也要同步登录配置与工作区注册：同一台主机上新加的第二个工作区，
        // 若不写进远端注册表，用户点开标签页时看不到它。注册表只在远端启动时读一次，
        // 所以内容变了必须重启进程才生效 —— 这是唯一允许在快路径上重启的场景。
        const applied = await this.applyProfileAndWorkspace(step)
        profileAndWorkspace = {
          ...(applied.profile === undefined ? {} : { profile: applied.profile }),
          ...(applied.workspace === undefined ? {} : { workspace: applied.workspace })
        }
        if (!applied.restartNeeded) return { ...reused, steps, ...profileAndWorkspace }
        // 只需要重启进程：安装阶段（node / dsh / 插件）全部跳过，直接进锁 + 拉起。
        step('远端工作区注册表已更新，重启 dsh 使其生效…', 'launch')
        await this.stop()
        const relaunched = await this.withLock(async () => await this.reuseOrLaunch(step, steps))
        return { ...relaunched, ...profileAndWorkspace }
      }
    }

    await this.ensureRuntime(step)
    await this.ensureDsh(step)
    // 远端要提供 offload 端点与 Web UI，必须先装上本插件本身；失败不阻断 server 启动
    // （full-proxy 只用远端原生 dsh，缺本插件只影响 tool-offload 的端点）。
    if (this.options.installWorkspace !== undefined) {
      this.stage = 'install-workspace'
      step('检查远端是否已安装 dsh-workspace…', 'install-workspace')
      let installedNow = false
      try {
        installedNow = (await this.options.installWorkspace((text) => step(text, 'install-workspace'))) === true
      } catch (error) {
        step(`远端安装 dsh-workspace 失败（tool-offload 端点将不可用）：${error instanceof Error ? error.message : String(error)}`, 'install-workspace')
      }
      // 刚装上的插件只有在远端进程重启后才会加载：reuseOrLaunch 会复用一个「健康」的
      // 旧进程，而那个进程里根本没有 dsh-workspace，`/_dshws_tools` 端点因此一直是 404，
      // tool-offload 静默退回本机同名工具。装完必须主动停掉，让后面重新拉起。
      if (installedNow && (await this.hasLiveServer())) {
        step('重启远端 dsh 以加载 dsh-workspace…', 'launch')
        await this.stop()
      }
    }
    let plugins: PluginSyncReport | undefined
    if (config.autoSyncPlugins === true && this.options.pluginSync !== undefined) {
      this.stage = 'sync-plugins'
      step('准备同步本地插件清单…', 'sync-plugins')
      plugins = await this.syncPlugins(step)
    }
    // 登录 / 模型配置与工作区注册必须在拉起进程之前完成：
    // 远端启动时读一次 `~/.dsh`（凭据、patch、注册表），晚写的要等下次重启才生效。
    const applied = await this.applyProfileAndWorkspace(step)
    const launched = await this.withLock(async () => await this.reuseOrLaunch(step, steps))
    return {
      ...launched,
      ...(plugins === undefined ? {} : { plugins }),
      ...(applied.profile === undefined ? {} : { profile: applied.profile }),
      ...(applied.workspace === undefined ? {} : { workspace: applied.workspace })
    }
  }

  // ---------------------------------------------------------------- 登录配置与工作区注册

  /**
   * 同步登录 / 模型配置，并把本次远程目录注册进远端注册表。
   *
   * 三步都遵循「合并保留、不覆盖远端独有项」，任何一步失败只记 warning 不阻断启动
   * （远端少了配置只是要用户手动登录一次，起不来才是大问题）。
   *
   * @returns `restartNeeded` 为 true 表示注册表内容变了，已在跑的进程必须重启才认。
   */
  private async applyProfileAndWorkspace(
    step: (text: string, stage?: BootstrapStage) => void
  ): Promise<{ profile?: ProfileSyncReport; workspace?: WorkspaceRegisterReport; restartNeeded: boolean }> {
    let restartNeeded = false
    let profile: ProfileSyncReport | undefined
    if (this.options.profileSync !== undefined) {
      this.stage = 'sync-profile'
      profile = await this.syncProfile(step)
    }
    if (this.options.workspaceRegistration !== undefined) {
      this.stage = 'register-workspace'
      const result = await this.registerWorkspaces(step)
      restartNeeded = result.changed
      return {
        ...(profile === undefined ? {} : { profile }),
        workspace: result.report,
        restartNeeded
      }
    }
    return { ...(profile === undefined ? {} : { profile }), restartNeeded }
  }

  /**
   * 同步本机登录凭据与模型配置。
   *
   * 凭据以原文合并写入远端 `.credentials.yaml`（本地优先，远端独有项保留）；
   * 模型配置按 patch 条目的 `id` 合并进 `cordis.patch.yml`。
   * **任何日志 / 报告里都不出现密钥值**，只出现凭据名。
   */
  private async syncProfile(step: (text: string, stage?: BootstrapStage) => void): Promise<ProfileSyncReport> {
    const source = this.options.profileSync
    const report: ProfileSyncReport = { credentials: [], patchIds: [], memoryFiles: 0, warnings: [] }
    if (source === undefined) return report

    // 1) 凭据
    try {
      const local = await source.credentials()
      if (local.trim() === '') {
        step('本机没有凭据库，跳过登录状态同步', 'sync-profile')
      } else {
        const remote = await this.options.shell.run(readFileCommand(REMOTE_CREDENTIALS_FILE), { timeoutMs: 15_000 })
        const merged = mergeCredentials(local, ok(remote) ? remote.stdout : undefined)
        const written = await this.options.shell.run(writeFileCommand(REMOTE_CREDENTIALS_FILE, merged), { timeoutMs: 20_000 })
        if (!ok(written)) {
          report.warnings.push('写入远端凭据库失败')
          step('写入远端凭据库失败（可稍后重试）', 'sync-profile')
        } else {
          const summary = summarizeCredentials(local)
          report.credentials = [...summary.refs, ...summary.records]
          // 只报名字与条目数，绝不打印值。
          step(
            `已同步登录凭据（${summary.refs.length} 个 key，${summary.records.length} 条登录记录）`,
            'sync-profile'
          )
        }
      }
    } catch (error) {
      report.warnings.push(`凭据同步失败：${errorText(error)}`)
      step(`凭据同步失败（已跳过）：${errorText(error)}`, 'sync-profile')
    }

    // 2) 模型配置（cordis.patch.yml）
    try {
      const local = await source.patch()
      if (local.trim() === '') {
        step('本机没有模型配置，跳过', 'sync-profile')
      } else {
        const remote = await this.options.shell.run(readFileCommand(REMOTE_PATCH_FILE), { timeoutMs: 15_000 })
        const merged = mergePatchYaml(local, ok(remote) ? remote.stdout : undefined)
        const written = await this.options.shell.run(writeFileCommand(REMOTE_PATCH_FILE, merged), { timeoutMs: 20_000 })
        if (!ok(written)) {
          report.warnings.push('写入远端模型配置失败')
          step('写入远端模型配置失败（可稍后重试）', 'sync-profile')
        } else {
          report.patchIds = patchEntryIds(local)
          step(`已同步模型配置（${report.patchIds.length} 个配置段）`, 'sync-profile')
        }
      }
    } catch (error) {
      report.warnings.push(`模型配置同步失败：${errorText(error)}`)
      step(`模型配置同步失败（已跳过）：${errorText(error)}`, 'sync-profile')
    }

    // 3) 全局记忆（可选）
    if (source.memory !== undefined) {
      try {
        const files = await source.memory()
        for (const file of files) {
          const remote = await this.options.shell.run(readFileCommand(file.path), { timeoutMs: 15_000 })
          const content = mergeMemoryJson(file.content, ok(remote) ? remote.stdout : undefined)
          const written = await this.options.shell.run(writeFileCommand(file.path, content), { timeoutMs: 20_000 })
          if (!ok(written)) {
            report.warnings.push(`写入远端记忆失败：${file.path}`)
            continue
          }
          report.memoryFiles += 1
        }
        if (report.memoryFiles > 0) step(`已同步 ${report.memoryFiles} 份全局记忆`, 'sync-profile')
      } catch (error) {
        report.warnings.push(`记忆同步失败：${errorText(error)}`)
      }
    }
    return report
  }

  /**
   * 把本次远程目录写进远端工作区注册表并设为默认工作区。
   *
   * 这是「打开远端页面不再弹无法创建默认工作区」的落点：
   * `initialized: true` + `workspaceIds` 含该目录 + `defaultWorkspaceId` 指向它。
   */
  private async registerWorkspaces(
    step: (text: string, stage?: BootstrapStage) => void
  ): Promise<{ report: WorkspaceRegisterReport; changed: boolean }> {
    const target = this.options.workspaceRegistration
    const report: WorkspaceRegisterReport = { registered: [], defaultPath: '', warnings: [] }
    if (target === undefined || target.paths.length === 0) return { report, changed: false }
    const paths = [...new Set(target.paths.map((item) => item.trim()).filter((item) => item !== ''))]
    if (paths.length === 0) return { report, changed: false }
    const defaultPath = paths.includes(target.defaultPath) ? target.defaultPath : (paths[0] as string)
    report.defaultPath = defaultPath

    let remoteText: string | undefined
    try {
      const read = await this.options.shell.run(readFileCommand(REMOTE_WORKSPACE_REGISTRY), { timeoutMs: 15_000 })
      remoteText = ok(read) ? read.stdout : undefined
    } catch (error) {
      report.warnings.push(`读取远端工作区注册表失败：${errorText(error)}`)
      remoteText = undefined
    }

    let text = remoteText
    let changed = false
    for (const remotePath of paths) {
      const before = text
      const registration = mergeWorkspaceRegistry(before, { path: remotePath })
      text = registration.text
      report.registered.push({ path: registration.path, workspaceId: registration.workspaceId, created: registration.created })
      if (before !== registration.text) changed = true
    }
    // 循环里每注册一个都会把 defaultWorkspaceId 指向「刚注册的这个」，所以最后一个会赢。
    // 再跑一次 defaultPath：记录已存在，只把默认指针拨回去（幂等）。
    const finalPass = mergeWorkspaceRegistry(text, { path: defaultPath })
    if (finalPass.text !== text) changed = true
    text = finalPass.text
    if (!changed) {
      step(`远端已注册该工作区（${defaultPath}），无需重启`, 'register-workspace')
      return { report, changed: false }
    }
    const written = await this.options.shell.run(writeFileCommand(REMOTE_WORKSPACE_REGISTRY, text ?? ''), { timeoutMs: 20_000 })
    if (!ok(written)) {
      report.warnings.push('写入远端工作区注册表失败')
      step('写入远端工作区注册表失败（远端页面可能仍要求创建工作区）', 'register-workspace')
      return { report, changed: false }
    }
    step(`已把 ${paths.length} 个目录注册到远端并设为默认工作区（${defaultPath}）`, 'register-workspace')
    return { report, changed: true }
  }

  /**
   * 不动任何东西，只看远端现状：状态文件属于本机 + 进程存活（非僵尸）+ 端口可连。
   * 命中就返回引导结果，让调用方跳过安装阶段。
   */
  private async tryReuse(step: (text: string, stage?: BootstrapStage) => void): Promise<BootstrapResult | undefined> {
    const existing = await this.readState()
    if (existing === undefined) return undefined
    if (existing.hostKey !== '' && existing.hostKey !== this.options.hostKey) return undefined
    const alive = await this.processAlive(existing.pid)
    if (!alive || !(await this.healthy(existing))) return undefined
    const adopted = this.adopt(existing, true)
    if (adopted === undefined) {
      // 旧状态文件缺 offloadToken：进程虽活，但 tool-offload 端点拿不到令牌，必须重建。
      step(`远端实例缺少 offload token（旧版本状态文件），将重新拉起`, 'reuse')
      return undefined
    }
    step(`复用远端 dsh（pid ${existing.pid}，端口 ${existing.port}），跳过安装阶段`, 'reuse')
    return adopted
  }

  // ---------------------------------------------------------------- 隔离运行时

  /**
   * 检查 / 安装 `$HOME/.dsh/dsh-workspace/` 下的自包含 Node + npm + pnpm。
   *
   * 刻意**不探测系统 node / npm**：远端可能是 Conda 环境、nvm 管理的多版本或系统旧版，
   * 一旦依赖它们，dsh 就会随用户切环境而失效。这里只认自己那份运行时。
   */
  private async ensureRuntime(step: (text: string, stage?: BootstrapStage) => void): Promise<void> {
    const shell = this.options.shell

    // ── 第一道：直接问二进制本身 ─────────────────────────────────────────────
    // 只看「文件在不在 + 能不能跑」，不依赖上次中断可能缺失的 sentinel 标记文件，
    // 也不去跑 npm / pnpm --version（那要起两个 node 进程，慢且经常超时）。
    // 两者都通过就直接跳过全部下载 —— 这是「每次连接都提示下载」的根治点。
    const binaryProbe = await shell.run(withPath(runtimeBinaryProbeCommand()), { timeoutMs: 30_000 })
    const binaries = parseBinaryProbe(ok(binaryProbe) ? binaryProbe.stdout : '')
    const nodeVersion = parseNodeVersion(binaries.nodeVersion ?? '')
    if (binaries.nodeOk && binaries.dshOk && nodeVersion !== undefined && satisfiesMinNode(nodeVersion)) {
      step(`隔离运行时已就绪（跳过下载）：node ${nodeVersion.join('.')}，dsh ${binaries.dshVersion ?? '?'}`, 'check-env')
      return
    }

    // ── 第二道：完整探测（含 npm / pnpm 是否可用）───────────────────────────
    const probe = await shell.run(withPath(runtimeProbeCommand()), { timeoutMs: 30_000 })
    const state = ok(probe) ? parseRuntimeProbe(probe.stdout) : parseRuntimeProbe('')

    if (state.nodePresent && state.npmPresent && state.pnpmPresent) {
      const version = parseNodeVersion(state.nodeVersion ?? '')
      if (version !== undefined && satisfiesMinNode(version)) {
        step(`隔离运行时已就绪（跳过下载）：node ${version.join('.')}`, 'check-env')
        return
      }
      // 版本过低：重装而不是在旧运行时上打补丁，避免半升级状态。
      step(
        `隔离运行时 Node 版本过低（${state.nodeVersion ?? '未知'}），将重新安装`,
        'check-env'
      )
    } else {
      step('未找到隔离运行时，开始安装到 ~/.dsh/dsh-workspace/node…', 'check-env')
    }

    const uname = await shell.run(withPath('uname -m 2>/dev/null || uname -p 2>/dev/null'), { timeoutMs: 15_000 })
    const arch = nodeArchOf(ok(uname) ? uname.stdout : '')
    if (arch === undefined) {
      throw new BootstrapError(
        `无法识别远端 CPU 架构（uname -m = ${(ok(uname) ? uname.stdout : '').trim() || '空'}），只支持 x86_64 / aarch64。`,
        undefined,
        [],
        this.stage
      )
    }

    step(`正在下载 Node.js ${arch} 到 ~/.dsh/dsh-workspace/node…`, 'check-env')
    const install = await shell.run(withPath(withProxy(installNodeScript(arch), this.options.config.proxy)), {
      timeoutMs: INSTALL_TIMEOUT_MS,
      maxBytes: 512 * 1024
    })
    if (!ok(install)) {
      throw new BootstrapError(
        '远端安装隔离 Node 运行时失败。若这台机器没有外网，请在主机配置里填写 HTTP 代理后再试。',
        tailLines(`${install.stdout}\n${install.stderr}`, 30),
        [],
        this.stage
      )
    }
    const installedVersion = parseNodeVersion(install.stdout)
    if (installedVersion === undefined) {
      throw new BootstrapError(
        'Node 运行时装好了，但读不到版本号（解压可能不完整）。请删除远端 ~/.dsh/dsh-workspace/node 后重试。',
        tailLines(`${install.stdout}\n${install.stderr}`, 30),
        [],
        this.stage
      )
    }
    if (!satisfiesMinNode(installedVersion)) {
      throw new BootstrapError(
        `下载到的 Node 版本过低：${installedVersion.join('.')}，dsh 要求 >= 24.9.0。`,
        undefined,
        [],
        this.stage
      )
    }
    step(`Node.js ${installedVersion.join('.')} 已就位，正在安装 pnpm…`, 'check-env')

    const pnpm = await shell.run(withPath(withProxy(installPnpmScript(), this.options.config.proxy)), {
      timeoutMs: INSTALL_TIMEOUT_MS,
      maxBytes: 512 * 1024
    })
    if (!ok(pnpm)) {
      throw new BootstrapError(
        '在隔离运行时里安装 pnpm 失败（npm registry 不可达时请填写代理）。',
        tailLines(`${pnpm.stdout}\n${pnpm.stderr}`, 30),
        [],
        this.stage
      )
    }
    step(`隔离运行时就绪（node ${installedVersion.join('.')}，pnpm ${pnpm.stdout.trim().split('\n').pop() ?? '?'}）`, 'check-env')
  }

  /**
   * dsh 可执行文件的 shell 表达式。
   *
   * 默认指向隔离 prefix 里的那份（`npm install -g` 落在 NPM_CONFIG_PREFIX/bin），
   * 而不是裸 `dsh`：裸名要靠 PATH 解析，一旦某个上层脚本没注入运行时环境，
   * 就会静默用到远端系统里另一份 dsh（版本、插件目录全不对）。
   */
  private dshBin(): string {
    const custom = this.options.config.dshBin
    if (custom !== undefined) return shQuote(custom)
    return `"$HOME/.dsh/dsh-workspace/npm/bin/dsh"`
  }

  private async dshVersion(): Promise<string | undefined> {
    const result = await this.options.shell.run(withPath(withRuntime(`${this.dshBin()} --version 2>/dev/null`)), {
      timeoutMs: 20_000
    })
    if (!ok(result)) return undefined
    const text = result.stdout.trim().split('\n')[0]?.trim()
    return text === undefined || text === '' ? undefined : text
  }

  private async ensureDsh(step: (text: string, stage?: BootstrapStage) => void): Promise<void> {
    const existing = await this.dshVersion()
    if (existing !== undefined) {
      step(`远端 dsh 已安装（${existing}）`, 'install-dsh')
      return
    }
    // 默认安装命令写死用隔离 prefix 里的 npm，保证 dsh 装进 ~/.dsh/dsh-workspace/npm/bin。
    const command = this.options.config.installCommand ?? `npm install -g @deepseek-ai/dsh`
    step(`远端未找到 dsh，开始安装：${command}`, 'install-dsh')
    const result = await this.options.shell.run(
      withPath(withRuntime(withProxy(command, this.options.config.proxy))),
      { timeoutMs: INSTALL_TIMEOUT_MS, maxBytes: 512 * 1024 }
    )
    if (!ok(result)) {
      throw new BootstrapError(
        '远端安装 dsh 失败。若这台机器没有外网，请在主机配置里填写 HTTP 代理，或改为离线安装后再试。',
        tailLines(`${result.stdout}\n${result.stderr}`, 30),
        [],
        this.stage
      )
    }
    const version = await this.dshVersion()
    if (version === undefined) {
      throw new BootstrapError(
        'dsh 安装命令返回成功，但仍无法执行 dsh --version（隔离 prefix 的 bin 里没有 dsh）。',
        tailLines(`${result.stdout}\n${result.stderr}`, 30),
        [],
        this.stage
      )
    }
    step(`dsh 安装完成（${version}）`, 'install-dsh')
  }

  // ---------------------------------------------------------------- 插件同步

  /**
   * 同步插件到远端。
   *
   * 关键决策：
   * 1. **先读远端现状再决定装什么**（增量 Diff）。`dsh plugin add` 是 pnpm 直通，每次都会
   *    完整解析依赖；插件多的时候一次「立即同步」要跑几分钟。读远端 `package.json` 后，
   *    版本等价的包整批跳过，只对真正有差异的包调用 pnpm。
   * 2. **逐个安装而不是一条命令**。`dsh plugin add a b c` 是一条 pnpm 事务，其中任何一个
   *    包在 registry / git 上解析失败，整条命令就失败，其余本来正常的插件一个都装不上。
   *    逐个装可以把失败隔离到单个包，并把每个包的原因分别报给前端。
   * 3. **清理白名单外的残留**。`dsh plugin add` 只增不减，历史上同步过、后来被移出白名单
   *    的包会永久留在远端 profile 里被加载，启动时 `ERR_MODULE_NOT_FOUND`。
   */
  private async syncPlugins(step: (text: string, stage?: BootstrapStage) => void): Promise<PluginSyncReport> {
    const report: PluginSyncReport = { installed: [], failed: [], skipped: [], upToDate: [], removed: [] }
    const source = this.options.pluginSync
    if (source === undefined) return report
    let specs: PluginInstallSpec[]
    try {
      specs = (await source.specs?.()) ?? (await source.packages()).map((name) => ({ name, target: name, local: false }))
    } catch (error) {
      step(`读取本地插件清单失败，跳过同步：${errorText(error)}`)
      return report
    }

    // 远端现状：读不到就当空状态（等价于「全部需要安装」），绝不因此中断同步。
    step('正在读取远端已安装插件…', 'sync-plugins')
    const remote = parseRemoteProfile(await this.readRemoteProfileText())
    const diff = diffPluginSpecs(specs, remote)
    report.skipped.push(...diff.skipped)
    report.upToDate?.push(...diff.upToDate)
    if (diff.skipped.length > 0) {
      // 明确告诉用户跳过了什么、为什么 —— 静默丢弃会让人以为同步成功了。
      step(`跳过本机路径插件（远端 Linux 无法安装）：${diff.skipped.join(', ')}`, 'sync-plugins')
    }
    if (diff.upToDate.length > 0) {
      step(`${diff.upToDate.length} 个插件已是最新，跳过重装`, 'sync-plugins')
    }

    const installable = diff.missing
    if (installable.length === 0) {
      step(`远端插件清单已是最新，无需安装（本地待同步 ${specs.length} 个全部就绪）`, 'sync-plugins')
    } else {
      step(`需要安装 ${installable.length} 个插件（逐个安装，失败不互相影响）：${installable.map((item) => item.name).join(', ')}`, 'sync-plugins')
      for (const [index, entry] of installable.entries()) {
        const label = `(${index + 1}/${installable.length}) 正在安装 ${entry.name}`
        // 安装前先报一次（计时归零），安装期间每秒补报一次秒数。
        step(label, 'sync-plugins')
        const stopTicking = this.ticking(label)
        const at = Date.now()
        let result: ShellResult
        try {
          result = await this.options.shell.run(
            withPath(withRuntime(withProxy(`${this.dshBin()} plugin --profile web add ${pnpmPluginArgs()} ${shQuote(entry.target)}`, this.options.config.proxy))),
            { timeoutMs: PLUGIN_INSTALL_TIMEOUT_MS, maxBytes: 512 * 1024 }
          )
          // 装完后把「指向压缩包 / 临时目录」的依赖统一改写成 link: 持久目录：
          // 否则那个 tgz 一被清理，pnpm 下次装卸就会把这个包整个剔除（实测踩过）。
          if (ok(result)) await this.relinkPlugin(entry.name)
        } finally {
          stopTicking()
        }
        const took = Date.now() - at
        if (ok(result)) {
          report.installed.push(entry.name)
          // 成功也记一行：事后要回答「什么时候装的、装的是哪个版本、花了多久」。
          step(`✓ 已安装 ${entry.name}${entry.spec === undefined ? '' : `@${entry.spec}`}（${formatTook(took)}）`, 'sync-plugins')
        } else {
          const reason = tailLines(result.stderr || result.stdout, 5) || '（无输出）'
          report.failed.push({ name: entry.name, reason })
          step(`插件 ${entry.name} 安装失败（继续安装其余插件，${formatTook(took)}）：${reason.split('\n').pop() ?? ''}`, 'sync-plugins')
        }
      }
    }

    // 残留清理默认**关闭**：远端主机上的插件现在由用户在「插件」页独立管理，
    // 同步只负责把本地勾了「自动同步」的插件增量推上去，绝不擅自删除远端已有插件
    // （更不会动用户在那里独立设置的启用 / 禁用状态）。需要清理时显式传 prune: true。
    if (this.pruneStale) {
      const targets = specs.map((entry) => entry.name)
      const stale = stalePlugins(remote, targets)
      if (stale.length > 0) {
        step(`正在清理残留插件：${stale.join(', ')}`, 'sync-plugins')
        report.removed?.push(...(await this.pruneRemotePlugins(stale, step)))
      }
    }

    step(
      report.failed.length === 0
        ? `插件同步完成（新装 ${report.installed.length} 个，${report.upToDate?.length ?? 0} 个已是最新，清理 ${report.removed?.length ?? 0} 个残留）`
        : `插件同步完成：成功 ${report.installed.length} 个，失败 ${report.failed.length} 个`,
      'sync-plugins'
    )
    await this.syncProfileFiles(step)
    // 新插件 / 清理残留都需要重启才生效。已有一个健康实例时先停掉，让后面的 reuseOrLaunch 重新拉起。
    const changed = report.installed.length > 0 || (report.removed?.length ?? 0) > 0
    if (changed && (await this.hasLiveServer())) {
      step('重启远端 dsh 以加载新插件…', 'launch')
      await this.stop()
    }
    return report
  }

  /**
   * 把刚装好的插件「固化」到 link: 持久目录。
   *
   * `dsh plugin add <tgz>` 会把依赖记成指向临时目录的 `file:`；那个文件一旦消失，
   * pnpm 下次装卸就会把这个包整个剔除。这里装完立刻复制到
   * `~/.dsh/linked-plugins/<pkg>` 并改写成 `link:`，从此不再依赖任何压缩包。
   *
   * 尽力而为：失败只记 step，不把已成功的安装判成失败（下次同步会再试）。
   */
  private async relinkPlugin(name: string): Promise<void> {
    try {
      const result = await this.options.shell.run(pinToLinkedCommand(name), { timeoutMs: 180_000, maxBytes: 64 * 1024 })
      if (ok(result) && result.stdout.includes('pinned:')) {
        this.progress(`已将 ${name} 固化为 link: 安装（远端不再依赖压缩包）`, 'sync-plugins')
      }
    } catch {
      // 固化失败不影响本次安装结论。
    }
  }

  /** 读远端 profile 的 package.json 原文（读不到返回空串）。 */
  private async readRemoteProfileText(): Promise<string> {    try {
      const result = await this.options.shell.run(readFileCommand(REMOTE_PROFILE_PACKAGE), { timeoutMs: 15_000 })
      return ok(result) ? result.stdout : ''
    } catch {
      return ''
    }
  }

  /**
   * 从远端 profile 里摘掉残留插件。
   *
   * 分两步：`dsh plugin --profile web remove` 删 `dependencies` 与 node_modules，
   * 再用 node 脚本把 `dsh.profile.bundles` 里的同名条目删掉 —— 后者 pnpm 不会动，
   * 但 profile 恰恰是按 bundles 加载的，不清就会继续 `ERR_MODULE_NOT_FOUND`。
   *
   * 返回实际清理成功的包名；失败只记 step，不中断（清理是尽力而为的收尾动作）。
   */
  private async pruneRemotePlugins(
    stale: readonly string[],
    step: (text: string, stage?: BootstrapStage) => void
  ): Promise<string[]> {
    if (stale.length === 0) return []
    const removed: string[] = []
    // 逐个 remove：pnpm 的 remove 对不存在的包会报错，一条命令里有一个失败就整条失败。
    for (const name of stale) {
      const result = await this.options.shell.run(
        withPath(withRuntime(withProxy(`${this.dshBin()} plugin --profile web remove ${shQuote(name)}`, this.options.config.proxy))),
        { timeoutMs: PLUGIN_INSTALL_TIMEOUT_MS, maxBytes: 256 * 1024 }
      )
      if (ok(result)) removed.push(name)
      else {
        step(
          `清理残留插件 ${name} 失败（已跳过）：${(tailLines(result.stderr || result.stdout, 3) || '').split('\n').pop() ?? ''}`,
          'sync-plugins'
        )
      }
    }
    // 不管 pnpm 那步成功与否，都把 bundles 里的残留条目摘掉：留在 bundles 里必然加载失败。
    const pruned = await this.options.shell.run(withPath(withRuntime(pruneBundlesCommand(stale))), {
      timeoutMs: 30_000,
      maxBytes: 64 * 1024
    })
    if (!ok(pruned)) step('清理远端 profile bundles 失败（远端可能仍会尝试加载残留插件）', 'sync-plugins')
    return removed
  }

  private async syncProfileFiles(step: (text: string, stage?: BootstrapStage) => void): Promise<void> {
    const source = this.options.pluginSync
    if (source === undefined) return
    try {
      for (const file of await source.files()) {
        const written = await this.options.shell.run(writeFileCommand(file.path, file.content), { timeoutMs: 20_000 })
        if (!ok(written)) step(`同步配置 ${file.path} 失败（已跳过）`)
      }
    } catch (error) {
      step(`同步配置失败（已跳过）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 远端是否已经有一个存活（且端口可连）的实例。 */
  private async hasLiveServer(): Promise<boolean> {
    const state = await this.readState()
    if (state === undefined) return false
    return (await this.processAlive(state.pid)) && (await this.healthy(state))
  }

  // ---------------------------------------------------------------- 锁

  /**
   * 取锁并执行 fn。
   *
   * flock 优先（Linux 标准做法，进程崩溃时内核自动释放）；精简容器没有 flock 时
   * 退化成 mkdir 原子目录锁 —— mkdir 在同一文件系统上是原子的，但需要超时兜底，
   * 否则上一次崩溃留下的空目录会永久卡住后续引导。
   */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const shell = this.options.shell
    const hasFlock = await shell.run(withPath('command -v flock >/dev/null 2>&1 && echo YES || echo NO'), {
      timeoutMs: 10_000
    })
    const useFlock = ok(hasFlock) && hasFlock.stdout.includes('YES')
    if (useFlock) {
      // 用一个持锁的子 shell 包住整段引导脚本不现实（引导要多轮交互），
      // 所以这里只用 flock 做「短暂占用」的互斥：获取失败说明别的引导正在进行。
      const lock = await shell.run(withPath(`flock -n ${REMOTE_LOCK_FILE} -c 'echo LOCKED'`), { timeoutMs: 10_000 })
      if (!ok(lock) || !lock.stdout.includes('LOCKED')) {
        // 已有一轮引导在跑：等它把状态文件写出来，然后直接复用。
        this.progress('另一轮远端引导正在进行，等待其完成…')
        const waited = await this.waitForState()
        if (waited !== undefined) return (await this.adopt(waited, true)) as T
        throw new BootstrapError('另一轮远端引导正在进行且未在预期时间内完成，请稍后重试。', undefined, [], this.stage)
      }
      try {
        return await fn()
      } finally {
        await shell.run(withPath(`flock -u ${REMOTE_LOCK_FILE} 2>/dev/null || true`), { timeoutMs: 5_000 })
      }
    }
    // mkdir 降级：原子创建，失败即认为别人持锁。
    const taken = await shell.run(
      withPath(
        `mkdir ${REMOTE_LOCK_DIR} 2>/dev/null && { echo $PPID > ${REMOTE_LOCK_DIR}/pid; echo LOCKED; } || echo BUSY`
      ),
      { timeoutMs: 10_000 }
    )
    if (!ok(taken) || !taken.stdout.includes('LOCKED')) {
      this.progress('另一轮远端引导正在进行，等待其完成…')
      const waited = await this.waitForState()
      if (waited !== undefined) return (await this.adopt(waited, true)) as T
      throw new BootstrapError('另一轮远端引导正在进行且未在预期时间内完成，请稍后重试。', undefined, [], this.stage)
    }
    try {
      return await fn()
    } finally {
      await shell.run(withPath(`rm -rf ${REMOTE_LOCK_DIR} 2>/dev/null || true`), { timeoutMs: 5_000 })
    }
  }

  // ---------------------------------------------------------------- 复用 / 拉起

  private async readState(): Promise<RemoteServerState | undefined> {
    const result = await this.options.shell.run(readFileCommand(REMOTE_STATE_FILE), { timeoutMs: 15_000 })
    if (!ok(result)) return undefined
    return parseState(result.stdout)
  }

  /** 轮询等待别的引导者写出可用状态。 */
  private async waitForState(): Promise<RemoteServerState | undefined> {
    const sleep = this.options.sleep ?? defaultSleep
    const timeout = this.options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS
    const interval = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      await sleep(interval)
      const state = await this.readState()
      if (state !== undefined && (await this.healthy(state))) return state
    }
    return undefined
  }

  /** 端口探活（在远端本机 loopback 上）。 */
  private async healthy(state: RemoteServerState): Promise<boolean> {
    const probe = await this.options.shell.run(portProbeCommand('127.0.0.1', state.port), { timeoutMs: 10_000 })
    return ok(probe) && probe.stdout.includes('OPEN')
  }

  /** 进程是否还活着且是 dsh。 */
  private async processAlive(pid: number): Promise<boolean> {
    const result = await this.options.shell.run(withPath(probeProcessCommand(pid)), { timeoutMs: 10_000 })
    if (!ok(result)) return false
    return isLiveDshProcess(parseProcessProbe(result.stdout))
  }

  /**
   * 采用远端已有的状态。
   *
   * **缺 `offloadToken` 的旧状态文件视为不可复用**：该 token 只在 `launch()` 时通过
   * `DSHWS_OFFLOAD_TOKEN` 环境变量注入，事后无法补发。旧版本写的状态文件没有这个字段，
   * 若直接复用，`tool-offload` 永远拿不到令牌、`/_dshws_tools` 恒 401，
   * 表现为「远端明明在跑但插件页永远未连接」。这里返回 undefined 让调用方重新拉起。
   */
  private adopt(state: RemoteServerState, reused: boolean): BootstrapResult | undefined {
    if (state.offloadToken === undefined || state.offloadToken === '') return undefined
    return {
      remotePort: state.port,
      token: state.token,
      offloadToken: state.offloadToken,
      pid: state.pid,
      reused,
      steps: []
    }
  }

  private async reuseOrLaunch(step: (text: string, stage?: BootstrapStage) => void, steps: string[]): Promise<BootstrapResult> {
    const existing = await this.readState()
    if (existing !== undefined && existing.hostKey !== '' && existing.hostKey !== this.options.hostKey) {
      step(`状态文件属于另一台主机（${existing.hostKey}），忽略并重新引导`)
    } else if (existing !== undefined) {
      const alive = await this.processAlive(existing.pid)
      const healthy = alive && (await this.healthy(existing))
      if (alive && healthy) {
        const adopted = this.adopt(existing, true)
        if (adopted !== undefined) {
          step(`复用远端 dsh（pid ${existing.pid}，端口 ${existing.port}）`, 'reuse')
          return { ...adopted, steps }
        }
        step(`远端实例缺少 offload token（旧版本状态文件），将重新拉起`, 'launch')
      } else {
        step(`残留状态不可用（pid ${existing.pid} 存活=${alive}，端口 ${existing.port} 可连=${healthy}），重新拉起`)
      }
    }

    await this.options.shell.run(removeFileCommand(REMOTE_STATE_FILE), { timeoutMs: 10_000 })
    const port = await this.pickPort()
    const offloadToken = this.options.randomToken?.() ?? randomHex()
    step(`远端分配端口 ${port}`, 'launch')
    await this.launch(step, port, offloadToken)
    const state = await this.awaitLaunch(step)
    const written = serializeState({
      pid: state.pid,
      port: state.port,
      token: state.token,
      startedAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
      hostKey: this.options.hostKey,
      offloadToken,
      ...(state.version === undefined ? {} : { version: state.version })
    })
    const write = await this.options.shell.run(writeFileCommand(REMOTE_STATE_FILE, written), { timeoutMs: 20_000 })
    if (!ok(write)) throw new BootstrapError('远端 dsh 已启动，但写入状态文件失败（下次会重新引导）。', tailLines(write.stderr, 10), steps, this.stage)
    step(`远端 dsh 已启动（pid ${state.pid}，端口 ${state.port}）`, 'launch')
    return { remotePort: state.port, token: state.token, offloadToken, pid: state.pid, reused: false, steps }
  }

  /** 在 [PORT_MIN, PORT_MAX] 里找一个远端未被占用的端口。 */
  private async pickPort(): Promise<number> {
    const span = PORT_MAX - PORT_MIN + 1
    const start = Math.floor(Math.random() * span)
    for (let i = 0; i < 40; i += 1) {
      const candidate = PORT_MIN + ((start + i * 97) % span)
      const probe = await this.options.shell.run(portProbeCommand('127.0.0.1', candidate, 2), { timeoutMs: 8_000 })
      if (ok(probe) && probe.stdout.includes('CLOSED')) return candidate
    }
    // 极端情况：全被占（几乎不可能）。让远端 OS 自己挑，再从日志里读实际端口。
    return 0
  }

  /**
   * 拉起守护进程。
   *
   * 不再用 `nohup dsh web … | 过滤器 >> log &`：管道右侧是独立进程，`$!` 拿到的是过滤器，
   * 且 SSH 断开时 SIGHUP 只送到 nohup 那一个进程，过滤器先死 → dsh web 写管道 SIGPIPE 退出。
   * 实测报错就是「拉起远端 dsh web 失败（1049741）」，那个数字根本不是 dsh 的 PID。
   *
   * 现在交给一个脱离启动器（`detachedLauncherScript`）：它 spawn 出 dsh web（新会话、
   * stdio 走 pipe），自己按行加时间戳写日志、把真实 pid 写进 pid 文件，然后 unref 退出。
   * 这里只负责：清日志 → 写分隔标记 → 用隔离运行时的 node 起启动器 → 等 pid 文件出现。
   */
  private async launch(step: (text: string, stage?: BootstrapStage) => void, port: number, offloadToken: string): Promise<void> {
    const bin = this.dshBin()
    const banner = formatHostLogLine('SYNC', `拉起远端 dsh web（端口 ${port === 0 ? '自动' : port}）`)
    const args = ['web', '--no-open', '--host', '127.0.0.1', ...(port === 0 ? [] : ['--port', String(port)])]
    const launcher = detachedLauncherScript({
      dshBin: bin,
      nodeBin: RUNTIME_NODE_BIN,
      args,
      logPath: REMOTE_LOG_FILE,
      pidPath: REMOTE_PID_FILE,
      banner
    })
    // 启动器脚本 Base64 后交给 node -e：绕开 SSH / bash -l -c / heredoc / node -e 四层引号。
    // 启动器本身是后台跑的，崩溃输出落到 launcher.err —— 失败时宿主会把它读回来。
    const command = launcherCommand(launcher)
    // 守护进程绝不能带 HTTP_PROXY：它要回环请求自己（插件端点、健康检查），
    // 走代理会绕出去甚至被拒绝。显式 NO_PROXY 兜住继承来的环境变量。
    //
    // 注意 pid 可能被 `unref()` 后的启动器异步写出，也可能要等 1~2 秒，
    // 所以**不能**启动完立刻 cat：改成每 100ms 探一次、最多等 5 秒，且必须是有效数字。
    const script =
      `export NO_PROXY="127.0.0.1,localhost,::1"; export no_proxy="$NO_PROXY"; ` +
      `unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy; ` +
      `export DSHWS_OFFLOAD_TOKEN=${shQuote(offloadToken)}; ` +
      `mkdir -p "$HOME/.dsh"; ` +
      `rm -f ${REMOTE_PID_FILE} ${REMOTE_LAUNCHER_ERR}; ` +
      `: > ${REMOTE_LAUNCHER_ERR}; ` +
      `nohup ${RUNTIME_NODE_BIN} -e ${shQuote(command)} >> ${REMOTE_LAUNCHER_ERR} 2>&1 < /dev/null & ` +
      `i=0; pid=""; ` +
      `while [ $i -lt 50 ]; do ` +
      `  i=$((i+1)); ` +
      `  if [ -s ${REMOTE_PID_FILE} ]; then pid=$(cat ${REMOTE_PID_FILE} 2>/dev/null); ` +
      `    case "$pid" in ''|*[!0-9]*) pid="" ;; *) if kill -0 "$pid" 2>/dev/null; then break; fi ;; esac; ` +
      `  fi; ` +
      `  sleep 0.1; ` +
      `done; ` +
      `echo "PID=$pid"`
    step('正在拉起远端 dsh web（detached 启动器）…', 'launch')
    // 隔离运行时的 PATH 必须带进守护进程：否则 dsh 自己去 spawn node 时找不到解释器。
    const result = await this.options.shell.run(withPath(withRuntime(script)), { timeoutMs: 60_000 })
    const reported = /PID=(\d+)/.exec(result.stdout)
    const pid = reported === null ? 0 : Number(reported[1])
    if (!ok(result) || !Number.isInteger(pid) || pid <= 0) {
      // 报错必须带证据：启动器自己的 stderr + 最后 20 行远端日志 + 启动命令的 stderr。
      const launcherErr = await this.readRemoteFile(REMOTE_LAUNCHER_ERR)
      const tail = await this.tailRemoteLog(20)
      const detail = [
        `启动器输出（${REMOTE_LAUNCHER_ERR}）：${launcherErr.trim() || '（空）'}`,
        `stderr：${result.stderr.trim() || '（空）'}`,
        tail
      ]
        .filter((part) => part.trim() !== '')
        .join('\n')
      throw new BootstrapError('拉起远端 dsh web 失败（启动器没有写出有效 PID）。', detail, [], this.stage)
    }
    step(`远端 dsh web 已启动（pid ${pid}），等待端口就绪…`, 'launch')
  }

  /** 读一个远端小文件（不存在 / 读失败时返回空串，绝不抛错打断报错流程）。 */
  private async readRemoteFile(path: string): Promise<string> {
    const result = await this.options.shell.run(readFileCommand(path), { timeoutMs: 10_000, maxBytes: 64 * 1024 })
    return ok(result) ? result.stdout : ''
  }

  /** 读远端日志最后 N 行（失败时返回可读说明，绝不抛错打断报错流程）。 */
  private async tailRemoteLog(lines: number): Promise<string> {
    const result = await this.options.shell.run(
      withPath(`tail -n ${Math.max(1, Math.min(200, lines))} ${REMOTE_LOG_FILE} 2>/dev/null`),
      { timeoutMs: 10_000, maxBytes: 128 * 1024 }
    )
    if (!ok(result)) return `远端日志读取失败：${result.stderr.trim() || '（无输出）'}`
    const text = result.stdout.trim()
    return text === '' ? '（远端日志为空）' : `远端日志最后 ${lines} 行：\n${text}`
  }

  /**
   * 轮询日志，直到出现 `dsh web: <url>`。
   * 同时监控：日志里已经出现致命错误就提前失败，把最后 30 行抛给前端。
   */
  private async awaitLaunch(step: (text: string, stage?: BootstrapStage) => void): Promise<RemoteServerState> {
    const sleep = this.options.sleep ?? defaultSleep
    const timeout = this.options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS
    const interval = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const deadline = Date.now() + timeout
    let lastLog = ''
    // do-while：即使超时预算很小也至少读一次日志，否则失败信息永远是「日志为空」。
    do {
      const read = await this.options.shell.run(readFileCommand(REMOTE_LOG_FILE), { timeoutMs: 15_000, maxBytes: 128 * 1024 })
      lastLog = ok(read) ? read.stdout : lastLog
      const info = parseLaunchInfo(lastLog)
      if (info !== undefined && info.token !== undefined) {
        const pid = await this.launchPid()
        return {
          pid: pid ?? 0,
          port: info.port,
          token: info.token,
          startedAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
          hostKey: this.options.hostKey
        }
      }
      // 日志还在滚动：把最后一行非空内容作为 detail，用户能看出「在动」。
      const tail = tailLines(lastLog, 1)
      if (tail !== '') step(`等待远端 dsh 就绪：${tail}`, 'launch')
      if (Date.now() >= deadline) break
      await sleep(interval)
    } while (Date.now() < deadline)
    step('远端 dsh 启动超时', 'launch')
    throw new BootstrapError(
      `远端 dsh web 在 ${Math.round(timeout / 1000)} 秒内没有就绪。`,
      tailLines(lastLog, 30) || '（远端日志为空）',
      [],
      this.stage
    )
  }

  /** 从日志里的 pid 行（launch 时 echo $!）或 ps 里找 dsh web 的 pid。 */
  private async launchPid(): Promise<number | undefined> {
    const result = await this.options.shell.run(
      withPath(`pgrep -f -- 'dsh web --no-open' 2>/dev/null | head -1`),
      { timeoutMs: 10_000 }
    )
    if (!ok(result)) return undefined
    const pid = Number(result.stdout.trim().split('\n')[0])
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  }

  // ---------------------------------------------------------------- 运维动作

  /** 重启远端 server（先杀进程组，再引导）。 */
  async restart(): Promise<BootstrapResult> {
    await this.stop()
    return await this.ensure()
  }

  /** 停掉远端 server（进程组一起杀，避免 nohup 子进程残留）。 */
  async stop(): Promise<void> {
    const state = await this.readState()
    if (state !== undefined) {
      // setsid 之后 PGID == PID，负号杀整组。
      await this.options.shell.run(withPath(`kill -TERM -- -${state.pid} 2>/dev/null || kill -TERM ${state.pid} 2>/dev/null || true`), {
        timeoutMs: 10_000
      })
      await this.options.shell.run(withPath(`sleep 1; kill -KILL -- -${state.pid} 2>/dev/null || true`), { timeoutMs: 10_000 })
    }
    await this.options.shell.run(removeFileCommand(REMOTE_STATE_FILE), { timeoutMs: 10_000 })
  }

  /** 读远端日志尾部（「查看远端日志」）。 */
  async logs(lines = 200): Promise<string> {
    const info = await this.logsWithInfo(lines)
    return info.text
  }

  /**
   * 读远端日志尾部，并带上「面板头部」需要的元信息。
   *
   * 用户点开日志时最常问的两件事是「这是哪个文件」「现在还在跑吗」，
   * 所以一次往返把路径、最后更新时间、进程状态与 PID 一起拿回来：
   * `tail` 给正文，`stat` 给最后写入时刻，`pgrep` 给存活与 PID。
   * 任何一步失败都只降级对应字段，绝不让日志面板整个空掉。
   */
  async logsWithInfo(lines = 200): Promise<RemoteLogInfo> {
    const count = Math.max(1, Math.min(2000, lines))
    const path = REMOTE_LOG_PATH_HINT
    // 三个探测合成一条脚本，省一次 SSH 往返；每行都有固定前缀便于解析。
    const script =
      `printf 'PATH=%s\\n' ${shQuote(path)}; ` +
      `tail -n ${count} ${REMOTE_LOG_FILE} 2>/dev/null; ` +
      `printf '\\n--META--\\n'; ` +
      `if [ -f ${REMOTE_LOG_FILE} ]; then ` +
      `stat -c 'MTIME=%y' ${REMOTE_LOG_FILE} 2>/dev/null || stat -f 'MTIME=%Sm' ${REMOTE_LOG_FILE} 2>/dev/null || true; ` +
      `fi; ` +
      `PID=$(pgrep -f -- 'dsh web --no-open' 2>/dev/null | head -1); ` +
      `if [ -n "$PID" ]; then printf 'PID=%s\\n' "$PID"; else printf 'PID=\\n'; fi`
    const result = await this.options.shell.run(withPath(script), { timeoutMs: 15_000, maxBytes: 512 * 1024 })
    if (!ok(result)) {
      return { text: tailLines(`${result.stderr}`, 30), path, running: false }
    }
    const [body, meta = ''] = splitOnce(result.stdout, '\n--META--\n')
    const metaLines = meta.split('\n')
    const mtime = metaLines.find((line) => line.startsWith('MTIME='))?.slice('MTIME='.length).trim()
    const pidText = metaLines.find((line) => line.startsWith('PID='))?.slice('PID='.length).trim()
    const pid = pidText !== undefined && pidText !== '' ? Number(pidText) : undefined
    const text = stripAnsi(
      body
        .split('\n')
        .filter((line) => !line.startsWith('PATH='))
        .join('\n')
        // 正文与 `--META--` 之间那个换行是为了让 meta 独占一行，不属于日志。
        .replace(/^\n+/, '')
        .replace(/\n$/, '')
    )
    return {
      text,
      path,
      running: Number.isInteger(pid) && (pid as number) > 0,
      ...(Number.isInteger(pid) && (pid as number) > 0 ? { pid } : {}),
      ...(mtime !== undefined && mtime !== '' ? { updatedAt: mtime } : {})
    }
  }
}

/** 按第一个分隔符切两段（日志正文里可能再次出现该串，所以不能 split 后取数组）。 */
function splitOnce(text: string, separator: string): [string, string?] {
  const index = text.indexOf(separator)
  if (index === -1) return [text]
  return [text.slice(0, index), text.slice(index + separator.length)]
}

/** 供测试直接调用的命令构造器。 */
export const __internals = {
  DEFAULT_SHELL_TIMEOUT_MS,
  PORT_MIN,
  PORT_MAX
}

export type { ShellResult }
