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
import type { PluginSyncSource } from './bootstrapper.js'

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
