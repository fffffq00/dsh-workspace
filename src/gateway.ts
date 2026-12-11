/*
 * @Description: Typert 远程网关 —— 浏览器调用宿主的唯一入口
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/gateway.ts
 */
import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { RemoteError, RemoteService, remoteErrorOf } from './wire/remote.js'
import type { WorkspaceRuntime } from './runtime.js'
import type { GroupRecord, HostAuth, HostProxy, HostRecord } from './types.js'
import { ERROR_CODES, SERVICE } from './wire/contract.js'
import type { AuthInput, MethodIO, ProxyInput, SaveGroupInput, SaveHostInput, WorkspaceRootView } from './wire/dto.js'
import { isSsh2Available, ssh2LoadFailure } from './ssh/lazy.js'
import { HostKeyChangedError } from './ssh/hostkey.js'
import { SshConnection } from './ssh/connection.js'
import { ResolveError, resolveTarget } from './vault/inherit.js'
import type { ResolvedTarget } from './types.js'
import { VaultLockedError, VaultUninitializedError, normalizeGroupPath } from './vault/store.js'
import type { TerminalView } from './terminal/registry.js'
import { RemoteConflictError, RemoteExistsError, normalizeRemotePath } from './sftp/remote-fs.js'
import { DEFAULT_IGNORE } from './sftp/ignore.js'
import { insideRoot, previewUrl } from './preview-route.js'
import { GitError, RemoteGit } from './git/remote-git.js'
import { LocalBrowseError, listLocalDirectory, makeLocalDirectory } from './local/browse.js'
import { fromLocalPosix, isLocalId, localReader, toLocalPosix } from './local/local-fs.js'
import { LocalGit } from './local/local-git.js'
import type { GitRepo } from './git/remote-git.js'
import type { RemoteFs } from './sftp/remote-fs.js'
import type { RemoteBinding as Binding } from './workspace/bindings.js'
import { execFromEither, resolveWorkspaceRoots, sftpFromEither } from './ssh/path-view.js'
import { LOCAL_HOST_KEY, parsePathUri, resolveWorkspacePath, toLocalPosix as toLocalPosixRoot, uriOf, type ResolvedPath, type WorkspaceRoot } from './workspace/path-resolver.js'
import { parseFileAddress } from './workspace/resource-address.js'
import { BetterSidebarError, betterSidebarSetEnabled, betterSidebarStatus } from './better-sidebar.js'
import { LocalPluginError, readLocalPlugins, setLocalPluginEnabled as applyLocalPluginEnabled } from './local-plugins.js'
import { isAllowedExternalUrl } from './wire/open-with.js'
import { openExternal } from './open-external.js'
import { foldAiChanges } from './agent/ai-changes.js'
import { subagentLive, workflowRuns } from './tasks/service.js'
import { createTeamTask, updateTeamTask } from './host-internal/teams.js'
import { MemoryNotFoundError } from './memory/store.js'
import type { RemoteServerHost, ServerStatus } from './remote-server/host.js'
import type { RemoteServerStatusView, RemoteWorkspaceServerView } from './wire/remote-server.js'
import type { RemoteBinding } from './workspace/bindings.js'
import type { RemoteServerConfig } from './remote-server/config.js'

/** 远程（RemoteFs）与本地（LocalFs）共同的文件操作面。 */
type FileOps = Pick<
  RemoteFs,
  'home' | 'list' | 'readText' | 'readData' | 'writeText' | 'mkdir' | 'createFile' | 'rename' | 'remove' | 'copy' | 'search' | 'openDownload' | 'upload' | 'statPath'
>

/**
 * 本机浏览错误 → 远程错误。消息沿用宿主 DirectoryBrowseError 的格式（`directory-picker/<kind>: ...`），
 * 浏览器端 classifyBrowseError / isEmptyDirQuirk 对两种来源一视同仁。
 */
function localRemote(error: unknown): unknown {
  if (!(error instanceof LocalBrowseError)) return error
  const kind = error.kind === 'invalid' ? 'unreadable' : error.kind
  const code = error.kind === 'exists' ? ERROR_CODES.exists : ERROR_CODES.failed
  return new RemoteError(code, `directory-picker/${kind}: ${error.message}`, {})
}

/** 新建主机测试时的临时 id（不会进入保险箱）。 */
const DRAFT_ID = '__draft__'

/** 编辑器资源分段大小（字符数）。 */
const ASSET_CHUNK_CHARS = 512 * 1024

type In<M extends keyof MethodIO> = MethodIO[M][0]
type Out<M extends keyof MethodIO> = Promise<MethodIO[M][1]>

/** SFTP 协议状态码（ssh2 放在 error.code 上）。 */
const SFTP_NO_SUCH_FILE = 2
const SFTP_PERMISSION_DENIED = 3

export type { ServerStatus }

/** 服务未装配时的静态摘要（只读绑定字段，不触发任何网络动作）。 */
function staticServerView(binding: RemoteBinding): RemoteWorkspaceServerView {
  const server = binding.server
  return {
    enabled: server?.enabled ?? false,
    submode: server?.submode ?? 'full-proxy',
    ...(server?.remotePort === undefined ? {} : { remotePort: server.remotePort }),
    ...(server?.localPort === undefined ? {} : { localPort: server.localPort }),
    autoSyncPlugins: server?.autoSyncPlugins === true,
    phase: 'idle'
  }
}

/** 远程绑定 → 唯一路径解析器的输入。 */
function toWorkspaceRoot(binding: Binding): WorkspaceRoot {
  return { localPath: binding.localPath, remoteHost: binding.hostId, remoteRoot: binding.remotePath, title: binding.title }
}

/** (hostKey, 绝对根) → 浏览器视图（路径原样，不做任何推导）。 */
function rootViewOf(hostKey: string, root: string, from: WorkspaceRoot): WorkspaceRootView {
  return {
    localPath: from.localPath,
    hostKey,
    ...(hostKey === LOCAL_HOST_KEY ? {} : { remoteHost: hostKey }),
    root,
    title: from.title
  }
}

/** 服务状态 → 浏览器视图（去掉服务端内部字段）。 */
function toStatusView(svc: RemoteServerHost): (status: ServerStatus) => RemoteServerStatusView {
  return (status) => ({
    hostKey: status.hostKey,
    hostId: status.hostId,
    phase: status.phase,
    submode: status.submode,
    ...(status.remotePort === undefined ? {} : { remotePort: status.remotePort }),
    ...(status.localPort === undefined ? {} : { localPort: status.localPort }),
    ...(status.url === undefined ? {} : { url: status.url }),
    ...(status.step === undefined ? {} : { step: status.step }),
    ...(status.progress === undefined ? {} : { progress: status.progress }),
    ...(status.stage === undefined ? {} : { stage: status.stage }),
    ...(status.detail === undefined ? {} : { detail: status.detail }),
    ...(status.errorStage === undefined ? {} : { errorStage: status.errorStage }),
    ...(status.proxy === undefined ? {} : { proxy: status.proxy }),
    reconnectCount: status.reconnectCount,
    ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
    ...(status.logTail === undefined ? {} : { logTail: status.logTail }),
    workspaces: svc.bindingsFor(status.hostKey).length
  })
}

/**
 * 把内部异常映射为带稳定 code 的 RemoteError。
 *
 * 网关会把普通 Error 统一包成 `gateway/internal`，浏览器就无法区分
 * 「保险箱锁了（该弹解锁框）」与「连接失败（该显示原因）」。所以这里逐类映射。
 */
export function toRemote(error: unknown): RemoteError {
  // 已经是带 code 的 RemoteError（如 ssh2-unavailable）就原样放行，
  // 否则会被下面的兜底分支改写成 failed，浏览器据 code 的分支全部失效。
  const existing = remoteErrorOf(error)
  if (existing !== undefined) return existing as RemoteError
  if (error instanceof VaultLockedError) {
    return new RemoteError(ERROR_CODES.vaultLocked, error.message, {})
  }
  if (error instanceof VaultUninitializedError) {
    return new RemoteError(ERROR_CODES.vaultUninitialized, error.message, {})
  }
  if (error instanceof HostKeyChangedError) {
    return new RemoteError(ERROR_CODES.hostKeyChanged, error.message, {
      endpoint: error.endpoint,
      expected: error.expected,
      actual: error.actual
    })
  }
  if (error instanceof ResolveError) {
    return new RemoteError(ERROR_CODES.invalidConfig, error.message, {})
  }
  if (error instanceof RemoteConflictError) {
    return new RemoteError(ERROR_CODES.conflict, error.message, { mtime: error.mtime, size: error.size })
  }
  if (error instanceof MemoryNotFoundError) {
    return new RemoteError(ERROR_CODES.notFound, error.message, {})
  }
  if (error instanceof RemoteExistsError) {
    return new RemoteError(ERROR_CODES.exists, error.message, { path: error.remotePath })
  }
  const sftpCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  // 本地文件（node:fs）的错误码。
  if (sftpCode === 'ENOENT') return new RemoteError(ERROR_CODES.notFound, '路径不存在（可能已被删除或移动）。', {})
  if (sftpCode === 'EACCES' || sftpCode === 'EPERM') return new RemoteError(ERROR_CODES.failed, '权限不足：当前用户无权执行此操作（或文件正被其他程序占用）。', {})
  if (sftpCode === 'EEXIST') return new RemoteError(ERROR_CODES.exists, '目标已存在。', { path: String((error as { path?: unknown }).path ?? '') })
  if (sftpCode === 'ENOTEMPTY') return new RemoteError(ERROR_CODES.failed, '目录不为空。', {})
  if (sftpCode === SFTP_NO_SUCH_FILE) {
    // ssh2 的原始消息只有 "No such file"，补上可读说明。
    return new RemoteError(ERROR_CODES.notFound, '远端路径不存在（可能已被删除或移动）。', {})
  }
  if (sftpCode === SFTP_PERMISSION_DENIED) {
    return new RemoteError(ERROR_CODES.failed, '权限不足：当前登录用户无权执行此操作。', {})
  }
  const message = error instanceof Error ? error.message : String(error)
  return new RemoteError(ERROR_CODES.failed, message, {})
}

export class WorkspaceGateway extends RemoteService {
  private readonly rt: WorkspaceRuntime

  constructor(ctx: Context, runtime: WorkspaceRuntime) {
    super(ctx, SERVICE)
    this.rt = runtime
  }

  /** 统一包裹：同步与异步异常都走 toRemote。 */
  private async guard<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      throw toRemote(error)
    }
  }

  // ---------------------------------------------------------------- 状态

  state(_: In<'state'>): Out<'state'> {
    return this.guard(async () => {
      // 先等启动时的自动解锁：否则界面会先闪出「已锁定」再自己消失。
      await this.rt.autoUnlockReady
      const { vault, pool, knownHosts } = this.rt
      const failure = ssh2LoadFailure()
      return {
        initialized: vault.isInitialized(),
        unlocked: vault.isUnlocked(),
        autoUnlock: { enabled: this.rt.autoUnlock.enabled(), scheme: this.rt.autoUnlock.scheme },
        ssh2: {
          available: isSsh2Available(),
          ...(failure !== undefined
            ? { error: failure instanceof Error ? failure.message : String(failure) }
            : {})
        },
        hosts: vault.listHostViews(),
        groups: vault.listGroupViews(),
        statuses: pool.listStatuses(),
        knownHosts: knownHosts.list(),
        terminals: this.rt.terminals.list(),
        recentTerminals: this.rt.terminals.listRecent(),
        webRoutes: this.rt.web.mounted
      }
    })
  }

  // ---------------------------------------------------------------- 主密码

  initVault(input: In<'initVault'>): Out<'initVault'> {
    return this.guard(() => {
      this.rt.vault.initialize(input.password)
      this.rt.log.info('', 'vault', '已设置主密码。')
      return { ok: true as const }
    })
  }

  unlock(input: In<'unlock'>): Out<'unlock'> {
    return this.guard(() => {
      const ok = this.rt.vault.unlock(input.password)
      // 解锁失败要留痕：连续失败可能是有人在试密码。
      if (ok) this.rt.log.info('', 'vault', '保险箱已解锁。')
      else this.rt.log.warn('', 'vault', '主密码错误，解锁失败。')
      return { ok }
    })
  }

  lock(_: In<'lock'>): Out<'lock'> {
    return this.guard(() => {
      this.rt.vault.lock()
      this.rt.log.info('', 'vault', '保险箱已上锁。')
      return { ok: true as const }
    })
  }

  changePassword(input: In<'changePassword'>): Out<'changePassword'> {
    return this.guard(async () => {
      const ok = this.rt.vault.changeMasterPassword(input.oldPassword, input.newPassword)
      if (ok) this.rt.log.info('', 'vault', '主密码已修改。')
      else this.rt.log.warn('', 'vault', '修改主密码失败：原密码错误。')
      // 已开启自动解锁：换成新密钥，否则下次启动会因密钥不匹配而解锁失败。
      if (ok && this.rt.autoUnlock.enabled()) await this.rt.autoUnlock.save(this.rt.vault.exportKey())
      return { ok }
    })
  }

  /**
   * 自动解锁开关。开启需要再输入一次主密码（确认是本人在操作），然后把密钥加密保存在本机；
   * 关闭即删除该文件，下次启动恢复手动输入主密码。
   */
  setAutoUnlock(input: In<'setAutoUnlock'>): Out<'setAutoUnlock'> {
    return this.guard(async () => {
      if (!input.enabled) {
        this.rt.autoUnlock.clear()
        this.rt.log.info('', 'vault', '已关闭自动解锁，下次启动需要输入主密码。')
        return { ok: true, enabled: false }
      }
      if (!this.rt.vault.unlock(input.password ?? '')) {
        this.rt.log.warn('', 'vault', '开启自动解锁失败：主密码错误。')
        return { ok: false, enabled: this.rt.autoUnlock.enabled() }
      }
      await this.rt.autoUnlock.save(this.rt.vault.exportKey())
      this.rt.log.info('', 'vault', `已开启自动解锁（${this.rt.autoUnlock.scheme === 'dpapi' ? 'Windows DPAPI 加密保存' : '仅本人可读的文件'}）。`)
      return { ok: true, enabled: true }
    })
  }

  // ---------------------------------------------------------------- 主机

  saveHost(input: In<'saveHost'>): Out<'saveHost'> {
    return this.guard(() => {
      const { vault, pool } = this.rt
      const existing = input.id !== undefined ? vault.getHost(input.id) : undefined
      if (input.id !== undefined && existing === undefined) {
        throw new Error(`主机不存在：${input.id}`)
      }
      if (input.id !== undefined && input.jumpHostIds.includes(input.id)) {
        throw new Error('主机不能把自己设为跳板机。')
      }
      for (const jumpId of input.jumpHostIds) {
        if (vault.getHost(jumpId) === undefined) throw new Error(`跳板机不存在：${jumpId}`)
      }

      const plain = plainHostFields(input)

      if (existing === undefined) {
        const auth = input.auth == null ? undefined : buildAuth(input.auth, undefined)
        const proxy = input.proxy == null ? undefined : buildProxy(input.proxy, undefined)
        const created = vault.createHost({
          ...plain,
          ...(auth !== undefined ? { auth } : {}),
          ...(proxy !== undefined ? { proxy } : {})
        })
        this.rt.log.info(created.id, 'config', `已新增主机「${created.label}」。`)
        logLocalShellChange(this.rt, created.id, undefined, input.allowLocalShell)
        logLocalFilesChange(this.rt, created.id, undefined, input.allowLocalFiles)
        return viewOf(this.rt, created.id)
      }

      // 编辑：只有真的改了凭据才去取旧密文 —— 改个备注不该要求解锁。
      const patch: Parameters<typeof vault.updateHost>[1] = { ...plain }
      if (input.auth !== undefined) {
        patch.auth =
          input.auth === null ? null : buildAuth(input.auth, () => this.secretsOf(existing.id).auth)
      }
      if (input.proxy !== undefined) {
        patch.proxy =
          input.proxy === null
            ? null
            : buildProxy(input.proxy, () => this.secretsOf(existing.id).proxy)
      }
      vault.updateHost(existing.id, patch)

      // 只有「连接方式」变了才断开：改名、改备注、改启动命令不影响已建立的连接，
      // 断开会把该主机上正在用的终端全部杀掉。
      if (connectionChanged(existing, input)) {
        pool.disconnect(existing.id)
        this.rt.log.info(existing.id, 'config', '连接参数已变更，已断开旧连接，下次使用时按新配置重连。')
      }
      this.rt.log.info(existing.id, 'config', `已更新主机「${input.label}」。`)
      logLocalShellChange(this.rt, existing.id, existing.allowLocalShell, input.allowLocalShell)
      logLocalFilesChange(this.rt, existing.id, existing.allowLocalFiles, input.allowLocalFiles)
      return viewOf(this.rt, existing.id)
    })
  }

  deleteHost(input: In<'deleteHost'>): Out<'deleteHost'> {
    return this.guard(() => {
      const host = this.rt.vault.getHost(input.id)
      this.rt.vault.deleteHost(input.id)
      this.rt.terminals.closeHost(input.id)
      this.rt.pool.disconnect(input.id)
      this.rt.log.info(input.id, 'config', `已删除主机「${host?.label ?? input.id}」。`)
      return { ok: true as const }
    })
  }

  /** 按需取某主机的旧凭据（编辑时沿用未修改的密码）。 */
  private secretsOf(id: string): HostRecord {
    const host = this.rt.vault.getHostWithSecrets(id)
    if (host === undefined) throw new Error(`主机不存在：${id}`)
    return host
  }

  // ---------------------------------------------------------------- 分组

  saveGroup(input: In<'saveGroup'>): Out<'saveGroup'> {
    return this.guard(() => {
      const { vault } = this.rt
      const path = normalizeGroupPath(input.path)
      const previous =
        input.previousPath !== undefined ? normalizeGroupPath(input.previousPath) : undefined

      // 先原子地改名（密文随记录一起搬走），之后就是对新路径的普通更新。
      if (previous !== undefined && previous !== '' && previous !== path) {
        vault.renameGroup(previous, path)
      }

      const existingSecrets = (): GroupRecord | undefined =>
        vault.listGroupsWithSecrets().find((g) => g.path === path)

      const defaults: Parameters<typeof vault.upsertGroup>[1] = plainGroupDefaults(input)
      if (input.auth !== undefined) {
        defaults.auth =
          input.auth === null ? null : buildAuth(input.auth, () => existingSecrets()?.defaults.auth)
      }
      if (input.proxy !== undefined) {
        defaults.proxy =
          input.proxy === null
            ? null
            : buildProxy(input.proxy, () => existingSecrets()?.defaults.proxy)
      }
      vault.upsertGroup(path, defaults)

      this.rt.log.info('', 'config', `已保存分组「${path}」。`)
      const view = vault.listGroupViews().find((g) => g.path === path)
      if (view === undefined) throw new Error(`分组保存后未找到：${path}`)
      return view
    })
  }

  deleteGroup(input: In<'deleteGroup'>): Out<'deleteGroup'> {
    return this.guard(() => {
      this.rt.vault.deleteGroup(input.path)
      this.rt.log.info('', 'config', `已删除分组「${input.path}」，其下主机已移到根。`)
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 连接

  /**
   * 测试连接。
   *
   * 用一条独立连接而不是连接池：测试不应该顶掉用户正在用的终端连接，
   * 也不应该在池里留下一条没人用的连接。测完即关。
   */
  testConnection(input: In<'testConnection'>): Out<'testConnection'> {
    return this.guard(() => this.runTest(this.rt.resolveHost(input.id), input.id))
  }

  /**
   * 用表单里尚未保存的配置测试连接（编辑 / 新建弹窗里的「测试」按钮）。
   *
   * 不落盘：按与保存相同的规则构造一条临时主机记录（凭据留空 = 沿用旧值），
   * 在内存里替换进主机库再解析目标 —— 分组继承、跳板链都按「保存后」的样子生效。
   */
  testDraft(input: In<'testDraft'>): Out<'testDraft'> {
    return this.guard(() => {
      const { vault } = this.rt
      const existing = input.id !== undefined ? vault.getHost(input.id) : undefined
      if (input.id !== undefined && existing === undefined) throw new Error(`主机不存在：${input.id}`)
      if (input.id !== undefined && input.jumpHostIds.includes(input.id)) {
        throw new Error('主机不能把自己设为跳板机。')
      }

      const draftId = existing?.id ?? DRAFT_ID
      const previous = existing === undefined ? undefined : () => this.secretsOf(existing.id)
      // 与保存语义一致：undefined = 不改（沿用旧值），null = 去掉。
      const auth =
        input.auth === undefined
          ? previous?.().auth
          : input.auth === null
            ? undefined
            : buildAuth(input.auth, previous === undefined ? undefined : () => previous().auth)
      const proxy =
        input.proxy === undefined
          ? previous?.().proxy
          : input.proxy === null
            ? undefined
            : buildProxy(input.proxy, previous === undefined ? undefined : () => previous().proxy)

      const now = new Date().toISOString()
      const draft: HostRecord = {
        ...plainHostFields(input),
        id: draftId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(auth !== undefined ? { auth } : {}),
        ...(proxy !== undefined ? { proxy } : {})
      }

      // 已解锁用全量明文库（跳板、分组继承的凭据都要）；未解锁只能用无凭据版本。
      const library = vault.isUnlocked()
        ? vault.exportPlain()
        : { hosts: vault.listHosts(), groups: vault.listGroups() }
      const hosts = new Map(library.hosts.map((h) => [h.id, h]))
      hosts.set(draftId, draft)
      let target: ResolvedTarget
      try {
        target = resolveTarget(draftId, hosts, library.groups)
      } catch (error) {
        if (error instanceof ResolveError && !vault.isUnlocked() && vault.isInitialized() && /锁定/.test(error.message)) {
          throw new VaultLockedError()
        }
        throw error
      }
      return this.runTest(target, existing?.id ?? '')
    })
  }

  /**
   * 执行一次连接测试。
   *
   * 用一条独立连接而不是连接池：测试不应该顶掉用户正在用的终端连接，
   * 也不应该在池里留下一条没人用的连接。测完即关。
   */
  private async runTest(target: ResolvedTarget, logId: string): Promise<MethodIO['testConnection'][1]> {
    if (!isSsh2Available()) {
      throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
    }
    const startedAt = Date.now()
    let connection: SshConnection | undefined
    try {
      connection = await SshConnection.connect(target, this.rt.knownHosts, this.rt.log, {
        timeoutMs: this.rt.config.connectTimeoutMs
      })
      const system = await execOnce(connection, 'uname -srm')
      const latencyMs = Date.now() - startedAt
      this.rt.log.info(logId, 'test', `连接测试成功（${latencyMs}ms）：${system}`)
      return { ok: true, latencyMs, message: '连接成功', system }
    } catch (error) {
      // 指纹变更是安全事件，要以专门的 code 抛给浏览器，不能降级成普通失败。
      if (error instanceof HostKeyChangedError) throw error
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, message }
    } finally {
      connection?.close()
    }
  }

  disconnect(input: In<'disconnect'>): Out<'disconnect'> {
    return this.guard(() => {
      this.rt.pool.disconnect(input.id)
      this.rt.log.info(input.id, 'handshake', '已手动断开连接。')
      return { ok: true as const }
    })
  }

  /**
   * 遗忘某主机的指纹记录，下次连接重新走 TOFU。
   * 这是「服务器重装后指纹变更」的正规恢复路径，必须由用户显式触发。
   */
  forgetHostKey(input: In<'forgetHostKey'>): Out<'forgetHostKey'> {
    return this.guard(() => {
      const host = this.rt.vault.getHost(input.id)
      if (host === undefined) throw new Error(`主机不存在：${input.id}`)
      this.rt.knownHosts.forget(host.hostname, host.port)
      this.rt.log.warn(
        input.id,
        'handshake',
        `已遗忘 ${host.hostname}:${host.port} 的主机指纹，下次连接将重新记录。`
      )
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 日志

  logs(input: In<'logs'>): Out<'logs'> {
    return this.guard(() => this.rt.log.list(input.hostId, input.limit ?? 200))
  }

  clearLogs(input: In<'clearLogs'>): Out<'clearLogs'> {
    return this.guard(() => {
      this.rt.log.clear(input.hostId)
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 终端

  /**
   * 打开终端。等 shell 真正就绪才返回，失败以带 code 的错误抛出：
   * 保险箱锁定时浏览器据此弹解锁框，而不是得到一个立刻报错的空终端。
   */
  openTerminal(input: In<'openTerminal'>): Out<'openTerminal'> {
    return this.guard(async () => {
      if (!isSsh2Available()) {
        throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
      }
      const host = this.rt.vault.getHost(input.hostId)
      if (host === undefined) throw new Error(`主机不存在：${input.hostId}`)
      const title = input.title?.trim() || defaultTitle(host.label, this.rt.terminals.list(), input.hostId)
      return await this.rt.terminals.open(input.hostId, {
        cols: input.cols,
        rows: input.rows,
        title,
        ...(input.cwd !== undefined && input.cwd.trim() !== '' ? { cwd: input.cwd } : {})
      })
    })
  }

  closeTerminal(input: In<'closeTerminal'>): Out<'closeTerminal'> {
    return this.guard(() => {
      this.rt.terminals.close(input.id)
      return { ok: true as const }
    })
  }

  renameTerminal(input: In<'renameTerminal'>): Out<'renameTerminal'> {
    return this.guard(() => this.rt.terminals.rename(input.id, input.title))
  }

  setTerminalKeepAlive(input: In<'setTerminalKeepAlive'>): Out<'setTerminalKeepAlive'> {
    return this.guard(() => this.rt.terminals.setKeepAlive(input.id, input.keepAlive))
  }

  clearRecentTerminals(_: In<'clearRecentTerminals'>): Out<'clearRecentTerminals'> {
    return this.guard(() => {
      this.rt.terminals.clearRecent()
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 文件（SFTP）

  sftpHome(input: In<'sftpHome'>): Out<'sftpHome'> {
    return this.guard(async () => {
      const home = await this.fs(input.hostId).home(input.hostId)
      if (isLocalId(input.hostId)) return { path: home }
      // 顺带告知 SFTP 根在 SSH 里的位置（issue #17），添加工作区弹窗据此提示映射；检测失败不影响浏览。
      const prefix = await this.rt.paths
        .view(input.hostId)
        .then((v) => v.prefix)
        .catch(() => '')
      return prefix === '' ? { path: home } : { path: home, execPrefix: prefix }
    })
  }

  sftpList(input: In<'sftpList'>): Out<'sftpList'> {
    return this.guard(() => this.fs(input.hostId).list(input.hostId, input.path))
  }

  sftpRead(input: In<'sftpRead'>): Out<'sftpRead'> {
    return this.guard(() =>
      this.fs(input.hostId).readText(input.hostId, input.path, this.rt.config.maxReadBytes)
    )
  }

  /**
   * 分段下发编辑器脚本。
   *
   * 为什么不用 HTTP 静态路由：DSH Desktop 里插件的 HTTP 路由实测不可达（资源路由 404），
   * 而本调用走的是浏览器与宿主之间已确认可用的通道，网页版 / 桌面版一致。
   * 分段是为了避免单条消息过大；前端拼接后生成 blob 地址加载，整页只取一次。
   */
  editorAsset(input: In<'editorAsset'>): Out<'editorAsset'> {
    return this.guard(() => {
      const asset = this.readAsset(input.name)
      const total = Math.max(1, Math.ceil(asset.text.length / ASSET_CHUNK_CHARS))
      if (input.index >= total) throw new Error(`分段序号越界：${input.index}/${total}`)
      const start = input.index * ASSET_CHUNK_CHARS
      return { index: input.index, total, chunk: asset.text.slice(start, start + ASSET_CHUNK_CHARS), version: asset.version }
    })
  }

  private assetCache = new Map<string, { text: string; version: string }>()

  /** 读取资源（只接受 EDITOR_ASSETS 白名单里的名字，由输入 schema 保证），按文件版本缓存。 */
  private readAsset(name: string): { text: string; version: string } {
    const dir = this.rt.web.assetsDir
    if (dir === undefined) throw new Error('编辑器资源目录未设置。')
    const file = path.join(dir, name)
    // 这里必须给「构建产物缺失」一条自己的错误：早先用 statSync 直读，ENOENT 会被 guard/toRemote
    // 统一改写成「路径不存在（可能已被删除或移动）」，前端看起来像是文件被删了，实际只是没跑构建脚本。
    if (!existsSync(file)) {
      throw new Error(
        `编辑器资源缺失：${file}。请先执行 pnpm run build:monaco 生成 lib/assets（完整构建用 pnpm run build）。`
      )
    }
    const stat = statSync(file)
    const version = `${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}`
    const cached = this.assetCache.get(name)
    if (cached !== undefined && cached.version === version) return cached
    const fresh = { text: readFileSync(file, 'utf8'), version }
    this.assetCache.set(name, fresh)
    return fresh
  }

  /** 单个内联资源的上限：远程调用是整包 JSON（base64 再膨胀 1/3），太大的图片 / 字体直接放弃内联。 */
  sftpReadData(input: In<'sftpReadData'>): Out<'sftpReadData'> {
    return this.guard(() => this.fs(input.hostId).readData(input.hostId, input.path, 8 * 1024 * 1024))
  }

  sftpWrite(input: In<'sftpWrite'>): Out<'sftpWrite'> {
    return this.guard(() =>
      this.fs(input.hostId).writeText(input.hostId, input.path, input.content, input.expectedMtime)
    )
  }

  sftpMkdir(input: In<'sftpMkdir'>): Out<'sftpMkdir'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).mkdir(input.hostId, input.parent, input.name)
    }))
  }

  sftpCreateFile(input: In<'sftpCreateFile'>): Out<'sftpCreateFile'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).createFile(input.hostId, input.parent, input.name)
    }))
  }

  sftpRename(input: In<'sftpRename'>): Out<'sftpRename'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).rename(input.hostId, input.path, input.name)
    }))
  }

  /** 删除（目录递归）。安全边界在 RemoteFs.remove 里强制，浏览器端的确认只是第一道。 */
  sftpRemove(input: In<'sftpRemove'>): Out<'sftpRemove'> {
    return this.guard(() => this.fs(input.hostId).remove(input.hostId, input.path))
  }

  sftpCopy(input: In<'sftpCopy'>): Out<'sftpCopy'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).copy(input.hostId, input.source, input.targetDir)
    }))
  }

  sftpSearch(input: In<'sftpSearch'>): Out<'sftpSearch'> {
    return this.guard(() => this.fs(input.hostId).search(input.hostId, input.root, input.query))
  }

  /**
   * 文件树自动刷新：批量取目录 mtime。单个目录失败（被删、无权限、本机越出工作区）只返回 null，不让整批失败。
   * 非目录同样返回 null —— 浏览器据此把它当作「已不存在的目录」重载其父目录。
   */
  sftpDirStamps(input: In<'sftpDirStamps'>): Out<'sftpDirStamps'> {
    return this.guard(async () => {
      const fs = this.fs(input.hostId)
      const stamps: Record<string, number | null> = {}
      await Promise.all(
        [...new Set(input.paths)].map(async (p) => {
          try {
            const s = await fs.statPath(input.hostId, p)
            stamps[p] = s !== undefined && s.type === 'dir' ? Math.floor(s.mtimeMs) : null
          } catch {
            stamps[p] = null
          }
        })
      )
      return { stamps }
    })
  }

  /** 「打开方式」：协议白名单 = 内置编辑器 + 用户保存的模板协议（不信任浏览器传来的 URL）。 */
  openExternalUrl(input: In<'openExternalUrl'>): Out<'openExternalUrl'> {
    return this.guard(async () => {
      if (!isAllowedExternalUrl(input.url, this.rt.prefs.get().sidebar.openWith)) {
        throw new RemoteError(ERROR_CODES.failed, '不允许打开该地址（协议不在白名单内，可在「侧边栏」页的「打开方式」里添加模板）。', {})
      }
      await openExternal(input.url)
      this.rt.log.info('', 'config', `已打开外部地址：${input.url.slice(0, 200)}`)
      return { ok: true as const }
    })
  }

  getPrefs(_: In<'getPrefs'>): Out<'getPrefs'> {
    return this.guard(() => this.prefsOutput())
  }

  setIgnore(input: In<'setIgnore'>): Out<'setIgnore'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setIgnore(input.rules)
      this.rt.log.info('', 'config', `已更新自定义忽略规则（${prefs.ignore.length} 条）。`)
      return this.prefsOutput(prefs)
    })
  }

  setTakeover(input: In<'setTakeover'>): Out<'setTakeover'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setTakeover(input.enabled)
      this.rt.log.info('', 'config', `已${input.enabled ? '开启' : '关闭'}「接管添加工作区」，刷新页面后生效。`)
      return this.prefsOutput(prefs)
    })
  }

  setFilesTakeover(input: In<'setFilesTakeover'>): Out<'setFilesTakeover'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setFilesTakeover(input.enabled)
      this.rt.log.info('', 'config', `已${input.enabled ? '开启' : '关闭'}「接管 DSH 文件侧栏」。`)
      return this.prefsOutput(prefs)
    })
  }

  setSidebarPrefs(input: In<'setSidebarPrefs'>): Out<'setSidebarPrefs'> {
    return this.guard(() => this.prefsOutput(this.rt.prefs.setSidebar(input)))
  }

  /**
   * 全局「默认不同步到远端」的插件清单。
   *
   * `plugins: null` = 恢复内置默认名单（用户想回到出厂设置）；
   * `[]` = 什么都不排除（回到老的「全量同步」行为）。两者语义相反，不能合并。
   */
  setDefaultExcludeSyncPlugins(input: In<'setDefaultExcludeSyncPlugins'>): Out<'setDefaultExcludeSyncPlugins'> {
    return this.guard(() =>
      this.prefsOutput(
        input.plugins === null ? this.rt.prefs.resetDefaultExcludeSyncPlugins() : this.rt.prefs.setDefaultExcludeSyncPlugins(input.plugins)
      )
    )
  }

  /** dsh-better-sidebar 状态：只在用户打开「侧边栏」管理页时查询（宿主 pluginManager 可选，缺席返回 available=false）。 */
  betterSidebarStatus(_: In<'betterSidebarStatus'>): Out<'betterSidebarStatus'> {
    return this.guard(() => betterSidebarStatus(this.rt.host.pluginManager))
  }

  /** 禁用 / 启用 dsh-better-sidebar：仅由用户在管理页确认后触发（整个 profile 生效）。 */
  betterSidebarSetEnabled(input: In<'betterSidebarSetEnabled'>): Out<'betterSidebarSetEnabled'> {
    return this.guard(async () => {
      try {
        const out = await betterSidebarSetEnabled(this.rt.host.pluginManager, input.enabled)
        const verb = input.enabled ? '启用' : '禁用'
        if (out.application === 'failed') this.rt.log.warn('', 'config', `${verb} dsh-better-sidebar 失败：${out.error ?? ''}`)
        else this.rt.log.info('', 'config', `已${verb} dsh-better-sidebar（${out.application}）。`)
        return out
      } catch (error) {
        if (error instanceof BetterSidebarError) throw new RemoteError(ERROR_CODES.failed, error.message, {})
        throw error
      }
    })
  }

  /**
   * 「插件」页「本地」视图：本机已装插件 + 本机启用状态 + 是否自动同步。
   *
   * 数据源是**磁盘 / 配置里的已安装清单**（profile package.json），再合并宿主
   * pluginManager 的运行时状态。不能直接用 `listPlugins()` 当列表 —— 它读的是
   * Loader 运行态：插件被禁用后会被 HMR 摘掉，从列表消失就再也点不回来，
   * 而且还会混进 `cordis:include` 之类宿主内部条目。
   *
   * 宿主缺席不是错误：返回 `available: false`，界面引导用户去宿主插件页手动处理。
   */
  localPlugins(_: In<'localPlugins'>): Out<'localPlugins'> {
    return this.guard(async () =>
      readLocalPlugins(this.rt.host.pluginManager, this.rt.prefs.get().defaultExcludeSyncPlugins)
    )
  }

  /** 启用 / 禁用某个本机插件（写 profile 补丁 + 热重载，整个 profile 生效）。 */
  setLocalPluginEnabled(input: In<'setLocalPluginEnabled'>): Out<'setLocalPluginEnabled'> {
    return this.guard(async () => {
      try {
        const out = await applyLocalPluginEnabled(this.rt.host.pluginManager, input.entryId, input.enabled)
        const verb = input.enabled ? '启用' : '禁用'
        if (out.application === 'failed') this.rt.log.warn('', 'config', `${verb}本机插件失败：${out.error ?? ''}`)
        else this.rt.log.info('', 'config', `已${verb}本机插件（${out.application}）：${input.entryId}`)
      } catch (error) {
        if (error instanceof LocalPluginError) throw new RemoteError(ERROR_CODES.failed, error.message, {})
        throw error
      }
      return await readLocalPlugins(this.rt.host.pluginManager, this.rt.prefs.get().defaultExcludeSyncPlugins)
    })
  }

  private prefsOutput(prefs = this.rt.prefs.get()): MethodIO['getPrefs'][1] {
    return {
      ignore: prefs.ignore,
      defaultIgnore: [...DEFAULT_IGNORE],
      takeoverAddWorkspace: prefs.takeoverAddWorkspace,
      takeoverFilesSidebar: prefs.takeoverFilesSidebar,
      sidebar: prefs.sidebar,
      defaultExcludeSyncPlugins: prefs.defaultExcludeSyncPlugins
    }
  }

  /**
   * Git 仓库面板。只允许在工作区根目录里执行，浏览器不能拿任意目录让宿主跑 git：
   * - 远程：根目录必须是该主机已登记的远程工作区
   * - 本地（hostId = local:<sessionId>）：根目录由宿主按会话 cwd 推导，忽略浏览器传的 root
   * 改动类操作（暂存 / 丢弃 / 提交 / 切换分支）写连接日志，事后可查。
   */
  git(input: In<'git'>): Out<'git'> {
    return this.guard(async () => {
      if (isLocalId(input.hostId)) return await this.localGit(input)
      const hostId = this.requireHost(input.hostId)
      const root = normalizeRemotePath(input.root)
      const binding = this.rt.bindings.list().find((b) => b.hostId === hostId && b.remotePath === root)
      if (binding === undefined) {
        throw new Error(`不是已登记的远程工作区：${root}`)
      }
      // 浏览器传的是 SFTP 视角，git 跑在 exec 里（issue #17）：进出各换一次视角。
      const view = await this.rt.paths.view(hostId)
      const execRoot = binding.execPath ?? view.toExec(root)
      const rootGit = new RemoteGit(this.rt, hostId, execRoot)
      // 在「另一个 git 工作目录」里执行（分支检出在那里）：只允许本仓库自己的工作目录，由 git 列出为准。
      let git: GitRepo = rootGit
      let where = execRoot
      if (input.worktree !== undefined && normalizeRemotePath(input.worktree) !== root) {
        where = execFromEither(view.prefix, normalizeRemotePath(input.worktree))
        if (!(await rootGit.isOwnWorktree(where))) throw new Error(`不是该仓库的工作目录：${where}`)
        git = new RemoteGit(this.rt, hostId, where)
      }
      const result = await this.gitOp(git, input, hostId, where)
      // 分支检出所在目录：换回 SFTP 视角，前端据此列目录 / 打开文件。
      if (input.op === 'branchInfo') {
        const info = result as { worktreePath?: string }
        if (info.worktreePath !== undefined) return { ...info, worktreePath: sftpFromEither(view.prefix, info.worktreePath) }
      }
      return result
    })
  }

  /** 本地工作区的 git：路径在线上是本地 POSIX 形式（/C:/x），这里与原生路径互转。 */
  private async localGit(input: In<'git'>): Promise<unknown> {
    const scope = await this.rt.localScope(input.hostId)
    const rootGit = new LocalGit(scope.root)
    let git: GitRepo = rootGit
    let where = scope.root
    if (input.worktree !== undefined) {
      const wt = fromLocalPosix(input.worktree)
      const same = process.platform === 'win32' ? wt.toLowerCase() === scope.root.toLowerCase() : wt === scope.root
      if (!same) {
        if (!(await rootGit.isOwnWorktree(wt))) throw new Error(`不是该仓库的工作目录：${input.worktree}`)
        git = new LocalGit(wt)
        where = wt
      }
    }
    const result = await this.gitOp(git, input, '', where)
    // 分支检出所在目录：换回线上的本地 POSIX 形式，前端据此列目录 / 打开文件。
    if (input.op === 'branchInfo') {
      const info = result as { worktreePath?: string }
      if (info.worktreePath !== undefined) return { ...info, worktreePath: toLocalPosix(info.worktreePath) }
    }
    return result
  }

  private async gitOp(git: GitRepo, input: In<'git'>, hostId: string, where: string): Promise<unknown> {
    const note = (what: string): void => this.rt.log.info(hostId, 'git', `${where}：${what}`)
    try {
      switch (input.op) {
        case 'status':
          return await git.status()
        case 'log':
          return { commits: await git.log(input.skip, input.limit, input.ref) }
        case 'tree':
          return await git.tree(input.ref, input.dir)
        case 'file':
          return await git.file(input.ref, input.path)
        case 'compare':
          return await git.compare(input.base, input.target)
        case 'branches':
          return { branches: await git.branches() }
        case 'show':
          return { files: await git.show(input.hash, input.parent) }
        case 'diff':
          return await git.diff(input.target)
        case 'stage':
          await git.stage(input.paths)
          note(`暂存 ${input.paths.length} 个文件`)
          return { ok: true }
        case 'unstage':
          await git.unstage(input.paths)
          note(`取消暂存 ${input.paths.length} 个文件`)
          return { ok: true }
        case 'discard':
          await git.discard(input.tracked, input.untracked)
          this.rt.log.warn(hostId, 'git', `${where}：丢弃改动 ${input.tracked.length + input.untracked.length} 个文件（${[...input.tracked, ...input.untracked].slice(0, 5).join(', ')}）`)
          return { ok: true }
        case 'commit': {
          const hash = await git.commit(input.message)
          note(`提交 ${hash}：${input.message.split('\n')[0]}`)
          return { hash }
        }
        // ---- 编辑非检出分支（临时索引，不碰工作目录）
        case 'branchInfo':
          return await git.branchInfo(input.ref)
        case 'branchChanges':
          return await git.branchChanges(input.ref)
        case 'branchSave':
          await git.branchSave(input.ref, input.path, input.content)
          return { ok: true }
        case 'branchRevert':
          await git.branchRevert(input.ref, input.paths)
          note(`${input.ref}：撤销 ${input.paths.length} 个文件的未提交改动`)
          return { ok: true }
        case 'branchDiscard':
          await git.branchDiscard(input.ref)
          this.rt.log.warn(hostId, 'git', `${where}：丢弃分支 ${input.ref} 的全部未提交改动`)
          return { ok: true }
        case 'branchCommit': {
          const hash = await git.branchCommit(input.ref, input.message)
          note(`在分支 ${input.ref} 上提交 ${hash}（未检出）：${input.message.split('\n')[0]}`)
          return { hash }
        }
        case 'createBranch': {
          const ref = await git.createBranch(input.name, input.from)
          note(`基于 ${input.from} 新建本地分支 ${ref}（未检出）`)
          return { ref }
        }
      }
    } catch (error) {
      if (error instanceof GitError) throw new RemoteError(ERROR_CODES.failed, error.message, {})
      throw error
    }
  }
  // ---------------------------------------------------------------- 本机目录（添加工作区兜底）

  /** 宿主目录选择器只有 native 能力时（macOS 桌面版），「添加工作区」的应用内浏览走这里。 */
  localList(input: In<'localList'>): Out<'localList'> {
    return this.guard(() => listLocalDirectory(input.path).catch((error: unknown) => Promise.reject(localRemote(error))))
  }

  localMkdir(input: In<'localMkdir'>): Out<'localMkdir'> {
    return this.guard(async () => {
      try {
        return { path: await makeLocalDirectory(input.parent, input.name) }
      } catch (error) {
        throw localRemote(error)
      }
    })
  }

  /**
   * 交付卡片里的文件 → 远程文件（不是远程工作区文件返回 null，浏览器交还宿主处理）。
   * 读事件与宿主 /api/present.open 同一个入口（sessionQuery.readEvent），校验规则同宿主 isPresentedData / isPresentedFile。
   * 路径一律取事件里已解析好的 uri（远程 present 写入时就定了终值），这里不重算、不反查。
   */
  presentedFile(input: In<'presentedFile'>): Out<'presentedFile'> {
    return this.guard(async () => {
      const query = this.ctx.get('sessionQuery') as
        | { readEvent(q: { sessionId: string; seq: number; before: number; after: number }, signal: AbortSignal): Promise<unknown> }
        | undefined
      if (query === undefined) return { remote: null }
      const read = (await query.readEvent({ sessionId: input.sessionId, seq: input.seq, before: 0, after: 0 }, AbortSignal.timeout(10_000))) as
        | { target?: { type?: unknown; data?: unknown } }
        | undefined
      const data = read?.target?.type === 'deliverables/presented' ? (read.target.data as { turn?: unknown; callId?: unknown; files?: unknown }) : undefined
      // 与宿主 isPresentedData 同样的校验。
      const validTurn = typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1
      if (data === undefined || !validTurn || typeof data.callId !== 'string' || data.callId === '' || !Array.isArray(data.files)) return { remote: null }
      const file = data.files[input.index] as ({ path?: unknown; uri?: unknown } & Record<string, unknown>) | undefined
      if (typeof file?.path !== 'string' || file.path.trim() === '') return { remote: null }
      const parsed = typeof file.uri === 'string' ? parsePathUri(file.uri) : undefined
      if (parsed === undefined || parsed.hostKey === LOCAL_HOST_KEY) return { remote: null }
      return { remote: { hostId: parsed.hostKey, remotePath: parsed.absPath, uri: file.uri as string } }
    })
  }

  /**
   * 会话所属工作区（浏览器 / 移动端据此拿根目录，不做任何推导）。
   * 与 agent/register.ts 同口径：会话 cwd → resolveWorkspacePath 解析出的 (hostKey, 绝对根)。
   */
  workspaceRoots(input: In<'workspaceRoots'>): Out<'workspaceRoots'> {
    return this.guard(async () => {
      const all = this.remoteRootViews()
      const ctx = await this.sessionRootContext(input.sessionId)
      if (ctx === undefined) return { root: null, all }
      // 根目录同样走唯一解析器（本机工作区也在这条路径上，不另写一套）。
      const resolved = resolveWorkspacePath(ctx.roots, ctx.own, ctx.own.localPath)
      const root = rootViewOf(resolved.hostKey, resolved.absPath, ctx.own)
      if (ctx.binding === undefined) all.push(root)
      return { root, all }
    })
  }

  /**
   * 会话的工作区上下文：全部已登记工作区 + 该会话所属工作区（cwd → 绑定，查不到就是本机工作区）。
   * 网关里所有「输入路径 → 绝对终值」都从这里起步，再交给 resolveWorkspacePath，不另写根拼接。
   */
  private async sessionRootContext(sessionId: string): Promise<{ roots: WorkspaceRoot[]; own: WorkspaceRoot; binding: Binding | undefined } | undefined> {
    const cwd = await this.sessionCwd(sessionId)
    if (cwd === undefined) return undefined
    const binding = this.rt.bindings.resolve(cwd)
    // 会话 cwd 是占位目录的子目录时也归到工作区根（不按子目录另立工作区）。
    const own: WorkspaceRoot =
      binding === undefined ? { localPath: cwd, remoteRoot: toLocalPosixRoot(cwd), title: path.basename(cwd) || cwd } : toWorkspaceRoot(binding)
    return { roots: [...this.rt.bindings.list().map(toWorkspaceRoot), own], own, binding }
  }

  /**
   * 宿主文件资源地址（dsh-resource://file/…，聊天里的 Markdown 链接 / @ 引用）→ 本插件终值 URI。
   * 浏览器不解析这类地址的路径（相对路径的基准是会话占位目录，规则只在宿主）；
   * 会话不属于本插件时返回 null，地址交还宿主处理。
   */
  resolveResource(input: In<'resolveResource'>): Out<'resolveResource'> {
    return this.guard(async () => {
      const parsed = parseFileAddress(input.address)
      if (parsed === undefined) return { uri: null }
      // 这里只认「哪个会话 + 地址里的路径」，不判断绝对 / 相对：那是 resolveWorkspacePath 的事。
      const sessionId = parsed.scope === 'session' ? parsed.sessionId : input.sessionId
      if (sessionId === undefined) return { uri: null }
      const ctx = await this.sessionRootContext(sessionId)
      if (ctx === undefined) return { uri: null }
      // 空路径 = 会话工作区根本身。
      const target = parsed.path === '' ? ctx.own.localPath : parsed.path
      try {
        return { uri: uriOf(resolveWorkspacePath(ctx.roots, ctx.own, target)) }
      } catch {
        // 远程工作区里的本机盘符路径等：不属于本插件，交还宿主。
        return { uri: null }
      }
    })
  }

  /** workspaceRoots 的 all：全部远程工作区（当前本机工作区按会话 cwd 另算，见 workspaceRoots）。 */
  private remoteRootViews(): WorkspaceRootView[] {
    return this.rt.bindings.list().map((b) => rootViewOf(b.hostId, b.remotePath, toWorkspaceRoot(b)))
  }

  /**
   * 本机任意路径只读（查看器打开工作区外的文件：聊天链接、交付卡片、@ 引用常指向下载目录 / 桌面）。
   * 只读不写：写入仍走 sftpWrite（hostId = local:<会话>，LocalFs.resolve 限定工作区并 realpath 防逃逸）。
   * 路径校验见 resolveReadablePath（拒绝相对 / UNC / 设备路径）；鉴权沿用宿主 /api 网关，不对未登录的局域网访问开放。
   */
  localRead(input: In<'localRead'>): Out<'localRead'> {
    return this.guard(() => localReader.readText(input.path, this.rt.config.maxReadBytes))
  }

  /** 字节版（base64，整包进内存，所以与 sftpReadData 同一上限；大文件走 HTTP 下载路由的 local:*）。 */
  localReadData(input: In<'localReadData'>): Out<'localReadData'> {
    return this.guard(() => localReader.readData(input.path, 8 * 1024 * 1024))
  }

  /** 「AI 改动」折叠结果的缓存：Git 侧栏每几秒轮询一次，事件没变就不重复折叠。 */
  private aiCache = new Map<string, { key: string; result: MethodIO['aiChanges'][1] }>()

  /**
   * 会话事件：运行中的会话读内存快照（与 better-sidebar 的 changes.ops、本插件 upload_to_remote 同一入口），
   * 不在内存里的冷会话只读打开持久化日志。都拿不到返回 undefined。
   */
  private async sessionEvents(sessionId: string): Promise<{ events: readonly unknown[]; live: boolean } | undefined> {
    const live = this.rt.host.sessions?.get(sessionId)
    if (typeof live?.snapshotEvents === 'function') return { events: live.snapshotEvents(), live: true }
    const persistence = this.rt.host.sessionPersistence
    if (typeof persistence?.open !== 'function') return undefined
    try {
      const handle = await persistence.open(sessionId, 'read')
      try {
        return { events: (await handle.read()).events, live: false }
      } finally {
        await handle.close()
      }
    } catch {
      return undefined
    }
  }

  private async sessionCwd(sessionId: string): Promise<string | undefined> {
    const cwd = this.rt.host.sessions?.get(sessionId)?.header?.cwd ?? (await this.rt.host.sessionPersistence?.stat(sessionId))?.header?.cwd
    return cwd === '' ? undefined : cwd
  }

  /**
   * 「AI 改动」：模型在该会话里写入 / 编辑 / 删除过的文件（见 agent/ai-changes.ts）。
   * 路径换算：远程会话按远程工作区规则（与远程工具一致，本机路径不计入）；本机会话相对 cwd 解析成本地 POSIX 形式。
   */
  aiChanges(input: In<'aiChanges'>): Out<'aiChanges'> {
    return this.guard(async () => {
      const cached = this.aiCache.get(input.sessionId)
      const got = await this.sessionEvents(input.sessionId)
      if (got === undefined) return { available: false, turn: null, files: [] }
      const cwd = await this.sessionCwd(input.sessionId)
      const last = got.events[got.events.length - 1] as { seq?: unknown } | undefined
      const key = `${got.live ? 'live' : 'cold'}:${got.events.length}:${String(last?.seq)}:${cwd ?? ''}`
      if (cached !== undefined && cached.key === key) return cached.result
      const ctx = await this.sessionRootContext(input.sessionId)
      // 与其它入口同一套规则：输入路径 → 绝对终值一律走 resolveWorkspacePath（不再自己拼 cwd）。
      const resolve = (raw: string): string | undefined => {
        if (ctx === undefined) return undefined
        try {
          return resolveWorkspacePath(ctx.roots, ctx.own, raw).absPath
        } catch {
          return undefined
        }
      }
      const result = foldAiChanges(got.events, resolve, { remote: ctx?.binding !== undefined })
      this.aiCache.set(input.sessionId, { key, result })
      // 只留最近用过的少量会话，避免长时间运行时缓存无限增长。
      if (this.aiCache.size > 32) this.aiCache.delete(this.aiCache.keys().next().value as string)
      return result
    })
  }

  /** 任务页：任务树每个会话的实时活动摘要（宿主内部对象缺失时 available=false）。 */
  tasksSubagentLive(input: In<'tasksSubagentLive'>): Out<'tasksSubagentLive'> {
    return this.guard(() => subagentLive(this.rt.host.internal, input.rootSessionId))
  }

  /** 任务页：任务树内的工作流 run。树根不在内存时退回只读打开持久化日志（与 AI 改动同一入口）。 */
  tasksWorkflowRuns(input: In<'tasksWorkflowRuns'>): Out<'tasksWorkflowRuns'> {
    return this.guard(() => workflowRuns(this.rt.host.internal, input.rootSessionId, async (id) => (await this.sessionEvents(id))?.events))
  }

  /** 团队看板：新建任务。拒绝原因以结果返回（不抛错），浏览器按 reason 提示。 */
  teamsTaskCreate(input: In<'teamsTaskCreate'>): Out<'teamsTaskCreate'> {
    return this.guard(() => createTeamTask(this.rt.host.internal, input))
  }

  /** 团队看板：修改任务（CAS，revision 过期 → reason:'conflict'）。 */
  teamsTaskUpdate(input: In<'teamsTaskUpdate'>): Out<'teamsTaskUpdate'> {
    return this.guard(() => updateTeamTask(this.rt.host.internal, input))
  }

  /** 作用域记忆：按 op 分派到 MemoryService（界面上的所有写入者都是用户）。 */
  memory(input: In<'memory'>): Out<'memory'> {
    return this.guard(() => this.rt.memory.service.handle(input))
  }

  /** 局域网访问（远程访问）：修改类 op 由 LanService 校验本机凭证（经代理的页面只读）。 */
  lan(input: In<'lan'>): Out<'lan'> {
    return this.guard(() => {
      const lan = this.rt.lan
      if (lan === undefined) throw new RemoteError(ERROR_CODES.failed, '远程访问模块未就绪。', {})
      return lan.handle(input)
    })
  }

  /** 远程会话里某文件被改之前的原文（agent/preimages.ts 的基线）；拿不到返回 null，浏览器退回相对 HEAD。 */
  aiChangeBase(input: In<'aiChangeBase'>): Out<'aiChangeBase'> {
    return this.guard(async () => {
      const binding = this.rt.bindings.resolve(await this.sessionCwd(input.sessionId))
      if (binding === undefined) return { base: null }
      const target = normalizeRemotePath(input.path)
      const entry = this.rt.preimages.list(input.sessionId).find((e) => e.hostId === binding.hostId && e.path === target)
      if (entry === undefined) return { base: null }
      if (entry.absent) return { base: { absent: true, text: '', binary: false } }
      if (entry.tooLarge || entry.sha256 === null) return { base: null }
      const buffer = this.rt.preimages.read(input.sessionId, entry.sha256)
      if (buffer === undefined) return { base: null }
      const binary = buffer.subarray(0, 8000).includes(0)
      return { base: { absent: false, text: binary ? '' : buffer.toString('utf8'), binary } }
    })
  }

  remoteWorkspaces(_: In<'remoteWorkspaces'>): Out<'remoteWorkspaces'> {
    return this.guard(() => ({
      workspaces: this.rt.bindings.list().map((b) => ({
        localPath: b.localPath,
        hostId: b.hostId,
        remotePath: b.remotePath,
        title: b.title,
        // 服务未装配（测试 / 精简环境）时也给出静态摘要，界面照样能显示连接模式。
        ...(this.workspaceServerView(b) === undefined ? {} : { server: this.workspaceServerView(b) })
      }))
    }))
  }

  /**
   * 远端 Server 模式：状态查询 / 运维动作 / 修改某个工作区的连接模式。
   *
   * 老工作区没有 server 字段 → 不出现在状态列表里（agentless 语义完全不变）。
   * 状态查询本身绝不触发网络动作：只有 ensure / restart 才会懒加载隧道。
   */
  remoteServer(input: In<'remoteServer'>): Out<'remoteServer'> {
    return this.guard(async () => {
      const svc = this.rt.remoteServer
      // configure 只改绑定，不依赖远端服务（服务未装配时也要能切换模式）。
      if (input.op === 'configure') {
        const binding = this.rt.bindings.list().find((b) => b.localPath === input.localPath)
        if (binding === undefined) throw new Error(`远程工作区不存在：${input.localPath}`)
        if (input.serverMode === null || input.serverMode.enabled === false) {
          this.rt.bindings.setServer(binding.localPath, undefined)
        } else {
          const existing = binding.server
          this.rt.bindings.setServer(binding.localPath, {
            enabled: true,
            submode: input.serverMode.submode,
            autoSyncPlugins: input.serverMode.autoSyncPlugins ?? existing?.autoSyncPlugins ?? true,
            // 登录配置同步与工作区注册默认开（关掉就会重新出现「开始使用 / 无法创建默认工作区」弹窗）。
            autoSyncProfile: input.serverMode.autoSyncProfile ?? existing?.autoSyncProfile ?? true,
            autoRegisterWorkspace: input.serverMode.autoRegisterWorkspace ?? existing?.autoRegisterWorkspace ?? true,
            ...(input.serverMode.syncMemory === undefined
              ? existing?.syncMemory === undefined
                ? {}
                : { syncMemory: existing.syncMemory }
              : { syncMemory: input.serverMode.syncMemory }),
            // 保留已记住的端口 / token：同主机多工作区共享同一份，重新配置模式不该丢掉它。
            ...(existing?.remotePort === undefined ? {} : { remotePort: existing.remotePort }),
            ...(existing?.localPort === undefined ? {} : { localPort: existing.localPort }),
            ...(existing?.token === undefined ? {} : { token: existing.token }),
            ...(existing?.offloadToken === undefined ? {} : { offloadToken: existing.offloadToken }),
            ...(input.serverMode.proxy === undefined
              ? existing?.proxy === undefined
                ? {}
                : { proxy: existing.proxy }
              : { proxy: input.serverMode.proxy }),
            ...(input.serverMode.installCommand === undefined
              ? existing?.installCommand === undefined
                ? {}
                : { installCommand: existing.installCommand }
              : { installCommand: input.serverMode.installCommand }),
            ...(input.serverMode.workspaceSource === undefined
              ? existing?.workspaceSource === undefined
                ? {}
                : { workspaceSource: existing.workspaceSource }
              : { workspaceSource: input.serverMode.workspaceSource }),
            // 禁用列表：[] 等价于「没有禁用项」，不写回文件。
            ...(input.serverMode.disabledPlugins === undefined
              ? existing?.disabledPlugins === undefined
                ? {}
                : { disabledPlugins: existing.disabledPlugins }
              : input.serverMode.disabledPlugins.length === 0
                ? {}
                : { disabledPlugins: input.serverMode.disabledPlugins })
          })
        }
        svc?.refreshBindings()
        const updated = this.rt.bindings.list().find((b) => b.localPath === input.localPath)
        const view = updated === undefined ? undefined : this.workspaceServerView(updated)
        return {
          statuses: svc === undefined ? [] : svc.statuses().map(toStatusView(svc)),
          ...(updated === undefined || view === undefined
            ? {}
            : {
                workspace: {
                  localPath: updated.localPath,
                  hostId: updated.hostId,
                  remotePath: updated.remotePath,
                  title: updated.title,
                  server: view
                }
              })
        }
      }
      if (svc === undefined) return { statuses: [] }
      if (input.op === 'status') {
        return { statuses: svc.statuses().map(toStatusView(svc)) }
      }
      if (input.op === 'warm') {
        // 只负责「点火」，不等结果：引导可能几十秒，弹窗要立刻切到进度视图。
        // 失败不抛给调用方 —— 状态会变成 error，前端轮询时自然看到原因与日志尾部。
        svc.refreshBindings()
        const started = svc.statuses().map(toStatusView(svc))
        void svc.action(input.hostKey, 'ensure').catch((error: unknown) => {
          this.rt.log.warn('', 'remote-server', `远端 Server 后台引导失败：${error instanceof Error ? error.message : String(error)}`)
        })
        return { statuses: started }
      }
      if (input.op === 'proxy') {
        // 远端安装代理是主机级设置：一次写回该主机下所有 Server 模式工作区。
        // 只改配置、不触发网络动作 —— 下一次 ensure / restart 时才生效。
        svc.setProxy(input.hostKey, input.proxy)
        this.rt.log.info('', 'remote-server', `远端安装代理已${input.proxy.trim() === '' ? '清除' : '设置为'}：${input.hostKey}`)
        return { statuses: svc.statuses().map(toStatusView(svc)) }
      }
      if (input.op === 'workspace-plugins') {
        // 工作区级禁用列表：只影响本地 offload 注册哪些远端工具，远端进程不动。
        svc.setDisabledPlugins(input.localPath, input.disabled)
        this.rt.log.info(
          '',
          'remote-server',
          `工作区已${input.disabled.length === 0 ? '启用全部插件' : `禁用 ${input.disabled.length} 个插件`}：${input.localPath}`
        )
        return { statuses: svc.statuses().map(toStatusView(svc)) }
      }
      if (input.op === 'plugin-tools') {
        // 主机级：一台机器一个远端进程、一份插件安装清单，与工作区无关。
        // 列表只含远端**实际已安装**的插件（读远端 profile），不是本机候选镜像。
        return { statuses: svc.statuses().map(toStatusView(svc)), plugins: await svc.pluginTools(input.hostKey) }
      }
      if (input.op === 'remote-plugin-toggle') {
        // 远端独立启停：只写远端补丁层里该包自己的那一行，不碰本地配置与其它插件。
        const out = await svc.setRemotePluginEnabled(input.hostKey, input.name, input.enabled)
        return {
          statuses: svc.statuses().map(toStatusView(svc)),
          result: { status: toStatusView(svc)(svc.statuses()[0]!), step: out.step },
          plugins: await svc.pluginTools(input.hostKey)
        }
      }
      if (input.op === 'remote-plugin-remove') {
        // 远端卸载：只删目标包，其它插件与启停状态保持不动。
        const out = await svc.removeRemotePlugin(input.hostKey, input.name)
        return {
          statuses: svc.statuses().map(toStatusView(svc)),
          result: { status: toStatusView(svc)(svc.statuses()[0]!), step: out.step },
          plugins: await svc.pluginTools(input.hostKey)
        }
      }
      const result = await svc.action(input.hostKey, input.action)
      return {
        statuses: svc.statuses().map(toStatusView(svc)),
        result: {
          status: toStatusView(svc)(result.status),
          ...(result.log === undefined ? {} : { log: result.log }),
          ...(result.step === undefined ? {} : { step: result.step }),
          ...(result.plugins === undefined ? {} : { plugins: result.plugins })
        }
      }
    })
  }

  /**
   * 预览地址。令牌只绑定「该文件所在的远程工作区根目录」：不属于任何远程工作区的路径拒绝签发，
   * 这样预览页（以及它引用的相对资源）最多只能读到这个工作区里的文件。
   */
  previewUrl(input: In<'previewUrl'>): Out<'previewUrl'> {
    return this.guard(async () => {
      const target = normalizeRemotePath(input.path)
      if (isLocalId(input.hostId)) {
        // 本地：令牌绑定会话工作区根目录（或同仓库的其他 git 工作目录），路径用线上的本地 POSIX 形式。
        const native = await this.rt.localFiles.resolve(input.hostId, target)
        const scope = await this.rt.localScope(input.hostId)
        const roots = [scope.root, ...(await scope.extraRoots())]
        const root = roots.find((r) => insideRoot(toLocalPosix(r), toLocalPosix(native)))
        if (root === undefined) throw new Error(`该文件不在当前工作区内：${target}`)
        return { url: previewUrl(this.rt.previews.grant(input.hostId, toLocalPosix(root), input.trusted === true), target) }
      }
      const hostId = this.requireHost(input.hostId)
      const bound = this.rt.bindings.list().filter((b) => b.hostId === hostId)
      let root = bound
        .filter((b) => insideRoot(b.remotePath, target))
        .sort((a, b) => b.remotePath.length - a.remotePath.length)[0]?.remotePath
      // 也允许远程工作区仓库自己的其他 git 工作目录（分支检出在那里时，远程 Git 面板在那里预览）；
      // 由 git 列出为准，令牌只绑定那个工作目录。
      if (root === undefined) {
        for (const b of bound) {
          // git 列出的是 exec 视角，换回 SFTP 视角再与浏览器给的路径比较（issue #17）。
          const roots = await (async () => {
            const view = await this.rt.paths.view(hostId)
            const listed = await new RemoteGit(this.rt, hostId, b.execPath ?? view.toExec(b.remotePath)).worktreeRoots()
            return listed.map((w) => sftpFromEither(view.prefix, w))
          })().catch(() => [] as string[])
          const hit = roots.find((w) => insideRoot(w, target))
          if (hit !== undefined) {
            root = hit
            break
          }
        }
      }
      if (root === undefined) throw new Error(`该文件不在任何远程工作区内：${target}`)
      return { url: previewUrl(this.rt.previews.grant(hostId, root, input.trusted === true), target) }
    })
  }

  /**
   * 远程工作区：先确认远程目录真实存在（连不上 / 路径错在这里就报，而不是建出一个坏工作区），
   * 再建本地占位目录并登记。DSH 工作区本身由浏览器端用返回的 localPath 创建（与官方流程一致）。
   * 路径可以是 SFTP 或 SSH 视角（手动输入时用户未必分得清）：统一存 SFTP 视角，并在 exec 里探测登记 exec 视角（issue #17）。
   */
  createRemoteWorkspace(input: In<'createRemoteWorkspace'>): Out<'createRemoteWorkspace'> {
    return this.guard(async () => {
      const hostId = this.requireHost(input.hostId)
      const host = this.rt.vault.getHost(hostId) as HostRecord
      const paths = this.rt.paths
      const roots = await resolveWorkspaceRoots(normalizeRemotePath(input.remotePath), {
        view: await paths.view(hostId),
        statSftp: (p) => this.rt.files.statPath(hostId, p),
        probeExecDir: (p) => paths.probeDir(hostId, p)
      })
      const remotePath = roots.sftpPath
      // 连接模式是「主机级」的：同一台主机已经跑着远端 Server 时，新工作区自动沿用同一套配置
      // （同一进程可服务多个目录），避免同一主机被重复引导出第二个实例。
      const inherited = input.serverMode === undefined ? this.inheritedServerMode(hostId) : undefined
      const serverConfig =
        input.serverMode === undefined
          ? inherited
          : input.serverMode.enabled === false
            ? undefined
            : {
                enabled: true,
                submode: input.serverMode.submode,
                autoSyncPlugins: input.serverMode.autoSyncPlugins ?? true,
                // 登录配置同步与工作区注册默认开 —— 这两项不写，远端页面必弹
                // 「开始使用（登录 / API Key）」和「无法创建默认工作区」。
                autoSyncProfile: input.serverMode.autoSyncProfile ?? true,
                autoRegisterWorkspace: input.serverMode.autoRegisterWorkspace ?? true,
                ...(input.serverMode.syncMemory === undefined ? {} : { syncMemory: input.serverMode.syncMemory }),
                ...(input.serverMode.proxy === undefined ? {} : { proxy: input.serverMode.proxy }),
                ...(input.serverMode.installCommand === undefined ? {} : { installCommand: input.serverMode.installCommand }),
                ...(input.serverMode.workspaceSource === undefined ? {} : { workspaceSource: input.serverMode.workspaceSource }),
                // 同主机已有工作区启用 Server 模式时，直接复用它的端口与 token（单主机单进程）。
                ...this.sharedServerPorts(hostId)
              }
      const binding = this.rt.bindings.create({
        hostId,
        endpoint: [host.hostname, host.username, String(host.port)].filter(Boolean).join('-'),
        remotePath,
        execPath: roots.execPath,
        title: input.title.trim(),
        ...(serverConfig === undefined ? {} : { server: serverConfig })
      })
      const mapped = roots.execPath === remotePath ? '' : `，SSH 路径 ${roots.execPath}`
      this.rt.log.info(hostId, 'workspace', `已创建远程工作区「${binding.title}」→ ${remotePath}${mapped}（本地占位 ${binding.localPath}）`)
      // hostKey 一并返回：创建弹窗要立刻用它开始引导并在弹窗内显示进度，
      // 否则前端只能等「远端工作区」页面的轮询，用户会以为创建失败（弹窗已关、什么也没发生）。
      return { localPath: binding.localPath, title: binding.title, hostKey: this.rt.remoteServer?.hostKey(hostId) ?? '' }
    })
  }

  /**
   * 文件操作的实现：local:<sessionId> 走本地工作区（根目录由宿主按会话推导），其余为保险箱里的远程主机。
   * 两者接口一致，侧栏前端无需区分。
   */
  private fs(hostId: string): FileOps {
    if (isLocalId(hostId)) return this.rt.localFiles
    this.requireHost(hostId)
    return this.rt.files
  }

  /** 主机必须存在于保险箱里：浏览器不能拿任意 id 让宿主去连。 */
  private requireHost(hostId: string): string {
    if (this.rt.vault.getHost(hostId) === undefined) throw new Error(`主机不存在：${hostId}`)
    if (!isSsh2Available()) {
      throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
    }
    return hostId
  }

  /** 工作区视图里的 Server 摘要：服务可用时带实时阶段，否则退回绑定的静态字段。 */
  private workspaceServerView(binding: RemoteBinding): RemoteWorkspaceServerView | undefined {
    return this.rt.remoteServer?.viewOf(binding) ?? (binding.server === undefined ? undefined : staticServerView(binding))
  }

  /**
   * 新工作区没显式指定连接模式时，沿用同主机已有 Server 模式工作区的配置。
   * 远端 `dsh web` 一个进程可以同时托管多个目录，因此第二个目录不该再引导一次。
   */
  private inheritedServerMode(hostId: string): RemoteServerConfig | undefined {
    const existing = this.rt.bindings.list().find((b) => b.hostId === hostId && b.server !== undefined && b.server.enabled)
    if (existing?.server === undefined) return undefined
    const server = existing.server
    return {
      enabled: true,
      submode: server.submode,
      autoSyncPlugins: server.autoSyncPlugins,
      ...(server.autoSyncProfile === undefined ? {} : { autoSyncProfile: server.autoSyncProfile }),
      ...(server.autoRegisterWorkspace === undefined ? {} : { autoRegisterWorkspace: server.autoRegisterWorkspace }),
      ...(server.syncMemory === undefined ? {} : { syncMemory: server.syncMemory }),
      ...(server.proxy === undefined ? {} : { proxy: server.proxy }),
      ...(server.installCommand === undefined ? {} : { installCommand: server.installCommand }),
      ...(server.workspaceSource === undefined ? {} : { workspaceSource: server.workspaceSource }),
      ...this.sharedServerPorts(hostId)
    }
  }

  /**
   * 同主机已有启用 Server 模式的工作区时，复用它的端口与 token。
   * 这是「单主机多工作区共享一个远端进程」的落点：新工作区不重新引导，直接接上。
   */
  private sharedServerPorts(hostId: string): { remotePort?: number; localPort?: number; token?: string; offloadToken?: string } {
    const existing = this.rt.bindings.list().find((b) => b.hostId === hostId && b.server !== undefined && b.server.enabled)
    const server = existing?.server
    if (server === undefined) return {}
    return {
      ...(server.remotePort === undefined ? {} : { remotePort: server.remotePort }),
      ...(server.localPort === undefined ? {} : { localPort: server.localPort }),
      ...(server.token === undefined ? {} : { token: server.token }),
      ...(server.offloadToken === undefined ? {} : { offloadToken: server.offloadToken })
    }
  }

  // ---------------------------------------------------------------- 自更新

  updateStatus(_: In<'updateStatus'>): Out<'updateStatus'> {
    return this.guard(() => this.rt.updater.status())
  }

  updateCheck(input: In<'updateCheck'>): Out<'updateCheck'> {
    return this.guard(() => this.rt.updater.check(input.force === true))
  }

  /** 安装在后台进行（pnpm 可能要一两分钟），立即返回；界面轮询 updateStatus 看进度。 */
  updateInstall(input: In<'updateInstall'>): Out<'updateInstall'> {
    return this.guard(() => (input.source === 'latest' ? this.rt.updater.startLatest() : this.rt.updater.startUpload(input.token)))
  }

  // ---------------------------------------------------------------- 备份

  exportVault(_: In<'exportVault'>): Out<'exportVault'> {
    return this.guard(() => {
      const data = this.rt.vault.exportPlain()
      this.rt.log.warn('', 'vault', `已导出明文备份（${data.hosts.length} 台主机）。请妥善保管该文件。`)
      return data
    })
  }

  importVault(input: In<'importVault'>): Out<'importVault'> {
    return this.guard(() => {
      const result = this.rt.vault.importPlain(input)
      this.rt.log.info('', 'vault', `已导入 ${result.hosts} 台主机、${result.groups} 个分组。`)
      return result
    })
  }
}

// ------------------------------------------------------------------ 辅助

/**
 * 编辑是否改变了「怎么连」。
 * 分组路径算在内：换分组可能换掉继承来的用户名、凭据、跳板与代理。
 */
function connectionChanged(before: HostRecord, input: SaveHostInput): boolean {
  if (input.auth !== undefined || input.proxy !== undefined) return true
  const nextUser = nonEmpty(input.username) ? input.username.trim() : undefined
  return (
    before.hostname !== input.hostname.trim() ||
    before.port !== input.port ||
    before.username !== nextUser ||
    before.groupPath !== normalizeGroupPath(input.groupPath) ||
    before.jumpHostIds.join('\n') !== input.jumpHostIds.join('\n')
  )
}

/** 同一主机开多个终端时自动编号：srv、srv (2)、srv (3)… */
function defaultTitle(label: string, open: TerminalView[], hostId: string): string {
  const count = open.filter((t) => t.hostId === hostId).length
  return count === 0 ? label : `${label} (${count + 1})`
}

function viewOf(rt: WorkspaceRuntime, id: string): MethodIO['saveHost'][1] {
  const view = rt.vault.listHostViews().find((h) => h.id === id)
  if (view === undefined) throw new Error(`主机保存后未找到：${id}`)
  return view
}

/**
 * 「远程会话保留本机 shell」变化时留痕（warn）：打开后模型可以在本机执行命令，事后排查要能查到是谁、何时打开的。
 * next 缺省（旧页面没提交这个键）= 未改，不记。
 */
function logLocalShellChange(rt: WorkspaceRuntime, hostId: string, prev: boolean | undefined, next: boolean | undefined): void {
  if (next === undefined || next === (prev === true)) return
  rt.log.warn(
    hostId,
    'config',
    next
      ? '已允许该主机的远程工作区会话调用本机 shell（pwsh / powershell / cmd）—— 这些命令将在本机执行；已打开的会话从下一轮对话起生效。'
      : '已禁止该主机的远程工作区会话调用本机 shell；已打开的会话从下一轮对话起隐藏。'
  )
}

/**
 * 「远程会话可用本机文件读写」变化时留痕（warn）：打开后模型的内置文件工具可以读改本机文件，
 * 事后排查要能查到是谁、何时打开的。next 缺省（旧页面没提交这个键）= 未改，不记。
 */
function logLocalFilesChange(rt: WorkspaceRuntime, hostId: string, prev: boolean | undefined, next: boolean | undefined): void {
  if (next === undefined || next === (prev === true)) return
  rt.log.warn(
    hostId,
    'config',
    next
      ? '已允许该主机的远程工作区会话用内置文件工具（read / write / edit / glob / grep）读写本机文件 —— 本机绝对路径将直接作用于这台电脑；已打开的会话从下一轮对话起生效。'
      : '已禁止该主机的远程工作区会话读写本机文件；已打开的会话从下一轮对话起恢复拒绝本机路径。'
  )
}

/** 取主机的非凭据字段，空串统一视为「未设置」。 */
function plainHostFields(input: SaveHostInput): Omit<HostRecord, 'id' | 'createdAt' | 'updatedAt' | 'auth' | 'proxy'> {
  return {
    label: input.label.trim(),
    hostname: input.hostname.trim(),
    port: input.port,
    groupPath: normalizeGroupPath(input.groupPath),
    jumpHostIds: input.jumpHostIds,
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {}),
    ...(nonEmpty(input.startupCommand) ? { startupCommand: input.startupCommand } : {}),
    ...(input.environmentVariables !== undefined && Object.keys(input.environmentVariables).length > 0
      ? { environmentVariables: input.environmentVariables }
      : {}),
    ...(nonEmpty(input.notes) ? { notes: input.notes } : {}),
    // 不能像上面那样「只在为真时写入」：updateHost 是合并补丁，关掉时必须显式写 false 才会覆盖旧值；
    // 键缺省（旧页面提交）= 不改。
    ...(input.allowLocalShell !== undefined ? { allowLocalShell: input.allowLocalShell } : {}),
    ...(input.allowLocalFiles !== undefined ? { allowLocalFiles: input.allowLocalFiles } : {})
  }
}

function plainGroupDefaults(input: SaveGroupInput): {
  username?: string
  port?: number
  jumpHostIds?: string[]
  startupCommand?: string
  environmentVariables?: Record<string, string>
  auth?: HostAuth | null
  proxy?: HostProxy | null
} {
  return {
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.jumpHostIds !== undefined && input.jumpHostIds.length > 0
      ? { jumpHostIds: input.jumpHostIds }
      : {}),
    ...(nonEmpty(input.startupCommand) ? { startupCommand: input.startupCommand } : {}),
    ...(input.environmentVariables !== undefined && Object.keys(input.environmentVariables).length > 0
      ? { environmentVariables: input.environmentVariables }
      : {})
  }
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ''
}

/**
 * 由表单输入构造认证信息。
 *
 * 凭据留空 = 沿用旧值：浏览器拿不到原文，编辑表单无法回填，
 * 所以只能约定「不填就是不改」。旧值通过 previous() 惰性获取 ——
 * 只有确实需要沿用时才解密，从而只在必要时要求解锁。
 */
function buildAuth(input: AuthInput, previous: (() => HostAuth | undefined) | undefined): HostAuth {
  switch (input.kind) {
    case 'password': {
      if (nonEmpty(input.password)) return { kind: 'password', password: input.password }
      const old = previous?.()
      if (old?.kind === 'password' && old.password !== '') return old
      throw new Error('请填写密码。')
    }
    case 'keyPath': {
      const passphrase = resolvePassphrase(input, previous, 'keyPath')
      return {
        kind: 'keyPath',
        keyPath: input.keyPath.trim(),
        ...(passphrase !== undefined ? { passphrase } : {})
      }
    }
    case 'keyContent': {
      let keyContent = input.keyContent
      if (!nonEmpty(keyContent)) {
        const old = previous?.()
        if (old?.kind === 'keyContent' && old.keyContent !== '') keyContent = old.keyContent
        else throw new Error('请粘贴私钥内容。')
      }
      const passphrase = resolvePassphrase(input, previous, 'keyContent')
      return { kind: 'keyContent', keyContent, ...(passphrase !== undefined ? { passphrase } : {}) }
    }
    case 'agent':
      return { kind: 'agent' }
  }
}

function resolvePassphrase(
  input: { passphrase?: string; clearPassphrase?: boolean },
  previous: (() => HostAuth | undefined) | undefined,
  kind: 'keyPath' | 'keyContent'
): string | undefined {
  if (input.clearPassphrase === true) return undefined
  if (nonEmpty(input.passphrase)) return input.passphrase
  const old = previous?.()
  if (old?.kind === kind && old.passphrase !== undefined) return old.passphrase
  return undefined
}

function buildProxy(input: ProxyInput, previous: (() => HostProxy | undefined) | undefined): HostProxy {
  const base: HostProxy = {
    kind: input.kind,
    host: input.host.trim(),
    port: input.port,
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {})
  }
  if (input.clearPassword === true) return base
  if (nonEmpty(input.password)) return { ...base, password: input.password }
  // 没有用户名就不可能有代理密码，不必为此去解密旧值。
  if (base.username === undefined) return base
  const old = previous?.()
  return old?.password !== undefined ? { ...base, password: old.password } : base
}

/** 执行一条短命令并返回去掉首尾空白的 stdout。 */
function execOnce(connection: SshConnection, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    connection.raw().exec(command, {}, (err, stream) => {
      if (err !== null && err !== undefined) {
        reject(err)
        return
      }
      const s = stream as NodeJS.ReadableStream & { on(event: 'close', l: () => void): void }
      let out = ''
      s.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
      })
      s.on('close', () => {
        resolve(out.trim())
      })
    })
  })
}
