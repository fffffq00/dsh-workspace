/*
 * @Description: 宿主 workspaceRoots RPC 的共享契约 —— 会话所属工作区的根，浏览器 / 移动端据此打开文件树，不做任何推导
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/wire/root-view.ts
 *
 * 本文件会进浏览器 bundle：不得 import zod 或任何 node: 模块。
 */

/** 一个工作区根（hostKey 已由宿主算好，浏览器不得再推导）。 */
export interface WorkspaceRootView {
  /** 占位目录 / 会话 cwd（本机原生形式）。 */
  localPath: string
  /** 远程主机 id，或 'local'。 */
  hostKey: string
  /** 远程主机 id；本机工作区没有。 */
  remoteHost?: string
  /** 权威根：远程为 SFTP 视角绝对路径；本机为本地 POSIX 形式（/C:/x）。 */
  root: string
  title: string
}

/** workspaceRoots 的返回：当前会话的根 + 全部已登记工作区。 */
export interface WorkspaceRootsOutput {
  /** 该会话所属工作区；会话没有工作区时为 null。 */
  root: WorkspaceRootView | null
  all: WorkspaceRootView[]
}
