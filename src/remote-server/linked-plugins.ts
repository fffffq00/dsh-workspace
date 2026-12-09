/*
 * @Description: 远端插件的持久化安装目录（解压 + link: 协议）—— 让 pnpm 不再依赖 .tgz
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/linked-plugins.ts
 *
 * 为什么需要这一层：
 * `dsh plugin add /path/x.tgz` 会把依赖记成 `file:/…/x.tgz`。之后只要那个 tgz 被清理
 * （暂存目录重建、容器重启、我们自己的「传完即删」），pnpm 下次执行任何装卸操作时
 * 重新解析依赖树就会**把这个包整个剔除** —— 实测踩过：卸载 dsh-code-index 时把
 * `@yh4922/dsh-workspace` 一起删了，远端 `/_dshws_tools` 端点随即 404。
 *
 * 解决办法：安装时把 tgz **解压到固定目录** `~/.dsh/linked-plugins/<pkg>`，
 * 用 `link:` 协议关联。`link:` 指向的是一个长期存在的目录，
 * pnpm 只校验目录在不在，不再关心任何压缩包；node_modules 里是软链接（无磁盘双份）。
 *
 * 约定：
 * - 解压目录名由包名 sanitize 得到（`@scope/name` → `scope__name`），稳定可预测；
 * - 解压前先清空旧目录（保证是干净的一份，不会残留上一次的文件）；
 * - 上传的 `.tgz` 在解压成功后**立即删除**，远端不留任何压缩包。
 *
 * 本文件只做「命令构造 + 解析 + 判定」，纯函数部分都可单测。
 */
import { ok, readFileCommand, shQuote, withPath, withProxy, writeFileCommand, type RemoteShell, type ShellResult } from './shell.js'
import { pnpmPluginArgs, withRuntime } from './runtime.js'

/** 持久化解压根目录（远端，含 `$HOME`）。 */
export const LINKED_ROOT = '$HOME/.dsh/linked-plugins'

/** 本插件在持久目录里的名字（供健康检查与迁移共用）。 */
export const DEFAULT_LINKED_DIR_NAME = 'yh4922__dsh-workspace'

/** 远端 web profile 的 package.json。 */
const PROFILE_PACKAGE = '$HOME/.dsh/profiles/web/package.json'

/**
 * 包名 → 解压目录名。
 *
 * `@yh4922/dsh-workspace` → `yh4922__dsh-workspace`
 * `dsh-code-index`        → `dsh-code-index`
 *
 * 只保留 `[A-Za-z0-9._-]`，其余（`@`、`/`）换成 `__`：目录名永远可预测，
 * 不会因为包名里的特殊字符在不同 shell 下出现歧义。
 */
export function linkedDirName(packageName: string): string {
  const trimmed = packageName.trim()
  const scopeSplit = /^@([^/]+)\/(.+)$/.exec(trimmed)
  const raw = scopeSplit === null ? trimmed : `${scopeSplit[1]}__${scopeSplit[2]}`
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_')
  return safe === '' ? '_' : safe
}

/** 包名 → `link:` 协议串（写进 profile 的 dependencies）。 */
export function linkedSpec(packageName: string): string {
  return `link:${LINKED_ROOT}/${linkedDirName(packageName)}`
}

/** 解压目录的远端绝对路径（供 rm -rf 用）。 */
export function linkedDirPath(packageName: string): string {
  return `${LINKED_ROOT}/${linkedDirName(packageName)}`
}

/**
 * 把 tgz 解压到持久目录的完整命令。
 *
 * `npm pack` 产物结构固定是 `package/…`，所以先解到临时目录再取 `package` 子目录；
 * 用 tar 的 `--strip-components=1` 直接铺平，省掉二次搬运。
 *
 * 顺序严格：清空旧目录 → 建新目录 → 解压 → 校验 package.json 存在。
 * 任何一步失败都返回非 0，调用方据此中止（不写坏 profile）。
 */
export function extractCommand(tarballPath: string, packageName: string): string {
  const dir = linkedDirPath(packageName)
  return withPath(
    withRuntime(
      `set -e; rm -rf ${dir}; mkdir -p ${dir}; ` +
        `tar -xzf ${shQuote(tarballPath)} -C ${dir} --strip-components=1; ` +
        `test -f ${dir}/package.json && echo "extracted:${dir}"`
    )
  )
}

/** 删除远端文件（压缩包用；不存在也算成功）。 */
export function removeRemoteFileCommand(path: string): string {
  return withPath(`rm -f ${shQuote(path)}`)
}

/** 递归删除某插件的解压目录（卸载时用）。 */
export function removeLinkedDirCommand(packageName: string): string {
  return withPath(`rm -rf ${linkedDirPath(packageName)}`)
}

/**
 * 用 `link:` 协议安装（或更新）某个插件。
 *
 * `dsh plugin add link:…` 会把它写进 profile dependencies；
 * 之后必须再登记 bundles（profile 只按 bundles 加载）。
 *
 * **注意引号**：spec 里的 `$HOME` 必须在远端展开，所以整串用**双引号**而不是 `shQuote`
 * 的单引号 —— 单引号里 `$HOME` 会原样保留，pnpm 会去找一个字面量名为 `$HOME` 的目录。
 * 包名与路径里不可能出现 `"`、`` ` ``、`$`（包名有正则校验、路径是我们自己拼的），
 * 所以双引号在这里是安全的。
 */
export function linkAddCommand(dshBin: string, packageName: string, proxy?: string): string {
  const spec = `${packageName}@${linkedSpec(packageName)}`
  return withPath(withRuntime(withProxy(`${dshBin} plugin --profile web add ${pnpmPluginArgs()} "${spec}"`, proxy)))
}

/**
 * 修复「悬空的 file: 依赖」—— 把 profile 里指向已消失 tgz 的条目改成 `link:`。
 *
 * 这是卸载前的**强制前置动作**：pnpm 重算依赖树时，悬空 `file:` 条目会被直接剔除，
 * 连带把 `@yh4922/dsh-workspace` 删掉。提前改成 `link:` 就不再有悬空指针。
 *
 * 只有当解压目录真实存在时才改（否则改了也装不上，应该走完整重装）。
 *
 * @returns 是否做了修改
 */
export function repairDanglingCommand(packageName: string): string {
  const script = [
    `const fs = require('node:fs')`,
    `const path = require('node:path')`,
    `const home = process.env.HOME`,
    `const file = home + '/.dsh/profiles/web/package.json'`,
    `const name = ${JSON.stringify(packageName)}`,
    `const dir = ${JSON.stringify(linkedDirName(packageName))}`,
    `const target = home + '/.dsh/linked-plugins/' + dir`,
    `if (!fs.existsSync(file)) { console.log('no profile'); process.exit(0) }`,
    `if (!fs.existsSync(path.join(target, 'package.json'))) { console.log('no-extracted-dir'); process.exit(0) }`,
    `const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))`,
    `const deps = pkg.dependencies || (pkg.dependencies = {})`,
    `const spec = deps[name]`,
    `const wanted = 'link:' + target`,
    `if (spec === wanted) { console.log('already-linked'); process.exit(0) }`,
    `if (typeof spec === 'string' && spec.startsWith('link:')) { console.log('already-linked:' + spec); process.exit(0) }`,
    `deps[name] = wanted`,
    `fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\\n')`,
    `console.log('repaired:' + String(spec) + ' -> ' + wanted)`
  ].join('\n')
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return withPath(
    withRuntime(
      `printf %s ${shQuote(encoded)} | base64 -d > "$DSHWS_RUNTIME_ROOT/tmp/repair-dangling.cjs" && ` +
        `node "$DSHWS_RUNTIME_ROOT/tmp/repair-dangling.cjs"`
    )
  )
}

/**
 * 把「已安装但依赖临时路径」的插件固化到 `link:` 持久目录。
 *
 * 用于同步安装之后：`dsh plugin add <tgz|临时目录>` 会把依赖记成会消失的路径，
 * 这里把 node_modules 里的实际内容复制到 `~/.dsh/linked-plugins/<pkg>`，
 * 再把 dependencies 改写成 `link:` —— 从此 pnpm 只校验目录在不在。
 *
 * 判定与动作：
 * - 已经是 `link:` 且目录存在 → 什么都不做（幂等）；
 * - `file:*.tgz` / `file:临时目录` / 其它可复制来源 → 复制 + 改写；
 * - 版本号等 registry spec → 不动（pnpm 自己能解析，不存在悬空问题）。
 */
export function pinToLinkedCommand(packageName: string): string {
  const script = [
    `const fs = require('node:fs')`,
    `const path = require('node:path')`,
    `const home = process.env.HOME`,
    `const name = ${JSON.stringify(packageName)}`,
    `const dirName = ${JSON.stringify(linkedDirName(packageName))}`,
    `const profileDir = home + '/.dsh/profiles/web'`,
    `const file = profileDir + '/package.json'`,
    `const target = home + '/.dsh/linked-plugins/' + dirName`,
    `if (!fs.existsSync(file)) { console.log('no profile'); process.exit(0) }`,
    `const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))`,
    `const deps = pkg.dependencies || {}`,
    `const spec = deps[name]`,
    `if (typeof spec !== 'string' || spec === '') { console.log('no-dependency'); process.exit(0) }`,
    `const wanted = 'link:' + target`,
    `if (spec.startsWith('link:')) { console.log('already-linked'); process.exit(0) }`,
    `if (!spec.startsWith('file:') && !spec.startsWith('portal:')) { console.log('not-local-spec'); process.exit(0) }`,
    `const source = path.resolve(profileDir, spec.slice(spec.indexOf(':') + 1).replace(/^~(?=\\/|$)/, home))`,
    `if (!fs.existsSync(source)) { console.log('source-missing:' + source); process.exit(0) }`,
    `const stat = fs.statSync(source)`,
    `const pkgJson = stat.isDirectory() ? path.join(source, 'package.json') : undefined`,
    `if (pkgJson !== undefined && fs.existsSync(pkgJson)) {`,
    `  fs.rmSync(target, { recursive: true, force: true })`,
    `  fs.mkdirSync(path.dirname(target), { recursive: true })`,
    `  fs.cpSync(source, target, { recursive: true, dereference: true })`,
    `} else {`,
    `  console.log('needs-extract:' + source); process.exit(0)`,
    `}`,
    `deps[name] = wanted`,
    `pkg.dependencies = deps`,
    `fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\\n')`,
    `console.log('pinned:' + name + ' -> ' + wanted)`
  ].join('\n')
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return withPath(
    withRuntime(
      `printf %s ${shQuote(encoded)} | base64 -d > "$DSHWS_RUNTIME_ROOT/tmp/pin-linked.cjs" && ` +
        `node "$DSHWS_RUNTIME_ROOT/tmp/pin-linked.cjs"`
    )
  )
}

/** 远端 profile 的解析结果（只取本模块关心的字段）。 */
export interface RemoteProfileSnapshot {
  /** dependencies 里的 spec（包名 → spec）。 */
  dependencies: Record<string, string>
  /** dsh.profile.bundles。 */
  bundles: string[]
}

/** 解析远端 profile package.json 文本；坏 JSON 返回 undefined。 */
export function parseProfileSnapshot(text: string): RemoteProfileSnapshot | undefined {
  try {
    const parsed = JSON.parse(text) as { dependencies?: unknown; dsh?: { profile?: { bundles?: unknown } } }
    const dependencies: Record<string, string> = {}
    if (typeof parsed.dependencies === 'object' && parsed.dependencies !== null) {
      for (const [key, value] of Object.entries(parsed.dependencies as Record<string, unknown>)) {
        if (typeof value === 'string') dependencies[key] = value
      }
    }
    const rawBundles = parsed.dsh?.profile?.bundles
    const bundles = Array.isArray(rawBundles) ? rawBundles.filter((item): item is string => typeof item === 'string') : []
    return { dependencies, bundles }
  } catch {
    return undefined
  }
}

/** 某个 spec 是不是本模块管理的 `link:` 形式。 */
export function isLinkedSpec(spec: string | undefined): boolean {
  return spec !== undefined && spec.trim().startsWith('link:')
}

/** 某个 spec 是不是「指向 tgz 的 file: 引用」（最脆弱、会随文件消失而失效）。 */
export function isTarballSpec(spec: string | undefined): boolean {
  if (spec === undefined) return false
  const trimmed = spec.trim()
  return trimmed.startsWith('file:') && trimmed.endsWith('.tgz')
}

/**
 * 远端插件是否处于「健康安装」状态。
 *
 * 三条同时满足才算健康（缺一条就重装 / 迁移）：
 * 1. `dependencies` 里有这个包；
 * 2. `bundles` 里有它（profile 只加载 bundles 里的包，缺了就是端点 404 的根因）；
 * 3. 依赖目标在远端磁盘上真实存在（`link:` 看目录、`file:` 看文件）。
 *
 * @param exists 远端路径是否存在（由调用方经 shell 探测后传入，保持本函数纯逻辑）
 */
export function isHealthyInstall(
  snapshot: RemoteProfileSnapshot | undefined,
  packageName: string,
  exists: (target: string) => boolean
): { healthy: boolean; reason?: 'missing-dependency' | 'missing-bundle' | 'missing-target' | 'no-profile' } {
  if (snapshot === undefined) return { healthy: false, reason: 'no-profile' }
  const spec = snapshot.dependencies[packageName]
  if (spec === undefined) return { healthy: false, reason: 'missing-dependency' }
  if (!snapshot.bundles.includes(packageName)) return { healthy: false, reason: 'missing-bundle' }
  if (!exists(spec)) return { healthy: false, reason: 'missing-target' }
  return { healthy: true }
}

/**
 * 把 spec 换算成远端可探测的绝对路径（`$HOME` 换成实际 home）。
 *
 * - `link:~/…` / `link:/abs/…` → 目录
 * - `file:/abs/x.tgz`        → 文件
 * - 版本号 / `github:` 等    → undefined（pnpm 自己管，不需要我们探测）
 */
export function specTargetPath(spec: string, home: string): string | undefined {
  const trimmed = spec.trim()
  const match = /^(?:link|file|portal):(.+)$/.exec(trimmed)
  if (match === null) return undefined
  const rest = (match[1] ?? '').trim()
  if (rest === '') return undefined
  if (rest.startsWith('~/')) return `${home}/${rest.slice(2)}`
  if (rest === '~') return home
  if (rest.startsWith('$HOME/')) return `${home}/${rest.slice(6)}`
  if (rest.startsWith('/')) return rest
  return undefined
}

/** 读远端 profile 原文（读不到返回空串）。 */
export async function readProfileText(shell: RemoteShell): Promise<string> {
  try {
    const result = await shell.run(readFileCommand(PROFILE_PACKAGE), { timeoutMs: 15_000 })
    return ok(result) ? result.stdout : ''
  } catch {
    return ''
  }
}

/**
 * 读 profile 直到「稳定」——专门用于 pnpm 刚改完文件的场景。
 *
 * 为什么需要：pnpm 重写 `package.json` 不是原子替换，写完到文件系统可见有窗口期。
 * 紧接着读会拿到**写入中间态**（甚至半截 JSON），据此判定「本插件被删了」就是误报。
 * 实测踩过：远端依赖、bundles、软链接全都健康，却报「卸载时连带移除了
 * @yh4922/dsh-workspace」，触发一次完全没必要的 10MB 重装。
 *
 * 策略：最多读 `attempts` 次，只要**有一次**读到「包名仍在 dependencies 且仍在 bundles」
 * 就立即返回该快照；全部失败则返回最后一次结果，让调用方按真实情况报错。
 */
export async function readProfileSettled(
  shell: RemoteShell,
  packageName: string,
  options: { attempts?: number; delayMs?: number } = {}
): Promise<RemoteProfileSnapshot | undefined> {
  const attempts = options.attempts ?? 4
  const delayMs = options.delayMs ?? 300
  let last: RemoteProfileSnapshot | undefined
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const snapshot = parseProfileSnapshot(await readProfileText(shell))
    last = snapshot
    if (snapshot !== undefined && snapshot.dependencies[packageName] !== undefined && snapshot.bundles.includes(packageName)) {
      return snapshot
    }
    if (attempt < attempts - 1) await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
  }
  return last
}

/** 探测远端一批路径是否存在（一次 node 调用，避免 N 次 SSH 往返）。 */
export function probePathsCommand(paths: readonly string[]): string {
  const script = [
    `const fs = require('node:fs')`,
    `const list = ${JSON.stringify([...paths])}`,
    `const out = {}`,
    `for (const p of list) { try { out[p] = fs.existsSync(p) } catch { out[p] = false } }`,
    `console.log('PROBE=' + JSON.stringify(out))`
  ].join('\n')
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return withPath(
    withRuntime(
      `printf %s ${shQuote(encoded)} | base64 -d > "$DSHWS_RUNTIME_ROOT/tmp/probe-paths.cjs" && ` +
        `node "$DSHWS_RUNTIME_ROOT/tmp/probe-paths.cjs"`
    )
  )
}

/** 解析 probePathsCommand 的输出。 */
export function parseProbe(stdout: string): Record<string, boolean> {
  const match = /PROBE=(\{.*\})/.exec(stdout)
  if (match === null) return {}
  try {
    const parsed = JSON.parse(match[1] as string) as Record<string, unknown>
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) out[key] = value === true
    return out
  } catch {
    return {}
  }
}

/** 写回远端 profile package.json 的完整命令（迁移 / 修复用）。 */
export function writeProfileCommand(content: string): string {
  return writeFileCommand(PROFILE_PACKAGE, content)
}

/** 一次「解压 + 关联 + 删 tgz」的结果。 */
export interface LinkInstallResult {
  ok: boolean
  /** 失败原因（ok=false 时）。 */
  reason?: string
  /** 解压目录（远端绝对路径）。 */
  dir?: string
}

/**
 * 执行「解压到固定目录 → 立即删 tgz → link: 关联」。
 *
 * 三步顺序不能反：先解压（tgz 还在），再删 tgz（省磁盘、满足「远端不留压缩包」），
 * 最后 link: 关联（此时 pnpm 看到的是长期存在的目录）。
 */
export async function linkInstallFromTarball(
  shell: RemoteShell,
  dshBin: string,
  options: { tarballPath: string; packageName: string; proxy?: string; onStep?(text: string): void }
): Promise<LinkInstallResult> {
  const step = options.onStep ?? ((): void => {})
  const dir = linkedDirPath(options.packageName)
  step(`正在解压 ${options.packageName} 到持久目录…`)
  const extracted = await shell.run(extractCommand(options.tarballPath, options.packageName), {
    timeoutMs: 120_000,
    maxBytes: 64 * 1024
  })
  if (!ok(extracted)) return { ok: false, reason: `解压失败：${lastLineOf(extracted)}` }
  // 传完即删：远端不留任何 .tgz（这正是此前 pnpm 误删本插件的根源）。
  step('正在清理上传的压缩包…')
  await shell.run(removeRemoteFileCommand(options.tarballPath), { timeoutMs: 20_000 }).catch(() => undefined)
  step(`正在以 link: 方式关联 ${options.packageName}…`)
  const added = await shell.run(linkAddCommand(dshBin, options.packageName, options.proxy), {
    timeoutMs: 600_000,
    maxBytes: 512 * 1024
  })
  if (!ok(added)) return { ok: false, reason: `link: 关联失败：${lastLineOf(added)}`, dir }
  return { ok: true, dir }
}

/** 取输出最后一行（错误提示用）。 */
function lastLineOf(result: ShellResult): string {
  const text = `${result.stderr}\n${result.stdout}`.trim()
  if (text === '') return '（无输出）'
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  return lines[lines.length - 1] ?? '（无输出）'
}
