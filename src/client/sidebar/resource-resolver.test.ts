/*
 * @Description: 浏览器端资源地址解析器测试 —— 终值直接返回；宿主地址问 RPC；成功才缓存；桥的改写 / 回退 / 装卸
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/resource-resolver.test.ts
 */
import { describe, expect, it } from 'vitest'
import { createResourceResolver, installOpenResourceBridge, type ResolverApi } from './resource-resolver.js'

function fakeApi(handler: (address: string, sessionId?: string) => string | null | Error) {
  const calls: Array<{ address: string; sessionId?: string }> = []
  const api: ResolverApi = {
    async call(_method, payload) {
      calls.push(payload)
      const got = handler(payload.address, payload.sessionId)
      if (got instanceof Error) throw got
      return { uri: got }
    }
  }
  return { api, calls }
}

describe('createResourceResolver', () => {
  it('dsh-resource://dshws/ 已经是终值：直接返回，不发 RPC', async () => {
    const { api, calls } = fakeApi(() => null)
    const r = createResourceResolver(api)
    await expect(r.resolve('dsh-resource://dshws/h1/srv/app/a.md', 's1')).resolves.toBe('dsh-resource://dshws/h1/srv/app/a.md')
    expect(calls).toEqual([])
  })

  it('宿主地址问 RPC，成功结果按「会话 + 地址」缓存', async () => {
    const { api, calls } = fakeApi(() => 'dsh-resource://dshws/h1/srv/app/docs/a.md')
    const r = createResourceResolver(api)
    const addr = 'dsh-resource://file/session/s1/docs/a.md'
    await expect(r.resolve(addr, 's1')).resolves.toBe('dsh-resource://dshws/h1/srv/app/docs/a.md')
    await expect(r.resolve(addr, 's1')).resolves.toBe('dsh-resource://dshws/h1/srv/app/docs/a.md')
    expect(calls).toHaveLength(1)
    // 换会话是另一条解析（相对路径的基准不同）。
    await r.resolve(addr, 's2')
    expect(calls).toHaveLength(2)
    expect(calls[1]?.sessionId).toBe('s2')
  })

  it('解析不了（宿主说 null / RPC 失败）返回 undefined，且失败不缓存', async () => {
    let fail = true
    const { api, calls } = fakeApi(() => (fail ? new Error('offline') : 'dsh-resource://dshws/h1/a'))
    const r = createResourceResolver(api)
    const addr = 'dsh-resource://file/session/s1/a'
    await expect(r.resolve(addr, 's1')).resolves.toBeUndefined()
    fail = false
    await expect(r.resolve(addr, 's1')).resolves.toBe('dsh-resource://dshws/h1/a')
    expect(calls).toHaveLength(2)
  })

  it('宿主明确返回 null 时不缓存，下次仍会问（宿主可能晚一步就绪）', async () => {
    const { api, calls } = fakeApi(() => null)
    const r = createResourceResolver(api)
    await expect(r.resolve('dsh-resource://file/absolute/C:/a.txt', 's1')).resolves.toBeUndefined()
    await expect(r.resolve('dsh-resource://file/absolute/C:/a.txt', 's1')).resolves.toBeUndefined()
    expect(calls).toHaveLength(2)
  })
})

describe('installOpenResourceBridge', () => {
  function fakeRight() {
    const calls: Array<{ address: string; options?: Record<string, unknown> }> = []
    const right = {
      openResource(address: string, options?: Record<string, unknown>) {
        calls.push({ address, options })
      }
    }
    return { right, calls }
  }

  const REWRITE = async (address: string) =>
    address.startsWith('dsh-resource://file/')
      ? { address: 'dsh-resource://dshws/h1/srv/app/a.md' }
      : undefined

  it('宿主 file 地址改写成终值 URI；已是终值的原样透传', async () => {
    const { right, calls } = fakeRight()
    const off = installOpenResourceBridge(right, REWRITE, () => 's1')
    right.openResource('dsh-resource://file/session/s1/a.md', { params: { line: 3 } })
    right.openResource('dsh-resource://dshws/h1/srv/app/b.md')
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([
      { address: 'dsh-resource://dshws/h1/srv/app/b.md', options: {} },
      { address: 'dsh-resource://dshws/h1/srv/app/a.md', options: { params: { line: 3 } } }
    ])
    off()
  })

  it('绝不强制 options.kind：宿主的 claim(address, kind) 会在 canOpen 为 false 时 throw', async () => {
    const { right, calls } = fakeRight()
    installOpenResourceBridge(right, REWRITE, () => 's1')
    right.openResource('dsh-resource://file/session/s1/a.md')
    right.openResource('dsh-resource://dshws/h1/srv/app/b.md')
    await new Promise((r) => setTimeout(r, 0))
    for (const call of calls) expect(call.options?.kind).toBeUndefined()
  })

  it('宿主说不属于本插件（改写返回 undefined）时原样放行', async () => {
    const { right, calls } = fakeRight()
    installOpenResourceBridge(right, async () => undefined, () => 's1')
    right.openResource('dsh-resource://other/x')
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ address: 'dsh-resource://other/x', options: undefined }])
  })

  it('改写抛错必须回退宿主原方法并记录日志，点击绝不静默消失', async () => {
    const { right, calls } = fakeRight()
    const logged: string[] = []
    installOpenResourceBridge(
      right,
      async () => {
        throw new Error('rpc down')
      },
      () => 's1',
      (message) => logged.push(message)
    )
    right.openResource('dsh-resource://file/session/s1/a.md')
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ address: 'dsh-resource://file/session/s1/a.md', options: undefined }])
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('解析远端路径失败')
  })

  it('openResourceIn 走自己的原方法（不是 openResource）', async () => {
    const { right } = fakeRight()
    const inCalls: Array<{ sessionId: string; address: string }> = []
    const withIn = right as typeof right & { openResourceIn(sessionId: string, address: string): void }
    withIn.openResourceIn = (sessionId: string, address: string) => {
      inCalls.push({ sessionId, address })
    }
    const off = installOpenResourceBridge(withIn, REWRITE, () => 's1')
    withIn.openResourceIn('s9', 'dsh-resource://file/session/s9/a.md')
    await new Promise((r) => setTimeout(r, 0))
    expect(inCalls).toEqual([{ sessionId: 's9', address: 'dsh-resource://dshws/h1/srv/app/a.md' }])
    off()
  })

  it('重复安装只包一层；卸载后 openResource 与 openResourceIn 都恢复原引用', () => {
    const { right } = fakeRight()
    const inCalls: string[] = []
    const withIn = right as typeof right & { openResourceIn(sessionId: string, address: string): void }
    withIn.openResourceIn = (sessionId: string) => {
      inCalls.push(sessionId)
    }
    const firstOpen = withIn.openResource
    const firstIn = withIn.openResourceIn
    const off1 = installOpenResourceBridge(withIn, REWRITE, () => 's1')
    const wrappedOpen = withIn.openResource
    const wrappedIn = withIn.openResourceIn
    expect(wrappedOpen).not.toBe(firstOpen)
    expect(wrappedIn).not.toBe(firstIn)
    // 重复安装：两个方法都不再套一层。
    installOpenResourceBridge(withIn, REWRITE, () => 's1')
    expect(withIn.openResource).toBe(wrappedOpen)
    expect(withIn.openResourceIn).toBe(wrappedIn)
    // 卸载：两个方法都必须还原，不能留下半个桥。
    off1()
    expect(withIn.openResource).toBe(firstOpen)
    expect(withIn.openResourceIn).toBe(firstIn)
  })
})
