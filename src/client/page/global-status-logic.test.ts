/*
 * @Description: 全局状态条判定 + 页面在场标记 + 分区跳转订阅的单元测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/global-status-logic.test.ts
 *
 * 这三个模块决定「什么时候打扰用户」「弹窗关了之后进度还在不在」，
 * 出错的代价是「看起来什么都没发生」或「进度条永远不消失」，所以单独守一道。
 */
import { describe, expect, it } from 'vitest'
import { attentionCount, needsAttention, pickAttentionTarget } from './global-status-logic.js'
import { isPanelMounted, markPanelMounted, subscribePanelPresence } from './panel-presence.js'
import { onSectionRequest, requestSectionNow, takeRequestedSection, takeRequestedTarget } from './update-flag.js'
import type { RemoteServerStatusView } from '../../wire/remote-server.js'

function status(phase: RemoteServerStatusView['phase'], hostKey = 'root@h:22'): RemoteServerStatusView {
  return {
    hostKey,
    hostId: 'h',
    phase,
    submode: 'full-proxy',
    reconnectCount: 0,
    workspaces: 1
  }
}

describe('全局状态条判定', () => {
  it('只有进行中与出错才需要提示', () => {
    expect(needsAttention(status('bootstrapping'))).toBe(true)
    expect(needsAttention(status('connecting'))).toBe(true)
    expect(needsAttention(status('reconnecting'))).toBe(true)
    expect(needsAttention(status('error'))).toBe(true)
    // ready / idle：正常使用中，绝不打扰。
    expect(needsAttention(status('ready'))).toBe(false)
    expect(needsAttention(status('idle'))).toBe(false)
    expect(attentionCount([status('ready'), status('idle'), status('tunnel' as never)])).toBe(0)
  })

  it('优先显示进行中的那条，全都失败时才显示错误', () => {
    const busy = pickAttentionTarget([status('error', 'a@h:22'), status('bootstrapping', 'b@h:22')])
    expect(busy).toMatchObject({ isError: false, target: { hostKey: 'b@h:22' } })

    const failed = pickAttentionTarget([status('ready', 'a@h:22'), status('error', 'b@h:22')])
    expect(failed).toMatchObject({ isError: true, target: { hostKey: 'b@h:22' } })

    expect(pickAttentionTarget([status('ready'), status('idle')])).toBeUndefined()
  })

  it('进行中内部顺序固定，避免两次轮询之间标题乱跳', () => {
    const picked = pickAttentionTarget([status('reconnecting', 'a@h:22'), status('connecting', 'b@h:22'), status('bootstrapping', 'c@h:22')])
    expect(picked?.target.hostKey).toBe('c@h:22')
    const second = pickAttentionTarget([status('reconnecting', 'a@h:22'), status('connecting', 'b@h:22')])
    expect(second?.target.hostKey).toBe('b@h:22')
  })

  it('attentionCount 统计所有需要提示的主机', () => {
    expect(attentionCount([status('bootstrapping'), status('error'), status('ready'), status('idle')])).toBe(2)
  })
})

describe('页面在场标记', () => {
  it('挂载 / 卸载对称，卸载幂等', () => {
    expect(isPanelMounted()).toBe(false)
    const off = markPanelMounted()
    expect(isPanelMounted()).toBe(true)
    // 重复调用清理函数不能把计数减成负数（StrictMode 会跑两次）。
    off()
    off()
    expect(isPanelMounted()).toBe(false)
  })

  it('状态变化会通知订阅者，退订后不再收到', () => {
    let hits = 0
    const off = subscribePanelPresence(() => {
      hits += 1
    })
    const release = markPanelMounted()
    expect(hits).toBe(1)
    release()
    expect(hits).toBe(2)
    off()
    const again = markPanelMounted()
    expect(hits).toBe(2)
    again()
  })
})

describe('分区跳转（全局状态条「查看详情」）', () => {
  it('页面没挂载时存成待消费值，挂载后 take 一次即清', () => {
    takeRequestedSection() // 清掉可能残留的值
    requestSectionNow('remote')
    expect(takeRequestedSection()).toBe('remote')
    expect(takeRequestedSection()).toBeNull()
  })

  it('页面已挂载时直接通知，且不留待消费值（否则下次重挂会莫名跳转）', () => {
    takeRequestedSection()
    const seen: string[] = []
    const off = onSectionRequest((s) => seen.push(s))
    requestSectionNow('remote')
    expect(seen).toEqual(['remote'])
    expect(takeRequestedSection()).toBeNull()
    off()
  })

  it('单个监听抛错不影响其它监听', () => {
    const seen: string[] = []
    const bad = onSectionRequest(() => {
      throw new Error('boom')
    })
    const good = onSectionRequest((s) => seen.push(s))
    expect(() => requestSectionNow('settings')).not.toThrow()
    expect(seen).toEqual(['settings'])
    bad()
    good()
    takeRequestedSection()
  })

  it('跳转可以带上目标主机：监听者能收到第二个参数', () => {
    takeRequestedSection()
    takeRequestedTarget()
    const seen: Array<[string, string | undefined]> = []
    const off = onSectionRequest((s, target) => seen.push([s, target]))
    requestSectionNow('logs', 'host-42')
    expect(seen).toEqual([['logs', 'host-42']])
    // 页面已挂载时不留下待消费值。
    expect(takeRequestedSection()).toBeNull()
    expect(takeRequestedTarget()).toBeNull()
    off()
  })

  it('页面未挂载时目标随分区一起留存，挂载后成对取走', () => {
    takeRequestedSection()
    takeRequestedTarget()
    requestSectionNow('logs', 'host-7')
    expect(takeRequestedSection()).toBe('logs')
    expect(takeRequestedTarget()).toBe('host-7')
    // 取过即清，不会让下一次挂载莫名跳转。
    expect(takeRequestedTarget()).toBeNull()
  })

  it('不带目标的跳转不会继承上一次的目标', () => {
    takeRequestedSection()
    takeRequestedTarget()
    requestSectionNow('logs', 'host-9')
    takeRequestedSection()
    takeRequestedTarget()
    requestSectionNow('remote')
    expect(takeRequestedSection()).toBe('remote')
    expect(takeRequestedTarget()).toBeNull()
  })
})
