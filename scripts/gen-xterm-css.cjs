/*
 * @Description: 把 @xterm/xterm 的样式表生成成可被 TS 直接 import 的字符串常量
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/scripts/gen-xterm-css.cjs
 *
 * 为什么需要这一步：终端面板的样式要塞进插件的单个 <style> 标签里（见 src/client/styles.ts），
 * 而浏览器 bundle 不经过 CSS 打包器，所以必须在构建期把 xterm.css 读成字符串常量。
 *
 * 产物 src/client/terminal/xterm-css.generated.ts 由 .gitignore 忽略，每次构建重新生成；
 * 这里务必写成合法的 TypeScript 字符串字面量（早期版本误把 PowerShell 的 FileInfo 对象序列化了进去）。
 */
const { createRequire } = require('node:module')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')

const require_ = createRequire(__filename)
const root = path.resolve(__dirname, '..')

function resolveXtermCss() {
  // 优先用包自带的 css 入口；resolve 不到时退回到已知的固定相对路径。
  try {
    return require_.resolve('@xterm/xterm/css/xterm.css')
  } catch {
    return path.join(root, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css')
  }
}

function main() {
  const source = resolveXtermCss()
  const css = readFileSync(source, 'utf8')
  const target = path.join(root, 'src', 'client', 'terminal', 'xterm-css.generated.ts')
  mkdirSync(path.dirname(target), { recursive: true })

  const banner = [
    '/*',
    ' * @Description: 由 scripts/gen-xterm-css.cjs 生成，请勿手工编辑',
    ' * @FilePath: /dsh-workspace/src/client/terminal/xterm-css.generated.ts',
    ' */',
    ''
  ].join('\n')

  // JSON.stringify 负责转义反斜杠、引号与换行，保证生成的是单个合法字符串字面量。
  const body = `export const XTERM_CSS = ${JSON.stringify(css)}\n`
  writeFileSync(target, banner + body, 'utf8')

  const kb = (Buffer.byteLength(css, 'utf8') / 1024).toFixed(1)
  console.log(`[gen-xterm-css] ${path.relative(root, source)} -> ${path.relative(root, target)} (${kb} KB)`)
}

main()
