/*
 * @Description: 远端安装本插件后把它登记进 profile bundles
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/workspace-install.test.ts
 *
 * 这条命令是 tool-offload 能不能用的分水岭：
 * `dsh plugin add` 只写 dependencies，profile 只加载 dsh.profile.bundles 里列出的包。
 * 少了这一步，插件装好了、进程重启了，/_dshws_tools 依然 404，
 * 于是本地同名插件继续生效 —— 正是用户实机踩到的那个 bug。
 */
import { describe, expect, it } from 'vitest'
import { registerBundleCommand, REMOTE_STAGE_DIR } from './workspace-install.js'

/** 把 base64 脚本解回来，便于断言内容（而不是断言一整串乱码）。 */
function decodeScript(command: string): string {
  const match = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(command)
  if (match?.[1] === undefined) throw new Error('命令里找不到 base64 脚本')
  return Buffer.from(match[1], 'base64').toString('utf8')
}

describe('registerBundleCommand', () => {
  it('把包名写进 dsh.profile.bundles', () => {
    const script = decodeScript(registerBundleCommand('@yh4922/dsh-workspace'))
    expect(script).toContain('pkg.dsh')
    expect(script).toContain('dsh.profile')
    expect(script).toContain('profile.bundles')
    // 包名经 JSON.stringify 生成，是双引号字面量
    expect(script).toContain('"@yh4922/dsh-workspace"')
  })

  it('插到数组首位而不是追加到末尾', () => {
    const script = decodeScript(registerBundleCommand('@yh4922/dsh-workspace'))
    // profile 的 patch 层按 bundles 数组顺序叠加，本插件的工具归属补丁必须最先装
    expect(script).toContain('[name].concat(rest)')
    expect(script).toContain('bundles.filter((item) => item !== name)')
    // push 到末尾 = 补丁晚于 dsh-code-index 装上 = 未归因工具全量兜底
    expect(script).not.toContain('bundles.push(')
  })

  it('幂等：已在首位时不重写文件', () => {
    const script = decodeScript(registerBundleCommand('@yh4922/dsh-workspace'))
    expect(script).toContain('bundles[0] === name')
    expect(script).toContain('bundle already first')
  })

  it('已在列表但不在首位时也挪到首位（旧版本装过的机器）', () => {
    const script = decodeScript(registerBundleCommand('@yh4922/dsh-workspace'))
    // filter + concat 的顺序决定了这一点：无论原来在第几位都会被提前
    expect(script).toContain('const rest = bundles.filter')
    expect(script).toContain('profile.bundles = [name].concat(rest)')
  })

  it('目标文件是 profile 的 package.json（用 $HOME 展开，不硬编码 /root）', () => {
    const script = decodeScript(registerBundleCommand('@yh4922/dsh-workspace'))
    expect(script).toContain("process.env.HOME")
    expect(script).toContain('/.dsh/profiles/web/package.json')
    // 硬编码 /root 会在非 root 用户的主机上写错文件
    expect(script).not.toContain("'/root/")
  })

  it('用 node 读写 JSON，不依赖 jq / sed', () => {
    // 远端精简容器不一定有 jq；node 是隔离运行时自带的
    const command = registerBundleCommand('@yh4922/dsh-workspace')
    expect(command).toContain('node ')
    expect(command).not.toContain('jq')
  })

  it('经隔离运行时执行（node 在 PATH 里）', () => {
    const command = registerBundleCommand('@yh4922/dsh-workspace')
    expect(command).toContain('DSHWS_RUNTIME_ROOT')
    expect(command).toContain('node/bin')
  })

  it('包名经过 JSON 转义，注入不进来', () => {
    // 带引号与语句分隔符的恶意包名：JSON.stringify 必须转义，不能原样拼进脚本
    const script = decodeScript(registerBundleCommand(`x"; require('node:fs').rmSync('/',{recursive:true}); //`))
    // 关键：那个引号必须是转义形态（前面带反斜杠），否则包名就能闭合字符串、注入语句
    expect(script).toContain('\\"')
    expect(script).toMatch(/x\\"; require\(/)
  })
})

describe('REMOTE_STAGE_DIR', () => {
  it('位于远端 HOME 下（不写系统目录）', () => {
    expect(REMOTE_STAGE_DIR).toBe('$HOME/.dsh/remote-server-staging')
  })
})
