/*
 * @Description: 工具 → 注册它的插件包名 的归因索引
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/tool-owner.ts
 *
 * 为什么需要它：DSH 内核的 `ToolDefinition` **不记录**「这个工具是谁注册的」
 * （`dsh-tools` 只把定义塞进 scoped layers，effect 归属挂在 ToolsService 自己的
 * fiber 上）。而「按插件启用 / 禁用远端工具」必须知道归属，所以只能在注册那一刻
 * 自己记一笔。
 *
 * 归因原理（已用探针验证，见提交说明）：
 * 插件调用 `ctx.tools.register(...)` 时，cordis 的 traceable 代理会把方法里的
 * `this` 换成一个 shadow ctx（`useSite.extend({ [symbols.shadow]: defSite })`），
 * 于是方法体内 `this.ctx.fiber.name` 就是**调用方插件**的名字
 * （`cordis/lib/index.js:119 createShadowMethod` / `:414 get name`）。
 *
 * 因此只要包一层 `register`，在调用原方法前读一次 `this.ctx.fiber.name` 即可，
 * 不需要任何私有符号 hack。
 *
 * 拿不到归属时一律记为 `UNKNOWN_PLUGIN`，并由上层「默认启用」——**绝不因为
 * 归因失败而吞掉工具**。
 */
import { UNKNOWN_PLUGIN } from './plugin-catalog.js'

/** 已安装补丁的标记（避免重复包装同一份原型）。 */
const PATCHED = Symbol.for('dshws.tool-owner.patched')

/** 一次注册事件的接收者。 */
type Recorder = (toolName: string, pluginName: string) => void

/** 所有活跃的归因索引（一个进程通常只有一个）。 */
const recorders = new Set<Recorder>()

/** 包过一层 register 的原型 → 原始方法。 */
const originals = new WeakMap<object, (...args: never[]) => unknown>()

/** 从 `this`（shadow ctx）反查调用方插件名。 */
function pluginNameOf(self: unknown): string {
  try {
    const ctx = (self as { ctx?: unknown } | undefined)?.ctx as
      | { fiber?: { name?: unknown } }
      | undefined
    const name = ctx?.fiber?.name
    if (typeof name === 'string' && name !== '' && name !== 'root') return name
  } catch {
    // 读不到就走 unknown：归因是尽力而为，不能影响注册本身。
  }
  return UNKNOWN_PLUGIN
}

/**
 * 安装一次归因补丁（幂等）。
 *
 * `tools` 可以是 ToolsService 实例，也可以是 cordis 的 traceable 代理：
 * `Object.getPrototypeOf` 对代理会转发到目标原型，两边拿到的是同一份。
 */
function ensurePatched(tools: object): boolean {
  const proto = Object.getPrototypeOf(tools) as Record<symbol | string, unknown> | null
  if (proto === null) return false
  if (proto[PATCHED] === true) return true
  const original = proto.register
  if (typeof original !== 'function') return false
  originals.set(proto, original as (...args: never[]) => unknown)
  const wrapper = function register(this: unknown, ...args: unknown[]): unknown {
    const definition = args[0] as { name?: unknown } | undefined
    const name = typeof definition?.name === 'string' ? definition.name : ''
    if (name !== '') {
      const pluginName = pluginNameOf(this)
      for (const record of recorders) {
        try {
          record(name, pluginName)
        } catch {
          // 记录失败绝不影响工具注册。
        }
      }
    }
    return (original as (...inner: unknown[]) => unknown).apply(this, args)
  }
  try {
    Object.defineProperty(proto, 'register', {
      value: wrapper,
      writable: true,
      configurable: true,
      enumerable: false
    })
    Object.defineProperty(proto, PATCHED, { value: true, configurable: true })
  } catch {
    return false
  }
  return true
}

/** 撤掉补丁（没有活跃索引时）。 */
function ensureRestored(tools: object): void {
  const proto = Object.getPrototypeOf(tools) as Record<symbol | string, unknown> | null
  if (proto === null || proto[PATCHED] !== true) return
  const original = originals.get(proto)
  if (original !== undefined) {
    try {
      Object.defineProperty(proto, 'register', { value: original, writable: true, configurable: true })
    } catch {
      // 还原失败最坏只是多记几次，不影响功能。
    }
  }
  try {
    delete proto[PATCHED]
  } catch {
    // 同上。
  }
  originals.delete(proto)
}

/** 工具归属索引。 */
export interface ToolOwnerIndex {
  /** 某工具名对应的插件包名；未归因返回 undefined（调用方按「默认启用」处理）。 */
  ownerOf(name: string): string | undefined
  /** 全部已知归属的快照（只读拷贝，用于诊断）。 */
  snapshot(): Record<string, string>
  /** 当前是否成功装上了补丁（false 时所有工具都会是 unknown）。 */
  readonly active: boolean
  /** 撤掉补丁并清空记录。 */
  dispose(): void
}

/**
 * 创建一个归因索引。
 *
 * `tools` 传 ToolsService（或它的 traceable 代理）。返回的索引在 `dispose()` 之前
 * 会持续记录新注册的工具 —— 插件可以晚于本插件加载，所以不能只在启动时扫一遍。
 */
export function createToolOwnerIndex(tools: object): ToolOwnerIndex {
  const owners = new Map<string, string>()
  const record: Recorder = (toolName, pluginName) => {
    // 后注册的覆盖先注册的：与 tools 的遮蔽语义一致（后来的同层注册会失败，
    // 跨层则后来的可见），这里只保留最后一次写入，够用且简单。
    owners.set(toolName, pluginName)
  }
  recorders.add(record)
  const active = ensurePatched(tools)
  return {
    ownerOf: (name) => owners.get(name),
    snapshot: () => Object.fromEntries(owners),
    active,
    dispose: () => {
      recorders.delete(record)
      owners.clear()
      if (recorders.size === 0) ensureRestored(tools)
    }
  }
}

/**
 * 已经注册过的工具反查归属（补丁装得晚时的一次性兜底）。
 *
 * `tools.definitions(undefined)` 只给定义本身，没有归属信息，所以这里**不做**猜测：
 * 仅把已经记录过的写进索引，其余交给 `UNKNOWN_PLUGIN`。保留函数是为了让调用方
 * 有个明确的「先扫一遍再决定」的位置，而不是在别处偷偷编造归属。
 */
export function primeOwnerIndex(index: ToolOwnerIndex, tools: { definitions?: (scope?: unknown) => readonly unknown[] }): void {
  if (index.active) return
  // 补丁没装上：无法归因，全部按 unknown 处理（上层默认启用）。
  void tools
}
