/*
 * @Description: tool-offload —— 从远端 DSH 拉工具 Schema 并转发执行
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/offload.ts
 *
 * 场景：内网 GPU 节点只能连本地电脑（本地调大模型 API），所以对话留在本地，
 * 但 code_context / codegraph 这类「必须在远端磁盘上扫描」的工具要跑在远端。
 *
 * 协议（远端本插件在 offload 角色下注册，见 offload-route.ts）：
 *   GET  /_dshws_tools/list  → { tools: [{ name, description, parameters, output? }] }
 *   POST /_dshws_tools/call  → { name, args } → { value } | { error: { message, code? } }
 * 两者都要求 `Authorization: Bearer <offloadToken>`，令牌由引导器生成并注入远端进程环境。
 *
 * 本地侧把这些 Schema 注册成同名工具，execute 时经隧道转发 —— 模型看到的
 * schema 与远端完全一致（同一个工具、同一份参数），只是执行地点在远端。
 */
import http from 'node:http'

/** 工具 Schema（远端下发的模型可见字段）。 */
export interface RemoteToolSchema {
  name: string
  description: string
  parameters: unknown
  /** 输出 schema（可选；远端能给出时本地用它渲染结果）。 */
  output?: unknown
}

/** 拉取 / 调用的传输层（测试可替换）。 */
export interface OffloadTransport {
  list(): Promise<RemoteToolSchema[]>
  call(name: string, args: unknown): Promise<unknown>
}

export interface OffloadClientOptions {
  /** 远端 dsh web 的本地隧道端口。 */
  localPort: number
  /** offload 端点令牌。 */
  token: string
  /** 请求超时。 */
  timeoutMs?: number
  /** 工具调用超时（默认更宽松：索引扫描可能几十秒）。 */
  callTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_CALL_TIMEOUT_MS = 300_000

/** 远端返回的错误（保留 code 供上层区分）。 */
export class OffloadError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined
  ) {
    super(message)
    this.name = 'OffloadError'
  }
}

/** 发一个 JSON 请求到隧道端。 */
function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body: unknown,
  timeoutMs: number
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        timeout: timeoutMs,
        headers: {
          // 远端 /api 的信任栅栏要求 Host/Origin 自洽；工具端点复用同一套围栏。
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json; charset=utf-8', 'content-length': String(payload.length) })
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('远端工具请求超时')))
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

/** 基于 HTTP 的 offload 传输实现。 */
export function createHttpTransport(options: OffloadClientOptions): OffloadTransport {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
  return {
    async list() {
      const res = await request(options.localPort, 'GET', '/_dshws_tools/list', options.token, undefined, timeoutMs)
      if (res.status !== 200) throw new OffloadError(`远端工具清单获取失败（HTTP ${res.status}）：${res.text.slice(0, 500)}`, 'OFFLOAD_LIST_FAILED')
      const parsed = JSON.parse(res.text) as { tools?: unknown }
      if (!Array.isArray(parsed.tools)) throw new OffloadError('远端工具清单格式不正确', 'OFFLOAD_BAD_PAYLOAD')
      return parsed.tools.filter(isSchema)
    },
    async call(name, args) {
      const res = await request(
        options.localPort,
        'POST',
        '/_dshws_tools/call',
        options.token,
        { name, args },
        callTimeoutMs
      )
      let parsed: unknown
      try {
        parsed = JSON.parse(res.text)
      } catch {
        throw new OffloadError(`远端工具返回了非 JSON 响应（HTTP ${res.status}）：${res.text.slice(0, 500)}`, 'OFFLOAD_BAD_PAYLOAD')
      }
      const obj = parsed as { value?: unknown; error?: { message?: unknown; code?: unknown } }
      if (obj.error !== undefined) {
        const message = typeof obj.error.message === 'string' ? obj.error.message : '远端工具执行失败'
        const code = typeof obj.error.code === 'string' ? obj.error.code : undefined
        throw new OffloadError(message, code)
      }
      if (res.status !== 200) throw new OffloadError(`远端工具执行失败（HTTP ${res.status}）`, 'OFFLOAD_CALL_FAILED')
      return obj.value
    }
  }
}

function isSchema(value: unknown): value is RemoteToolSchema {
  if (typeof value !== 'object' || value === null) return false
  const obj = value as Record<string, unknown>
  return typeof obj.name === 'string' && obj.name !== '' && typeof obj.description === 'string'
}

/**
 * 本地工具注册表：把远端 Schema 变成同名本地工具，执行时转发。
 * 与 DSH 的 ToolsService 解耦（只要求 register({...}) 返回 disposer），便于单测。
 */
export interface ToolRegistryLike {
  register(definition: {
    name: string
    description: string
    parameters: unknown
    output: { schema: unknown; render: (args: unknown, value: unknown) => unknown }
    execute: (args: unknown, exec: { signal: AbortSignal }) => Promise<unknown>
  }): () => void
  get?(name: string, scope?: unknown): unknown
}

export interface OffloadRegistrationOptions {
  transport: OffloadTransport
  registry: ToolRegistryLike
  /** 只接管这些工具（默认全部；底座工具 read/write/bash 等永远不接管）。 */
  allow?: readonly string[]
  /** 排除清单（优先级高于 allow）。 */
  deny?: readonly string[]
  /** 本地是否已经存在同名工具（存在时覆盖注册，实现「屏蔽本地同名插件」）。 */
  log?(message: string, detail?: string): void
}

/**
 * 底座工具：这些必须继续走本插件的远程通道（read/write/edit/bash/grep/glob…），
 * 绝不能被远端同名工具接管 —— 否则本地会把远端路径当成本地路径去扫描。
 */
export const BASE_TOOL_NAMES: readonly string[] = [
  'read',
  'write',
  'edit',
  'bash',
  'glob',
  'grep',
  'present',
  'open_in_sidebar',
  'upload_to_remote',
  'run_code'
]

/**
 * 从远端 Schema 里挑出要接管的工具。
 * 默认排除底座工具（它们由本插件自己的远程实现负责）。
 */
export function selectOffloadTools(
  schemas: readonly RemoteToolSchema[],
  options: { allow?: readonly string[]; deny?: readonly string[] } = {}
): RemoteToolSchema[] {
  const deny = new Set([...BASE_TOOL_NAMES, ...(options.deny ?? [])])
  const allow = options.allow === undefined ? undefined : new Set(options.allow)
  return schemas.filter((schema) => {
    if (deny.has(schema.name)) return false
    if (allow !== undefined && !allow.has(schema.name)) return false
    return true
  })
}

/**
 * 注册远端工具。返回 disposer（卸载时撤销全部注册）。
 *
 * 注意 output.render：远端工具的输出是任意 JSON，这里统一渲染成文本块；
 * 远端若给了 output schema，本地仍用通用的文本渲染（不同插件 render 是纯函数，
 * 无法跨进程复用），保证结果一定能被模型读到。
 */
export function registerOffloadTools(options: OffloadRegistrationOptions): () => void {
  const { transport, registry } = options
  const disposers: Array<() => void> = []
  let disposed = false
  const register = async (): Promise<void> => {
    const schemas = await transport.list()
    const selected = selectOffloadTools(schemas, {
      ...(options.allow === undefined ? {} : { allow: options.allow }),
      ...(options.deny === undefined ? {} : { deny: options.deny })
    })
    if (disposed) return
    for (const schema of selected) {
      try {
        disposers.push(
          registry.register({
            name: schema.name,
            description: schema.description,
            parameters: schema.parameters,
            output: {
              schema: { type: 'object' },
              render: (_args: unknown, value: unknown) => renderValue(value)
            },
            execute: async (args: unknown, exec: { signal: AbortSignal }) => {
              if (exec.signal.aborted) throw new Error('已取消')
              return await transport.call(schema.name, args)
            }
          })
        )
      } catch (error) {
        options.log?.(`注册远端工具 ${schema.name} 失败（已跳过）`, error instanceof Error ? error.message : String(error))
      }
    }
    options.log?.(`已接管 ${selected.length} 个远端工具：${selected.map((s) => s.name).join(', ')}`)
  }
  void register().catch((error: unknown) => {
    options.log?.('拉取远端工具清单失败，本会话继续使用本地工具', error instanceof Error ? error.message : String(error))
  })
  return () => {
    disposed = true
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* 作用域已随 Agent 释放 */
      }
    }
    disposers.length = 0
  }
}

/** 把任意 JSON 结果渲染成模型可读的文本块。 */
function renderValue(value: unknown): unknown[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  try {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  } catch {
    return [{ type: 'text', text: String(value) }]
  }
}
