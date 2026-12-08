/*
 * @Description: 打包 H5 独立页面到 lib/mobile/（JS 入口 + 合并后的样式 + 注入好的 index.html）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/scripts/build-mobile.mjs
 *
 * 为什么自己合并 CSS：rolldown 不处理 CSS 导入（v1.2 起直接报 UNSUPPORTED_FEATURE），
 * 而 src/mobile/main.tsx 刻意不 import 样式。这里按固定顺序拼接 5 份样式表、加内容 hash，
 * 再以 <link> 写进 src/mobile/index.html 的 <!--MOBILE_HEAD--> 占位处。
 *
 * 产物：
 *   lib/mobile/index.html                  模板 + 注入后的 <link> / <script>
 *   lib/mobile/assets/main-<hash>.js       入口（可 immutable 长缓存）
 *   lib/mobile/assets/theme-<hash>.css     合并样式
 *   lib/mobile/assets/chunks/*.js          按需分片
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'lib', 'mobile')
const assetsDir = path.join(outDir, 'assets')

/** 样式表按此顺序拼接：主题变量先于组件样式，组件样式先于页面样式。 */
const STYLES = [
  'src/mobile/theme.css',
  'src/mobile/chat/chat.css',
  'src/mobile/chat/cards.css',
  'src/mobile/home/home.css',
  'src/mobile/sheet/sheet.css'
]

/** 内容 hash 取前 8 位，与 src/mobile-route.ts 的 HASHED 正则（{8,}）对齐。 */
const hashOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8)

async function buildStyles() {
  const parts = []
  for (const rel of STYLES) {
    const css = await readFile(path.join(root, rel), 'utf8')
    // 每份样式单独标注来源，方便在浏览器里定位规则出处。
    parts.push(`/* ${rel} */\n${css}`)
  }
  const merged = parts.join('\n')
  const name = `theme-${hashOf(merged)}.css`
  await writeFile(path.join(assetsDir, name), merged, 'utf8')
  console.log(`[build-mobile] ${name}  ${(Buffer.byteLength(merged, 'utf8') / 1024).toFixed(1)} KB`)
  return name
}

async function buildScript() {
  const bundle = await rolldown({
    input: path.join(root, 'src', 'mobile', 'main.tsx'),
    platform: 'browser',
    transform: { define: { 'process.env.NODE_ENV': '"production"' } },
    onwarn(warning, fallback) {
      if (warning.code === 'CIRCULAR_DEPENDENCY') return
      fallback(warning)
    }
  })
  try {
    const { output } = await bundle.generate({
      format: 'esm',
      entryFileNames: 'main-[hash].js',
      chunkFileNames: 'chunks/[name]-[hash].js',
      codeSplitting: true,
      minify: true,
      sourcemap: false
    })
    await mkdir(assetsDir, { recursive: true })
    let entry
    for (const item of output) {
      if (item.type !== 'chunk' && item.type !== 'asset') continue
      const file = path.join(assetsDir, item.fileName)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, item.type === 'chunk' ? item.code : item.source)
      if (item.type === 'chunk' && item.isEntry) entry = item.fileName
    }
    if (entry === undefined) throw new Error('H5 打包没有产生入口分片')
    console.log(`[build-mobile] assets/${entry}`)
    return entry
  } finally {
    await bundle.close()
  }
}

async function writeHtml(script, style) {
  const template = await readFile(path.join(root, 'src', 'mobile', 'index.html'), 'utf8')
  const head = [
    `<link rel="stylesheet" href="assets/${style}" />`,
    `<script type="module" src="assets/${script}"></script>`
  ].join('\n    ')
  if (!template.includes('<!--MOBILE_HEAD-->')) {
    throw new Error('src/mobile/index.html 缺少 <!--MOBILE_HEAD--> 占位注释')
  }
  const html = template.replace('<!--MOBILE_HEAD-->', head)
  await writeFile(path.join(outDir, 'index.html'), html, 'utf8')
  console.log('[build-mobile] index.html')
}

async function main() {
  // 只清 assets 子目录：lib/mobile 之外由 tsdown 管理，别误删。
  await rm(assetsDir, { recursive: true, force: true })
  await mkdir(assetsDir, { recursive: true })
  const style = await buildStyles()
  const script = await buildScript()
  await writeHtml(script, style)
}

await main()
