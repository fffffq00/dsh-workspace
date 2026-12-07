/*
 * @Description: 隧道管理器测试（端口分配、保端口重连、健康自愈、销毁回收）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/tunnel-manager.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { Duplex } from 'node:stream'
import { TunnelManager, createNetFactory, type TunnelDialer, type TunnelFactory, type TunnelListener } from './tunnel-manager.js'

/** 内存监听器：不碰真实端口，只记录进来/关掉的连接。 */
class FakeListener implements TunnelListener {
  closed = false
  constructor(readonly port: number, private readonly onConnection: (socket: Duplex) => void) {}
  accept(): Duplex {
    const socket = new Duplex({
      read() {
        /* 无源 */
      },
      write(_chunk, _enc, cb) {
        cb()
      }
    })
    this.onConnection(socket)
    return socket
  }
  async close(): Promise<void> {
    this.closed = true
  }
}

class FakeFactory implements TunnelFactory {
  readonly listeners: FakeListener[] = []
  /** 接下来要分配出去的端口（模拟系统分配）。 */
  nextPorts: number[] = [40001, 40002, 40003]
  /** 端口被占用的集合（模拟 EADDRINUSE）。 */
  busy = new Set<number>()

  async listen(preferredPort: number, onConnection: (socket: Duplex) => void): Promise<TunnelListener> {
    const port = preferredPort === 0 ? (this.nextPorts.shift() ?? 40099) : preferredPort
    if (this.busy.has(port)) throw new Error(`listen EADDRINUSE 127.0.0.1:${port}`)
    const listener = new FakeListener(port, onConnection)
    this.listeners.push(listener)
    return listener
  }
}

/** 可控的拨号器：失败/成功由测试决定。 */
class FakeDialer implements TunnelDialer {
  fail = false
  dials = 0
  async dial(): Promise<Duplex> {
    this.dials += 1
    if (this.fail) throw new Error('SSH 通道已断开')
    return new Duplex({
      read() {
        /* noop */
      },
      write(_chunk, _enc, cb) {
        cb()
      }
    })
  }
}

describe('TunnelManager', () => {
  it('懒加载：未 ensure 之前没有任何监听与状态', () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory })
    expect(manager.statuses()).toEqual([])
    expect(manager.status('root@h:22')).toBeUndefined()
    expect(factory.listeners).toHaveLength(0)
  })

  it('首次 ensure 分配本地端口并进入 ready', async () => {
    const factory = new FakeFactory()
    const dialer = new FakeDialer()
    const phases: string[] = []
    const manager = new TunnelManager({
      dialerFor: () => dialer,
      factory,
      healthIntervalMs: 0,
      onStatus: (s) => phases.push(s.phase)
    })
    const port = await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    expect(port).toBe(40001)
    expect(phases).toEqual(['connecting', 'ready'])
    expect(manager.status('root@h:22')).toMatchObject({ phase: 'ready', localPort: 40001, remotePort: 23456 })
    // 第二次 ensure 直接复用，不再监听
    expect(await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })).toBe(40001)
    expect(factory.listeners).toHaveLength(1)
  })

  it('同一主机的多个工作区共享同一个隧道（只建一次）', async () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory, healthIntervalMs: 0 })
    const [a, b] = await Promise.all([
      manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 }),
      manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    ])
    expect(a).toBe(b)
    expect(factory.listeners).toHaveLength(1)
  })

  it('首次建立用系统分配端口；重建时首选端口被占则明确失败（不悄悄漂移端口）', async () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory, healthIntervalMs: 0 })
    const port = await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    expect(port).toBe(40001)
    // 重建（远端端口变化）时，原本地端口被别的程序抢走：不能换成新端口让页面失效。
    factory.busy.add(40001)
    await expect(manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 29999 })).rejects.toThrow(/EADDRINUSE/)
    expect(manager.status('root@h:22')?.phase).toBe('error')
  })

  it('远端端口变化时重建监听并沿用同一个本地端口', async () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory, healthIntervalMs: 0 })
    const first = await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    const second = await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 29999 })
    expect(second).toBe(first)
    expect(manager.status('root@h:22')?.remotePort).toBe(29999)
  })

  it('健康检查失败 → 自动重连并保持原端口', async () => {
    const factory = new FakeFactory()
    let healthy = true
    const manager = new TunnelManager({
      dialerFor: () => new FakeDialer(),
      factory,
      healthIntervalMs: 0,
      probeFor: () => async () => healthy,
      retryBaseDelayMs: 0
    })
    const port = await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    healthy = false
    const entry = manager.status('root@h:22')
    expect(entry?.phase).toBe('ready')
    await manager.check((manager as unknown as { entries: Map<string, never> }).entries.get('root@h:22') as never)
    expect(manager.status('root@h:22')?.localPort).toBe(port)
    expect(manager.status('root@h:22')?.phase).toBe('ready')
    expect(manager.status('root@h:22')?.reconnectCount).toBeGreaterThan(0)
    expect(factory.listeners.length).toBeGreaterThan(1)
  })

  it('重连一直失败 → 进入 error 并带原因', async () => {
    const factory = new FakeFactory()
    factory.nextPorts = [40001]
    let healthy = true
    const manager = new TunnelManager({
      dialerFor: () => new FakeDialer(),
      factory,
      healthIntervalMs: 0,
      probeFor: () => async () => healthy,
      retryBaseDelayMs: 0,
      maxReconnectAttempts: 2
    })
    await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    healthy = false
    // 让后续 listen 全部失败
    factory.listen = async () => {
      throw new Error('listen EADDRINUSE')
    }
    await manager.check((manager as unknown as { entries: Map<string, never> }).entries.get('root@h:22') as never)
    const status = manager.status('root@h:22')
    expect(status?.phase).toBe('error')
    expect(status?.lastError).toContain('重连失败')
  })

  it('转发：本地连接被拨号到远端端口', async () => {
    const factory = new FakeFactory()
    const dialer = new FakeDialer()
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    const listener = factory.listeners[0] as FakeListener
    listener.accept()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(dialer.dials).toBe(1)
  })

  it('拨号失败时触发异步自愈（不阻塞现有连接）', async () => {
    const factory = new FakeFactory()
    const dialer = new FakeDialer()
    dialer.fail = true
    const manager = new TunnelManager({
      dialerFor: () => dialer,
      factory,
      healthIntervalMs: 0,
      retryBaseDelayMs: 0
    })
    await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    const listener = factory.listeners[0] as FakeListener
    listener.accept()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(manager.status('root@h:22')?.reconnectCount).toBeGreaterThan(0)
  })

  it('destroy 关闭监听并清空状态（工作区切走）', async () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory, healthIntervalMs: 0 })
    await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
    const listener = factory.listeners[0] as FakeListener
    await manager.destroy('root@h:22')
    expect(listener.closed).toBe(true)
    expect(manager.status('root@h:22')).toBeUndefined()
  })

  it('dispose 关闭全部隧道与活动连接（插件卸载 / DSH 退出）', async () => {
    const factory = new FakeFactory()
    const manager = new TunnelManager({ dialerFor: () => new FakeDialer(), factory, healthIntervalMs: 0 })
    await manager.ensure({ hostKey: 'root@a:22', hostId: 'a', remotePort: 1 })
    await manager.ensure({ hostKey: 'root@b:22', hostId: 'b', remotePort: 2 })
    const sockets = factory.listeners.map((l) => l.accept())
    await manager.dispose()
    expect(factory.listeners.every((l) => l.closed)).toBe(true)
    expect(manager.statuses()).toEqual([])
    expect(sockets.every((s) => s.destroyed)).toBe(true)
    await expect(manager.ensure({ hostKey: 'root@a:22', hostId: 'a', remotePort: 1 })).rejects.toThrow(/已释放/)
  })

  it('默认监听器只绑 127.0.0.1 并真实分配端口', async () => {
    const factory = createNetFactory()
    const listener = await factory.listen(0, () => undefined)
    expect(listener.port).toBeGreaterThan(0)
    await listener.close()
  })

  it('定时健康检查会调用 probe', async () => {
    vi.useFakeTimers()
    try {
      const factory = new FakeFactory()
      const probe = vi.fn(async () => true)
      const manager = new TunnelManager({
        dialerFor: () => new FakeDialer(),
        factory,
        healthIntervalMs: 50,
        probeFor: () => probe
      })
      await manager.ensure({ hostKey: 'root@h:22', hostId: 'h1', remotePort: 23456 })
      await vi.advanceTimersByTimeAsync(160)
      expect(probe).toHaveBeenCalled()
      await manager.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
