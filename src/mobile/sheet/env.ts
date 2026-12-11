/*
 * @Description: H5 抽屉 —— 复用桌面侧栏组件所需的运行环境替身（WorkspaceApi / t / 工作区根索引 / 样式注入）
 * @Author: YangHeng
 * @Date: 2026-11-19 15:40:00
 * @FilePath: /dsh-workspace/src/mobile/sheet/env.ts
 *
 * src/client/sidebar 的组件原本由宿主插槽注入 {t, api, index, openResource, sessionId}：
 * - api：桌面端经 ctx.remote 挂载；H5 没有宿主外壳，改走 wsApi（POST /api/dshWorkspace/<method>），错误转成同形的 RemoteCallError；
 * - t：桌面端由宿主 i18n 绑定；这里直接查插件自带词典；
 * - roots：工作区根只有一个来源 —— 宿主 RPC workspaceRoots（移动端不推导路径）；
 * - 样式：src/client/styles.ts 的 injectStyles（含 xterm 样式），只在面板分片里调用，不进首屏。
 * 只被各面板（懒加载分片）import，SheetHost 本身不依赖它。
 */
import { useEffect, useState } from 'react'
import { RemoteCallError, type WorkspaceApi } from '../../client/api.js'
import type { Translate } from '../../client/context.js'
import { DICTIONARIES, withVars } from '../../client/locale.js'
import { WorkspaceRootsIndex } from '../../client/workspace/roots-index.js'
import { rootsApiOf } from '../../client/workspace/roots-api.js'
import { createResourceResolver, type ResolverApi } from '../../client/sidebar/resource-resolver.js'
import { injectStyles } from '../../client/styles.js'
import { loadSidebarPrefs } from '../../client/sidebar-prefs.js'
import { RpcError, wsApi } from '../net/rpc.js'
import { ensureSessionCwd } from './cwd.js'

/** 插件网关调用替身：与桌面端 createApi 同一形状。 */
export const api: WorkspaceApi = {
  call(method, payload) {
    return wsApi(method, payload).catch((error: unknown) => {
      if (error instanceof RpcError) throw new RemoteCallError(error.code, error.message, error.details)
      throw error
    })
  }
}

const lang: 'zh' | 'en' = typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language) ? 'en' : 'zh'
const dict = DICTIONARIES[lang] as Record<string, string>
const fallback = DICTIONARIES.zh as Record<string, string>

export const t: Translate = withVars((key) => dict[key] ?? fallback[key] ?? key)

export const roots = new WorkspaceRootsIndex(rootsApiOf(api))

/** 宿主地址（dsh-resource://）→ 本插件终值 URI：与桌面端同一实现，只调宿主 RPC。 */
export const resolver = createResourceResolver(api as unknown as ResolverApi)

let booted = false

/** 注入复用组件的样式、取回侧边栏偏好（查看器的文件关联 / 大文件阈值）。重复调用无副作用。 */
function bootClientEnv(): void {
  if (booted) return
  booted = true
  injectStyles()
  void loadSidebarPrefs(api).catch(() => undefined)
}

type WorkspaceReady = 'loading' | 'ready'

/**
 * 面板挂载前等两件事：宿主给的工作区根（判断远程 / 本地）与本会话 cwd。
 * 没到齐就渲染会先按「不是工作区」显示再闪成正常内容。
 */
export function useWorkspaceReady(sessionId: string): WorkspaceReady {
  const [ready, setReady] = useState<string | undefined>(undefined)
  useEffect(() => {
    bootClientEnv()
    let live = true
    void Promise.all([roots.refresh(sessionId), ensureSessionCwd(sessionId)]).finally(() => {
      if (live) setReady(sessionId)
    })
    return () => {
      live = false
    }
  }, [sessionId])
  return ready === sessionId ? 'ready' : 'loading'
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
