/*
 * @Description: 宿主 workspaceRoots RPC 的浏览器端调用封装 —— 唯一的「取根」入口
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/roots-api.ts
 *
 * 浏览器不得自己推导工作区根（见 .docs/远程工作区/路径唯一事实来源.md）：
 * 根、hostKey、是否本机全部由宿主 workspaceRoots 给出，这里只负责把 WorkspaceApi 收窄成 RootsApi。
 */
import type { WorkspaceApi } from '../api.js'
import type { WorkspaceRootsOutput } from '../../wire/root-view.js'
import type { RootsApi } from './roots-index.js'

/** 把插件 api 收窄成 WorkspaceRootsIndex 需要的最小接口。 */
export function rootsApiOf(api: Pick<WorkspaceApi, 'call'>): RootsApi {
  return {
    call: (_method, payload) => api.call('workspaceRoots', payload) as Promise<WorkspaceRootsOutput>
  }
}
