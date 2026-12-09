/*
 * @Description: TOFU 指纹校验与连接池生命周期测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/ssh/ssh.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HostKeyChangedError, KnownHosts, fingerprintOf } from './hostkey.js'
import { SshPool } from './pool.js'
import { MIN_READY_TIMEOUT_MS, readyTimeoutOf } from './connection.js'
import { ConnectionLog } from '../log/connection-log.js'
import type { ResolvedTarget } from '../types.js'

let sandbox: string

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-ssh-'))
  process.env.DSH_HOME = sandbox
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(sandbox, { recursive: true, force: true })
})

describe('TOFU 指纹校验', () => {
  it('首次连接记录指纹', () => {
    const known = new KnownHosts()
    expect(known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))).toBe('recorded')
  })

  it('指纹一致时放行', () => {
    const known = new KnownHosts()
    known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    expect(known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))).toBe('trusted')
  })

  it('指纹变更必须拒绝 —— 不做校验等于中间人裸奔', () => {
    const known = new KnownHosts()
    known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    expect(() => known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-b'))).toThrow(
      HostKeyChangedError
    )
  })

  it('不同端口视为不同端点', () => {
    const known = new KnownHosts()
    known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    expect(known.verify('10.0.0.1', 2222, 'ssh-rsa', Buffer.from('key-b'))).toBe('recorded')
  })

  it('用户显式信任后可覆盖旧指纹', () => {
    const known = new KnownHosts()
    known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    known.trust('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-b'))
    expect(known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-b'))).toBe('trusted')
  })

  it('指纹跨实例持久化', () => {
    new KnownHosts().verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    expect(new KnownHosts().verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))).toBe('trusted')
  })

  it('指纹格式与 OpenSSH 一致（SHA256 base64 无填充）', () => {
    const fp = fingerprintOf(Buffer.from('key-a'))
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/)
    expect(fp.endsWith('=')).toBe(false)
  })

  it('变更错误里同时带上新旧指纹，便于人工核对', () => {
    const known = new KnownHosts()
    known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-a'))
    try {
      known.verify('10.0.0.1', 22, 'ssh-rsa', Buffer.from('key-b'))
      expect.unreachable('应当抛出 HostKeyChangedError')
    } catch (error) {
      const err = error as HostKeyChangedError
      expect(err.expected).toBe(fingerprintOf(Buffer.from('key-a')))
      expect(err.actual).toBe(fingerprintOf(Buffer.from('key-b')))
    }
  })
})

describe('连接池', () => {
  /** ssh2 未安装或连接失败时，池必须给出错误而不是挂死。 */
  it('连接失败时进入 error 状态并保留原因', async () => {
    const log = new ConnectionLog()
    const pool = new SshPool(new KnownHosts(), log, {
      maxReconnectAttempts: 2,
      reconnectBaseDelayMs: 1
    })
    const resolve = vi.fn<() => ResolvedTarget>(() => {
      throw new Error('boom')
    })

    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toThrow('boom')
    expect(pool.statusOf('h1', 'terminal').phase).toBe('error')
    expect(pool.statusOf('h1', 'terminal').lastError).toContain('boom')
    pool.dispose()
  })

  it('失败后按配置次数重试', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 1
    })
    const resolve = vi.fn<() => ResolvedTarget>(() => {
      throw new Error('nope')
    })
    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toThrow()
    expect(resolve).toHaveBeenCalledTimes(3)
    pool.dispose()
  })

  it('认证失败不重试 —— 连续失败可能触发服务端 fail2ban 封禁 IP', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 1
    })
    const resolve = vi.fn<() => ResolvedTarget>(() => {
      // ssh2 认证失败时的错误形态
      throw Object.assign(new Error('All configured authentication methods failed'), {
        level: 'client-authentication'
      })
    })
    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toThrow(/authentication/)
    expect(resolve).toHaveBeenCalledTimes(1)
    pool.dispose()
  })

  it('主机连不上（拒绝 / 不可达 / 解析失败 / 握手超时）不重试；连接中途断开仍重试', async () => {
    const unreachable = [
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:22'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }),
      Object.assign(new Error('getaddrinfo ENOTFOUND nope'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' })
    ]
    for (const error of unreachable) {
      const pool = new SshPool(new KnownHosts(), new ConnectionLog(), { maxReconnectAttempts: 5, reconnectBaseDelayMs: 1 })
      const resolve = vi.fn<() => ResolvedTarget>(() => {
        throw error
      })
      await expect(pool.acquire('h1', 'file', resolve)).rejects.toBe(error)
      expect(resolve).toHaveBeenCalledTimes(1)
      pool.dispose()
    }
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), { maxReconnectAttempts: 3, reconnectBaseDelayMs: 1 })
    const reset = vi.fn<() => ResolvedTarget>(() => {
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    })
    await expect(pool.acquire('h1', 'file', reset)).rejects.toThrow(/ECONNRESET/)
    expect(reset).toHaveBeenCalledTimes(3)
    pool.dispose()
  })

  it('指纹变更不重试', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 1
    })
    const resolve = vi.fn<() => ResolvedTarget>(() => {
      throw new HostKeyChangedError('h:22', 'SHA256:a', 'SHA256:b')
    })
    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toBeInstanceOf(HostKeyChangedError)
    expect(resolve).toHaveBeenCalledTimes(1)
    pool.dispose()
  })

  it('调用方声明不可重试的错误（如保险箱锁定）立即失败', async () => {
    class Locked extends Error {}
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 1,
      isRetryable: (error) => !(error instanceof Locked)
    })
    const resolve = vi.fn<() => ResolvedTarget>(() => {
      throw new Locked('vault locked')
    })
    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toThrow('vault locked')
    expect(resolve).toHaveBeenCalledTimes(1)
    pool.dispose()
  })

  it('并发 acquire 合并为一次连接尝试', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    let calls = 0
    const resolve = (): ResolvedTarget => {
      calls += 1
      throw new Error('fail')
    }
    const results = await Promise.allSettled([
      pool.acquire('h1', 'terminal', resolve),
      pool.acquire('h1', 'terminal', resolve),
      pool.acquire('h1', 'terminal', resolve)
    ])
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    // 三次并发只应触发一次真实拨号。
    expect(calls).toBe(1)
    pool.dispose()
  })

  it('终端池与文件池互不影响', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    const resolve = (): ResolvedTarget => {
      throw new Error('fail')
    }
    await expect(pool.acquire('h1', 'terminal', resolve)).rejects.toThrow()
    expect(pool.statusOf('h1', 'terminal').phase).toBe('error')
    // 文件池从未拨号，应仍是初始态。
    expect(pool.statusOf('h1', 'file').phase).toBe('idle')
    pool.dispose()
  })

  it('同一主机不同用途的握手串行执行 —— 避免并发未认证连接触发容器限流', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    let inFlight = 0
    let peak = 0
    /** 永不返回的拨号：三条并发时 if 真的同时飞，peak 会变成 3。 */
    const resolve = (): Promise<ResolvedTarget> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      return new Promise<ResolvedTarget>(() => {})
    }
    const settled = Promise.allSettled([
      pool.acquire('h1', 'terminal', resolve),
      pool.acquire('h1', 'file', resolve),
      pool.acquire('h1', 'agent', resolve)
    ])
    await new Promise((r) => setTimeout(r, 20))
    expect(peak).toBe(1)
    pool.dispose()
    void settled
  })

  it('握手锁按主机隔离：不同主机可以同时拨号', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    const started: string[] = []
    const slow = (id: string) => async (): Promise<ResolvedTarget> => {
      started.push(id)
      await new Promise((r) => setTimeout(r, 1))
      throw new Error('fail')
    }
    const results = await Promise.allSettled([
      pool.acquire('h1', 'terminal', slow('h1')),
      pool.acquire('h2', 'terminal', slow('h2'))
    ])
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(started).toEqual(['h1', 'h2'])
    pool.dispose()
  })

  it('前一条握手失败不会卡死后一条', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    const second = vi.fn<() => ResolvedTarget>(() => {
      throw new Error('second')
    })
    const first = pool.acquire('h1', 'terminal', () => {
      throw new Error('first')
    })
    const queued = pool.acquire('h1', 'file', second)
    await expect(first).rejects.toThrow('first')
    await expect(queued).rejects.toThrow('second')
    expect(second).toHaveBeenCalledTimes(1)
    pool.dispose()
  })

  it('dispose 后拒绝新连接 —— 防止插件卸载后仍在后台拨号', async () => {    const pool = new SshPool(new KnownHosts(), new ConnectionLog())
    pool.dispose()
    await expect(
      pool.acquire('h1', 'terminal', () => {
        throw new Error('should not reach')
      })
    ).rejects.toThrow(/已释放/)
  })

  it('状态变化会通知订阅者', async () => {
    const pool = new SshPool(new KnownHosts(), new ConnectionLog(), {
      maxReconnectAttempts: 1,
      reconnectBaseDelayMs: 1
    })
    const seen: string[] = []
    const off = pool.subscribeStatus((s) => seen.push(s.phase))
    await expect(
      pool.acquire('h1', 'terminal', () => {
        throw new Error('fail')
      })
    ).rejects.toThrow()
    expect(seen).toContain('connecting')
    expect(seen).toContain('error')
    off()
    pool.dispose()
  })
})

describe('握手超时下限', () => {
  it('未配置 / 配得过小时都收敛到 20 秒；配得更大时保留用户值', () => {
    expect(MIN_READY_TIMEOUT_MS).toBe(20_000)
    expect(readyTimeoutOf(undefined)).toBe(MIN_READY_TIMEOUT_MS)
    expect(readyTimeoutOf(1_000)).toBe(MIN_READY_TIMEOUT_MS)
    expect(readyTimeoutOf(Number.NaN)).toBe(MIN_READY_TIMEOUT_MS)
    expect(readyTimeoutOf(45_000)).toBe(45_000)
  })
})

describe('连接日志', () => {
  it('错误必须留痕，且带上原始 message', () => {
    const log = new ConnectionLog()
    log.error('h1', 'handshake', '连接失败', new Error('ECONNREFUSED'))
    const entries = log.list('h1')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.level).toBe('error')
    expect(entries[0]?.detail).toContain('ECONNREFUSED')
  })

  it('超出容量时丢弃最旧条目', () => {
    const log = new ConnectionLog(3)
    for (let i = 0; i < 5; i += 1) log.info('h1', 'exec', `msg-${i}`)
    const entries = log.list('h1')
    expect(entries).toHaveLength(3)
    expect(entries[0]?.message).toBe('msg-4')
  })

  it('可按主机过滤', () => {
    const log = new ConnectionLog()
    log.info('h1', 'exec', 'a')
    log.info('h2', 'exec', 'b')
    expect(log.list('h1')).toHaveLength(1)
    expect(log.list()).toHaveLength(2)
  })

  it('订阅者抛错不影响日志写入', () => {
    const log = new ConnectionLog()
    log.subscribe(() => {
      throw new Error('listener blew up')
    })
    expect(() => log.info('h1', 'exec', 'still recorded')).not.toThrow()
    expect(log.list('h1')).toHaveLength(1)
  })
})
