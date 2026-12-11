/*
 * @Description: 远程工作区下「复制远端路径」菜单项 —— 宿主 open-in-app 的 copyPath 复制的是本机占位路径
 * @Author: YangHeng
 * @Date: 2026-12-11 22:10:00
 * @FilePath: /dsh-workspace/src/client/sidebar/remote-copy-path.ts
 *
 * 宿主 dsh-client-ui-open-in-app 的 file 菜单（target:'file', order:100）里 copyPath 项写剪贴板的是
 * resolvePath() → remote.workspaceFiles.stat() 给出的 absolutePath。远程工作区下那是本机占位目录
 * （C:\Users\…\.dsh\workspaces\remote\<host>\root\workspace\…），不是服务器上的真实路径。
 *
 * 宿主 contextMenus 服务只支持追加（MenuRegistry.resolve 用 providers.flatMap 拼接，同 target+id 重复注册直接 throw），
 * 没有覆盖宿主项的钩子。所以这里注册一个 order 更小（排在宿主项之前）的独立菜单项，
 * 路径由宿主 RPC resolveResource 解析后写入剪贴板 —— 前端不做任何路径拼接。
 */
import { LOCAL_HOST_KEY, parsePathUri } from '../../wire/path-uri.js'
import { sessionFileAddress } from '../../workspace/resource-address.js'
import type { WorkspaceApi } from '../api.js'

/** 宿主动作形状（dsh-client-ui-context-menu 的 MenuAction 子集）。 */
interface HostMenuAction {
  id: string
  label: string
  disabled?: boolean
  separatorBefore?: boolean
  failureLabel?: string
  run?: () => void | Promise<void>
}

/** 宿主 contextMenus 服务（只用到 register）。 */
interface ContextMenusLike {
  register?(input: {
    id: string
    target: string
    order: number
    resolve(target: { sessionId?: string; path?: string } | undefined, signal?: AbortSignal): HostMenuAction[] | Promise<HostMenuAction[]>
  }): () => void
}

export interface RemoteCopyPathDeps {
  /** 取宿主服务。必须来自 ctx.inject 作用域的 sub.get：ctx.get 是 strict 的，
   *  contextMenus 所在 fiber 未就绪时返回 undefined，会静默装不上且不重试。 */
  get(name: string): unknown
  api: Pick<WorkspaceApi, 'call'>
  /**
   * 宿主地址（dsh-resource://file/…）→ 本插件终值 URI（只用来取其中的绝对路径，不参与路径计算）。
   * 只要 hostKey 非 local 就说明是远端文件。
   */
  resolve(address: string, sessionId?: string): Promise<string | undefined>
  /** 菜单文案（来自词典）。 */
  label: () => string
  /** 复制成功 / 失败的提示。 */
  notify: (text: string, ok: boolean) => void
  log: (message: string, error?: unknown) => void
}

export const REMOTE_COPY_PATH_ID = 'dsh-workspace.remote-copy-path'

/**
 * 注册「复制远端路径」菜单项。宿主没有 contextMenus 服务（旧版）时返回空操作。
 * 只有远程文件才出现这一项；本地文件交还宿主自己的 copyPath。
 */
export function registerRemoteCopyPath(deps: RemoteCopyPathDeps): () => void {
  const menus = deps.get('contextMenus') as ContextMenusLike | undefined
  if (typeof menus?.register !== 'function') return () => undefined
  return menus.register({
    id: REMOTE_COPY_PATH_ID,
    target: 'file',
    // 排在宿主 open-in-app.file（order 100）之前，用户先看到的是远端真实路径。
    order: 50,
    resolve: async (target) => {
      const sessionId = target?.sessionId
      const path = target?.path
      if (sessionId === undefined || path === undefined) return []
      // 菜单给的是原始路径（会话相对或绝对），而 resolveResource 只认宿主地址格式，
      // 所以先按宿主的 fileAddressFor 规则包一层 dsh-resource://file/session/<id>/<path>。
      // 只做地址格式化，不做路径解析 —— 解析仍由宿主 resolveWorkspacePath 完成。
      const uri = await deps.resolve(sessionFileAddress(sessionId, path), sessionId)
      if (uri === undefined) return []
      const parsed = parsePathUri(uri)
      // 本机工作区：宿主自己的 copyPath 已经正确，不重复提供。
      if (parsed === undefined || parsed.hostKey === LOCAL_HOST_KEY) return []
      const remotePath = parsed.absPath
      return [
        {
          id: REMOTE_COPY_PATH_ID,
          label: deps.label(),
          // 与宿主 copyPath 同组：中间一条分隔线。
          separatorBefore: false,
          failureLabel: deps.label(),
          run: async () => {
            deps.notify(remotePath, true)
          }
        }
      ]
    }
  })
}
