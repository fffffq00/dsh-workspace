/*
 * @Description: 宿主侧装配 —— 把运行时（连接池 / 保险箱 / 绑定）接到远端 Server 服务
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/host.ts
 *
 * 职责：
 *   - 由 hostId 推出规范化 hostKey（user@host:port）与 Server 配置
 *   - 提供 shell（引导命令）与 dialer（隧道拨号）
 *   - 把「哪个工作区用哪种模式」翻译成服务调用
 *   - 维护 hostKey → 绑定列表（多工作区复用提示）
 */
import type { WorkspaceRuntime } from '../runtime.js'
import { createSshShell, ok, readFileCommand, type RemoteShell } from './shell.js'
import { dialerFromConnection, type TunnelDialer } from './tunnel-manager.js'
import { RemoteServerService, isHostConnected, type RemoteLogInfo, type ServerStatus } from './service.js'
import type { PluginSyncReport } from './bootstrapper.js'
import {
  hostKeyOf,
  pluginListOf,
  disabledPluginSet,
  localAutoSyncPlugins,
  shouldRegisterWorkspace,
  shouldSyncProfile,
  type RemoteServerConfig
} from './config.js'
import { createHttpTransport, type RemoteToolSchema } from './offload.js'
import {
  collectPluginPackages,
  createPluginSyncSource,
  readWebProfile,
  SELF_PACKAGE,
  type RemoteProfileState
} from './plugin-sync.js'
import {
  installedThirdParty,
  isDisabledInPatch,
  readRemotePatchText,
  readRemotePlugins,
  removeRemotePlugin,
  resolveRemoteDshBin,
  toHostRows,
  withPluginDisabled,
  writeRemotePatchText
} from './remote-plugins.js'
import {
  fileAddCommand,
  isHealthyInstall,
  linkNodeModulesCommand,
  needsRepin,
  parseProbe,
  parseProfileSnapshot,
  probePathsCommand,
  readProfileText,
  repairDanglingCommand,
  specTargetPath
} from './linked-plugins.js'
import { createProfileSyncSource } from './profile-sync.js'
import type { ProfileSyncSource, WorkspaceRegistrationTarget } from './bootstrapper.js'
import { portProbeCommand } from './shell.js'
import { installWorkspaceOnRemote, registerBundleCommand, type Uploader } from './workspace-install.js'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { normalizeRemotePath } from '../sftp/remote-fs.js'
import type { RemoteBinding } from '../workspace/bindings.js'
import type { RemotePluginsView, RemotePluginGroup, RemoteWorkspaceServerView } from '../wire/remote-server.js'
import { UNKNOWN_PLUGIN } from '../wire/remote-server.js'

/** hostId 在保险箱里找不到时的错误。 */
export class UnknownHostError extends Error {
  constructor(hostId: string) {
    super(`主机不存在：${hostId}`)
    this.name = 'UnknownHostError'
  }
}

export interface RemoteServerHostOptions {
  /** 插件配置里的默认代理（工作区未填时用）。 */
  defaultProxy?: string
  /** 测试注入。 */
  service?: RemoteServerService
}

/** 宿主侧的远端 Server 门面。 */
export class RemoteServerHost {
  private readonly service: RemoteServerService
  private readonly bindingsOfKey = new Map<string, RemoteBinding[]>()
  /** 可同步插件清单的进程内缓存（读一次本地 profile，属性面板会频繁取）。 */
  private pluginCache: string[] | undefined

  constructor(
    private readonly rt: WorkspaceRuntime,
    private readonly options: RemoteServerHostOptions = {}
  ) {
    this.service =
      options.service ??
      new RemoteServerService({
        shellFor: (hostId) => this.shellFor(hostId),
        dialerFor: (hostId) => this.dialerFor(hostId),
        probeFor: (hostId) => this.probeFor(hostId),
        pluginSyncFor: (hostId) => this.pluginSyncFor(hostId),
        profileSyncFor: (hostId) => this.profileSyncFor(hostId),
        workspaceRegistrationFor: (hostId) => this.workspaceRegistrationFor(hostId),
        installWorkspace: (hostId, step) => this.installWorkspace(hostId, this.effectiveConfig(this.configOfHost(hostId) ?? { enabled: true, submode: 'full-proxy' }), step),
        log: (hostId, message, detail, meta) => {
          const options = meta === undefined ? undefined : meta
          if (detail === undefined) this.rt.log.info(hostId, 'remote-server', message, undefined, options)
          else this.rt.log.warn(hostId, 'remote-server', message, detail, options)
        },
        onStatus: (status) => {
          this.rt.log.info(
            status.hostId,
            'remote-server',
            `远端 Server 状态：${status.phase}${status.localPort === undefined ? '' : `（本地 ${status.localPort} → 远端 ${status.remotePort}）`}`,
            undefined,
            { extra: { phase: status.phase, localPort: status.localPort ?? null, remotePort: status.remotePort ?? null } }
          )
        }
      })
  }

  /** 规范化主机键；主机不存在时抛 UnknownHostError。 */
  hostKey(hostId: string): string {
    const host = this.rt.vault.getHost(hostId)
    if (host === undefined) throw new UnknownHostError(hostId)
    return hostKeyOf({ hostname: host.hostname, port: host.port, ...(host.username === undefined ? {} : { username: host.username }) })
  }

  /** 该主机下所有启用了 Server 模式的工作区（多工作区复用）。 */
  bindingsFor(hostKey: string): RemoteBinding[] {
    return this.bindingsOfKey.get(hostKey) ?? []
  }

  /** 重新计算 hostKey → 绑定列表（保存 / 删除工作区后调用）。 */
  refreshBindings(): void {
    this.bindingsOfKey.clear()
    for (const binding of this.rt.bindings.list()) {
      if (binding.server === undefined || !binding.server.enabled) continue
      let key: string
      try {
        key = this.hostKey(binding.hostId)
      } catch {
        continue
      }
      const list = this.bindingsOfKey.get(key)
      if (list === undefined) this.bindingsOfKey.set(key, [binding])
      else list.push(binding)
    }
  }

  private shellFor(hostId: string): RemoteShell {
    return createSshShell(this.rt, hostId)
  }

  private dialerFor(hostId: string): TunnelDialer {
    return dialerFromConnection(async () => await this.rt.pool.acquire(hostId, 'file', () => this.rt.resolveHost(hostId)))
  }

  /**
   * 该主机当前是否已连上（只读状态，不触发任何网络动作）。
   *
   * 前端用它决定「远端日志」要不要继续后台轮询：断开 / 引导中 / 出错时每 3 秒拉一次
   * 会不停拨号，反过来把主机重新拖进握手风暴。
   */
  isConnected(hostKey: string): boolean {
    return isHostConnected(this.service.status(hostKey)?.phase)
  }

  /** 远端端口探活：经 SSH 在远端本机用 /dev/tcp 试连。 */
  private probeFor(hostId: string): (remotePort: number) => Promise<boolean> {
    const shell = this.shellFor(hostId)
    return async (remotePort: number) => {
      try {
        const result = await shell.run(portProbeCommand('127.0.0.1', remotePort, 3), { timeoutMs: 8_000 })
        return ok(result) && result.stdout.includes('OPEN')
      } catch {
        return false
      }
    }
  }

  private pluginSyncFor(hostId: string): ReturnType<typeof createPluginSyncSource> | undefined {
    const config = this.configOfHost(hostId)
    if (config === undefined || config.autoSyncPlugins !== true) return undefined
    // 只推送本地「自动同步」清单：远端已有的其它插件与用户独立设置的启停状态一律不动。
    // 过滤放在收集阶段，`specs()` 与 `packages()` 才会和「实际会装什么」一致。
    return createPluginSyncSource({ only: this.localAutoSyncPlugins() })
  }

  /** 全局「默认不同步」清单（每次现读 prefs，用户在设置页改完立即生效）。 */
  private defaultExcludePlugins(): string[] {
    try {
      return this.rt.prefs.get().defaultExcludeSyncPlugins
    } catch {
      return []
    }
  }

  /** 本地「自动同步」清单（= 点「立即同步插件」时会推送的插件）。 */
  localAutoSyncPlugins(): string[] {
    return localAutoSyncPlugins(this.defaultExcludePlugins(), this.syncablePlugins())
  }

  /**
   * 登录 / 模型配置同步来源。
   *
   * 开关判定集中在 `shouldSyncProfile`（config.ts）：tool-offload 永不同步。
   */
  private profileSyncFor(hostId: string): ProfileSyncSource | undefined {
    const config = this.configOfHost(hostId)
    if (config === undefined || !shouldSyncProfile(config)) return undefined
    return createProfileSyncSource()
  }

  /**
   * 该主机下所有 Server 工作区的远端目录 → 注册目标。
   *
   * 一次把整台机器的目录都写进远端注册表：远端侧边栏列出全部工作区，用户在标签页里
   * 直接切换，不必每换一个目录就重新引导一遍。默认工作区取「当前最早创建的那个」
   * （稳定顺序，避免每次 ensure 都换默认、页面跟着跳）。
   *
   * 开关判定集中在 `shouldRegisterWorkspace`（config.ts）：tool-offload 不注册。
   */
  private workspaceRegistrationFor(hostId: string): WorkspaceRegistrationTarget | undefined {
    const config = this.configOfHost(hostId)
    if (config === undefined || !shouldRegisterWorkspace(config)) return undefined
    let hostKey: string
    try {
      hostKey = this.hostKey(hostId)
    } catch {
      return undefined
    }
    const bindings = this.bindingsFor(hostKey).filter((binding) => binding.server !== undefined)
    const paths = bindings
      .map((binding) => binding.execPath ?? binding.remotePath)
      .map((item) => item.trim())
      .filter((item) => item !== '')
    if (paths.length === 0) return undefined
    const ordered = [...new Set(paths)]
    return { paths: ordered, defaultPath: ordered[0] as string }
  }

  /**
   * 在远端安装本插件（tarball 默认 / git / npm 三种来源）。
   *
   * 本插件未发布到公网 npm，所以默认走「本地 npm pack → SFTP 上传 → dsh plugin add <file>」，
   * 这条路径在内网 GPU 节点上也能用（不需要远端访问 npm registry）。
   */
  /**
   * 在远端安装本插件。返回 true 表示本次真的装了（而非已装跳过）。
   *
   * 返回值被引导器用来决定是否重启远端进程 —— 新装的插件不重启不会加载，
   * 而 `/_dshws_tools` 端点缺失会让 tool-offload 静默退回本机同名工具。
   */
  private async installWorkspace(hostId: string, config: RemoteServerConfig, step: (text: string) => void): Promise<boolean> {
    const shell = this.shellFor(hostId)
    // 健康检查必须四条同时满足（只看 package.json 字符串会漏掉多种坏状态）：
    //   ① dependencies 里有本插件；② bundles 里有它（profile 只加载 bundles，缺了就是端点 404）；
    //   ③ spec 不是坏形态（`link:` 不装依赖 / `file:*.tgz` 会随文件消失）；
    //   ④ 依赖目标在远端磁盘上真实存在。
    // 只查字符串会导致：tgz 被清理后「看起来装好了」，实际 pnpm 已把它剔除，端点恒 404。
    const home = await this.rt.files.home(hostId)
    const snapshot = parseProfileSnapshot(await readProfileText(shell))
    const spec = snapshot?.dependencies[SELF_PACKAGE]
    const target = spec === undefined ? undefined : specTargetPath(spec, home)
    // 除了目录本身，还要确认「依赖解析路径」接通了：
    // `file:` 安装后本包是真实目录，Node 从它的实际位置向上找 node_modules，
    // 找不到 ws/ssh2/socks/zod 就启动失败 —— 只看目录存在会误判为健康。
    const probeTargets = target === undefined ? [] : [target, `${target}/node_modules`]
    const probed = probeTargets.length === 0 ? {} : parseProbe((await shell.run(probePathsCommand(probeTargets), { timeoutMs: 20_000 })).stdout)
    const health = isHealthyInstall(snapshot, SELF_PACKAGE, (path) => {
      if (path === target) return probed[path] === true
      return probed[path] === true
    })
    const modulesLinked = target !== undefined && probed[`${target}/node_modules`] === true
    if (health.healthy && modulesLinked) {
      step('远端已安装 dsh-workspace（依赖 / bundles / 目录均正常），跳过安装')
      // 「bundle 顺序」仍要对一遍：老版本装过的机器上本插件排在末尾，
      // 工具归属补丁会晚于 dsh-code-index 装上 → 「未归因工具」全量兜底。
      const fixed = await shell.run(registerBundleCommand(SELF_PACKAGE), { timeoutMs: 60_000, maxBytes: 64 * 1024 })
      if (!ok(fixed)) {
        step('远端 bundle 顺序修正失败（工具归属可能仍不可用，可稍后重试）')
        return false
      }
      if (fixed.stdout.includes('bundle registered first')) {
        step('远端 bundle 顺序已修正（dsh-workspace 提前加载），需要重启生效')
        return true
      }
      return false
    }
    // 迁移路径：`link:`（不装依赖）或 `file:*.tgz`（文件会消失）→ 原地改写成 file: 目录。
    // 只有当解压目录真实存在时才可能成功；否则落到下面的完整重装。
    if (needsRepin(spec) || (spec !== undefined && target !== undefined && probed[target] !== true)) {
      step(`检测到远端 dsh-workspace 安装不健康（${health.reason ?? 'unknown'}），正在迁移为 file: 目录安装…`)
      const repaired = await shell.run(repairDanglingCommand(SELF_PACKAGE), { timeoutMs: 60_000, maxBytes: 64 * 1024 })
      if (ok(repaired) && /repaired:|already-pinned/.test(repaired.stdout)) {
        // 改完 spec 必须重新跑一次 pnpm，让它为 file: 目录解析并安装依赖
        // （link: → file: 的迁移尤其需要，否则 ws/ssh2/socks/zod 依然缺失）。
        step('正在重新安装以补齐依赖…')
        const reinstalled = await shell.run(fileAddCommand(resolveRemoteDshBin(config.dshBin), SELF_PACKAGE, config.proxy), {
          timeoutMs: 600_000,
          maxBytes: 512 * 1024
        })
        if (!ok(reinstalled)) {
          step(`依赖补齐失败（将回退到完整重装）：${reinstalled.stderr.trim().split('\n').pop() ?? '（无输出）'}`)
        } else {
          // 依赖装好了，还要把解压目录的 node_modules 指回 profile，
          // 否则 Node 从真实文件位置向上找不到 ws/ssh2/socks/zod。
          await shell.run(linkNodeModulesCommand(SELF_PACKAGE), { timeoutMs: 20_000 }).catch(() => undefined)
          const after = parseProfileSnapshot(await readProfileText(shell))
          const afterSpec = after?.dependencies[SELF_PACKAGE]
          const afterTarget = afterSpec === undefined ? undefined : specTargetPath(afterSpec, home)
          const afterProbe =
            afterTarget === undefined ? {} : parseProbe((await shell.run(probePathsCommand([afterTarget]), { timeoutMs: 20_000 })).stdout)
          if (isHealthyInstall(after, SELF_PACKAGE, (path) => afterProbe[path] === true).healthy) {
            step('远端 dsh-workspace 已迁移为 file: 目录安装（依赖已补齐）')
            const fixed = await shell.run(registerBundleCommand(SELF_PACKAGE), { timeoutMs: 60_000, maxBytes: 64 * 1024 })
            return ok(fixed)
          }
        }
      }
      step('原地迁移不可行（解压目录不存在），改为重新上传安装…')
    } else if (spec !== undefined) {
      step(`检测到远端 dsh-workspace 安装不健康（${health.reason ?? 'unknown'}），正在修复…`)
    }
    const source = config.workspaceSource ?? { kind: 'tarball' as const }
    const uploader = await this.sftpUploader(hostId)
    await installWorkspaceOnRemote({
      shell,
      source,
      ...(config.proxy === undefined ? {} : { proxy: config.proxy }),
      ...(config.dshBin === undefined ? {} : { dshBin: config.dshBin }),
      packageDir: packageRoot(),
      tempDir: stagingDir(),
      upload: uploader,
      onProgress: step
    })
    return true
  }

  /** SFTP 上传器：把本地 .tgz 传到远端暂存目录并返回远端绝对路径。 */
  private async sftpUploader(hostId: string): Promise<Uploader> {
    const home = await this.rt.files.home(hostId)
    const dir = `${home}/.dsh/remote-server-staging`
    await this.rt.files.mkdirp(hostId, dir)
    return async (localFile, remoteName) => {
      const { createReadStream } = await import('node:fs')
      const result = await this.rt.files.upload(hostId, dir, remoteName, createReadStream(localFile), { overwrite: true })
      return result.path
    }
  }

  /** 取该主机任一启用 Server 的工作区配置（同主机共享）。 */
  private configOfHost(hostId: string): RemoteServerConfig | undefined {
    for (const binding of this.rt.bindings.list()) {
      if (binding.hostId !== hostId) continue
      if (binding.server === undefined || !binding.server.enabled) continue
      return binding.server
    }
    return undefined
  }

  /** 已缓存的端口（不触发网络动作）。 */
  peek(hostKey: string): { localPort?: number; remotePort?: number; token?: string; offloadToken?: string } {
    return this.service.peek(hostKey)
  }

  /** 确保某主机可用（懒加载入口）。 */
  async ensure(hostKey: string): Promise<ServerStatus> {
    const bindings = this.bindingsFor(hostKey)
    const first = bindings[0]
    if (first === undefined || first.server === undefined) {
      throw new Error(`该主机没有启用远端 Server 模式的工作区：${hostKey}`)
    }
    const hostId = first.hostId
    const config = this.effectiveConfig(first.server)
    await this.service.ensure({ hostId, hostKey, config })
    const status = this.service.status(hostKey)
    if (status === undefined) throw new Error('远端 Server 状态不可用')
    this.rememberPorts(hostKey, status)
    return status
  }

  /**
   * 把这次引导得到的端口与 token 写回同主机的所有绑定。
   * 下次启动 DSH 时不必重新分配端口：隧道复用原 localPort，远端 Server 凭记录的
   * remotePort / token 做健康检查后直接接管（端口变了就等于换站，浏览器要重新登录）。
   */
  private rememberPorts(hostKey: string, status: ServerStatus): void {
    const peek = this.service.peek(hostKey)
    for (const binding of this.bindingsFor(hostKey)) {
      if (binding.server === undefined) continue
      const next = {
        ...binding.server,
        ...(status.remotePort === undefined ? {} : { remotePort: status.remotePort }),
        ...(status.localPort === undefined ? {} : { localPort: status.localPort }),
        ...(peek.token === undefined ? {} : { token: peek.token }),
        ...(peek.offloadToken === undefined ? {} : { offloadToken: peek.offloadToken })
      }
      this.rt.bindings.setServer(binding.localPath, next)
    }
    this.refreshBindings()
  }

  /** 运维动作。 */
  async action(hostKey: string, action: 'ensure' | 'restart' | 'logs' | 'sync-plugins' | 'disconnect'): Promise<{
    status: ServerStatus
    log?: string
    logInfo?: Omit<RemoteLogInfo, 'text'>
    step?: string
    plugins?: PluginSyncReport
  }> {
    const bindings = this.bindingsFor(hostKey)
    const first = bindings[0]
    if (first === undefined || first.server === undefined) {
      throw new Error(`该主机没有启用远端 Server 模式的工作区：${hostKey}`)
    }
    const hostId = first.hostId
    const config = this.effectiveConfig(first.server)
    switch (action) {
      case 'ensure': {
        const status = await this.ensure(hostKey)
        return { status }
      }
      case 'restart': {
        const status = await this.service.restart(hostId, hostKey, config)
        this.rememberPorts(hostKey, status)
        return { status }
      }
      case 'logs': {
        const info = await this.service.logInfo(hostId, hostKey, config, 200)
        const status = this.service.status(hostKey) ?? this.syntheticStatus(hostKey, hostId, config)
        const logInfo: Omit<RemoteLogInfo, 'text'> = {
          path: info.path,
          running: info.running,
          ...(info.pid === undefined ? {} : { pid: info.pid }),
          ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt })
        }
        return { status, log: info.text, logInfo }
      }
      case 'sync-plugins': {
        const result = await this.service.syncPlugins(hostId, hostKey, config)
        // 同步可能重启了远端进程：重新读一次状态，并把新端口写回绑定。
        const status = this.service.status(hostKey) ?? this.syntheticStatus(hostKey, hostId, config)
        this.rememberPorts(hostKey, status)
        return { status, step: result.step, ...(result.plugins === undefined ? {} : { plugins: result.plugins }) }
      }
      case 'disconnect':
      default: {
        // 只断隧道，不动远端进程：下次进入该工作区会复用同一个 remotePort/token 重新连上。
        await this.service.disconnect(hostKey)
        const status = this.service.status(hostKey) ?? this.syntheticStatus(hostKey, hostId, config)
        return { status }
      }
    }
  }

  /**
   * 设置 / 清除某主机的「远端安装代理」。
   *
   * 代理是**主机级**设置：同一台机器只跑一个远端进程，安装命令也只跑一次，
   * 所以按 hostKey 一次性写回该主机下所有 Server 模式工作区，避免同主机不同工作区各存一份、
   * 下次引导时用到哪一份全看绑定顺序。传空串 = 清除（写回时不保留字段，文件格式回到旧样子）。
   */
  setProxy(hostKey: string, proxy: string): void {
    const trimmed = proxy.trim()
    for (const binding of this.bindingsFor(hostKey)) {
      if (binding.server === undefined) continue
      const { proxy: _drop, ...rest } = binding.server
      this.rt.bindings.setServer(binding.localPath, trimmed === '' ? rest : { ...rest, proxy: trimmed })
    }
    this.refreshBindings()
  }

  /**
   * 设置某工作区**禁用**的插件（工作区级，与主机白名单正交）。
   *
   * 只影响本地 offload 注册哪些远端工具，远端进程完全不动 —— 所以开关即时生效
   * （下一次会话建立时），不需要重启远端 Server。
   */
  setDisabledPlugins(localPath: string, plugins: readonly string[]): void {
    const normalized = pluginListOf(plugins) ?? []
    const binding = this.rt.bindings.list().find((item) => item.localPath === localPath)
    if (binding === undefined || binding.server === undefined) {
      throw new Error(`没有找到该远端工作区：${localPath}`)
    }
    const { disabledPlugins: _drop, ...rest } = binding.server
    // 空数组等价于「全部启用」，直接删字段：不往老文件里塞无意义的值。
    this.rt.bindings.setServer(localPath, normalized.length === 0 ? rest : { ...rest, disabledPlugins: normalized })
    this.refreshBindings()
  }

  /** 该主机的全部状态（含未懒加载的主机：从绑定推出 idle）。 */
  statuses(): ServerStatus[] {
    this.refreshBindings()
    const live = new Map(this.service.statuses().map((s) => [s.hostKey, s]))
    const out: ServerStatus[] = []
    for (const [hostKey, bindings] of this.bindingsOfKey) {
      const existing = live.get(hostKey)
      if (existing !== undefined) {
        out.push(existing)
        live.delete(hostKey)
        continue
      }
      const first = bindings[0]
      if (first === undefined || first.server === undefined) continue
      out.push(this.syntheticStatus(hostKey, first.hostId, this.effectiveConfig(first.server)))
    }
    // 服务里可能还有已断开但仍有记录的主机。
    out.push(...live.values())
    return out
  }

  private syntheticStatus(hostKey: string, hostId: string, config: RemoteServerConfig): ServerStatus {
    return {
      hostKey,
      hostId,
      phase: 'idle',
      submode: config.submode,
      ...(config.remotePort === undefined ? {} : { remotePort: config.remotePort }),
      ...(config.localPort === undefined ? {} : { localPort: config.localPort }),
      ...(config.proxy === undefined ? {} : { proxy: config.proxy }),
      reconnectCount: 0
    }
  }

  /** 工作区视图里的 Server 摘要。 */
  viewOf(binding: RemoteBinding): RemoteWorkspaceServerView | undefined {
    if (binding.server === undefined) return undefined
    const base = {
      enabled: binding.server.enabled,
      submode: binding.server.submode,
      autoSyncPlugins: binding.server.autoSyncPlugins === true,
      ...(binding.server.proxy === undefined ? {} : { proxy: binding.server.proxy })
    }
    let hostKey: string
    try {
      hostKey = this.hostKey(binding.hostId)
    } catch {
      return { ...base, phase: 'idle' }
    }
    const status = this.service.status(hostKey)
    return {
      ...base,
      hostKey,
      ...(binding.server.remotePort === undefined ? {} : { remotePort: binding.server.remotePort }),
      ...(binding.server.localPort === undefined ? {} : { localPort: binding.server.localPort }),
      phase: status?.phase ?? 'idle',
      ...(status?.url === undefined ? {} : { url: status.url }),
      ...(status?.lastError === undefined ? {} : { lastError: status.lastError }),
      ...(status?.progress === undefined ? {} : { progress: status.progress }),
      ...(status?.stage === undefined ? {} : { stage: status.stage }),
      ...(status?.detail === undefined ? {} : { detail: status.detail }),
      ...(status?.logTail === undefined ? {} : { logTail: status.logTail }),
      workspaces: Math.max(1, this.bindingsFor(hostKey).length),
      // 属性面板展示「自动同步会推送哪些插件」= 本地自动同步清单（不再展示全量镜像）。
      ...(base.autoSyncPlugins ? { plugins: this.localAutoSyncPlugins() } : {}),
      ...(binding.server.disabledPlugins === undefined ? {} : { disabledPlugins: binding.server.disabledPlugins })
    }
  }

  /** 会自动同步到远端的插件清单（读本地 web profile；结果缓存，profile 变动时刷新一次）。 */
  private syncablePlugins(): string[] {
    if (this.pluginCache === undefined) {
      try {
        this.pluginCache = collectPluginPackages(readWebProfile())
      } catch {
        this.pluginCache = []
      }
    }
    return this.pluginCache
  }

  /**
   * 「插件」页的数据（**主机级**）：白名单 + 候选 + 远端已注册工具按插件聚合 + 全局默认清单。
   *
   * 一台主机只有一个远端进程、一份插件安装清单，所以这里只按 hostKey 查询；
   * 同一主机下的多个工作区共享这份结果（`workspaces` 只是展示用）。
   * 白名单取该主机**任意一个** Server 工作区的配置 —— 写回时是按主机一次性写回所有绑定的，
   * 它们本来就该一致（历史上不一致时以第一个为准，读到的就是实际生效的那份）。
   *
   * 远端不可达时**不抛错**：返回 `reachable: false`，前端展示「未连接」而不是红条，
   * 因为「插件页打不开」不该等于「插件坏了」。
   */
  async pluginTools(hostKey: string): Promise<RemotePluginsView> {
    const bindings = this.bindingsFor(hostKey)
    const binding = bindings[0]
    const config = binding?.server
    const autoSyncPlugins = localAutoSyncPlugins(this.defaultExcludePlugins(), this.syncablePlugins())
    const base = {
      hostKey,
      hostLabel: hostKey,
      workspaces: bindings.length,
      autoSyncPlugins,
      pending: [] as string[]
    }
    const target = await this.ensureForPluginTools(hostKey, binding, config)
    if (target === undefined) {
      return { ...base, rows: [], groups: [], reachable: false, unreachableReason: '远端主机当前不可达（SSH 未连接或引导未完成）。' }
    }
    // 远端**实际已安装**清单：读远端 profile，而不是本机候选清单。
    let state: RemoteProfileState
    let patch: string
    try {
      const shell = this.shellFor(binding?.hostId ?? '')
      const read = await readRemotePlugins(shell)
      state = read.state
      patch = read.patch
    } catch (error) {
      this.rt.log.warn(hostKey, 'remote-server', `读取远端插件清单失败：${error instanceof Error ? error.message : String(error)}`)
      return {
        ...base,
        rows: [],
        groups: [],
        reachable: false,
        unreachableReason: error instanceof Error ? error.message : String(error)
      }
    }
    const rows = toHostRows(state, patch, autoSyncPlugins)
    const installed = new Set(rows.map((row) => row.name))
    const pending = autoSyncPlugins.filter((name) => !installed.has(name))
    const groups = await this.remoteToolGroups(target, config)
    return { ...base, rows, pending, groups, reachable: true }
  }

  /** 远端已注册工具按插件聚合（读不到就返回空，不影响插件清单本身）。 */
  private async remoteToolGroups(
    target: { localPort: number; offloadToken: string },
    config: RemoteServerConfig | undefined
  ): Promise<RemotePluginGroup[]> {
    try {
      const schemas = await createHttpTransport({ localPort: target.localPort, token: target.offloadToken }).list()
      return groupToolsByPlugin(schemas, config)
    } catch (error) {
      // 404 不是「网络抖动」，而是「远端进程根本没挂这个端点」——
      // 十有八九是本插件不在远端 profile 里（被卸载 / 未在 bundles 中加载）。
      // 原样抛出「HTTP 404」只会把排查引向隧道与网络，这里直接把根因写清楚。
      const message = error instanceof Error ? error.message : String(error)
      const hint = /HTTP 404/.test(message)
        ? `远端进程未挂载 /_dshws_tools，通常是 ${SELF_PACKAGE} 未安装或未在远端 bundles 中加载（重新引导或点「立即同步插件」可修复）。原始信息：${message}`
        : message
      this.rt.log.warn('', 'remote-server', `读取远端工具清单失败：${hint}`)
      return []
    }
  }

  /**
   * 独立启用 / 禁用**远端主机上**的某个插件。
   *
   * 只写远端 profile 的补丁层（`cordis.patch.yml`）里该包自己的那一条，
   * 不受本地「自动同步」影响，也不碰其它插件与本机配置。
   * 远端进程需要重启才会按新状态加载 —— 这里只改配置并提示，不擅自重启远端。
   */
  async setRemotePluginEnabled(hostKey: string, name: string, enabled: boolean): Promise<{ ok: boolean; step: string }> {
    const binding = this.bindingsFor(hostKey)[0]
    if (binding === undefined) throw new Error(`该主机没有启用远端 Server 模式的工作区：${hostKey}`)
    const shell = this.shellFor(binding.hostId)
    const at = Date.now()
    const { state } = await readRemotePlugins(shell)
    if (!installedThirdParty(state).includes(name)) throw new Error(`远端主机上没有安装该插件：${name}`)
    const patch = await readRemotePatchText(shell)
    const wasEnabled = !isDisabledInPatch(patch, name)
    const next = withPluginDisabled(patch, name, !enabled)
    if (next === patch) {
      this.rt.log.info(binding.hostId, 'remote-server', `远端插件 ${name} 已是「${enabled ? '启用' : '禁用'}」状态，无需改动：${hostKey}`, undefined, {
        extra: { hostKey, plugin: name, enabled, version: state.dependencies[name] ?? null }
      })
      return { ok: true, step: `${name} 已${enabled ? '启用' : '禁用'}（无变化）` }
    }
    const written = await writeRemotePatchText(shell, next)
    if (!written) {
      this.rt.log.error(binding.hostId, 'remote-server', `远端插件 ${name} 状态写入失败：${hostKey}`, undefined, {
        durationMs: Date.now() - at,
        extra: { hostKey, plugin: name, from: wasEnabled, to: enabled }
      })
      throw new Error('写入远端 profile 补丁失败。')
    }
    // 记前后状态 + 版本 + 耗时：事后能回答「谁在什么时候把它关了」。
    this.rt.log.info(
      binding.hostId,
      'remote-server',
      `远端插件 ${name}：${wasEnabled ? '启用' : '禁用'} → ${enabled ? '启用' : '禁用'}（${hostKey}）`,
      undefined,
      {
        durationMs: Date.now() - at,
        extra: { hostKey, plugin: name, from: wasEnabled, to: enabled, version: state.dependencies[name] ?? null }
      }
    )
    return { ok: true, step: `远端插件 ${name} 已${enabled ? '启用' : '禁用'}，重启远端后完全生效。` }
  }

  /** 从远端主机卸载某个插件（只删目标包，其它插件与启停状态不动）。 */
  async removeRemotePlugin(hostKey: string, name: string): Promise<{ ok: boolean; step: string }> {
    const binding = this.bindingsFor(hostKey)[0]
    if (binding === undefined) throw new Error(`该主机没有启用远端 Server 模式的工作区：${hostKey}`)
    const config = this.effectiveConfig(binding.server ?? { enabled: true, submode: 'full-proxy' })
    const shell = this.shellFor(binding.hostId)
    const at = Date.now()
    // 卸载前先读一次：记下版本与启用状态，卸载后这些信息就再也读不到了。
    let before: { version: string | null; enabled: boolean | null } = { version: null, enabled: null }
    try {
      const snapshot = await readRemotePlugins(shell)
      before = {
        version: snapshot.state.dependencies[name] ?? null,
        enabled: !isDisabledInPatch(snapshot.patch, name)
      }
    } catch {
      // 读不到快照不影响卸载本身。
    }
    const result = await removeRemotePlugin(shell, config.dshBin, name)
    if (!result.ok) {
      // 后置校验发现本插件被连带删掉：立刻自愈（重装 + 让上层重启远端），
      // 否则 `/_dshws_tools` 会一直 404，远程工作区的工具全部退回本机。
      if (result.lostSelf === true) {
        this.rt.log.error(
          binding.hostId,
          'remote-server',
          `卸载 ${name} 时连带移除了 ${SELF_PACKAGE}，正在自动重装以恢复 /_dshws_tools 端点…`,
          undefined,
          { extra: { hostKey, plugin: name } }
        )
        try {
          const reinstalled = await this.installWorkspace(
            binding.hostId,
            config,
            (text) => this.rt.log.info(binding.hostId, 'remote-server', `自愈：${text}`)
          )
          this.rt.log.info(
            binding.hostId,
            'remote-server',
            `已自动重装 ${SELF_PACKAGE}（${reinstalled ? '需要重启远端生效' : '无需重启'}）`,
            undefined,
            { durationMs: Date.now() - at, extra: { hostKey } }
          )
        } catch (error) {
          this.rt.log.error(
            binding.hostId,
            'remote-server',
            `自动重装 ${SELF_PACKAGE} 失败，/_dshws_tools 端点将持续 404，请点「立即同步插件」重试。`,
            error
          )
        }
      }
      this.rt.log.error(binding.hostId, 'remote-server', `从远端卸载插件 ${name} 失败：${result.reason ?? '未知原因'}`, undefined, {
        durationMs: Date.now() - at,
        extra: { hostKey, plugin: name, ...before }
      })
      throw new Error(result.reason ?? `卸载 ${name} 失败。`)
    }
    this.rt.log.info(binding.hostId, 'remote-server', `已从远端卸载插件 ${name}（${hostKey}）`, undefined, {
      durationMs: Date.now() - at,
      extra: { hostKey, plugin: name, ...before }
    })
    return { ok: true, step: `已从远端卸载 ${name}。` }
  }

  /**
   * 「插件」页要读远端工具清单时，确保隧道与远端实例可用。
   *
   * 之前这里只 `peek()`（纯内存读），而 `disconnect()` 或 DSH 重启会把 entry 的
   * `localPort` / `offloadToken` 清空 —— 远端进程明明活着，界面却永远显示「未连接」，
   * 用户只能靠猜。现在缺信息就主动 `ensure()` 一次（内部有 pending 去重与超时），
   * 失败才回落 `reachable: false`。语义从「缓存查询」变成「确保可用后查询」。
   */
  private async ensureForPluginTools(
    hostKey: string,
    binding: RemoteBinding | undefined,
    config: RemoteServerConfig | undefined
  ): Promise<{ localPort: number; offloadToken: string } | undefined> {
    const peeked = this.service.peek(hostKey)
    if (peeked.localPort !== undefined && peeked.offloadToken !== undefined && peeked.offloadToken !== '') {
      return { localPort: peeked.localPort, offloadToken: peeked.offloadToken }
    }
    if (binding === undefined || config === undefined || config.enabled !== true) return undefined
    try {
      const result = await this.service.ensure({ hostId: binding.hostId, hostKey, config: this.effectiveConfig(config) })
      if (result.offloadToken === undefined || result.offloadToken === '') return undefined
      return { localPort: result.localPort, offloadToken: result.offloadToken }
    } catch (error) {
      this.rt.log.warn(hostKey, 'remote-server', `自动连接远端失败：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** 把工作区里填的配置补齐默认值（代理回落到插件配置）。 */
  effectiveConfig(config: RemoteServerConfig): RemoteServerConfig {
    if (config.proxy !== undefined || this.options.defaultProxy === undefined) return config
    return { ...config, proxy: this.options.defaultProxy }
  }

  /** 代理层用：取某主机当前的远端目标。 */
  targetOf(hostKey: string): { remotePort: number; token: string } | undefined {
    return this.service.targetOf(hostKey)
  }

  /** 释放（插件卸载）。 */
  async dispose(): Promise<void> {
    await this.service.dispose()
    this.bindingsOfKey.clear()
  }
}

export type { ServerStatus }

/** 供测试与网关使用的纯函数：把远程路径规范成 POSIX（绝不落到本地 fs）。 */
export function posixRemotePath(input: string): string {
  return normalizeRemotePath(input)
}

/**
 * 把远端工具清单按插件聚合（「插件」页的卡片数据）。
 *
 * 规则：
 * - 未归因（无 `pluginName`）的工具统一归到 `UNKNOWN_PLUGIN` 组，**并且始终启用** ——
 *   归因失败不能变成「工具消失」。
 * - `installed` 目前恒为 true（能列出来就说明远端已装）；保留字段是为了以后能展示
 *   「白名单里有但远端没装」的候选插件。
 * - 组内工具名排序，组间按插件名排序，保证 UI 稳定。
 */
export function groupToolsByPlugin(
  schemas: readonly RemoteToolSchema[],
  config: RemoteServerConfig | undefined
): RemotePluginGroup[] {
  const disabled = disabledPluginSet(config)
  const groups = new Map<string, string[]>()
  for (const schema of schemas) {
    const owner = schema.pluginName === undefined || schema.pluginName === '' ? UNKNOWN_PLUGIN : schema.pluginName
    const list = groups.get(owner)
    if (list === undefined) groups.set(owner, [schema.name])
    else list.push(schema.name)
  }
  return [...groups.entries()]
    .map(([pluginName, tools]) => ({
      pluginName,
      tools: [...tools].sort(),
      installed: true,
      // 未归因组永远启用：否则一次归因失败就会让所有工具「消失」，用户无法自救。
      enabled: pluginName === UNKNOWN_PLUGIN ? true : !disabled.has(pluginName)
    }))
    .sort((a, b) => a.pluginName.localeCompare(b.pluginName))
}

/**
 * 本插件包根目录。
 *
 * **不能靠 `import.meta.url` 数目录层数**：tsdown 把整个插件打成单文件
 * `lib/index.js`，所有模块的 `import.meta.url` 都指向同一个 `lib/index.js`。
 * 早先这里写 `new URL('../../', …)`（按源码 `src/remote-server/host.ts` 的两层算），
 * 打包后就变成 `E:\GitHub\` —— `npm pack` 在那里找不到 package.json，
 * 直接 ENOENT 失败，远端永远装不上本插件、`/_dshws_tools` 恒 404（实测踩过）。
 *
 * 可靠做法是从**本包的 package.json 位置**反推：它固定在包根，
 * 用 createRequire 解析包名自身的清单路径，与构建产物层级无关。
 */
function packageRoot(): string {
  // createRequire(...).resolve('<pkg>/package.json') 会命中包根清单；
  // 若 exports 未暴露 package.json 则回退到「向上找 package.json」。
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`${SELF_PACKAGE}/package.json`)
    return path.dirname(manifest)
  } catch {
    let dir = path.dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 6; depth += 1) {
      if (existsSync(path.join(dir, 'package.json'))) {
        // 排除 profile 的 package.json：它同样有 package.json，但不是本包根。
        try {
          const parsed = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown }
          if (parsed.name === SELF_PACKAGE) return dir
        } catch {
          // 读不动就继续往上找。
        }
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    throw new Error(`找不到 ${SELF_PACKAGE} 的包根目录（无法定位 package.json）`)
  }
}

/** 本地打包用的临时目录（每个进程一个，避免并发 npm pack 撞车）。 */
let staging: string | undefined
function stagingDir(): string {
  staging ??= mkdtempSync(path.join(tmpdir(), 'dshws-pack-'))
  return staging
}
