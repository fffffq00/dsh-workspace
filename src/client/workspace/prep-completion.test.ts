/*
 * @Description: 「正在准备远端环境」完成态交互的测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/prep-completion.test.ts
 */
import { describe, expect, it } from 'vitest'
import { prepCompletion } from './prep-completion.js'

describe('prepCompletion', () => {
  describe('未就绪', () => {
    it.each(['agentless', 'full-proxy', 'tool-offload'] as const)(
      '%s 模式下都是「准备中…」并禁用',
      (mode) => {
        const c = prepCompletion(mode, false, false)
        expect(c).toEqual({
          hintKey: 'add.prep.hint',
          primaryLabelKey: 'add.prep.waiting',
          primaryDisabled: true,
          primaryAction: 'waiting'
        })
      }
    )
  })

  describe('full-proxy 已就绪', () => {
    it('保留「在新标签页打开」', () => {
      const c = prepCompletion('full-proxy', true, true)
      expect(c).toEqual({
        hintKey: 'add.prep.doneHint',
        primaryLabelKey: 'add.prep.open',
        primaryDisabled: false,
        primaryAction: 'open-remote'
      })
    })

    it('拿不到 url 时退化为「进入工作区」，不显示点了没反应的按钮', () => {
      const c = prepCompletion('full-proxy', true, false)
      expect(c.primaryAction).toBe('enter-workspace')
      expect(c.primaryLabelKey).toBe('add.prep.enter')
      expect(c.hintKey).toBe('add.prep.offloadDoneHint')
    })
  })

  describe('tool-offload 已就绪', () => {
    it('隐藏「在新标签页打开」，改为「进入工作区」', () => {
      const c = prepCompletion('tool-offload', true, true)
      expect(c.primaryAction).toBe('enter-workspace')
      expect(c.primaryLabelKey).toBe('add.prep.enter')
      expect(c.primaryDisabled).toBe(false)
      // 提示文案改为工具节点就绪
      expect(c.hintKey).toBe('add.prep.offloadDoneHint')
      // 绝不能出现新标签页相关的文案
      expect(c.hintKey).not.toBe('add.prep.doneHint')
      expect(c.primaryLabelKey).not.toBe('add.prep.open')
    })

    it('即使 status 里带了 url 也不开新标签页', () => {
      // 该模式不访问远端 Web 页面、也没同步登录凭据，开新标签页只会撞「开始使用」
      const c = prepCompletion('tool-offload', true, true)
      expect(c.primaryAction).not.toBe('open-remote')
    })
  })

  it('agentless 理论上不会进这个弹窗，就绪时也按「进入工作区」兜底', () => {
    const c = prepCompletion('agentless', true, true)
    expect(c.primaryAction).toBe('enter-workspace')
  })
})
