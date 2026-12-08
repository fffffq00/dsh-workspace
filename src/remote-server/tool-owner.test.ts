/*
 * @Description: 工具归属索引（tool → 注册它的插件包名）的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/tool-owner.test.ts
 *
 * 关键契约：
 * 1. 补丁必须能读到 `this.ctx.fiber.name`（cordis 的 shadow ctx 让 this 指向调用方插件）。
 * 2. 读不到归属时一律 unknown —— 绝不猜测，也绝不吞掉注册。
 * 3. dispose 之后必须完全还原原型上的 register（否则别的测试/宿主会被污染）。
 */
import { describe, expect, it } from 'vitest'
import { createToolOwnerIndex, primeOwnerIndex } from './tool-owner.js'
import { UNKNOWN_PLUGIN } from '../wire/remote-server.js'

/** 模拟 cordis 的 ToolsService：register 挂在原型上，`this.ctx` 是调用方上下文。 */
class FakeTools {
  readonly registered: string[] = []
  constructor(private readonly pluginName: string | undefined) {}
  get ctx(): unknown {
    return this.pluginName === undefined ? {} : { fiber: { name: this.pluginName } }
  }
  register(definition: { name: string }): void {
    this.registered.push(definition.name)
  }
}

describe('createToolOwnerIndex', () => {
  it('记录工具 → 插件名的归属', () => {
    const tools = new FakeTools('dsh-code-index')
    const index = createToolOwnerIndex(tools)
    expect(index.active).toBe(true)
    tools.register({ name: 'code_index' })
    expect(index.ownerOf('code_index')).toBe('dsh-code-index')
    index.dispose()
  })

  it('多个插件各自注册自己的工具，互不串味', () => {
    const a = new FakeTools('plugin-a')
    const b = new FakeTools('plugin-b')
    // 同一个原型：第二个索引复用同一个补丁（幂等）。
    const ia = createToolOwnerIndex(a)
    const ib = createToolOwnerIndex(b)
    a.register({ name: 'tool-a' })
    b.register({ name: 'tool-b' })
    expect(ia.ownerOf('tool-a')).toBe('plugin-a')
    expect(ib.ownerOf('tool-b')).toBe('plugin-b')
    // 两个索引共享同一份记录（同进程单例语义），所以互相都看得到。
    expect(ia.ownerOf('tool-b')).toBe('plugin-b')
    ia.dispose()
    ib.dispose()
  })

  it('读不到 fiber.name 时归到 unknown', () => {
    const tools = new FakeTools(undefined)
    const index = createToolOwnerIndex(tools)
    tools.register({ name: 'mystery' })
    expect(index.ownerOf('mystery')).toBe(UNKNOWN_PLUGIN)
    index.dispose()
  })

  it('fiber.name 为 root 时也算 unknown（根作用域不是插件）', () => {
    const tools = new FakeTools('root')
    const index = createToolOwnerIndex(tools)
    tools.register({ name: 'root-tool' })
    expect(index.ownerOf('root-tool')).toBe(UNKNOWN_PLUGIN)
    index.dispose()
  })

  it('未注册过的工具返回 undefined（由上层按默认启用处理）', () => {
    const tools = new FakeTools('p')
    const index = createToolOwnerIndex(tools)
    expect(index.ownerOf('never-registered')).toBeUndefined()
    index.dispose()
  })

  it('snapshot 返回只读拷贝', () => {
    const tools = new FakeTools('p')
    const index = createToolOwnerIndex(tools)
    tools.register({ name: 'x' })
    const snap = index.snapshot()
    expect(snap).toEqual({ x: 'p' })
    snap.x = 'mutated'
    expect(index.ownerOf('x')).toBe('p')
    index.dispose()
  })

  it('dispose 还原原型的 register，之后不再记录', () => {
    const tools = new FakeTools('p')
    const proto = Object.getPrototypeOf(tools) as { register: unknown }
    const before = proto.register
    const index = createToolOwnerIndex(tools)
    expect(proto.register).not.toBe(before)
    index.dispose()
    expect(proto.register).toBe(before)
    // 还原后仍然能正常注册（不能把功能改坏）。
    tools.register({ name: 'after' })
    expect(tools.registered).toContain('after')
  })

  it('dispose 后索引清空', () => {
    const tools = new FakeTools('p')
    const index = createToolOwnerIndex(tools)
    tools.register({ name: 'x' })
    index.dispose()
    expect(index.ownerOf('x')).toBeUndefined()
    expect(index.snapshot()).toEqual({})
  })

  it('注册本身抛错时，记录不会吞掉异常', () => {
    class Throwing extends FakeTools {
      override register(): void {
        throw new Error('boom')
      }
    }
    const tools = new Throwing('p')
    const index = createToolOwnerIndex(tools)
    // 子类的 register 覆写会遮住原型补丁：这里验证补丁不会把异常吞成「静默成功」。
    expect(() => (tools as unknown as { register(): void }).register()).toThrow('boom')
    index.dispose()
  })

  it('补丁幂等：重复创建索引不会层层包裹', () => {
    const tools = new FakeTools('p')
    const i1 = createToolOwnerIndex(tools)
    const proto = Object.getPrototypeOf(tools) as { register: unknown }
    const wrapped = proto.register
    const i2 = createToolOwnerIndex(tools)
    expect(proto.register).toBe(wrapped)
    i1.dispose()
    // i2 还活着，补丁不能被 i1 拆掉。
    expect(proto.register).toBe(wrapped)
    i2.dispose()
    expect(proto.register).not.toBe(wrapped)
  })
})

describe('primeOwnerIndex', () => {
  it('补丁未生效时不猜测归属（保持空索引）', () => {
    const tools = { definitions: () => [{ name: 'x' }] }
    // 没有 register 的普通对象：补丁装不上。
    const index = createToolOwnerIndex(tools)
    expect(index.active).toBe(false)
    primeOwnerIndex(index, tools)
    expect(index.ownerOf('x')).toBeUndefined()
    index.dispose()
  })
})
