/*
 * @Description: 「复制远端路径」菜单项测试 —— 只对远程文件出现，路径由宿主 RPC 解析，前端不拼
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/remote-copy-path.test.ts
 */
import { describe, expect, it } from 'vitest'
import { REMOTE_COPY_PATH_ID, registerRemoteCopyPath } from './remote-copy-path.js'

interface Action {
  id: string
  label: string
  run?: () => void | Promise<void>
}

function setup(resolve: (address: string, sessionId?: string) => Promise<string | undefined>) {
  const registered: Array<{
    id: string
    target: string
    order: number
    resolve(target: { sessionId?: string; path?: string } | undefined): Promise<Action[]>
  }> = []
  const get = (name: string) =>
    name === 'contextMenus'
      ? {
          register(input: (typeof registered)[number]) {
            registered.push(input)
            return () => undefined
          }
        }
      : undefined
  const copied: string[] = []
  const off = registerRemoteCopyPath({
    get,
    api: { call: async () => ({ uri: null }) } as never,
    resolve,
    label: () => '复制远端路径',
    notify: (text) => copied.push(text),
    log: () => undefined
  })
  return { registered, copied, off }
}

describe('registerRemoteCopyPath', () => {
  it('注册到 file target，order 50（排在宿主 copyPath 之前）', () => {
    const { registered } = setup(async () => undefined)
    expect(registered).toHaveLength(1)
    expect(registered[0]?.target).toBe('file')
    expect(registered[0]?.order).toBe(50)
    expect(registered[0]?.id).toBe(REMOTE_COPY_PATH_ID)
  })

  it('远程文件：菜单项复制的是服务器真实路径，不是本机占位路径', async () => {
    const { registered, copied } = setup(async () => 'dsh-resource://dshws/10.7.30.150-root-32093/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md')
    const actions = await registered[0]?.resolve({
      sessionId: 's1',
      path: 'C:\\Users\\26249\\.dsh\\workspaces\\remote\\10.7.30.150-root-32093\\root\\workspace\\mani_skill2\\DexGS\\reverse-trajectory/AGENTS.md'
    })
    expect(actions).toHaveLength(1)
    await actions?.[0]?.run?.()
    expect(copied).toEqual(['/root/workspace/mani_skill2/DexGS/reverse-trajectory/AGENTS.md'])
  })

  it('本机文件：不提供这一项（宿主自己的 copyPath 已正确）', async () => {
    const { registered } = setup(async () => 'dsh-resource://dshws/local/C:/work/proj/a.ts')
    expect(await registered[0]?.resolve({ sessionId: 's1', path: 'src/a.ts' })).toEqual([])
  })

  it('宿主解析不了（不属于本插件）：不提供这一项', async () => {
    const { registered } = setup(async () => undefined)
    expect(await registered[0]?.resolve({ sessionId: 's1', path: 'x.md' })).toEqual([])
  })

  it('宿主没有 contextMenus 服务：空操作，不抛错', () => {
    const off = registerRemoteCopyPath({
      get: () => undefined,
      api: { call: async () => ({ uri: null }) } as never,
      resolve: async () => undefined,
      label: () => '复制远端路径',
      notify: () => undefined,
      log: () => undefined
    })
    expect(typeof off).toBe('function')
  })
})
