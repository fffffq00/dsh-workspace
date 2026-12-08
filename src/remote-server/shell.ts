/*
 * @Description: 远端 shell 抽象 —— 统一 PATH 补全、超时与文件读写
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/shell.ts
 *
 * 为什么单独抽一层：引导器与隧道管理器都要在远端跑命令，但单测不能连 SSH。
 * 这里定义最小接口 RemoteShell（只有 run），真机实现走 SshPool + execCapture，
 * 测试用内存实现（见 *.test.ts）。
 *
 * 所有命令都显式注入 PATH：SSH `exec` 不加载 .bashrc / .profile，
 * 交互式登录能用的命令在非交互通道里常常找不到。
 *
 * 脚本用 heredoc 经 stdin 交给远端 bash，而不是 `bash -c '<script>'`：
 * 单引号包裹会让脚本里的 $HOME / 嵌套引号原样保留（不展开），
 * `cat '$HOME/x'` 在远端就是一个字面量路径，必然失败。
 */
import { execCapture } from '../sftp/exec.js'
import type { SshConnection } from '../ssh/connection.js'
import type { WorkspaceRuntime } from '../runtime.js'

export interface ShellResult {
  stdout: string
  stderr: string
  /** 退出码；超时或信号终止时为 null。 */
  code: number | null
  timedOut: boolean
  truncated: boolean
}

export interface ShellOptions {
  timeoutMs?: number
  maxBytes?: number
  /** 写入命令 stdin 的内容（写完后关闭）。 */
  input?: string
}

/** 远端命令通道。实现可以是 SSH，也可以是测试内存替身。 */
export interface RemoteShell {
  run(command: string, options?: ShellOptions): Promise<ShellResult>
}

/** 默认单条命令超时。 */
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000
/** 安装类命令（npm install -g）需要更长的预算。 */
export const INSTALL_TIMEOUT_MS = 600_000
const DEFAULT_MAX_BYTES = 256 * 1024

/** heredoc 结束标记：脚本内容里不可能出现这一行。 */
const SCRIPT_EOF = '__DSHWS_REMOTE_SCRIPT__'

/** POSIX shell 单引号转义。 */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 非交互 SSH 会话的基础 PATH。
 *
 * 只用于「找系统工具」（mkdir / tar / ps / pgrep / bash 等）。
 * **node / npm / pnpm / dsh 一律不走这里** —— 它们由 runtime.ts 的隔离运行时提供，
 * 避免误用远端系统、Conda 或 nvm 里的旧版 Node。
 */
export const PATH_PREAMBLE =
  'export PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"'

/**
 * 把一段脚本经 stdin 交给远端 shell 执行。
 *
 * 用 `bash -s` + heredoc 而不是 `bash -c '...'`：
 * heredoc 的引号版结束标记保证外层不做任何展开，内层 bash 再按正常规则展开 $HOME。
 * 登录 shell（-l）刻意不用：它会重新加载 profile，可能把 Conda / nvm 的 node 塞回 PATH。
 */
export function withPath(script: string): string {
  return (
    `${PATH_PREAMBLE}; ` +
    `if command -v bash >/dev/null 2>&1; then exec bash -s <<'${SCRIPT_EOF}'\n${script}\n${SCRIPT_EOF}\n` +
    `else exec sh -s <<'${SCRIPT_EOF}'\n${script}\n${SCRIPT_EOF}\nfi`
  )
}

/** 双引号形式：让远端展开 $HOME，同时防止路径被分词。仅用于我们自己的固定路径。 */
export function dqPath(path: string): string {
  return `"${path}"`
}

/**
 * 写远端文件：base64 走 stdin，避免任何引号 / 换行 / 编码问题。
 * 用 `mkdir -p` 保证父目录存在，`chmod 600` 保护 token。
 */
export function writeFileCommand(path: string, content: string): string {
  const encoded = Buffer.from(content, 'utf8').toString('base64')
  const tmp = `${path}.tmp`
  return withPath(
    `set -e; d=$(dirname ${dqPath(path)}); mkdir -p "$d"; chmod 700 "$d" 2>/dev/null || true; ` +
      `printf %s ${shQuote(encoded)} | base64 -d > ${dqPath(tmp)} && chmod 600 ${dqPath(tmp)} && mv -f ${dqPath(tmp)} ${dqPath(path)}`
  )
}

/** 读远端文件；不存在时 stdout 为空且 code 非 0。 */
export function readFileCommand(path: string): string {
  return withPath(`cat ${dqPath(path)} 2>/dev/null`)
}

/** 删除远端文件（不存在也算成功）。 */
export function removeFileCommand(path: string): string {
  return withPath(`rm -f ${dqPath(path)}`)
}

/** 用 bash 的 /dev/tcp 探活：不依赖 curl / nc，精简容器里也能用。 */
export function portProbeCommand(host: string, port: number, timeoutSeconds = 3): string {
  return withPath(
    `if timeout ${timeoutSeconds} bash -c 'exec 3<>/dev/tcp/${host}/${port}' 2>/dev/null; then echo OPEN; else echo CLOSED; fi`
  )
}

/** 基于 SshPool 的真实实现：每次调用取一条 agent 通道执行。 */
export function createSshShell(rt: WorkspaceRuntime, hostId: string): RemoteShell {
  return {
    async run(command, options = {}) {
      const connection: SshConnection = await rt.pool.acquire(hostId, 'agent', () => rt.resolveHost(hostId))
      const result = await execCapture(connection, command, {
        timeoutMs: options.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
        maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
        ...(options.input === undefined ? {} : { input: options.input })
      })
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        timedOut: result.timedOut,
        truncated: result.truncated
      }
    }
  }
}

/** 命令是否成功（退出码 0 且没超时）。 */
export function ok(result: ShellResult): boolean {
  return result.code === 0 && !result.timedOut
}

/**
 * 代理环境变量（export 形式，供 heredoc 脚本继承）。
 * 只作用于这一条命令，绝不写远端 dotfile。
 */
export function proxyEnv(proxy: string | undefined): string {
  const value = proxy?.trim()
  if (value === undefined || value === '') return ''
  const quoted = shQuote(value)
  return (
    `export HTTP_PROXY=${quoted} HTTPS_PROXY=${quoted} ALL_PROXY=${quoted}; ` +
    `export http_proxy=${quoted} https_proxy=${quoted} all_proxy=${quoted}; ` +
    `export NO_PROXY=${shQuote('127.0.0.1,localhost,::1')}`
  )
}

/** 把代理内联进单条命令（不写远端 dotfile，作用域仅限这次安装）。 */
export function withProxy(command: string, proxy: string | undefined): string {
  const env = proxyEnv(proxy)
  if (env === '') return command
  return `${env}; ${command}`
}
