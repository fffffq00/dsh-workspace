/*
 * @Description: 代理与工具卸载测试（头/token 重写、HTTP/WS 转发、Schema 发现与调用转发）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/proxy-and-offload.test.ts
 */
import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  REMOTE_PROXY_PREFIX,
  createRemoteProxyHandler,
  hostKeyOfPath,
  rewriteHeaders,
  rewritePath
} from './proxy.js'
import {
  BASE_TOOL_NAMES,
  OffloadError,
  createHttpTransport,
  registerOffloadTools,
  selectOffloadTools,
  type RemoteToolSchema,
  type ToolRegistryLike
} from './offload.js'
import { OFFLOAD_ROUTE_PREFIX, createOffloadHandler, normalizeRemoteCwd, projectSchema } from './offload-route.js'

const target = { remotePort: 23456, token: 'secret-token' }

describe('请求头与路径重写', () => {
  it('Host / Origin 改成远端 authority，注入 Authorization 与 X-Forwarded-*', () => {
    const headers = rewriteHeaders(
      { host: '127.0.0.1:51234', origin: 'http://127.0.0.1:51234', accept: 'application/json', connection: 'keep-alive' },
      target,
      '127.0.0.1:51234'
    )
    expect(headers.host).toBe('127.0.0.1:23456')
    expect(headers.origin).toBe('http://127.0.0.1:23456')
    expect(headers.authorization).toBe('Bearer secret-token')
    expect(headers['x-forwarded-host']).toBe('127.0.0.1:51234')
    expect(headers.accept).toBe('application/json')
    // 逐跳头必须剔除
    expect(headers.connection).toBeUndefined()
  })

  it('已有 Authorization 时保留调用方的（工具端点用 offload token 而非启动 token）', () => {
    const headers = rewriteHeaders({ authorization: 'Bearer offload-abc' }, target, undefined)
    expect(headers.authorization).toBe('Bearer offload-abc')
  })

  it('路径前缀被剥掉，token 以远端为准覆盖', () => {
    const path = rewritePath(`${REMOTE_PROXY_PREFIX}/${encodeURIComponent('root@h:22')}/api/state?x=1&token=forged`, target, `${REMOTE_PROXY_PREFIX}/${encodeURIComponent('root@h:22')}`)
    expect(path.startsWith('/api/state?')).toBe(true)
    expect(path).toContain('token=secret-token')
    expect(path).not.toContain('forged')
    expect(path).toContain('x=1')
  })

  it('hostKeyOfPath 解析主机键，非法时 undefined', () => {
    expect(hostKeyOfPath(`${REMOTE_PROXY_PREFIX}/${encodeURIComponent('root@h:22')}/api/x`)).toBe('root@h:22')
    expect(hostKeyOfPath(`${REMOTE_PROXY_PREFIX}/`)).toBeUndefined()
    expect(hostKeyOfPath('/other/x')).toBeUndefined()
  })
})

/** 起一个假远端，记录收到的请求。 */
async function fakeUpstream(): Promise<{
  port: number
  requests: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }>
  close(): Promise<void>
}> {
  const requests: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    requests,
    close: async () =>
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

describe('HTTP 反向代理', () => {
  it('转发请求并把头改写成远端能接受的样子，响应原样回传', async () => {
    const upstream = await fakeUpstream()
    try {
      const handler = createRemoteProxyHandler({ targetOf: () => ({ remotePort: upstream.port, token: 'tok' }) })
      // 用一个最小的本地服务承载 handler，模拟宿主 webServer 的 prefix 路由
      const local = http.createServer((req, res) => {
        void handler(req, res)
      })
      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', () => resolve()))
      const localPort = (local.address() as AddressInfo).port
      try {
        const response = await fetch(`http://127.0.0.1:${localPort}${REMOTE_PROXY_PREFIX}/${encodeURIComponent('root@h:22')}/api/state?q=1`, {
          headers: { origin: `http://127.0.0.1:${localPort}` }
        })
        expect(response.status).toBe(200)
        expect(response.headers.get('x-upstream')).toBe('yes')
        const received = upstream.requests[0]
        expect(received?.url).toBe('/api/state?q=1&token=tok')
        expect(received?.headers.host).toBe(`127.0.0.1:${upstream.port}`)
        expect(received?.headers.origin).toBe(`http://127.0.0.1:${upstream.port}`)
        expect(received?.headers.authorization).toBe('Bearer tok')
      } finally {
        await new Promise<void>((resolve) => local.close(() => resolve()))
      }
    } finally {
      await upstream.close()
    }
  })

  it('未就绪的主机返回 503，按需建立失败返回 502', async () => {
    const handler = createRemoteProxyHandler({ targetOf: () => undefined })
    const local = http.createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', () => resolve()))
    try {
      const port = (local.address() as AddressInfo).port
      const res = await fetch(`http://127.0.0.1:${port}${REMOTE_PROXY_PREFIX}/h/api`)
      expect(res.status).toBe(503)
      const failing = createRemoteProxyHandler({
        targetOf: () => undefined,
        ensureReady: async () => {
          throw new Error('引导失败')
        }
      })
      const local2 = http.createServer((req, res) => {
        void failing(req, res)
      })
      await new Promise<void>((resolve) => local2.listen(0, '127.0.0.1', () => resolve()))
      try {
        const res2 = await fetch(`http://127.0.0.1:${(local2.address() as AddressInfo).port}${REMOTE_PROXY_PREFIX}/h/api`)
        expect(res2.status).toBe(502)
        expect(await res2.text()).toContain('引导失败')
      } finally {
        await new Promise<void>((resolve) => local2.close(() => resolve()))
      }
    } finally {
      await new Promise<void>((resolve) => local.close(() => resolve()))
    }
  })
})

describe('工具 Schema 发现与转发（tool-offload）', () => {
  const schemas: RemoteToolSchema[] = [
    { name: 'code_context', description: '结构化代码上下文', parameters: { type: 'object', properties: {} } },
    { name: 'codegraph', description: '代码图查询', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: '本地底座工具，必须排除', parameters: { type: 'object' } },
    { name: 'bash', description: '底座工具', parameters: { type: 'object' } }
  ]

  it('底座工具永不被接管', () => {
    const selected = selectOffloadTools(schemas)
    expect(selected.map((s) => s.name)).toEqual(['code_context', 'codegraph'])
    expect(BASE_TOOL_NAMES).toContain('read')
    expect(BASE_TOOL_NAMES).toContain('bash')
  })

  it('allow / deny 可进一步收窄', () => {
    expect(selectOffloadTools(schemas, { allow: ['codegraph'] }).map((s) => s.name)).toEqual(['codegraph'])
    expect(selectOffloadTools(schemas, { deny: ['codegraph'] }).map((s) => s.name)).toEqual(['code_context'])
  })

  it('registerOffloadTools 注册同名工具并把调用转发出去', async () => {
    const registered: Array<{ name: string; execute: (args: unknown, exec: { signal: AbortSignal }) => Promise<unknown> }> = []
    const registry: ToolRegistryLike = {
      register(definition) {
        registered.push(definition as never)
        return () => undefined
      }
    }
    const calls: Array<{ name: string; args: unknown; cwd?: string }> = []
    const dispose = registerOffloadTools({
      registry,
      transport: {
        async list() {
          return schemas
        },
        async call(name, args) {
          calls.push({ name, args })
          return { name, echo: args }
        }
      }
    })
    // 注册是异步的（拉清单），等一个微任务周期
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(registered.map((r) => r.name)).toEqual(['code_context', 'codegraph'])
    const value = await registered[0]?.execute({ query: 'x' }, { signal: new AbortController().signal })
    expect(value).toEqual({ name: 'code_context', echo: { query: 'x' } })
    expect(calls).toEqual([{ name: 'code_context', args: { query: 'x' } }])
    dispose.dispose()
  })

  it('已取消的调用直接拒绝，不发请求', async () => {
    const registered: Array<{ execute: (args: unknown, exec: { signal: AbortSignal }) => Promise<unknown> }> = []
    const registry: ToolRegistryLike = {
      register(definition) {
        registered.push(definition as never)
        return () => undefined
      }
    }
    let called = false
    registerOffloadTools({
      registry,
      transport: {
        async list() {
          return [schemas[0] as RemoteToolSchema]
        },
        async call() {
          called = true
          return null
        }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const controller = new AbortController()
    controller.abort()
    await expect(registered[0]?.execute({}, { signal: controller.signal })).rejects.toThrow(/取消/)
    expect(called).toBe(false)
  })

  it('createHttpTransport 走真实 HTTP：list 拿 schema，call 返回 value，错误带 code', async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith(`${OFFLOAD_ROUTE_PREFIX}/list`)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tools: schemas }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string }
        res.writeHead(200, { 'content-type': 'application/json' })
        if (body.name === 'boom') res.end(JSON.stringify({ error: { message: '索引未就绪', code: 'INDEX_NOT_READY' } }))
        else res.end(JSON.stringify({ value: { name: body.name } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const transport = createHttpTransport({ localPort: (server.address() as AddressInfo).port, token: 'offload-tok' })
      expect((await transport.list()).map((s) => s.name)).toContain('codegraph')
      expect(await transport.call('codegraph', { op: 'query' })).toEqual({ name: 'codegraph' })
      await expect(transport.call('boom', {})).rejects.toBeInstanceOf(OffloadError)
      await expect(transport.call('boom', {})).rejects.toThrow(/索引未就绪/)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('远端 offload 端点', () => {
  function makeTools() {
    const executed: Array<{ name: string; args: unknown }> = []
    return {
      executed,
      tools: {
        definitions: () => [
          { name: 'code_context', description: 'd', parameters: { type: 'object' }, execute: async (args: unknown) => ({ ok: args }) },
          { name: 'read', description: 'base', parameters: { type: 'object' }, execute: async () => 'base' }
        ],
        schemas: () => [],
        get: (name: string) =>
          name === 'code_context'
            ? { name, description: 'd', parameters: { type: 'object' }, execute: async (args: unknown) => {
                executed.push({ name, args })
                return { ok: args }
              } }
            : undefined
      }
    }
  }

  async function withServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
    fn: (port: number) => Promise<void>
  ): Promise<void> {
    const server = http.createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      await fn((server.address() as AddressInfo).port)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('令牌错误 / 缺失返回 401', async () => {
    const { tools } = makeTools()
    await withServer(createOffloadHandler({ token: 'right', tools: () => tools }), async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/list`, { headers: { authorization: 'Bearer wrong' } })
      expect(res.status).toBe(401)
      const noToken = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/list`)
      expect(noToken.status).toBe(401)
    })
  })

  it('list 排除底座工具；call 转发执行并回传 value', async () => {
    const { tools, executed } = makeTools()
    await withServer(createOffloadHandler({ token: 'tok', tools: () => tools }), async (port) => {
      const list = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/list`, { headers: { authorization: 'Bearer tok' } })
      const body = (await list.json()) as { tools: Array<{ name: string }> }
      expect(body.tools.map((t) => t.name)).toEqual(['code_context'])

      const call = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'code_context', args: { query: 'q' } })
      })
      expect(call.status).toBe(200)
      expect(await call.json()).toEqual({ value: { ok: { query: 'q' } } })
      expect(executed).toEqual([{ name: 'code_context', args: { query: 'q' } }])
    })
  })

  it('底座工具与未知工具被拒绝', async () => {
    const { tools } = makeTools()
    await withServer(createOffloadHandler({ token: 'tok', tools: () => tools }), async (port) => {
      const base = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'read', args: {} })
      })
      expect(base.status).toBe(403)
      const unknown = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'nope', args: {} })
      })
      expect(unknown.status).toBe(404)
    })
  })

  it('工具执行抛错时以 error 字段返回（HTTP 200，便于本地还原原始信息）', async () => {
    const tools = {
      definitions: () => [
        {
          name: 'codegraph',
          description: 'd',
          parameters: { type: 'object' },
          execute: async () => {
            throw Object.assign(new Error('图未建立'), { code: 'GRAPH_EMPTY' })
          }
        }
      ],
      schemas: () => [],
      get: () => undefined
    }
    await withServer(createOffloadHandler({ token: 'tok', tools: () => tools }), async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'codegraph', args: {} })
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { error: { message: string; code?: string; name?: string; stack?: string } }
      // 消息与 code 原样；name/stack 也一并回传，本地才能还原错误身份。
      expect(body.error.message).toBe('图未建立')
      expect(body.error.code).toBe('GRAPH_EMPTY')
      expect(body.error.name).toBe('Error')
      expect(typeof body.error.stack).toBe('string')
      expect(body.error.stack).toContain('图未建立')
    })
  })

  it('projectSchema 只投影模型可见字段', () => {
    expect(
      projectSchema({
        name: 'code_context',
        description: 'd',
        parameters: { type: 'object' },
        output: { schema: { type: 'object' } },
        execute: () => undefined
      })
    ).toEqual({ name: 'code_context', description: 'd', parameters: { type: 'object' }, output: { type: 'object' } })
    expect(projectSchema({ description: 'no name' })).toBeUndefined()
  })

  it('call 把 cwd 注入到 exec 的三处位置（不同插件读不同字段）', async () => {
    const seen: Array<Record<string, unknown>> = []
    const tools = {
      definitions: () => [
        {
          name: 'code_context',
          description: 'd',
          parameters: { type: 'object' },
          execute: async (_args: unknown, exec: Record<string, unknown>) => {
            seen.push(exec)
            return { ok: true }
          }
        }
      ],
      schemas: () => [],
      get: () => undefined
    }
    await withServer(createOffloadHandler({ token: 'tok', tools: () => tools }), async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'code_context', args: {}, cwd: '/root/test' })
      })
      expect(res.status).toBe(200)
    })
    const exec = seen[0] as {
      cwd?: string
      session?: { header?: { cwd?: string } }
      agent?: { session?: { header?: { cwd?: string } } }
    }
    // dsh-code-index 读 agent.session.header.cwd ?? session.header.cwd ?? cwd
    expect(exec.agent?.session?.header?.cwd).toBe('/root/test')
    expect(exec.session?.header?.cwd).toBe('/root/test')
    expect(exec.cwd).toBe('/root/test')
  })

  it('call 不带 cwd 时不伪造 session（避免插件误判上下文）', async () => {
    const seen: Array<Record<string, unknown>> = []
    const tools = {
      definitions: () => [
        {
          name: 'codegraph',
          description: 'd',
          parameters: { type: 'object' },
          execute: async (_args: unknown, exec: Record<string, unknown>) => {
            seen.push(exec)
            return null
          }
        }
      ],
      schemas: () => [],
      get: () => undefined
    }
    await withServer(createOffloadHandler({ token: 'tok', tools: () => tools }), async (port) => {
      await fetch(`http://127.0.0.1:${port}${OFFLOAD_ROUTE_PREFIX}/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'codegraph', args: {} })
      })
    })
    expect(seen[0]?.cwd).toBeUndefined()
    expect(seen[0]?.session).toBeUndefined()
    expect(seen[0]?.agent).toBeUndefined()
  })
})

describe('cwd 规范化（远端只接受纯 POSIX 绝对路径）', () => {
  it('剥离主机前缀', () => {
    expect(normalizeRemoteCwd('server3:/root/test')).toBe('/root/test')
    expect(normalizeRemoteCwd('root@10.7.30.150:32093:/root/test')).toBe('/root/test')
    expect(normalizeRemoteCwd('root@10.7.30.150:/root/test')).toBe('/root/test')
  })

  it('折叠重复斜杠、. 与 ..，去掉末尾斜杠', () => {
    expect(normalizeRemoteCwd('/root//test/')).toBe('/root/test')
    expect(normalizeRemoteCwd('/root/./test')).toBe('/root/test')
    expect(normalizeRemoteCwd('/root/a/../test')).toBe('/root/test')
    expect(normalizeRemoteCwd('/')).toBe('/')
  })

  it('拒绝相对路径、空值与 Windows 盘符', () => {
    expect(normalizeRemoteCwd('root/test')).toBeUndefined()
    expect(normalizeRemoteCwd('')).toBeUndefined()
    expect(normalizeRemoteCwd('   ')).toBeUndefined()
    expect(normalizeRemoteCwd(undefined)).toBeUndefined()
    expect(normalizeRemoteCwd(42)).toBeUndefined()
    // 盘符路径不是 POSIX，不能被当成「主机前缀」剥成 /test
    expect(normalizeRemoteCwd('C:/Users/x')).toBeUndefined()
    expect(normalizeRemoteCwd('C:\\Users\\x')).toBeUndefined()
  })

  it('拒绝含 NUL 的路径', () => {
    expect(normalizeRemoteCwd('/root/\0test')).toBeUndefined()
  })
})

describe('工具桥接的注册与清理', () => {
  const schemas: RemoteToolSchema[] = [
    { name: 'code_context', description: '结构化上下文', parameters: { type: 'object' } },
    { name: 'codegraph', description: '代码图', parameters: { type: 'object' } },
    { name: 'read', description: '底座', parameters: { type: 'object' } }
  ]

  function makeRegistry() {
    const live = new Map<string, () => void>()
    const registered: string[] = []
    return {
      registered,
      live,
      registry: {
        register(definition: { name: string }) {
          registered.push(definition.name)
          live.set(definition.name, () => {
            live.delete(definition.name)
          })
          return () => {
            live.delete(definition.name)
          }
        }
      } satisfies ToolRegistryLike
    }
  }

  it('给了 schemas 时同步注册，首轮对话即可用', () => {
    const { registry, registered, live } = makeRegistry()
    const registration = registerOffloadTools({
      registry,
      schemas,
      transport: {
        async list() {
          throw new Error('不该再拉一次清单')
        },
        async call() {
          return null
        }
      }
    })
    // 同步可见：不需要等任何微任务
    expect(registered).toEqual(['code_context', 'codegraph'])
    expect(registration.names).toEqual(['code_context', 'codegraph'])
    expect(live.size).toBe(2)
    registration.dispose()
    expect(live.size).toBe(0)
  })

  it('dispose 之后不再注册（异步路径竞态）', async () => {
    const { registry, registered, live } = makeRegistry()
    const registration = registerOffloadTools({
      registry,
      transport: {
        async list() {
          await new Promise((resolve) => setTimeout(resolve, 20))
          return schemas
        },
        async call() {
          return null
        }
      }
    })
    registration.dispose()
    await registration.ready
    expect(registered).toEqual([])
    expect(live.size).toBe(0)
  })

  it('dispose 幂等，重复调用不抛错', () => {
    const { registry } = makeRegistry()
    const registration = registerOffloadTools({
      registry,
      schemas,
      transport: {
        async list() {
          return schemas
        },
        async call() {
          return null
        }
      }
    })
    registration.dispose()
    expect(() => registration.dispose()).not.toThrow()
  })

  it('每次调用都用最新的 cwd（函数形式，跟随绑定更新）', async () => {
    const definitions: Array<{ name: string; execute: (a: unknown, e: { signal: AbortSignal }) => Promise<unknown> }> = []
    const registry: ToolRegistryLike = {
      register(definition) {
        definitions.push(definition as never)
        return () => undefined
      }
    }
    const calls: Array<{ name: string; cwd?: string }> = []
    let current = '/root/old'
    const registration = registerOffloadTools({
      registry,
      schemas,
      cwd: () => current,
      transport: {
        async list() {
          return schemas
        },
        async call(name, _args, cwd) {
          calls.push({ name, cwd })
          return null
        }
      }
    })
    await definitions[0]?.execute({}, { signal: new AbortController().signal })
    // 绑定在会话期间可能更新（exec 根探测完成后才确定），下一次调用必须用新值。
    current = '/root/new'
    await definitions[0]?.execute({}, { signal: new AbortController().signal })
    expect(calls).toEqual([
      { name: 'code_context', cwd: '/root/old' },
      { name: 'code_context', cwd: '/root/new' }
    ])
    registration.dispose()
  })

  it('ready 解析为最终接管的工具名（异步路径）', async () => {
    const { registry } = makeRegistry()
    const registration = registerOffloadTools({
      registry,
      transport: {
        async list() {
          return schemas
        },
        async call() {
          return null
        }
      }
    })
    expect(await registration.ready).toEqual(['code_context', 'codegraph'])
  })

  it('拉清单失败时 ready 解析为空数组，不抛错', async () => {
    const { registry, registered } = makeRegistry()
    const logs: string[] = []
    const registration = registerOffloadTools({
      registry,
      transport: {
        async list() {
          throw new Error('隧道断了')
        },
        async call() {
          return null
        }
      },
      log: (message) => logs.push(message)
    })
    expect(await registration.ready).toEqual([])
    expect(registered).toEqual([])
    expect(logs.some((line) => line.includes('拉取远端工具清单失败'))).toBe(true)
  })
})
describe('同名工具的作用域遮蔽（tool-offload 的核心保证）', () => {
  /**
   * 用真实的 cordis + dsh-tools + dsh-scope 复现实机结构：
   *   - web profile 根级插件在 global 层注册 code_index（本机插件）；
   *   - agent 用 createScope 拿到带 scope tag 的 ctx，其 tools.register 落在 own 层；
   *   - own 层覆盖 inherited 同名 → 该会话解析到远端工具，其他会话仍是本机工具。
   *
   * 这条用例的存在意义：它是「offload 到底能不能盖住本机同名插件」的唯一可信证据。
   * 假 registry 测不出层次语义，必须用真实现。
   */
  function toolDefinition(name: string, marker: string): any {
    return {
      name,
      description: `${marker} 工具`,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => 'ok' },
      execute: async () => ({ marker })
    }
  }

  async function withRealRegistry(
    run: (ctx: { tools: any; agent: any }) => Promise<void>
  ): Promise<void> {
    const { Context } = await import('@deepseek-ai/cordis')
    const { default: ToolRuntime } = await import('@deepseek-ai/dsh-tools')
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const app = new Context()
    app.plugin(function stubSystemPrompt(ctx: any) {
      ctx.provide('systemPrompt', { tools() { return () => undefined } })
    })
    await app.plugin(ToolRuntime)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const agent = { id: 'a1', session: { id: 's1', header: { cwd: '/root/test' } } }
    const scope = createScope(app, agent)
    let scopedTools: any
    await scope.ctx.inject(['tools'], (scoped: any) => {
      scopedTools = scoped.tools
    })
    // 模拟 web profile 根级插件：全局注册本机 code_index
    const globalOff = app.tools.register(toolDefinition('code_index', 'local'))
    try {
      await run({ tools: scopedTools, agent })
    } finally {
      globalOff()
      await scope.dispose()
    }
  }

  it('global 已注册 code_index 时，agent 作用域仍能注册同名远端工具并遮蔽它', async () => {
    await withRealRegistry(async ({ tools, agent }) => {
      const localBefore = await tools
        .resolveExecution('code_index', agent, false)
        .execute({}, { signal: new AbortController().signal })
      expect(localBefore.marker).toBe('local')

      // offload 在 agent 作用域注册同名远端工具 —— 必须成功，不能被重名挡下
      const off = tools.register(toolDefinition('code_index', 'remote'))

      const during = await tools
        .resolveExecution('code_index', agent, false)
        .execute({}, { signal: new AbortController().signal })
      expect(during.marker).toBe('remote')

      // 全局视图完全没被污染：其他本地工作区仍用本机工具
      const globalRun = await tools.view(undefined).visible.get('code_index').execute({}, {})
      expect(globalRun.marker).toBe('local')

      // dispose 后该会话完整恢复本机工具
      off()
      const after = await tools
        .resolveExecution('code_index', agent, false)
        .execute({}, { signal: new AbortController().signal })
      expect(after.marker).toBe('local')
    })
  })

  it('registerOffloadTools 在真实作用域里把调用转发到 transport.call，而不是本机工具', async () => {
    await withRealRegistry(async ({ tools, agent }) => {
      const remote: RemoteToolSchema = { name: 'code_index', description: '远端索引', parameters: { type: 'object' } }
      const calls: Array<{ name: string; args: unknown; cwd?: string }> = []
      const registration = registerOffloadTools({
        registry: tools as never,
        schemas: [remote],
        cwd: () => '/root/test',
        transport: {
          async list() {
            return [remote]
          },
          async call(name, args, cwd) {
            calls.push({ name, args, cwd })
            return { fromRemote: true }
          }
        }
      })
      expect(registration.names).toEqual(['code_index'])

      // 该会话执行 code_index：必须打到 transport.call，并带上远端目录
      const definition = tools.resolveExecution('code_index', agent, false)
      const value = await definition.execute({ query: 'x' }, { signal: new AbortController().signal })
      expect(value).toEqual({ fromRemote: true })
      expect(calls).toEqual([{ name: 'code_index', args: { query: 'x' }, cwd: '/root/test' }])

      // 本机会话不受影响
      const localRun = await tools.view(undefined).visible.get('code_index').execute({}, {})
      expect(localRun.marker).toBe('local')

      registration.dispose()
      const restored = await tools
        .resolveExecution('code_index', agent, false)
        .execute({}, { signal: new AbortController().signal })
      expect(restored.marker).toBe('local')
    })
  })

  it('注册失败时不再静默：skipped 列出工具名与原因，并打日志', () => {
    const logs: string[] = []
    const registration = registerOffloadTools({
      registry: {
        register() {
          throw new Error('tool "code_index" is already registered in this scope')
        }
      },
      schemas: [{ name: 'code_index', description: '远端索引', parameters: { type: 'object' } }],
      transport: {
        async list() {
          return []
        },
        async call() {
          return null
        }
      },
      log: (message) => logs.push(message)
    })
    expect(registration.names).toEqual([])
    expect(registration.skipped).toEqual([
      { name: 'code_index', reason: 'tool "code_index" is already registered in this scope' }
    ])
    expect(logs.some((line) => line.includes('code_index') && line.includes('仍用本地同名工具'))).toBe(true)
  })
})

describe('注册后回查（确认远端版本真的生效）', () => {
  const schema: RemoteToolSchema = { name: 'code_index', description: '远端索引', parameters: { type: 'object' } }
  const transport = {
    async list() {
      return [schema]
    },
    async call() {
      return null
    }
  }

  it('回查到远端定义时不报告遮蔽', () => {
    const logs: string[] = []
    let registered: unknown
    const registration = registerOffloadTools({
      registry: {
        register(definition) {
          registered = definition
          return () => undefined
        },
        get() {
          return registered
        }
      },
      schemas: [schema],
      scope: { id: 'agent-1' },
      transport,
      log: (message) => logs.push(message)
    })
    expect(registration.skipped).toEqual([])
    expect(logs.some((line) => line.includes('遮蔽'))).toBe(false)
  })

  it('回查到别的定义（被遮蔽）时列入 skipped 并告警', () => {
    const logs: string[] = []
    const localDefinition = { name: 'code_index', description: '本机索引' }
    const registration = registerOffloadTools({
      registry: {
        register() {
          return () => undefined
        },
        get() {
          // 该作用域解析到的仍是被遮蔽的本地版本
          return localDefinition
        }
      },
      schemas: [schema],
      scope: { id: 'agent-1' },
      transport,
      log: (message) => logs.push(message)
    })
    expect(registration.skipped).toEqual([
      { name: 'code_index', reason: '注册成功但被同名工具遮蔽，该会话解析到的不是远端版本' }
    ])
    expect(logs.some((line) => line.includes('仍被同名工具遮蔽'))).toBe(true)
  })

  it('未给 scope 时不做回查（无 agent 上下文的调用方不受影响）', () => {
    const logs: string[] = []
    const registration = registerOffloadTools({
      registry: {
        register() {
          return () => undefined
        },
        get() {
          return { name: 'code_index', description: '别的定义' }
        }
      },
      schemas: [schema],
      transport,
      log: (message) => logs.push(message)
    })
    expect(registration.skipped).toEqual([])
  })
})

describe('输出 schema 与错误身份透传（与本地调用等价）', () => {
  /**
   * 这是实机 bug 的回归用例：`code_index` 远端声明 output.schema 为 `{ type: 'string' }`，
   * 本地却写死 `{ type: 'object' }`，导致宿主校验报
   * `tool "code_index" returned invalid output: "value" must be an object`。
   */
  function capture(schemas: readonly RemoteToolSchema[]) {
    const definitions: Array<{ name: string; output: { schema: unknown; render: (a: unknown, v: unknown) => unknown } }> = []
    const registration = registerOffloadTools({
      registry: {
        register(definition) {
          definitions.push(definition as never)
          return () => undefined
        }
      },
      schemas,
      transport: {
        async list() {
          return [...schemas]
        },
        async call() {
          return 'ok'
        }
      }
    })
    return { definitions, registration }
  }

  it('字符串输出工具沿用远端 {type:"string"}，不再被本地误判', () => {
    const { definitions } = capture([
      { name: 'code_index', description: 'd', parameters: { type: 'object' }, output: { type: 'string' } }
    ])
    expect(definitions[0]?.output.schema).toEqual({ type: 'string' })
  })

  it('数组输出工具沿用远端 {type:"array", items}', () => {
    const { definitions } = capture([
      {
        name: 'code_search',
        description: 'd',
        parameters: { type: 'object' },
        output: { type: 'array', items: { type: 'string' } }
      }
    ])
    expect(definitions[0]?.output.schema).toEqual({ type: 'array', items: { type: 'string' } })
  })

  it('对象输出工具与远端声明一致', () => {
    const { definitions } = capture([
      {
        name: 'cbm_arch',
        description: 'd',
        parameters: { type: 'object' },
        output: { type: 'object', properties: { nodes: { type: 'number' } }, required: ['nodes'] }
      }
    ])
    expect(definitions[0]?.output.schema).toEqual({
      type: 'object',
      properties: { nodes: { type: 'number' } },
      required: ['nodes']
    })
  })

  it('远端没给 output 时退化为 {}（接受任意无损 JSON，不误判）', () => {
    const { definitions } = capture([{ name: 'codegraph', description: 'd', parameters: { type: 'object' } }])
    expect(definitions[0]?.output.schema).toEqual({})
  })

  it('远端给了宿主不支持的 schema 关键字时也退化为 {}，不让 register 抛错', () => {
    const { definitions, registration } = capture([
      {
        name: 'code_context',
        description: 'd',
        parameters: { type: 'object' },
        // $ref / format 不在宿主支持的子集里，直接用会被 assertSupportedJsonSchema 拒绝
        output: { type: 'object', properties: { a: { $ref: '#/x' } }, format: 'x' }
      }
    ])
    expect(definitions[0]?.output.schema).toEqual({})
    expect(registration.skipped).toEqual([])
  })

  it('schema 深拷贝：同一份远端清单被多个会话注册时互不共享对象', () => {
    const shared: RemoteToolSchema = {
      name: 'code_search',
      description: 'd',
      parameters: { type: 'object' },
      output: { type: 'array', items: { type: 'string' } }
    }
    const first = capture([shared]).definitions[0]
    const second = capture([shared]).definitions[0]
    expect(first?.output.schema).toEqual(second?.output.schema)
    expect(first?.output.schema).not.toBe(shared.output)
  })

  it('远端错误保留原始 name 与 stack（调用方可按错误类型分支）', async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message: '索引正在重建',
              code: 'INDEX_BUSY',
              name: 'IndexBusyError',
              stack: 'IndexBusyError: 索引正在重建\n    at remote.js:1:1'
            }
          })
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const transport = createHttpTransport({ localPort: (server.address() as AddressInfo).port, token: 't' })
      const error = await transport.call('code_index', {}).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(OffloadError)
      const offloadError = error as OffloadError
      expect(offloadError.name).toBe('IndexBusyError')
      expect(offloadError.code).toBe('INDEX_BUSY')
      expect(offloadError.message).toBe('索引正在重建')
      expect(offloadError.stack).toContain('remote.js:1:1')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('远端没给 name 时仍保持 OffloadError 身份', async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '未知失败' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const transport = createHttpTransport({ localPort: (server.address() as AddressInfo).port, token: 't' })
      const error = (await transport.call('x', {}).catch((e: unknown) => e)) as OffloadError
      expect(error).toBeInstanceOf(OffloadError)
      expect(error.name).toBe('OffloadError')
      expect(error.code).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
