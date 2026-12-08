/*
 * @Description: 插件偏好设置（忽略规则、接管「添加工作区」、接管「文件」侧栏、「侧边栏」管理页）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/prefs.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { renameWithRetry } from './fs-atomic.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pluginRoot } from './paths.js'
import { DEFAULT_SIDEBAR_PREFS, mergeSidebarPrefs, normalizeSidebarPrefs, type SidebarPrefs, type SidebarPrefsPatch } from './wire/sidebar-prefs.js'
import { pluginListOf } from './remote-server/config.js'
import { defaultExcludeNames } from './remote-server/plugin-catalog.js'

export interface Prefs {
  /** 用户追加的忽略规则（.gitignore 写法），叠加在内置默认规则之后。 */
  ignore: string[]
  /**
   * 接管「添加工作区」（侧栏按钮 / 首页 / 快捷键），弹出本插件的本地 + 远程弹窗。
   * 默认开启；关闭后恢复 DSH 原来的选择器（刷新页面生效）。
   */
  takeoverAddWorkspace: boolean
  /**
   * 接管 DSH 自带的「文件」侧栏（kind files），换成本插件的「文件管理」。默认开启；
   * 其他插件（如 better-sidebar）已接管时不抢，只提示。
   */
  takeoverFilesSidebar: boolean
  /** 「侧边栏」管理页的偏好（标签开关、文件关联、外观等，见 wire/sidebar-prefs.ts）。 */
  sidebar: SidebarPrefs
  /**
   * 全局「默认不同步到远端」的插件包名（跨所有主机）。
   *
   * 只在主机**没有**显式 `syncPlugins` 时生效：那时「全量同步」的实际含义是
   * 「全量减去这份排除列表」。主机一旦保存过自己的白名单，就以主机为准。
   *
   * 缺字段时用 `defaultExcludeNames()` 兜底；显式写 `[]` 表示「什么都不排除」
   * （回到老的全量行为）—— 这两种情况必须区分，否则用户清空列表会退化成默认值。
   */
  defaultExcludeSyncPlugins: string[]
}

const DEFAULTS: Prefs = {
  ignore: [],
  takeoverAddWorkspace: true,
  takeoverFilesSidebar: true,
  sidebar: DEFAULT_SIDEBAR_PREFS,
  defaultExcludeSyncPlugins: defaultExcludeNames()
}

export function prefsFile(): string {
  return path.join(pluginRoot(), 'prefs.json')
}

export class PrefsStore {
  private data: Prefs | undefined
  private listeners = new Set<(prefs: Prefs) => void>()

  /** 偏好保存后通知（宿主端功能按偏好即时注册 / 撤销，如 open_in_sidebar）。返回取消订阅。 */
  subscribe(listener: (prefs: Prefs) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get(): Prefs {
    if (this.data !== undefined) return this.data
    const file = prefsFile()
    if (!existsSync(file)) return (this.data = { ...DEFAULTS })
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Prefs>
      this.data = {
        ignore: Array.isArray(parsed.ignore) ? parsed.ignore.filter((s): s is string => typeof s === 'string') : [],
        takeoverAddWorkspace: parsed.takeoverAddWorkspace !== false,
        takeoverFilesSidebar: parsed.takeoverFilesSidebar !== false,
        sidebar: normalizeSidebarPrefs(parsed.sidebar),
        // 缺字段 → 用内置默认名单；显式 [] → 保持为空（用户主动清空过）。
        defaultExcludeSyncPlugins: pluginListOf(parsed.defaultExcludeSyncPlugins) ?? defaultExcludeNames()
      }
    } catch {
      // 偏好文件损坏不应影响主功能：退回默认值（下次保存会覆盖修复）。
      this.data = { ...DEFAULTS }
    }
    return this.data
  }

  setIgnore(rules: string[]): Prefs {
    const cleaned = rules.map((r) => r.trim()).filter((r) => r !== '')
    return this.save({ ...this.get(), ignore: cleaned })
  }

  setTakeover(enabled: boolean): Prefs {
    return this.save({ ...this.get(), takeoverAddWorkspace: enabled })
  }

  setFilesTakeover(enabled: boolean): Prefs {
    return this.save({ ...this.get(), takeoverFilesSidebar: enabled })
  }

  setSidebar(patch: SidebarPrefsPatch): Prefs {
    const current = this.get()
    return this.save({ ...current, sidebar: mergeSidebarPrefs(current.sidebar, patch) })
  }

  /** 写全局「默认不同步」插件清单（空数组 = 什么都不排除）。 */
  setDefaultExcludeSyncPlugins(list: readonly string[]): Prefs {
    return this.save({ ...this.get(), defaultExcludeSyncPlugins: pluginListOf(list) ?? [] })
  }

  /** 恢复内置默认排除名单。 */
  resetDefaultExcludeSyncPlugins(): Prefs {
    return this.save({ ...this.get(), defaultExcludeSyncPlugins: defaultExcludeNames() })
  }

  private save(next: Prefs): Prefs {
    const file = prefsFile()
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameWithRetry(tmp, file)
    this.data = next
    // 监听方出错不能影响保存结果（偏好已落盘）。
    for (const listener of [...this.listeners]) {
      try {
        listener(next)
      } catch {
        /* 忽略 */
      }
    }
    return next
  }
}
