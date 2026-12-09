/*
 * @Description: 远端日志格式（时间戳过滤器、行解析、最后写入时间）的纯函数测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/state-log.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  detachedLauncherScript,
  formatHostLogLine,
  launcherCommand,
  lastLogTimestamp,
  parseLogLine,
  resolveRemotePath,
  stripAnsi,
  timestampFilterCommand
} from './state.js'

describe('脱离启动器（detached launcher）', () => {
  const script = detachedLauncherScript({
    dshBin: '$HOME/.dsh/dsh-workspace/npm/bin/dsh',
    args: ['web', '--no-open', '--host', '127.0.0.1', '--port', '41234'],
    logPath: '~/.dsh/remote-server.log',
    pidPath: '~/.dsh/remote-server.pid',
    banner: '[2026-12-09 00:00:00] [SYNC] banner'
  })

  it('用 spawn(detached:true) 拉起 dsh，stdio 走管道而不是 shell 管道', () => {
    expect(script).toContain('cp.spawn(dsh,args,{detached:true,stdio:["ignore","pipe","pipe"]')
    // 关键回归：绝不能再用 `| 过滤器 &` 那套（$! 拿到的是过滤器 PID）
    expect(script).not.toContain('nohup')
    expect(script).not.toContain('setsid')
  })

  it('stdout / stderr 按行加 [时间] [INFO|ERR] 前缀落盘', () => {
    expect(script).toContain('[INFO]')
    expect(script).toContain('[ERR]')
    expect(script).toContain('child.stdout.on("data"')
    expect(script).toContain('child.stderr.on("data"')
    // 无换行的尾块在退出时补写，日志不会丢最后一行
    expect(script).toContain('if(buf.trim()!=="")')
  })

  it('把真实 child.pid 写进 pid 文件，并 unref 让启动器自己退出', () => {
    expect(script).toContain('fs.writeFileSync(pidPath,String(child.pid)')
    expect(script).toContain('child.unref()')
  })

  it('启动器自身异常也会写 ERROR 再退出，不留空日志', () => {
    expect(script).toContain('uncaughtException')
    expect(script).toContain('启动器失败')
    // spawn 失败（dsh 不可执行）也有可读原因，而不是只有一个数字
    expect(script).toContain('无法启动 dsh')
  })

  it('退出时记录 code / signal，便于事后判断是被谁杀的', () => {
    expect(script).toContain('dsh web 退出（code=')
  })

  it('路径一律经 os.homedir() 展开，绝不把 `~` 交给 fs', () => {
    // `~` 只有 shell 认识，Node 的 fs 会把它当成字面量目录名 → 日志/pid 写到奇怪位置。
    expect(script).toContain('require("os").homedir()')
    expect(script).not.toMatch(/(logPath|pidPath)="~\//)
    // 展开后的表达式本身仍是合法 JS，且仍能被单引号包住
    expect(script.includes('\n')).toBe(false)
  })

  it('写日志前剥掉 ANSI 颜色码（插件彩色输出会污染日志）', () => {
    expect(script).toContain('\\u001b')
  })

  it('脚本不含单引号，可以直接嵌进任意引号层级', () => {
    expect(script.includes("'")).toBe(false)
    expect(script.includes('`')).toBe(false)
  })
})

describe('启动器路径归一（spawn 是 shell:false，不认引号与 $HOME）', () => {
  it('resolveRemotePath：剥引号、展开 $HOME / ${HOME} / ~', () => {
    expect(resolveRemotePath('"$HOME/.dsh/x/dsh"', '/root')).toBe('/root/.dsh/x/dsh')
    expect(resolveRemotePath("'$HOME/.dsh/x/dsh'", '/root')).toBe('/root/.dsh/x/dsh')
    expect(resolveRemotePath('${HOME}/.dsh/x/dsh', '/root')).toBe('/root/.dsh/x/dsh')
    expect(resolveRemotePath('~/.dsh/x/dsh', '/root')).toBe('/root/.dsh/x/dsh')
    expect(resolveRemotePath('  "/usr/local/bin/dsh"  ', '/root')).toBe('/usr/local/bin/dsh')
    expect(resolveRemotePath('$HOME', '/root')).toBe('/root')
  })

  it('传入带引号 + $HOME 的 dshBin 时，脚本运行时还原成真实绝对路径并把 node 目录插到 PATH', () => {
    const quoted = detachedLauncherScript({
      dshBin: '"$HOME/.dsh/dsh-workspace/npm/bin/dsh"',
      nodeBin: '$HOME/.dsh/dsh-workspace/node/bin/node',
      args: ['web', '--no-open'],
      logPath: '$HOME/.dsh/remote-server.log',
      pidPath: '$HOME/.dsh/remote-server.pid',
      banner: '[2026-12-09 00:00:00] [SYNC] banner'
    })
    // 交给 spawn 的必须是运行时展开后的值，而不是字面量 `"$HOME/..."`（否则就是 ENOENT）
    expect(quoted).not.toContain('spawn("$HOME')
    expect(quoted).toContain('cp.spawn(dsh,args')
    // node 所在目录被拼到子进程 PATH 最前，dsh 的 #!/usr/bin/env node 才找得到
    expect(quoted).toContain('path.dirname(nodeBin)+":"+(process.env.PATH||"")')
    expect(quoted).toContain('env:env')
    // 真跑一遍启动器脚本（stub 掉 spawn / fs），看它实际传给 spawn 的路径与 PATH
    const run = runLauncher(quoted, '/home/tester')
    expect(run.dsh).toBe('/home/tester/.dsh/dsh-workspace/npm/bin/dsh')
    expect(run.path.startsWith('/home/tester/.dsh/dsh-workspace/node/bin:')).toBe(true)
    expect(run.logPath).toBe('/home/tester/.dsh/remote-server.log')
    expect(run.pidPath).toBe('/home/tester/.dsh/remote-server.pid')
  })
})

/**
 * 在伪 HOME 下真的执行一遍启动器脚本，截获它传给 `spawn` 的可执行文件与 env.PATH。
 *
 * 只 stub `child_process` / `fs` / `os` / `process`：验证的正是「脚本运行时怎么解析路径」，
 * 而不是把脚本当字符串猜。spawn 返回一个假的 ChildProcess，脚本不会真的拉起进程。
 */
function runLauncher(
  script: string,
  home: string
): { dsh: string; path: string; logPath: string; pidPath: string } {
  const captured: { dsh?: string; path?: string } = {}
  const written: string[] = []
  const child = {
    pid: 4242,
    stdout: { on: () => undefined },
    stderr: { on: () => undefined },
    on: () => undefined,
    unref: () => undefined
  }
  const fs = {
    mkdirSync: () => undefined,
    writeFileSync: (p: string) => written.push(p),
    appendFileSync: (p: string) => written.push(p)
  }
  const pathMod = { dirname: (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/'))) }
  const cp = {
    spawn: (bin: string, _args: readonly string[], options: { env: Record<string, string> }) => {
      captured.dsh = bin
      captured.path = options.env.PATH
      return child
    }
  }
  const fakeRequire = (name: string): unknown => {
    if (name === 'child_process') return cp
    if (name === 'fs') return fs
    if (name === 'path') return pathMod
    if (name === 'os') return { homedir: () => home }
    throw new Error(`unexpected require(${name})`)
  }
  const fakeProcess = {
    env: { HOME: home, PATH: '/usr/bin' },
    on: () => undefined,
    exit: () => undefined,
    stderr: { write: () => undefined }
  }
  // eslint-disable-next-line no-new-func
  new Function('require', 'process', script)(fakeRequire, fakeProcess)
  const logPath = written.find((p) => p.endsWith('remote-server.log')) ?? ''
  const pidPath = written.find((p) => p.endsWith('remote-server.pid')) ?? ''
  return { dsh: captured.dsh ?? '', path: captured.path ?? '', logPath, pidPath }
}

describe('Base64 启动命令', () => {
  const script = 'const x="$_$(pwd)";process.exit(0)'
  const command = launcherCommand(script)

  it('脚本整体 Base64 后交给 node eval，命令里没有裸引号 / 裸美元符', () => {
    expect(command.startsWith('eval(Buffer.from("')).toBe(true)
    expect(command).toContain('","base64").toString("utf8"))')
    expect(command.includes('$_')).toBe(false)
  })

  it('解码后与原始脚本完全一致（SSH 多层转义不再有机会破坏它）', () => {
    const encoded = /Buffer\.from\("([^"]+)","base64"\)/.exec(command)?.[1] ?? ''
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(script)
  })
})

describe('ANSI 转义清理', () => {
  it('剥掉 SGR 颜色码，保留正文', () => {
    expect(stripAnsi('\u001b[36m[codebase-memory]\u001b[0m 已就绪')).toBe('[codebase-memory] 已就绪')
  })

  it('光标控制 / 清行等 CSI 序列一并剥掉，\t 与中文保留', () => {
    expect(stripAnsi('a\u001b[2Kb\u001b[1Ac\t中文')).toBe('abc\t中文')
  })

  it('没有转义序列时原样返回', () => {
    expect(stripAnsi('普通日志 [INFO] ok')).toBe('普通日志 [INFO] ok')
  })
})

describe('远端日志时间戳过滤器', () => {
  const command = timestampFilterCommand('$HOME/.dsh/dsh-workspace/node/bin/node')

  it('优先用隔离运行时的 node，并逐行加时间戳', () => {
    expect(command).toContain('if [ -x $HOME/.dsh/dsh-workspace/node/bin/node ]')
    expect(command).toContain('require("fs")')
    // 无换行的尾块也要落盘（进程被 kill 时最后一行常常没有换行）。
    expect(command).toContain('"end"')
  })

  it('node 不可用时退回 GNU awk，再退回 perl', () => {
    expect(command).toContain('awk -W version')
    expect(command).toContain('strftime')
    expect(command).toContain('perl')
  })

  it('脚本整体被单引号包住，不会把 shell 变量提前展开', () => {
    // `-e` 后面的脚本必须是单引号字面量，否则 $ 会被外层 shell 吃掉。
    // 句式是 `<node> -e '<js>';`，所以引号后紧跟分号。
    expect(command).toMatch(/-e '[^']*';/)
    // 脚本里只有双引号，没有裸单引号（否则需要转义）。
    const script = /-e '([^']*)'/.exec(command)?.[1] ?? ''
    expect(script).toContain('require("fs")')
    expect(script.includes("'")).toBe(false)
  })
})

describe('日志行解析', () => {
  it('解析时间戳与级别', () => {
    const parsed = parseLogLine('[2026-12-09 00:42:10] [WARN] 插件安装超时')
    expect(parsed.at).toBe('2026-12-09T00:42:10')
    expect(parsed.level).toBe('WARN')
    expect(parsed.text).toBe('插件安装超时')
  })

  it('没有前缀的老日志原样返回', () => {
    const parsed = parseLogLine('dsh web: http://127.0.0.1:3100/?token=abc')
    expect(parsed.at).toBeUndefined()
    expect(parsed.level).toBeUndefined()
    expect(parsed.text).toBe('dsh web: http://127.0.0.1:3100/?token=abc')
  })

  it('只有时间戳没有级别也能解析', () => {
    const parsed = parseLogLine('[2026-12-09 00:42:10] hello')
    expect(parsed.at).toBe('2026-12-09T00:42:10')
    expect(parsed.text).toBe('hello')
  })

  it('取最后一行带时间戳的时间（跳过尾部空行）', () => {
    const text = ['[2026-12-09 00:00:01] [INFO] a', 'noise', '[2026-12-09 00:05:00] [INFO] b', '', ''].join('\n')
    expect(lastLogTimestamp(text)).toBe('2026-12-09T00:05:00')
    expect(lastLogTimestamp('no stamps here')).toBeUndefined()
  })
})

describe('宿主侧日志前缀', () => {
  it('格式为 [YYYY-MM-DD HH:mm:ss] [LEVEL] 内容，月日时分秒补零', () => {
    const line = formatHostLogLine('SYNC', '开始同步远端插件', new Date(2026, 0, 5, 7, 8, 9))
    expect(line).toBe('[2026-01-05 07:08:09] [SYNC] 开始同步远端插件')
  })

  it('宿主日志同样能通过 parseLogLine 往返', () => {
    const parsed = parseLogLine(formatHostLogLine('EXIT', '进程退出（code 1）'))
    expect(parsed.level).toBe('EXIT')
    expect(parsed.text).toBe('进程退出（code 1）')
    expect(parsed.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
  })
})
