/*
 * @Description: 浏览器端工作区根视图与文件树定位计划的测试 —— 只做查表 / 显示 / 界面判定，不做路径解析
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/root-view.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRootView } from '../../wire/root-view.js'
import { absoluteOf, displayPath, isUnderRoot, nativeSlashPath, remoteRootOf, rpcHostIdOf, sameRoot, toLocalPosix } from './root-view.js'
import { relativeTo, revealPlan } from './tree-plan.js'

const remote: WorkspaceRootView = { localPath: 'C:\\ph\\app', hostKey: 'h1', remoteHost: 'h1', root: '/srv/app', title: 'app' }
const local: WorkspaceRootView = { localPath: 'C:\\Work\\app', hostKey: 'local', root: '/C:/Work/app', title: 'app' }

describe('显示与格式转换', () => {
  it('本机路径的显示写法与地址写法', () => {
    expect(displayPath('/C:/DshChat/ws/a.ts')).toBe('C:\\DshChat\\ws\\a.ts')
    expect(displayPath('/home/ps/a')).toBe('/home/ps/a')
    expect(nativeSlashPath('/C:/x/a.ts')).toBe('C:/x/a.ts')
    expect(nativeSlashPath('/home/a')).toBe('/home/a')
    expect(toLocalPosix('C:\\DshChat\\ws\\')).toBe('/C:/DshChat/ws')
    expect(toLocalPosix('D:\\')).toBe('/D:')
    expect(toLocalPosix('/home/me/p/')).toBe('/home/me/p')
  })

  it('根视图：远程根 / 本机根的 RPC 主机 id 与同一工作区判定', () => {
    expect(remoteRootOf(remote)).toEqual({ hostId: 'h1', root: '/srv/app', title: 'app' })
    expect(remoteRootOf(local)).toBeUndefined()
    expect(rpcHostIdOf(remote, 's1')).toBe('h1')
    expect(rpcHostIdOf(local, 's1')).toBe('local:s1')
    expect(sameRoot(remote, { ...remote })).toBe(true)
    expect(sameRoot(remote, local)).toBe(false)
    expect(sameRoot(undefined, undefined)).toBe(true)
    expect(sameRoot(remote, undefined)).toBe(false)
  })
})

describe('界面判定：是否在宿主给的这个根之下', () => {
  it('含根本身；前缀相似的兄弟目录不算', () => {
    expect(isUnderRoot('/srv/app', '/srv/app')).toBe(true)
    expect(isUnderRoot('/srv/app', '/srv/app/a.ts')).toBe(true)
    expect(isUnderRoot('/srv/app/', '/srv/app/a.ts')).toBe(true)
    expect(isUnderRoot('/srv/app', '/srv/apple/a')).toBe(false)
    expect(isUnderRoot('/srv/app', '/etc/hosts')).toBe(false)
    expect(isUnderRoot('/', '/etc/hosts')).toBe(true)
  })
})

describe('绝对路径：原样透传，浏览器不拼路径', () => {
  it('远程：POSIX 绝对路径原样；盘符路径不属于远程工作区', () => {
    expect(absoluteOf(remote, '/srv/app/a.ts')).toBe('/srv/app/a.ts')
    expect(absoluteOf(remote, '/srv/app/a.ts/')).toBe('/srv/app/a.ts')
    expect(absoluteOf(remote, 'C:\\x\\a.ts')).toBeUndefined()
    expect(absoluteOf(remote, 'src/a.ts')).toBeUndefined()
    expect(absoluteOf(remote, '')).toBeUndefined()
    expect(absoluteOf(remote, '//server/share/x')).toBeUndefined()
  })

  it('本机：盘符写法换成本地 POSIX 形式，/ 开头原样', () => {
    expect(absoluteOf(local, 'C:\\Work\\app\\a.ts')).toBe('/C:/Work/app/a.ts')
    expect(absoluteOf(local, '/C:/Work/app/a.ts')).toBe('/C:/Work/app/a.ts')
    expect(absoluteOf(local, '/home/me/a.ts')).toBe('/home/me/a.ts')
    expect(absoluteOf(local, 'a.ts')).toBeUndefined()
  })
})

describe('文件树定位计划', () => {
  it('展开从根到父目录的每一级；点开头的段需要显示隐藏文件；根外 / 根本身不定位', () => {
    expect(revealPlan('/srv/app', '/srv/app/public/img/a.png')).toEqual({ dirs: ['/srv/app/public', '/srv/app/public/img'], hidden: false, target: '/srv/app/public/img/a.png' })
    expect(revealPlan('/srv/app/', '/srv/app/a.png')).toEqual({ dirs: [], hidden: false, target: '/srv/app/a.png' })
    expect(revealPlan('/srv/app', '/srv/app/.github/wf.yml')).toEqual({ dirs: ['/srv/app/.github'], hidden: true, target: '/srv/app/.github/wf.yml' })
    expect(revealPlan('/', '/etc/hosts')).toEqual({ dirs: ['/etc'], hidden: false, target: '/etc/hosts' })
    expect(revealPlan('/srv/app', '/srv/apple/a')).toBeUndefined()
    expect(revealPlan('/srv/app', '/srv/app')).toBeUndefined()
  })

  it('重复斜杠与 . 段被整理；.. 逃出根后不定位；Windows 根只差大小写时沿用根的写法', () => {
    expect(revealPlan('/home/ps/testdsh', '/home/ps/testdsh/./a//b')).toEqual({ dirs: ['/home/ps/testdsh/a'], hidden: false, target: '/home/ps/testdsh/a/b' })
    expect(revealPlan('/C:/TestChat', '/C:/TestChat/a/../../x')).toBeUndefined()
    expect(revealPlan('/C:/TestChat', '/c:/testchat/aaa/b.ts')).toEqual({ dirs: ['/C:/TestChat/aaa'], hidden: false, target: '/C:/TestChat/aaa/b.ts' })
    expect(revealPlan('/home/ps/testdsh', '/home/ps/TestDsh/a')).toBeUndefined()
  })

  it('relativeTo：只用于显示', () => {
    expect(relativeTo('/srv/app', '/srv/app/a.ts')).toBe('a.ts')
    expect(relativeTo('/srv/app', '/srv/app')).toBe('.')
    expect(relativeTo('/srv/app', '/srv/apple/a')).toBe('/srv/apple/a')
  })
})
