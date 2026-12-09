/*
 * @Description: 「插件」页的「本地」视图 —— 本机已装插件的启用 / 自动同步开关
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/local-plugins.ts
 *
 * 数据源（这是本模块最关键的约定）：**磁盘 / 配置里已安装的第三方插件清单**，
 * 再合并宿主 pluginManager 的运行时状态。
 *
 * 为什么不能直接用 `pluginManager.listPlugins()` 当列表：
 * 1. 它读的是 Cordis Loader 的**运行态条目**，插件被禁用后会被 HMR 摘掉，
 *    于是「禁用 → 从列表消失 → 再也点不回来」；
 * 2. 它会把 `cordis:include` 之类宿主内部配置项一起列出来（Loader 条目 ≠ 已安装插件）。
 *
 * 因此：清单来自 profile `package.json`（`dependencies` + `dsh.profile.bundles`），
 * 运行时只负责补充「有没有在跑 / 能不能改 / 展示标题」。
 *
 * - 本地启用：`setPluginEnabled(entryId, enabled)` 写 profile 补丁并热重载，整个 profile 生效；
 * - 自动同步：映射到全局 `defaultExcludeSyncPlugins`（开 = 不在排除名单里）。
 *   纯本地 UI / 依赖本机磁盘的插件（见 remote-server/plugin-catalog.ts）默认关。
 */
import type { PluginManagerToggleLike, PluginRowLike } from './better-sidebar.js'
import { isLocalOnlyPlugin } from './remote-server/plugin-catalog.js'
import { collectPluginSpecs, readWebProfile, SELF_PACKAGE, type PluginSpec } from './remote-server/plugin-sync.js'
import type { LocalPluginRow, LocalPluginsView } from './wire/remote-server.js'

/** 宿主行里本模块额外用到的展示元数据（LocalizedText：字符串或 { en, zh, ... }）。 */
interface PluginRowWithMeta extends PluginRowLike {
  meta?: { title?: unknown; description?: unknown }
  /** 未来的宿主可能直接给出内置标记；老宿主没有这个字段，见 `isSystemPlugin`。 */
  isBuiltin?: unknown
}

/** DSH 内置包的 scope：`@deepseek-ai/dsh-client-ui-sidebar-*` 之类全是系统组件。 */
const BUILTIN_SCOPE = '@deepseek-ai/'

/**
 * 是不是 DSH 自带的系统组件（不该出现在「本地」插件列表里）。
 *
 * 宿主 `PluginInventoryEntry` 没有 `isBuiltin` 字段，内置件只能靠包名识别：
 * ① `@deepseek-ai/*` 全部是随 dsh 发布的内置 bundle（120 多个 UI 组件就在这里）；
 * ② 若宿主将来真的给出 `isBuiltin`，一律按它判。
 * 与远端同步的过滤规则（`collectPluginSpecs`）保持一致，避免两处口径不同。
 */
export function isSystemPlugin(name: string, isBuiltin?: unknown): boolean {
  if (isBuiltin === true) return true
  return name.startsWith(BUILTIN_SCOPE)
}

/**
 * 宿主内部配置项（不是「已安装的第三方插件」）。
 *
 * 典型是 `cordis:include`（profile 根 Include）与 `cordis:group`：
 * 它们在 Loader 里是一条条目，但用户既不能也不该在这里启停它们。
 * 判据是 Cordis 的保留前缀 `cordis:` 与空名 —— 包名里不可能出现冒号。
 */
export function isInternalEntry(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '') return true
  return trimmed.startsWith('cordis:')
}

/** 宿主 pluginManager 是否提供 listPlugins（精简部署可能整块缺席）。 */
function usable(pm: PluginManagerToggleLike | undefined): pm is PluginManagerToggleLike {
  return pm !== undefined && typeof pm.listPlugins === 'function'
}

/** 取出 listPlugins 并保证非空（usable 已经判过，这里只是让 TS 收窄）。 */
function listOf(pm: PluginManagerToggleLike): () => Promise<PluginRowLike[]> {
  const list = pm.listPlugins
  if (typeof list !== 'function') throw new LocalPluginError('宿主插件管理器（pluginManager）不可用，请到宿主「插件」页手动处理。')
  return async () => await list.call(pm)
}

/** 只保留字符串或「字符串值组成的对象」，其余一律丢弃（脏元数据不该让整页崩掉）。 */
function localized(value: unknown): string | Record<string, string> | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string' && item !== '') out[key] = item
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 磁盘上的一个已安装插件（来自 profile，不含本机路径包与内置件）。 */
export interface InstalledPlugin {
  name: string
  /** profile 里记录的原始 spec（版本范围 / github: 等）。 */
  spec?: string
}

/**
 * 读「磁盘 / 配置里已安装的第三方插件清单」。
 *
 * 与「立即同步插件」实际会推送的清单同源（`collectPluginSpecs`）：
 * 内置 `@deepseek-ai/*`、本插件自身、指向本机盘符的 `link:` / `file:` 都不算。
 * profile 读不到时返回空数组（界面退回纯运行时视图）。
 */
export function readInstalledPlugins(profileDir?: string): InstalledPlugin[] {
  let specs: PluginSpec[]
  try {
    specs = collectPluginSpecs(readWebProfile(profileDir))
  } catch {
    return []
  }
  return specs.filter((entry) => !entry.local).map((entry) => ({ name: entry.name, ...(entry.spec === undefined ? {} : { spec: entry.spec }) }))
}

/** 运行时行按包名建索引（同名只留第一行，避免脏数据重复展示）。 */
function indexRuntime(rows: readonly PluginRowWithMeta[]): Map<string, PluginRowWithMeta> {
  const map = new Map<string, PluginRowWithMeta>()
  for (const row of rows) {
    const name = typeof row.moduleName === 'string' && row.moduleName !== '' ? row.moduleName : row.entryId
    if (isInternalEntry(name) || isSystemPlugin(name, row.isBuiltin)) continue
    if (!map.has(name)) map.set(name, row)
  }
  return map
}

/**
 * 读一次本机插件清单。
 *
 * 合并规则：
 * - **磁盘清单是主体**：已安装的插件全部出现，被禁用 / 运行时缺席的也留在列表里；
 * - 运行时只补充 `entryId` / 是否真的在跑 / 只读原因 / 展示元数据；
 * - 磁盘清单读不到时退回纯运行时视图（保证老部署 / 精简部署仍然可用）。
 *
 * 宿主 pluginManager 缺席时返回 `available: false`（界面引导去宿主插件页），
 * 但仍然给出磁盘清单，让用户至少看得见「装了哪些」。
 */
export async function readLocalPlugins(
  pm: PluginManagerToggleLike | undefined,
  exclude: readonly string[],
  options: { profileDir?: string } = {}
): Promise<LocalPluginsView> {
  const installed = readInstalledPlugins(options.profileDir)
  const usablePm = usable(pm)
  let runtime: Map<string, PluginRowWithMeta> | undefined
  if (usablePm) {
    try {
      runtime = indexRuntime((await listOf(pm)()) as PluginRowWithMeta[])
    } catch {
      runtime = undefined
    }
  }
  const excluded = new Set(exclude)
  // 远端同步候选：与「立即同步插件」实际会装的清单同源（内置 @deepseek-ai/* 与本机路径包不在内）。
  const syncableSet = new Set(installed.map((entry) => entry.name))

  // 名字来源：磁盘清单 + 运行时里磁盘没登记但正在跑的第三方条目（例如 link: 安装的）。
  const names: string[] = []
  const seen = new Set<string>()
  const consider = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    names.push(name)
  }
  for (const entry of installed) consider(entry.name)
  for (const name of runtime?.keys() ?? []) consider(name)

  const out: LocalPluginRow[] = []
  for (const name of names) {
    const row = runtime?.get(name)
    // 运行时缺席（被禁用 / 被 HMR 摘掉）时，按磁盘登记视为「已安装但未启动」。
    const enabled = row === undefined ? true : row.enabled !== false
    const running = row !== undefined && row.enabled !== false
    const title = localized(row?.meta?.title)
    const description = localized(row?.meta?.description)
    // 本插件自身**不能**被禁用：它提供 SSH 隧道、远端 Server 托管与工具归属补丁，
    // 禁用后所有远程工作区立即失效，而且没有入口能再改回来（本页面由它提供）。
    // 这里标成只读，让前端把开关置灰并给出原因，而不是让用户点了才发现不可用。
    const readOnlyReason =
      name === SELF_PACKAGE
        ? '本插件提供远程工作区、SSH 隧道与远端插件管理，禁用后远程功能会立即失效，因此不允许在这里关闭。'
        : row?.readOnlyReason
    out.push({
      entryId: row?.entryId ?? name,
      name,
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      enabled,
      running,
      ...(readOnlyReason === undefined ? {} : { readOnlyReason }),
      sync: syncableSet.has(name) && !excluded.has(name),
      syncable: syncableSet.has(name),
      localOnly: isLocalOnlyPlugin(name)
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return { available: usablePm && runtime !== undefined, rows: out, excluded: [...exclude] }
}

export class LocalPluginError extends Error {}

/**
 * 启用 / 禁用某个本机插件。
 *
 * entryId 每次重新从 listPlugins 取（不信任浏览器传来的 id），只读行直接拒绝。
 * 若该插件当前被禁用（运行时已无条目），先按磁盘清单启用一次，再找到新条目 id 关闭它 ——
 * 这样「禁用后仍能从列表里重新启用」才成立。
 *
 * @throws LocalPluginError pluginManager 不可用、找不到该行或该行只读
 */
export async function setLocalPluginEnabled(
  pm: PluginManagerToggleLike | undefined,
  entryId: string,
  enabled: boolean
): Promise<{ application: string; error?: string }> {
  if (!usable(pm) || typeof pm.setPluginEnabled !== 'function') {
    throw new LocalPluginError('宿主插件管理器（pluginManager）不可用，请到宿主「插件」页手动处理。')
  }
  const rows = (await listOf(pm)()) as PluginRowLike[]
  let row = rows.find((item) => item.entryId === entryId)
  // 禁用的插件在运行时里没有条目（被 HMR 摘掉了）：按包名找，找不到就先启用一次拿到条目 id。
  if (row === undefined) {
    const byName = rows.find((item) => item.moduleName === entryId)
    if (byName === undefined) throw new LocalPluginError('插件列表已变化，请刷新后重试。')
    row = byName
  }
  // 本插件自身一律拒绝：前端已置灰，这里是绕过 UI 时的兜底。
  // 一旦禁用，本页面本身也会随之失效，用户将失去所有恢复入口。
  if (row.moduleName === SELF_PACKAGE || row.entryId === SELF_PACKAGE) {
    throw new LocalPluginError(
      '本插件提供远程工作区、SSH 隧道与远端插件管理，不能在这里禁用（禁用后远程功能会立即失效且无法从此处恢复）。'
    )
  }
  if (row.readOnlyReason !== undefined) {
    throw new LocalPluginError(`宿主不允许在此修改该插件（${row.readOnlyReason}），请到宿主「插件」页手动处理。`)
  }
  const result = await pm.setPluginEnabled(row.entryId, enabled)
  const application = typeof result?.application === 'string' ? result.application : 'failed'
  const error =
    application === 'failed'
      ? [result?.error?.code, result?.error?.diagnostic].filter((s) => typeof s === 'string' && s !== '').join(': ') || '未知错误'
      : undefined
  return { application, ...(error === undefined ? {} : { error }) }
}
