/*
 * @Description: 连接日志 —— 失败必须逐条可见，禁止静默吞掉；按天落盘
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/log/connection-log.ts
 *
 * 两处存放：
 * 1. **内存环形缓冲**（本文件主体）：UI 轮询 `logs` 时读它，进程退出即消失；
 * 2. **按天滚动文件**（`ConnectionLogSink` 实现，见 log/sink.ts）：
 *    `~/.dsh/workspaces/logs/connection-YYYY-MM-DD.log`，保留 N 天。
 *    写入失败绝不回灌到日志链路本身 —— 日志不能因为磁盘满而把业务拖垮。
 *
 * 每条日志可带：
 * - `durationMs`：这一步花了多久（插件安装、SSH 握手、隧道重建……）
 * - `opId`：同一次用户操作（一次同步、一次卸载）的多行可以归组
 */
import { randomUUID } from 'node:crypto'
import type { ConnectionLogEntry } from '../types.js'

/** 落盘目标（由 runtime 注入；测试可传内存替身）。 */
export interface ConnectionLogSink {
  /** 追加一行（已格式化）。实现方必须自己吞掉所有异常。 */
  write(entry: ConnectionLogEntry): void
}

export interface AppendOptions {
  /** 这一步耗时（毫秒）。 */
  durationMs?: number
  /** 同一次操作的关联 id（前端据此把多行归成一组）。 */
  opId?: string
  /** 结构化附加信息（不参与展示，供排查与导出）。 */
  extra?: Record<string, unknown>
}

/**
 * 环形连接日志。
 *
 * 存在的理由：dsh-remote 把单文件失败一律 `catch {}` 吞掉，
 * 用户看到的只是「同步完成」但文件不全，无从排查。
 * 这里所有失败都必须留痕，且可在 UI 上按主机查看。
 */
export class ConnectionLog {
  private entries: ConnectionLogEntry[] = []
  private listeners = new Set<(entry: ConnectionLogEntry) => void>()

  constructor(
    private readonly capacity = 500,
    /** 落盘目标；undefined = 只留内存。 */
    private sink?: ConnectionLogSink
  ) {}

  /** 换一个落盘目标（runtime 装配完文件写入器后调用）。 */
  setSink(sink: ConnectionLogSink | undefined): void {
    this.sink = sink
  }

  /** 追加一条日志并通知订阅者。 */
  append(
    hostId: string,
    level: ConnectionLogEntry['level'],
    stage: string,
    message: string,
    detail?: string,
    options: AppendOptions = {}
  ): ConnectionLogEntry {
    const entry: ConnectionLogEntry = {
      id: randomUUID(),
      hostId,
      at: new Date().toISOString(),
      level,
      stage,
      message,
      ...(detail !== undefined ? { detail } : {}),
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.opId === undefined ? {} : { opId: options.opId }),
      ...(options.extra === undefined ? {} : { extra: options.extra })
    }
    this.entries.push(entry)
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity)
    }
    // 落盘：实现方自己吞异常，这里再兜一层，日志写入绝不能影响业务。
    try {
      this.sink?.write(entry)
    } catch {
      /* 落盘失败不影响内存日志 */
    }
    for (const listener of this.listeners) {
      // 监听器抛错不能影响日志写入本身。
      try {
        listener(entry)
      } catch {
        /* 订阅者自身的问题，不回灌到日志链路 */
      }
    }
    return entry
  }

  info(hostId: string, stage: string, message: string, detail?: string, options?: AppendOptions): void {
    this.append(hostId, 'info', stage, message, detail, options)
  }

  warn(hostId: string, stage: string, message: string, detail?: string, options?: AppendOptions): void {
    this.append(hostId, 'warn', stage, message, detail, options)
  }

  /** 记录错误。error 可以是任意抛出物，统一提取 message 与 stack。 */
  error(hostId: string, stage: string, message: string, cause?: unknown, options?: AppendOptions): void {
    const detail =
      cause instanceof Error
        ? `${cause.message}\n${cause.stack ?? ''}`.trim()
        : cause === undefined
          ? undefined
          : String(cause)
    this.append(hostId, 'error', stage, message, detail, options)
  }

  /** 列出日志，可按主机过滤，最新在前。 */
  list(hostId?: string, limit = 200): ConnectionLogEntry[] {
    const filtered =
      hostId === undefined ? this.entries : this.entries.filter((e) => e.hostId === hostId)
    return filtered.slice(-limit).reverse()
  }

  /** 清空日志（可按主机）。只清内存；落盘文件保留，便于事后追溯。 */
  clear(hostId?: string): void {
    this.entries =
      hostId === undefined ? [] : this.entries.filter((entry) => entry.hostId !== hostId)
  }

  /** 订阅新日志，返回取消订阅函数。 */
  subscribe(listener: (entry: ConnectionLogEntry) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
