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
/** 远端 `dsh web` 的 PID 文件（由脱离启动器写，比 `pgrep` 准）。 */
export const REMOTE_PID_FILE = '$HOME/.dsh/remote-server.pid'
/** 启动器自身的 stdout / stderr（它后台运行，崩溃信息只能落在这里）。 */
export const REMOTE_LAUNCHER_ERR = '$HOME/.dsh/launcher.err'
/** 远端锁文件路径（flock）。 */
export const REMOTE_LOCK_FILE = '$HOME/.dsh/remote-server.lock'
/** 远端锁目录（无 flock 时的 mkdir 降级）。 */
export const REMOTE_LOCK_DIR = '$HOME/.dsh/remote-server.lock.d'
/** 远端日志的本地（宿主）可读绝对路径，仅用于给用户展示。 */
export const REMOTE_LOG_PATH_HINT = '~/.dsh/remote-server.log'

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

// ---------------------------------------------------------------- 运行日志格式

/** 日志级别（写在时间戳后面的方括号里）。 */
export type RemoteLogLevel = 'INFO' | 'WARN' | 'ERROR' | 'SYNC' | 'EXIT'

/**
 * 给日志补时间戳时用的 shell 过滤器。
 *
 * 仅作为**旧路径**保留（现在的守护进程由 `detachedLauncherScript` 拉起，时间戳在
 * 启动器里加）。守护进程的 stdout 是逐块到达的，直接 `>>` 落盘会得到一堆没有日期的碎片，
 * 所以才有了这个「逐行读 → 加 `[YYYY-MM-DD HH:mm:ss] [LEVEL]` → 落盘」的过滤器。
 *
 * 注意：**不要把它接成 `dsh web | 过滤器 &`**。管道右侧是一个独立进程，
 * `$!` 拿到的是过滤器而不是 dsh web，且 SSH 断开时 SIGHUP 只保证送到 nohup 那一个进程，
 * 过滤器被带走后 dsh web 写管道就会 SIGPIPE 死掉（实测表现为「拉起失败（1049741）」）。
 */
export function timestampFilterCommand(nodeBin: string): string {
  const script =
    'const f=require("fs");let buf="";' +
    'const pad=(n)=>String(n).padStart(2,"0");' +
    'const stamp=()=>{const d=new Date();return d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate())+" "+pad(d.getHours())+":"+pad(d.getMinutes())+":"+pad(d.getSeconds())};' +
    'const emit=(line)=>{const lvl=/^\\s*(error|fatal|err)\\b/i.test(line)?"ERROR":/^\\s*(warn|warning)\\b/i.test(line)?"WARN":"INFO";process.stdout.write("["+stamp()+"] ["+lvl+"] "+line+"\\n")};' +
    'process.stdin.setEncoding("utf8");' +
    'process.stdin.on("data",(c)=>{buf+=c;let i;while((i=buf.indexOf("\\n"))>=0){emit(buf.slice(0,i));buf=buf.slice(i+1)}});' +
    'process.stdin.on("end",()=>{if(buf.trim()!=="")emit(buf)});'
  return (
    `if [ -x ${nodeBin} ]; then ${nodeBin} -e ${shQuoteJs(script)}; ` +
    `elif awk -W version 2>/dev/null | grep -q GNU; then awk '{ print strftime("[%Y-%m-%d %H:%M:%S] [INFO]"), $0; fflush() }'; ` +
    `elif command -v perl >/dev/null 2>&1; then perl -pe 'BEGIN{STDOUT->autoflush(1)} $_ = localtime()." [INFO] ".$_'; ` +
    'fi'
  )
}

/** 脱离启动器的输入。 */
export interface DetachedLaunchSpec {
  /** `dsh` 可执行文件。可以是 `$HOME/...`、`~`、带引号的 shell 表达式：脚本内部按 `resolveRemotePath` 归一成绝对路径（shell:false 的 spawn 不认这些写法）。 */
  dshBin: string
  /** 启动器所用的 node；设置了它就把其所在目录插到子进程 PATH 最前（保证 dsh 的 `#!/usr/bin/env node` 能解析）。 */
  nodeBin?: string
  /** 传给 `dsh web` 的参数（不含 `web` 本身）。 */
  args: readonly string[]
  /** 日志文件路径（`$HOME/...` / `~/...`）。 */
  logPath: string
  /** PID 文件路径（同上）。 */
  pidPath: string
  /** 写进日志的分隔标记（每次拉起一行，标出这是哪一次重启）。 */
  banner: string
}

/**
 * `resolveRemotePath(raw, homeDir)`：把远端 shell 表达式归一成**无引号的绝对路径**。
 *
 * 启动器用的 `child_process.spawn()` 是 `shell:false`：它**不会**展开 `$HOME`，也不会
 * 剥掉外层双引号。之前的实现直接把 `'"$HOME/.dsh/dsh-workspace/npm/bin/dsh"'` 交给 spawn，
 * 远端 `launcher.err` 里就是一行 `spawn "$HOME/.../dsh" ENOENT`，然后整条链路都「起不来」。
 *
 * 规则（按顺序）：
 *   1. 去首尾空白，剥掉成对外层 `"` / `'`（重复到不再变，兼容 `"'…'"`）；
 *   2. 开头的 `$HOME` / `${HOME}` / `~` 替换成 homeDir（`~other` 形式不处理，远端也不用）；
 *   3. 反斜杠转义的 `\"`、`\$` 还原成字面字符（shell 双引号里的转义）。
 */
export function resolveRemotePath(raw: string, homeDir: string): string {
  let text = raw.trim()
  while (text.length >= 2) {
    const head = text[0]
    const tail = text[text.length - 1]
    if ((head === '"' || head === "'") && head === tail) text = text.slice(1, -1).trim()
    else break
  }
  text = text.replace(/\\(["'$\\])/g, '$1')
  if (text === '~') return homeDir
  if (text.startsWith('~/')) return `${homeDir}/${text.slice(2)}`
  if (text.startsWith('$HOME/')) return `${homeDir}/${text.slice(6)}`
  if (text.startsWith('${HOME}/')) return `${homeDir}/${text.slice(8)}`
  if (text === '$HOME' || text === '${HOME}') return homeDir
  return text
}

/**
 * 内联的路径归一路径：`resolveRemotePath` 的运行时版本（脚本里不能 import 本文件）。
 * 参数：`spec` 字面量 + `dir`（true 时再取 `path.dirname`）。
 *
 * 只用双引号（启动器脚本会被单引号包一层，见 `shQuoteJs`）。
 */
export function nodeResolvePath(spec: string, dir: boolean): string {
  const core = [
    '(p=>{',
    'const h=(process.env.HOME||require("os").homedir());',
    'let s=String(p).trim();',
    'for(;;){const a=s[0],b=s[s.length-1];if(s.length>=2&&(a==="\\""||a==="\\x27")&&a===b)s=s.slice(1,-1).trim();else break}',
    's=s.replace(/\\\\(["\\x27$\\\\])/g,"$1");',
    'if(s==="~")s=h;',
    'else if(s.slice(0,2)==="~/")s=h+s.slice(1);',
    'else if(s.slice(0,6)==="$HOME/")s=h+s.slice(5);',
    'else if(s.slice(0,8)==="${HOME}/")s=h+s.slice(7);',
    'else if(s==="$HOME"||s==="${HOME}")s=h;',
    'return s})'
  ].join('')
  const call = `${core}(${JSON.stringify(spec)})`
  return dir ? `require("path").dirname(${call})` : call
}

/** 剥离 ANSI 转义序列（颜色 / 光标控制），日志面板里不再出现 `[36m[codebase-memory][0m`。 */
export const ANSI_PATTERN = '\\u001b\\[[0-9;?]*[ -/]*[@-~]'
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '')
}

/**
 * 生成「脱离启动器」的 Node 脚本（单行；调用方会再做 Base64，见 `launcherCommand`）。
 *
 * 为什么不用 shell 管道：`nohup dsh web ... | 过滤器 >> log &` 里 `$!` 是**过滤器**的 PID，
 * 而且 SIGHUP 只送到 nohup 的进程 —— 过滤器先死，dsh web 再写管道就 SIGPIPE 退出。
 * 实测后果是「拉起远端 dsh web 失败（1049741）」：报错里那个数字根本不是 dsh 的 PID。
 *
 * 这里由启动器自己持有管道：
 *   1. `spawn(dsh, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })`
 *      —— 新会话 + 新进程组，SIGHUP 打不到它；
 *   2. stdout / stderr 按行剥 ANSI、加 `[时间] [INFO|ERR]` 追加写日志（崩溃也不丢行）；
 *   3. 把**真正的** `child.pid` 写进 pid 文件（不再靠 pgrep 猜）；
 *   4. 子进程 `unref()`，启动器读完 stdout/stderr 的 EOF 后自己退出。
 *
 * 参数全部内联进脚本（不再走 argv）：SSH 多层引号下 argv 很容易被拆坏，
 * 校验失败时也看不到任何证据。
 */
export function detachedLauncherScript(spec: DetachedLaunchSpec): string {
  const lines: string[] = []
  lines.push('const cp=require("child_process"),fs=require("fs"),path=require("path")')
  lines.push(`const logPath=${nodeResolvePath(spec.logPath, false)},pidPath=${nodeResolvePath(spec.pidPath, false)}`)
  // spawn 是 shell:false：它既不展开 `$HOME`/`~`，也不剥外层引号。之前直接把
  // `"$HOME/.../dsh"` 交给它，远端 launcher.err 里就是 `spawn "$HOME/.../dsh" ENOENT`。
  lines.push(`const dsh=${nodeResolvePath(spec.dshBin, false)}`)
  lines.push(`const args=${JSON.stringify(spec.args)}`)
  // dsh 的 shebang 是 `#!/usr/bin/env node`：远端没有系统 node 时把它找回来。
  lines.push(
    spec.nodeBin === undefined || spec.nodeBin === ''
      ? 'const env=process.env'
      : `const nodeBin=${nodeResolvePath(spec.nodeBin, false)},env=Object.assign({},process.env,{PATH:path.dirname(nodeBin)+":"+(process.env.PATH||"")})`
  )
  lines.push('const pad=(n)=>String(n).padStart(2,"0")')
  lines.push(
    'const stamp=()=>{const d=new Date();return d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate())+" "+pad(d.getHours())+":"+pad(d.getMinutes())+":"+pad(d.getSeconds())}'
  )
  lines.push(`const ANSI=new RegExp(${JSON.stringify(ANSI_PATTERN)},"g")`)
  lines.push('const clean=(s)=>s.replace(ANSI,"")')
  // 启动器自己崩溃时也要留下证据：同步写一行 ERROR 再退出。
  lines.push(
    'const fatal=(e)=>{try{fs.appendFileSync(logPath,"["+stamp()+"] [ERROR] 启动器失败："+(e&&e.stack||e)+"\\n")}catch(_){};try{process.stderr.write("[launcher] "+String(e&&e.stack||e)+"\\n")}catch(_){};process.exit(1)}'
  )
  lines.push('process.on("uncaughtException",fatal)')
  lines.push('let buf="",ebuf=""')
  lines.push(
    'const write=(s)=>{try{fs.appendFileSync(logPath,clean(s))}catch(e){try{process.stderr.write("[launcher] 写日志失败："+String(e&&e.message||e)+"\\n")}catch(_){}}}'
  )
  lines.push(
    'const emit=(chunk,isErr)=>{const text=clean(String(chunk));if(isErr){ebuf+=text;let j;while((j=ebuf.indexOf("\\n"))>=0){write("["+stamp()+"] [ERR] "+ebuf.slice(0,j)+"\\n");ebuf=ebuf.slice(j+1)}}else{buf+=text;let i;while((i=buf.indexOf("\\n"))>=0){write("["+stamp()+"] [INFO] "+buf.slice(0,i)+"\\n");buf=buf.slice(i+1)}}}'
  )
  lines.push('try{fs.mkdirSync(path.dirname(logPath),{recursive:true});fs.writeFileSync(logPath,"")}catch(e){fatal(e)}')
  lines.push(`write(${JSON.stringify(`${spec.banner}\n`)})`)
  lines.push(`write("[launcher] dsh="+dsh+" PATH="+(env.PATH||"")+"\\n")`)
  lines.push('let child')
  lines.push(
    'try{child=cp.spawn(dsh,args,{detached:true,stdio:["ignore","pipe","pipe"],env:env})}catch(e){fatal(e)}'
  )
  lines.push(
    'child.on("error",(e)=>{const msg="无法启动 dsh（"+dsh+"）："+(e&&e.message||e);write("["+stamp()+"] [ERROR] "+msg+"\\n");try{process.stderr.write("[launcher] "+msg+"\\n")}catch(_){};setTimeout(()=>process.exit(1),50)})'
  )
  lines.push('child.stdout.on("data",(c)=>emit(c,false))')
  lines.push('child.stderr.on("data",(c)=>emit(c,true))')
  lines.push(
    'child.on("exit",(code,signal)=>{if(buf.trim()!==""){write("["+stamp()+"] [INFO] "+buf+"\\n");buf=""}if(ebuf.trim()!==""){write("["+stamp()+"] [ERR] "+ebuf+"\\n");ebuf=""}write("["+stamp()+"] [EXIT] dsh web 退出（code="+code+", signal="+signal+"）\\n");setTimeout(()=>process.exit(code===null?1:code),50)})'
  )
  lines.push(
    'try{fs.writeFileSync(pidPath,String(child.pid)+"\\n");write("["+stamp()+"] [SYNC] 启动器已接管 pid "+child.pid+"\\n")}catch(e){write("["+stamp()+"] [ERROR] 写 pid 文件失败（"+pidPath+"）："+(e&&e.message||e)+"\\n")}'
  )
  // unref：启动器不会被这个子进程的句柄拖住；子进程在自己的会话里，与启动器生命周期无关。
  lines.push('child.unref()')
  return lines.join(';')
}

/**
 * 启动器的远端 shell 命令片段：把脚本 Base64 后交给 `node -e` 执行。
 *
 * 为什么是 Base64：脚本里有大量 `"`、`$`、`\`，经 SSH → `bash -l -c` → heredoc → `node -e '…'`
 * 四层引号后极易被某一层吃掉或改写，失败时又完全没有输出（启动器根本没跑起来）。
 * Base64 只有 `A-Za-z0-9+/=`，任何一层都不会误解。解码用 `Buffer.from(…,'base64')`，
 * 不经过 shell 的 base64 命令（极简容器里可能没有）。
 */
export function launcherCommand(script: string): string {
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return `eval(Buffer.from("${encoded}","base64").toString("utf8"))`
}

/**
 * 单引号包裹一段字面量脚本。
 * 脚本里没有单引号（上面的 JS 只用双引号），所以直接包即可；
 * 仍然按标准做法处理一次，避免将来加内容时踩坑。
 */
export function shQuoteJs(script: string): string {
  return `'${script.replace(/'/g, `'\\''`)}'`
}

/** 日志里的时间戳前缀：`[2026-12-09 00:42:10] [SYNC] …`。 */
const LOG_STAMP = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]\s*(?:\[([A-Z]+)\])?\s?/

export interface ParsedLogLine {
  /** 有前缀时是 ISO 字符串，没有时是 undefined。 */
  at?: string
  level?: string
  text: string
}

/** 解析一行远端日志（无时间戳的老日志原样返回 text）。 */
export function parseLogLine(line: string): ParsedLogLine {
  const match = LOG_STAMP.exec(line)
  if (match === null) return { text: line }
  const [, stamp, level] = match
  // `YYYY-MM-DD HH:mm:ss` 是远端本地时间；按本地时区解析，展示时再按浏览器时区格式化。
  const iso = (stamp as string).replace(' ', 'T')
  return {
    at: iso,
    ...(level === undefined ? {} : { level }),
    text: line.slice(match[0].length)
  }
}

/** 日志尾部里最后一个有效时间戳（日志头部「最后更新」用）。 */
export function lastLogTimestamp(text: string): string | undefined {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = parseLogLine(lines[i] as string)
    if (parsed.at !== undefined) return parsed.at
  }
  return undefined
}

/** 给一行宿主侧日志补前缀（同步 / 连接日志统一格式）。 */
export function formatHostLogLine(level: RemoteLogLevel, text: string, now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  return `[${stamp}] [${level}] ${text}`
}
