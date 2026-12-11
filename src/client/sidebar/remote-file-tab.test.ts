/*
 * @Description: 文件标签壳测试 —— URI → 查看器目标映射 + 按宿主真实 props 挂载组件，断言渲染非空
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/sidebar/remote-file-tab.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { viewerTargetOf } from './remote-file-tab.js'
import type { WorkspaceRootView } from '../../wire/root-view.js'

const REMOTE: WorkspaceRootView = { localPath: 'C:\\r\\app', hostKey: 'h1', remoteHost: 'h1', root: '/srv/app', title: 'app' }
const LOCAL: WorkspaceRootView = { localPath: 'C:\\w', hostKey: 'local', root: '/C:/w', title: 'w' }

describe('viewerTargetOf：只认本插件终值 URI', () => {
  it('旧地址 / 空地址 / 别的协议一律返回 undefined（标签壳据此显示提示，不解构）', () => {
    expect(viewerTargetOf('dsh-resource://file/session/s//srv/app/a.ts', [REMOTE], 's', 'local')).toBeUndefined()
    expect(viewerTargetOf('', [REMOTE], 's', 'local')).toBeUndefined()
    expect(viewerTargetOf('dsh-resource://dshws/', [REMOTE], 's', 'local')).toBeUndefined()
    expect(viewerTargetOf('https://example.com', [REMOTE], 's', 'local')).toBeUndefined()
  })

  it('远程：hostId 取自 URI，标题 / 根来自宿主给的根', () => {
    expect(viewerTargetOf('dsh-resource://dshws/h1/srv/app/docs/a.md', [REMOTE], 's', 'local')).toEqual({
      hostId: 'h1',
      path: '/srv/app/docs/a.md',
      title: 'app',
      root: '/srv/app',
      local: false
    })
    // 不在任何已知根下：标题取文件名，根取所在目录。
    expect(viewerTargetOf('dsh-resource://dshws/h1/elsewhere/a.md', [REMOTE], 's', 'local')).toMatchObject({ title: 'a.md', root: '/elsewhere' })
  })

  it('本机：会话根下可写（local:<会话>），根外只读（local:*）', () => {
    expect(viewerTargetOf('dsh-resource://dshws/local/C:/w/src/a.ts', [LOCAL], 's1', 'local')).toMatchObject({ hostId: 'local:s1', local: true, title: 'w' })
    expect(viewerTargetOf('dsh-resource://dshws/local/C:/other/a.ts', [LOCAL], 's1', 'local')).toMatchObject({ hostId: 'local:*', local: true })
  })

  it('根列表为空时也不抛错（宿主还没给出根）', () => {
    expect(viewerTargetOf('dsh-resource://dshws/h1/srv/app/a.md', [], 's', 'local')).toMatchObject({ hostId: 'h1', path: '/srv/app/a.md' })
  })
})

/*
 * 宿主 dsh-client-ui-sidebar-right 的真实调用方式（lib/client.js）：
 *   renderSlot('sidebar.right.pane.tab', {}, { entryKey, fallback, hookContext })
 *   renderEntry: <Comp {...kit} {...injected} {...slotInjected.props} {...contextual} {...ownerProps} />
 * 其中 ownerProps 是空对象 {}，真正的 props 来自我们注册的 inject(sessionId)；
 * useTabInfo 由宿主的 tabInfoFactory 经 hookContext 注入。
 */
const tabInfo = (contentId: string) => () => ({
  sidebar: { expanded: true, fullscreen: false },
  panel: { id: 'pane-1', isFloating: false },
  tab: { id: 'tab-1', kind: 'dsh-workspace:remote-file', title: 'a.md', contentId, visible: true, navigation: {}, actions: {} }
})

function props(contentId: string, overrides: Record<string, unknown> = {}) {
  return {
    t: ((key: string) => key) as never,
    api: { call: vi.fn(async () => ({ kind: 'file' })) } as never,
    roots: {
      rootOf: () => undefined,
      allOf: () => [],
      subscribe: () => () => undefined,
      refresh: async () => undefined
    } as never,
    openResource: () => undefined,
    resolveAddress: async (address: string) => (address.startsWith('dsh-resource://dshws/') ? address : undefined),
    sessionId: 's1',
    useTabInfo: tabInfo(contentId),
    ...overrides
  }
}

describe('RemoteFileTab 渲染（宿主真实 props 结构）', () => {
  it('终值 URI 同步解析：首帧就进入探测态，不闪「加载中」', async () => {
    const { RemoteFileTab } = await import('./RemoteFileTab.js')
    const markup = renderToStaticMarkup(createElement(RemoteFileTab, props('dsh-resource://dshws/h1/srv/app/a.md') as never))
    expect(markup.length).toBeGreaterThan(0)
    expect(markup).toContain('data-dshws-phase="probing"')
  })

  it('非终值地址：首帧渲染可见的解析中提示，不是空容器', async () => {
    const { RemoteFileTab } = await import('./RemoteFileTab.js')
    const markup = renderToStaticMarkup(
      createElement(
        RemoteFileTab,
        props('dsh-resource://file/session/s1/a.md', { resolveAddress: async () => 'dsh-resource://dshws/h1/srv/app/a.md' }) as never
      )
    )
    expect(markup).toContain('data-dshws-phase="resolving"')
    expect(markup).toContain('files.loading')
  })

  // 注：解析失败 / 探测完成这些「effect 之后」的分支，react-dom/server 不跑 effect，
  // 无法在无 DOM 环境下断言渲染结果；这类分支由下面的源码结构测试守住（禁止 return null）。
})

describe('组件不得渲染空容器（源码结构守卫）', () => {
  it('RemoteFileTab 与 RemoteFileView 都不允许 return null / 三元出 null', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const base = path.resolve(process.cwd(), 'src/client/sidebar')
    for (const file of ['RemoteFileTab.tsx', 'RemoteFileView.tsx', 'FolderRedirect.tsx']) {
      const source = fs.readFileSync(path.join(base, file), 'utf8')
      // 只检查组件代码，不检查注释：去掉行注释后匹配 return null。
      const code = source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
      expect(code, `${file} 不允许 return null`).not.toMatch(/return null/)
      // 渲染体的三元分支不允许把 null 当作渲染结果（`content ?? null` 这类传参不在此列）。
      expect(code, `${file} 不允许渲染体三元出 null`).not.toMatch(/body\s*=.*\?[^;]*:\s*null\s*;/)
    }
  })
})
