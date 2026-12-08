/*
 * @Description: 远端插件目录：哪些插件默认不值得同步到远端主机
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/plugin-catalog.ts
 *
 * 「按需同步」的核心是**默认值合理**：本机 profile 里往往装了一堆纯界面 / 宿主侧
 * 插件（技能中枢、记忆面板、插件管理器……），它们要么没有服务端逻辑、要么只服务于
 * 本地会话，装到内网 GPU 节点上纯属浪费带宽和启动时间，还可能因为缺少本地依赖而
 * 报错刷屏。
 *
 * 这里只提供**默认勾选**的依据，绝不硬拦：用户在「插件」页勾上了就照装。
 * 所有函数都是纯函数，方便单测。
 */

/** 归因失败时使用的占位插件名（定义在 wire 里，前后端共用）。 */
export { UNKNOWN_PLUGIN } from '../wire/remote-server.js'

/** 默认不同步的插件及原因（原因会直接展示给用户）。 */
export interface LocalOnlyPlugin {
  name: string
  /** 为什么默认不同步（UI 提示文案用中文，界面翻译在 locale 里另配）。 */
  reason: string
}

/**
 * 纯 UI / 本地宿主类插件名单。
 *
 * 判定标准（任一即可）：
 * 1. 只注册前端界面（侧边栏面板、设置卡片），远端没有浏览器就没有意义；
 * 2. 只操作**本机**磁盘 / 本机进程（插件管理器、回滚、本地技能目录）；
 * 3. 是会话侧的上下文处理（记忆、上下文压缩），远端不跑对话。
 */
export const LOCAL_ONLY_PLUGINS: readonly LocalOnlyPlugin[] = Object.freeze([
  { name: '@yh4922/dsh-workspace', reason: '本插件自身，由引导器单独安装' },
  { name: 'dsh-plugin', reason: '插件管理器，只在本地界面使用' },
  { name: 'dsh-skill-hub', reason: '技能中枢是纯界面插件' },
  { name: 'dsh-rewind-plugin', reason: '会话回滚只作用于本地会话' },
  { name: 'dsh-turn-rewind', reason: '按轮回滚只作用于本地会话' },
  { name: 'dsh-progress-rules', reason: '进度规则是纯本地会话侧的界面增强' },
  { name: 'dsh-memory-context-lab', reason: '记忆面板是纯界面插件' },
  { name: 'dsh-mnemon', reason: '记忆服务只服务本地会话' },
  { name: 'billion-context', reason: '上下文压缩只作用于本地会话' },
  { name: 'dsh-free-search', reason: '联网搜索依赖本地 API Key，远端内网不可用' }
])

/**
 * 默认「不同步到远端」的包名清单（全局配置 `defaultExcludeSyncPlugins` 的初值）。
 *
 * 与 `LOCAL_ONLY_PLUGINS` 的差别只有一条：**排除本插件自身**。
 * 它永远不是同步候选（`collectPluginSpecs` 里硬排除），列进「默认排除」只会让
 * 全局配置页多出一行永远没用的条目。
 */
export function defaultExcludeNames(): string[] {
  return LOCAL_ONLY_PLUGINS.filter((entry) => entry.name !== '@yh4922/dsh-workspace').map((entry) => entry.name)
}

const LOCAL_ONLY_NAMES: ReadonlySet<string> = new Set(LOCAL_ONLY_PLUGINS.map((entry) => entry.name))

/** 该包名是否属于「默认不同步」名单。 */
export function isLocalOnlyPlugin(name: string): boolean {
  return LOCAL_ONLY_NAMES.has(name)
}

/** 该包名默认不同步的原因；不在名单里返回 undefined。 */
export function localOnlyReason(name: string): string | undefined {
  return LOCAL_ONLY_PLUGINS.find((entry) => entry.name === name)?.reason
}

/**
 * 从「本机可同步的插件清单」推出默认勾选结果。
 *
 * 返回的每一项都带 `defaultOn` 与 `reason`，UI 直接渲染即可；
 * 顺序保持传入顺序（调用方已按名字排序）。
 */
export interface PluginCatalogEntry {
  name: string
  /** 默认是否勾选（= 是否建议同步）。 */
  defaultOn: boolean
  /** 默认不勾选的原因；默认勾选时为 undefined。 */
  reason?: string
}

export function pluginCatalog(available: readonly string[]): PluginCatalogEntry[] {
  return available.map((name) => {
    const reason = localOnlyReason(name)
    return reason === undefined ? { name, defaultOn: true } : { name, defaultOn: false, reason }
  })
}

/**
 * 默认勾选的插件名清单。
 *
 * 用于「新建主机」时预填 `syncPlugins`：老工作区不写这个字段（= 全量，行为不变），
 * 只有用户显式动过勾选才落盘。
 */
export function defaultSyncPlugins(available: readonly string[]): string[] {
  return available.filter((name) => !isLocalOnlyPlugin(name))
}
