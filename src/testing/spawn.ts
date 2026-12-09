/*
 * @Description: 测试用环境探测 —— 当前进程能否启动子进程并捕获它的输出
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/testing/spawn.ts
 *
 * 为什么需要：DSH 的 Windows 沙箱（workspace-write / read-only）禁止子进程通过命名管道回传
 * stdio，execFile / execFileSync / spawn 默认的 pipe 方式一律 EPERM。这类用例在沙箱里注定失败，
 * 但它们本身没有缺陷 —— 用 skipIf 明确跳过，比让整套测试长期挂着 4 个红点要好：
 * 红点会让真正的回归淹没在噪声里，也没人再去读它。
 *
 * 探测方式用当前 node 自己跑一个空脚本：不依赖 git / powershell 是否安装，只测沙箱这一件事。
 */
import { execFileSync } from 'node:child_process'

let cached: boolean | undefined

/** 能否 spawn 子进程并拿到它的输出（沙箱里为 false）。 */
export function canCaptureChildOutput(): boolean {
  if (cached !== undefined) return cached
  try {
    execFileSync(process.execPath, ['-e', ''], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 })
    cached = true
  } catch {
    cached = false
  }
  return cached
}

/** 给被跳过时看的说明，写进用例名后缀。 */
export const SANDBOX_SKIP_REASON = '（DSH 沙箱禁止子进程捕获输出，需在完整权限下运行）'
