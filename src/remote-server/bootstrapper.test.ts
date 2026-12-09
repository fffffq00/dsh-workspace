/*
 * @Description: 远端 Server 模式纯函数测试（配置归一、主机键、Windows 路径过滤、状态文件、日志解析）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/bootstrapper.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  AGENTLESS_CONFIG,
  connectionModeOf,
  filterWindowsPaths,
  hostKeyOf,
  looksLikeWindowsPath,
  normalizeHostKey,
  normalizeServerConfig,
  serializeServerConfig,
  serverEnabled
} from './config.js'
import {
  isLiveDshProcess,
  looksFailed,
  parseLaunchInfo,
  parseNodeVersion,
  parseProcessProbe,
  parseState,
  probeProcessCommand,
  satisfiesMinNode,
  serializeState,
  tailLines
} from './state.js'
import { RemoteServerBootstrapper, BootstrapError } from './bootstrapper.js'
import type { RemoteShell, ShellResult } from './shell.js'
import { createPluginSyncSource, collectPluginPackages, collectPluginSpecs, SELF_PACKAGE } from './plugin-sync.js'

/** 脚本化的远端 shell：按顺序匹配命令，未命中返回空成功。 */
class FakeShell implements RemoteShell {
  readonly commands: string[] = []
  private readonly rules: Array<{ match: RegExp; result: Partial<ShellResult> | (() => Partial<ShellResult>) }> = []
  /**
   * 命令行最多保留这么多字符：日志读写会带 512KB 的 maxBytes，原样存会撑爆测试进程堆。
   * 启动命令（Base64 启动器，约 3KB 且在命令末尾）必须完整保留，所以留足余量。
   */
  static readonly MAX_KEEP = 16_000

  on(match: RegExp, result: Partial<ShellResult> | (() => Partial<ShellResult>)): this {
    this.rules.push({ match, result })
    return this
  }

  async run(command: string): Promise<ShellResult> {
    // 先匹配再裁剪：规则匹配需要完整命令，存档只需要够断言用的前缀。
    let hit: Partial<ShellResult> | undefined
    for (const rule of this.rules) {
      // 每次从 0 开始：带 /g 的正则会让 test() 推进 lastIndex，导致匹配随机漏掉。
      rule.match.lastIndex = 0
      if (rule.match.test(command)) {
        hit = typeof rule.result === 'function' ? rule.result() : rule.result
        break
      }
    }
    this.commands.push(
      command.length > FakeShell.MAX_KEEP ? `${command.slice(0, FakeShell.MAX_KEEP)}…[截断 ${command.length}]` : command
    )
    return { stdout: '', stderr: '', code: 0, timedOut: false, truncated: false, ...(hit ?? {}) }
  }

  /** 是否执行过匹配该正则的命令。 */
  ran(match: RegExp): boolean {
    return this.commands.some((c) => {
      match.lastIndex = 0
      return match.test(c)
    })
  }
}

describe('配置归一', () => {
  it('老绑定没有 server 字段 → undefined（按 agentless 处理）', () => {
    expect(normalizeServerConfig(undefined)).toBeUndefined()
    expect(normalizeServerConfig(null)).toBeUndefined()
    expect(normalizeServerConfig('nope')).toBeUndefined()
    expect(serverEnabled(undefined)).toBe(false)
    expect(connectionModeOf(undefined)).toBe('agentless')
  })

  it('缺省 submode 是 full-proxy，enabled 缺省为 true', () => {
    expect(normalizeServerConfig({})).toEqual({ enabled: true, submode: 'full-proxy' })
    expect(normalizeServerConfig({ enabled: false })).toEqual({ enabled: false, submode: 'full-proxy' })
    expect(connectionModeOf(AGENTLESS_CONFIG)).toBe('agentless')
  })

  it('非法端口 / 空字符串字段被丢弃，其余原样保留', () => {
    const config = normalizeServerConfig({
      submode: 'tool-offload',
      remotePort: 70000,
      localPort: 45678,
      token: '  ',
      autoSyncPlugins: false,
      proxy: 'http://10.7.26.129:7890'
    })
    expect(config).toEqual({
      enabled: true,
      submode: 'tool-offload',
      localPort: 45678,
      autoSyncPlugins: false,
      proxy: 'http://10.7.26.129:7890'
    })
  })

  it('序列化不写 undefined 字段', () => {
    expect(serializeServerConfig(undefined)).toBeUndefined()
    expect(serializeServerConfig({ enabled: true, submode: 'full-proxy' })).toEqual({ enabled: true, submode: 'full-proxy' })
  })

  it('installCommand / workspaceSource 归一', () => {
    const config = normalizeServerConfig({
      installCommand: 'npm install -g @deepseek-ai/dsh --registry https://registry.npmmirror.com',
      workspaceSource: { kind: 'git', url: 'git+https://github.com/yh4922/dsh-workspace.git' }
    })
    expect(config?.installCommand).toContain('registry.npmmirror.com')
    expect(config?.workspaceSource).toEqual({ kind: 'git', url: 'git+https://github.com/yh4922/dsh-workspace.git' })
    // 非法来源被丢弃
    expect(normalizeServerConfig({ workspaceSource: { kind: 'git' } })?.workspaceSource).toBeUndefined()
  })
})

describe('主机键（单主机多工作区复用的判据）', () => {
  it('规范化成 user@host:port，缺省 root / 22，主机名小写', () => {
    expect(hostKeyOf({ hostname: '10.7.30.150', port: 32093, username: 'root' })).toBe('root@10.7.30.150:32093')
    expect(hostKeyOf({ hostname: 'GPU-Box' })).toBe('root@gpu-box:22')
    expect(hostKeyOf({ hostname: 'h', port: 22, username: '' })).toBe('root@h:22')
  })

  it('同机不同写法得到同一个键', () => {
    const a = normalizeHostKey('root@10.7.30.150:32093')
    const b = normalizeHostKey('ROOT@10.7.30.150:32093')
    const c = hostKeyOf({ hostname: '10.7.30.150', port: 32093, username: 'root' })
    expect(a).toBe(b)
    expect(a).toBe(c)
  })

  it('缺省端口 / 用户补默认值', () => {
    expect(normalizeHostKey('alice@box')).toBe('alice@box:22')
    expect(normalizeHostKey('box:2222')).toBe('root@box:2222')
  })
})

describe('Windows 路径过滤（配置同步到 Linux 前必做）', () => {
  it('识别盘符、UNC 与反斜杠', () => {
    expect(looksLikeWindowsPath('C:\\Users\\26249\\.dsh')).toBe(true)
    expect(looksLikeWindowsPath('D:/data/index')).toBe(true)
    expect(looksLikeWindowsPath('\\\\server\\share')).toBe(true)
    expect(looksLikeWindowsPath('/root/workspace/dexhand_rl')).toBe(false)
  })

  it('删掉 *Path / *Dir 类字段里的 Windows 路径，保留其余', () => {
    const filtered = filterWindowsPaths({
      indexDir: 'C:\\Users\\26249\\.dsh\\code-index',
      cacheRoot: 'C:/tmp/cache',
      workdir: '/root/workspace/dexhand_rl',
      model: 'deepseek-v4',
      nested: { logPath: 'E:\\npm\\dsh\\log.txt', level: 3 }
    })
    expect(filtered).toEqual({
      workdir: '/root/workspace/dexhand_rl',
      model: 'deepseek-v4',
      nested: { level: 3 }
    })
  })

  it('数组里的 Windows 路径被剔除，纯字符串字段不受影响', () => {
    const filtered = filterWindowsPaths({
      roots: ['/root/a', 'C:\\Users\\b', '/root/c'],
      note: 'C:\\Users\\x 只是文本，不是路径字段'
    })
    expect(filtered).toEqual({ roots: ['/root/a', '/root/c'], note: 'C:\\Users\\x 只是文本，不是路径字段' })
  })
})

describe('日志解析（端口 / token）', () => {
  it('从 dsh web: URL 行提取端口与 token', () => {
    const log = [
      'web-app: mounting dist',
      'dsh web: http://127.0.0.1:41234/?token=deadbeef',
      'dsh web: opening the default browser'
    ].join('\n')
    expect(parseLaunchInfo(log)).toEqual({ port: 41234, token: 'deadbeef', url: 'http://127.0.0.1:41234/?token=deadbeef' })
  })

  it('没有 token 时仍能拿到端口', () => {
    expect(parseLaunchInfo('dsh web: http://127.0.0.1:8080/')).toEqual({ port: 8080, url: 'http://127.0.0.1:8080/' })
  })

  it('日志还没就绪时返回 undefined', () => {
    expect(parseLaunchInfo('')).toBeUndefined()
    expect(parseLaunchInfo('starting...')).toBeUndefined()
  })

  it('识别致命错误并截取最后 N 行', () => {
    const log = 'a\nb\nCannot find module @deepseek-ai/dsh\nc'
    expect(looksFailed(log)).toBe(true)
    expect(tailLines('1\n2\n3\n4', 2)).toBe('3\n4')
    expect(tailLines('', 5)).toBe('')
  })

  it('Node 版本解析与 engines 校验', () => {
    expect(parseNodeVersion('v24.9.0')).toEqual([24, 9, 0])
    expect(parseNodeVersion('24.10.1')).toEqual([24, 10, 1])
    expect(parseNodeVersion('no version')).toBeUndefined()
    expect(satisfiesMinNode([24, 9, 0])).toBe(true)
    expect(satisfiesMinNode([24, 8, 9])).toBe(false)
    expect(satisfiesMinNode([25, 0, 0])).toBe(true)
    expect(satisfiesMinNode([20, 19, 0])).toBe(false)
  })
})

describe('状态文件与僵尸进程判定', () => {
  it('合法状态可往返', () => {
    const state = { pid: 42, port: 23456, token: 'abc', startedAt: '2026-01-01T00:00:00.000Z', hostKey: 'root@h:22' }
    expect(parseState(serializeState(state))).toEqual(state)
  })

  it('半截 / 损坏 / 缺字段的状态一律 undefined', () => {
    expect(parseState('')).toBeUndefined()
    expect(parseState('{')).toBeUndefined()
    expect(parseState(JSON.stringify({ pid: 1, port: 2 }))).toBeUndefined()
    expect(parseState(JSON.stringify({ pid: -1, port: 2, token: 'x' }))).toBeUndefined()
  })

  it('STAT=Z 的僵尸进程不算活着（kill -0 会成功但进程已死）', () => {
    expect(parseProcessProbe('Z\n[dsh] <defunct>')).toEqual({ exists: true, zombie: true, command: '[dsh] <defunct>' })
    expect(isLiveDshProcess(parseProcessProbe('Z\ndsh web --no-open'))).toBe(false)
  })

  it('活着且命令行是 dsh 才算可用', () => {
    expect(isLiveDshProcess(parseProcessProbe('Ssl\nnode /usr/local/bin/dsh web --no-open'))).toBe(true)
    expect(isLiveDshProcess(parseProcessProbe('Ssl\nnginx: master'))).toBe(false)
    // pid 被复用给别的进程：不算
    expect(isLiveDshProcess(parseProcessProbe('S\npython train.py'))).toBe(false)
    expect(isLiveDshProcess(parseProcessProbe('NONE'))).toBe(false)
  })

  it('探活命令同时查 stat 与 args，找不到输出 NONE', () => {
    const command = probeProcessCommand(1234)
    expect(command).toContain('kill -0 1234')
    expect(command).toContain('ps -o stat=')
    expect(command).toContain('ps -o args=')
    expect(command).toContain('echo NONE')
  })
})

describe('引导器', () => {
  const baseConfig = { enabled: true, submode: 'full-proxy' as const }
  /** 隔离运行时探针的输出（node + npm + pnpm 都就绪）。 */
  const RUNTIME_OK = 'NODE:v24.9.0\nNPM:ok\nPNPM:ok'

  it('隔离运行时已存在时跳过安装（不下载 Node、不装 pnpm）', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    const result = await bootstrapper.ensure()
    expect(result.remotePort).toBe(23456)
    // 关键：完全没有走下载 / 解压 / 装 pnpm 的路径
    expect(shell.ran(/nodejs\.org\/dist/)).toBe(false)
    expect(shell.ran(/tar -xzf/)).toBe(false)
    expect(shell.ran(/npm install -g --prefix/)).toBe(false)
    expect(shell.ran(/uname -m/)).toBe(false)
  })

  it('二进制都在（sentinel 标记缺失）时直接复用，不下载、不重装 pnpm/dsh', async () => {
    const steps: string[] = []
    const shell = new FakeShell()
      // 探测的是二进制本身（node -v / 各布局下的 dsh --version），不依赖上次中断可能丢掉的标记文件。
      // 规则必须放在最前面：后面的 /DSHWS_RUNTIME_PROBE/ 规则会先命中整段探测脚本。
      .on(/node\/bin\/node -v/, { stdout: 'v24.9.0' })
      .on(/\.bin\/dsh --version/, { stdout: '0.2.2' })
      // DSHWS_RUNTIME_PROBE：只要被调用就说明没走「二进制直通」的快速路径
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' })
      .on(/uname -m/, { stdout: 'x86_64\n' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/npm install -g --prefix/, { stdout: 'added 1 package' })
      .on(/pnpm"? --version/, { stdout: '10.2.0\n' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined,
      onProgress: (p) => {
        if (p.detail !== undefined && p.stage !== 'check-env') steps.push(p.detail)
      }
    })
    await bootstrapper.ensure().catch(() => undefined)
    // 二进制探测本身跑了，但慢探测一次都没有（否则说明快速路径没命中）
    expect(shell.ran(/DSHWS_BINARY_PROBE/)).toBe(true)
    // 慢探测的脚本里才有 npm 探测，看它有没有被跑过
    expect(shell.commands.some((c) => /npm\/bin\/npm"? --version/.test(c))).toBe(false)
    // 没有走下载 / 安装：只看「有没有真的开始装」，而不是脚本里出现的字符串
    expect(shell.ran(/curl -fL/)).toBe(false)
  })

  it('二进制探测到但版本过低 → 仍然重新安装', async () => {
    const shell = new FakeShell()
      .on(/node\/bin\/node -v/, { stdout: 'v18.0.0' })
      .on(/\.bin\/dsh --version/, { stdout: '0.2.2' })
      .on(/uname -m/, { stdout: 'x86_64\n' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/npm install -g --prefix/, { stdout: 'added 1 package' })
      .on(/pnpm"? --version/, { stdout: '10.2.0\n' })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    expect(shell.ran(/nodejs\.org\/dist/)).toBe(true)
  })

  it('隔离运行时缺失时自动下载安装到 ~/.dsh/dsh-workspace/node 并装 pnpm', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' })
      .on(/uname -m/, { stdout: 'x86_64\n' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/npm install -g --prefix/, { stdout: 'added 1 package' })
      .on(/pnpm"? --version/, { stdout: '10.2.0\n' })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    // 下载脚本：按 uname 选 linux-x64，解压到临时目录后原子 mv 到 node/
    const download = shell.commands.find((c) => /nodejs\.org\/dist/.test(c)) ?? ''
    expect(download).toContain('linux-x64')
    expect(download).toContain('$HOME/.dsh/dsh-workspace')
    expect(download).toContain('mv "$dir" "$root/node"')
    // pnpm 用隔离 npm 装进 PNPM_HOME
    const pnpm = shell.commands.find((c) => /npm install -g --prefix/.test(c)) ?? ''
    expect(pnpm).toContain('$PNPM_HOME')
    expect(pnpm).toContain('PNPM_HOME="$root/pnpm"') // runtime 环境注入
  })

  it('aarch64 主机下载 linux-arm64', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' })
      .on(/uname -m/, { stdout: 'aarch64\n' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    expect(shell.commands.find((c) => /nodejs\.org\/dist/.test(c))).toContain('linux-arm64')
  })

  it('架构无法识别时明确报错，不盲装', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' })
      .on(/uname -m/, { stdout: 'riscv64\n' })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    await expect(bootstrapper.ensure()).rejects.toThrow(/无法识别远端 CPU 架构/)
    expect(shell.ran(/nodejs\.org\/dist/)).toBe(false)
  })

  it('隔离运行时版本过低时重新安装', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:v20.11.0\nNPM:ok\nPNPM:ok' })
      .on(/uname -m/, { stdout: 'x86_64' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    expect(shell.ran(/nodejs\.org\/dist/)).toBe(true)
  })

  it('安装命令与插件同步都走隔离运行时的 PATH 与 prefix', async () => {
    // dsh 的 --version：装之前查不到，装之后才有。用计数器模拟，避免 getter 自引用。
    let dshInstalled = false
    const shell: FakeShell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: 'NODE:missing\nNPM:missing\nPNPM:missing' })
      .on(/uname -m/, { stdout: 'x86_64' })
      .on(/nodejs\.org\/dist/, { stdout: 'v24.9.0\n' })
      .on(/npm install -g --prefix/, { stdout: 'added 1 package' })
      .on(/npm install -g @deepseek-ai\/dsh/, { stdout: 'added 1 package' })
      .on(/--version/, { stdout: '', code: 127 })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    // 安装命令执行后，后续 --version 才返回版本。
    const run = shell.run.bind(shell)
    shell.run = async (command: string): Promise<ShellResult> => {
      const result = await run(command)
      if (/npm install -g @deepseek-ai\/dsh/.test(command)) dshInstalled = true
      if (dshInstalled && /--version/.test(command)) {
        return { ...result, stdout: '0.2.2', code: 0 }
      }
      return result
    }
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    const install = shell.commands.find((c) => /npm install -g @deepseek-ai\/dsh/.test(c)) ?? ''
    expect(install).toContain('NPM_CONFIG_PREFIX')
    expect(install).toContain('$DSHWS_RUNTIME_ROOT/node/bin')
    // dsh 的版本查询 / 启动都用隔离 prefix 里的绝对路径，不依赖 PATH 里的裸 dsh
    expect(shell.ran(/\$HOME\/\.dsh\/dsh-workspace\/npm\/bin\/dsh/)).toBe(true)
    // 拉起守护进程时也带隔离 PATH；且显式 NO_PROXY，避免回环请求被代理绕出去
    const launch = shell.commands.find((c) => /nohup .*node -e/.test(c)) ?? ''
    // 隔离运行时的 node 起启动器（不再是 `dsh web | 过滤器` 的 shell 管道）
    expect(launch).toContain('$HOME/.dsh/dsh-workspace/node/bin/node -e')
    // 启动器脚本走 Base64，命令行里不再出现裸引号 / 裸 $ —— SSH 多层转义再也拆不坏它
    expect(launch).toContain('eval(Buffer.from(')
    expect(launch).toContain('base64')
    expect(launch).toContain('launcher.err')
    expect(launch).toMatch(/NO_PROXY="?127\.0\.0\.1,localhost/)
  })

  it('dsh 缺失时自动安装并校验版本', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      // 第一次查版本失败，安装后再查成功
      .on(/--version/, { stdout: '', code: 127 })
      .on(/npm install -g/, { stdout: 'added 1 package' })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    // 安装后仍查不到版本 → 明确失败
    await expect(bootstrapper.ensure()).rejects.toThrow(/安装命令返回成功/)
    expect(shell.ran(/npm install -g @deepseek-ai\/dsh/)).toBe(true)
  })

  it('已安装时跳过安装，并复用健康进程', async () => {
    const state = { pid: 777, port: 23456, token: 'tok', offloadToken: 'off', startedAt: 'x', hostKey: 'root@h:22' }
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { stdout: serializeState(state) })
      .on(/kill -0 777/, { stdout: 'Ssl\nnode /usr/bin/dsh web --no-open' })
      .on(/\/dev\/tcp\/127\.0\.0\.1\/23456/, { stdout: 'OPEN' })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    const result = await bootstrapper.ensure()
    expect(result).toMatchObject({ remotePort: 23456, token: 'tok', pid: 777, reused: true })
    expect(shell.ran(/npm install/)).toBe(false)
    expect(shell.ran(/nohup \.\*node -e/)).toBe(false)
  })

  it('残留状态（僵尸进程）触发重新拉起并写状态文件', async () => {
    const stale = { pid: 777, port: 23456, token: 'old', startedAt: 'x', hostKey: 'root@h:22' }
    let logRead = 0
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { stdout: serializeState(stale) })
      .on(/kill -0 777/, { stdout: 'Z\n[dsh] <defunct>' })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat "?\$HOME\/\.dsh\/remote-server\.log/, {
        get stdout() {
          logRead += 1
          return logRead >= 1 ? 'dsh web: http://127.0.0.1:31234/?token=newtok' : ''
        }
      })
      .on(/pgrep -f/, { stdout: '888' })
      .on(/nohup .*node -e/, { stdout: 'PID=888' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined,
      randomToken: () => 'offloadtok'
    })
    const result = await bootstrapper.ensure()
    expect(result.reused).toBe(false)
    expect(result.remotePort).toBe(31234)
    expect(result.token).toBe('newtok')
    // 启动命令里传的是参数数组（web / --no-open … 各自一个 argv），引号包裹后可能是单引号
    expect(shell.ran(/nohup .*node -e/)).toBe(true)
    expect(shell.ran(/--no-open/)).toBe(true)
    // 状态文件被原子写入，且带 offload token
    expect(shell.ran(/base64 -d > .*remote-server\.json\.tmp/)).toBe(true)
  })

  it('启动超时把最后 30 行日志抛给前端', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'NO' })
      .on(/mkdir .*lock\.d/, { stdout: 'LOCKED' })
      // 真正的日志读取是 readFileCommand（`base64 -d` 解码），tail 只用于启动失败诊断。
      .on(/launcher\.err|nohup .*node -e/, { stdout: 'Error: EADDRINUSE\nstack...' })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/nohup .*node -e/, { stdout: 'PID=1' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined,
      launchTimeoutMs: 0,
      now: () => 0
    })
    const error = await bootstrapper.ensure().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BootstrapError)
    expect((error as BootstrapError).detail).toContain('EADDRINUSE')
  })

  it('无 flock 时降级为 mkdir 原子目录锁，并在结束后清理', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'NO' })
      .on(/mkdir .*remote-server\.lock\.d/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=t' })
      .on(/pgrep -f/, { stdout: '5' })
      .on(/nohup .*node -e/, { stdout: 'PID=5' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    await bootstrapper.ensure()
    expect(shell.ran(/mkdir .*remote-server\.lock\.d/)).toBe(true)
    expect(shell.ran(/rm -rf .*remote-server\.lock\.d/)).toBe(true)
  })

  it('逐个安装插件：一个 404 不影响其余，成功数与失败原因都记录', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
      // 只有 bad 包在 registry 上不存在
      .on(/'bad-plugin@\^9\.0\.0'/,  { code: 1, stderr: 'ERR_PNPM_FETCH_404  bad-plugin is not in the npm registry' })
      .on(/'good-plugin@github:o\/r'/,  { stdout: 'added' })
      .on(/'other-plugin@\^1\.0\.0'/,  { stdout: 'added' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: { ...baseConfig, autoSyncPlugins: true },
      shell,
      sleep: async () => undefined,
      pluginSync: {
        async packages() {
          return ['bad-plugin', 'good-plugin', 'other-plugin']
        },
        async specs() {
          return [
            { name: 'bad-plugin', target: 'bad-plugin@^9.0.0', local: false },
            { name: 'good-plugin', target: 'good-plugin@github:o/r', local: false },
            { name: 'other-plugin', target: 'other-plugin@^1.0.0', local: false },
            { name: 'local-plugin', target: 'local-plugin@link:E:/x', local: true }
          ]
        },
        async files() {
          return []
        }
      }
    })
    const result = await bootstrapper.ensure()
    // 逐条命令：不能拼成一条 pnpm add
    const adds = shell.commands.filter((c) => /plugin --profile web add/.test(c))
    expect(adds).toHaveLength(3)
    expect(adds.some((c) => c.includes('bad-plugin') && c.includes('good-plugin'))).toBe(false)
    // 原始 spec 完整透传（github: 不能被剥成裸包名）
    expect(adds.some((c) => c.includes("'good-plugin@github:o/r'"))).toBe(true)
    expect(result.plugins).toMatchObject({
      installed: ['good-plugin', 'other-plugin'],
      skipped: ['local-plugin']
    })
    expect(result.plugins?.failed).toHaveLength(1)
    expect(result.plugins?.failed[0]?.name).toBe('bad-plugin')
    expect(result.plugins?.failed[0]?.reason).toContain('404')
  })

  it('插件同步后若远端实例在跑，自动重启使其加载新插件', async () => {
    const state = { pid: 5, port: 23456, token: 't', startedAt: 'x', hostKey: 'root@h:22' }
    // 前两次读状态文件还能读到（探测存活 + stop 取 pid），stop 之后就没了 —— 于是必须重新拉起。
    let reads = 0
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/cat .*remote-server\.json/, () => {
        reads += 1
        return reads <= 2 ? { stdout: serializeState(state) } : { code: 1 }
      })
      .on(/kill -0 5/, { stdout: 'S\nnode dsh web' })
      .on(/\/dev\/tcp/, { stdout: 'OPEN' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/add 'good-plugin@\^1\.0\.0'/, { stdout: 'added' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: { ...baseConfig, autoSyncPlugins: true },
      shell,
      sleep: async () => undefined,
      // 用户点「立即同步插件」时服务层就是带 skipReuse 调用的：远端实例活着也要走同步。
      skipReuse: true,
      pluginSync: {
        async packages() {
          return ['good-plugin']
        },
        async specs() {
          return [{ name: 'good-plugin', target: 'good-plugin@^1.0.0', local: false }]
        },
        async files() {
          return []
        }
      }
    })
    await bootstrapper.ensure()
    // 先停（kill 进程组）再重新拉起
    expect(shell.ran(/kill -TERM -- -5/)).toBe(true)
    expect(shell.ran(/nohup .*node -e/)).toBe(true)
  })

  it('同步登录凭据与模型配置：合并写入远端，且日志里不出现密钥值', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/cat .*\.credentials\.yaml/, { stdout: 'version: 1\nrecords:\nrefs:\n  REMOTE_KEY: sk-remote\n' })
      .on(/cat .*cordis\.patch\.yml/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const steps: string[] = []
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined,
      profileSync: {
        async credentials() {
          return 'version: 1\nrecords:\nrefs:\n  LOCAL_KEY: sk-local-secret\n'
        },
        async patch() {
          return '- id: llm-pi-ai\n  config:\n    providers:\n      tianxun: {}\n'
        }
      }
    })
    const result = await bootstrapper.ensure(steps)
    expect(result.profile?.credentials).toContain('LOCAL_KEY')
    expect(result.profile?.patchIds).toContain('llm-pi-ai')
    // 写入命令存在，且内容里同时有本地与远端独有项（base64 编码后比较长度即可确认合并过）
    const writes = shell.commands.filter((c) => /\.credentials\.yaml/.test(c) && /base64 -d/.test(c))
    expect(writes.length).toBe(1)
    const decoded = Buffer.from(/([A-Za-z0-9+/=]{40,})/.exec(writes[0] ?? '')?.[1] ?? '', 'base64').toString('utf8')
    expect(decoded).toContain('sk-local-secret')
    expect(decoded).toContain('REMOTE_KEY')
    // 关键：任何一步的日志文案都不能带出密钥
    const logged = steps.join('\n')
    expect(logged).not.toContain('sk-local-secret')
    expect(logged).not.toContain('sk-remote')
    expect(logged).toContain('已同步登录凭据')
  })

  it('注册远端工作区：写入 initialized=true 并把本次目录设为默认', async () => {
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { code: 1 })
      .on(/cat .*storages\/workspace\.json/, { code: 1 })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:23456/?token=tok' })
      .on(/pgrep -f/, { stdout: '42' })
      .on(/nohup .*node -e/, { stdout: 'PID=42' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined,
      workspaceRegistration: { paths: ['/root/test', '/root/other'], defaultPath: '/root/test' }
    })
    const result = await bootstrapper.ensure()
    expect(result.workspace?.registered.map((item) => item.path)).toEqual(['/root/test', '/root/other'])
    expect(result.workspace?.defaultPath).toBe('/root/test')
    const write = shell.commands.find((c) => /storages\/workspace\.json/.test(c) && /base64 -d/.test(c)) ?? ''
    const decoded = Buffer.from(/([A-Za-z0-9+/=]{40,})/.exec(write)?.[1] ?? '', 'base64').toString('utf8')
    const parsed = JSON.parse(decoded) as {
      global: { initialized: boolean; workspaceIds: string[]; defaultWorkspaceId: string }
      tables: { workspaces: Record<string, { path: string }> }
    }
    expect(parsed.global.initialized).toBe(true)
    expect(parsed.global.workspaceIds).toHaveLength(2)
    expect(parsed.tables.workspaces[parsed.global.defaultWorkspaceId]?.path).toBe('/root/test')
  })

  it('已有健康实例时走快路径：跳过安装与加锁，直接复用', async () => {
    const state = { pid: 5, port: 23456, token: 't', offloadToken: 'off', startedAt: 'x', hostKey: 'root@h:22' }
    const shell = new FakeShell()
      .on(/cat .*remote-server\.json/, { stdout: serializeState(state) })
      .on(/kill -0 5/, { stdout: 'S\nnode dsh web' })
      .on(/\/dev\/tcp/, { stdout: 'OPEN' })
    const progress: Array<{ progress: number; stage: string }> = []
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      onProgress: (p) => progress.push({ progress: p.progress, stage: p.stage })
    })
    const result = await bootstrapper.ensure()
    expect(result).toMatchObject({ remotePort: 23456, token: 't', reused: true })
    // 安装阶段全跳过：不探运行时、不查 dsh、不加锁
    expect(shell.ran(/DSHWS_RUNTIME_PROBE/)).toBe(false)
    expect(shell.ran(/--version/)).toBe(false)
    expect(shell.ran(/flock -n|mkdir .*lock\.d/)).toBe(false)
    expect(progress).toContainEqual({ progress: 80, stage: 'reuse' })
  })

  it('状态文件属于别的主机时忽略并重新引导', async () => {
    const foreign = { pid: 9, port: 23456, token: 't', startedAt: 'x', hostKey: 'other@host:22' }
    const shell = new FakeShell()
      .on(/DSHWS_RUNTIME_PROBE/, { stdout: RUNTIME_OK })
      .on(/--version/, { stdout: '0.2.2' })
      .on(/command -v flock/, { stdout: 'YES' })
      .on(/flock -n/, { stdout: 'LOCKED' })
      .on(/cat .*remote-server\.json/, { stdout: serializeState(foreign) })
      .on(/\/dev\/tcp/, { stdout: 'CLOSED' })
      .on(/cat .*remote-server\.log/, { stdout: 'dsh web: http://127.0.0.1:29001/?token=fresh' })
      .on(/pgrep -f/, { stdout: '10' })
      .on(/nohup .*node -e/, { stdout: 'PID=10' })
    const bootstrapper = new RemoteServerBootstrapper({
      hostKey: 'root@h:22',
      config: baseConfig,
      shell,
      sleep: async () => undefined
    })
    const result = await bootstrapper.ensure()
    expect(result.reused).toBe(false)
    expect(result.token).toBe('fresh')
  })

  it('stop 杀整个进程组并删状态文件；logs 返回尾部', async () => {
    const state = { pid: 55, port: 23456, token: 't', startedAt: 'x', hostKey: 'root@h:22' }
    const shell = new FakeShell()
      .on(/cat .*remote-server\.json/, { stdout: serializeState(state) })
      .on(/tail -n/, { stdout: 'PATH=~/.dsh/remote-server.log\nline1\nline2\n\n--META--\nMTIME=2026-12-09 00:01:02\nPID=55' })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    await bootstrapper.stop()
    expect(shell.ran(/kill -TERM -- -55/)).toBe(true)
    expect(shell.ran(/rm -f .*remote-server\.json/)).toBe(true)
    // logs() 只返回正文：元信息行不能漏进面板。
    expect(await bootstrapper.logs(10)).toBe('line1\nline2')
  })

  it('logsWithInfo 带回路径、进程状态、PID 与最后写入时间', async () => {
    const shell = new FakeShell().on(/tail -n/, {
      stdout: 'PATH=~/.dsh/remote-server.log\ndsh web: http://127.0.0.1:3100/?token=abc\n\n--META--\nMTIME=2026-12-09 00:01:02\nPID=4242'
    })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    const info = await bootstrapper.logsWithInfo(50)
    expect(info.path).toBe('~/.dsh/remote-server.log')
    expect(info.running).toBe(true)
    expect(info.pid).toBe(4242)
    expect(info.updatedAt).toBe('2026-12-09 00:01:02')
    expect(info.text).toBe('dsh web: http://127.0.0.1:3100/?token=abc')
    // 行数上限必须夹住（避免一次拉几万行把前端卡死）。
    expect(shell.ran(/tail -n 50 /)).toBe(true)
    expect((await bootstrapper.logsWithInfo(99_999)).text).toContain('token=abc')
    expect(shell.ran(/tail -n 2000 /)).toBe(true)
  })

  it('进程不在时 logsWithInfo 报 running=false，且不塞未定义的 pid', async () => {
    const shell = new FakeShell().on(/tail -n/, { stdout: 'PATH=~/.dsh/remote-server.log\n\n--META--\nPID=' })
    const bootstrapper = new RemoteServerBootstrapper({ hostKey: 'root@h:22', config: baseConfig, shell })
    const info = await bootstrapper.logsWithInfo(10)
    expect(info.running).toBe(false)
    expect(info.pid).toBeUndefined()
    expect(info.updatedAt).toBeUndefined()
  })
})

describe('插件清单同步', () => {
  const profile = {
    dependencies: {
      [SELF_PACKAGE]: 'link:E:/GitHub/dsh-workspace',
      'dsh-code-index': '^0.14.1',
      'dsh-code-graph-plugin': 'github:hoyyang/dsh-code-graph',
      '@deepseek-ai/dsh-base': '0.2.0',
      '@scope/private-plugin': 'git+https://git.example.com/private-plugin.git',
      'local-only': 'link:C:/work/local-only'
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-code-index'] } }
  }

  it('排除自身、内置 bundle 与 link:/file: 本地路径，去重排序', () => {
    expect(collectPluginPackages(profile)).toEqual([
      '@scope/private-plugin',
      'dsh-code-graph-plugin',
      'dsh-code-index'
    ])
  })

  it('安装目标保留完整 spec（scoped 名 + github: / git+https: 不丢）', () => {
    const specs = collectPluginSpecs(profile)
    const byName = new Map(specs.map((entry) => [entry.name, entry]))
    // scoped 包名不能被剥掉 @scope/
    expect(byName.get('@scope/private-plugin')?.target).toBe(
      '@scope/private-plugin@git+https://git.example.com/private-plugin.git'
    )
    expect(byName.get('dsh-code-graph-plugin')?.target).toBe(
      'dsh-code-graph-plugin@github:hoyyang/dsh-code-graph'
    )
    expect(byName.get('dsh-code-index')?.target).toBe('dsh-code-index@^0.14.1')
    // 指向本机盘符的标成 local，由引导器跳过并提示
    expect(byName.get('local-only')?.local).toBe(true)
    expect(collectPluginPackages(profile)).not.toContain('local-only')
  })

  it('profile 缺失时返回空表（远端引导继续，不阻断）', () => {
    expect(collectPluginPackages(undefined)).toEqual([])
    expect(collectPluginSpecs(undefined)).toEqual([])
  })

  it('PluginSyncSource 从磁盘读取（临时目录）', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const dir = mkdtempSync(path.join(tmpdir(), 'dshws-sync-'))
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify(profile), 'utf8')
      writeFileSync(
        path.join(dir, 'cordis.yml'),
        ['plugins:', '  codeIndex:', '    cacheDir: C:\\Users\\26249\\.dsh\\cache', '    enabled: true'].join('\n'),
        'utf8'
      )
      const source = createPluginSyncSource({ profileDir: dir })
      expect(await source.packages()).toEqual([
        '@scope/private-plugin',
        'dsh-code-graph-plugin',
        'dsh-code-index'
      ])
      // specs 带上原始 spec，供引导器逐包安装
      const specs = await source.specs?.()
      expect(specs?.find((entry) => entry.name === 'dsh-code-index')?.target).toBe('dsh-code-index@^0.14.1')
      const files = await source.files()
      expect(files).toHaveLength(1)
      expect(files[0]?.path).toContain('$HOME/.dsh/profiles/web/cordis.yml')
      // 含 Windows 盘符的那一行被剔除，其余保留
      expect(files[0]?.content).not.toContain('C:\\Users')
      expect(files[0]?.content).toContain('enabled: true')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
