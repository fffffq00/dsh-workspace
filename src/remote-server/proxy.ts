/*
 * @Description: 远端 DSH Server 的 HTTP + WebSocket 反向代理（协议级转发）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/proxy.ts
 *
 * 说明（重要）：本模块**不**用来承载远端 SPA。DSH 前端全部使用绝对路径 `/api/...`，
 * 且登录 cookie 是 SameSite=Strict 并绑定 authority（`dsh-auth-<sha256(authority)>`），
 * 把整站挂到 `/_dsh_remote/:hostKey/*` 前缀下会全面 404 + cookie 不匹配。
 * 所以 full-proxy 的入口是「新标签页打开 http://127.0.0.1:<localPort>/?token=...」，
 * 本代理只用于：
 *   - 健康检查 / 诊断（GET /api/...）
 *   - tool-offload 的工具端点（/_dshws_tools/*）
 *   - 需要从宿主进程发起的协议级请求（不经过浏览器）
 *
 * 头重写规则（与远端 /api 的信任栅栏对齐）：
 *   Host   → 127.0.0.1:<remotePort>
 *   Origin → http://127.0.0.1:<remotePort>
 *   token  → Query 与 Authorization 都注入（远端两种都认）
 *   X-Forwarded-* → 保留原始信息，便于远端日志定位
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import http from 'node:http'
import type { Duplex } from 'node:stream'

/** 代理路由前缀（不带结尾斜杠，与 webserver 的前缀匹配规则一致）。 */
export const REMOTE_PROXY_PREFIX = '/dsh-workspace/remote'

/** 远端 tool-offload 端点前缀（由远端本插件的卸载服务提供）。 */
export const OFFLOAD_TOOLS_PREFIX = '/dshws-tools'

/** 需要从请求头里剔除的逐跳头（RFC 7230 §6.1）。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'origin'
])

export interface ProxyTarget {
  /** 远端 dsh web 端口（隧道另一端）。 */
  remotePort: number
  /** 远端启动 token。 */
  token: string
}

/**
 * 重写请求头。
 * @param raw 原始头
 * @param target 远端目标
 * @param originalHost 浏览器实际使用的 Host（写进 X-Forwarded-Host）
 */
export function rewriteHeaders(
  raw: IncomingMessage['headers'],
  target: ProxyTarget,
  originalHost: string | undefined
): Record<string, string | string[]> {
  const authority = `127.0.0.1:${target.remotePort}`
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    out[key] = value
  }
  out.host = authority
  // Origin 必须与 Host 同 authority，否则远端 isTrustedApiRequest 直接拒绝。
  out.origin = `http://${authority}`
  // 远端同时认 Query token 与 Authorization: Bearer。
  const existing = out.authorization
  if (typeof existing !== 'string' || existing === '') out.authorization = `Bearer ${target.token}`
  if (originalHost !== undefined) out['x-forwarded-host'] = originalHost
  out['x-forwarded-proto'] = 'http'
  out['x-forwarded-for'] = raw['x-forwarded-for'] ?? '127.0.0.1'
  return out
}

/** 把浏览器带来的 query 与远端 token 合并（token 始终以远端为准，防伪造）。 */
export function rewritePath(incomingUrl: string, target: ProxyTarget, stripPrefix: string): string {
  const url = new URL(incomingUrl, 'http://placeholder.invalid')
  let pathname = url.pathname
  if (pathname.startsWith(stripPrefix)) {
    pathname = pathname.slice(stripPrefix.length)
    if (pathname === '') pathname = '/'
  }
  const params = url.searchParams
  params.set('token', target.token)
  const search = params.toString()
  return search === '' ? pathname : `${pathname}?${search}`
}

export interface ProxyDeps {
  /** 取某主机键的当前目标（未就绪时抛错，由调用方返回 503）。 */
  targetOf(hostKey: string): ProxyTarget | undefined
  /** 把 hostKey 解析成远端端口；undefined 表示未知主机。 */
  ensureReady?(hostKey: string): Promise<ProxyTarget | undefined>
  /** 只在宿主本地使用：拒绝非本机来源（可选，默认由 webserver 的信任围栏处理）。 */
  log?(message: string, detail?: string): void
  /** 请求超时。 */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 60_000

function fail(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = JSON.stringify({ code: 'dsh-workspace/remote-proxy', message })
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

/** 从 `/_dsh_remote/<hostKey>/...` 里取出 hostKey。 */
export function hostKeyOfPath(pathname: string, prefix = REMOTE_PROXY_PREFIX): string | undefined {
  if (!pathname.startsWith(`${prefix}/`)) return undefined
  const rest = pathname.slice(prefix.length + 1)
  const slash = rest.indexOf('/')
  const key = slash === -1 ? rest : rest.slice(0, slash)
  if (key === '') return undefined
  try {
    return decodeURIComponent(key)
  } catch {
    return undefined
  }
}

/**
 * HTTP 代理处理器。
 * 流式响应（SSE）直接 pipe，不缓冲 —— 远端 dsh 的会话事件全靠 SSE。
 */
export function createRemoteProxyHandler(deps: ProxyDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return async (req, res) => {
    const hostKey = hostKeyOfPath(req.url ?? '')
    if (hostKey === undefined) return fail(res, 400, '缺少主机标识')
    let target = deps.targetOf(hostKey)
    if (target === undefined && deps.ensureReady !== undefined) {
      try {
        target = await deps.ensureReady(hostKey)
      } catch (error) {
        deps.log?.('远端代理：按需建立隧道失败', error instanceof Error ? error.message : String(error))
        return fail(res, 502, error instanceof Error ? error.message : String(error))
      }
    }
    if (target === undefined) return fail(res, 503, `远端 Server 未就绪：${hostKey}`)
    const path = rewritePath(req.url ?? '/', target, `${REMOTE_PROXY_PREFIX}/${encodeURIComponent(hostKey)}`)
    const headers = rewriteHeaders(req.headers, target, typeof req.headers.host === 'string' ? req.headers.host : undefined)

    await new Promise<void>((resolve) => {
      const upstream = http.request(
        { host: '127.0.0.1', port: target.remotePort, method: req.method ?? 'GET', path, headers, timeout: timeoutMs },
        (upstreamRes) => {
          const outHeaders: Record<string, string | string[]> = {}
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined) continue
            if (HOP_BY_HOP.has(key.toLowerCase())) continue
            outHeaders[key] = value
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
          upstreamRes.pipe(res)
          upstreamRes.on('end', () => resolve())
          upstreamRes.on('error', () => {
            res.destroy()
            resolve()
          })
        }
      )
      upstream.on('timeout', () => {
        upstream.destroy(new Error('远端响应超时'))
      })
      upstream.on('error', (error) => {
        deps.log?.('远端代理请求失败', error.message)
        fail(res, 502, error.message)
        resolve()
      })
      // 浏览器断开时同步取消上游请求，避免远端一直挂着。
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy()
      })
      req.pipe(upstream)
    })
  }
}

/**
 * WebSocket 升级代理。
 * 手动做一次握手转发：把浏览器的 upgrade 请求原样发给远端，然后把两个 socket 对接。
 */
export function createRemoteUpgradeHandler(deps: ProxyDeps): (req: IncomingMessage, socket: Duplex, head: Uint8Array) => void {
  return (req, socket, head) => {
    const hostKey = hostKeyOfPath(req.url ?? '')
    const target = hostKey === undefined ? undefined : deps.targetOf(hostKey)
    if (hostKey === undefined || target === undefined) {
      socket.destroy()
      return
    }
    const path = rewritePath(req.url ?? '/', target, `${REMOTE_PROXY_PREFIX}/${encodeURIComponent(hostKey)}`)
    const headers = rewriteHeaders(req.headers, target, typeof req.headers.host === 'string' ? req.headers.host : undefined)
    const upstream = http.request({
      host: '127.0.0.1',
      port: target.remotePort,
      method: 'GET',
      path,
      headers: { ...headers, connection: 'Upgrade', upgrade: String(req.headers.upgrade ?? 'websocket') }
    })
    upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      // 把远端的 101 响应回写给浏览器。
      const lines = [`HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage ?? 'Switching Protocols'}`]
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue
        if (Array.isArray(value)) for (const v of value) lines.push(`${key}: ${v}`)
        else lines.push(`${key}: ${value}`)
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (upstreamHead.length > 0) socket.write(upstreamHead)
      if (head.length > 0) upstreamSocket.write(Buffer.from(head))
      upstreamSocket.pipe(socket).pipe(upstreamSocket)
      const kill = (): void => {
        upstreamSocket.destroy()
        socket.destroy()
      }
      upstreamSocket.on('error', kill)
      socket.on('error', kill)
      upstreamSocket.on('close', () => socket.destroy())
      socket.on('close', () => upstreamSocket.destroy())
    })
    upstream.on('response', (response) => {
      // 远端没接受升级（例如 401）：把状态码透传回去再断开。
      socket.write(`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? 'Bad Gateway'}\r\n\r\n`)
      socket.destroy()
    })
    upstream.on('error', () => socket.destroy())
    upstream.end()
  }
}
