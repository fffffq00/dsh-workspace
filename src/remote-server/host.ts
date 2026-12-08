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
import { RemoteServerService, type ServerStatus } from './service.js'
import type { PluginSyncReport } from './bootstrapper.js'
import { hostKeyOf, shouldRegisterWorkspace, shouldSyncProfile, type RemoteServerConfig } from './config.js'
import { collectPluginPackages, createPluginSyncSource, readWebProfile, SELF_PACKAGE } from './plugin-sync.js'
import { createProfileSyncSource } from './profile-sync.js'
import type { ProfileSyncSource, WorkspaceRegistrationTarget } from './bootstrapper.js'
import { portProbeCommand } from './shell.js'
import { installWorkspaceOnRemote, type Uploader } from './workspace-install.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeRemotePath } from '../sftp/remote-fs.js'
import type { RemoteBinding } from '../workspace/bindings.js'
import type { RemoteWorkspaceServerView } from '../wire/remote-server.js'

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
        installWorkspace: (hostId, step) => this.installWorkspace(hostId, this.effectiveConfig(this.configOfHost(hostId) ?? { enabled: true, submode: 'full-proxy' }), step),        log: (hostId, message, detail) => {
          if (detail === undefined) this.rt.log.info(hostId, 'remote-server', message)
          else this.rt.log.warn(hostId, 'remote-server', message, detail)
        },
        onStatus: (status) => {
          this.rt.log.info(status.hostId, 'remote-server', `远端 Server 状态：${status.phase}${status.localPort === undefined ? '' : `（本地 ${status.localPort} → 远端 ${status.remotePort}）`}`)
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
    return createPluginSyncSource()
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
    // 幂等：远端 profile 里已经有本插件就跳过（npm pack + 上传要几秒，每次引导都跑太浪费）。
    // 只比对包名；版本落后时由「立即同步插件」显式重装。
    const probe = await shell.run(readFileCommand('$HOME/.dsh/profiles/web/package.json'), { timeoutMs: 15_000 })
    if (probe.code === 0 && probe.stdout.includes(SELF_PACKAGE)) {
      step('远端已安装 dsh-workspace，跳过安装')
      return false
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
        const log = await this.service.logs(hostId, hostKey, config, 200)
        const status = this.service.status(hostKey) ?? this.syntheticStatus(hostKey, hostId, config)
        return { status, log }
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
      ...(base.autoSyncPlugins ? { plugins: this.syncablePlugins() } : {})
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

/** 本插件包根目录（打包后 lib/remote-server/host.js → 上两级）。 */
function packageRoot(): string {
  return fileURLToPath(new URL('../../', import.meta.url))
}

/** 本地打包用的临时目录（每个进程一个，避免并发 npm pack 撞车）。 */
let staging: string | undefined
function stagingDir(): string {
  staging ??= mkdtempSync(path.join(tmpdir(), 'dshws-pack-'))
  return staging
}
