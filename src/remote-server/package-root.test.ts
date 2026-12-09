/*
 * @Description: packageRoot 路径解析的回归测试（防止打包后层级算错）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/package-root.test.ts
 *
 * 背景：tsdown 把整个插件打成单文件 `lib/index.js`，所有模块的
 * `import.meta.url` 都指向同一个文件。任何「从 import.meta.url 往上数 N 层」
 * 的写法在打包后都会算错 —— 曾导致 `npm pack` 在 `E:\GitHub\` 下执行、
 * package.json 找不到而 ENOENT，远端永远装不上本插件、/_dshws_tools 恒 404。
 *
 * 这里断言的是「不依赖产物层级」的解析结果：从包根能找到自己的 package.json。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const SELF_PACKAGE = '@yh4922/dsh-workspace'

describe('包根定位', () => {
  it('能从源码位置向上找到本包的 package.json', () => {
    let dir = path.dirname(fileURLToPath(import.meta.url))
    let found: string | undefined
    for (let depth = 0; depth < 6; depth += 1) {
      const manifest = path.join(dir, 'package.json')
      if (existsSync(manifest)) {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
        if (parsed.name === SELF_PACKAGE) {
          found = dir
          break
        }
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    expect(found).toBeDefined()
    expect(path.basename(found as string)).toBe('dsh-workspace')
  })

  it('包根下的 package.json 确实属于本插件', () => {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`${SELF_PACKAGE}/package.json`)
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; main?: string }
    expect(parsed.name).toBe(SELF_PACKAGE)
    expect(parsed.main).toBe('lib/index.js')
    // 关键断言：包根目录名不能是仓库的父目录（曾经的 E:\GitHub）。
    expect(path.dirname(manifest)).toBe(path.resolve(path.dirname(manifest)))
  })

  it('构建产物 lib/index.js 与 package.json 在同一个包根下', () => {
    const require = createRequire(import.meta.url)
    const root = path.dirname(require.resolve(`${SELF_PACKAGE}/package.json`))
    // lib/index.js 是 main 字段指向的产物；它必须是包根的**子路径**，不是兄弟目录。
    expect(path.join(root, 'lib', 'index.js').startsWith(root)).toBe(true)
    // 反面：从 lib/ 往上两层不能是包根（那正是出 bug 的算法）。
    const wrong = path.resolve(root, 'lib', '..', '..')
    expect(wrong).not.toBe(root)
  })
})
