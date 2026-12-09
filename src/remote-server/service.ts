/*
 * @Description: 远端 Server 服务编排 —— 引导 + 隧道 + 状态，供网关 / 代理 / 工具卸载共用
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/service.ts
 *
 * 一台主机（hostKey = user@host:port）只有一条记录：{ remotePort, localPort, token, 引导状态 }。
 * 同一主机的所有工作区共享它 —— 这就是「单主机多工作区复用」的落点。
 */
import {
  BootstrapError,
  RemoteServerBootstrapper,
  type BootstrapResult,
  type PluginSyncReport,
  type PluginSyncSource,
  type ProfileSyncReport,
  type ProfileSyncSource,
  type RemoteLogInfo,
  type WorkspaceRegisterReport,
  type WorkspaceRegistrationTarget
} from './bootstrapper.js'
import { hostKeyOf, type RemoteServerConfig } from './config.js'
import type { RemoteShell } from './shell.js'
import { TunnelManager, type TunnelDialer, type TunnelPhase } from './tunnel-manager.js'
import { mergeProgress, progressOf, type BootstrapProgress, type BootstrapStage } from './progress.js'
import { formatHostLogLine, type RemoteServerState } from './state.js'
import { randomUUID } from 'node:crypto'

export type { RemoteLogInfo } from './bootstrapper.js'

/** 前端看到的状态（比隧道状态多一层「引导」语义）。 */
export type ServerPhase = 'idle' | 'bootstrapping' | 'connecting' | 'ready' | 'reconnecting' | 'error'

export interface ServerStatus {
  hostKey: string
  hostId: string
  phase: ServerPhase
  submode: 'full-proxy' | 'tool-offload'
  remotePort?: number
  localPort?: number
  /** 已连接时的直接访问地址（新标签页入口）。 */
  url?: string
  /** 引导 / 连接过程的最新一步（「初始化远端中...」的副标题）。 */
  step?: string
  /** 进度百分比（0–100）。 */
  progress?: number
  /** 当前阶段标识。 */
  stage?: BootstrapStage
  /** 当前正在执行的命令 / 最近一行日志。 */
  detail?: string
  /** 失败发生在哪个阶段。 */
  errorStage?: BootstrapStage
  /** 当前生效的远端安装代理（空 = 不使用代理）。 */
  proxy?: string
  reconnectCount: number
  lastError?: string
  /** 远端日志尾部（仅错误时填充，供前端展开）。 */
  logTail?: string
  /** 最近一次同步的登录 / 模型配置摘要（只有名字，绝不含密钥）。 */
  profile?: ProfileSyncReport
  /** 最近一次远端工作区注册结果。 */
  workspace?: WorkspaceRegisterReport
}

/** 连接日志的可选元信息（耗时 / 关联 id / 结构化字段）。 */
export interface LogMeta {
  durationMs?: number
  opId?: string
  extra?: Record<string, unknown>
}

export interface RemoteServerServiceDeps {
  /** 取某主机的 shell（引导用）。 */
  shellFor(hostId: string): RemoteShell
  /** 取某主机的隧道拨号器。 */
  dialerFor(hostId: string): TunnelDialer
  /** 远端端口探活（隧道健康检查用）。 */
  probeFor?(hostId: string): (remotePort: number) => Promise<boolean>
  /** 插件同步来源（undefined = 不同步）。 */
  pluginSyncFor?(hostId: string): PluginSyncSource | undefined
  /** 登录 / 模型配置同步来源（undefined = 不同步）。 */
  profileSyncFor?(hostId: string): ProfileSyncSource | undefined
  /**
   * 该主机下要注册进远端注册表的目录（undefined = 不注册）。
   *
   * 由宿主按 hostKey 汇总所有绑定，而不是只看「当前这个」：同一台机器上的多个工作区
   * 应该一次性都出现在远端侧边栏里，否则用户每切一个目录就要重新引导一次。
   */
  workspaceRegistrationFor?(hostId: string): WorkspaceRegistrationTarget | undefined
  /** 在远端安装本插件（宿主实现：npm pack + SFTP 上传）。不传 = 跳过。 */
  /** 返回 true 表示本次真的安装了（而非已装跳过），引导器据此决定是否重启远端进程。 */
  installWorkspace?(hostId: string, step: (text: string) => void): Promise<boolean | void>
  /**
   * 写一行连接日志。
   *
   * @param detail 附加正文（多行缩进展示）
   * @param meta 耗时 / 关联 id / 结构化字段（可选，用于把一次操作的多行归组与计时）
   */
  log?(hostId: string, message: string, detail?: string, meta?: LogMeta): void
  onStatus?(status: ServerStatus): void
  /** 测试注入。 */
  createBootstrapper?(options: ConstructorParameters<typeof RemoteServerBootstrapper>[0]): RemoteServerBootstrapper
  tunnelManager?: TunnelManager
}

interface Entry {
  hostKey: string
  hostId: string
  config: RemoteServerConfig
  phase: ServerPhase
  remotePort: number | undefined
  localPort: number | undefined
  token: string | undefined
  offloadToken: string | undefined
  step: string | undefined
  progress: BootstrapProgress | undefined
  errorStage: BootstrapStage | undefined
  lastError: string | undefined
  logTail: string | undefined
  profile: ProfileSyncReport | undefined
  workspace: WorkspaceRegisterReport | undefined
  pending: Promise<BootstrapResult & { localPort: number }> | undefined
}

/** 引导 + 隧道编排。 */
export class RemoteServerService {
  private readonly entries = new Map<string, Entry>()
  /** 每条主机最近一次落进连接日志的进度文案（去重，避免等日志时刷屏）。 */
  private readonly lastLoggedStep = new Map<string, string>()
  /**
   * 每台主机在飞的引导队列（hostId → 队尾）。
   *
   * 服务本身已按 hostKey 合并同一主机的 `ensure`，但「重启」「立即同步」「插件页读工具清单」
   * 等入口会各自起一条引导流程；几条流程同时跑时会同时经 SSH 探测、装包、拉进程，
   * 在容器主机上叠加成一次握手风暴。这里把同一主机的引导串成队列：后一条等前一条结束
   * （成功或失败）再开始。
   */
  private readonly bootQueue = new Map<string, Promise<void>>()
  private readonly tunnels: TunnelManager
  private disposed = false

  constructor(private readonly deps: RemoteServerServiceDeps) {
    this.tunnels =
      deps.tunnelManager ??
      new TunnelManager({
        dialerFor: (hostId) => deps.dialerFor(hostId),
        ...(deps.probeFor === undefined ? {} : { probeFor: deps.probeFor }),
        onStatus: (status) => {
          const entry = this.entries.get(status.hostKey)
          if (entry === undefined) return
          entry.localPort = status.localPort ?? entry.localPort
          entry.phase = mapTunnelPhase(status.phase, entry.phase)
          if (status.lastError !== undefined) entry.lastError = status.lastError
          // 隧道自愈时同步进度：重连中回到 95%，恢复后到 100%，前端进度条据此闭环。
          if (entry.phase === 'reconnecting') {
            entry.progress = mergeProgress(entry.progress, progressOf('tunnel', '隧道断开，正在重连…'))
            entry.step = '隧道断开，正在重连…'
          } else if (entry.phase === 'ready' && entry.progress !== undefined && entry.progress.stage !== 'ready') {
            entry.progress = progressOf('ready', `${entry.localPort ?? '?'} → ${entry.remotePort ?? '?'}`)
            entry.step = undefined
          } else if (entry.phase === 'error') {
            entry.progress = progressOf('error', entry.lastError)
            entry.errorStage = 'tunnel'
          }
          this.emit(entry)
        },
        ...(deps.log === undefined
          ? {}
          : {
              log: (message: string, detail?: string, meta?: LogMeta) => {
                // 隧道日志原本把 hostId 写成空串（系统级），主机过滤时看不到。
                // 这里从消息里的 hostKey 反查 hostId，让「按主机看日志」能覆盖隧道事件。
                const hostKey = /（([^）]+@[^）]+)）/.exec(message)?.[1]
                const hostId = hostKey === undefined ? '' : (this.entries.get(hostKey)?.hostId ?? '')
                deps.log?.(hostId, message, detail, meta)
              }
            })
      })
  }

  /** 已缓存的端口信息（不触发任何网络动作）。 */
  peek(hostKey: string): { localPort?: number; remotePort?: number; token?: string; offloadToken?: string } {
    const entry = this.entries.get(hostKey)
    if (entry === undefined) return {}
    return {
      ...(entry.localPort === undefined ? {} : { localPort: entry.localPort }),
      ...(entry.remotePort === undefined ? {} : { remotePort: entry.remotePort }),
      ...(entry.token === undefined ? {} : { token: entry.token }),
      ...(entry.offloadToken === undefined ? {} : { offloadToken: entry.offloadToken })
    }
  }

  /** 代理层用：已就绪时的远端目标（remotePort + token）。 */
  targetOf(hostKey: string): { remotePort: number; token: string } | undefined {
    const entry = this.entries.get(hostKey)
    if (entry === undefined || entry.phase !== 'ready') return undefined
    if (entry.remotePort === undefined || entry.token === undefined) return undefined
    return { remotePort: entry.remotePort, token: entry.token }
  }

  status(hostKey: string): ServerStatus | undefined {
    const entry = this.entries.get(hostKey)
    return entry === undefined ? undefined : this.snapshot(entry)
  }

  statuses(): ServerStatus[] {
    return [...this.entries.values()].map((e) => this.snapshot(e))
  }

  /** 该 hostKey 是否已就绪（代理据此决定要不要懒加载）。 */
  isReady(hostKey: string): boolean {
    const entry = this.entries.get(hostKey)
    return entry?.phase === 'ready' && entry.localPort !== undefined
  }

  private snapshot(entry: Entry): ServerStatus {
    const ready = entry.phase === 'ready' && entry.localPort !== undefined
    return {
      hostKey: entry.hostKey,
      hostId: entry.hostId,
      phase: entry.phase,
      submode: entry.config.submode,
      ...(entry.remotePort === undefined ? {} : { remotePort: entry.remotePort }),
      ...(entry.localPort === undefined ? {} : { localPort: entry.localPort }),
      ...(ready ? { url: `http://127.0.0.1:${entry.localPort}/?token=${entry.token ?? ''}` } : {}),
      ...(entry.step === undefined ? {} : { step: entry.step }),
      ...(entry.progress === undefined
        ? {}
        : {
            progress: entry.progress.progress,
            stage: entry.progress.stage,
            ...(entry.progress.detail === undefined ? {} : { detail: entry.progress.detail }),
            ...(entry.progress.elapsedMs === undefined ? {} : { elapsedMs: entry.progress.elapsedMs })
          }),
      ...(entry.errorStage === undefined ? {} : { errorStage: entry.errorStage }),
      ...(entry.config.proxy === undefined ? {} : { proxy: entry.config.proxy }),
      reconnectCount: 0,
      ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      ...(entry.logTail === undefined ? {} : { logTail: entry.logTail }),
      ...(entry.profile === undefined ? {} : { profile: entry.profile }),
      ...(entry.workspace === undefined ? {} : { workspace: entry.workspace })
    }
  }

  private emit(entry: Entry): void {
    this.deps.onStatus?.(this.snapshot(entry))
  }

  /** 合并一次进度上报（只增不减），同时刷新 step 文案。 */
  private applyProgress(entry: Entry, next: BootstrapProgress): void {
    entry.progress = mergeProgress(entry.progress, next)
    entry.step = next.detail ?? entry.step
    this.emit(entry)
  }

  /**
   * 确保该主机可用，返回 { localPort, remotePort, token }。
   * 并发调用合并到同一次引导。
   */
  async ensure(input: {
    hostId: string
    hostKey: string
    config: RemoteServerConfig
  }): Promise<{ localPort: number; remotePort: number; token: string; offloadToken?: string }> {
    if (this.disposed) throw new Error('远端 Server 服务已释放。')
    const entry = this.entryOf(input.hostId, input.hostKey, input.config)
    if (entry.phase === 'ready' && entry.localPort !== undefined && entry.remotePort !== undefined && entry.token !== undefined) {
      return {
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        token: entry.token,
        ...(entry.offloadToken === undefined ? {} : { offloadToken: entry.offloadToken })
      }
    }
    if (entry.pending !== undefined) {
      const result = await entry.pending
      return {
        localPort: result.localPort,
        remotePort: result.remotePort,
        token: result.token,
        ...(result.offloadToken === undefined ? {} : { offloadToken: result.offloadToken })
      }
    }
    const attempt = this.serializedEnsure(entry)
    entry.pending = attempt
    try {
      const result = await attempt
      return {
        localPort: result.localPort,
        remotePort: result.remotePort,
        token: result.token,
        ...(result.offloadToken === undefined ? {} : { offloadToken: result.offloadToken })
      }
    } finally {
      if (entry.pending === attempt) entry.pending = undefined
    }
  }

  /**
   * 同一主机同一时刻只跑一条引导流程；排队期间如果前一条已经把主机带到 ready，
   * 后一条直接复用结果，不再重复拨号。
   */
  private async serializedEnsure(entry: Entry): Promise<BootstrapResult & { localPort: number }> {
    const hostId = entry.hostId
    const previous = this.bootQueue.get(hostId)
    const run = (previous === undefined ? Promise.resolve() : previous).then(async () => {
      if (entry.phase === 'ready' && entry.localPort !== undefined && entry.remotePort !== undefined && entry.token !== undefined) {
        return {
          remotePort: entry.remotePort,
          token: entry.token,
          localPort: entry.localPort,
          pid: 0,
          reused: true,
          steps: [],
          ...(entry.offloadToken === undefined ? {} : { offloadToken: entry.offloadToken }),
          ...(entry.profile === undefined ? {} : { profile: entry.profile }),
          ...(entry.workspace === undefined ? {} : { workspace: entry.workspace })
        }
      }
      return await this.bootstrapAndTunnel(entry)
    })
    const settled = run.then(
      () => undefined,
      () => undefined
    )
    this.bootQueue.set(hostId, settled)
    try {
      return await run
    } finally {
      // 只有自己还是队尾时才清理，别把后来者的排队信息抹掉。
      if (this.bootQueue.get(hostId) === settled) this.bootQueue.delete(hostId)
    }
  }

  private entryOf(hostId: string, hostKey: string, config: RemoteServerConfig): Entry {
    let entry = this.entries.get(hostKey)
    if (entry === undefined) {
      entry = {
        hostKey,
        hostId,
        config,
        phase: 'idle',
        remotePort: config.remotePort,
        localPort: config.localPort,
        token: config.token,
        offloadToken: config.offloadToken,
        step: undefined,
        progress: undefined,
        errorStage: undefined,
        lastError: undefined,
        logTail: undefined,
        profile: undefined,
        workspace: undefined,
        pending: undefined
      }
      this.entries.set(hostKey, entry)
    } else {
      entry.config = config
      entry.hostId = hostId
    }
    return entry
  }

  private async bootstrapAndTunnel(entry: Entry): Promise<BootstrapResult & { localPort: number }> {
    entry.phase = 'bootstrapping'
    entry.lastError = undefined
    entry.logTail = undefined
    entry.errorStage = undefined
    entry.progress = progressOf('check-env', '正在初始化远端…')
    entry.step = '正在初始化远端…'
    this.emit(entry)
    try {
      const bootstrapper = this.makeBootstrapper(entry)
      const result = await bootstrapper.ensure()
      entry.remotePort = result.remotePort
      entry.token = result.token
      entry.offloadToken = result.offloadToken ?? entry.offloadToken
      entry.profile = result.profile ?? entry.profile
      entry.workspace = result.workspace ?? entry.workspace
      entry.phase = 'connecting'
      entry.step = '正在建立 SSH 隧道…'
      this.applyProgress(entry, progressOf('tunnel', `127.0.0.1 → 127.0.0.1:${result.remotePort}`))
      const localPort = await this.tunnels.ensure({
        hostKey: entry.hostKey,
        hostId: entry.hostId,
        remotePort: result.remotePort
      })
      entry.localPort = localPort
      entry.phase = 'ready'
      entry.step = undefined
      this.applyProgress(entry, progressOf('ready', `${localPort} → ${result.remotePort}`))
      return { ...result, localPort }
    } catch (error) {
      entry.phase = 'error'
      entry.lastError = error instanceof Error ? error.message : String(error)
      if (error instanceof BootstrapError && error.detail !== undefined) entry.logTail = error.detail
      if (error instanceof BootstrapError && error.stage !== undefined) {
        entry.errorStage = error.stage
        entry.progress = progressOf('error', entry.lastError)
      } else if (entry.progress !== undefined) {
        entry.errorStage = entry.progress.stage
        entry.progress = { ...entry.progress, stage: 'error' }
      }
      entry.step = undefined
      this.emit(entry)
      throw error
    }
  }

  private makeBootstrapper(entry: Entry, extra: { skipReuse?: boolean } = {}): RemoteServerBootstrapper {
    // 每次引导一个 opId：前端可以把这次引导的所有日志行归成一组。
    const opId = randomUUID()
    const startedAt = Date.now()
    let lastText: string | undefined
    let lastAt = startedAt
    const options: ConstructorParameters<typeof RemoteServerBootstrapper>[0] = {
      hostKey: entry.hostKey,
      config: entry.config,
      shell: this.deps.shellFor(entry.hostId),
      onProgress: (progress) => {
        this.applyProgress(entry, progress)
        // 进度同时写一份到连接日志：前端「插件」页的 1s 轮询与「连接日志」面板都读它，
        // 否则用户点「立即同步」只看到按钮转圈，完全不知道卡在哪一步。
        if (progress.detail !== undefined && progress.detail !== '') {
          // 同一段文案会被反复上报（等日志时每 250ms 一次），只在文案变化时落一行日志，
          // 否则连接日志会被「等待远端 dsh 就绪」刷屏。
          if (progress.detail !== this.lastLoggedStep.get(entry.hostKey)) {
            this.lastLoggedStep.set(entry.hostKey, progress.detail)
            const now = Date.now()
            // 上一步的耗时 = 从上一行日志到这一行的时间（引导各阶段的真实节奏）。
            // 文案变化太快时（同一毫秒内的连续 step）这个值会是 0ms —— 那只是「两行日志
            // 之间没花时间」，不是该阶段耗时为 0，所以小于 1ms 时不写，避免误导。
            const elapsed = lastText === undefined ? undefined : now - lastAt
            const durationMs = elapsed === undefined || elapsed < 1 ? undefined : elapsed
            this.deps.log?.(
              entry.hostId,
              progress.detail,
              undefined,
              {
                ...(durationMs === undefined ? {} : { durationMs }),
                opId,
                extra: { stage: progress.stage, progress: progress.progress }
              }
            )
            lastText = progress.detail
            lastAt = now
          }
        }
      },
      ...(extra.skipReuse === true ? { skipReuse: true } : {}),
      ...(this.deps.installWorkspace === undefined
        ? {}
        : { installWorkspace: (step: (text: string) => void) => this.deps.installWorkspace?.(entry.hostId, step) ?? Promise.resolve() }),
      ...(this.deps.pluginSyncFor === undefined
        ? {}
        : (() => {
            const source = this.deps.pluginSyncFor?.(entry.hostId)
            return source === undefined ? {} : { pluginSync: source }
          })()),
      ...(this.deps.profileSyncFor === undefined
        ? {}
        : (() => {
            const source = this.deps.profileSyncFor?.(entry.hostId)
            return source === undefined ? {} : { profileSync: source }
          })()),
      ...(this.deps.workspaceRegistrationFor === undefined
        ? {}
        : (() => {
            const target = this.deps.workspaceRegistrationFor?.(entry.hostId)
            return target === undefined ? {} : { workspaceRegistration: target }
          })())
    }
    return this.deps.createBootstrapper?.(options) ?? new RemoteServerBootstrapper(options)
  }

  /** 重启远端 server（杀掉进程后重新引导），隧道随之重建。 */
  async restart(hostId: string, hostKey: string, config: RemoteServerConfig): Promise<ServerStatus> {
    const entry = this.entryOf(hostId, hostKey, config)
    entry.phase = 'bootstrapping'
    entry.step = '正在重启远端 Server…'
    entry.errorStage = undefined
    entry.lastError = undefined
    entry.logTail = undefined
    entry.progress = progressOf('check-env', '正在重启远端 Server…')
    this.emit(entry)
    try {
      const bootstrapper = this.makeBootstrapper(entry)
      await bootstrapper.stop()
      await this.tunnels.destroy(hostKey)
      entry.localPort = undefined
      const result = await bootstrapper.ensure()
      entry.remotePort = result.remotePort
      entry.token = result.token
      entry.offloadToken = result.offloadToken ?? entry.offloadToken
      entry.profile = result.profile ?? entry.profile
      entry.workspace = result.workspace ?? entry.workspace
      entry.phase = 'connecting'
      this.applyProgress(entry, progressOf('tunnel', `127.0.0.1 → 127.0.0.1:${result.remotePort}`))
      entry.localPort = await this.tunnels.ensure({ hostKey, hostId, remotePort: result.remotePort })
      entry.phase = 'ready'
      entry.step = undefined
      this.applyProgress(entry, progressOf('ready', `${entry.localPort} → ${result.remotePort}`))
      return this.snapshot(entry)
    } catch (error) {
      entry.phase = 'error'
      entry.lastError = error instanceof Error ? error.message : String(error)
      if (error instanceof BootstrapError && error.detail !== undefined) entry.logTail = error.detail
      entry.errorStage = error instanceof BootstrapError && error.stage !== undefined ? error.stage : entry.progress?.stage
      entry.progress = progressOf('error', entry.lastError)
      entry.step = undefined
      this.emit(entry)
      throw error
    }
  }

  /** 读远端日志尾部。 */
  async logs(hostId: string, hostKey: string, config: RemoteServerConfig, lines = 200): Promise<string> {
    const entry = this.entryOf(hostId, hostKey, config)
    return await this.makeBootstrapper(entry).logs(lines)
  }

  /** 日志尾部 + 面板头部元信息（路径 / 进程状态 / PID / 最后写入时间）。 */
  async logInfo(hostId: string, hostKey: string, config: RemoteServerConfig, lines = 200): Promise<RemoteLogInfo> {
    const entry = this.entryOf(hostId, hostKey, config)
    return await this.makeBootstrapper(entry).logsWithInfo(lines)
  }

  /**
   * 立即同步插件。
   *
   * 三条硬约束（都是实测踩出来的）：
   *  1. 同步期间必须把 phase 置为 `bootstrapping` 并持续上报 step —— 前端「插件」页靠
   *     1s 轮询 `status` 显示进度，否则按钮只转圈、用户完全不知道卡在哪一步。
   *  2. 同步会让远端进程**重启**（新插件只有重启才加载），端口可能变化 → 旧隧道必然失效。
   *     所以结束时**必须**重新建隧道，不能把「已连接」留成「未连接」。
   *  3. 失败也要先把隧道拉回来再报错：插件没装上不该顺带把工作区弄断线。
   */
  async syncPlugins(
    hostId: string,
    hostKey: string,
    config: RemoteServerConfig
  ): Promise<{ ok: boolean; step: string; plugins?: PluginSyncReport }> {
    const entry = this.entryOf(hostId, hostKey, config)
    const source = this.deps.pluginSyncFor?.(hostId)
    if (source === undefined) return { ok: false, step: '未配置插件同步来源' }
    entry.phase = 'bootstrapping'
    entry.lastError = undefined
    entry.errorStage = undefined
    entry.logTail = undefined
    entry.progress = progressOf('sync-plugins', '正在同步远端插件…')
    entry.step = '正在同步远端插件…'
    this.emit(entry)
    // 新的一轮同步：允许同样的文案再落一次日志。
    this.lastLoggedStep.delete(hostKey)
    const opId = randomUUID()
    const startedAt = Date.now()
    // 先把「这次要装什么」记下来：事后排查「为什么没装上 X」时，第一眼看的就是这份清单。
    let wanted: string[] = []
    try {
      wanted = await source.packages()
    } catch {
      wanted = []
    }
    this.logSync(hostId, '开始同步远端插件', { opId, extra: { wanted } })
    // skipReuse：用户显式点了「立即同步插件」，不能因为远端实例健康就整段跳过同步。
    const bootstrapper = this.makeBootstrapper({ ...entry, config: { ...config, autoSyncPlugins: true } }, { skipReuse: true })
    let failure: string | undefined
    let report: PluginSyncReport | undefined
    let remotePort: number | undefined
    try {
      const result = await bootstrapper.ensure()
      report = result.plugins
      remotePort = result.remotePort
      entry.remotePort = result.remotePort
      entry.token = result.token
      entry.offloadToken = result.offloadToken ?? entry.offloadToken
      entry.profile = result.profile ?? entry.profile
      entry.workspace = result.workspace ?? entry.workspace
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      this.logSync(hostId, `插件同步失败：${failure}`, { opId })
      if (error instanceof BootstrapError && error.detail !== undefined) entry.logTail = error.detail
      if (error instanceof BootstrapError && error.stage !== undefined) entry.errorStage = error.stage
    }

    // 无论成败都尝试把隧道恢复回来（重启后端口可能已变，tunnels.ensure 会按新端口重建）。
    const target = remotePort ?? entry.remotePort
    let tunnelError: string | undefined
    if (target !== undefined) {
      const tunnelAt = Date.now()
      try {
        entry.step = '正在重建 SSH 隧道…'
        this.applyProgress(entry, progressOf('tunnel', `127.0.0.1 → 127.0.0.1:${target}`))
        entry.localPort = await this.tunnels.ensure({ hostKey, hostId, remotePort: target })
        entry.phase = 'ready'
        entry.step = undefined
        this.applyProgress(entry, progressOf('ready', `${entry.localPort} → ${target}`))
        this.logSync(hostId, `SSH 隧道已重建（本地 ${entry.localPort} → 远端 ${target}）`, {
          opId,
          durationMs: Date.now() - tunnelAt
        })
      } catch (error) {
        tunnelError = error instanceof Error ? error.message : String(error)
        this.logSync(hostId, `SSH 隧道重建失败：${tunnelError}`, { opId, durationMs: Date.now() - tunnelAt })
      }
    }

    const problem = failure ?? tunnelError
    if (problem !== undefined) {
      entry.phase = 'error'
      entry.lastError = problem
      entry.step = undefined
      entry.errorStage = entry.errorStage ?? entry.progress?.stage
      entry.progress = progressOf('error', problem)
      this.emit(entry)
      this.logSync(hostId, `插件同步未完成：${problem}`, {
        opId,
        durationMs: Date.now() - startedAt,
        extra: { wanted, installed: report?.installed ?? [], failed: report?.failed ?? [] }
      })
      const suffix = tunnelError === undefined ? '' : `（隧道恢复失败：${tunnelError}）`
      return { ok: false, step: `插件同步失败：${failure ?? '未知原因'}${suffix}`, ...(report === undefined ? {} : { plugins: report }) }
    }

    const failed = report?.failed.length ?? 0
    const installed = report?.installed.length ?? 0
    const skipped = report?.skipped.length ?? 0
    const upToDate = report?.upToDate?.length ?? 0
    const parts = [`成功 ${installed} 个`]
    if (upToDate > 0) parts.push(`已是最新 ${upToDate} 个`)
    if (failed > 0) parts.push(`失败 ${failed} 个（${report?.failed.map((item) => item.name).join(', ') ?? ''}）`)
    if (skipped > 0) parts.push(`跳过本机路径 ${skipped} 个`)
    const step = `插件同步完成：${parts.join('，')}（远端端口 ${entry.remotePort ?? '?'}）`
    this.logSync(hostId, step, {
      opId,
      durationMs: Date.now() - startedAt,
      extra: {
        wanted,
        installed: report?.installed ?? [],
        upToDate: report?.upToDate ?? [],
        skipped: report?.skipped ?? [],
        failed: report?.failed ?? []
      }
    })
    return { ok: failed === 0, step, ...(report === undefined ? {} : { plugins: report }) }
  }

  /**
   * 写一行同步日志（`[SYNC] …`）。
   *
   * 时间戳由连接日志自己加（内存与落盘各一份，都是本地时间），这里不再手写前缀 ——
   * 否则会变成 `[时间] [INFO] [sync-plugins] [h] [时间] [SYNC] …` 的重复时间戳。
   * 引导过程中的每一行进度由 bootstrapper 的 onProgress 负责，这里只管同步流程的起止与结论。
   */
  private logSync(hostId: string, text: string, meta?: LogMeta): void {
    this.deps.log?.(hostId, `[SYNC] ${text}`, undefined, meta)
  }

  /** 断开某台主机的隧道（保留远端进程与已记住的端口；下次进入会自动重连）。 */
  async disconnect(hostKey: string): Promise<void> {
    const entry = this.entries.get(hostKey)
    if (entry === undefined) return
    entry.pending = undefined
    await this.tunnels.destroy(hostKey)
    entry.localPort = undefined
    entry.phase = 'idle'
    entry.step = undefined
    entry.progress = undefined
    entry.errorStage = undefined
    entry.lastError = undefined
    entry.logTail = undefined
    this.emit(entry)
  }

  /** 释放全部隧道与状态。 */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.tunnels.dispose()
    this.entries.clear()
    this.bootQueue.clear()
  }
}

/** 主机是否处于「已连上」状态：只有这个状态才值得让后台轮询继续打远端。 */
export function isHostConnected(phase: ServerPhase | undefined): boolean {
  return phase === 'ready'
}

function mapTunnelPhase(phase: TunnelPhase, current: ServerPhase): ServerPhase {
  switch (phase) {
    case 'ready':
      return 'ready'
    case 'connecting':
      return 'connecting'
    case 'reconnecting':
      return 'reconnecting'
    case 'error':
      return 'error'
    default:
      return current === 'ready' ? 'idle' : current
  }
}

export type { RemoteServerState }
