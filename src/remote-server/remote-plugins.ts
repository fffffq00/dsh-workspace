/*
 * @Description: 远端主机上的插件管理 —— 查询「实际已安装」/ 独立启停 / 卸载
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/remote-plugins.ts
 *
 * 设计要点（替代旧的「全量镜像 + 并集继承锁定」）：
 * 1. **只列远端真实安装的插件**。数据源是远端 profile `package.json` 的 dependencies
 *    （已排除 DSH 内置 `@deepseek-ai/*` 与本插件自身），不是本机候选清单 ——
 *    远端只装了 2 个，这里就只显示 2 个。
 * 2. **启停是远端自己的状态**。远端 profile 的 `cordis.patch.yml` 里维护一份
 *    `{id, name, disabled}` 的补丁行；打开 / 关闭只改这一行，不碰其它条目。
 * 3. **卸载只删目标包**。`dsh plugin remove <name>` + 清掉 bundles 里的同名条目，
 *    绝不动其它已安装插件（也不动本插件自身）。
 *
 * 启停为什么不用远端 `pluginManager.setPluginEnabled`：
 * 那是「Loader 条目」粒度，一个包可能注册多个条目，而我们要的是「这个包开 / 关」；
 * 且它对禁用条目会被 HMR 摘掉的场景不友好。直接写补丁行更精确、也更可解释。
 *
 * 本文件只做「命令构造 + 输出解析 + 编排」，纯函数部分都可单测。
 */
import type { RemoteShell, ShellResult } from './shell.js'
import { ok, readFileCommand, shQuote, withPath, writeFileCommand } from './shell.js'
import { withRuntime } from './runtime.js'
import { pruneBundlesCommand } from './workspace-install.js'
import { SELF_PACKAGE, parseRemoteProfile, type RemoteProfileState } from './plugin-sync.js'
import { isTarballSpec, needsRepin, parseProfileSnapshot, readProfileSettled, readProfileText, removeLinkedDirCommand, repairDanglingCommand } from './linked-plugins.js'
import type { RemoteHostPluginRow } from '../wire/remote-server.js'

/** 远端 web profile 的 package.json。 */
export const REMOTE_PROFILE_PACKAGE = '$HOME/.dsh/profiles/web/package.json'

/** 远端 web profile 的补丁层（启停开关写在这里）。 */
export const REMOTE_PATCH_FILE = '$HOME/.dsh/profiles/web/cordis.patch.yml'

/** 单条远端命令的超时（remove / add 走 pnpm，可能几十秒）。 */
const PLUGIN_OP_TIMEOUT_MS = 180_000

/** 插件包名是否合法（防止把脏字符串拼进 shell 命令）。 */
export function isPluginPackageName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > 300) return false
  if (trimmed.startsWith('-')) return false
  return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(trimmed)
}

/** 远端已安装的第三方插件（按包名排序，已排除内置与本插件自身）。 */
export function installedThirdParty(remote: RemoteProfileState | undefined): string[] {
  if (remote === undefined) return []
  const out = new Set<string>()
  for (const name of Object.keys(remote.dependencies)) {
    if (name === SELF_PACKAGE) continue
    if (name.startsWith('@deepseek-ai/')) continue
    if (!isPluginPackageName(name)) continue
    out.add(name)
  }
  return [...out].sort((a, b) => a.localeCompare(b))
}

/** 远端 package.json 里记录的版本 spec。 */
export function versionOf(remote: RemoteProfileState | undefined, name: string): string | undefined {
  const spec = remote?.dependencies[name]
  if (spec === undefined) return undefined
  const trimmed = spec.trim()
  return trimmed === '' ? undefined : trimmed
}

// ---------------------------------------------------------------- 启停：补丁行的增删

/** 补丁文件里的一个顶层条目（`- id: ...` 开头的块）及其行区间。 */
export interface PatchBlock {
  /** 起始行下标（含）。 */
  start: number
  /** 结束行下标（不含）。 */
  end: number
  /** `id:` 的值。 */
  id: string
  /** `name:` 的值（缺省时 undefined）。 */
  name?: string
  /** `disabled:` 的值（缺省时 undefined）。 */
  disabled?: boolean
}

/** 把补丁文本切成顶层条目块（注释与空行跟着所属块走，缩进行归入当前块）。 */
export function splitPatchBlocks(text: string): PatchBlock[] {
  const lines = text.split('\n')
  const blocks: PatchBlock[] = []
  let current: { start: number; end: number; body: string[] } | undefined
  const flush = (): void => {
    if (current === undefined) return
    const parsed = parseBlock(current.body)
    if (parsed !== undefined) blocks.push({ start: current.start, end: current.end, ...parsed })
    current = undefined
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^-\s/.test(line)) {
      flush()
      current = { start: i, end: i + 1, body: [line] }
      continue
    }
    if (current !== undefined) {
      current.body.push(line)
      current.end = i + 1
    }
  }
  flush()
  return blocks
}

/** 从一个块的行里取 id / name / disabled。 */
function parseBlock(body: readonly string[]): { id: string; name?: string; disabled?: boolean } | undefined {
  let id: string | undefined
  let name: string | undefined
  let disabled: boolean | undefined
  for (const [index, line] of body.entries()) {
    if (index === 0) {
      // 首行形如 `- id: xxx`，也可能带其它内联字段（`- id: x, name: y`）。
      const head = line.replace(/^-\s*/, '')
      for (const part of head.split(/,\s*/)) {
        const pair = /^([\w-]+)\s*:\s*['"]?([^'"]+?)['"]?\s*$/.exec(part.trim())
        if (pair === null) continue
        const value = pair[2] ?? ''
        if (pair[1] === 'id') id = value
        if (pair[1] === 'name') name = value
        if (pair[1] === 'disabled') disabled = value.trim() === 'true'
      }
      continue
    }
    const pair = /^\s+([\w-]+)\s*:\s*['"]?([^'"]*?)['"]?\s*$/.exec(line)
    if (pair === null) continue
    const value = pair[2] ?? ''
    if (pair[1] === 'id' && id === undefined) id = value
    if (pair[1] === 'name' && name === undefined) name = value
    if (pair[1] === 'disabled') disabled = value.trim() === 'true'
  }
  if (id === undefined || id === '') return undefined
  return { id, ...(name === undefined ? {} : { name }), ...(disabled === undefined ? {} : { disabled }) }
}

/** 找出某包对应的补丁块：同 id，且 name 缺省或等于包名。 */
export function findPatchBlock(text: string, name: string): PatchBlock | undefined {
  const id = patchIdOf(name)
  return splitPatchBlocks(text).find((block) => block.id === id && (block.name === undefined || block.name === name))
}

/** 某包在补丁文本里是否被显式关闭。 */
export function isDisabledInPatch(text: string, name: string): boolean {
  return findPatchBlock(text, name)?.disabled === true
}

/** 补丁行 id：直接用包名（与宿主 `writePluginEnabled` 的写法一致）。 */
export function patchIdOf(name: string): string {
  return name
}

/**
 * 把「某包开 / 关」写进补丁文本，返回新文本。
 *
 * - 开启：删掉 `disabled` 字段；若这条补丁只剩 id / name（没有别的配置），整条删掉 ——
 *   回到「默认启用」，不给用户留一条无意义的空补丁；
 * - 关闭：已有块就只改它的 `disabled: true`（其它配置原样保留），没有就追加一条最小补丁。
 *
 * 只动目标包自己的块，其余条目（包括本插件自身）逐字保留。
 */
export function withPluginDisabled(text: string, name: string, disabled: boolean): string {
  const block = findPatchBlock(text, name)
  const lines = text.split('\n')
  if (block === undefined) {
    if (!disabled) return text
    const needsNewline = text !== '' && !text.endsWith('\n')
    return `${text}${needsNewline ? '\n' : ''}- id: ${name}\n  name: ${name}\n  disabled: true\n`
  }
  const body = lines.slice(block.start, block.end)
  // 去掉 disabled 行与内联 disabled 字段，得到「只剩开关」的块。
  const stripped = body
    .map((line, index) => {
      if (index === 0) return line.replace(/,\s*disabled\s*:\s*(true|false)/g, '').replace(/\s+disabled\s*:\s*(true|false)\s*$/, '')
      return /^\s+disabled\s*:/.test(line) ? '' : line
    })
    .filter((line, index) => !(index > 0 && line.trim() === ''))
  const hasConfig = stripped.some((line, index) => {
    if (index === 0) return false
    const trimmed = line.trim()
    if (trimmed === '') return false
    return !/^(id|name)\s*:/.test(trimmed)
  })
  if (!disabled) {
    // 开启：没有其它配置就把整条补丁删掉（等价于默认启用）。
    if (!hasConfig) {
      lines.splice(block.start, block.end - block.start)
      return normalizeTail(lines.join('\n'))
    }
    lines.splice(block.start, block.end - block.start, ...stripped)
    return normalizeTail(lines.join('\n'))
  }
  // 关闭：在（已去重的）块里补一行 disabled。
  const next = [...stripped]
  next.push('  disabled: true')
  lines.splice(block.start, block.end - block.start, ...next)
  return normalizeTail(lines.join('\n'))
}

/** 去掉文件末尾多余的空行，但保留结尾换行（YAML 文件习惯）。 */
function normalizeTail(text: string): string {
  const trimmed = text.replace(/\n{2,}$/g, '\n').replace(/\n+$/, '')
  return trimmed === '' ? '' : `${trimmed}\n`
}

// ---------------------------------------------------------------- 远端命令

/** 读远端 profile 的 package.json 文本。 */
export async function readRemoteProfileText(shell: RemoteShell): Promise<string> {
  try {
    const result = await shell.run(readFileCommand(REMOTE_PROFILE_PACKAGE), { timeoutMs: 15_000 })
    return ok(result) ? result.stdout : ''
  } catch {
    return ''
  }
}

/** 读远端补丁文本（不存在时返回空串）。 */
export async function readRemotePatchText(shell: RemoteShell): Promise<string> {
  try {
    const result = await shell.run(readFileCommand(REMOTE_PATCH_FILE), { timeoutMs: 15_000 })
    return ok(result) ? result.stdout : ''
  } catch {
    return ''
  }
}

/** 写回远端补丁文本。 */
export async function writeRemotePatchText(shell: RemoteShell, text: string): Promise<boolean> {
  const result = await shell.run(writeFileCommand(REMOTE_PATCH_FILE, text), { timeoutMs: 20_000 })
  return ok(result)
}

/**
 * `dsh plugin --profile web remove <name>` 的命令。
 *
 * 必须同时套 `withPath` 与 `withRuntime`：
 * - `withPath` 把脚本交给远端 **bash** 执行（远端登录 shell 可能是 zsh，裸命令会走错解释器）；
 * - `withRuntime` 把隔离运行时的 `node/bin`、`npm/bin`、`pnpm/bin` 前置进 PATH ——
 *   少了这层，远端报 `command not found: node`（`dsh plugin remove` 内部要跑 pnpm）。
 */
export function removePluginCommand(dshBin: string, name: string): string {
  return withPath(withRuntime(`${dshBin} plugin --profile web remove ${shQuote(name)}`))
}

/**
 * 从远端 profile 的 `dsh.profile.bundles` 里摘掉若干包名的完整命令。
 *
 * `pruneBundlesCommand()` 只返回裸脚本（它要靠调用方注入运行时环境），
 * 这里统一包好：bash + 隔离运行时 PATH，否则远端 `node` 找不到。
 */
export function pruneBundlesShellCommand(names: readonly string[]): string {
  return withPath(withRuntime(pruneBundlesCommand(names)))
}

/** 读远端已安装清单（package.json + 补丁层），失败时给出可读原因。 */
export async function readRemotePlugins(shell: RemoteShell): Promise<{ state: RemoteProfileState; patch: string; raw: string }> {
  const raw = await readRemoteProfileText(shell)
  if (raw.trim() === '') throw new RemotePluginError('读取远端插件清单失败：远端 profile 不可读或尚未初始化。')
  return { state: parseRemoteProfile(raw), patch: await readRemotePatchText(shell), raw }
}

export class RemotePluginError extends Error {}

/** 把远端清单映射成前端行（内置 / 本插件自身已过滤）。 */
export function toHostRows(state: RemoteProfileState, patch: string, autoSync: readonly string[]): RemoteHostPluginRow[] {
  const auto = new Set(autoSync)
  return installedThirdParty(state).map((name) => ({
    name,
    enabled: !isDisabledInPatch(patch, name),
    ...(versionOf(state, name) === undefined ? {} : { version: versionOf(state, name) }),
    autoSync: auto.has(name)
  }))
}

/** 远端 dsh 可执行文件的默认位置（与引导器 `dshBin()` 保持一致：隔离运行时的 npm prefix）。 */
export const DEFAULT_REMOTE_DSH_BIN = '"$HOME/.dsh/dsh-workspace/npm/bin/dsh"'

/**
 * 解析远端 dsh 可执行文件。
 *
 * 自定义路径必须 shQuote：它可能带空格；留空则用隔离运行时里的默认安装位置
 * （与引导器完全一致，避免「安装走一个 dsh、卸载走另一个 dsh」）。
 */
export function resolveRemoteDshBin(configured: string | undefined): string {
  const trimmed = configured?.trim() ?? ''
  return trimmed === '' ? DEFAULT_REMOTE_DSH_BIN : shQuote(trimmed)
}

/**
 * 卸载远端某个插件。
 *
 * 顺序经过刻意设计（每一步都对应一个实测踩过的坑）：
 * 1. **入口拦截**：本插件自身与 DSH 内置组件一律拒绝；
 * 2. **先消除悬空指针**：若 `@yh4922/dsh-workspace` 还挂在已消失的 `file:*.tgz` 上，
 *    pnpm 重算依赖树时会把它一并剔除 —— 必须在 remove 之前改成 `file:` 目录形态；
 * 3. 从 bundles 摘掉目标（否则进程重启会 `ERR_MODULE_NOT_FOUND`）；
 * 4. `dsh plugin remove` 删依赖与 node_modules；
 * 5. 删掉该插件的解压目录（`~/.dsh/linked-plugins/<pkg>`），远端零残留；
 * 6. **后置校验**：本插件若异常丢失，返回 `lostSelf` 让上层自动重装并重启。
 *
 * @returns 是否成功；失败时带可读原因
 */
export async function removeRemotePlugin(
  shell: RemoteShell,
  dshBin: string | undefined,
  name: string
): Promise<{ ok: boolean; reason?: string; lostSelf?: boolean; repairedSelf?: boolean }> {
  if (!isPluginPackageName(name)) return { ok: false, reason: '插件名不合法。' }
  if (name === SELF_PACKAGE) return { ok: false, reason: '本插件自身由引导器管理，不能在这里卸载。' }
  if (name.startsWith('@deepseek-ai/')) return { ok: false, reason: 'DSH 内置组件不能卸载。' }

  // ① 卸载前先消除坏 spec：这是「卸载 A 却删掉 B」的根因。
  //   - `file:*.tgz`：压缩包已消失 → pnpm 重算依赖树时会把它整个剔除；
  //   - `link:`：不装依赖 → 卸载后重装也起不来（ws/ssh2/socks/zod 缺失）。
  // 两种情况都先改写成 `file:` 目录形态，让 pnpm 看到的是一个健康的本地包。
  let repairedSelf = false
  const before = parseProfileSnapshot(await readProfileText(shell))
  if (needsRepin(before?.dependencies[SELF_PACKAGE])) {
    const repaired = await shell.run(repairDanglingCommand(SELF_PACKAGE), { timeoutMs: 60_000, maxBytes: 64 * 1024 })
    if (ok(repaired) && repaired.stdout.includes('repaired:')) repairedSelf = true
  }

  // ② 摘掉目标包的 bundle 条目。
  const pruned = await shell.run(pruneBundlesShellCommand([name]), { timeoutMs: 30_000, maxBytes: 64 * 1024 })
  if (!ok(pruned)) return { ok: false, reason: `清理远端 bundles 失败：${lastLine(pruned)}`, ...(repairedSelf ? { repairedSelf } : {}) }

  // ③ pnpm remove。
  const removed: ShellResult = await shell.run(removePluginCommand(resolveRemoteDshBin(dshBin), name), {
    timeoutMs: PLUGIN_OP_TIMEOUT_MS,
    maxBytes: 256 * 1024
  })

  // ④ 后置校验：本插件必须在 dependencies 与 bundles 里都还在。
  //
  // **不能只读一次就下结论**：pnpm 重写 package.json 是「先删后写」，
  // 写完到文件系统可见存在窗口期。实测踩过——远端状态完全健康（依赖、bundles、
  // 软链接都在），却因为读到写入中间态而误判 lostSelf，触发了一次没必要的重装。
  // 这里最多重试 3 次，任一次读到健康状态即判定为正常。
  const after = await readProfileSettled(shell, SELF_PACKAGE)
  const lostSelf = after !== undefined && (!after.dependencies[SELF_PACKAGE] || !after.bundles.includes(SELF_PACKAGE))
  const extra = { ...(lostSelf ? { lostSelf: true } : {}), ...(repairedSelf ? { repairedSelf: true } : {}) }

  if (!ok(removed)) return { ok: false, reason: `卸载失败：${lastLine(removed)}`, ...extra }
  if (lostSelf) {
    return { ok: false, reason: `卸载 ${name} 时连带移除了 ${SELF_PACKAGE}，需要重新安装本插件。`, lostSelf: true, ...extra }
  }

  // ⑤ 确认本插件健康后才清目标插件的解压目录。
  // 放在校验之后：万一真的误删了本插件，目录还在就还能原地恢复（不必重新上传 10MB）。
  await shell.run(removeLinkedDirCommand(name), { timeoutMs: 30_000 }).catch(() => undefined)

  // ⑥ 补丁里的开关行一并清掉：包都没了，留着只会变成一条无效配置。
  try {
    const patch = await readRemotePatchText(shell)
    if (patch !== '') {
      const next = withPluginDisabled(patch, name, false)
      if (next !== patch) await writeRemotePatchText(shell, next)
    }
  } catch {
    // 补丁清理是收尾动作：失败不影响「包已卸载」这个事实。
  }
  return { ok: true, ...extra }
}

/** 取输出的最后一行（错误提示用）。 */
export function lastLine(result: ShellResult): string {
  const text = `${result.stderr}\n${result.stdout}`.trim()
  if (text === '') return '（无输出）'
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  return lines[lines.length - 1] ?? '（无输出）'
}
