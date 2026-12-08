/*
 * @Description: 「添加工作区」弹窗的选项显隐判定（纯函数，便于单测）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/workspace/mode-options.ts
 *
 * 为什么单独成模块：这些判定决定用户能不能看到某个开关，属于「行为」而不是「样式」，
 * 但它又长在 JSX 里没法测。抽出来之后既能单测，也让规则只写一遍。
 */
import type { WireConnectionMode } from '../../wire/remote-server.js'

/** 弹窗里哪些 Server 模式专属选项该显示。 */
export interface ServerOptionVisibility {
  /** 插件同步：两种 Server 子模式都需要（远端要跑 code-index / code-graph 才有可转发的工具）。 */
  syncPlugins: boolean
  /** 登录 / 模型配置同步：只有 full-proxy 需要。 */
  syncProfile: boolean
  /** 把工作区注册到远端：只有 full-proxy 需要。 */
  registerWorkspace: boolean
  /** 全局记忆同步：跟随 profile 同步。 */
  syncMemory: boolean
  /** 远端安装代理 / 安装命令等高级项：两种 Server 子模式都需要。 */
  installOptions: boolean
}

/**
 * 按连接模式决定 Server 专属选项的显隐。
 *
 * - `agentless`：全部隐藏（老行为，弹窗里连 Server 选项块都不出现）。
 * - `full-proxy`：全部显示 —— 它把整个 Web 会话转发到远端，用户会在远端页面
 *   看到「开始使用（登录 / API Key）」与「无法创建默认工作区」。
 * - `tool-offload`：只显示插件同步与安装项。对话与模型请求都留在本地，
 *   远端只跑插件工具（走 `/_dshws_tools/*` 的 Bearer 令牌），
 *   同步凭据或注册工作区既无用、又会把本机密钥扩散到内网节点。
 */
export function serverOptionVisibility(mode: WireConnectionMode): ServerOptionVisibility {
  if (mode === 'agentless') {
    return {
      syncPlugins: false,
      syncProfile: false,
      registerWorkspace: false,
      syncMemory: false,
      installOptions: false
    }
  }
  const full = mode === 'full-proxy'
  return {
    syncPlugins: true,
    syncProfile: full,
    registerWorkspace: full,
    syncMemory: full,
    installOptions: true
  }
}

/**
 * 提交时该带上哪些开关。
 *
 * 隐藏的开关**不能**把用户上次的值提交上去：否则切到 tool-offload 后，
 * 之前 full-proxy 勾选的 `autoSyncProfile: true` 仍会写进绑定，
 * 下次切回 full-proxy 时行为与用户当时的操作不符。
 * 这里统一按当前模式的可见性决定「写 true」还是「显式写 false」。
 */
export function serverOptionInput(
  mode: WireConnectionMode,
  values: { syncPlugins: boolean; syncProfile: boolean; registerWorkspace: boolean; syncMemory: boolean }
): { autoSyncPlugins: boolean; autoSyncProfile: boolean; autoRegisterWorkspace: boolean; syncMemory: boolean } {
  const visible = serverOptionVisibility(mode)
  return {
    autoSyncPlugins: visible.syncPlugins ? values.syncPlugins : false,
    // 不可见时写 false 而不是省略：省略会让后端按「默认 true」处理，与用户所见不符。
    autoSyncProfile: visible.syncProfile ? values.syncProfile : false,
    autoRegisterWorkspace: visible.registerWorkspace ? values.registerWorkspace : false,
    syncMemory: visible.syncMemory ? values.syncMemory : false
  }
}
