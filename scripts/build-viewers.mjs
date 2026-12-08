/*
 * @Description: 打包按需加载的查看器入口，并把 pdf/libarchive/docx/pptx/xlsx 的 Worker 与静态资源复制到 lib/assets/viewers/
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/scripts/build-viewers.mjs
 *
 * 产物布局（由 src/client/viewers/lazy/file-viewer-entry.ts 的 assetBase 契约固定）：
 *   lib/assets/viewers/file-viewer.js        入口（ESM，浏览器原生 import()）
 *   lib/assets/viewers/markdown-extras.js    入口（highlight.js / katex / mermaid 的按需分片）
 *   lib/assets/viewers/fv/vendor/pdf/*       pdf.worker.mjs + cmaps/ + wasm/ + standard_fonts/
 *   lib/assets/viewers/fv/vendor/libarchive/* worker-bundle.js + libarchive.wasm
 *   lib/assets/viewers/fv/vendor/docx/*      docx.worker.js + jszip.min.js
 *   lib/assets/viewers/fv/vendor/pptx/*      pptx.worker.js
 *   lib/assets/viewers/fv/vendor/xlsx/*      sheet.worker.js
 *
 * 所有源路径都用 createRequire 动态解析：这些包是 devDependencies，可选包缺失时只 warning，
 * 绝不阻塞整条构建（Monaco / 主 bundle 与它们无关）。
 */
import { cp, mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'lib', 'assets', 'viewers')
const require_ = createRequire(path.join(root, 'package.json'))

/** 入口列表：名字 -> 源码路径。 */
const ENTRIES = {
  'file-viewer': path.join(root, 'src', 'client', 'viewers', 'lazy', 'file-viewer-entry.ts'),
  'markdown-extras': path.join(root, 'src', 'client', 'viewers', 'lazy', 'markdown-extras-entry.ts')
}

const warnings = []
const warn = (message) => {
  warnings.push(message)
  console.warn(`[build-viewers] warning: ${message}`)
}

/** 解析一个包内文件的真实路径；解析不到返回 undefined（不抛错）。 */
function resolveInside(spec) {
  try {
    return require_.resolve(spec)
  } catch {
    return undefined
  }
}

/** 包名 -> 包根目录（用于整目录复制，如 cmaps）。 */
function resolvePackageDir(name) {
  const marker = resolveInside(`${name}/package.json`)
  return marker === undefined ? undefined : path.dirname(marker)
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 复制单个文件，源缺失时 warning 跳过。 */
async function copyFile(from, to) {
  if (from === undefined || !(await exists(from))) {
    warn(`缺少资源 ${path.relative(root, to)}（源文件不存在），已跳过`)
    return false
  }
  await mkdir(path.dirname(to), { recursive: true })
  await cp(from, to)
  return true
}

/** 复制整个目录，源缺失时 warning 跳过。 */
async function copyDir(from, to) {
  if (from === undefined || !(await exists(from))) {
    warn(`缺少资源目录 ${path.relative(root, to)}，已跳过`)
    return false
  }
  await mkdir(path.dirname(to), { recursive: true })
  await cp(from, to, { recursive: true })
  return true
}

/** 从某个包根目录里按候选相对路径找第一个存在的文件。 */
async function firstExisting(pkgDir, candidates) {
  if (pkgDir === undefined) return undefined
  for (const rel of candidates) {
    const file = path.join(pkgDir, rel)
    if (await exists(file)) return file
  }
  return undefined
}

/** pdf.js 的静态资源：worker + cmaps + wasm + 标准字体。 */
async function copyPdfVendor(vendorRoot) {
  const pkgDir = resolvePackageDir('@file-viewer/renderer-pdf')
  if (pkgDir === undefined) {
    warn('未安装 @file-viewer/renderer-pdf，跳过 PDF 资源')
    return
  }
  const pdfRoot = path.join(pkgDir, 'dist', 'vendor', 'pdfjs')
  const worker = await firstExisting(pdfRoot, [
    'legacy/build/pdf.worker.mjs',
    'build/pdf.worker.mjs',
    'legacy/build/pdf.worker.min.mjs',
    'build/pdf.worker.min.mjs'
  ])
  await copyFile(worker, path.join(vendorRoot, 'pdf', 'pdf.worker.mjs'))
  await copyDir(path.join(pdfRoot, 'cmaps'), path.join(vendorRoot, 'pdf', 'cmaps'))
  await copyDir(path.join(pdfRoot, 'wasm'), path.join(vendorRoot, 'pdf', 'wasm'))
  await copyDir(path.join(pdfRoot, 'standard_fonts'), path.join(vendorRoot, 'pdf', 'standard_fonts'))
  // CJK 回退字体是可选的：包里没有就跳过（file-viewer 会退回内置字体）。
  if (await exists(path.join(pdfRoot, 'fonts'))) {
    await copyDir(path.join(pdfRoot, 'fonts'), path.join(vendorRoot, 'pdf', 'fonts'))
  } else {
    console.log('[build-viewers] note: 未提供 vendor/pdf/fonts（CJK 回退字体），PDF 将使用内置字体')
  }
}

/** 压缩包预览：libarchive 的 worker bundle 与 wasm。 */
async function copyArchiveVendor(vendorRoot) {
  const pkgDir = resolvePackageDir('libarchive.js')
  if (pkgDir === undefined) {
    warn('未安装 libarchive.js，跳过压缩包预览资源')
    return
  }
  const worker = await firstExisting(pkgDir, ['dist/worker-bundle.js', 'dist/worker-bundle.min.js'])
  const wasm = await firstExisting(pkgDir, ['dist/libarchive.wasm', 'src/webworker/wasm-gen/libarchive.wasm'])
  await copyFile(worker, path.join(vendorRoot, 'libarchive', 'worker-bundle.js'))
  await copyFile(wasm, path.join(vendorRoot, 'libarchive', 'libarchive.wasm'))
}

/** Word：docx-preview 的 worker 与 JSZip（worker 里自己加载 jszip 脚本）。 */
async function copyDocxVendor(vendorRoot) {
  const pkgDir = resolvePackageDir('@file-viewer/docx')
  if (pkgDir === undefined) {
    warn('未安装 @file-viewer/docx，跳过 Word 资源')
    return
  }
  const worker = await firstExisting(pkgDir, ['dist/docx-preview.worker.js', 'dist/docx-preview.worker.min.js'])
  const jszip = await firstExisting(pkgDir, ['dist/jszip.min.js']) ?? resolveInside('jszip/dist/jszip.min.js')
  await copyFile(worker, path.join(vendorRoot, 'docx', 'docx.worker.js'))
  await copyFile(jszip, path.join(vendorRoot, 'docx', 'jszip.min.js'))
}

/** 演示文稿：pptx worker。 */
async function copyPptxVendor(vendorRoot) {
  const pkgDir = resolvePackageDir('@file-viewer/pptx')
  if (pkgDir === undefined) {
    warn('未安装 @file-viewer/pptx，跳过 PPTX 资源')
    return
  }
  const worker = await firstExisting(pkgDir, ['dist/worker/pptx.worker.js', 'dist/worker/pptx.worker.min.js'])
  await copyFile(worker, path.join(vendorRoot, 'pptx', 'pptx.worker.js'))
}

/** 电子表格：sheet worker。 */
async function copyXlsxVendor(vendorRoot) {
  const pkgDir = resolvePackageDir('@file-viewer/renderer-spreadsheet')
  if (pkgDir === undefined) {
    warn('未安装 @file-viewer/renderer-spreadsheet，跳过表格资源')
    return
  }
  const worker = await firstExisting(pkgDir, ['dist/worker/sheet.worker.js', 'dist/worker/sheet.worker.min.js'])
  await copyFile(worker, path.join(vendorRoot, 'xlsx', 'sheet.worker.js'))
}

/** 打包两个 ESM 入口（保留动态 import 分片，重型 renderer 只在打开对应格式时下载）。 */
async function bundleEntries() {
  const bundle = await rolldown({
    input: ENTRIES,
    platform: 'browser',
    transform: { define: { 'process.env.NODE_ENV': '"production"' } },
    onwarn(warning, fallback) {
      if (warning.code === 'CIRCULAR_DEPENDENCY') return
      fallback(warning)
    }
  })
  try {
    await bundle.write({
      dir: outDir,
      format: 'esm',
      entryFileNames: '[name].js',
      chunkFileNames: 'chunks/[name]-[hash].js',
      assetFileNames: 'assets/[name]-[hash][extname]',
      codeSplitting: true,
      minify: true,
      sourcemap: false
    })
  } finally {
    await bundle.close()
  }
}

async function main() {
  await mkdir(outDir, { recursive: true })
  const vendorRoot = path.join(outDir, 'fv', 'vendor')

  await bundleEntries()
  await copyPdfVendor(vendorRoot)
  await copyArchiveVendor(vendorRoot)
  await copyDocxVendor(vendorRoot)
  await copyPptxVendor(vendorRoot)
  await copyXlsxVendor(vendorRoot)

  // 记录一份清单，便于排查「浏览器 404 但构建成功」这类问题。
  const manifest = {
    generatedAt: new Date().toISOString(),
    entries: Object.keys(ENTRIES),
    warnings
  }
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const size = async (file) => {
    try {
      return `${((await stat(file)).size / 1024).toFixed(0)} KB`
    } catch {
      return 'missing'
    }
  }
  console.log('[build-viewers] 入口：')
  for (const name of Object.keys(ENTRIES)) {
    console.log(`  ${name}.js  ${await size(path.join(outDir, `${name}.js`))}`)
  }
  console.log(`[build-viewers] 资源目录 ${path.relative(root, vendorRoot)}（warning ${warnings.length} 条）`)
  if (warnings.length > 0) {
    console.log('[build-viewers] 以上 warning 不影响主流程；对应格式在浏览器里会退回纯文本预览。')
  }
}

await main()
