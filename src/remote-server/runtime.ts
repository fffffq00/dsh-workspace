/*
 * @Description: 远端隔离运行时（自带的 Node + npm + pnpm），完全不依赖系统 / Conda / nvm
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/runtime.ts
 *
 * 为什么自带一套 Node：
 * 远端常是共享 GPU 机器或精简容器，系统 node 可能是 14/16，Conda 环境里又各有一份，
 * nvm 的版本随用户切换而变。引导器一旦依赖它们，就会出现「今天能装、明天 PATH 一变就挂」。
 * 所以这里在 `$HOME/.dsh/dsh-workspace/` 下维护一份自包含运行时：
 *
 *   node/            Node 官方 linux-x64 / linux-arm64 发行版（bin/node、bin/npm、bin/npx）
 *   npm/             NPM_CONFIG_PREFIX：全局包装在这里，bin 在 npm/bin
 *   .npm-cache/      NPM_CONFIG_CACHE：缓存不落到用户共享目录
 *   pnpm/            PNPM_HOME：pnpm 本体与它装的全局包
 *   tmp/             下载解压的临时目录（原子 rename 之前的中转站）
 *
 * 这些路径全部用远端 `$HOME` 展开，本地不做任何假设。
 */

/** 运行时根目录（远端，含 `$HOME`，由远端 shell 展开）。 */
export const RUNTIME_ROOT = '$HOME/.dsh/dsh-workspace'
export const RUNTIME_NODE_DIR = `${RUNTIME_ROOT}/node`
export const RUNTIME_NPM_DIR = `${RUNTIME_ROOT}/npm`
export const RUNTIME_NPM_CACHE = `${RUNTIME_ROOT}/.npm-cache`
export const RUNTIME_PNPM_HOME = `${RUNTIME_ROOT}/pnpm`
export const RUNTIME_TMP_DIR = `${RUNTIME_ROOT}/tmp`

/** 隔离运行时的可执行文件路径（远端，含 `$HOME`）。 */
export const RUNTIME_NODE_BIN = `${RUNTIME_NODE_DIR}/bin/node`
export const RUNTIME_NPM_BIN = `${RUNTIME_NODE_DIR}/bin/npm`
export const RUNTIME_NPX_BIN = `${RUNTIME_NODE_DIR}/bin/npx`
export const RUNTIME_PNPM_BIN = `${RUNTIME_PNPM_HOME}/bin/pnpm`

/** Node 官方发行版的下载源（只取 latest-v24.x，避免硬编码具体小版本）。 */
export const NODE_DIST_BASE = 'https://nodejs.org/dist/latest-v24.x'

/**
 * 运行时环境变量（POSIX shell，export 形式）。
 *
 * 顺序很重要：`node/bin` 与 `npm/bin` 必须排在 PATH 最前，
 * 这样 `npm install -g` 装出来的 `dsh` 也在隔离 prefix 里，而不是写进系统目录。
 *
 * `pnpm/bin` 也必须进 PATH：`dsh plugin add` 内部是调 pnpm 的（不是 node 的 require），
 * 少了这一段就会在远端报 `spawn pnpm ENOENT` —— 而 pnpm 明明已经装在
 * `$HOME/.dsh/dsh-workspace/pnpm/bin/pnpm` 了。`pnpm` 本身（不带 /bin）也一并前置，
 * 兼容 pnpm 自己往 `PNPM_HOME` 根目录放 shim 的布局。
 */
export function runtimeEnv(): string {
  return [
    `export DSHWS_RUNTIME_ROOT="$HOME/.dsh/dsh-workspace"`,
    `export NPM_CONFIG_PREFIX="$DSHWS_RUNTIME_ROOT/npm"`,
    `export NPM_CONFIG_CACHE="$DSHWS_RUNTIME_ROOT/.npm-cache"`,
    `export NPM_CONFIG_UPDATE_NOTIFIER=false`,
    `export NPM_CONFIG_FUND=false`,
    `export PNPM_HOME="$DSHWS_RUNTIME_ROOT/pnpm"`,
    `export PATH="$DSHWS_RUNTIME_ROOT/node/bin:$DSHWS_RUNTIME_ROOT/npm/bin:$DSHWS_RUNTIME_ROOT/pnpm/bin:$DSHWS_RUNTIME_ROOT/pnpm:$PATH"`
  ].join('; ')
}

/**
 * pnpm 的 store 目录（远端，含 `$HOME`）。
 *
 * 必须显式指定：pnpm 默认把 store 放在 XDG 目录 `~/.local/share/pnpm/store/v11`，
 * 而 profile 的 node_modules 是由隔离运行时那棵树装出来的
 * （`~/.dsh/dsh-workspace/pnpm/store/v11`）。两者不一致时 `pnpm add` 直接报
 * `ERR_PNPM_UNEXPECTED_STORE` 并拒绝执行 —— 插件永远装不上，用户只看到「同步失败」。
 *
 * 注意：`npm_config_store_dir` 环境变量与 `.npmrc` 的 `store-dir` 都**不能**改变
 * pnpm 的 store 解析（实测 `pnpm store path` 仍是默认值），只有 CLI 参数
 * `--config.store-dir=<dir>` 生效。所以这里导出的是**参数**而不是环境变量。
 */
export const RUNTIME_PNPM_STORE = `${RUNTIME_PNPM_HOME}/store`

/**
 * 传给 pnpm 的 store 参数（拼在 `dsh plugin add` 之后，dsh 会原样转发给 pnpm）。
 *
 * `v11` 由 pnpm 自己追加；这里给到 `store` 一级即可，两种写法实测等价。
 */
export function pnpmStoreArgs(): string {
  return `--config.store-dir=${RUNTIME_PNPM_STORE}`
}

/**
 * 允许执行安装脚本的依赖。
 *
 * pnpm 12 默认拒绝执行任何依赖的 install 脚本，并在结束时以
 * `ERR_PNPM_IGNORED_BUILDS` 让整条命令失败 —— 于是「包其实已经装好、
 * 却因为两个原生依赖的构建脚本被拦下而报失败」。本插件的 ssh2 依赖
 * （cpu-features / ssh2）需要编译可选原生绑定，必须放行。
 */
export const PNPM_ALLOWED_BUILDS: readonly string[] = ['ssh2', 'cpu-features']

/** 把允许构建的依赖拼成 pnpm 参数。 */
export function pnpmBuildArgs(): string {
  return PNPM_ALLOWED_BUILDS.map((name) => `--allow-build=${name}`).join(' ')
}

/**
 * `dsh plugin add` 需要的全部 pnpm 参数（store + 构建许可）。
 * 供 workspace-install 与插件同步共用，避免两处各写一份、慢慢漂移。
 */
export function pnpmPluginArgs(): string {
  return `${pnpmStoreArgs()} ${pnpmBuildArgs()}`
}

/** 只用于「找系统工具」的 PATH（安装 Node 之前、下载解压阶段用）。 */
export function systemPathEnv(): string {
  return 'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"'
}

/** 把隔离运行时环境注入一段脚本（不带代理）。 */
export function withRuntime(script: string): string {
  return `${runtimeEnv()}; ${script}`
}

/**
 * 根据 `uname -m` 的输出判断 Node 官方发行版的架构标识。
 * 认不出来时返回 undefined（调用方给出可读错误，而不是瞎猜一个装上去）。
 */
export function nodeArchOf(uname: string): 'x64' | 'arm64' | undefined {
  const text = uname.trim().toLowerCase()
  if (text === '') return undefined
  // uname -m 的常见取值：x86_64 / amd64 / aarch64 / arm64 / armv7l
  if (text === 'x86_64' || text === 'amd64' || text === 'x64') return 'x64'
  if (text === 'aarch64' || text === 'arm64') return 'arm64'
  return undefined
}

/** Node 发行版 tarball 的文件名（version 形如 `v24.9.0`）。 */
export function nodeTarballName(arch: 'x64' | 'arm64', version: string): string {
  return `node-${version}-linux-${arch}.tar.gz`
}

/** 下载 URL。 */
export function nodeDownloadUrl(arch: 'x64' | 'arm64', version: string): string {
  return `${NODE_DIST_BASE}/${nodeTarballName(arch, version)}`
}

/**
 * 远端探针：隔离运行时是否已就绪（node + npm + pnpm 三者都在且可执行）。
 *
 * 探针自己也注入 runtimeEnv 的 PATH 再校验 —— 只用 `-x "$p"` 判断文件存在是不够的：
 * pnpm 的 shim 是个 `#!/usr/bin/env node` 脚本，`node` 不在 PATH 上时它照样存在但跑不起来。
 * 这里直接用 PATH 跑一次 `pnpm --version`，和真正调 `dsh plugin add` 时的条件完全一致。
 */
export function runtimeProbeCommand(): string {
  return [
    runtimeEnv(),
    `# DSHWS_RUNTIME_PROBE`,
    `n="$DSHWS_RUNTIME_ROOT/node/bin/node"`,
    `m="$DSHWS_RUNTIME_ROOT/npm/bin/npm"`,
    `p="$DSHWS_RUNTIME_ROOT/pnpm/bin/pnpm"`,
    `if [ -x "$n" ]; then echo "NODE:$("$n" -v 2>/dev/null)"; else echo "NODE:missing"; fi`,
    `if [ -x "$m" ] && "$m" --version >/dev/null 2>&1; then echo "NPM:ok"; else echo "NPM:missing"; fi`,
    // 走 PATH（而不是绝对路径）验证：这正是 dsh plugin add 调 pnpm 的方式。
    `if command -v pnpm >/dev/null 2>&1 && pnpm --version >/dev/null 2>&1; then echo "PNPM:ok"; ` +
      `elif [ -x "$p" ] && "$p" --version >/dev/null 2>&1; then echo "PNPM:ok"; ` +
      `else echo "PNPM:missing"; fi`
  ].join('\n')
}

export interface RuntimeProbe {
  nodeVersion: string | undefined
  nodePresent: boolean
  npmPresent: boolean
  pnpmPresent: boolean
}

/**
 * 只看二进制的轻量探测：node 与 dsh 能否执行。
 *
 * 与 `runtimeProbeCommand` 的区别：
 * - **不跑** `npm --version` / `pnpm --version`（各自要起一个 node 进程，慢且偶发超时，
 *   超时就被当成「没装好」→ 每次连接都重新下载）；
 * - 不依赖任何 sentinel / 标记文件，只信「文件可执行 + 退出码 0」。
 *
 * 输出三行：`NODE:<version|missing>`、`DSH:<version|missing>`、`NODEBIN:<path>`。
 */
export function runtimeBinaryProbeCommand(): string {
  return [
    runtimeEnv(),
    `# DSHWS_BINARY_PROBE`,
    `n="$DSHWS_RUNTIME_ROOT/node/bin/node"`,
    // dsh 可能落在两种布局里：`npm install -g --prefix` 的 bin 目录，或本地安装的
    // node_modules/.bin（升级 / 中断后两种都见过）。两个都探，谁先能跑用谁 ——
    // 只探一种会让快速路径永远命中不了，用户看到的就是「每次连接都在下载」。
    `d=""`,
    `for c in "$DSHWS_RUNTIME_ROOT/npm/bin/dsh" "$DSHWS_RUNTIME_ROOT/node_modules/.bin/dsh"; do ` +
      `if [ -x "$c" ] && "$c" --version >/dev/null 2>&1; then d="$c"; break; fi; done`,
    // 用户自定义 dshBin 时以它为准（可能是系统里的 dsh）。
    `[ -n "\${DSHWS_DSH_BIN:-}" ] && d="$DSHWS_DSH_BIN"`,
    `echo "NODEBIN:$n"`,
    `if [ -x "$n" ] && "$n" -v >/dev/null 2>&1; then echo "NODE:$("$n" -v 2>/dev/null)"; else echo "NODE:missing"; fi`,
    `if [ -n "$d" ] && [ -x "$d" ] && "$d" --version >/dev/null 2>&1; then ` +
      `echo "DSH:$("$d" --version 2>/dev/null | head -n 1)"; echo "DSHBIN:$d"; else echo "DSH:missing"; fi`
  ].join('\n')
}

export interface BinaryProbe {
  nodeOk: boolean
  nodeVersion?: string
  dshOk: boolean
  dshVersion?: string
  nodeBin?: string
}

/** 解析 runtimeBinaryProbeCommand 的输出。 */
export function parseBinaryProbe(stdout: string): BinaryProbe {
  const map = new Map<string, string>()
  for (const line of stdout.replace(/\r\n/g, '\n').split('\n')) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    map.set(line.slice(0, index).trim(), line.slice(index + 1).trim())
  }
  const node = map.get('NODE')
  const dsh = map.get('DSH')
  const nodeOk = node !== undefined && node !== '' && node !== 'missing'
  const dshOk = dsh !== undefined && dsh !== '' && dsh !== 'missing'
  const nodeBin = map.get('NODEBIN')
  return {
    nodeOk,
    ...(nodeOk ? { nodeVersion: node } : {}),
    dshOk,
    ...(dshOk ? { dshVersion: dsh } : {}),
    ...(nodeBin === undefined || nodeBin === '' ? {} : { nodeBin })
  }
}

/** 解析 runtimeProbeCommand 的输出。 */
export function parseRuntimeProbe(stdout: string): RuntimeProbe {
  const map = new Map<string, string>()
  for (const line of stdout.replace(/\r\n/g, '\n').split('\n')) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    map.set(line.slice(0, index).trim(), line.slice(index + 1).trim())
  }
  const node = map.get('NODE')
  const present = node !== undefined && node !== 'missing' && node !== ''
  return {
    nodeVersion: present ? node : undefined,
    nodePresent: present,
    npmPresent: map.get('NPM') === 'ok',
    pnpmPresent: map.get('PNPM') === 'ok'
  }
}

/**
 * 安装 Node 到隔离目录的脚本。
 *
 * 三个要点：
 * 1. 下载到 `tmp/` 下的唯一目录，解压完再 `mv` 到 `node`：中断只会留下 tmp 垃圾，
 *    绝不会出现「node 目录存在但 bin/node 是半截」这种最难查的状态。
 * 2. 下载优先 curl，其次 wget；两者都没有就明确报错（比静默失败好排查）。
 * 3. 版本号从官方 `latest-v24.x` 目录列表里解析，避免把 v24.9.0 写死。
 *
 * 代理由调用方用 withProxy 包在这段脚本外层（只作用于下载这一次）。
 */
export function installNodeScript(arch: 'x64' | 'arm64'): string {
  const distUrl = `${NODE_DIST_BASE}/`
  return [
    `set -e`,
    `root="$HOME/.dsh/dsh-workspace"`,
    `mkdir -p "$root/tmp"`,
    `tmp="$root/tmp/node-$$"`,
    `rm -rf "$tmp"; mkdir -p "$tmp"`,
    `trap 'rm -rf "$tmp"' EXIT`,
    `if command -v curl >/dev/null 2>&1; then fetch() { curl -fsSL "$1"; }; dl() { curl -fsSL -o "$2" "$1"; }; ` +
      `elif command -v wget >/dev/null 2>&1; then fetch() { wget -qO- "$1"; }; dl() { wget -qO "$2" "$1"; }; ` +
      `else echo "NO_DOWNLOADER" >&2; exit 12; fi`,
    `file=$(fetch '${distUrl}' | grep -o "node-v24\\.[0-9]*\\.[0-9]*-linux-${arch}\\.tar\\.gz" | head -1)`,
    `if [ -z "$file" ]; then echo "NO_ARTIFACT" >&2; exit 13; fi`,
    `echo "正在下载 $file" >&2`,
    `dl '${distUrl}'"$file" "$tmp/node.tar.gz"`,
    `tar -xzf "$tmp/node.tar.gz" -C "$tmp"`,
    `dir=$(find "$tmp" -maxdepth 1 -type d -name 'node-v*' | head -1)`,
    `if [ ! -x "$dir/bin/node" ]; then echo "BAD_ARCHIVE" >&2; exit 14; fi`,
    `rm -rf "$root/node.old"`,
    `if [ -e "$root/node" ]; then mv "$root/node" "$root/node.old"; fi`,
    `mv "$dir" "$root/node"`,
    `rm -rf "$root/node.old"`,
    `"$root/node/bin/node" -v`
  ].join('\n')
}

/** 用隔离的 npm 装 pnpm 到 PNPM_HOME 的脚本。 */
export function installPnpmScript(): string {
  return [
    `set -e`,
    `root="$HOME/.dsh/dsh-workspace"`,
    `export NPM_CONFIG_PREFIX="$root/npm"`,
    `export NPM_CONFIG_CACHE="$root/.npm-cache"`,
    `export NPM_CONFIG_UPDATE_NOTIFIER=false`,
    `export NPM_CONFIG_FUND=false`,
    // pnpm 本体与它装的全局包都落在 PNPM_HOME，与 npm 的 prefix 分开，互不覆盖。
    `export PNPM_HOME="$root/pnpm"`,
    `export PATH="$root/node/bin:$root/npm/bin:$PATH"`,
    `npm install -g --prefix "$PNPM_HOME" pnpm`,
    `if [ ! -x "$PNPM_HOME/bin/pnpm" ]; then echo "PNPM_MISSING" >&2; exit 15; fi`,
    `"$PNPM_HOME/bin/pnpm" --version`
  ].join('\n')
}
