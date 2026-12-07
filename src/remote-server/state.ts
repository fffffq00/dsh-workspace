/*
 * @Description: 远端 server 状态文件与日志解析（纯函数，便于单测）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/state.ts
 *
 * 远端 `~/.dsh/remote-server.json` 记录 { pid, port, token, startedAt, hostKey }。
 * 这里只做「解析 / 生成 / 校验」这类纯逻辑，真正读写由 bootstrapper 通过 shell 完成。
 */

/** 远端状态文件路径。 */
export const REMOTE_STATE_FILE = '$HOME/.dsh/remote-server.json'
/** 远端日志文件路径。 */
export const REMOTE_LOG_FILE = '$HOME/.dsh/remote-server.log'
/** 远端锁文件路径（flock）。 */
export const REMOTE_LOCK_FILE = '$HOME/.dsh/remote-server.lock'
/** 远端锁目录（无 flock 时的 mkdir 降级）。 */
export const REMOTE_LOCK_DIR = '$HOME/.dsh/remote-server.lock.d'

/** 状态文件内容。 */
export interface RemoteServerState {
  pid: number
  port: number
  token: string
  startedAt: string
  /** 主机键（user@host:port），防止把别的机器的状态当自己的。 */
  hostKey: string
  /** tool-offload 端点令牌；full-proxy 下可为空。 */
  offloadToken?: string
  /** 远端 dsh 版本（诊断用）。 */
  version?: string
}

/**
 * 从 `dsh web: <url>` 这一行里提取端口与 token。
 *
 * 真实输出形如：
 *   dsh web: http://127.0.0.1:41234/?token=ab12...
 * token 也可能带在别的 query 位置；端口必须来自 URL 的 authority。
 * 同时兼容 `listening on ... port 41234` 这类早期措辞（没有 token 时 token 为 undefined）。
 */
export interface LaunchInfo {
  port: number
  token?: string
  url?: string
}

const URL_LINE = /dsh web:\s*(https?:\/\/\S+)/i
const PORT_ONLY = /(?:listening on|port)\D{0,40}?(\d{2,5})/i

export function parseLaunchInfo(log: string): LaunchInfo | undefined {
  const urlMatch = URL_LINE.exec(log)
  if (urlMatch !== null) {
    const raw = urlMatch[1] as string
    try {
      const url = new URL(raw)
      const port = Number(url.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
      const token = url.searchParams.get('token') ?? undefined
      return { port, ...(token === undefined || token === '' ? {} : { token }), url: raw }
    } catch {
      return undefined
    }
  }
  const portMatch = PORT_ONLY.exec(log)
  if (portMatch !== null) {
    const port = Number(portMatch[1])
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return { port }
  }
  return undefined
}

/** 日志里的错误征兆（用于启动失败时给出可读原因）。 */
const FATAL_PATTERNS = [
  /engines?\.node/i,
  /Unsupported engine/i,
  /requires? Node(?:\.js)? (?:version )?v?\d/i,
  /Cannot find module/i,
  /EADDRINUSE/i,
  /EACCES/i,
  /command not found/i,
  /npm ERR!/i,
  /Error:/
]

/** 日志里是否已经出现致命错误。 */
export function looksFailed(log: string): boolean {
  return FATAL_PATTERNS.some((re) => re.test(log))
}

/** 取日志最后 n 行（启动失败时抛给前端）。 */
export function tailLines(text: string, n = 30): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && (lines[lines.length - 1] as string) === '') lines.pop()
  return lines.slice(-n).join('\n')
}

/**
 * 从远端 Node 版本字符串里判断是否满足 dsh 的要求（engines.node >= 24.9.0）。
 * 只解析 `v24.9.0` / `24.9.0` 形式；解析不出时返回 undefined（交由调用方决定是否阻断）。
 */
export function parseNodeVersion(text: string): [number, number, number] | undefined {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(text)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** dsh 要求的最低 Node 版本。 */
export const MIN_NODE: readonly [number, number, number] = [24, 9, 0]

/** 版本是否满足最低要求。 */
export function satisfiesMinNode(version: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    const a = version[i] as number
    const b = MIN_NODE[i] as number
    if (a > b) return true
    if (a < b) return false
  }
  return true
}

/**
 * 解析状态文件。字段缺失或类型不对时返回 undefined —— 宁可重新引导，
 * 也不要拿着半截状态去连一个不存在的端口。
 */
export function parseState(text: string): RemoteServerState | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  const pid = obj.pid
  const port = obj.port
  const token = obj.token
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (typeof token !== 'string' || token === '') return undefined
  return {
    pid,
    port,
    token,
    startedAt: typeof obj.startedAt === 'string' ? obj.startedAt : '',
    hostKey: typeof obj.hostKey === 'string' ? obj.hostKey : '',
    ...(typeof obj.offloadToken === 'string' && obj.offloadToken !== '' ? { offloadToken: obj.offloadToken } : {}),
    ...(typeof obj.version === 'string' ? { version: obj.version } : {})
  }
}

/** 生成状态文件内容（末尾带换行，便于 cat 阅读）。 */
export function serializeState(state: RemoteServerState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

/**
 * 判断 pid 是否指向一个活着的、非僵尸的、仍是 dsh 的进程。
 *
 * 三个条件缺一不可：
 * - `kill -0` 成功（进程存在且我们有权限）
 * - `ps -o stat=` 不含 Z（僵尸进程 kill -0 也会成功，但它已经死了）
 * - 命令行里含 dsh（pid 可能被系统复用）
 */
export interface ProcessProbe {
  exists: boolean
  zombie: boolean
  command: string
}

export function parseProcessProbe(stdout: string): ProcessProbe {
  const text = stdout.replace(/\r\n/g, '\n').trim()
  if (text === '' || text === 'NONE') return { exists: false, zombie: false, command: '' }
  const [statPart, ...rest] = text.split('\n')
  const stat = (statPart ?? '').trim()
  return {
    exists: true,
    zombie: stat.startsWith('Z'),
    command: rest.join(' ').trim()
  }
}

/** 探活命令：输出 STAT 与命令行，找不到进程时输出 NONE。 */
export function probeProcessCommand(pid: number): string {
  return (
    `if kill -0 ${pid} 2>/dev/null; then ` +
    `stat=$(ps -o stat= -p ${pid} 2>/dev/null | tr -d ' '); ` +
    `cmd=$(ps -o args= -p ${pid} 2>/dev/null); ` +
    `printf '%s\\n%s\\n' "\${stat:-UNKNOWN}" "$cmd"; ` +
    `else echo NONE; fi`
  )
}

/** 进程是否是我们认得的活着的 dsh 服务。 */
export function isLiveDshProcess(probe: ProcessProbe): boolean {
  if (!probe.exists || probe.zombie) return false
  return /(^|[\s/])dsh([\s"']|$)/.test(probe.command)
}
