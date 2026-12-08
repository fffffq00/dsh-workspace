/*
 * @Description: 「远程工作区」页面是否正在显示 —— 全局状态条据此避让
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/page/panel-presence.ts
 *
 * 页面自己顶部已经有醒目的进度条；再叠一条全局条就是重复打扰。
 * 所以全局条只在用户离开本页（在会话里跟模型对话）时才出现。
 *
 * 为什么不用 layout 服务判断：layout.selectPanel 有，但「当前选中哪个 panel」只暴露在
 * 内部的 panelInfo store 上，跨宿主版本取法不稳定。页面挂载 / 卸载是稳定的信号。
 */

let mounted = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* 单个订阅失败不影响其它 */
    }
  }
}

/** 页面挂载时调用，返回卸载用的清理函数（useEffect 直接 return 它）。 */
export function markPanelMounted(): () => void {
  mounted += 1
  emit()
  let done = false
  return () => {
    if (done) return
    done = true
    mounted = Math.max(0, mounted - 1)
    emit()
  }
}

export function isPanelMounted(): boolean {
  return mounted > 0
}

export function subscribePanelPresence(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
