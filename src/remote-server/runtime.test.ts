/*
 * @Description: 隔离运行时的纯函数测试（架构映射、探针解析、路径与环境）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/runtime.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  installNodeScript,
  installPnpmScript,
  nodeArchOf,
  nodeDownloadUrl,
  nodeTarballName,
  parseRuntimeProbe,
  RUNTIME_NODE_DIR,
  RUNTIME_NPM_CACHE,
  RUNTIME_NPM_DIR,
  RUNTIME_PNPM_HOME,
  runtimeEnv,
  runtimeProbeCommand
} from './runtime.js'

describe('隔离运行时', () => {
  it('目录全部落在 $HOME/.dsh/dsh-workspace 下', () => {
    for (const dir of [RUNTIME_NODE_DIR, RUNTIME_NPM_DIR, RUNTIME_NPM_CACHE, RUNTIME_PNPM_HOME]) {
      expect(dir.startsWith('$HOME/.dsh/dsh-workspace/')).toBe(true)
    }
  })

  it('uname -m 映射到 Node 官方架构标识', () => {
    expect(nodeArchOf('x86_64')).toBe('x64')
    expect(nodeArchOf('amd64\n')).toBe('x64')
    expect(nodeArchOf('aarch64')).toBe('arm64')
    expect(nodeArchOf('arm64')).toBe('arm64')
    // 认不出来就不装（不瞎猜）
    expect(nodeArchOf('riscv64')).toBeUndefined()
    expect(nodeArchOf('')).toBeUndefined()
  })

  it('下载地址指向 latest-v24.x', () => {
    expect(nodeTarballName('x64', 'v24.9.0')).toBe('node-v24.9.0-linux-x64.tar.gz')
    expect(nodeDownloadUrl('arm64', 'v24.9.0')).toBe(
      'https://nodejs.org/dist/latest-v24.x/node-v24.9.0-linux-arm64.tar.gz'
    )
  })

  it('环境变量把 node/npm/pnpm 注入 PATH 最前，并隔离 prefix / cache', () => {
    const env = runtimeEnv()
    expect(env).toContain('NPM_CONFIG_PREFIX="$DSHWS_RUNTIME_ROOT/npm"')
    expect(env).toContain('NPM_CONFIG_CACHE="$DSHWS_RUNTIME_ROOT/.npm-cache"')
    expect(env).toContain('PNPM_HOME="$DSHWS_RUNTIME_ROOT/pnpm"')
    // node/bin 必须排在 PATH 最前面：否则系统 node 会先命中
    expect(env).toMatch(/PATH="\$DSHWS_RUNTIME_ROOT\/node\/bin:/)
    // 不能碰远端 dotfile
    expect(env).not.toContain('.bashrc')
    expect(env).not.toContain('.profile')
  })

  it('PATH 必须包含 pnpm/bin —— 否则 dsh plugin add 会 spawn pnpm ENOENT', () => {
    const env = runtimeEnv()
    // pnpm 实际装在 PNPM_HOME/bin/pnpm；dsh 内部是 spawn('pnpm')，只认 PATH。
    expect(env).toContain('$DSHWS_RUNTIME_ROOT/pnpm/bin')
    // PNPM_HOME 根目录也前置，兼容 pnpm 自己往根目录放 shim 的布局。
    expect(env).toContain('$DSHWS_RUNTIME_ROOT/pnpm:')
    const pathPart = /PATH="([^"]+)"/.exec(env)?.[1] ?? ''
    const segments = pathPart.split(':')
    expect(segments).toContain('$DSHWS_RUNTIME_ROOT/pnpm/bin')
    expect(segments).toContain('$DSHWS_RUNTIME_ROOT/pnpm')
    // node/bin 仍然是第一个（隔离运行时优先于一切系统目录）
    expect(segments[0]).toBe('$DSHWS_RUNTIME_ROOT/node/bin')
  })

  it('探针注入 runtimeEnv 的 PATH 后再校验 pnpm --version', () => {
    const probe = runtimeProbeCommand()
    // 探针自己也要带 PATH：否则「文件存在但跑不起来」会被误判为就绪
    expect(probe).toContain('$DSHWS_RUNTIME_ROOT/pnpm/bin')
    expect(probe).toContain('pnpm --version')
    expect(probe).toContain('command -v pnpm')
  })

  it('探针只认隔离路径，绝不探测系统 node', () => {
    const probe = runtimeProbeCommand()
    // 探针里所有路径都由 DSHWS_RUNTIME_ROOT 展开（同一个 $HOME/.dsh/dsh-workspace 前缀）
    expect(probe).toContain('$DSHWS_RUNTIME_ROOT/node/bin/node')
    expect(probe).toContain('$DSHWS_RUNTIME_ROOT/pnpm/bin/pnpm')
    expect(probe).toContain('export DSHWS_RUNTIME_ROOT="$HOME/.dsh/dsh-workspace"')
    // 不能出现裸 node / which node 这种依赖 PATH 的探测
    expect(probe).not.toMatch(/(^|\s)node -v/)
    expect(probe).not.toContain('which node')
  })

  it('探针输出解析（三种状态）', () => {
    expect(parseRuntimeProbe('NODE:v24.9.0\nNPM:ok\nPNPM:ok')).toEqual({
      nodeVersion: 'v24.9.0',
      nodePresent: true,
      npmPresent: true,
      pnpmPresent: true
    })
    expect(parseRuntimeProbe('NODE:missing\nNPM:missing\nPNPM:missing')).toEqual({
      nodeVersion: undefined,
      nodePresent: false,
      npmPresent: false,
      pnpmPresent: false
    })
    // node 在但 pnpm 缺：仍需装 pnpm
    const partial = parseRuntimeProbe('NODE:v24.9.0\nNPM:ok\nPNPM:missing')
    expect(partial.pnpmPresent).toBe(false)
    // 空输出 = 全缺
    expect(parseRuntimeProbe('')).toMatchObject({ nodePresent: false, npmPresent: false, pnpmPresent: false })
  })

  it('安装脚本先解压到临时目录再原子 mv，失败不留残缺 node/', () => {
    const script = installNodeScript('x64')
    expect(script).toContain('linux-x64')
    expect(script).toContain('mv "$dir" "$root/node"')
    // 中断只污染 tmp（trap 清理），不会写出半截 node
    expect(script).toContain(`trap 'rm -rf "$tmp"' EXIT`)
    expect(script).toContain('node.old')
    // 没有 curl 时用 wget，两者都没有就明确失败
    expect(script).toContain('NO_DOWNLOADER')
  })

  it('pnpm 用隔离 npm 装进 PNPM_HOME', () => {
    const script = installPnpmScript()
    expect(script).toContain('npm install -g --prefix "$PNPM_HOME" pnpm')
    expect(script).toContain('NPM_CONFIG_PREFIX="$root/npm"')
    expect(script).toContain('PNPM_HOME="$root/pnpm"')
  })
})
