/*
 * @Description: 远程会话的 present —— 在远端校验文件，成功后按宿主格式追加 deliverables/presented 事件
 * @Author: YangHeng
 * @Date: 2026-09-30 00:00:00
 * @FilePath: /dsh-workspace/src/agent/present-tool.ts
 *
 * 宿主 present（dsh-tool-present）用本机文件系统校验路径，远程路径一律 file not found，交付卡片出不来。
 * 这里只替换「校验」这一段，事件格式与时序照抄宿主，卡片 / 正文链接 / 折叠全部复用宿主界面。
 * 事件里每个文件额外带 uri（已解析的绝对终值），交付卡片直接用它打开，不再反查工作区、不再拼路径。
 *
 * 路径解析只有一份实现：workspace/path-resolver.ts（本文件不做任何前缀匹配 / 分类）。
 *
 * 与宿主的耦合（核对版本：@deepseek-ai/dsh-tool-present、dsh-client-ui-deliverables 0.2.0-rc.2）：
 *   - 事件 deliverables/presented 的数据 { turn, callId, files: [{ path, description?, uri }] }
 *   - sessionProjections.stateOf(session, 'turnBoundary') 的 openTurnStartSeq / lastTurn
 * 方案：.docs/远程工作区/路径唯一事实来源.md、.docs/远程工作区/远程文件交付卡片方案.md
 */
import type { AgentBackend } from './backend.js'
import {
  classifyWorkspacePath,
  encodePathUri,
  type ClassifyWorkspaceOptions,
  type ResolvedPath,
  type WorkspaceRoot
} from '../workspace/path-resolver.js'
import { RemoteFsError } from './remote-tools.js'

/** 宿主 present 的默认上限（dsh-tool-present Config.maxFiles 默认 8）。 */
const PRESENT_MAX_FILES = 8
const PRESENTED_EVENT = 'deliverables/presented'

/** 交付事件里一个文件的字段（宿主的 path / description + 本插件追加的 uri）。 */
export interface PresentedFile {
  path: string
  description?: string
  /** 绝对终值的资源 URI（dsh-resource://dshws/<hostKey>/<absPath>）：卡片直接用它打开，不再反查工作区。 */
  uri: string
}

interface PresentFile {
  path: string
  description?: string
}

interface PresentValue {
  turn: number
  files: PresentFile[]
}

interface SessionLike {
  append(type: string, data: unknown): unknown
}

export interface PresentExec {
  callId?: string
  signal?: AbortSignal
  agent?: { session: unknown }
}

export interface TurnBoundarySource {
  stateOf(session: unknown, key: 'turnBoundary'): unknown
}

interface RemotePresentDeps {
  /** 全部已登记工作区（解析器识别占位目录路径用）。 */
  roots: readonly WorkspaceRoot[]
  /** 当前会话所属工作区。 */
  root: WorkspaceRoot
  backend: AgentBackend
  projections: TurnBoundarySource
  /** 宿主原 execute：全部是本机文件时交还给它（行为与未安装本插件时一致）。 */
  builtinExecute: (args: unknown, exec: unknown) => Promise<unknown>
  maxFiles?: number
  /** 分类的平台 / 存在性替身（测试用）。 */
  classify?: Omit<ClassifyWorkspaceOptions, 'remoteExists'>
}

function openTurn(projections: TurnBoundarySource, session: unknown): number | undefined {
  const boundary = projections.stateOf(session, 'turnBoundary') as { openTurnStartSeq?: unknown; lastTurn?: unknown } | undefined
  if (boundary === undefined || boundary.openTurnStartSeq === null || boundary.openTurnStartSeq === undefined) return undefined
  return typeof boundary.lastTurn === 'number' ? boundary.lastTurn : undefined
}

/**
 * 创建远程 present：execute 替换宿主实现，onResult 挂到 Agent 作用域的 tools/result 上。
 */
export function createRemotePresent(deps: RemotePresentDeps): {
  execute(args: unknown, exec: PresentExec): Promise<unknown>
  onResult(exec: PresentExec, result: { isError?: boolean } | undefined): void
} {
  const maxFiles = deps.maxFiles ?? PRESENT_MAX_FILES
  /** 与宿主同样按 exec 记下待追加的声明：工具返回后才判定成败，失败 / 中断不留卡片。 */
  const pending = new WeakMap<object, { session: SessionLike; turn: number; files: PresentedFile[] }>()

  return {
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('present requires an agent Session')
      const files = (args as { files?: unknown } | undefined)?.files
      if (!Array.isArray(files)) throw new Error('present requires a files array')
      const remoteExists = async (p: string): Promise<boolean> => (await deps.backend.lstat(p).catch(() => undefined)) !== undefined
      // 唯一解析器（classifyWorkspacePath）：绝对路径原样、相对路径一次拼接、占位目录路径换算；
      // 只有 macOS / Linux 上「/ 开头且在远程根外」的本机文件才判为本机（交还宿主）。
      const kinds: Array<{ kind: 'local' } | { kind: 'remote'; resolved: ResolvedPath }> = []
      for (const f of files as PresentFile[]) {
        kinds.push(await classifyWorkspacePath(deps.roots, deps.root, f.path, { ...deps.classify, remoteExists }))
      }
      // 全部是本机文件：交还宿主（如生图后复制到本机工作区再 present 的预览图）。
      if (kinds.length > 0 && kinds.every((k) => k.kind === 'local')) return await deps.builtinExecute(args, exec)
      if (kinds.some((k) => k.kind === 'local')) {
        throw new Error('present cannot mix files on this computer with files in the remote workspace in one call; present them in two separate calls')
      }

      const session = exec.agent.session as SessionLike
      const turn = openTurn(deps.projections, session)
      if (turn === undefined) throw new Error('present requires an open turn')
      if (files.length === 0 || files.length > maxFiles) throw new Error(`present accepts 1 to ${maxFiles} files`)

      const accepted: PresentFile[] = []
      const delivered: PresentedFile[] = []
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i] as PresentFile
        if (typeof file.path !== 'string' || file.path.trim().length === 0) throw new Error('present requires a non-empty file path')
        const kind = kinds[i] as { kind: 'remote'; resolved: ResolvedPath }
        const target = kind.resolved
        // 文案照抄宿主：模型已有的纠错习惯直接适用。符号链接按「不是普通文件」拒绝，与宿主 lstat 语义一致。
        const entry = await deps.backend.lstat(target.absPath)
        if (entry !== undefined && entry.type !== 'file') throw new Error(`Cannot present ${file.path}: not a regular file`)
        if (entry === undefined) {
          throw new RemoteFsError(`Cannot present ${file.path}: file not found. Check the path, create the file if needed, and retry.`, 'FS_NOT_FOUND')
        }
        // 记录规范化后的绝对路径：卡片点击时 /srv/... 能被无歧义地识别为远程路径。
        accepted.push({ ...file, path: target.absPath })
        delivered.push({ ...file, path: target.absPath, uri: encodePathUri(target.hostKey, target.absPath) })
      }
      exec.signal?.throwIfAborted()
      pending.set(exec, { session, turn, files: delivered })
      return { turn, files: accepted } satisfies PresentValue
    },

    onResult(exec, result) {
      const delivery = pending.get(exec)
      pending.delete(exec)
      if (delivery === undefined || result === undefined || result.isError === true) return
      // 宿主前端要求 callId 为非空字符串（isPresentedData），否则整条事件被忽略。
      if (typeof exec.callId !== 'string' || exec.callId === '') return
      // 事件里的每个文件带 uri（工具返回值不带：宿主 output schema 不允许多余字段）。
      delivery.session.append(PRESENTED_EVENT, { turn: delivery.turn, callId: exec.callId, files: delivery.files })
    }
  }
}
