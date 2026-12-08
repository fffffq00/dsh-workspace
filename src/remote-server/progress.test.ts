/*
 * @Description: 进度模型纯函数测试（阶段百分比、只增不减合并、进行中判定）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/progress.test.ts
 */
import { describe, expect, it } from 'vitest'
import { mergeProgress, progressOf, STAGE_PROGRESS, stageInProgress } from './progress.js'

describe('进度模型', () => {
  it('阶段百分比符合约定的流程（10/30/55/80/95/100）', () => {
    expect(progressOf('check-env').progress).toBe(10)
    expect(progressOf('install-dsh').progress).toBe(30)
    expect(progressOf('sync-plugins').progress).toBe(55)
    expect(progressOf('launch').progress).toBe(80)
    expect(progressOf('tunnel').progress).toBe(95)
    expect(progressOf('ready').progress).toBe(100)
    // 每个阶段都必须有值，前端不会画出一条空进度条
    for (const value of Object.values(STAGE_PROGRESS)) expect(value).toBeGreaterThan(0)
  })

  it('detail 为空时不写字段', () => {
    expect(progressOf('launch', '')).toEqual({ progress: 80, stage: 'launch' })
    expect(progressOf('launch', 'dsh web --no-open')).toMatchObject({ detail: 'dsh web --no-open' })
  })

  it('合并只增不减：乱序上报不会让进度条回退', () => {
    const late = mergeProgress(progressOf('tunnel', 'x'), progressOf('check-env', 'y'))
    expect(late.progress).toBe(95)
    expect(late.stage).toBe('tunnel')
    // 同一阶段内只更新 detail
    expect(mergeProgress(progressOf('launch', 'a'), progressOf('launch', 'b')).detail).toBe('b')
  })

  it('快路径（复用实例）直接跳到 80% 后进隧道', () => {
    const reused = mergeProgress(undefined, progressOf('reuse'))
    expect(reused.progress).toBe(80)
    const tunnel = mergeProgress(reused, progressOf('tunnel'))
    expect(tunnel.progress).toBe(95)
    expect(mergeProgress(tunnel, progressOf('ready')).progress).toBe(100)
  })

  it('ready / error 不算进行中', () => {
    expect(stageInProgress('tunnel')).toBe(true)
    expect(stageInProgress('ready')).toBe(false)
    expect(stageInProgress('error')).toBe(false)
    expect(stageInProgress(undefined)).toBe(false)
  })
})
