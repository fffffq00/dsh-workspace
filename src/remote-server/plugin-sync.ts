/*
 * @Description: 本地 web profile 的插件清单与配置同步来源
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/plugin-sync.ts
 *
 * 只读本地 `~/.dsh/profiles/web`：把 dependencies 里的第三方插件（排除本插件自身与
 * @deepseek-ai/* 内置 bundle）整理成远端要装的包名；把 cordis.patch.yml 之类的小配置文件
 * 过滤掉 Windows 专属路径后同步过去。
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
 * 需要同步到远端的插件包名。
 *
 * 规则：
 * - 来自 `dependencies` 与 `dsh.profile.bundles`（两者取并集：bundles 里可能有 link: 形式的本地包）
 * - 排除 `@deepseek-ai/*`（DSH 内置 bundle，远端安装 dsh 时自带）
 * - 排除本插件自身（由引导器用 tarball / git 单独安装）
 * - 排除 `link:` / `file:` 协议 —— 那是本机路径，远端根本装不上
 */
export function collectPluginPackages(profile: ProfilePackage | undefined, options: PluginSyncOptions = {}): string[] {
  if (profile === undefined) return []
  const exclude = new Set([SELF_PACKAGE, ...(options.exclude ?? [])])
  const out = new Set<string>()
  const consider = (name: string, spec: string | undefined): void => {
    if (name === '' || exclude.has(name)) return
    if (name.startsWith('@deepseek-ai/')) return
    if (spec !== undefined && /^(link|file|portal):/.test(spec)) return
    out.add(name)
  }
  for (const [name, spec] of Object.entries(profile.dependencies ?? {})) consider(name, spec)
  for (const name of profile.dsh?.profile?.bundles ?? []) consider(name, profile.dependencies?.[name])
  return [...out].sort()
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
    async files() {
      return options.syncFiles === false ? [] : collectProfileFiles(dir)
    }
  }
}
