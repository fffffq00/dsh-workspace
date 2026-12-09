/*
 * @Description: 连接日志（耗时 / 关联 id / 落盘）与按天滚动清理的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/log/sink.test.ts
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionLog } from './connection-log.js'
import { dayOf, dayOfFile, expiredFiles, FileConnectionLogSink, formatDuration, formatEntry, logFilePath } from './sink.js'
import type { ConnectionLogEntry } from '../types.js'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshws-log-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function entry(over: Partial<ConnectionLogEntry> = {}): ConnectionLogEntry {
  return {
    id: 'e1',
    hostId: 'h1',
    at: '2026-12-09T11:20:31.000Z',
    level: 'info',
    stage: 'sync-plugins',
    message: '已安装 dsh-code-index',
    ...over
  }
}

describe('formatDuration', () => {
  it('毫秒 / 秒 / 分钟三档', () => {
    expect(formatDuration(42)).toBe('42ms')
    expect(formatDuration(2300)).toBe('2.3s')
    expect(formatDuration(65_000)).toBe('1m5s')
    expect(formatDuration(Number.NaN)).toBe('?')
    expect(formatDuration(-1)).toBe('?')
  })
})

describe('formatEntry', () => {
  it('单行格式含时间 / 级别 / 阶段 / 主机 / 耗时', () => {
    const text = formatEntry(entry({ durationMs: 2300 }))
    expect(text).toContain('[INFO] [sync-plugins] [h1] 已安装 dsh-code-index（耗时 2.3s）')
    expect(text.endsWith('\n')).toBe(true)
  })

  it('时间戳是本地时间（不是 UTC）', () => {
    const at = new Date(2026, 11, 9, 19, 40, 5)
    expect(formatEntry(entry({ at: at.toISOString() }))).toContain('[2026-12-09 19:40:05]')
  })

  it('系统日志的主机列显示 system', () => {
    expect(formatEntry(entry({ hostId: '' }))).toContain('[system]')
  })

  it('多行 detail 缩进续行，一条日志仍是一个块', () => {
    const text = formatEntry(entry({ detail: '第一行\n第二行' }))
    const lines = text.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe('  | 第一行')
    expect(lines[2]).toBe('  | 第二行')
  })

  it('opId 与 extra 会被写出', () => {
    const text = formatEntry(entry({ opId: 'op-1', extra: { plugin: 'a' } }))
    expect(text).toContain('op=op-1')
    expect(text).toContain('extra={"plugin":"a"}')
  })
})

describe('dayOf / dayOfFile / expiredFiles', () => {
  it('dayOf 输出本地日期', () => {
    expect(dayOf(new Date(2026, 11, 9, 23, 59))).toBe('2026-12-09')
  })

  it('dayOfFile 只认本模块的文件名', () => {
    expect(dayOfFile('connection-2026-12-09.log')).toBe('2026-12-09')
    expect(dayOfFile('other.log')).toBeUndefined()
    expect(dayOfFile('connection-bad.log')).toBeUndefined()
  })

  it('保留最近 N 天，超出的删除', () => {
    const names = ['connection-2026-12-09.log', 'connection-2026-12-08.log', 'connection-2026-12-01.log', 'notes.txt']
    expect(expiredFiles(names, '2026-12-09', 2)).toEqual(['connection-2026-12-01.log'])
  })

  it('保留天数至少为 1', () => {
    const names = ['connection-2026-12-09.log', 'connection-2026-12-08.log']
    expect(expiredFiles(names, '2026-12-09', 0)).toEqual(['connection-2026-12-08.log'])
  })
})

describe('FileConnectionLogSink', () => {
  it('按天写入对应文件，flush 后内容可读', async () => {
    const dir = await tempDir()
    const sink = new FileConnectionLogSink({ dir, retentionDays: 7 })
    sink.write(entry({ at: new Date(2026, 11, 9, 10, 0, 0).toISOString() }))
    await sink.flush()
    const files = await readdir(dir)
    expect(files).toContain('connection-2026-12-09.log')
    const text = await readFile(logFilePath(dir, '2026-12-09'), 'utf8')
    expect(text).toContain('已安装 dsh-code-index')
  })

  it('并发写入串行化，全部落盘', async () => {
    const dir = await tempDir()
    const sink = new FileConnectionLogSink({ dir })
    for (let i = 0; i < 20; i += 1) sink.write(entry({ id: `e${i}`, message: `line-${i}` }))
    await sink.flush()
    const text = await readFile(logFilePath(dir, dayOf(new Date(2026, 11, 9))), 'utf8')
    for (let i = 0; i < 20; i += 1) expect(text).toContain(`line-${i}`)
  })

  it('清理过期文件', async () => {
    const dir = await tempDir()
    // 保留 3 天 = 12-09 / 12-08 / 12-07；11-01 必须被删掉。
    await writeFile(path.join(dir, 'connection-2026-11-01.log'), 'old\n')
    await writeFile(path.join(dir, 'connection-2026-12-07.log'), 'd3\n')
    await writeFile(path.join(dir, 'connection-2026-12-08.log'), 'd2\n')
    await writeFile(path.join(dir, 'connection-2026-12-09.log'), 'today\n')
    const sink = new FileConnectionLogSink({ dir, retentionDays: 3 })
    const removed = await sink.sweep('2026-12-09')
    expect(removed).toEqual(['connection-2026-11-01.log'])
    expect((await readdir(dir)).sort()).toEqual([
      'connection-2026-12-07.log',
      'connection-2026-12-08.log',
      'connection-2026-12-09.log'
    ])
  })

  it('目录不可写时不抛错（日志失败不能拖垮业务）', async () => {
    const sink = new FileConnectionLogSink({ dir: path.join(tmpdir(), 'dshws-log-nonexistent-x', '\u0000bad') })
    expect(() => sink.write(entry())).not.toThrow()
    await expect(sink.flush()).resolves.toBeUndefined()
  })
})

describe('ConnectionLog', () => {
  it('落盘 + 内存双写，且 sink 抛错不影响写入', () => {
    const written: ConnectionLogEntry[] = []
    const log = new ConnectionLog(10, {
      write: (item) => {
        written.push(item)
        throw new Error('disk full')
      }
    })
    expect(() => log.info('h1', 'sync-plugins', 'ok', undefined, { durationMs: 5, opId: 'op' })).not.toThrow()
    expect(written).toHaveLength(1)
    expect(log.list()).toHaveLength(1)
  })

  it('耗时 / 关联 id / 结构化字段透传', () => {
    const log = new ConnectionLog()
    const item = log.append('h1', 'info', 'x', 'msg', undefined, { durationMs: 120, opId: 'op-1', extra: { a: 1 } })
    expect(item).toMatchObject({ durationMs: 120, opId: 'op-1', extra: { a: 1 } })
  })

  it('未提供时不写空字段', () => {
    const log = new ConnectionLog()
    const item = log.append('h1', 'info', 'x', 'msg')
    expect(item).not.toHaveProperty('durationMs')
    expect(item).not.toHaveProperty('opId')
    expect(item).not.toHaveProperty('extra')
  })

  it('超过容量时丢弃最旧的', () => {
    const log = new ConnectionLog(3)
    for (let i = 0; i < 5; i += 1) log.info('h1', 'x', `m${i}`)
    expect(log.list().map((item) => item.message)).toEqual(['m4', 'm3', 'm2'])
  })

  it('clear 只清内存，不删落盘文件', async () => {
    const dir = await tempDir()
    const sink = new FileConnectionLogSink({ dir })
    const log = new ConnectionLog(10, sink)
    log.info('h1', 'x', 'kept-on-disk')
    await sink.flush()
    log.clear()
    expect(log.list()).toEqual([])
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    const text = await readFile(path.join(dir, files[0] as string), 'utf8')
    expect(text).toContain('kept-on-disk')
  })
})
