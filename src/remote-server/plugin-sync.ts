/*
 * @Description: 本地 web profile 的插件清单与配置同步来源
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/plugin-sync.ts
 *
 * 只读本地 `~/.dsh/profiles/web`：把 dependencies 里的第三方插件（排除本插件自身与
 * @deepseek-ai/* 内置 bundle）整理成远端要装的安装目标；把 cordis.patch.yml 之类的小配置文件
 * 过滤掉 Windows 专属路径后同步过去。
 *
 * 关键点：**安装目标必须保留原始 spec**。
 *   - `dsh-code-index: ^0.14.1`          → `dsh-code-index@^0.14.1`
 *   - `dsh-code-graph-plugin: github:...` → `dsh-code-graph-plugin@github:hoyyang/dsh-code-graph`
 * 只传包名会让 pnpm 去 registry 找「最新版」，而这类插件很多根本没发布到 npm（或发布的版本
 * 和本地用的不是同一个），远端就会 404 或装上完全不同的东西。指向本机盘符的 `link:` / `file:`
 * 才必须跳过 —— 那是 Windows 上的路径，远端 Linux 上不可能存在。
 *
 * 绝不写远端 dotfile 之外的任何东西，也不动本地的 profile。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { dshHome } from '../paths.js'
import { filterWindowsPaths } from './config.js'
import type { PluginInstallSpec, PluginSyncSource } from './bootstrapper.js'

/** 本插件自身：远端装它由引导器单独负责（tarball / git），不走「插件清单同步」。 */
export const SELF_PACKAGE = '@yh4922/dsh-workspace'

/** 要同步的小配置文件（相对 profile 目录）。大文件与缓存目录不同步。 */
const SYNC_FILES = ['cordis.patch.yml', 'cordis.yml', 'hub-settings.json']

export interface PluginSyncOptions {
  /** profile 目录；默认 ~/.dsh/profiles/web。 */
  profileDir?: string
  /** 额外排除的包名。 */
  exclude?: readonly string[]
  /** 是否同步配置文件（默认 true）。 */
  syncFiles?: boolean
  /**
   * 只同步这些包名（主机级白名单）。
   *
   * `undefined` = 不设限（全量，老行为）；`[]` = 一个都不同步。
   * 过滤发生在**收集阶段**而不是安装阶段：这样 `specs()` 与 `packages()`
   * 给出的清单始终与「实际会装什么」一致，前端展示不会撒谎。
   */
  only?: readonly string[]
}

export function webProfileDir(): string {
  return path.join(dshHome(), 'profiles', 'web')
}

interface ProfilePackage {
  name?: string
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
}

/**
 * 一个待同步插件的安装目标。
 *
 * `local: true` 表示 profile 里写的是指向本机盘符的路径（`link:E:/...`、`file:C:\...`），
 * 远端 Linux 上装不了，必须跳过并告知用户 —— 静默丢弃会让人以为「同步成功了」。
 */
export interface PluginSpec {
  /** 包名（含 `@scope/` 前缀）。 */
  name: string
  /** 传给 `dsh plugin add` 的完整参数（`name` 或 `name@spec`）。 */
  target: string
  /** profile 里记录的原始 spec（可能是版本号 / github: / git+https: / link:）。 */
  spec?: string
  /** true = 指向本机盘符的本地路径，已跳过。 */
  local: boolean
}

/**
 * 读本地 web profile 的 package.json。
 * 读不到时返回 undefined（远端引导器会跳过插件同步，不影响 server 启动）。
 */
export function readWebProfile(profileDir = webProfileDir()): ProfilePackage | undefined {
  const file = path.join(profileDir, 'package.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ProfilePackage
  } catch {
    return undefined
  }
}

/**
 * spec 是不是「本机路径」。
 *
 * 只有 `link:` / `file:` / `portal:` 三种协议可能是本地路径；其余（版本范围、`github:`、
 * `git+https:`、`npm:` 别名）都是 pnpm 能从 registry / git 解析的，原样透传。
 * 判定本地路径看的是「盘符 / 反斜杠 / 绝对路径 / 相对路径」这些特征，避免把
 * `file:vendor/x.tgz` 这种恰好能带过去的相对路径误杀（它在远端 profile 里同样相对存在）。
 */
export function isLocalSpec(spec: string | undefined): boolean {
  if (spec === undefined) return false
  const match = /^(link|file|portal):(.+)$/.exec(spec.trim())
  if (match === null) return false
  const rest = match[2] ?? ''
  // Windows 盘符（E:/ 或 E:\）或任何反斜杠 —— 这是最典型、也最容易污染远端的情形。
  if (/^[A-Za-z]:[\\/]/.test(rest)) return true
  if (rest.includes('\\')) return true
  // `link:` 只能指向本机绝对路径（pnpm 的 link: 协议本身就是本机目录引用），一律跳过。
  if (match[1] === 'link') return true
  // `file:` 的绝对路径同样是本机路径；相对路径保留（远端 profile 里相对位置一致）。
  return rest.startsWith('/') || rest.startsWith('~')
}

/**
 * 需要同步到远端的插件安装目标。
 *
 * 规则：
 * - 来自 `dependencies` 与 `dsh.profile.bundles`（两者取并集：bundles 里可能有 link: 形式的本地包）
 * - 排除 `@deepseek-ai/*`（DSH 内置 bundle，远端安装 dsh 时自带）
 * - 排除本插件自身（由引导器用 tarball / git 单独安装）
 * - 保留原始 spec（版本号 / github: / git+https:），只把本机盘符路径标成 local
 */
export function collectPluginSpecs(profile: ProfilePackage | undefined, options: PluginSyncOptions = {}): PluginSpec[] {
  if (profile === undefined) return []
  const exclude = new Set([SELF_PACKAGE, ...(options.exclude ?? [])])
  const only = options.only === undefined ? undefined : new Set(options.only)
  const out = new Map<string, PluginSpec>()
  const consider = (name: string, spec: string | undefined): void => {
    if (name === '' || exclude.has(name)) return
    if (name.startsWith('@deepseek-ai/')) return
    if (only !== undefined && !only.has(name)) return
    if (out.has(name)) return
    const local = isLocalSpec(spec)
    const trimmed = spec?.trim()
    out.set(name, {
      name,
      // spec 缺省或空串时只传包名，交给 pnpm 用默认 tag（local 的反正会被跳过）。
      target: trimmed === undefined || trimmed === '' ? name : `${name}@${trimmed}`,
      ...(trimmed === undefined || trimmed === '' ? {} : { spec: trimmed }),
      local
    })
  }
  for (const [name, spec] of Object.entries(profile.dependencies ?? {})) consider(name, spec)
  for (const name of profile.dsh?.profile?.bundles ?? []) consider(name, profile.dependencies?.[name])
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 需要同步到远端的插件包名（不含本机路径那些）。
 * 保留这个函数是因为前端「属性」弹窗与主机视图只需要名字。
 */
export function collectPluginPackages(profile: ProfilePackage | undefined, options: PluginSyncOptions = {}): string[] {
  return collectPluginSpecs(profile, options)
    .filter((entry) => !entry.local)
    .map((entry) => entry.name)
}

/** 要同步的配置文件（已过滤 Windows 路径）。读不到 / 不是 JSON / YAML 文本就跳过。 */
export function collectProfileFiles(profileDir = webProfileDir()): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = []
  for (const name of SYNC_FILES) {
    const file = path.join(profileDir, name)
    if (!existsSync(file)) continue
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    // JSON 配置按结构过滤（能精确删字段）；YAML / 其他文本按行过滤含盘符的行。
    if (name.endsWith('.json')) {
      try {
        const parsed = filterWindowsPaths(JSON.parse(content) as unknown)
        content = `${JSON.stringify(parsed, null, 2)}\n`
      } catch {
        continue
      }
    } else {
      content = content
        .split('\n')
        .filter((line) => !/^\s*[\w.-]*(path|dir|directory|root|folder|file|home|cache)\s*[:=]/i.test(line) || !/[A-Za-z]:[\\/]|\\\\/.test(line))
        .join('\n')
    }
    out.push({ path: `$HOME/.dsh/profiles/web/${name}`, content })
  }
  return out
}

// ---------------------------------------------------------------- 远端现状：增量 Diff 与残留清理

/**
 * 远端 profile 的当前状态（从远端 `~/.dsh/profiles/web/package.json` 解析而来）。
 *
 * 之所以要读远端：`dsh plugin add` 是 pnpm 直通，**每次都完整解析依赖**，哪怕包已经装好
 * 且版本一致。插件多的时候（10+ 个，其中还有 git 源）一次「立即同步」要跑几分钟。
 * 有了这份现状，就能把「已是最新」的包整批跳过，只对真正有差异的包调用 pnpm。
 */
export interface RemoteProfileState {
  /** `dependencies` 里的包名 → 原始 spec。 */
  dependencies: Record<string, string>
  /** `dsh.profile.bundles` 里的包名（保序）。 */
  bundles: string[]
}

/** 解析远端 package.json 文本；读不到 / 不是 JSON 时返回空状态。 */
export function parseRemoteProfile(text: string): RemoteProfileState {
  const empty: RemoteProfileState = { dependencies: {}, bundles: [] }
  if (text.trim() === '') return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return empty
  }
  if (parsed === null || typeof parsed !== 'object') return empty
  const record = parsed as {
    dependencies?: unknown
    dsh?: { profile?: { bundles?: unknown } }
  }
  const dependencies: Record<string, string> = {}
  if (record.dependencies !== null && typeof record.dependencies === 'object') {
    for (const [name, spec] of Object.entries(record.dependencies as Record<string, unknown>)) {
      if (typeof spec === 'string') dependencies[name] = spec
    }
  }
  const rawBundles = record.dsh?.profile?.bundles
  const bundles = Array.isArray(rawBundles) ? rawBundles.filter((item): item is string => typeof item === 'string') : []
  return { dependencies, bundles }
}

/**
 * 判断远端已装的 spec 与本地目标 spec 是否「等价」，等价即无需重装。
 *
 * 只做保守判定 —— **宁可多装一次，也不能误判成已是最新**（漏装会让远端少一个插件，
 * 而多装一次只是慢一点）。因此：
 * - 目标 spec 缺省（`pkg`）→ 无法比较版本，一律视为需要安装；
 * - `github:` / `git+` / `link:` / `file:` / `npm:` / `workspace:` / `http(s)://` / 路径
 *   这类非版本号 spec，**只有字符串完全相同**才算等价（git 源的分支可能被 force-push，
 *   远端 lockfile 里的 commit 与本地写的分支不是同一回事，不能猜）；
 * - 纯版本号 / 版本范围（`^1.2.3`、`~1.2`、`1.2.3`、`*`、`latest`）→ 看远端 spec
 *   是否**满足**目标范围（远端可能被 pnpm 归一成具体版本号 `1.2.3`）。
 */
export function specEquivalent(remoteSpec: string | undefined, targetSpec: string | undefined): boolean {
  if (remoteSpec === undefined || targetSpec === undefined) return false
  const remote = remoteSpec.trim()
  const target = targetSpec.trim()
  if (remote === '' || target === '') return false
  if (remote === target) return true
  if (!isVersionRange(target) || !isVersionRange(remote)) return false
  return satisfiesRange(remote, target)
}

/** spec 是否是「纯版本号 / 版本范围」（而非 git / 路径 / 别名协议）。 */
export function isVersionRange(spec: string): boolean {
  const trimmed = spec.trim()
  if (trimmed === '') return false
  // 任何协议前缀（`github:`、`git+https:`、`file:`、`link:`、`npm:`、`workspace:`）都不是版本号。
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false
  if (trimmed.includes('/') || trimmed.includes('\\')) return false
  return /^[\s]*[v=]?\s*[\d*^~<>=|.xX-]+(\s*[-|]\s*[\s\d.*^~<>=xX-]+)*$/.test(trimmed)
}

/** 从 `^1.2.3` / `~1.2` / `1.2.3` / `*` 里取出可比较的部分。 */
function parseVersion(spec: string): { op: string; parts: number[] } | undefined {
  const match = /^[\s]*([v=^~<>=]*)[\s]*([\d.*xX-]+)/.exec(spec.trim())
  if (match === null) return undefined
  const op = match[1] ?? ''
  const raw = (match[2] ?? '').replace(/[xX*]/g, '0')
  const parts = raw
    .split('.')
    .map((item) => Number.parseInt(item.replace(/[^\d]/g, ''), 10))
    .filter((item) => Number.isFinite(item))
  if (parts.length === 0) return undefined
  return { op, parts }
}

/**
 * 判断 `version` 是否满足 `range`。
 *
 * 只支持 npm 最常见的几种：精确、`^`、`~`、`>=` / `>` / `<=` / `<`、`*` / `latest`。
 * 复杂范围（`||`、` - `、多个 `<` 组合）一律返回 false —— 交给「重装一次」兜底，
 * 宁可多跑一次 pnpm 也不能因为解析不全而漏装。
 */
export function satisfiesRange(version: string, range: string): boolean {
  const trimmedRange = range.trim()
  if (trimmedRange === '' || trimmedRange === '*' || trimmedRange === 'latest' || trimmedRange === 'x') return true
  if (/[|]/.test(trimmedRange) || /\s-\s/.test(trimmedRange)) return false
  const left = parseVersion(trimmedRange)
  const right = parseVersion(version)
  if (left === undefined || right === undefined) return false
  const cmp = compareParts(right.parts, left.parts)
  const op = left.op
  if (op === '^') {
    // ^1.2.3 → >=1.2.3 <2.0.0（0.x 特殊：^0.2.3 → >=0.2.3 <0.3.0）。
    if (cmp < 0) return false
    const major = left.parts[0] ?? 0
    if (major > 0) return (right.parts[0] ?? 0) === major
    const minor = left.parts[1] ?? 0
    if (minor > 0) return (right.parts[0] ?? 0) === 0 && (right.parts[1] ?? 0) === minor
    return (right.parts[0] ?? 0) === 0 && (right.parts[1] ?? 0) === 0
  }
  if (op === '~') {
    if (cmp < 0) return false
    return (right.parts[0] ?? 0) === (left.parts[0] ?? 0) && (right.parts[1] ?? 0) === (left.parts[1] ?? 0)
  }
  if (op === '>=') return cmp >= 0
  if (op === '>') return cmp > 0
  if (op === '<=') return cmp <= 0
  if (op === '<') return cmp < 0
  if (op === '=' || op === 'v' || op === '') return cmp === 0
  return false
}

/** 逐段比较版本号（缺失段按 0 补）。 */
function compareParts(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/** 一个待安装的插件在增量同步里的分类。 */
export interface PluginDiff {
  /** 远端没有 / 版本不一致，需要执行 `dsh plugin add`。 */
  missing: PluginInstallSpec[]
  /** 远端已有且等价，跳过（省掉一次 pnpm 解析）。 */
  upToDate: string[]
  /** 指向本机盘符，远端装不了。 */
  skipped: string[]
}

/**
 * 把本地目标清单与远端现状做差。
 *
 * 判定顺序：
 * 1. `local` → `skipped`（本机路径，远端不可能存在）；
 * 2. 远端 `dependencies` 里没有 → `missing`；
 * 3. 有但 spec 不等价 → `missing`（用新 spec 覆盖）；
 * 4. 否则 → `upToDate`。
 */
export function diffPluginSpecs(specs: readonly PluginInstallSpec[], remote: RemoteProfileState | undefined): PluginDiff {
  const diff: PluginDiff = { missing: [], upToDate: [], skipped: [] }
  for (const entry of specs) {
    if (entry.local) {
      diff.skipped.push(entry.name)
      continue
    }
    const remoteSpec = remote?.dependencies[entry.name]
    if (remoteSpec === undefined) {
      diff.missing.push(entry)
      continue
    }
    // entry.spec 缺省时（本地只写了包名）无法判断版本，保守重装。
    if (entry.spec === undefined) {
      diff.missing.push(entry)
      continue
    }
    if (specEquivalent(remoteSpec, entry.spec)) diff.upToDate.push(entry.name)
    else diff.missing.push(entry)
  }
  return diff
}

/**
 * 计算远端需要清理的残留插件。
 *
 * 规则（用户确认）：**远端当前状态 vs 当前生效白名单**。
 * 远端 `dependencies` 或 `dsh.profile.bundles` 里出现、但**不在 `targets` 内**、
 * 且不属于核心包的，一律清理。典型场景：曾经同步过 `dsh-ops`，后来它被移出白名单，
 * 于是永久留在远端 profile 里，每次启动都 `ERR_MODULE_NOT_FOUND`。
 *
 * 保护名单：
 * - `@deepseek-ai/*`：DSH 内置 bundle，由 dsh 自己管理；
 * - 本插件自身：由引导器单独安装，不在白名单里也不能删；
 * - 空串 / 非包名（防御脏数据）。
 */
export function stalePlugins(
  remote: RemoteProfileState | undefined,
  targets: readonly string[],
  options: { exclude?: readonly string[] } = {}
): string[] {
  if (remote === undefined) return []
  const keep = new Set([...targets, SELF_PACKAGE, ...(options.exclude ?? [])])
  const out = new Set<string>()
  const consider = (name: string): void => {
    if (name === '' || keep.has(name)) return
    if (name.startsWith('@deepseek-ai/')) return
    // 只清理看起来像包名的条目（防止远端文件被写坏时误删任意字符串）。
    if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) return
    out.add(name)
  }
  for (const name of Object.keys(remote.dependencies)) consider(name)
  for (const name of remote.bundles) consider(name)
  return [...out].sort((a, b) => a.localeCompare(b))
}

/** 构造一个 PluginSyncSource（引导器消费）。 */
export function createPluginSyncSource(options: PluginSyncOptions = {}): PluginSyncSource {
  const dir = options.profileDir ?? webProfileDir()
  return {
    async packages() {
      return collectPluginPackages(readWebProfile(dir), options)
    },
    async specs() {
      return collectPluginSpecs(readWebProfile(dir), options)
    },
    async files() {
      return options.syncFiles === false ? [] : collectProfileFiles(dir)
    }
  }
}
