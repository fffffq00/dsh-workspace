/*
 * @Description: 连接日志落盘 —— 按天滚动的文本文件，自动清理过期日志
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/log/sink.ts
 *
 * 文件：`<dir>/connection-YYYY-MM-DD.log`（本地时区切日）。
 * 保留 N 天（默认 7），超出自动删除；写入串行化，绝不让日志 IO 阻塞业务或抛错。
 *
 * 每行格式与远端日志一致，便于两边对照：
 *   [2026-12-09 19:20:31] [INFO] [sync-plugins] [root@h:22] 正在安装 dsh-code-index（2.3s）
 */
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ConnectionLogEntry } from '../types.js'
import type { ConnectionLogSink } from './connection-log.js'

export interface FileSinkOptions {
  /** 日志目录（默认 ~/.dsh/workspaces/logs）。 */
  dir: string
  /** 保留天数（默认 7，最小 1）。 */
  retentionDays?: number
  /** 时钟（测试用）。 */
  now?: () => Date
}

/** 默认保留天数。 */
export const DEFAULT_LOG_RETENTION_DAYS = 7

/** 把 ISO 时间转成**本地** `YYYY-MM-DD HH:mm:ss`（日志给人看，必须是本地时间）。 */
export function localStamp(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso.replace('T', ' ').slice(0, 19)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
  )
}

/** 把一条日志格式化成单行文本（多行 detail 缩进续行，保持一条日志一个块）。 */
export function formatEntry(entry: ConnectionLogEntry): string {
  const at = localStamp(entry.at)
  const host = entry.hostId === '' ? 'system' : entry.hostId
  const took = entry.durationMs === undefined ? '' : `（耗时 ${formatDuration(entry.durationMs)}）`
  const head = `[${at}] [${entry.level.toUpperCase()}] [${entry.stage}] [${host}] ${entry.message}${took}`
  const lines = [head]
  if (entry.opId !== undefined) lines.push(`  op=${entry.opId}`)
  if (entry.extra !== undefined) lines.push(`  extra=${JSON.stringify(entry.extra)}`)
  if (entry.detail !== undefined) {
    for (const line of entry.detail.split('\n')) lines.push(`  | ${line}`)
  }
  return `${lines.join('\n')}\n`
}

/** 毫秒 → 可读耗时（<1s 显示毫秒，否则保留一位小数的秒）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

/** 本地日期 → `YYYY-MM-DD`。 */
export function dayOf(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 某一天的日志文件路径。 */
export function logFilePath(dir: string, day: string): string {
  return path.join(dir, `connection-${day}.log`)
}

/** 从文件名里取出日期（不是本模块的文件返回 undefined）。 */
export function dayOfFile(name: string): string | undefined {
  const match = /^connection-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)
  return match?.[1]
}

/**
 * 需要删除的过期文件（保留最近 retentionDays 天，含今天）。
 *
 * 用显式循环而不是链式 filter：类型谓词在某些打包器内联时会丢，
 * 这里不依赖类型收窄，读起来也更直白。
 */
export function expiredFiles(names: readonly string[], today: string, retentionDays: number): string[] {
  const keep = Math.max(1, retentionDays)
  const dated: Array<{ name: string; day: string }> = []
  for (const name of names) {
    const day = dayOfFile(name)
    if (day === undefined) continue
    // 只考虑「今天及更早」的文件；未来日期的文件（时钟回拨 / 手工创建）不动。
    if (day > today) continue
    dated.push({ name, day })
  }
  // 按日期倒序，前 keep 个留下（字符串比较对 ISO 日期即时间序）。
  dated.sort((a, b) => b.day.localeCompare(a.day))
  const kept = new Set<string>()
  for (const item of dated.slice(0, keep)) kept.add(item.name)
  const out: string[] = []
  for (const item of dated) {
    if (!kept.has(item.name)) out.push(item.name)
  }
  return out
}

/**
 * 文件落盘实现。
 *
 * 写入串行排队（一条 Promise 链）：并发同步多个主机时不会互相覆盖，
 * 也不会因为 await 顺序错乱把日志写串行。
 */
export class FileConnectionLogSink implements ConnectionLogSink {
  private queue: Promise<void> = Promise.resolve()
  private lastSweptDay: string | undefined

  constructor(private readonly options: FileSinkOptions) {}

  write(entry: ConnectionLogEntry): void {
    // 同步入队、异步执行：调用方绝不等待磁盘。
    this.queue = this.queue.then(async () => {
      try {
        const now = this.options.now?.() ?? new Date()
        const day = dayOf(new Date(entry.at))
        await mkdir(this.options.dir, { recursive: true })
        await appendFile(logFilePath(this.options.dir, day), formatEntry(entry), 'utf8')
        // 每天最多清扫一次过期文件，避免每条日志都 readdir。
        if (this.lastSweptDay !== dayOf(now)) {
          this.lastSweptDay = dayOf(now)
          await this.sweep(dayOf(now))
        }
      } catch {
        /* 磁盘满 / 无权限：日志落盘失败不能影响业务 */
      }
    })
  }

  /** 等待队列排空（测试与退出前用）。 */
  async flush(): Promise<void> {
    await this.queue
  }

  /** 删除超过保留期的日志文件。 */
  async sweep(today: string): Promise<string[]> {
    try {
      const names = await readdir(this.options.dir)
      const stale = expiredFiles(names, today, this.options.retentionDays ?? DEFAULT_LOG_RETENTION_DAYS)
      for (const name of stale) await unlink(path.join(this.options.dir, name)).catch(() => undefined)
      return stale
    } catch {
      return []
    }
  }
}
