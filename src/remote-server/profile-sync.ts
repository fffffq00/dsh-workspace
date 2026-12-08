/*
 * @Description: 本地 DSH 登录 / 模型配置与工作区注册表的「合并式」同步
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/profile-sync.ts
 *
 * 远端是一台全新的 Linux，`~/.dsh` 里没有账号凭据、没有模型 provider，工作区注册表
 * 还是 `initialized:false / workspaceIds:[]` —— 于是打开远端 Web UI 会先弹「开始使用
 * （登录 / API Key）」，再弹「无法创建默认工作区」。
 *
 * 这一层只做两件事，且都遵守「合并保留、不覆盖远端独有项」：
 *   1. 把本机的 `.credentials.yaml`（明文凭据库）与 `cordis.patch.yml`（模型配置）合并过去
 *   2. 把当前远程目录注册进远端 `storages/workspace.json` 并设为默认工作区
 *
 * 安全约束：凭据内容**永远不进日志**。对外只暴露 `describeCredentials()` 的名字列表与字节数。
 */
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { dshHome } from '../paths.js'
import type { ProfileSyncSource } from './bootstrapper.js'

/** 凭据文件名（DSH 自己的明文库，无需解密）。 */
export const CREDENTIALS_FILE = '.credentials.yaml'
/** 工作区注册表（storage-json 后端的 single-layout 单元）。 */
export const WORKSPACE_REGISTRY_FILE = 'storages/workspace.json'

// ---------------------------------------------------------------- 凭据

export interface CredentialsSummary {
  /** `refs:` 里的凭据名（如 TIANXUN_API_KEY）。不含值。 */
  refs: string[]
  /** `records:` 里的记录键（如 deepseek-account-platform/default）。不含值。 */
  records: string[]
  /** 原文字节数（日志里用来确认「确实同步了内容」）。 */
  bytes: number
}

export interface CredentialsFile {
  /** 文件原文（可能为空串 = 本机没有凭据库）。 */
  text: string
  summary: CredentialsSummary
}

/**
 * 读本机凭据库。
 *
 * 刻意返回原文而不是解析后的对象：合并逻辑要保留每一条的原始写法（引号、缩进、
 * 注释），解析再序列化会把 DSH 自己写的格式搅乱，也会让 diff 变得不可读。
 */
export function readLocalCredentials(home = dshHome()): CredentialsFile {
  const file = path.join(home, CREDENTIALS_FILE)
  if (!existsSync(file)) return { text: '', summary: { refs: [], records: [], bytes: 0 } }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    text = ''
  }
  return { text, summary: summarizeCredentials(text) }
}

/** 只提取名字与规模，绝不带出任何值 —— 这是唯一允许进日志 / 前端的视图。 */
export function summarizeCredentials(text: string): CredentialsSummary {
  const refs: string[] = []
  const records: string[] = []
  let section = ''
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\S/.test(line) && line.trim() !== '') {
      // 顶层键：`version:` / `records:` / `refs:` / 其他
      section = line.slice(0, line.indexOf(':') >= 0 ? line.indexOf(':') : line.length).trim()
      continue
    }
    const two = /^ {2}([^\s:][^:]*):/.exec(line)
    if (two === null) continue
    const key = two[1]?.trim()
    if (key === undefined || key === '') continue
    if (section === 'refs') refs.push(key)
    else if (section === 'records') records.push(key)
  }
  return { refs, records, bytes: Buffer.byteLength(text, 'utf8') }
}

interface CredentialsSections {
  /** 顶层非 records/refs 的行（version、注释、空行）。 */
  head: string[]
  /** 记录键 → 该记录的原始行（含缩进）。 */
  records: Map<string, string[]>
  /** refs 名 → 原始整行。 */
  refs: Map<string, string>
}

/**
 * 把凭据 YAML 拆成三段。
 *
 * 只认 DSH 自己写出来的稳定形状（`records:` 下 2 空格缩进的键为一条记录，
 * `refs:` 下 2 空格缩进的 `NAME: value` 为一条）。认不出的行原样留在 head 里，
 * 保证「合并后不丢任何远端独有内容」。
 */
function splitCredentials(text: string): CredentialsSections {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const head: string[] = []
  const records = new Map<string, string[]>()
  const refs = new Map<string, string>()
  let section: 'other' | 'records' | 'refs' = 'other'
  let current: string | undefined
  for (const line of lines) {
    if (/^[^\s#]/.test(line)) {
      const key = line.slice(0, line.indexOf(':') >= 0 ? line.indexOf(':') : line.length).trim()
      if (key === 'records') {
        section = 'records'
        current = undefined
        head.push(line)
        continue
      }
      if (key === 'refs') {
        section = 'refs'
        current = undefined
        head.push(line)
        continue
      }
      section = 'other'
      current = undefined
      head.push(line)
      continue
    }
    if (section === 'records') {
      const two = /^ {2}([^\s:][^:]*):/.exec(line)
      if (two !== null) {
        const key = two[1]?.trim()
        if (key !== undefined && key !== '') {
          current = key
          records.set(key, [line])
          continue
        }
      }
      if (current !== undefined) {
        records.get(current)?.push(line)
        continue
      }
      head.push(line)
      continue
    }
    if (section === 'refs') {
      const two = /^ {2}([^\s:][^:]*):/.exec(line)
      if (two !== null) {
        const key = two[1]?.trim()
        if (key !== undefined && key !== '') {
          refs.set(key, line)
          continue
        }
      }
      head.push(line)
      continue
    }
    head.push(line)
  }
  return { head, records, refs }
}

function joinCredentials(sections: CredentialsSections): string {
  const out: string[] = []
  // head 里已经带了 `records:` / `refs:` 这两行，直接按原顺序输出，
  // 再把各自的条目塞到对应标题后面 —— 不重排顶层，远端多出来的注释也留着。
  let emittedRecords = false
  let emittedRefs = false
  for (const line of sections.head) {
    const key = /^([^\s:#]+):/.exec(line)?.[1]
    out.push(line)
    if (key === 'records' && !emittedRecords) {
      emittedRecords = true
      for (const block of sections.records.values()) out.push(...block)
    } else if (key === 'refs' && !emittedRefs) {
      emittedRefs = true
      for (const line of sections.refs.values()) out.push(line)
    }
  }
  if (!emittedRecords && sections.records.size > 0) {
    out.push('records:')
    for (const block of sections.records.values()) out.push(...block)
  }
  if (!emittedRefs && sections.refs.size > 0) {
    out.push('refs:')
    for (const line of sections.refs.values()) out.push(line)
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`
}

/**
 * 合并凭据：**远端独有项保留，本地项覆盖同名**。
 *
 * 为什么本地优先：本地是用户当前正在用的那份（key 可能刚换过），远端只是上次同步的
 * 残留。反过来会让远端一个过期 token 顶掉本地刚更新的 key。
 */
export function mergeCredentials(localText: string, remoteText: string | undefined): string {
  const local = localText.trim() === '' ? '' : localText
  if (local === '') return remoteText ?? ''
  const remote = remoteText === undefined || remoteText.trim() === '' ? undefined : remoteText
  if (remote === undefined) return local.endsWith('\n') ? local : `${local}\n`
  const localParts = splitCredentials(local)
  const remoteParts = splitCredentials(remote)
  const records = new Map(remoteParts.records)
  for (const [key, block] of localParts.records) records.set(key, block)
  const refs = new Map(remoteParts.refs)
  for (const [key, line] of localParts.refs) refs.set(key, line)
  // head 用本地的（结构/版本以本地为准），但保留远端 head 里本地没有的注释行。
  const head = [...localParts.head]
  for (const line of remoteParts.head) {
    if (line.trim() === '' || line.trim().startsWith('#')) {
      if (!head.includes(line)) head.push(line)
    }
  }
  return joinCredentials({ head, records, refs })
}

// ---------------------------------------------------------------- 模型配置

/**
 * 合并 cordis.patch.yml：顶层是 patch 条目数组，按 `id` 合并。
 *
 * 同一个 id（例如 `llm-pi-ai`、`agent-default-model`）以本地为准（用户刚在本地改的
 * provider / key 引用要生效）；远端独有的 id 原样保留，避免抹掉远端机器自己的设置。
 */
export function mergePatchYaml(localText: string, remoteText: string | undefined): string {
  const local = localText.trim() === '' ? '' : localText
  if (local === '') return remoteText ?? ''
  if (remoteText === undefined || remoteText.trim() === '') {
    return local.endsWith('\n') ? local : `${local}\n`
  }
  const localEntries = splitPatchEntries(local)
  const remoteEntries = splitPatchEntries(remoteText)
  if (localEntries.length === 0 || remoteEntries.length === 0) {
    // 认不出数组结构（比如远端被手工改成了别的形状）：不冒险，保留远端原样。
    return remoteText
  }
  const merged: Array<{ id: string | undefined; lines: string[] }> = []
  const localIds = new Set<string>()
  for (const entry of localEntries) {
    merged.push(entry)
    if (entry.id !== undefined) localIds.add(entry.id)
  }
  for (const entry of remoteEntries) {
    if (entry.id !== undefined && localIds.has(entry.id)) continue
    merged.push(entry)
  }
  const body = merged.map((entry) => entry.lines.join('\n')).join('\n')
  return `${body}\n`
}

interface PatchEntry {
  id: string | undefined
  lines: string[]
}

/** patch 里出现过的条目 id（日志 / 前端提示用，不含配置内容）。 */
export function patchEntryIds(text: string): string[] {
  return splitPatchEntries(text)
    .map((entry) => entry.id)
    .filter((id): id is string => id !== undefined)
}

/** 按顶层 `- ` 切分 patch 数组；注释头留在第一条里（不单独拆出来）。 */
function splitPatchEntries(text: string): PatchEntry[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const entries: PatchEntry[] = []
  let current: PatchEntry | undefined
  for (const line of lines) {
    if (line.startsWith('- ') || line === '-') {
      current = { id: undefined, lines: [line] }
      entries.push(current)
      const id = /^-\s+id:\s*(.+)$/.exec(line)?.[1]
      if (id !== undefined) current.id = id.trim().replace(/^['"]|['"]$/g, '')
      continue
    }
    if (current === undefined) {
      if (line.trim() === '') continue
      // 文件开头的注释：挂到第一条上，切分时随它走。
      entries.push({ id: undefined, lines: [line] })
      current = entries[entries.length - 1]
      continue
    }
    current.lines.push(line)
  }
  return entries.filter((entry) => entry.lines.some((line) => line.trim() !== ''))
}

// ---------------------------------------------------------------- 工作区注册表

/** storage-json 的 single-layout 单元形状（只声明我们真正读写的字段）。 */
export interface WorkspaceRegistryFile {
  unit?: { name?: string; version?: number }
  global?: {
    initialized?: boolean
    defaultWorkspaceId?: string
    workspaceIds?: string[]
    archivedSessionIds?: string[]
    pinnedSessionIds?: string[]
    pendingMutation?: unknown
  }
  tables?: { workspaces?: Record<string, WorkspaceRecord> }
}

export interface WorkspaceRecord {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

export interface WorkspaceRegistration {
  /** 合并后的完整文件内容（JSON 文本）。 */
  text: string
  /** 本次注册（或命中的已有）工作区 id。 */
  workspaceId: string
  /** true = 新建；false = 远端已有同路径工作区，只更新了时间戳。 */
  created: boolean
  /** 该工作区在远端注册表里的最终路径。 */
  path: string
}

export interface WorkspaceRegisterOptions {
  /** 远端绝对路径（POSIX）。 */
  path: string
  /** 标题（默认取路径最后一段）。 */
  title?: string
  /** 生成 id（测试注入，默认 randomUUID）。 */
  newId?: () => string
  /** 当前时间（测试注入）。 */
  now?: () => Date
}

function defaultTitle(remotePath: string): string {
  const trimmed = remotePath.replace(/\/+$/, '')
  const last = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return last === '' ? '/' : last
}

function emptyRegistry(): Required<Pick<WorkspaceRegistryFile, 'unit' | 'global' | 'tables'>> {
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: false,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: []
    },
    tables: { workspaces: {} }
  }
}

/**
 * 把远端目录注册进工作区注册表，并设为默认工作区。
 *
 * 三条硬约束（都是「弹窗」的直接成因）：
 *   1. `global.initialized` 必须是 true —— 否则宿主认为这是首次使用，走 initializeDefault，
 *      在无 Documents 目录的 Linux 上失败，于是弹「无法创建默认工作区」。
 *   2. `global.workspaceIds` 必须包含它 —— 这是显示顺序的唯一来源。
 *   3. `global.defaultWorkspaceId` 指向它 —— 打开页面直接进这个工作区。
 *
 * 远端已有的其它工作区、归档 / 置顶集合、`pendingMutation` 全部原样保留。
 */
export function mergeWorkspaceRegistry(
  remoteText: string | undefined,
  options: WorkspaceRegisterOptions
): WorkspaceRegistration {
  const remotePath = options.path.replace(/\/+$/, '') || '/'
  const now = (options.now?.() ?? new Date()).toISOString()
  let parsed: WorkspaceRegistryFile | undefined
  if (remoteText !== undefined && remoteText.trim() !== '') {
    try {
      parsed = JSON.parse(remoteText) as WorkspaceRegistryFile
    } catch {
      // 远端文件坏了：用空表重建，而不是放弃注册（否则页面一定弹窗）。
      parsed = undefined
    }
  }
  const base = parsed ?? emptyRegistry()
  const unit = base.unit ?? { name: 'workspace', version: 2 }
  const global = base.global ?? {}
  const workspaces: Record<string, WorkspaceRecord> = { ...(base.tables?.workspaces ?? {}) }
  const workspaceIds = [...(global.workspaceIds ?? [])]

  // 同路径已注册：复用 id，只刷新 updatedAt（不重复建记录）。
  let workspaceId = Object.keys(workspaces).find((id) => normalizePath(workspaces[id]?.path) === normalizePath(remotePath))
  let created = false
  if (workspaceId === undefined) {
    workspaceId = options.newId?.() ?? randomId()
    created = true
    workspaces[workspaceId] = {
      path: remotePath,
      title: options.title ?? defaultTitle(remotePath),
      sessionIds: [],
      createdAt: now,
      updatedAt: now
    }
  } else {
    const existing = workspaces[workspaceId]
    if (existing !== undefined) {
      workspaces[workspaceId] = {
        ...existing,
        title: existing.title === '' ? (options.title ?? defaultTitle(remotePath)) : existing.title,
        updatedAt: now
      }
    }
  }
  if (!workspaceIds.includes(workspaceId)) workspaceIds.push(workspaceId)

  const next: WorkspaceRegistryFile = {
    unit,
    global: {
      ...global,
      initialized: true,
      defaultWorkspaceId: workspaceId,
      workspaceIds,
      archivedSessionIds: global.archivedSessionIds ?? [],
      pinnedSessionIds: global.pinnedSessionIds ?? []
    },
    tables: { ...(base.tables ?? {}), workspaces }
  }
  // `pendingMutation` 若存在说明上一次注册被中断；留着会让远端启动时做恢复，
  // 而我们刚写进去的记录正是它要的最终状态，所以清掉更安全。
  if (next.global !== undefined) delete next.global.pendingMutation
  return { text: `${JSON.stringify(next, null, 2)}\n`, workspaceId, created, path: remotePath }
}

/** 路径比较用：去掉末尾斜杠、折叠重复斜杠（不做 realpath，避免 Windows UNC 探测）。 */
export function normalizePath(value: string | undefined): string {
  if (value === undefined) return ''
  return value.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1')
}

/** 远端注册表里是否已经有这个目录（不写文件，只判断）。 */
export function registryHasPath(remoteText: string | undefined, remotePath: string): boolean {
  if (remoteText === undefined || remoteText.trim() === '') return false
  let parsed: WorkspaceRegistryFile
  try {
    parsed = JSON.parse(remoteText) as WorkspaceRegistryFile
  } catch {
    return false
  }
  const target = normalizePath(remotePath)
  return Object.values(parsed.tables?.workspaces ?? {}).some((record) => normalizePath(record.path) === target)
}

function randomId(): string {
  return randomUUID()
}

// ---------------------------------------------------------------- 记忆（可选）

/** 作用域记忆里要单向同步到远端的文件（相对 `~/.dsh`）。 */
export const MEMORY_FILES = ['workspaces/memory/global.json', 'workspaces/memory/settings.json'] as const

export interface MemorySnapshot {
  files: Array<{ path: string; content: string }>
  /** 命中的全局记忆条目数（只用于日志）。 */
  entries: number
}

/**
 * 读本机全局记忆。
 *
 * 只同步「全局记忆 + 设置」，不同步项目记忆：项目记忆绑定本机工作区 uuid，
 * 直接搬到远端只会变成一堆指向不存在工作区的孤儿记录。
 */
export function readLocalMemory(home = dshHome()): MemorySnapshot {
  const files: Array<{ path: string; content: string }> = []
  let entries = 0
  for (const relative of MEMORY_FILES) {
    const file = path.join(home, relative)
    if (!existsSync(file)) continue
    try {
      const content = readFileSync(file, 'utf8')
      if (content.trim() === '') continue
      files.push({ path: `$HOME/.dsh/${relative}`, content })
      if (relative.endsWith('global.json')) {
        try {
          const parsed = JSON.parse(content) as { entries?: unknown[] }
          entries = Array.isArray(parsed.entries) ? parsed.entries.length : 0
        } catch {
          entries = 0
        }
      }
    } catch {
      continue
    }
  }
  return { files, entries }
}

/** 记忆合并：远端没有就整份写入，有就按条目 id 并集合并（本地优先）。 */
export function mergeMemoryJson(localText: string, remoteText: string | undefined): string {
  if (remoteText === undefined || remoteText.trim() === '') {
    return localText.endsWith('\n') ? localText : `${localText}\n`
  }
  let local: unknown
  let remote: unknown
  try {
    local = JSON.parse(localText)
    remote = JSON.parse(remoteText)
  } catch {
    return localText
  }
  if (typeof local !== 'object' || local === null || typeof remote !== 'object' || remote === null) return localText
  const merged = mergeById(local as Record<string, unknown>, remote as Record<string, unknown>)
  return `${JSON.stringify(merged, null, 2)}\n`
}

function mergeById(local: Record<string, unknown>, remote: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...remote, ...local }
  const localEntries = local.entries
  const remoteEntries = remote.entries
  if (Array.isArray(localEntries) && Array.isArray(remoteEntries)) {
    const seen = new Set<string>()
    const merged: unknown[] = []
    for (const entry of localEntries) {
      const id = idOf(entry)
      if (id !== undefined) seen.add(id)
      merged.push(entry)
    }
    for (const entry of remoteEntries) {
      const id = idOf(entry)
      if (id !== undefined && seen.has(id)) continue
      merged.push(entry)
    }
    out.entries = merged
  }
  return out
}

function idOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const id = (entry as Record<string, unknown>).id
  return typeof id === 'string' ? id : undefined
}

// ---------------------------------------------------------------- 宿主装配

export interface ProfileSyncOptions {
  /** DSH home；默认 `~/.dsh`。 */
  home?: string
  /** 是否同步全局记忆（默认 false：记忆带个人内容，要用户显式勾选）。 */
  syncMemory?: boolean
}

/**
 * 构造一个 ProfileSyncSource（引导器消费）。
 *
 * 这里读的都是本地 `~/.dsh` 下的普通文件，不做任何解密：DSH 的凭据库本身就是明文
 * YAML（由 credentials-local 维护），我们能做的只是**不让它进日志**。
 */
export function createProfileSyncSource(options: ProfileSyncOptions = {}): ProfileSyncSource {
  const home = options.home ?? dshHome()
  return {
    async credentials() {
      return readLocalCredentials(home).text
    },
    async patch() {
      const file = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
      if (!existsSync(file)) return ''
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return ''
      }
    },
    async memory() {
      if (options.syncMemory !== true) return []
      return readLocalMemory(home).files
    }
  }
}
