/*
 * @Description: file: 持久目录安装 / 迁移 / 依赖接通 / 清理的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/linked-plugins.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LINKED_DIR_NAME,
  extractCommand,
  fileAddCommand,
  invalidateSnapshotCommand,
  isHealthyInstall,
  isLinkProtocolSpec,
  isLinkedSpec,
  isTarballSpec,
  needsRepin,
  linkedDirName,
  linkedDirPath,
  linkedSpec,
  linkNodeModulesCommand,
  parseProbe,
  parseProfileSnapshot,
  pinToLinkedCommand,
  probePathsCommand,
  readProfileSettled,
  removeLinkedDirCommand,
  removeRemoteFileCommand,
  repairDanglingCommand,
  specTargetPath
} from './linked-plugins.js'
import type { RemoteShell, ShellResult } from './shell.js'

describe('linkedDirName', () => {
  it('scoped 包名转成可预测的目录名', () => {
    expect(linkedDirName('@yh4922/dsh-workspace')).toBe('yh4922__dsh-workspace')
    expect(linkedDirName('dsh-code-index')).toBe('dsh-code-index')
    expect(linkedDirName('@lovedolove/dsh-codebase-memory-mcp')).toBe('lovedolove__dsh-codebase-memory-mcp')
  })

  it('特殊字符被替换，结果永远可用作目录名', () => {
    expect(linkedDirName('a b/c')).toBe('a_b_c')
    expect(linkedDirName('')).toBe('_')
    expect(linkedDirName('  ')).toBe('_')
  })

  it('本插件自身的目录名与常量一致', () => {
    expect(linkedDirName('@yh4922/dsh-workspace')).toBe(DEFAULT_LINKED_DIR_NAME)
  })
})

describe('linkedSpec / linkedDirPath', () => {
  it('生成 file: 协议串与绝对目录（指向目录而非 tgz）', () => {
    expect(linkedSpec('@yh4922/dsh-workspace')).toBe('file:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace')
    expect(linkedDirPath('@yh4922/dsh-workspace')).toBe('$HOME/.dsh/linked-plugins/yh4922__dsh-workspace')
    // 绝不能是 link: —— 那会让 pnpm 不安装依赖。
    expect(linkedSpec('@yh4922/dsh-workspace').startsWith('link:')).toBe(false)
    // 也绝不能以 .tgz 结尾 —— 那会随文件消失而失效。
    expect(linkedSpec('@yh4922/dsh-workspace').endsWith('.tgz')).toBe(false)
  })
})

describe('命令构造：必须走 bash + 隔离运行时', () => {
  /** 需要 node / pnpm 的命令：必须同时带 bash 与运行时 PATH。 */
  const needsRuntime: Array<[string, string]> = [
    ['extractCommand', extractCommand('/tmp/x.tgz', 'dsh-code-index')],
    ['fileAddCommand', fileAddCommand('dsh', 'dsh-code-index')],
    ['invalidateSnapshotCommand', invalidateSnapshotCommand('dsh-code-index')],
    ['repairDanglingCommand', repairDanglingCommand('@yh4922/dsh-workspace')],
    ['pinToLinkedCommand', pinToLinkedCommand('dsh-code-index')],
    ['probePathsCommand', probePathsCommand(['/a', '/b'])]
  ]

  it.each(needsRuntime)('%s 带 bash heredoc 与运行时 PATH', (_name, command) => {
    expect(command).toContain('bash -s')
    expect(command).toContain('DSHWS_RUNTIME_ROOT/node/bin')
  })

  it('纯文件操作的命令只需 bash（不需要 node）', () => {
    expect(removeLinkedDirCommand('dsh-code-index')).toContain('bash -s')
    expect(removeRemoteFileCommand('/tmp/x.tgz')).toContain('bash -s')
  })

  it('extractCommand 先清空旧目录再解压，并校验 package.json', () => {
    const command = extractCommand('/tmp/x.tgz', 'dsh-code-index')
    const clean = command.indexOf('rm -rf')
    const extract = command.indexOf('tar -xzf')
    const check = command.indexOf('test -f')
    expect(clean).toBeGreaterThan(-1)
    expect(extract).toBeGreaterThan(clean)
    expect(check).toBeGreaterThan(extract)
    expect(command).toContain('--strip-components=1')
  })

  it('fileAddCommand 用 file: 指向目录，且双引号让 $HOME 在远端展开', () => {
    const command = fileAddCommand('dsh', 'dsh-code-index')
    expect(command).toContain('"dsh-code-index@file:$HOME/.dsh/linked-plugins/dsh-code-index"')
    expect(command).not.toContain("'dsh-code-index@file:")
    // 绝不能退化成 link:（那会不安装依赖，ws/ssh2/socks/zod 全缺）。
    expect(command).not.toContain('@link:')
  })

  it('removeRemoteFileCommand 删掉上传的压缩包', () => {
    expect(removeRemoteFileCommand('/tmp/x.tgz')).toContain("rm -f '/tmp/x.tgz'")
  })
})

describe('spec 判定', () => {
  it('isLinkedSpec 认 file: 目录，排除 link: 与 .tgz', () => {
    expect(isLinkedSpec('file:/home/u/.dsh/linked-plugins/dsh-code-index')).toBe(true)
    expect(isLinkedSpec('file:/root/x.tgz')).toBe(false)
    expect(isLinkedSpec('link:/a/b')).toBe(false)
    expect(isLinkedSpec(undefined)).toBe(false)
  })

  it('isLinkProtocolSpec 识别需要迁移的 link:', () => {
    expect(isLinkProtocolSpec('link:/a/b')).toBe(true)
    expect(isLinkProtocolSpec('file:/a/b')).toBe(false)
    expect(isLinkProtocolSpec(undefined)).toBe(false)
  })

  it('isTarballSpec 只认指向 .tgz 的 file:', () => {
    expect(isTarballSpec('file:/root/.dsh/remote-server-staging/x.tgz')).toBe(true)
    expect(isTarballSpec('file:/a/dir')).toBe(false)
    expect(isTarballSpec('link:/a/b')).toBe(false)
    expect(isTarballSpec('^0.14.1')).toBe(false)
    expect(isTarballSpec(undefined)).toBe(false)
  })

  it('needsRepin：link: 与 file:*.tgz 都必须重装，file: 目录不用', () => {
    // link: 不装依赖 → 必须迁移
    expect(needsRepin('link:/home/u/.dsh/linked-plugins/yh4922__dsh-workspace')).toBe(true)
    // tgz 会消失 → 必须迁移
    expect(needsRepin('file:/root/.dsh/remote-server-staging/x.tgz')).toBe(true)
    // 正确的持久目录形态 → 不需要
    expect(needsRepin('file:/home/u/.dsh/linked-plugins/yh4922__dsh-workspace')).toBe(false)
    // registry 版本号 → 不需要
    expect(needsRepin('^0.14.2')).toBe(false)
    expect(needsRepin(undefined)).toBe(false)
  })
})

describe('specTargetPath', () => {
  it('~ / $HOME / 绝对路径都能换算', () => {
    expect(specTargetPath('link:~/x/y', '/home/u')).toBe('/home/u/x/y')
    expect(specTargetPath('link:$HOME/x', '/home/u')).toBe('/home/u/x')
    expect(specTargetPath('file:/abs/x.tgz', '/home/u')).toBe('/abs/x.tgz')
  })

  it('registry / git spec 不需要探测', () => {
    expect(specTargetPath('^0.14.1', '/home/u')).toBeUndefined()
    expect(specTargetPath('github:a/b', '/home/u')).toBeUndefined()
  })
})

describe('parseProfileSnapshot', () => {
  it('取出 dependencies 与 bundles', () => {
    const snapshot = parseProfileSnapshot(
      JSON.stringify({
        dependencies: { '@yh4922/dsh-workspace': 'link:/x', 'dsh-code-index': '^1.0.0' },
        dsh: { profile: { bundles: ['@yh4922/dsh-workspace'] } }
      })
    )
    expect(snapshot?.dependencies).toEqual({ '@yh4922/dsh-workspace': 'link:/x', 'dsh-code-index': '^1.0.0' })
    expect(snapshot?.bundles).toEqual(['@yh4922/dsh-workspace'])
  })

  it('坏 JSON 返回 undefined，缺字段时给空集合', () => {
    expect(parseProfileSnapshot('not json')).toBeUndefined()
    expect(parseProfileSnapshot('{}')).toEqual({ dependencies: {}, bundles: [] })
  })
})

describe('isHealthyInstall（四条同时满足才算健康）', () => {
  const name = '@yh4922/dsh-workspace'
  const spec = 'file:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'

  it('依赖 / bundles / file: 目录 / 目标存在 → 健康', () => {
    const snapshot = { dependencies: { [name]: spec }, bundles: [name] }
    expect(isHealthyInstall(snapshot, name, () => true)).toEqual({ healthy: true })
  })

  it('缺依赖 / 缺 bundle / 目标不存在 分别报出原因', () => {
    expect(isHealthyInstall({ dependencies: {}, bundles: [name] }, name, () => true)).toEqual({
      healthy: false,
      reason: 'missing-dependency'
    })
    expect(isHealthyInstall({ dependencies: { [name]: spec }, bundles: [] }, name, () => true)).toEqual({
      healthy: false,
      reason: 'missing-bundle'
    })
    expect(isHealthyInstall({ dependencies: { [name]: spec }, bundles: [name] }, name, () => false)).toEqual({
      healthy: false,
      reason: 'missing-target'
    })
  })

  it('profile 读不到时判为不健康', () => {
    expect(isHealthyInstall(undefined, name, () => true)).toEqual({ healthy: false, reason: 'no-profile' })
  })

  it('旧 file:*.tgz 依赖判为不健康（bad-spec，不看文件是否存在）', () => {
    const oldSpec = 'file:/root/.dsh/remote-server-staging/yh4922-dsh-workspace-0.14.0.tgz'
    const snapshot = { dependencies: { [name]: oldSpec }, bundles: [name] }
    // 即使是「文件还在」，tgz 形态本身就是坏状态：随时会被清理。
    expect(isHealthyInstall(snapshot, name, () => true)).toEqual({ healthy: false, reason: 'bad-spec' })
  })

  it('【关键】link: 依赖判为不健康，即使目录存在且 bundles 也在', () => {
    // 这正是线上事故：link: 目录真实存在、bundles 齐全，
    // 但 pnpm 从没为它装过 ws/ssh2/socks/zod → 远端启动 ERR_MODULE_NOT_FOUND。
    const linkSpec = 'link:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'
    const snapshot = { dependencies: { [name]: linkSpec }, bundles: [name] }
    expect(isHealthyInstall(snapshot, name, () => true)).toEqual({ healthy: false, reason: 'bad-spec' })
  })

  it('registry 版本号视为健康（pnpm 自己解析，不存在本地目录问题）', () => {
    const snapshot = { dependencies: { [name]: '^0.14.2' }, bundles: [name] }
    expect(isHealthyInstall(snapshot, name, () => true)).toEqual({ healthy: true })
  })
})

describe('readProfileSettled（规避 pnpm 写入中间态）', () => {
  const SELF = '@yh4922/dsh-workspace'
  const SELF_LINK = 'file:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'

  const profile = (deps: Record<string, string>, bundles: string[]): string =>
    JSON.stringify({ dependencies: deps, dsh: { profile: { bundles } } })
  const healthy = profile({ [SELF]: SELF_LINK }, [SELF])
  const broken = profile({}, [])

  function shellReturning(sequence: string[]): { shell: RemoteShell; reads: () => number } {
    let index = 0
    const shell: RemoteShell = {
      async run(): Promise<ShellResult> {
        const body = sequence[Math.min(index, sequence.length - 1)] ?? ''
        index += 1
        return { stdout: body, stderr: '', code: 0, timedOut: false, truncated: false }
      }
    }
    return { shell, reads: () => index }
  }

  it('第一次就读到健康状态 → 立即返回，不重试', async () => {
    const { shell, reads } = shellReturning([healthy])
    const snapshot = await readProfileSettled(shell, SELF)
    expect(snapshot?.dependencies[SELF]).toBe(SELF_LINK)
    expect(reads()).toBe(1)
  })

  it('【关键】先读到中间态、后读到健康 → 判定为正常，不误报', async () => {
    const { shell, reads } = shellReturning([broken, broken, healthy])
    const snapshot = await readProfileSettled(shell, SELF, { delayMs: 1 })
    expect(snapshot?.dependencies[SELF]).toBe(SELF_LINK)
    expect(snapshot?.bundles).toContain(SELF)
    expect(reads()).toBe(3)
  })

  it('始终读不到 → 返回最后一次结果（让调用方按真实情况报错）', async () => {
    const { shell, reads } = shellReturning([broken])
    const snapshot = await readProfileSettled(shell, SELF, { attempts: 3, delayMs: 1 })
    expect(snapshot?.dependencies[SELF]).toBeUndefined()
    expect(reads()).toBe(3)
  })

  it('只有 bundles 缺、dependencies 在 → 仍视为不健康（会重试）', async () => {
    const noBundle = profile({ [SELF]: SELF_LINK }, [])
    const { shell, reads } = shellReturning([noBundle, healthy])
    const snapshot = await readProfileSettled(shell, SELF, { delayMs: 1 })
    expect(snapshot?.bundles).toContain(SELF)
    expect(reads()).toBe(2)
  })

  it('半截 JSON（写入中）不会崩，按未就绪处理', async () => {
    const { shell, reads } = shellReturning(['{"dependencies":{"@yh4922', healthy])
    const snapshot = await readProfileSettled(shell, SELF, { delayMs: 1 })
    expect(snapshot?.dependencies[SELF]).toBe(SELF_LINK)
    expect(reads()).toBe(2)
  })
})

describe('linkNodeModulesCommand（接通依赖解析路径）', () => {
  const command = linkNodeModulesCommand('@yh4922/dsh-workspace')
  /** 脚本以 base64 交给远端 node 执行，断言前先解码出明文。 */
  const decoded = (): string => {
    const match = /printf %s (\S+) \| base64 -d/.exec(command)
    expect(match).not.toBeNull()
    return Buffer.from(match![1]!, 'base64').toString('utf8')
  }

  it('走 bash + 隔离运行时（需要 node）', () => {
    expect(command).toContain('bash -s')
    expect(command).toContain('DSHWS_RUNTIME_ROOT/node/bin')
  })

  it('同时处理运行时依赖（profile）与 peer 依赖（dsh 自带）两个来源', () => {
    const text = decoded()
    // 运行时依赖：ws/ssh2/socks/zod 装在 profile 的 node_modules
    expect(text).toContain('.dsh/profiles/web/node_modules')
    // peer 依赖：@deepseek-ai/cordis 等由宿主 DSH 提供
    expect(text).toContain('@deepseek-ai/dsh/package.json')
    expect(text).toContain('npm/lib/node_modules')
  })

  it('逐条建软链而非整体软链（两边都有 @deepseek-ai/ 会互相覆盖）', () => {
    const text = decoded()
    expect(text).toContain('symlinkSync')
    // 必须处理 scope 目录（@xxx）的子项
    expect(text).toContain("entry.startsWith('@')")
    // 已存在的跳过，保证 profile 优先、dsh 只补缺
    expect(text).toContain('if (fs.existsSync(dest)) continue')
  })

  it('跳过 pnpm 内部目录，避免把 .pnpm 也链进去', () => {
    expect(decoded()).toContain("'.pnpm'")
  })
})

describe('parseProbe', () => {
  it('解析 PROBE 行', () => {
    expect(parseProbe('noise\nPROBE={"/a":true,"/b":false}\n')).toEqual({ '/a': true, '/b': false })
  })

  it('没有 PROBE 行时返回空对象', () => {
    expect(parseProbe('nothing')).toEqual({})
  })
})
