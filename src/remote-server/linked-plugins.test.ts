/*
 * @Description: link: 持久目录安装 / 迁移 / 清理的单测
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/linked-plugins.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LINKED_DIR_NAME,
  extractCommand,
  isHealthyInstall,
  isLinkedSpec,
  isTarballSpec,
  linkAddCommand,
  linkedDirName,
  linkedDirPath,
  linkedSpec,
  parseProbe,
  parseProfileSnapshot,
  pinToLinkedCommand,
  probePathsCommand,
  removeLinkedDirCommand,
  removeRemoteFileCommand,
  repairDanglingCommand,
  specTargetPath
} from './linked-plugins.js'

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
  it('生成 link: 协议串与绝对目录', () => {
    expect(linkedSpec('@yh4922/dsh-workspace')).toBe('link:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace')
    expect(linkedDirPath('@yh4922/dsh-workspace')).toBe('$HOME/.dsh/linked-plugins/yh4922__dsh-workspace')
  })
})

describe('命令构造：必须走 bash + 隔离运行时', () => {
  /** 需要 node / pnpm 的命令：必须同时带 bash 与运行时 PATH。 */
  const needsRuntime: Array<[string, string]> = [
    ['extractCommand', extractCommand('/tmp/x.tgz', 'dsh-code-index')],
    ['linkAddCommand', linkAddCommand('dsh', 'dsh-code-index')],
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

  it('linkAddCommand 用双引号让 $HOME 在远端展开（单引号会原样保留）', () => {
    const command = linkAddCommand('dsh', 'dsh-code-index')
    expect(command).toContain('"dsh-code-index@link:$HOME/.dsh/linked-plugins/dsh-code-index"')
    expect(command).not.toContain("'dsh-code-index@link:")
  })

  it('removeRemoteFileCommand 删掉上传的压缩包', () => {
    expect(removeRemoteFileCommand('/tmp/x.tgz')).toContain("rm -f '/tmp/x.tgz'")
  })
})

describe('spec 判定', () => {
  it('isLinkedSpec 只认 link:', () => {
    expect(isLinkedSpec('link:/a/b')).toBe(true)
    expect(isLinkedSpec('file:/a/b.tgz')).toBe(false)
    expect(isLinkedSpec(undefined)).toBe(false)
  })

  it('isTarballSpec 只认指向 .tgz 的 file:', () => {
    expect(isTarballSpec('file:/root/.dsh/remote-server-staging/x.tgz')).toBe(true)
    expect(isTarballSpec('file:/a/dir')).toBe(false)
    expect(isTarballSpec('link:/a/b')).toBe(false)
    expect(isTarballSpec('^0.14.1')).toBe(false)
    expect(isTarballSpec(undefined)).toBe(false)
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

describe('isHealthyInstall（三条同时满足才算健康）', () => {
  const name = '@yh4922/dsh-workspace'
  const spec = 'link:$HOME/.dsh/linked-plugins/yh4922__dsh-workspace'

  it('依赖 / bundles / 目标存在 → 健康', () => {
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

  it('旧 file:*.tgz 依赖（文件已消失）判为不健康', () => {
    const oldSpec = 'file:/root/.dsh/remote-server-staging/yh4922-dsh-workspace-0.14.0.tgz'
    const snapshot = { dependencies: { [name]: oldSpec }, bundles: [name] }
    // 模拟「文件已不存在」：exists 恒 false
    expect(isHealthyInstall(snapshot, name, () => false)).toEqual({ healthy: false, reason: 'missing-target' })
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
