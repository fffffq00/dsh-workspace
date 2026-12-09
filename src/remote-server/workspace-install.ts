/*
 * @Description: 把本地 dsh-workspace 打包并安装到远端（tarball / git 两种来源）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/workspace-install.ts
 *
 * 本插件尚未发布到公网 npm，所以远端安装它必须走：
 *   - tarball（默认）：本地 `npm pack` 出 .tgz → SFTP 上传到远端 → `dsh plugin --profile web add <file>`
 *   - git：远端能访问仓库时直接 `dsh plugin --profile web add git+https://...`
 *   - npm：仅在明确配置了已发布版本时使用
 *
 * 安装命令必须内联代理（远端常无外网），但绝不能污染远端 dotfile。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { shQuote, ok, withPath, withProxy, type RemoteShell } from './shell.js'
import { withRuntime, pnpmPluginArgs } from './runtime.js'
import { SELF_PACKAGE } from './plugin-sync.js'
import { linkInstallFromTarball, linkedSpec } from './linked-plugins.js'
import type { WorkspaceInstallSource } from './config.js'

/** 远端暂存目录（放上传的 tarball）。 */
export const REMOTE_STAGE_DIR = '$HOME/.dsh/remote-server-staging'

/** npm pack 的结果。 */
export interface PackResult {
  /** 本地 tarball 绝对路径。 */
  file: string
  /** 文件名（上传用）。 */
  name: string
  size: number
}

/**
 * 在本地仓库根执行 `npm pack`，产出 tarball。
 *
 * 用 `--pack-destination` 落到临时目录，避免在仓库里留下 .tgz；
 * 优先用 `npm pack --json` 拿到确定的文件名，失败时回退到目录扫描。
 */
export async function packWorkspace(packageDir: string, outDir: string): Promise<PackResult> {
  const args = ['pack', '--pack-destination', outDir]
  const result = await runLocal('npm', args, packageDir, 300_000)
  if (result.code !== 0) {
    throw new Error(`本地 npm pack 失败：${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`)
  }
  const fromJson = parsePackJson(result.stdout, outDir)
  if (fromJson !== undefined) return fromJson
  const candidates = existsSync(outDir)
    ? readdirSync(outDir)
        .filter((name) => name.endsWith('.tgz'))
        .map((name) => path.join(outDir, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    : []
  const newest = candidates[0]
  if (newest === undefined) throw new Error('npm pack 成功但找不到生成的 .tgz 文件')
  return { file: newest, name: path.basename(newest), size: statSync(newest).size }
}

/** 解析 `npm pack --json` 输出；不是 JSON 时返回 undefined。 */
export function parsePackJson(stdout: string, outDir: string): PackResult | undefined {
  const text = stdout.trim()
  if (!text.startsWith('[')) return undefined
  try {
    const parsed = JSON.parse(text) as Array<{ filename?: unknown; size?: unknown }>
    const first = parsed[0]
    if (first === undefined || typeof first.filename !== 'string') return undefined
    const file = path.isAbsolute(first.filename) ? first.filename : path.join(outDir, first.filename)
    if (!existsSync(file)) return undefined
    return { file, name: path.basename(file), size: typeof first.size === 'number' ? first.size : statSync(file).size }
  } catch {
    return undefined
  }
}

interface LocalRunResult {
  code: number | null
  stdout: string
  stderr: string
}

/** 本地子进程（npm pack 必须在本机跑）。 */
function runLocal(command: string, args: string[], cwd: string, timeoutMs: number): Promise<LocalRunResult> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32'
    const child = spawn(isWin ? `${command}.cmd` : command, args, {
      cwd,
      // Windows 上 npm 是 .cmd，必须经 shell 才能启动；参数里没有用户输入，安全。
      shell: isWin,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${command} ${args.join(' ')} 超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** 上传文件到远端（SFTP）。返回远端绝对路径。 */
export type Uploader = (localFile: string, remoteName: string) => Promise<string>

export interface InstallWorkspaceOptions {
  shell: RemoteShell
  /** 安装来源；默认 tarball。 */
  source: WorkspaceInstallSource
  /** 代理（内联到安装命令）。 */
  proxy?: string
  /** dsh 可执行文件名。 */
  dshBin?: string
  /** tarball 来源时使用：本地包目录与临时输出目录。 */
  packageDir?: string
  tempDir?: string
  /** tarball 来源时使用：上传器（真机为 SFTP，单测为内存）。 */
  upload?: Uploader
  /** 进度回调。 */
  onProgress?(step: string): void
}

/**
 * 把本插件登记进 profile 的 `dsh.profile.bundles`。
 *
 * 为什么必须自己做：`dsh plugin add` 只改 `dependencies`，**不会**把新包装进
 * `dsh.profile.bundles`。而 profile 只加载 bundles 里列出的包 —— 于是插件明明装好了、
 * 进程也重启了，`/_dshws_tools` 端点依然是 404，tool-offload 静默退回本机同名工具。
 *
 * DSH 自己是在 `dsh-plugin-manager` 的 `reconcile()`（`lib/index.js:442`）里做这件事的，
 * 但那条路径只在插件管理器的安装流程里跑，`dsh plugin add` 走的是 pnpm 直通，绕过了它。
 *
 * 用 node 读写 JSON（不用 sed/jq）：远端不一定有 jq，而 node 是隔离运行时自带的。
 *
 * **必须插到数组首位，不能 push 到末尾。**
 * profile 的 patch 层是**按 `dsh.profile.bundles` 的数组顺序**叠加的
 * （`dsh/lib/profile-boot-*.js`：`bundle layers in dsh.profile.bundles order`）。
 * 本插件要给 `ToolsService.register()` 打归因补丁（`tool-owner.ts`），而补丁只在
 * 「工具注册那一刻」能记下归属 —— 一旦排在 `dsh-code-index` / `dsh-code-graph`
 * 后面加载，那 37 个工具早就注册完了，`primeOwnerIndex()` 又明确拒绝事后补记，
 * 结果就是「未归因工具」全量兜底、按插件启用/禁用彻底失效（实测踩过）。
 * 所以这里用 `unshift`，并且**已在列表但不在首位时也要挪到首位**（旧版本装过的机器）。
 *
 * 幂等：已经是首位就原样退出，不重写文件。
 */
export function registerBundleCommand(packageName: string): string {
  const script = [
    `const fs = require('node:fs')`,
    `const file = process.env.HOME + '/.dsh/profiles/web/package.json'`,
    `const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))`,
    `const dsh = (pkg.dsh = pkg.dsh || {})`,
    `const profile = (dsh.profile = dsh.profile || {})`,
    `const bundles = (profile.bundles = profile.bundles || [])`,
    `const name = ${JSON.stringify(packageName)}`,
    `const rest = bundles.filter((item) => item !== name)`,
    `if (bundles[0] === name && rest.length === bundles.length - 1) {`,
    `  console.log('bundle already first: ' + name)`,
    `} else {`,
    `  profile.bundles = [name].concat(rest)`,
    `  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\\n')`,
    `  console.log('bundle registered first: ' + name)`,
    `}`
  ].join('\n')
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return withPath(
    withRuntime(
      `printf %s ${shQuote(encoded)} | base64 -d > "$DSHWS_RUNTIME_ROOT/tmp/register-bundle.cjs" && ` +
        `node "$DSHWS_RUNTIME_ROOT/tmp/register-bundle.cjs"`
    )
  )
}

/**
 * 从 profile 的 `dsh.profile.bundles` 里摘掉若干包名。
 *
 * 与 `registerBundleCommand` 对称：`dsh plugin remove` 只改 `dependencies`，
 * 而 profile 是按 `dsh.profile.bundles` 加载的。残留条目留在 bundles 里，
 * 远端启动就会 `ERR_MODULE_NOT_FOUND`（典型是历史遗留的 `dsh-ops`）。
 *
 * 幂等：没有命中的条目时原样退出，不重写文件。
 */
export function pruneBundlesCommand(names: readonly string[]): string {
  const script = [
    `const fs = require('node:fs')`,
    `const file = process.env.HOME + '/.dsh/profiles/web/package.json'`,
    `if (!fs.existsSync(file)) { console.log('no profile'); process.exit(0) }`,
    `const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))`,
    `const profile = pkg.dsh && pkg.dsh.profile`,
    `const bundles = profile && Array.isArray(profile.bundles) ? profile.bundles : []`,
    `const drop = new Set(${JSON.stringify([...names])})`,
    `const kept = bundles.filter((name) => !drop.has(name))`,
    `if (kept.length === bundles.length) { console.log('nothing to prune') } else {`,
    `  profile.bundles = kept`,
    `  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\\n')`,
    `  console.log('pruned bundles: ' + bundles.filter((name) => drop.has(name)).join(', '))`,
    `}`
  ].join('\n')
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return (
    `printf %s ${shQuote(encoded)} | base64 -d > "$DSHWS_RUNTIME_ROOT/tmp/prune-bundles.cjs" && ` +
    `node "$DSHWS_RUNTIME_ROOT/tmp/prune-bundles.cjs"`
  )
}

/** 安装结果。 */
export interface InstallResult {
  installed: boolean
  /** 已安装时的说明（供日志）。 */
  detail: string
}

/**
 * 在远端安装本插件（幂等：已装同版本时 dsh plugin add 会直接复用）。
 *
 * **tarball 来源走 `link:` 流程**（见 linked-plugins.ts 的说明）：
 * 上传 → 解压到 `~/.dsh/linked-plugins/<pkg>` → 立即删掉 .tgz → `link:` 关联。
 * 这样远端不再有任何 `.tgz`，pnpm 后续装卸不会因为压缩包消失而把本插件连带剔除。
 */
export async function installWorkspaceOnRemote(options: InstallWorkspaceOptions): Promise<InstallResult> {
  const step = (text: string): void => options.onProgress?.(text)
  const source = options.source
  const bin = options.dshBin === undefined ? `"$HOME/.dsh/dsh-workspace/npm/bin/dsh"` : shQuote(options.dshBin)
  let spec: string
  if (source.kind === 'tarball') {
    if (options.upload === undefined) throw new Error('tarball 安装需要提供上传器')
    if (options.packageDir === undefined || options.tempDir === undefined) {
      throw new Error('tarball 安装需要提供 packageDir 与 tempDir')
    }
    step('正在本地打包 dsh-workspace（npm pack）…')
    const packed = await packWorkspace(options.packageDir, options.tempDir)
    step(`打包完成：${packed.name}（${(packed.size / 1024 / 1024).toFixed(1)} MB），正在上传…`)
    const remotePath = await options.upload(packed.file, packed.name)
    step(`已上传到远端：${remotePath}`)
    // 解压到持久目录 + 立即删 tgz + link: 关联（远端不留压缩包）。
    const linked = await linkInstallFromTarball(options.shell, bin, {
      tarballPath: remotePath,
      packageName: SELF_PACKAGE,
      ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      onStep: step
    })
    if (!linked.ok) throw new Error(`远端安装 dsh-workspace 失败：${linked.reason ?? '未知原因'}`)
    spec = linkedSpec(SELF_PACKAGE)
  } else {
    // git / npm 来源：pnpm 自己解析，不需要 link: 中转。
    spec = source.kind === 'git' ? source.url : source.spec
    // pnpmPluginArgs：store 必须指向隔离运行时那一份（否则 ERR_PNPM_UNEXPECTED_STORE），
    // 并放行 ssh2 的原生构建脚本（否则 ERR_PNPM_IGNORED_BUILDS 让整条命令失败）。
    const command = withPath(withRuntime(withProxy(`${bin} plugin --profile web add ${pnpmPluginArgs()} ${shQuote(spec)}`, options.proxy)))
    step('正在远端安装 dsh-workspace…')
    const result = await options.shell.run(command, { timeoutMs: 600_000, maxBytes: 512 * 1024 })
    if (!ok(result)) {
      const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-20).join('\n')
      throw new Error(`远端安装 dsh-workspace 失败：\n${tail}`)
    }
  }
  // 装上了还不算生效：profile 只加载 dsh.profile.bundles 里列出的包。
  // 不补这一步，端点永远 404（详见 registerBundleCommand 的注释）。
  step('正在把 dsh-workspace 登记为 profile bundle…')
  const registered = await options.shell.run(registerBundleCommand(SELF_PACKAGE), {
    timeoutMs: 60_000,
    maxBytes: 64 * 1024
  })
  if (!ok(registered)) {
    const tail = `${registered.stdout}\n${registered.stderr}`.trim().split('\n').slice(-10).join('\n')
    throw new Error(`远端登记 dsh-workspace 到 profile bundles 失败：\n${tail}`)
  }
  step('远端 dsh-workspace 安装完成')
  return { installed: true, detail: spec }
}

/** 构造一个基于 SFTP 的上传器（真机用）。 */
export function createSftpUploader(upload: (source: Readable, remoteName: string) => Promise<string>): Uploader {
  return async (localFile, remoteName) => {
    const { createReadStream } = await import('node:fs')
    return await upload(createReadStream(localFile), remoteName)
  }
}

/** 远端暂存目录的绝对路径（去掉 $HOME 前缀，由 shell 展开）。 */
export function stageCommand(): string {
  return withPath(`mkdir -p ${REMOTE_STAGE_DIR} && echo ${REMOTE_STAGE_DIR}`)
}
