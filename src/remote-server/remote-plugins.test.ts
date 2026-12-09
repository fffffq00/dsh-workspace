/*
 * @Description: 远端主机插件管理（实际安装清单 / 独立启停 / 卸载）的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/remote-plugins.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_DSH_BIN,
  findPatchBlock,
  installedThirdParty,
  isDisabledInPatch,
  isPluginPackageName,
  pruneBundlesShellCommand,
  removePluginCommand,
  removeRemotePlugin,
  resolveRemoteDshBin,
  splitPatchBlocks,
  toHostRows,
  withPluginDisabled
} from './remote-plugins.js'
import type { RemoteShell, ShellResult } from './shell.js'
import { parseRemoteProfile } from './plugin-sync.js'

const PATCH = `# header comment
- id: session-log-deepseek
  name: "@deepseek-ai/dsh-session-log-deepseek"
  config:
    enabled: false
- id: dsh-code-index
  name: dsh-code-index
  config:
    maxFiles: 10
- id: dsh-skill-hub
  name: dsh-skill-hub
  disabled: true
`

describe('isPluginPackageName', () => {
  it('accepts real package names', () => {
    expect(isPluginPackageName('dsh-code-index')).toBe(true)
    expect(isPluginPackageName('@lovedolove/dsh-codebase-memory-mcp')).toBe(true)
  })

  it('rejects empty, spaced, dash-prefixed and quoted names', () => {
    expect(isPluginPackageName('')).toBe(false)
    expect(isPluginPackageName('   ')).toBe(false)
    expect(isPluginPackageName('-rf')).toBe(false)
    expect(isPluginPackageName('a b')).toBe(false)
    expect(isPluginPackageName("a'b")).toBe(false)
  })
})

describe('installedThirdParty', () => {
  const state = parseRemoteProfile(
    JSON.stringify({
      dependencies: {
        '@deepseek-ai/dsh-base': '0.2.0',
        '@yh4922/dsh-workspace': 'file:/tmp/x.tgz',
        'dsh-code-index': '^0.14.2',
        '@lovedolove/dsh-codebase-memory-mcp': '0.1.10'
      }
    })
  )

  it('drops built-ins and the plugin itself', () => {
    expect(installedThirdParty(state)).toEqual(['@lovedolove/dsh-codebase-memory-mcp', 'dsh-code-index'])
  })

  it('returns an empty list for an empty state', () => {
    expect(installedThirdParty(undefined)).toEqual([])
  })
})

describe('splitPatchBlocks / findPatchBlock', () => {
  it('splits the three top-level entries', () => {
    const blocks = splitPatchBlocks(PATCH)
    expect(blocks.map((block) => block.id)).toEqual(['session-log-deepseek', 'dsh-code-index', 'dsh-skill-hub'])
  })

  it('finds an entry by id and reads disabled', () => {
    expect(findPatchBlock(PATCH, 'dsh-skill-hub')?.disabled).toBe(true)
    expect(findPatchBlock(PATCH, 'dsh-code-index')?.disabled).toBeUndefined()
    expect(findPatchBlock(PATCH, 'nope')).toBeUndefined()
  })

  it('treats only an explicit disabled: true as off', () => {
    expect(isDisabledInPatch(PATCH, 'dsh-skill-hub')).toBe(true)
    expect(isDisabledInPatch(PATCH, 'dsh-code-index')).toBe(false)
    expect(isDisabledInPatch(PATCH, 'dsh-rewind-plugin')).toBe(false)
  })
})

describe('withPluginDisabled', () => {
  it('disabling a plugin without a patch appends a minimal entry and keeps the rest', () => {
    const next = withPluginDisabled(PATCH, 'dsh-rewind-plugin', true)
    expect(isDisabledInPatch(next, 'dsh-rewind-plugin')).toBe(true)
    expect(next).toContain('- id: session-log-deepseek')
    expect(next).toContain('    maxFiles: 10')
    expect(isDisabledInPatch(next, 'dsh-skill-hub')).toBe(true)
  })

  it('disabling a configured plugin only adds disabled and keeps its config', () => {
    const next = withPluginDisabled(PATCH, 'dsh-code-index', true)
    expect(isDisabledInPatch(next, 'dsh-code-index')).toBe(true)
    expect(next).toContain('    maxFiles: 10')
    expect(next).toContain('  name: dsh-code-index')
  })

  it('re-enabling removes the disabled field and keeps the config', () => {
    const next = withPluginDisabled(PATCH, 'dsh-code-index', true)
    const back = withPluginDisabled(next, 'dsh-code-index', false)
    expect(isDisabledInPatch(back, 'dsh-code-index')).toBe(false)
    expect(back).toContain('    maxFiles: 10')
  })

  it('re-enabling a switch-only entry removes the whole entry', () => {
    const next = withPluginDisabled(PATCH, 'dsh-skill-hub', false)
    expect(findPatchBlock(next, 'dsh-skill-hub')).toBeUndefined()
    expect(next).not.toContain('dsh-skill-hub')
    expect(findPatchBlock(next, 'dsh-code-index')?.name).toBe('dsh-code-index')
  })

  it('never touches the dsh-workspace entry while toggling another plugin', () => {
    const withSelf = `${PATCH}- id: "@yh4922/dsh-workspace"
  name: "@yh4922/dsh-workspace"
  config:
    remoteServerProxy: ""
`
    const off = withPluginDisabled(withSelf, 'dsh-code-index', true)
    const on = withPluginDisabled(off, 'dsh-code-index', false)
    for (const text of [off, on]) {
      expect(findPatchBlock(text, '@yh4922/dsh-workspace')).toMatchObject({ id: '@yh4922/dsh-workspace' })
      expect(text).toContain('    remoteServerProxy: ""')
    }
  })

  it('enabling an already enabled plugin leaves the text untouched', () => {
    expect(withPluginDisabled(PATCH, 'dsh-code-index', false)).toBe(PATCH)
  })

  it('an empty patch file yields one minimal entry when disabling', () => {
    expect(withPluginDisabled('', 'dsh-code-index', true)).toBe('- id: dsh-code-index\n  name: dsh-code-index\n  disabled: true\n')
  })
})

describe('removeRemotePlugin 前置保护与后置校验', () => {
  const SELF = '@yh4922/dsh-workspace'
  const SELF_LINK = 'file:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'

  /** 造一个假 shell：记录命令，按 pattern 返回预设输出。 */
  function fakeShell(handlers: Array<{ match: RegExp; stdout?: string; code?: number }>): {
    shell: RemoteShell
    commands: string[]
  } {
    const commands: string[] = []
    const shell: RemoteShell = {
      async run(command: string): Promise<ShellResult> {
        commands.push(command)
        for (const handler of handlers) {
          if (handler.match.test(command)) {
            return {
              stdout: handler.stdout ?? '',
              stderr: '',
              code: handler.code ?? 0,
              timedOut: false,
              truncated: false
            }
          }
        }
        return { stdout: '', stderr: '', code: 0, timedOut: false, truncated: false }
      }
    }
    return { shell, commands }
  }

  const profile = (deps: Record<string, string>, bundles: string[]): string =>
    JSON.stringify({ dependencies: deps, dsh: { profile: { bundles } } })

  it('拒绝卸载本插件自身', async () => {
    const { shell, commands } = fakeShell([])
    const result = await removeRemotePlugin(shell, undefined, SELF)
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('本插件自身')
    expect(commands).toHaveLength(0)
  })

  it('拒绝卸载 DSH 内置组件', async () => {
    const { shell } = fakeShell([])
    const result = await removeRemotePlugin(shell, undefined, '@deepseek-ai/dsh-base')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('内置')
  })

  it('拒绝非法包名（防止拼进 shell）', async () => {
    const { shell } = fakeShell([])
    expect((await removeRemotePlugin(shell, undefined, '-rf')).ok).toBe(false)
    expect((await removeRemotePlugin(shell, undefined, 'a b')).ok).toBe(false)
  })

  it('【根因修复】悬空 file:*.tgz 依赖在 remove 之前先被迁移为 file: 目录', async () => {
    const dangling = 'file:/root/.dsh/remote-server-staging/yh4922-dsh-workspace-0.14.0.tgz'
    const { shell, commands } = fakeShell([
      { match: /cat "\$HOME\/\.dsh\/profiles\/web\/package\.json"/, stdout: profile({ [SELF]: dangling, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index']) },
      { match: /repair-dangling\.cjs/, stdout: 'repaired:file:/x.tgz -> file:/y' }
    ])
    await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    const repairIndex = commands.findIndex((c) => c.includes('repair-dangling.cjs'))
    const removeIndex = commands.findIndex((c) => c.includes('plugin --profile web remove'))
    expect(repairIndex).toBeGreaterThan(-1)
    expect(removeIndex).toBeGreaterThan(repairIndex)
  })

  it('【关键】link: 依赖（不装依赖的坏状态）在 remove 之前也必须被迁移', async () => {
    // link: 目录真实存在、bundles 齐全，但 pnpm 从没装过 ws/ssh2/socks/zod。
    // 卸载前不修好，卸载后重装依然起不来。
    const linkSpec = 'link:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'
    const { shell, commands } = fakeShell([
      { match: /cat "\$HOME\/\.dsh\/profiles\/web\/package\.json"/, stdout: profile({ [SELF]: linkSpec, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index']) },
      { match: /repair-dangling\.cjs/, stdout: 'repaired:link:/y -> file:/y' }
    ])
    await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    const repairIndex = commands.findIndex((c) => c.includes('repair-dangling.cjs'))
    const removeIndex = commands.findIndex((c) => c.includes('plugin --profile web remove'))
    expect(repairIndex).toBeGreaterThan(-1)
    expect(removeIndex).toBeGreaterThan(repairIndex)
  })

  it('依赖已是正确的 file: 目录时不触发迁移', async () => {
    const { shell, commands } = fakeShell([
      { match: /cat "\$HOME\/\.dsh\/profiles\/web\/package\.json"/, stdout: profile({ [SELF]: SELF_LINK, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index']) }
    ])
    await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    expect(commands.some((c) => c.includes('repair-dangling.cjs'))).toBe(false)
  })

  it('卸载后清理解压目录（远端零残留）', async () => {
    const { shell, commands } = fakeShell([
      { match: /cat "\$HOME\/\.dsh\/profiles\/web\/package\.json"/, stdout: profile({ [SELF]: SELF_LINK, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index']) }
    ])
    await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    const cleanup = commands.find((c) => c.includes('rm -rf') && c.includes('linked-plugins/dsh-code-index'))
    expect(cleanup).toBeDefined()
  })

  it('后置校验发现本插件丢失 → 返回 lostSelf 供上层自愈', async () => {
    let reads = 0
    const shell: RemoteShell = {
      async run(command: string): Promise<ShellResult> {
        if (command.includes('profiles/web/package.json')) {
          reads += 1
          // 第一次（卸载前）本插件还在；第二次（卸载后）被连带删掉。
          const body =
            reads === 1
              ? profile({ [SELF]: SELF_LINK, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index'])
              : profile({ 'dsh-code-index': '^0.14.1' }, ['dsh-code-index'])
          return { stdout: body, stderr: '', code: 0, timedOut: false, truncated: false }
        }
        return { stdout: '', stderr: '', code: 0, timedOut: false, truncated: false }
      }
    }
    const result = await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    expect(result.ok).toBe(false)
    expect(result.lostSelf).toBe(true)
    expect(result.reason).toContain('连带移除')
  })

  it('正常卸载：本插件仍在 → ok 且不带 lostSelf', async () => {
    const { shell } = fakeShell([
      { match: /cat "\$HOME\/\.dsh\/profiles\/web\/package\.json"/, stdout: profile({ [SELF]: SELF_LINK, 'dsh-code-index': '^0.14.1' }, [SELF, 'dsh-code-index']) }
    ])
    const result = await removeRemotePlugin(shell, undefined, 'dsh-code-index')
    expect(result.ok).toBe(true)
    expect(result.lostSelf).toBeUndefined()
  })
})

describe('toHostRows', () => {
  const state = parseRemoteProfile(
    JSON.stringify({ dependencies: { 'dsh-code-index': '^0.14.2', 'dsh-skill-hub': '0.3.40', '@deepseek-ai/dsh-base': '0.2.0' } })
  )

  it('lists only third-party plugins with enabled state, version and autoSync', () => {
    const rows = toHostRows(state, PATCH, ['dsh-code-index'])
    expect(rows).toEqual([
      { name: 'dsh-code-index', enabled: true, version: '^0.14.2', autoSync: true },
      { name: 'dsh-skill-hub', enabled: false, version: '0.3.40', autoSync: false }
    ])
  })
})

describe('remote commands always run through bash with the isolated runtime PATH', () => {
  /** 命令里必须出现 bash heredoc 与隔离运行时的 node/pnpm 前缀。 */
  function expectBashWithRuntime(command: string): void {
    expect(command).toContain('bash -s')
    expect(command).toContain('DSHWS_RUNTIME_ROOT/node/bin')
    expect(command).toContain('DSHWS_RUNTIME_ROOT/pnpm/bin')
  }

  it('pruneBundlesShellCommand wraps the raw script (regression: command not found: node)', () => {
    const command = pruneBundlesShellCommand(['dsh-code-index'])
    expectBashWithRuntime(command)
    expect(command).toContain('prune-bundles.cjs')
  })

  it('removePluginCommand runs dsh plugin remove through bash + runtime', () => {
    const command = removePluginCommand(DEFAULT_REMOTE_DSH_BIN, 'dsh-code-index')
    expectBashWithRuntime(command)
    expect(command).toContain('plugin --profile web remove')
    expect(command).toContain("'dsh-code-index'")
  })

  it('resolveRemoteDshBin falls back to the bootstrap prefix and quotes custom paths', () => {
    expect(resolveRemoteDshBin(undefined)).toBe(DEFAULT_REMOTE_DSH_BIN)
    expect(resolveRemoteDshBin('   ')).toBe(DEFAULT_REMOTE_DSH_BIN)
    expect(resolveRemoteDshBin('/opt/my dsh/bin/dsh')).toBe("'/opt/my dsh/bin/dsh'")
  })
})
