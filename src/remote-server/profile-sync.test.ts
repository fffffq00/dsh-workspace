/*
 * @Description: 登录 / 模型配置与工作区注册表合并逻辑的纯函数测试
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/profile-sync.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  mergeCredentials,
  mergeMemoryJson,
  mergePatchYaml,
  mergeWorkspaceRegistry,
  normalizePath,
  patchEntryIds,
  registryHasPath,
  summarizeCredentials
} from './profile-sync.js'

const LOCAL_CREDENTIALS = [
  'version: 1',
  'records:',
  '  deepseek-account-platform/default:',
  '    kind: grant',
  '    payload:',
  '      version: 1',
  '      token: local-token',
  '      issuer: https://platform.deepseek.com',
  'refs:',
  '  TIANXUN_API_KEY: sk-local',
  ''
].join('\n')

describe('凭据合并', () => {
  it('摘要只给名字与字节数，绝不带出值', () => {
    const summary = summarizeCredentials(LOCAL_CREDENTIALS)
    expect(summary.refs).toEqual(['TIANXUN_API_KEY'])
    expect(summary.records).toEqual(['deepseek-account-platform/default'])
    expect(summary.bytes).toBeGreaterThan(0)
    // 整个摘要序列化后不能出现任何密钥片段
    expect(JSON.stringify(summary)).not.toContain('sk-local')
    expect(JSON.stringify(summary)).not.toContain('local-token')
  })

  it('远端没有凭据时原样写入本地内容', () => {
    const merged = mergeCredentials(LOCAL_CREDENTIALS, undefined)
    expect(merged).toContain('TIANXUN_API_KEY: sk-local')
    expect(merged.endsWith('\n')).toBe(true)
  })

  it('合并保留远端独有项，同名以本地为准', () => {
    const remote = [
      'version: 1',
      'records:',
      '  deepseek-account-platform/default:',
      '    kind: grant',
      '    payload:',
      '      token: stale-remote-token',
      '  remote-only/record:',
      '    kind: grant',
      '    payload:',
      '      id: abc',
      'refs:',
      '  TIANXUN_API_KEY: sk-stale',
      '  REMOTE_ONLY_KEY: sk-remote',
      ''
    ].join('\n')
    const merged = mergeCredentials(LOCAL_CREDENTIALS, remote)
    // 本地覆盖同名
    expect(merged).toContain('sk-local')
    expect(merged).not.toContain('sk-stale')
    expect(merged).toContain('local-token')
    expect(merged).not.toContain('stale-remote-token')
    // 远端独有项保留
    expect(merged).toContain('remote-only/record')
    expect(merged).toContain('REMOTE_ONLY_KEY: sk-remote')
    // 结构仍然可被摘要解析
    const summary = summarizeCredentials(merged)
    expect(summary.refs).toContain('REMOTE_ONLY_KEY')
    expect(summary.records).toContain('remote-only/record')
  })

  it('本地为空时不覆盖远端', () => {
    expect(mergeCredentials('', 'version: 1\n')).toBe('version: 1\n')
    expect(mergeCredentials('', undefined)).toBe('')
  })
})

describe('模型配置合并', () => {
  const local = [
    '# header comment',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      tianxun:',
    '        baseURL: http://10.7.26.129:30002/v1',
    '- id: agent-default-model',
    '  config:',
    '    provider: tianxun',
    ''
  ].join('\n')

  it('提取条目 id', () => {
    expect(patchEntryIds(local)).toEqual(['llm-pi-ai', 'agent-default-model'])
  })

  it('按 id 合并：同名以本地为准，远端独有保留', () => {
    const remote = [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      stale: {}',
      '- id: remote-only-plugin',
      '  config:',
      '    enabled: false',
      ''
    ].join('\n')
    const merged = mergePatchYaml(local, remote)
    expect(merged).toContain('baseURL: http://10.7.26.129:30002/v1')
    expect(merged).not.toContain('stale: {}')
    expect(merged).toContain('remote-only-plugin')
    expect(patchEntryIds(merged)).toEqual(['llm-pi-ai', 'agent-default-model', 'remote-only-plugin'])
  })

  it('远端没有配置时原样写入', () => {
    expect(mergePatchYaml(local, undefined)).toBe(local)
  })

  it('本地为空时不覆盖远端', () => {
    expect(mergePatchYaml('', '- id: x\n')).toBe('- id: x\n')
  })
})

describe('工作区注册表合并', () => {
  const fixedNow = (): Date => new Date('2026-12-08T00:00:00.000Z')
  const fixedId = (): string => 'ws-new'

  it('空注册表：写入记录、initialized=true、设为默认', () => {
    const result = mergeWorkspaceRegistry(undefined, { path: '/root/test', now: fixedNow, newId: fixedId })
    expect(result.created).toBe(true)
    expect(result.workspaceId).toBe('ws-new')
    const parsed = JSON.parse(result.text) as {
      unit: { name: string; version: number }
      global: { initialized: boolean; defaultWorkspaceId: string; workspaceIds: string[] }
      tables: { workspaces: Record<string, { path: string; title: string }> }
    }
    expect(parsed.unit).toEqual({ name: 'workspace', version: 2 })
    expect(parsed.global.initialized).toBe(true)
    expect(parsed.global.defaultWorkspaceId).toBe('ws-new')
    expect(parsed.global.workspaceIds).toEqual(['ws-new'])
    expect(parsed.tables.workspaces['ws-new']?.path).toBe('/root/test')
    expect(parsed.tables.workspaces['ws-new']?.title).toBe('test')
  })

  it('已有注册表：保留远端其它工作区与归档 / 置顶集合', () => {
    const remote = JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        defaultWorkspaceId: 'old',
        workspaceIds: ['old'],
        archivedSessionIds: ['session-1'],
        pinnedSessionIds: ['session-2']
      },
      tables: {
        workspaces: {
          old: { path: '/root/other', title: 'other', sessionIds: ['session-1'], createdAt: 'x', updatedAt: 'x' }
        }
      }
    })
    const result = mergeWorkspaceRegistry(remote, { path: '/root/test', now: fixedNow, newId: fixedId })
    const parsed = JSON.parse(result.text) as {
      global: { workspaceIds: string[]; archivedSessionIds: string[]; pinnedSessionIds: string[]; defaultWorkspaceId: string }
      tables: { workspaces: Record<string, unknown> }
    }
    expect(parsed.global.workspaceIds).toEqual(['old', 'ws-new'])
    expect(parsed.global.defaultWorkspaceId).toBe('ws-new')
    expect(parsed.global.archivedSessionIds).toEqual(['session-1'])
    expect(parsed.global.pinnedSessionIds).toEqual(['session-2'])
    expect(Object.keys(parsed.tables.workspaces).sort()).toEqual(['old', 'ws-new'])
  })

  it('同路径已注册：复用 id，只刷新 updatedAt', () => {
    const remote = JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, defaultWorkspaceId: 'keep', workspaceIds: ['keep'] },
      tables: {
        workspaces: { keep: { path: '/root/test/', title: 'test', sessionIds: [], createdAt: 'old', updatedAt: 'old' } }
      }
    })
    const result = mergeWorkspaceRegistry(remote, { path: '/root/test', now: fixedNow, newId: fixedId })
    expect(result.created).toBe(false)
    expect(result.workspaceId).toBe('keep')
    const parsed = JSON.parse(result.text) as {
      global: { workspaceIds: string[]; defaultWorkspaceId: string }
      tables: { workspaces: Record<string, { updatedAt: string; createdAt: string }> }
    }
    // 不重复登记
    expect(parsed.global.workspaceIds).toEqual(['keep'])
    expect(parsed.global.defaultWorkspaceId).toBe('keep')
    expect(parsed.tables.workspaces.keep?.updatedAt).toBe('2026-12-08T00:00:00.000Z')
    expect(parsed.tables.workspaces.keep?.createdAt).toBe('old')
  })

  it('远端文件损坏时重建（而不是放弃注册）', () => {
    const result = mergeWorkspaceRegistry('{ not json', { path: '/root/test', now: fixedNow, newId: fixedId })
    expect(result.created).toBe(true)
    expect(JSON.parse(result.text)).toMatchObject({ global: { initialized: true } })
  })

  it('清掉 pendingMutation（上一次中断的恢复标记）', () => {
    const remote = JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], pendingMutation: { operation: 'create', workspaceId: 'x' } },
      tables: { workspaces: {} }
    })
    const result = mergeWorkspaceRegistry(remote, { path: '/root/test', now: fixedNow, newId: fixedId })
    expect(result.text).not.toContain('pendingMutation')
  })

  it('registryHasPath 归一化末尾斜杠与重复斜杠', () => {
    const text = mergeWorkspaceRegistry(undefined, { path: '/root/test', now: fixedNow, newId: fixedId }).text
    expect(registryHasPath(text, '/root/test')).toBe(true)
    expect(registryHasPath(text, '/root/test/')).toBe(true)
    expect(registryHasPath(text, '//root//test')).toBe(true)
    expect(registryHasPath(text, '/root/other')).toBe(false)
    expect(registryHasPath(undefined, '/root/test')).toBe(false)
    expect(registryHasPath('garbage', '/root/test')).toBe(false)
    expect(normalizePath('/a//b/')).toBe('/a/b')
  })
})

describe('记忆合并', () => {
  it('远端为空时原样写入本地', () => {
    expect(mergeMemoryJson('{"entries":[]}', undefined)).toBe('{"entries":[]}\n')
  })

  it('按条目 id 并集合并（本地优先、远端独有保留）', () => {
    const local = JSON.stringify({ entries: [{ id: 'a', text: 'local' }, { id: 'b', text: 'local-b' }] })
    const remote = JSON.stringify({ entries: [{ id: 'a', text: 'remote-a' }, { id: 'c', text: 'remote-c' }] })
    const merged = JSON.parse(mergeMemoryJson(local, remote)) as { entries: Array<{ id: string; text: string }> }
    expect(merged.entries.map((entry) => entry.id)).toEqual(['a', 'b', 'c'])
    expect(merged.entries.find((entry) => entry.id === 'a')?.text).toBe('local')
    expect(merged.entries.find((entry) => entry.id === 'c')?.text).toBe('remote-c')
  })

  it('非法 JSON 时退回本地内容（不写坏远端）', () => {
    expect(mergeMemoryJson('{"entries":[]}', 'not json')).toBe('{"entries":[]}')
  })
})
