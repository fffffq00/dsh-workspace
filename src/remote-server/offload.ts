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
 *   POST /_dshws_tools/call  → { name, args, cwd? } → { value } | { error: { message, code? } }
 * 两者都要求 `Authorization: Bearer <offloadToken>`，令牌由引导器生成并注入远端进程环境。
 *
 * 本地侧把这些 Schema 注册成同名工具，execute 时经隧道转发 —— 模型看到的
 * schema 与远端完全一致（同一个工具、同一份参数），只是执行地点在远端。
 *
 * 为什么 `call` 必须带 cwd：远端插件（dsh-code-index 的 resolveRoot、dsh-code-graph 的
 * repo_path 缺省推断）读的是 `exec.agent.session.header.cwd` / `exec.session.header.cwd` /
 * `exec.cwd`，三者都没有时落到远端守护进程的 `process.cwd()`（通常是 `$HOME`），
 * 于是「工具调通了，但扫描的是错的仓库」。这里把本地工作区的远端路径显式传过去。
 */
import http from 'node:http'

/** 工具 Schema（远端下发的模型可见字段）。 */
export interface RemoteToolSchema {
  name: string
  description: string
  parameters: unknown
  /**
   * 远端声明的输出 schema。
   *
   * 必须原样用于本地注册 —— `dsh-tools` 在工具返回后用 `output.schema` 校验 value，
   * 写死一个 `{ type: 'object' }` 会让所有返回字符串/数组的工具（`code_index` 是
   * `{ type: 'string' }`、`code_search` 是 `{ type: 'array' }`）在本地被误判为
   * `"value" must be an object`，明明远端执行成功却报错。
   */
  output?: unknown
  /**
   * 注册该工具的插件包名（远端 `/_dshws_tools/list` 下发）。
   *
   * 归因失败时远端**不带**这个字段 —— 此时按「未知归属」处理并默认启用，
   * 绝不能因为归因失败就把工具过滤掉。
   */
  pluginName?: string
}

/** 拉取 / 调用的传输层（测试可替换）。 */
export interface OffloadTransport {
  list(): Promise<RemoteToolSchema[]>
  /**
   * 转发一次工具调用。
   * @param cwd 远端工作区目录（纯 POSIX 绝对路径）。远端据此推断仓库根，
   *            不传则插件会退回守护进程的 cwd —— 那几乎总是错的。
   */
  call(name: string, args: unknown, cwd?: string): Promise<unknown>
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

/**
 * 远端返回的错误（保留 code 供上层区分）。
 *
 * 远端工具抛的异常要**原样**到本地：错误类型名、消息、code、栈都照搬，
 * 否则本地看到的永远是「OffloadError: xxx」，丢掉插件自己定义的错误身份
 * （例如 dsh-code-index 的 `IndexBusyError`），调用方没法按类型分支处理。
 */
export class OffloadError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    options: { name?: string; stack?: string } = {}
  ) {
    super(message)
    this.name = options.name ?? 'OffloadError'
    if (options.stack !== undefined) this.stack = options.stack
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
    async call(name, args, cwd) {
      const res = await request(
        options.localPort,
        'POST',
        '/_dshws_tools/call',
        options.token,
        { name, args, ...(cwd === undefined || cwd === '' ? {} : { cwd }) },
        callTimeoutMs
      )
      let parsed: unknown
      try {
        parsed = JSON.parse(res.text)
      } catch {
        throw new OffloadError(`远端工具返回了非 JSON 响应（HTTP ${res.status}）：${res.text.slice(0, 500)}`, 'OFFLOAD_BAD_PAYLOAD')
      }
      const obj = parsed as { value?: unknown; error?: { message?: unknown; code?: unknown; name?: unknown; stack?: unknown } }
      if (obj.error !== undefined) {
        const message = typeof obj.error.message === 'string' ? obj.error.message : '远端工具执行失败'
        const code = typeof obj.error.code === 'string' ? obj.error.code : undefined
        // 原样还原远端错误的身份：类型名与栈都照搬，调用方才能按错误类型分支。
        throw new OffloadError(message, code, {
          ...(typeof obj.error.name === 'string' && obj.error.name !== '' ? { name: obj.error.name } : {}),
          ...(typeof obj.error.stack === 'string' && obj.error.stack !== '' ? { stack: obj.error.stack } : {})
        })
      }
      if (res.status !== 200) throw new OffloadError(`远端工具执行失败（HTTP ${res.status}）`, 'OFFLOAD_CALL_FAILED')
      return obj.value
    }
  }
}

function isSchema(value: unknown): value is RemoteToolSchema {
  if (typeof value !== 'object' || value === null) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.name === 'string' &&
    obj.name !== '' &&
    typeof obj.description === 'string' &&
    (obj.pluginName === undefined || typeof obj.pluginName === 'string')
  )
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
  /**
   * 远端工作区目录（纯 POSIX 绝对路径），每次调用转发时带上。
   * 可以是函数：绑定在会话期间可能被更新（exec 根探测完成后才确定）。
   */
  cwd?: string | (() => string | undefined)
  /**
   * 已缓存的远端工具清单。给出时**同步**注册，不再等一次网络往返 ——
   * 用户打开工作区后立刻发第一条消息时，模型必须已经能看到这些工具。
   * 未给出时退回异步 `list()`（首轮可能拿不到，见 `ready`）。
   */
  schemas?: readonly RemoteToolSchema[]
  /**
   * 注册时所在的作用域（通常是 agent 对象）。
   * 给出且 `registry.get` 可用时，注册后会回查该作用域实际解析到的定义，
   * 确认确实是远端版本 —— 否则说明被同名工具遮蔽，必须报出来而不是假装成功。
   */
  scope?: unknown
  /**
   * 该工作区**禁用**的插件集合。`undefined` / 空集 = 全部启用（老行为）。
   *
   * 用「禁用」而不是「启用」：远端新装插件后应当自动生效，不必让用户回来勾一次。
   * 过滤发生在**本地**：远端进程完全不知道谁被禁用，所以开关即时生效，
   * 不需要重启远端 Server。未归因（无 `pluginName`）的工具永远保留。
   */
  disabledPlugins?: ReadonlySet<string>
  log?(message: string, detail?: string): void
}

/** `registerOffloadTools` 的返回值：既有同步可用的卸载器，也有就绪信号。 */
export interface OffloadRegistration {
  /** 同步已知的工具名（`schemas` 命中时立即有值，否则为空数组）。 */
  names: string[]
  /** 解析出最终接管的工具名；失败时为已接管的部分。 */
  ready: Promise<string[]>
  /** 注册失败（被跳过）的工具及原因。调用方必须把它报给用户，不能静默。 */
  skipped: Array<{ name: string; reason: string }>
  /** 卸载全部注册（幂等）。 */
  dispose(): void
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
 *
 * `disabledPlugins` 非空时，归属命中禁用集合的工具被过滤；未归因的工具保留
 * （归因失败不能变成「工具消失」）。
 */
export function selectOffloadTools(
  schemas: readonly RemoteToolSchema[],
  options: { allow?: readonly string[]; deny?: readonly string[]; disabledPlugins?: ReadonlySet<string> } = {}
): RemoteToolSchema[] {
  const deny = new Set([...BASE_TOOL_NAMES, ...(options.deny ?? [])])
  const allow = options.allow === undefined ? undefined : new Set(options.allow)
  const disabled = options.disabledPlugins
  return schemas.filter((schema) => {
    if (deny.has(schema.name)) return false
    if (allow !== undefined && !allow.has(schema.name)) return false
    if (disabled !== undefined && disabled.size > 0) {
      const owner = schema.pluginName
      if (owner !== undefined && owner !== '' && disabled.has(owner)) return false
    }
    return true
  })
}

/**
 * 注册远端工具。返回 { names, ready, dispose }。
 *
 * 注意 output.render：远端工具的输出是任意 JSON，这里统一渲染成文本块；
 * 远端若给了 output schema，本地仍用通用的文本渲染（不同插件 render 是纯函数，
 * 无法跨进程复用），保证结果一定能被模型读到。
 *
 * 两种注册路径：
 *   - 给了 `schemas`：同步注册（首轮对话就能用上远端工具）。
 *   - 没给：异步 `list()`，`ready` 解析为最终工具名；首轮可能漏，但不会更糟。
 */
export function registerOffloadTools(options: OffloadRegistrationOptions): OffloadRegistration {
  const { transport, registry } = options
  const disposers: Array<() => void> = []
  const names: string[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  let disposed = false

  /** 把选中的 schema 注册成本地同名工具，返回实际注册成功的名字。 */
  const mount = (schemas: readonly RemoteToolSchema[]): string[] => {
    const selected = selectOffloadTools(schemas, {
      ...(options.allow === undefined ? {} : { allow: options.allow }),
      ...(options.deny === undefined ? {} : { deny: options.deny }),
      ...(options.disabledPlugins === undefined ? {} : { disabledPlugins: options.disabledPlugins })
    })
    if (disposed) return []
    const mounted: string[] = []
    for (const schema of selected) {
      const definition = {
        name: schema.name,
        description: schema.description,
        parameters: schema.parameters,
        output: {
          // 必须沿用远端声明的输出 schema：宿主按它校验 value，
          // 写死 object 会把字符串/数组返回值判成非法（见 outputSchemaOf 注释）。
          schema: outputSchemaOf(schema),
          render: (_args: unknown, value: unknown) => renderValue(value)
        },
        execute: async (args: unknown, exec: { signal: AbortSignal }) => {
          if (exec.signal.aborted) throw new Error('已取消')
          const cwd = typeof options.cwd === 'function' ? options.cwd() : options.cwd
          return await transport.call(schema.name, args, cwd)
        }
      }
      try {
        disposers.push(registry.register(definition))
        mounted.push(schema.name)
        names.push(schema.name)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        skipped.push({ name: schema.name, reason })
        // 注册失败不再静默：同名冲突会让**本机**工具继续生效，用户会以为在扫远端。
        // 这里必须打出可诊断的日志，且调用方会拿到 skipped 列表。
        options.log?.(`注册远端工具 ${schema.name} 失败，本会话仍用本地同名工具：${reason}`)
        continue
      }
      // 回查：注册成功不等于生效。若该作用域解析到的仍不是我们这份定义，
      // 说明被同名工具遮蔽了（或注册落到了看不见的层）—— 这种情况必须暴露，
      // 否则用户会看到「工具调通了，但扫的是本机」。
      const resolved = options.scope === undefined ? undefined : registry.get?.(schema.name, options.scope)
      if (resolved !== undefined && resolved !== definition) {
        skipped.push({ name: schema.name, reason: '注册成功但被同名工具遮蔽，该会话解析到的不是远端版本' })
        options.log?.(`远端工具 ${schema.name} 注册后仍被同名工具遮蔽，本会话实际执行的是本地版本`)
      }
    }
    if (mounted.length > 0) options.log?.(`已接管 ${mounted.length} 个远端工具：${mounted.join(', ')}`)
    return mounted
  }

  if (options.schemas !== undefined) {
    // 快路径：清单已缓存，同步注册完再返回，调用方立刻就能拿到 names。
    const mounted = mount(options.schemas)
    return {
      names: mounted,
      ready: Promise.resolve(mounted),
      skipped,
      dispose() {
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
  }

  const ready = (async (): Promise<string[]> => {
    try {
      const schemas = await transport.list()
      return mount(schemas)
    } catch (error) {
      options.log?.('拉取远端工具清单失败，本会话继续使用本地工具', error instanceof Error ? error.message : String(error))
      return []
    }
  })()

  return {
    names,
    ready,
    skipped,
    dispose() {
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
}

/**
 * dsh-tools 支持的 JSON Schema 子集（与宿主 `assertSupportedJsonSchema` 保持一致）。
 * 超出子集的 schema 会被 `register()` 直接拒绝，所以本地必须先自查。
 */
const SCHEMA_CONSTRAINTS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const'
])
const SCHEMA_ANNOTATIONS = new Set(['description', 'title', 'default', 'examples'])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** 判断一份 schema 是否落在宿主支持的子集内（只做结构判断，不做语义校验）。 */
function isSupportedSchema(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (seen.has(value)) return false
  seen.add(value)
  const node = value as Record<string, unknown>
  for (const key of Object.keys(node)) {
    if (SCHEMA_CONSTRAINTS.has(key) || SCHEMA_ANNOTATIONS.has(key)) continue
    return false
  }
  if ('type' in node && (typeof node.type !== 'string' || !SCHEMA_TYPES.has(node.type))) return false
  if ('type' in node && 'oneOf' in node) return false
  if ('description' in node && typeof node.description !== 'string') return false
  if ('title' in node && typeof node.title !== 'string') return false
  if ('oneOf' in node) {
    if (!Array.isArray(node.oneOf)) return false
    if (node.oneOf.some((item) => !isSupportedSchema(item, seen))) return false
  }
  if ('properties' in node) {
    const properties = node.properties
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return false
    for (const child of Object.values(properties)) {
      if (!isSupportedSchema(child, seen)) return false
    }
  }
  if ('additionalProperties' in node) {
    const extra = node.additionalProperties
    if (typeof extra !== 'boolean' && !isSupportedSchema(extra, seen)) return false
  }
  if ('items' in node && !isSupportedSchema(node.items, seen)) return false
  if ('required' in node) {
    if (!Array.isArray(node.required) || node.required.some((item) => typeof item !== 'string')) return false
  }
  if ('enum' in node && !Array.isArray(node.enum)) return false
  return true
}

/**
 * 决定本地注册用的 output.schema。
 *
 * 远端工具的输出类型千差万别（`code_index` 是 string、`code_search` 是 array、
 * `cbm_arch` 是 object）。写死 `{ type: 'object' }` 会让宿主在工具返回后校验失败，
 * 报 `tool "x" returned invalid output: "value" must be an object` —— 明明远端执行成功。
 * 因此：能安全复用远端 schema 就复用；否则退化为 `{}`（宿主对空 schema 只要求无损 JSON）。
 */
function outputSchemaOf(schema: RemoteToolSchema): unknown {
  const declared = schema.output
  if (declared !== undefined && isSupportedSchema(declared)) return cloneJson(declared)
  return {}
}

/** 深拷贝纯 JSON 值（远端 schema 会跨请求复用，不能把同一对象交给宿主）。 */
function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = cloneJson(item)
  return out as T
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
