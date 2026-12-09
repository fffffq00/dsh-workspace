/*
 * @Description: 远端 DSH Server 模式的绑定配置（serverMode 扩展字段）与主机级去重键
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/config.ts
 *
 * 老工作区没有 server 字段时一律按 agentless 处理：本文件只负责把「缺字段 / 半截字段 /
 * 非法字段」归一成一份可用的配置，绝不改旧绑定的其余语义（路径、exec 根、标题都不动）。
 *
 * 单主机多工作区复用同一个远端进程：去重键是规范化的 `user@host:port`，
 * 与本地占位目录、远程目录都无关 —— 同一台机器上不同文件夹共享同一份 {remotePort, token}。
 */

/** 远端 Server 的子模式。 */
export type RemoteServerSubmode = 'full-proxy' | 'tool-offload'

/** 连接模式（含默认的轻量 SSH 模式）。 */
export type WorkspaceConnectionMode = 'agentless' | RemoteServerSubmode

/**
 * 远端安装 dsh-workspace 的来源。
 * 本插件尚未发布到公网 npm，所以默认必须由本地 `npm pack` 出 tarball 再上传安装；
 * 也允许填 Git 仓库地址（远端可访问外网时更省事）。
 */
export type WorkspaceInstallSource =
  | { kind: 'tarball' }
  | { kind: 'git'; url: string }
  | { kind: 'npm'; spec: string }

/** 绑定上的 serverMode 扩展字段（老工作区无此字段 = agentless）。 */
export interface RemoteServerConfig {
  enabled: boolean
  /** 默认 full-proxy。 */
  submode: RemoteServerSubmode
  /** 远端 `dsh web` 监听端口；未记录时由引导器探测 / 分配。 */
  remotePort?: number
  /** 本地隧道端口；未记录时由隧道管理器分配并在会话期间保持不变。 */
  localPort?: number
  /** 远端 `dsh web` 的进程级启动 token（每次启动都会变，必须从日志解析后回写）。 */
  token?: string
  /** tool-offload 端点的共享令牌（由引导器生成并注入远端守护进程环境）。 */
  offloadToken?: string
  /** 是否自动把本地 web profile 的插件清单同步到远端。 */
  autoSyncPlugins?: boolean
  /**
   * 是否自动把本机的登录凭据（`~/.dsh/.credentials.yaml`）与模型配置
   * （`profiles/web/cordis.patch.yml`）同步到远端。**缺省为 true**：
   * 新装的远端没有凭据时一定会弹「开始使用」。
   */
  autoSyncProfile?: boolean
  /**
   * 是否把本次远程目录注册进远端工作区注册表并设为默认工作区。
   * **缺省为 true**：不注册就会弹「无法创建默认工作区」。
   */
  autoRegisterWorkspace?: boolean
  /** 是否同步本机全局记忆（默认 false，记忆带个人内容需显式开启）。 */
  syncMemory?: boolean
  /**
   * 该主机**额外单独勾选**的插件（包名）。
   *
   * 语义（与 `proxy` 一样是**主机级**设置，一次写回该主机下所有 Server 工作区）：
   * - 最终同步清单 = `本地自动同步清单` ∪ `本字段`（见 `effectiveSyncPlugins`）
   * - `undefined` / `[]` → 没有任何额外勾选，只用本地自动同步清单
   *
   * 注意名字是历史遗留：V0.6 之前这里表示「白名单」（undefined = 全量）。
   * 现在只存「本地没开自动同步、但这台机器要额外装」的那部分，避免与本地清单两份全量互相拉扯。
   */
  syncPlugins?: string[]
  /**
   * 该工作区**禁用**的插件包名（工作区级，与主机白名单是两个维度）。
   *
   * 缺省 / `undefined` = 全部启用。用「禁用」而不是「启用」：
   * 远端新装一个插件后应当自动生效，而不是要用户再回来勾一次。
   */
  disabledPlugins?: string[]
  /** 安装 dsh / 插件时内联的 HTTP 代理（例如 http://10.7.26.129:7890）；空 = 不用代理。 */
  proxy?: string
  /** 远端安装 dsh 的命令模板，默认 `npm install -g @deepseek-ai/dsh`。 */
  installCommand?: string
  /** 远端安装 dsh-workspace 的来源。 */
  workspaceSource?: WorkspaceInstallSource
  /** 自定义远端 dsh 可执行文件名 / 路径（默认 PATH 里的 dsh）。 */
  dshBin?: string
}

/** 新建工作区时的默认 serverMode 配置。 */
export const DEFAULT_SERVER_CONFIG: Readonly<RemoteServerConfig> = Object.freeze({
  enabled: true,
  submode: 'full-proxy',
  autoSyncPlugins: true,
  autoSyncProfile: true,
  autoRegisterWorkspace: true
})

/** agentless（未启用）时的占位配置。 */
export const AGENTLESS_CONFIG: Readonly<RemoteServerConfig> = Object.freeze({
  enabled: false,
  submode: 'full-proxy'
})

// ---------------------------------------------------------------- 同步开关判定

/**
 * 该配置是否需要把本机登录凭据与模型配置同步到远端。
 *
 * 只有 full-proxy 需要：它把整个 Web 会话转发过去，用户会在远端页面看到「开始使用」。
 * **tool-offload 永不同步** —— 该子模式不打开远端页面（对话与模型请求都在本地），
 * 远端只跑插件工具、走 `/_dshws_tools/*` 的 Bearer 令牌，用不到浏览器登录态；
 * 把本机密钥推到内网 GPU 节点只会扩大泄露面。
 */
export function shouldSyncProfile(config: RemoteServerConfig): boolean {
  if (config.enabled !== true) return false
  if (config.submode === 'tool-offload') return false
  return config.autoSyncProfile !== false
}

/**
 * 该配置是否需要把远程目录注册进远端工作区列表。
 *
 * 同样只对 full-proxy 有意义：tool-offload 下用户从不看远端工作区列表，
 * 写进去只会在远端 `~/.dsh` 里留一堆用不到的记录。
 */
export function shouldRegisterWorkspace(config: RemoteServerConfig): boolean {
  if (config.enabled !== true) return false
  if (config.submode === 'tool-offload') return false
  return config.autoRegisterWorkspace !== false
}

// ---------------------------------------------------------------- 插件同步清单（并集）/ 启用判定

/** 「本地自动同步清单」：本机可同步的候选减去全局「默认不同步」名单。 */
export function localAutoSyncPlugins(defaults: readonly string[], available: readonly string[]): string[] {
  if (defaults.length === 0) return [...available]
  const excluded = new Set(defaults)
  return available.filter((name) => !excluded.has(name))
}

/**
 * 迁移旧主机配置：从保存的清单里剔除「已经在本地自动同步里」的项，只留真正额外的。
 *
 * 老版本把这份清单当白名单用（往往是全量），并集语义下必须减掉基线，
 * 否则主机上会永久留着一份过期快照 —— 本地关掉自动同步的插件仍会被它继续装回远端。
 */
function withoutBaseline(list: readonly string[], baseline: readonly string[]): string[] {
  if (baseline.length === 0) return [...list]
  const base = new Set(baseline)
  return list.filter((name) => !base.has(name))
}

/**
 * 某插件最终是否会被同步到该主机。
 *
 * = `本地自动同步清单` ∪ `主机额外勾选`。本地清单变了，所有主机跟着变；
 * 主机额外勾选只增不减，不会被本地设置抹掉。
 */
export function pluginInWhitelist(
  config: RemoteServerConfig | undefined,
  name: string,
  defaults: readonly string[] = [],
  available: readonly string[] = []
): boolean {
  if (localAutoSyncPlugins(defaults, available).includes(name)) return true
  return config?.syncPlugins?.includes(name) === true
}

/** 按最终同步清单过滤一份插件清单（保序）。 */
export function filterByWhitelist(
  config: RemoteServerConfig | undefined,
  names: readonly string[],
  defaults: readonly string[] = [],
  available: readonly string[] = []
): string[] {
  if (config?.syncPlugins === undefined && defaults.length === 0) return [...names]
  const allowed = new Set(effectiveSyncPlugins(config, defaults, available))
  return names.filter((name) => allowed.has(name))
}

/**
 * 该工作区已禁用的插件集合（空集合 = 全部启用）。
 * 返回 `ReadonlySet` 而不是数组：offload 过滤是热路径，逐条 `includes` 是 O(n²)。
 */
export function disabledPluginSet(config: RemoteServerConfig | undefined): ReadonlySet<string> {
  return new Set(config?.disabledPlugins ?? [])
}

/**
 * 「实际会同步的插件清单」——**本地自动同步清单**与**主机额外勾选**的并集。
 *
 * 三层语义：
 * 1. 基线 = `available` 减去 `defaults`（本机「插件 → 本地」页的自动同步集合）。
 * 2. 主机已保存的 `syncPlugins` 是**额外勾选**：与基线取并集，且减掉已在基线里的项
 *    （老版本存的是白名单，可能包含整份全量，迁移时自动剔除，避免冗余与过期快照）。
 * 3. `available` 为空（读不到本地 profile）→ 只剩主机额外勾选；都没有时返回 `[]`。
 *
 * 返回 `string[]` 而非 `undefined`，是为了让三个消费点（同步、展示、执行）
 * 拿到的都是同一份具体清单，不会各自解释 `undefined`。
 */
export function effectiveSyncPlugins(
  config: RemoteServerConfig | undefined,
  defaults: readonly string[],
  available: readonly string[]
): string[] {
  const base = localAutoSyncPlugins(defaults, available)
  const extra = withoutBaseline(config?.syncPlugins ?? [], base)
  return [...new Set([...base, ...extra])]
}

/**
 * 全局默认排除列表的增删（返回新数组，去重并保持稳定顺序）。
 *
 * 纯函数，供网关与单测共用；`add` 为 true 时追加到末尾（不重排已有条目，
 * 避免用户看到列表顺序跳来跳去）。
 */
export function toggleExcludePlugin(current: readonly string[], name: string, add: boolean): string[] {
  const trimmed = name.trim()
  if (trimmed === '') return [...current]
  const set = new Set(current)
  if (add) {
    if (set.has(trimmed) || set.size >= PLUGIN_LIST_MAX) return [...current]
    return [...current, trimmed]
  }
  return current.filter((item) => item !== trimmed)
}

/** 某插件是否在该工作区启用（未设置 disabledPlugins 时全部启用）。 */
export function pluginEnabled(config: RemoteServerConfig | undefined, name: string): boolean {
  const list = config?.disabledPlugins
  if (list === undefined) return true
  return !list.includes(name)
}

function str(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > max) return undefined
  return trimmed
}

function portOf(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined
  return n
}

function submodeOf(value: unknown): RemoteServerSubmode {
  return value === 'tool-offload' ? 'tool-offload' : 'full-proxy'
}

/** 插件包名清单的上限：足够覆盖真实 profile，又能挡住恶意/误写的超大数组。 */
export const PLUGIN_LIST_MAX = 200

/**
 * 归一化一份插件包名清单。
 *
 * 与 `str()` 不同，这里**空数组有意义**（`[]` = 一个都不要），所以必须区分
 * 「不是数组」→ undefined 与「是空数组」→ `[]`。去重按首次出现顺序保留，
 * 方便 UI 稳定展示。
 */
export function pluginListOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (name === '' || name.length > 300) continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= PLUGIN_LIST_MAX) break
  }
  return out
}

function installSourceOf(value: unknown): WorkspaceInstallSource | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (raw.kind === 'git') {
    const url = str(raw.url, 2000)
    return url === undefined ? undefined : { kind: 'git', url }
  }
  if (raw.kind === 'npm') {
    const spec = str(raw.spec, 500)
    return spec === undefined ? undefined : { kind: 'npm', spec }
  }
  if (raw.kind === 'tarball') return { kind: 'tarball' }
  return undefined
}

/**
 * 把任意来源的字段归一成配置。
 * - 完全缺失（undefined / null / 非对象）→ undefined（调用方按 agentless 处理）
 * - `enabled` 缺省为 true（只要写了 serverMode 就是想要这个模式）
 */
export function normalizeServerConfig(input: unknown): RemoteServerConfig | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const raw = input as Record<string, unknown>
  const enabled = raw.enabled !== false
  const config: RemoteServerConfig = {
    enabled,
    submode: submodeOf(raw.submode)
  }
  const remotePort = portOf(raw.remotePort)
  if (remotePort !== undefined) config.remotePort = remotePort
  const localPort = portOf(raw.localPort)
  if (localPort !== undefined) config.localPort = localPort
  const token = str(raw.token, 4000)
  if (token !== undefined) config.token = token
  const offloadToken = str(raw.offloadToken, 4000)
  if (offloadToken !== undefined) config.offloadToken = offloadToken
  if (typeof raw.autoSyncPlugins === 'boolean') config.autoSyncPlugins = raw.autoSyncPlugins
  if (typeof raw.autoSyncProfile === 'boolean') config.autoSyncProfile = raw.autoSyncProfile
  if (typeof raw.autoRegisterWorkspace === 'boolean') config.autoRegisterWorkspace = raw.autoRegisterWorkspace
  if (typeof raw.syncMemory === 'boolean') config.syncMemory = raw.syncMemory
  const syncPlugins = pluginListOf(raw.syncPlugins)
  if (syncPlugins !== undefined) config.syncPlugins = syncPlugins
  const disabledPlugins = pluginListOf(raw.disabledPlugins)
  if (disabledPlugins !== undefined) config.disabledPlugins = disabledPlugins
  const proxy = str(raw.proxy, 2000)
  if (proxy !== undefined) config.proxy = proxy
  const installCommand = str(raw.installCommand, 4000)
  if (installCommand !== undefined) config.installCommand = installCommand
  const workspaceSource = installSourceOf(raw.workspaceSource)
  if (workspaceSource !== undefined) config.workspaceSource = workspaceSource
  const dshBin = str(raw.dshBin, 500)
  if (dshBin !== undefined) config.dshBin = dshBin
  return config
}

/** 只把有意义的字段写回绑定（不写 undefined，保证老文件格式不变）。 */
export function serializeServerConfig(config: RemoteServerConfig | undefined): Record<string, unknown> | undefined {
  if (config === undefined) return undefined
  const out: Record<string, unknown> = { enabled: config.enabled, submode: config.submode }
  if (config.remotePort !== undefined) out.remotePort = config.remotePort
  if (config.localPort !== undefined) out.localPort = config.localPort
  if (config.token !== undefined) out.token = config.token
  if (config.offloadToken !== undefined) out.offloadToken = config.offloadToken
  if (config.autoSyncPlugins !== undefined) out.autoSyncPlugins = config.autoSyncPlugins
  if (config.autoSyncProfile !== undefined) out.autoSyncProfile = config.autoSyncProfile
  if (config.autoRegisterWorkspace !== undefined) out.autoRegisterWorkspace = config.autoRegisterWorkspace
  if (config.syncMemory !== undefined) out.syncMemory = config.syncMemory
  // 空列表等价于「没有任何额外勾选」，不写回文件（保持绑定文件干净）。
  if (config.syncPlugins !== undefined && config.syncPlugins.length > 0) out.syncPlugins = config.syncPlugins
  // 注意 disabledPlugins 同理：空数组 = 没有禁用项。
  if (config.disabledPlugins !== undefined && config.disabledPlugins.length > 0) out.disabledPlugins = config.disabledPlugins
  if (config.proxy !== undefined) out.proxy = config.proxy
  if (config.installCommand !== undefined) out.installCommand = config.installCommand
  if (config.workspaceSource !== undefined) out.workspaceSource = config.workspaceSource
  if (config.dshBin !== undefined) out.dshBin = config.dshBin
  return out
}

/** 该绑定是否启用远端 Server 模式。 */
export function serverEnabled(config: RemoteServerConfig | undefined): boolean {
  return config !== undefined && config.enabled
}

/** 该绑定的连接模式（供 UI 与工具路由判断）。 */
export function connectionModeOf(config: RemoteServerConfig | undefined): WorkspaceConnectionMode {
  if (config === undefined || !config.enabled) return 'agentless'
  return config.submode
}

// ---------------------------------------------------------------- 主机级去重键

/**
 * 规范化主机键：`user@host:port`。
 * - 用户缺省按 `root`（与 SSH 默认登录用户一致，避免同机因写法不同被当成两台）
 * - 端口缺省按 22
 * - 主机名小写（DNS 不区分大小写）
 * 只用字面量，不做 DNS 解析：解析会引入网络等待，而且 NAT / 别名场景下反而可能合并错。
 */
export function hostKeyOf(host: { username?: string | undefined; hostname: string; port?: number | undefined }): string {
  const user = (host.username ?? 'root').trim().toLowerCase() || 'root'
  const name = host.hostname.trim().toLowerCase()
  const port = host.port === undefined ? 22 : host.port
  return `${user}@${name}:${port}`
}

/** 把用户手写的 `user@host:port` 规范成同一形式（缺字段时补默认值）。 */
export function normalizeHostKey(input: string): string {
  const text = input.trim()
  const at = text.lastIndexOf('@')
  const user = at >= 0 ? text.slice(0, at) : ''
  const rest = at >= 0 ? text.slice(at + 1) : text
  // IPv6 字面量用方括号：`[::1]:22`
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest)
  const plain = /^([^:]+)(?::(\d+))?$/.exec(rest)
  const hostname = bracketed?.[1] ?? plain?.[1] ?? rest
  const portText = bracketed?.[2] ?? plain?.[2]
  const port = portText === undefined ? undefined : Number(portText)
  return hostKeyOf({ ...(user === '' ? {} : { username: user }), hostname, ...(port === undefined ? {} : { port }) })
}

// ---------------------------------------------------------------- 配置同步过滤

/** 值是否像一个 Windows 专属路径（盘符或反斜杠）。 */
export function looksLikeWindowsPath(value: string): boolean {
  if (/^[a-zA-Z]:[\\/]/.test(value)) return true
  if (value.startsWith('\\\\')) return true
  // 反斜杠是 Windows 路径的分隔符；POSIX 路径里几乎不会出现（转义场景由上层负责）。
  return value.includes('\\')
}

/**
 * 深拷贝一份配置，丢掉 Windows 专属路径字段。
 *
 * 远端是 Linux，把 `C:\Users\...` 这类值同步过去只会污染配置（例如插件把本地缓存目录
 * 写成盘符路径）。对象字段名命中 `*Path` / `*Dir` / `*Root` 且值像 Windows 路径时整条删除；
 * 数组里的同类值同样剔除；其余字段原样保留。
 */
export function filterWindowsPaths<T>(value: T): T {
  return filterValue(value) as T
}

const PATHISH_KEY = /(path|dir|directory|root|folder|file|home|cache)$/i

function filterValue(value: unknown): unknown {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    // 数组元素没有字段名可判断：只要是 Windows 路径就剔除（路径列表是典型场景）。
    return value
      .filter((item) => !(typeof item === 'string' && looksLikeWindowsPath(item)))
      .map(filterValue)
      .filter((item) => item !== REMOVE)
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const filtered = filterValue(item)
      if (filtered === REMOVE) continue
      if (PATHISH_KEY.test(key) && typeof item === 'string' && looksLikeWindowsPath(item)) continue
      out[key] = filtered
    }
    return out
  }
  return value
}

const REMOVE = Symbol('remove')
