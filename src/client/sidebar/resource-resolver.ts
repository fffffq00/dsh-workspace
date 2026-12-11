/*
 * @Description: 浏览器端「资源地址 → 本插件终值 URI」—— 只调宿主 RPC resolveResource，不在前端拼路径
 * @Author: YangHeng
 * @Date: 2026-12-11 21:00:00
 * @FilePath: /dsh-workspace/src/client/sidebar/resource-resolver.ts
 *
 * 只有一类地址需要问宿主：宿主聊天里的 Markdown 链接 / @ 引用生成的 dsh-resource://file/…，
 * 它的路径相对会话占位目录，规则只在宿主（src/workspace/resource-address.ts + path-resolver.ts）。
 * 本插件终值 URI 已经是终值，直接返回，不发 RPC。
 */
import { PATH_URI_SCHEME, isPathUri } from '../../wire/path-uri.js'

/** 宿主 RPC 的最小接口（桌面端与移动端都满足）。 */
export interface ResolverApi {
  call(method: 'resolveResource', payload: { address: string; sessionId?: string }): Promise<{ uri: string | null }>
}

export interface ResourceResolver {
  /**
   * 地址 → 本插件终值 URI。已是终值直接返回；解析不了（不是本插件的地址 / 宿主没有该会话）返回 undefined。
   * 失败不缓存：宿主晚一步就绪时下一次点击还能成功。
   */
  resolve(address: string, sessionId?: string): Promise<string | undefined>
}

/** 解析成功的地址只缓存成功结果（同一链接反复点击不重复发 RPC）。 */
export function createResourceResolver(api: ResolverApi): ResourceResolver {
  const cache = new Map<string, string>()
  return {
    async resolve(address, sessionId) {
      if (isPathUri(address)) return address
      const key = `${sessionId ?? ''}\n${address}`
      const hit = cache.get(key)
      if (hit !== undefined) return hit
      try {
        const result = await api.call('resolveResource', { address, ...(sessionId !== undefined ? { sessionId } : {}) })
        if (result.uri === null) return undefined
        cache.set(key, result.uri)
        return result.uri
      } catch {
        return undefined
      }
    }
  }
}

/** openResource 的宿主服务形状（只用到这几个方法）。 */
export interface OpenResourceTarget {
  openResource?(address: string, options?: OpenResourceOptions): void
  openResourceIn?(sessionId: string, address: string, options?: OpenResourceOptions): void
}

/** 宿主 SidebarRightOpenResourceOptions 里本插件会传的字段。 */
export interface OpenResourceOptions {
  params?: unknown
  revealIfOpened?: boolean
  /** 宿主的 kind 点名；本插件不强制传（见 route 注释）。 */
  kind?: string
  destination?: 'sidebar' | 'float'
}

/** 一次改写：把宿主地址换成终值 URI。 */
export interface BridgeRewrite {
  address: string
}

/**
 * 宿主地址 → 终值 URI 的改写规则。
 *
 * 为什么必须在 openResource 这一层做：交付卡片 / 聊天正文的点击不是我们发起的，
 * 宿主自己调 sidebarRight.openResource 并传 dsh-resource://file/…（路径相对会话占位目录）。
 * 这类地址必须换成 (hostKey, absPath) 终值，否则会落到宿主的 workspace-files 查看器上，
 * 读远端文件必然 workspace-file/not-found。
 *
 * 返回 undefined = 不是本插件的地址，原样放行（resolveResource 的定义语义，不是错误回退）。
 */
export type BridgeRewriteFn = (address: string, sessionId?: string) => Promise<BridgeRewrite | undefined>

/**
 * 在宿主 sidebarRight 的 openResource / openResourceIn 上装桥。
 *
 * 三条硬约束（来自宿主源码，不是猜测）：
 *   1. placeResource() 里 if (!address.startsWith('dsh-resource://')) throw —— 所以终值 URI 必须以该前缀开头；
 *   2. claim(address, kind) 传了 kind 就会强制 get(kind) + canOpen 校验，canOpen 为 false 时直接 throw ——
 *   3. 点击是用户动作，任何失败都必须回退成宿主原本的行为，绝不静默消失。
 */
export function installOpenResourceBridge(
  right: OpenResourceTarget,
  rewrite: BridgeRewriteFn,
  currentSession: () => string | undefined,
  log: (message: string, error?: unknown) => void = (message, error) => console.error('[dsh-workspace]', message, error)
): () => void {
  const KEY = Symbol.for('dsh-workspace.openResourceBridge')
  const holder = right as OpenResourceTarget & { [k: symbol]: unknown }
  // 已经装过（插件热更新 / 同一服务重复注入）：直接复用，不再套一层，也不覆盖别人的记录。
  if (holder[KEY] !== undefined) return () => undefined
  const originalOpen = right.openResource
  const originalIn = right.openResourceIn
  if (typeof originalOpen !== 'function') return () => undefined

  /**
   * 改写并打开；改写失败 / 抛错一律回退宿主原方法。
   * @param open 真正打开终值的方法（openResource 与 openResourceIn 共用这套逻辑）
   * @param fallback 原样交还宿主的调用
   */
  const route = (
    address: string,
    options: OpenResourceOptions | undefined,
    sessionId: string | undefined,
    open: (address: string, options: OpenResourceOptions) => void,
    fallback: () => void
  ): void => {
    // 已经是本插件的终值 URI：直接交给宿主认领。
    if (address.startsWith(PATH_URI_SCHEME)) {
      open(address, { ...options })
      return
    }
    void rewrite(address, sessionId)
      .then((hit) => {
        if (hit === undefined) fallback()
        else open(hit.address, { ...options })
      })
      .catch((error: unknown) => {
        log(`打开 ${address} 时解析远端路径失败，已交还宿主`, error)
        fallback()
      })
  }

  const wrapped = (address: string, options?: OpenResourceOptions): void => {
    route(
      address,
      options,
      currentSession(),
      (next, opts) => originalOpen.call(right, next, opts),
      () => originalOpen.call(right, address, options)
    )
  }
  right.openResource = wrapped

  const wrappedIn =
    typeof originalIn === 'function'
      ? (sessionId: string, address: string, options?: OpenResourceOptions): void => {
          route(
            address,
            options,
            sessionId,
            (next, opts) => originalIn.call(right, sessionId, next, opts),
            () => originalIn.call(right, sessionId, address, options)
          )
        }
      : undefined
  if (wrappedIn !== undefined) right.openResourceIn = wrappedIn

  const token = { originalOpen, originalIn, wrapped, wrappedIn }
  holder[KEY] = token
  return () => {
    // 只有当前方法仍是本实例的包装时才还原：之后别的插件又包了一层的话，不能把它一起撤掉。
    // 两个方法一起检查、一起还原 —— 只还原一个会留下半个桥。
    if (right.openResource === wrapped) right.openResource = originalOpen as OpenResourceTarget['openResource']
    if (wrappedIn !== undefined && right.openResourceIn === wrappedIn) {
      right.openResourceIn = originalIn as OpenResourceTarget['openResourceIn']
    }
    if (holder[KEY] === token) delete holder[KEY]
  }
}

/**
 * 构造 openResource 桥用的改写规则：宿主地址 → 终值 URI（同时编入 hostKey 与绝对路径）。
 *
 * 不在前端拼路径：路径规则只有宿主一份（resolveResource → path-resolver.resolveWorkspacePath），
 * 这里只把宿主返回的终值 URI 交给宿主自己（它已经以 dsh-resource:// 开头，满足 placeResource 的前缀校验）。
 */
export function createBridgeRewrite(resolver: ResourceResolver): BridgeRewriteFn {
  return async (address, sessionId) => {
    const uri = await resolver.resolve(address, sessionId)
    return uri === undefined ? undefined : { address: uri }
  }
}
