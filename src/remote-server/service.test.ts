/*
 * @Description: 远端 Server 服务编排测试（引导 + 隧道 + 单主机复用 + 状态机）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/service.test.ts
 */
import { describe, expect, it } from 'vitest'
import { Duplex } from 'node:stream'
import { RemoteServerService, isHostConnected, type ServerStatus } from './service.js'
import { RemoteServerBootstrapper } from './bootstrapper.js'
import type { RemoteShell, ShellResult } from './shell.js'
import type { TunnelDialer, TunnelFactory, TunnelListener } from './tunnel-manager.js'

class ScriptedShell implements RemoteShell {
  readonly commands: string[] = []
  async run(command: string): Promise<ShellResult> {
    this.commands.push(command)
    const base = { stdout: '', stderr: '', code: 0, timedOut: false, truncated: false }
    if (/DSHWS_RUNTIME_PROBE/.test(command)) return { ...base, stdout: 'NODE:v24.9.0\nNPM:ok\nPNPM:ok' }
    if (/uname -m/.test(command)) return { ...base, stdout: 'x86_64' }
    if (/--version/.test(command)) return { ...base, stdout: '0.2.2' }
    if (/command -v flock/.test(command)) return { ...base, stdout: 'YES' }
    if (/flock -n/.test(command)) return { ...base, stdout: 'LOCKED' }
    if (/cat .*remote-server\.json/.test(command)) return { ...base, code: 1 }
    if (/\/dev\/tcp/.test(command)) return { ...base, stdout: 'CLOSED' }
    if (/cat .*remote-server\.log/.test(command)) return { ...base, stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' }
    if (/pgrep -f/.test(command)) return { ...base, stdout: '1234' }
    if (/nohup .*node -e/.test(command)) return { ...base, stdout: 'PID=1234' }
    return base
  }
}

class MemoryListener implements TunnelListener {
  closed = false
  constructor(readonly port: number) {}
  async close(): Promise<void> {
    this.closed = true
  }
}

class MemoryFactory implements TunnelFactory {
  readonly listeners: MemoryListener[] = []
  private next = 40001
  async listen(preferred: number): Promise<TunnelListener> {
    const listener = new MemoryListener(preferred === 0 ? this.next++ : preferred)
    this.listeners.push(listener)
    return listener
  }
}

const dialer: TunnelDialer = {
  async dial() {
    return new Duplex({
      read() {
        /* noop */
      },
      write(_c, _e, cb) {
        cb()
      }
    })
  }
}

describe('RemoteServerService', () => {
  it('首次 ensure 走完 引导 → 隧道 → ready，并暴露端口与 token', async () => {
    const shell = new ScriptedShell()
    const factory = new MemoryFactory()
    const phases: string[] = []
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      onStatus: (s) => phases.push(s.phase),
      createBootstrapper: (options) =>
        new RemoteServerBootstrapper({ ...options, sleep: async () => undefined, randomToken: () => 'offload-tok' })
    })
    // 注入内存监听器：TunnelManager 的 factory 只能从 deps 传入，这里直接构造一个管理器
    const { TunnelManager } = await import('./tunnel-manager.js')
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    const withTunnel = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      onStatus: (s) => phases.push(s.phase),
      tunnelManager: manager,
      createBootstrapper: (options) =>
        new RemoteServerBootstrapper({ ...options, sleep: async () => undefined, randomToken: () => 'offload-tok' })
    })
    void service
    const result = await withTunnel.ensure({
      hostId: 'h1',
      hostKey: 'root@10.7.30.150:32093',
      config: { enabled: true, submode: 'full-proxy' }
    })
    expect(result.remotePort).toBe(23456)
    expect(result.token).toBe('tok')
    expect(result.localPort).toBe(40001)
    expect(result.offloadToken).toBe('offload-tok')
    expect(phases).toContain('bootstrapping')
    expect(phases).toContain('ready')
    expect(withTunnel.status('root@10.7.30.150:32093')?.url).toContain('token=tok')
  })

  it('同一主机的多个工作区共享一次引导（并发调用合并）', async () => {
    const shell = new ScriptedShell()
    const factory = new MemoryFactory()
    const { TunnelManager } = await import('./tunnel-manager.js')
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    let bootstraps = 0
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      tunnelManager: manager,
      createBootstrapper: (options) => {
        bootstraps += 1
        return new RemoteServerBootstrapper({ ...options, sleep: async () => undefined })
      }
    })
    const config = { enabled: true, submode: 'full-proxy' as const }
    const results = await Promise.all([
      service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config }),
      service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config }),
      service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config })
    ])
    expect(bootstraps).toBe(1)
    expect(new Set(results.map((r) => r.localPort)).size).toBe(1)
    expect(factory.listeners).toHaveLength(1)
  })

  it('引导失败进入 error 并保留可读原因（前端据此显示日志尾部）', async () => {
    const shell: RemoteShell = {
      async run(command) {
        // 隔离运行时探测不到 + 架构认不出：引导必须在 check-env 阶段就明确失败。
        const base = { stdout: '', stderr: '', code: 0, timedOut: false, truncated: false }
        if (/DSHWS_RUNTIME_PROBE/.test(command)) return { ...base, stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' }
        if (/uname -m/.test(command)) return { ...base, stdout: 'sparc64' }
        return base
      }
    }
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      createBootstrapper: (options) => new RemoteServerBootstrapper({ ...options, sleep: async () => undefined })
    })
    await expect(
      service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config: { enabled: true, submode: 'full-proxy' } })
    ).rejects.toThrow(/无法识别远端 CPU 架构/)
    const status = service.status('root@h:22')
    expect(status?.phase).toBe('error')
    expect(status?.lastError).toContain('无法识别远端 CPU 架构')
  })

  it('disconnect 只断隧道，保留远端进程与端口记忆', async () => {
    const shell = new ScriptedShell()
    const factory = new MemoryFactory()
    const { TunnelManager } = await import('./tunnel-manager.js')
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      tunnelManager: manager,
      createBootstrapper: (options) => new RemoteServerBootstrapper({ ...options, sleep: async () => undefined })
    })
    const config = { enabled: true, submode: 'tool-offload' as const }
    await service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config })
    expect(factory.listeners[0]?.closed).toBe(false)
    await service.disconnect('root@h:22')
    expect(factory.listeners[0]?.closed).toBe(true)
    expect(service.status('root@h:22')?.phase).toBe('idle')
    // 远端端口仍记得（下次进入直接复用，不再引导）
    expect(service.peek('root@h:22').remotePort).toBe(23456)
  })

  it('statuses 列出所有已知主机；未引导时为空', async () => {
    const service = new RemoteServerService({ shellFor: () => new ScriptedShell(), dialerFor: () => dialer })
    expect(service.statuses()).toEqual([])
  })

  it('peek 不触发网络动作', () => {
    const shell = new ScriptedShell()
    const service = new RemoteServerService({ shellFor: () => shell, dialerFor: () => dialer })
    expect(service.peek('root@h:22')).toEqual({})
    expect(shell.commands).toHaveLength(0)
  })

  it('同一主机引导串行执行（不会并发探测 / 拉起）', async () => {
    const shell = new ScriptedShell()
    const factory = new MemoryFactory()
    const { TunnelManager } = await import('./tunnel-manager.js')
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    let inFlight = 0
    let peak = 0
    let bootstraps = 0
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      tunnelManager: manager,
      createBootstrapper: (options) => {
        bootstraps += 1
        inFlight += 1
        peak = Math.max(peak, inFlight)
        const release = (): void => {
          inFlight -= 1
        }
        return new RemoteServerBootstrapper({
          ...options,
          sleep: async () => {
            // 引导过程中让出事件循环：两条流程真的并发时，这里会看到 peak = 2。
            await new Promise((r) => setTimeout(r, 5))
            release()
          }
        })
      }
    })
    const config = { enabled: true, submode: 'full-proxy' as const }
    // 第一条真的在跑；第二条到达时必须排队等它结束。
    const first = service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config })
    await new Promise((r) => setTimeout(r, 1))
    const second = service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config })
    const results = await Promise.all([first, second])
    expect(peak).toBe(1)
    expect(new Set(results.map((r) => r.localPort)).size).toBe(1)
    expect(factory.listeners).toHaveLength(1)
    void bootstraps
  })

  it('isHostConnected 只在 ready 时为真', async () => {
    const shell = new ScriptedShell()
    const factory = new MemoryFactory()
    const { TunnelManager } = await import('./tunnel-manager.js')
    const manager = new TunnelManager({ dialerFor: () => dialer, factory, healthIntervalMs: 0 })
    const service = new RemoteServerService({
      shellFor: () => shell,
      dialerFor: () => dialer,
      tunnelManager: manager,
      createBootstrapper: (options) => new RemoteServerBootstrapper({ ...options, sleep: async () => undefined })
    })
    expect(isHostConnected(service.status('root@h:22')?.phase)).toBe(false)
    await service.ensure({ hostId: 'h1', hostKey: 'root@h:22', config: { enabled: true, submode: 'tool-offload' } })
    expect(isHostConnected(service.status('root@h:22')?.phase)).toBe(true)
    await service.disconnect('root@h:22')
    expect(isHostConnected(service.status('root@h:22')?.phase)).toBe(false)
  })
})
