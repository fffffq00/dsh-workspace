/*
 * @Description: Agent 工具 open_in_sidebar —— 在调用方会话的右侧栏打开文件 / 文件夹 / 网页（本机会话与远程会话都注册）
 * @Author: YangHeng
 * @Date: 2026-10-10 16:00:00
 * @FilePath: /dsh-workspace/src/agent/open-tool.ts
 *
 * 分工：宿主端只做「解析 + 校验 + 分类」（本机 fs.stat / 远程 SFTP stat），真正的打开在浏览器端：
 * 工具卡片（tool.call.toolview）看到结果由 running 变成 ok 时调 sidebarRight 打开（见 client/sidebar/open-in-sidebar.tsx）。
 * 所以只有「当前显示该会话的页面」会打开；历史重放按 callId 去重，不会重复打开。
 * 参数、返回值与 dsh-better-sidebar 的 sidebar_open 一致（另加 uri / remoteHost），本插件在 Agent 作用域里遮蔽它。
 *
 * 路径解析只有一份实现：workspace/path-resolver.ts。这里不做任何前缀匹配 / 工作区反查：
 * 解析出的绝对终值原样写进 uri，浏览器直接用它打开。
 * execPath 边界（issue #17）：模型给的是 SSH exec 视角，解析与 stat 都在 exec 视角做，
 * 写进 uri / target 之前用 path-view 换回 SFTP 视角 —— exec 视角不进入 URI、工具结果或前端。
 * 方案：.docs/远程工作区/路径唯一事实来源.md、.docs/远程工作区/侧边栏自建方案.md 3.6
 */
import { stat } from 'node:fs/promises'
import type { RemoteBinding } from '../workspace/bindings.js'
import { encodePathUri, fromLocalPosix, resolveWorkspacePath, type WorkspaceRoot } from '../workspace/path-resolver.js'
import type { RemoteStat } from './backend.js'
import {
  OPEN_TOOL_NAME,
  formatOpenResult,
  hasOtherScheme,
  isHttpUrl,
  type OpenKind,
  type OpenValue
} from '../wire/open-in-sidebar.js'

/** 目标的解析结果（尚未 stat）。 */
export type OpenPlan =
  | { type: 'url'; url: string; title: string }
  | { type: 'path'; hostKey: string; absPath: string; remote: boolean }

export interface PlanOptions {
  /** 全部已登记工作区（识别「模型照抄的占位目录路径」用）。 */
  roots: readonly WorkspaceRoot[]
  /** 当前会话所属工作区。 */
  root: WorkspaceRoot
}

/**
 * 分类目标：
 * - http(s) → 网址（必须能被 URL 解析）；其他协议一律拒绝，但 C:\ / C:/ 盘符是路径不是协议。
 * - 其余一律交给唯一解析器 resolveWorkspacePath（绝对路径原样、相对路径一次拼接、占位目录路径换算）。
 */
export async function planOpenTarget(raw: string, options: PlanOptions): Promise<OpenPlan> {
  const input = raw.trim()
  if (input === '') throw new Error(`${OPEN_TOOL_NAME} requires a non-empty target`)
  if (isHttpUrl(input)) {
    let parsed: URL
    try {
      parsed = new URL(input)
    } catch {
      throw new Error(`"${input}" is not a valid URL`)
    }
    return { type: 'url', url: input, title: parsed.hostname !== '' ? parsed.hostname : input }
  }
  if (hasOtherScheme(input)) throw new Error(`${OPEN_TOOL_NAME} only accepts http:// and https:// URLs; use a path for files and folders`)
  const resolved = resolveWorkspacePath(options.roots, options.root, input)
  return { type: 'path', hostKey: resolved.hostKey, absPath: resolved.absPath, remote: resolved.remote }
}

function baseNameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

/** 会话所属工作区（exec 视角）+ 其远程绑定（本机工作区没有绑定）。 */
export interface OpenSession {
  root: WorkspaceRoot
  binding?: RemoteBinding
}

export interface OpenToolDeps {
  /** 全部已登记工作区（解析器识别占位目录路径用；远程根为 exec 视角，与模型输入的写法一致）。 */
  roots: readonly WorkspaceRoot[]
  /** 会话 cwd → 当前工作区（执行时现查：会话可能已换工作区）；不是任何工作区时返回 undefined。 */
  resolveSession(cwd: string | undefined): OpenSession | undefined
  /** 远程 stat（跟随符号链接）；不存在返回 undefined。 */
  remoteStat(binding: RemoteBinding, remotePath: string): Promise<RemoteStat | undefined>
  /**
   * 远程路径 → 侧栏（SFTP 文件浏览）使用的写法。模型给的是 SSH exec 视角，SFTP 根不同的主机
   * （issue #17，群晖 DSM）上两者不一致；不传时原样交给侧栏。
   */
  clientPath?: (binding: RemoteBinding, remotePath: string) => Promise<string>
  /** 本机 stat 替身（测试用）。 */
  localStat?: (p: string) => Promise<{ isDirectory(): boolean }>
}

interface OpenExec {
  signal?: AbortSignal
  agent?: { session: { header?: { cwd?: string } } }
}

/** 执行一次打开请求：解析、校验存在性、区分文件 / 文件夹，并把绝对终值写成 URI。 */
export async function executeOpen(deps: OpenToolDeps, args: { target: string; title?: string }, exec: OpenExec): Promise<OpenValue> {
  exec.signal?.throwIfAborted()
  if (exec.agent === undefined) throw new Error(`${OPEN_TOOL_NAME} requires an initiating agent`)
  const session = deps.resolveSession(exec.agent.session.header?.cwd)
  if (session === undefined) throw new Error(`${OPEN_TOOL_NAME}: this session's working directory is not a known workspace`)
  // 会话自己的根也在 roots 里：占位目录路径按最深的工作区换算（规格书「唯一例外」）。
  const plan = await planOpenTarget(args.target, { roots: [session.root, ...deps.roots], root: session.root })
  const custom = typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined

  if (plan.type === 'url') return { kind: 'url', target: plan.url, uri: plan.url, title: custom ?? plan.title, delivered: true }

  let kind: OpenKind
  let target: string
  if (plan.remote) {
    const binding = session.binding
    if (binding === undefined) throw new Error(`${OPEN_TOOL_NAME}: this session has no remote binding for "${args.target}"`)
    const info = await deps.remoteStat(binding, plan.absPath)
    if (info === undefined) throw new Error(`"${args.target}" does not exist on the remote host (resolved to "${plan.absPath}")`)
    kind = info.type === 'dir' ? 'folder' : 'file'
    target = deps.clientPath === undefined ? plan.absPath : await deps.clientPath(binding, plan.absPath)
  } else {
    let info: { isDirectory(): boolean }
    // 解析器给的是本地 POSIX 形式（/C:/x）；stat 要宿主原生写法。
    const nativePath = fromLocalPosix(plan.absPath)
    try {
      info = await (deps.localStat ?? stat)(nativePath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error(`"${args.target}" does not exist (resolved to "${plan.absPath}")`, { cause: error })
      if (code === 'EACCES' || code === 'EPERM') throw new Error(`"${plan.absPath}" is not readable`, { cause: error })
      throw new Error(`cannot open "${plan.absPath}": ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    kind = info.isDirectory() ? 'folder' : 'file'
    target = plan.absPath
  }
  exec.signal?.throwIfAborted()
  const title = custom ?? (baseNameOf(target) || target)
  return {
    kind,
    target,
    // 绝对终值（远程已是 SFTP 视角）原样编码：浏览器不再拼路径、不再反查工作区。
    uri: encodePathUri(plan.hostKey, target),
    title,
    delivered: true,
    ...(plan.remote ? { remoteHost: plan.hostKey } : {})
  }
}

/**
 * 工具定义（交给宿主 defineTool）。name 可换成 sidebar_open：BS 的同名工具无法 restrict 时用同一实现遮蔽它。
 */
export function openToolDefinition(deps: OpenToolDeps, name: string = OPEN_TOOL_NAME): unknown {
  return {
    name,
    description:
      'Open a file, a folder, or an HTTP(S) page in the right sidebar of the calling conversation. ' +
      'A file opens in the sidebar file viewer (code, Markdown, HTML, images, PDF, Office documents, media); a folder opens the file manager and reveals it; a URL opens in the sidebar browser. ' +
      'The path may be absolute or relative to the session working directory; in a remote SSH workspace, paths resolve on the remote host (relative to the remote workspace root), while drive-letter / UNC paths refer to this computer. ' +
      'The open happens in the page that is currently displaying this conversation; if the conversation is not displayed, nothing opens and the user can reopen it from the tool card. ' +
      'Use it to show the user a result (a generated report, a changed file, a local dev server page), not to read files for yourself.',
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'Absolute or session-cwd-relative path (remote workspace: remote path or relative to the remote root), or an http:// / https:// URL.'
      },
      title: { type: 'string', description: 'Optional tab title (defaults to the file/folder name or the URL hostname).' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, enum: ['file', 'folder', 'url'], description: 'What was opened: file | folder | url.' },
          target: { type: 'string', required: true, description: 'The absolute path (local or remote) or URL that was opened.' },
          uri: { type: 'string', required: true, description: 'Resource URI of the opened target (dsh-resource://dshws/<hostKey>/<absPath>; the URL itself for a web page).' },
          title: { type: 'string', required: true, description: 'The tab title used (provided title, basename, or hostname).' },
          delivered: { type: 'boolean', required: true, description: 'The request was handed to the conversation view.' },
          remoteHost: { type: 'string', description: 'Present when the target is on the remote host of this workspace.' }
        }
      },
      render: (_args: unknown, value: OpenValue) => [{ type: 'text', text: formatOpenResult(value) }]
    },
    async execute(args: unknown, exec: unknown) {
      return await executeOpen(deps, args as { target: string; title?: string }, exec as OpenExec)
    }
  }
}
