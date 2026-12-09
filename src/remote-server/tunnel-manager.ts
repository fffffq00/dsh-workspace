/*
 * @Description: 本地 SSH 隧道管理器（懒加载、保端口、断线自愈、彻底回收）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/tunnel-manager.ts
 *
 * 为什么自己写而不复用 ssh2 的 forwardIn：forwardIn 只能转发到「远端能连的地址」，
 * 我们要的是「本地监听 → 远端 127.0.0.1:remotePort」，即标准的 -L 本地转发。
 * ssh2 的 client.forwardOut 正好提供这条通道，本地监听由 node:net 负责。
 *
 * 三条硬约束：
 * 1. 懒加载：不在 DSH 启动时连接所有主机，只有用户进入某个 Server 模式工作区才拉起。
 * 2. 端口稳定：断线重连必须复用同一个 localPort —— 浏览器页面、cookie 的 authority
 *    都绑在这个端口上，换端口等于让用户重新登录。
 * 3. 彻底回收：插件卸载 / DSH 退出时关掉所有监听与活动连接，防止 Windows 残留孤儿进程。
 */
import net from 'node:net'
import type { Duplex } from 'node:stream'

/** 隧道状态机（与前端状态标识一一对应）。 */
export type TunnelPhase = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'error'

export interface TunnelStatus {
  hostKey: string
  hostId: string
  phase: TunnelPhase
  /** 本地监听端口（进入 ready 后固定）。 */
  localPort?: number
  remotePort: number
  reconnectCount: number
  lastError?: string
}

/** 到远端某端口的原始双向通道。 */
export interface TunnelDialer {
  dial(remotePort: number): Promise<Duplex>
}

/** 本地监听器抽象（测试替身只需实现这三件事）。 */
export interface TunnelListener {
  readonly port: number
  close(): Promise<void>
}

export interface TunnelFactory {
  /** 在 127.0.0.1:preferredPort（0 = 系统分配）上监听；每个进来的连接交给 onConnection。 */
  listen(preferredPort: number, onConnection: (socket: Duplex) => void): Promise<TunnelListener>
}

export interface TunnelManagerOptions {
  /** 取某主机的 SSH 通道拨号器。 */
  dialerFor(hostId: string): TunnelDialer
  /** 远端端口是否仍然可连（默认用拨号器试连一次）。 */
  probeFor?(hostId: string): (remotePort: number) => Promise<boolean>
  /** 本地监听工厂；默认 node:net。 */
  factory?: TunnelFactory
  /** 健康检查间隔（毫秒）；0 = 关闭周期检查（仍保留断线事件自愈）。 */
  healthIntervalMs?: number
  /** 单次拨号超时。 */
  dialTimeoutMs?: number
  /** 重连退避基数。 */
  retryBaseDelayMs?: number
  /** 最大重连尝试次数（超过进入 error，等待用户手动重试）。 */
  maxReconnectAttempts?: number
  onStatus?(status: TunnelStatus): void
  log?(message: string, detail?: string, meta?: { durationMs?: number; extra?: Record<string, unknown> }): void
}

interface Entry {
  hostKey: string
  hostId: string
  remotePort: number
  /** 首次分配后固定不变。 */
  localPort: number | undefined
  listener: TunnelListener | undefined
  phase: TunnelPhase
  reconnectCount: number
  lastError: string | undefined
  /** 活动连接，dispose 时统一销毁。 */
  sockets: Set<Duplex>
  /** 重连定时器 / 健康检查定时器。 */
  retryTimer: ReturnType<typeof setTimeout> | undefined
  healthTimer: ReturnType<typeof setInterval> | undefined
  /** 正在进行的重建（合并并发）。 */
  pending: Promise<number> | undefined
  disposed: boolean
  attempts: number
}

const DEFAULT_HEALTH_INTERVAL_MS = 20_000
const DEFAULT_DIAL_TIMEOUT_MS = 15_000
const DEFAULT_RETRY_BASE_MS = 500
const DEFAULT_MAX_ATTEMPTS = 5

/** 默认监听器：node:net，绑 127.0.0.1（绝不绑 0.0.0.0，否则等于把远端 shell 暴露到局域网）。 */
export function createNetFactory(): TunnelFactory {
  return {
    async listen(preferredPort, onConnection) {
      const server = net.createServer((socket) => {
        socket.on('error', () => socket.destroy())
        onConnection(socket)
      })
      server.on('error', () => {
        /* 监听错误由 listen 的 reject 处理；运行期错误丢弃该连接即可 */
      })
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.removeListener('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(preferredPort, '127.0.0.1')
      })
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : preferredPort
      return {
        port,
        async close() {
          await new Promise<void>((resolve) => {
            server.close(() => resolve())
            // close 只在没有活动连接时才回调；这里不等连接自然结束，由调用方先销毁 socket。
            setTimeout(resolve, 500)
          })
        }
      }
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )
  })
}

/**
 * 按主机键管理隧道。一个 hostKey 一条隧道，同一主机的多个工作区共享。
 */
export class TunnelManager {
  private readonly entries = new Map<string, Entry>()
  private readonly factory: TunnelFactory
  private disposed = false

  constructor(private readonly options: TunnelManagerOptions) {
    this.factory = options.factory ?? createNetFactory()
  }

  /** 当前状态（前端轮询）。 */
  status(hostKey: string): TunnelStatus | undefined {
    const entry = this.entries.get(hostKey)
    return entry === undefined ? undefined : this.snapshot(entry)
  }

  /** 全部状态。 */
  statuses(): TunnelStatus[] {
    return [...this.entries.values()].map((e) => this.snapshot(e))
  }

  private snapshot(entry: Entry): TunnelStatus {
    return {
      hostKey: entry.hostKey,
      hostId: entry.hostId,
      phase: entry.phase,
      ...(entry.localPort === undefined ? {} : { localPort: entry.localPort }),
      remotePort: entry.remotePort,
      reconnectCount: entry.reconnectCount,
      ...(entry.lastError === undefined ? {} : { lastError: entry.lastError })
    }
  }

  private setPhase(entry: Entry, phase: TunnelPhase, patch: Partial<Pick<Entry, 'lastError' | 'localPort'>> = {}): void {
    entry.phase = phase
    if (patch.lastError !== undefined) entry.lastError = patch.lastError
    if (patch.localPort !== undefined) entry.localPort = patch.localPort
    this.options.onStatus?.(this.snapshot(entry))
  }

  /**
   * 确保隧道就绪，返回本地端口。并发调用合并到同一次建立。
   * 已经 ready 时直接返回现有端口（不再拨号）。
   */
  async ensure(input: { hostKey: string; hostId: string; remotePort: number }): Promise<number> {
    if (this.disposed) throw new Error('隧道管理器已释放。')
    const existing = this.entries.get(input.hostKey)
    if (existing !== undefined) {
      // 远端端口变了（重启后换了端口）：必须重建监听，且优先沿用原本地端口。
      // 这个判断必须在「已就绪就直接返回」之前 —— 否则会一直转发到旧端口。
      if (existing.remotePort !== input.remotePort) {
        if (existing.pending !== undefined) await existing.pending.catch(() => undefined)
        existing.remotePort = input.remotePort
        await this.teardownListener(existing)
        existing.phase = 'reconnecting'
        return await this.rebuild(existing, false)
      }
      if (existing.phase === 'ready' && existing.localPort !== undefined) return existing.localPort
      if (existing.pending !== undefined) return await existing.pending
      return await this.rebuild(existing, false)
    }
    const entry: Entry = {
      hostKey: input.hostKey,
      hostId: input.hostId,
      remotePort: input.remotePort,
      localPort: undefined,
      listener: undefined,
      phase: 'idle',
      reconnectCount: 0,
      lastError: undefined,
      sockets: new Set(),
      retryTimer: undefined,
      healthTimer: undefined,
      pending: undefined,
      disposed: false,
      attempts: 0
    }
    this.entries.set(input.hostKey, entry)
    return await this.rebuild(entry, true)
  }

  /** 建立（或重建）监听。保留 entry.localPort 作为首选端口。 */
  private async rebuild(entry: Entry, first: boolean): Promise<number> {
    if (entry.pending !== undefined) return await entry.pending
    const attempt = this.doRebuild(entry, first)
    entry.pending = attempt
    try {
      return await attempt
    } finally {
      if (entry.pending === attempt) entry.pending = undefined
    }
  }

  private async doRebuild(entry: Entry, first: boolean): Promise<number> {
    if (entry.disposed) throw new Error('隧道已关闭。')
    const startedAt = Date.now()
    this.setPhase(entry, first ? 'connecting' : 'reconnecting')
    const preferred = entry.localPort ?? 0
    let listener: TunnelListener
    try {
      listener = await this.factory.listen(preferred, (socket) => this.bridge(entry, socket))
    } catch (error) {
      // 首选端口被别的程序占用：退回到系统分配，但只在首次建立时允许（否则端口会漂移）。
      if (preferred !== 0 && first) {
        try {
          listener = await this.factory.listen(0, (socket) => this.bridge(entry, socket))
        } catch (retryError) {
          throw this.fail(entry, retryError)
        }
      } else {
        throw this.fail(entry, error)
      }
    }
    entry.listener = listener
    // 端口一旦分配就固定：重连时仍用同一个端口，浏览器页面与 cookie 不失效。
    entry.localPort = listener.port
    entry.attempts = 0
    this.setPhase(entry, 'ready', { localPort: listener.port, lastError: undefined })
    this.startHealthCheck(entry)
    // 隧道是「页面能不能打开」的唯一开关：建立成功必须留一条（含端口与耗时）。
    this.options.log?.(
      `SSH 隧道就绪：127.0.0.1:${listener.port} → 远端 127.0.0.1:${entry.remotePort}（${entry.hostKey}）`,
      undefined,
      {
        durationMs: Date.now() - startedAt,
        extra: { localPort: listener.port, remotePort: entry.remotePort, hostKey: entry.hostKey }
      }
    )
    return listener.port
  }

  private fail(entry: Entry, error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error)
    entry.lastError = message
    this.setPhase(entry, 'error')
    this.options.log?.(`隧道建立失败（${entry.hostKey}）：${message}`)
    return error instanceof Error ? error : new Error(message)
  }

  /** 把一个本地连接桥接到远端端口。 */
  private bridge(entry: Entry, socket: Duplex): void {
    entry.sockets.add(socket)
    const cleanup = (): void => {
      entry.sockets.delete(socket)
      socket.destroy()
    }
    socket.on('close', () => entry.sockets.delete(socket))
    socket.on('error', cleanup)
    const dialer = this.options.dialerFor(entry.hostId)
    void withTimeout(
      dialer.dial(entry.remotePort),
      this.options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS,
      `连接远端 127.0.0.1:${entry.remotePort} 超时`
    )
      .then((channel) => {
        if (entry.disposed || socket.destroyed) {
          channel.destroy()
          return
        }
        entry.sockets.add(channel)
        channel.on('close', () => {
          entry.sockets.delete(channel)
          socket.destroy()
        })
        channel.on('error', cleanup)
        socket.pipe(channel).pipe(socket)
      })
      .catch((error: unknown) => {
        // 拨号失败 = SSH 断了或远端进程没了：不打断已有连接，触发自愈。
        this.options.log?.(`隧道转发失败（${entry.hostKey}）：${error instanceof Error ? error.message : String(error)}`)
        cleanup()
        this.scheduleRecover(entry)
      })
  }

  // ---------------------------------------------------------------- 自愈

  private startHealthCheck(entry: Entry): void {
    const interval = this.options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS
    if (entry.healthTimer !== undefined) clearInterval(entry.healthTimer)
    entry.healthTimer = undefined
    if (interval <= 0) return
    entry.healthTimer = setInterval(() => {
      void this.check(entry)
    }, interval)
    // Node 的定时器不应阻止进程退出。
    ;(entry.healthTimer as { unref?: () => void }).unref?.()
  }

  /** 健康检查：远端端口是否仍可连；不可连则重建隧道（必要时由上层重新引导）。 */
  async check(entry: Entry): Promise<void> {
    if (entry.disposed || entry.phase === 'reconnecting') return
    const probe = this.options.probeFor?.(entry.hostId)
    if (probe === undefined) return
    let healthy: boolean
    try {
      healthy = await probe(entry.remotePort)
    } catch {
      healthy = false
    }
    if (healthy) return
    this.options.log?.(`隧道健康检查失败（${entry.hostKey}），准备重连`)
    await this.recover(entry)
  }

  /** 重建监听（保留端口），带退避重试。 */
  private async recover(entry: Entry): Promise<void> {
    if (entry.disposed || entry.phase === 'reconnecting') return
    const listener = entry.listener
    entry.listener = undefined
    entry.phase = 'reconnecting'
    this.setPhase(entry, 'reconnecting')
    if (listener !== undefined) {
      // 先关旧监听：端口被自己占着时无法重新 listen。
      await listener.close().catch(() => undefined)
    }
    await this.retryRebuild(entry)
  }

  private async retryRebuild(entry: Entry): Promise<void> {
    const max = this.options.maxReconnectAttempts ?? DEFAULT_MAX_ATTEMPTS
    const base = this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS
    for (let attempt = 0; attempt < max; attempt += 1) {
      if (entry.disposed) return
      entry.reconnectCount += 1
      entry.attempts += 1
      try {
        await this.rebuild(entry, false)
        this.options.log?.(`隧道已恢复（${entry.hostKey}，本地端口 ${entry.localPort}）`)
        return
      } catch (error) {
        const delay = base * 2 ** attempt
        this.options.log?.(
          `隧道重连失败（第 ${attempt + 1}/${max} 次），${delay}ms 后重试：${error instanceof Error ? error.message : String(error)}`
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
    this.setPhase(entry, 'error', { lastError: '隧道重连失败，请手动重试或检查远端 Server' })
  }

  /** 拨号失败时的异步自愈（合并到 recover，避免风暴）。 */
  private scheduleRecover(entry: Entry): void {
    if (entry.disposed || entry.retryTimer !== undefined || entry.phase === 'reconnecting') return
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined
      void this.recover(entry)
    }, 300)
    ;(entry.retryTimer as { unref?: () => void }).unref?.()
  }

  // ---------------------------------------------------------------- 回收

  private async teardownListener(entry: Entry): Promise<void> {
    if (entry.healthTimer !== undefined) {
      clearInterval(entry.healthTimer)
      entry.healthTimer = undefined
    }
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = undefined
    }
    for (const socket of entry.sockets) {
      try {
        socket.destroy()
      } catch {
        /* 已关闭 */
      }
    }
    entry.sockets.clear()
    const listener = entry.listener
    entry.listener = undefined
    if (listener !== undefined) await listener.close().catch(() => undefined)
  }

  /** 关闭某台主机的隧道（工作区切走 / 插件重载）。 */
  async destroy(hostKey: string): Promise<void> {
    const entry = this.entries.get(hostKey)
    if (entry === undefined) return
    this.entries.delete(hostKey)
    entry.disposed = true
    await this.teardownListener(entry)
    entry.phase = 'idle'
    this.options.onStatus?.(this.snapshot(entry))
  }

  /** 关闭全部隧道并清空状态（插件卸载 / DSH 退出）。 */
  async dispose(): Promise<void> {
    this.disposed = true
    const keys = [...this.entries.keys()]
    await Promise.all(keys.map((key) => this.destroy(key)))
    this.entries.clear()
  }
}

/** 用 SSH 拨号器实现 TunnelDialer（ssh2 的 forwardOut）。 */
export function dialerFromConnection(
  getConnection: () => Promise<{
    raw(): { forwardOut(srcIP: string, srcPort: number, dstIP: string, dstPort: number, cb: (err: Error | null, channel: Duplex) => void): void }
  }>
): TunnelDialer {
  return {
    async dial(remotePort) {
      const connection = await getConnection()
      return await new Promise<Duplex>((resolve, reject) => {
        connection.raw().forwardOut('127.0.0.1', 0, '127.0.0.1', remotePort, (err, channel) => {
          if (err !== null && err !== undefined) reject(err)
          else resolve(channel)
        })
      })
    }
  }
}
