/*
 * @Description: 添加工作区弹窗的选项显隐与提交值测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/mode-options.test.ts
 */
import { describe, expect, it } from 'vitest'
import { serverOptionInput, serverOptionVisibility } from './mode-options.js'

describe('serverOptionVisibility', () => {
  it('agentless：整块 Server 选项都不出现', () => {
    expect(serverOptionVisibility('agentless')).toEqual({
      syncPlugins: false,
      syncProfile: false,
      registerWorkspace: false,
      syncMemory: false,
      installOptions: false
    })
  })

  it('full-proxy：全部显示', () => {
    expect(serverOptionVisibility('full-proxy')).toEqual({
      syncPlugins: true,
      syncProfile: true,
      registerWorkspace: true,
      syncMemory: true,
      installOptions: true
    })
  })

  it('tool-offload：只保留插件同步与安装项，隐藏凭据 / 工作区 / 记忆', () => {
    const visible = serverOptionVisibility('tool-offload')
    expect(visible.syncPlugins).toBe(true)
    expect(visible.installOptions).toBe(true)
    // 这三项在 offload 下无意义，且同步凭据会把本机密钥扩散到内网节点
    expect(visible.syncProfile).toBe(false)
    expect(visible.registerWorkspace).toBe(false)
    expect(visible.syncMemory).toBe(false)
  })
})

describe('serverOptionInput', () => {
  const allOn = { syncPlugins: true, syncProfile: true, registerWorkspace: true, syncMemory: true }

  it('full-proxy 原样提交用户勾选', () => {
    expect(serverOptionInput('full-proxy', allOn)).toEqual({
      autoSyncPlugins: true,
      autoSyncProfile: true,
      autoRegisterWorkspace: true,
      syncMemory: true
    })
    expect(serverOptionInput('full-proxy', { ...allOn, syncProfile: false, syncMemory: false })).toEqual({
      autoSyncPlugins: true,
      autoSyncProfile: false,
      autoRegisterWorkspace: true,
      syncMemory: false
    })
  })

  it('tool-offload 把隐藏项显式提交为 false（不能沿用上次的 true）', () => {
    // 关键场景：用户先在 full-proxy 下勾选，再切到 tool-offload。
    // 若不覆盖，绑定里仍留着 autoSyncProfile: true，切回 full-proxy 时行为与操作不符。
    expect(serverOptionInput('tool-offload', allOn)).toEqual({
      autoSyncPlugins: true,
      autoSyncProfile: false,
      autoRegisterWorkspace: false,
      syncMemory: false
    })
  })

  it('agentless 下全部为 false', () => {
    expect(serverOptionInput('agentless', allOn)).toEqual({
      autoSyncPlugins: false,
      autoSyncProfile: false,
      autoRegisterWorkspace: false,
      syncMemory: false
    })
  })

  it('tool-offload 下插件同步仍跟随用户勾选', () => {
    expect(serverOptionInput('tool-offload', { ...allOn, syncPlugins: false }).autoSyncPlugins).toBe(false)
    expect(serverOptionInput('tool-offload', allOn).autoSyncPlugins).toBe(true)
  })
})
