/*
 * @Description: 远端侧的工具卸载端点（/_dshws_tools/list 与 /call）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/offload-route.ts
 *
 * 只有在「本插件运行在远端 dsh web 里、并且被赋予了 DSHWS_OFFLOAD_TOKEN」时才注册。
 * 本地插件经 SSH 隧道访问这两个端点，把远端工具 Schema 拉到本地、把调用转发回来执行。
 *
 * 安全：令牌必须匹配，且请求必须来自本机回环（隧道出口在远端也是 127.0.0.1）。
 * 绝不把端点暴露给任意来源 —— 它能调用远端任意已注册工具。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BASE_TOOL_NAMES } from './offload.js'

/** 远端工具端点前缀。 */
export const OFFLOAD_ROUTE_PREFIX = '/_dshws_tools'

/** 宿主 ToolsService 的最小结构。 */
export interface ToolsFace {
  definitions(scope?: unknown): readonly unknown[]
  schemas(scope?: unknown): Array<Record<string, unknown>>
  executable?(name: string, scope?: unknown, toolSet?: unknown): unknown
  get?(name: string, scope?: unknown): unknown
}

interface ToolLike {
  name?: unknown
  description?: unknown
  parameters?: unknown
  output?: unknown
  execute?: (args: unknown, exec: unknown) => Promise<unknown>
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  })
  res.end(text)
}

/** 常量时间比较（避免逐字节泄露令牌）。 */
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * 校验并规范化调用方传来的 cwd。
 *
 * 只接受绝对 POSIX 路径：相对路径会被插件按**远端守护进程的 cwd** 解析，等于没传；
 * 带 `host:` 前缀的写法（本地展示用）必须在这里剥掉，否则远端会把它当成目录名。
 * @returns 规范化后的绝对路径，或 undefined（调用方没给 / 给的不合法）。
 */
export function normalizeRemoteCwd(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let text = value.trim()
  if (text === '') return undefined
  // 剥掉 `user@host:/path` 或 `host:/path` 形式的主机前缀（本地 UI 有时这么显示）。
  const prefixed = /^[^/\s]+:\/{1,2}(.*)$/.exec(text)
  if (prefixed !== null && !/^[a-zA-Z]:[\\/]/.test(text)) text = `/${prefixed[1] ?? ''}`
  if (!text.startsWith('/')) return undefined
  if (text.includes('\0')) return undefined
  // 折叠 `//`、`..`、末尾斜杠（纯字符串处理，绝不碰本地 fs）。
  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}

/**
 * 构造交给远端插件工具的执行上下文。
 *
 * 为什么三处都填：不同插件读不同的字段 ——
 *   - dsh-code-index: `exec.agent?.session?.header?.cwd ?? exec.session?.header?.cwd ?? exec.cwd`
 *   - dsh-code-graph: 参数里的 `repo_path`，缺省时同样按会话 cwd 推断
 * 只填 `exec.cwd` 对读 `session.header.cwd` 的插件无效，所以三处给同一个值。
 * 其余字段保持最小：插件只用到 cwd 与 signal，凭空造 session 对象反而会引发类型误判。
 */
export function remoteExec(cwd: unknown, signal: AbortSignal): Record<string, unknown> {
  const dir = normalizeRemoteCwd(cwd)
  if (dir === undefined) return { signal }
  return {
    signal,
    cwd: dir,
    session: { header: { cwd: dir } },
    agent: { session: { header: { cwd: dir } } }
  }
}

function tokenOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  try {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    return url.searchParams.get('token') ?? undefined
  } catch {
    return undefined
  }
}

/** 请求是否来自本机回环（隧道在远端也是从 127.0.0.1 进来）。 */
function isLoopback(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress ?? ''
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 工具 Schema 的模型可见字段（与本地注册时用的字段一一对应）。 */
export function projectSchema(
  definition: unknown,
  ownerOf?: (name: string) => string | undefined
): { name: string; description: string; parameters: unknown; output?: unknown; pluginName?: string } | undefined {
  const tool = definition as ToolLike
  if (typeof tool.name !== 'string' || tool.name === '') return undefined
  const out = tool.output as { schema?: unknown } | undefined
  const owner = ownerOf?.(tool.name)
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
    ...(out?.schema === undefined ? {} : { output: out.schema }),
    // 归因失败时**不写** pluginName：让上层统一按「默认启用」处理，
    // 而不是在这里编一个包名。
    ...(owner === undefined || owner === '' ? {} : { pluginName: owner })
  }
}

export interface OffloadRouteDeps {
  /** 本进程的 offload 令牌（来自环境变量）。 */
  token: string
  /** 取宿主 ToolsService。 */
  tools: () => ToolsFace | undefined
  /** 允许暴露的工具名（默认排除底座工具）。 */
  allow?: readonly string[]
  deny?: readonly string[]
  /**
   * 工具归属查询（工具名 → 注册它的插件包名）。
   * 由 `tool-owner.ts` 的归因索引提供；不传 = 全部按未归因处理。
   */
  ownerOf?(name: string): string | undefined
  log?(message: string, detail?: string): void
  /** 单次调用超时。 */
  callTimeoutMs?: number
}

const DEFAULT_CALL_TIMEOUT_MS = 300_000

/**
 * 创建端点处理器。返回 (req,res) => Promise<void>，可直接挂到 webServer.register 的 prefix 路由。
 */
export function createOffloadHandler(deps: OffloadRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const deny = new Set([...BASE_TOOL_NAMES, ...(deps.deny ?? [])])
  const allow = deps.allow === undefined ? undefined : new Set(deps.allow)
  const callTimeoutMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS

  return async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { error: { message: '仅允许本机回环访问' } })
    const token = tokenOf(req)
    if (token === undefined || !sameToken(token, deps.token)) {
      return json(res, 401, { error: { message: '令牌无效', code: 'OFFLOAD_UNAUTHORIZED' } })
    }
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const path = url.pathname.replace(/\/+$/, '')
    if (path === `${OFFLOAD_ROUTE_PREFIX}/list`) {
      const tools = deps.tools()
      if (tools === undefined) return json(res, 503, { error: { message: '工具服务未就绪' } })
      const definitions = tools.definitions(undefined)
      const list = definitions
        .map((definition) => projectSchema(definition, deps.ownerOf))
        .filter((s): s is NonNullable<typeof s> => s !== undefined)
        .filter((s) => !deny.has(s.name) && (allow === undefined || allow.has(s.name)))
      return json(res, 200, { tools: list })
    }
    if (path === `${OFFLOAD_ROUTE_PREFIX}/call`) {
      if (req.method !== 'POST') return json(res, 405, { error: { message: '只支持 POST' } })
      let body: string
      try {
        body = await readBody(req, 16 * 1024 * 1024)
      } catch (error) {
        return json(res, 413, { error: { message: error instanceof Error ? error.message : '请求体读取失败' } })
      }
      let parsed: { name?: unknown; args?: unknown; cwd?: unknown }
      try {
        parsed = JSON.parse(body) as { name?: unknown; args?: unknown; cwd?: unknown }
      } catch {
        return json(res, 400, { error: { message: '请求体不是合法 JSON' } })
      }
      if (typeof parsed.name !== 'string' || parsed.name === '') {
        return json(res, 400, { error: { message: '缺少工具名' } })
      }
      const name = parsed.name
      if (deny.has(name) || (allow !== undefined && !allow.has(name))) {
        return json(res, 403, { error: { message: `工具不允许远程调用：${name}`, code: 'OFFLOAD_DENIED' } })
      }
      const tools = deps.tools()
      if (tools === undefined) return json(res, 503, { error: { message: '工具服务未就绪' } })
      const definition = (tools.get?.(name) ?? tools.definitions(undefined).find((d) => (d as ToolLike).name === name)) as ToolLike | undefined
      if (definition === undefined || typeof definition.execute !== 'function') {
        return json(res, 404, { error: { message: `工具不存在：${name}`, code: 'OFFLOAD_UNKNOWN_TOOL' } })
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), callTimeoutMs)
      try {
        const value = await definition.execute(parsed.args, remoteExec(parsed.cwd, controller.signal))
        // 只回 value：本地注册时用远端声明的 output.schema 校验它，渲染由本地统一做。
        return json(res, 200, { value })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        deps.log?.(`远端工具 ${name} 执行失败`, message)
        const detail = typeof error === 'object' && error !== null ? (error as { code?: unknown; name?: unknown; stack?: unknown }) : undefined
        const code = detail?.code
        return json(res, 200, {
          error: {
            message,
            ...(typeof code === 'string' ? { code } : {}),
            // 错误身份原样透传：本地按 name 还原成同名错误，栈也保留远端位置。
            ...(typeof detail?.name === 'string' && detail.name !== '' ? { name: detail.name } : {}),
            ...(typeof detail?.stack === 'string' && detail.stack !== '' ? { stack: detail.stack } : {})
          }
        })
      } finally {
        clearTimeout(timer)
      }
    }
    return json(res, 404, { error: { message: '未知路径' } })
  }
}
