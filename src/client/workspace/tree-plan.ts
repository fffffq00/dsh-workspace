/*
 * @Description: 文件树内的定位计划 —— 纯界面逻辑：把「要定位的绝对路径」拆成要展开的每一级
 * @Author: YangHeng
 * @Date: 2026-12-11 20:30:00
 * @FilePath: /dsh-workspace/src/client/workspace/tree-plan.ts
 *
 * 定位目标与根都由宿主给出（根来自 workspaceRoots，目标来自工具结果的 uri 或宿主给的绝对路径），
 * 这里只把两者相减得到「从根到文件所在目录」的每一级，供文件树展开 / 滚动。
 * 不解析相对路径、不推导根、不做工作区反查。
 */

/** 定位计划。 */
export interface RevealPlan {
  /** 从根往下要展开的每一级目录（不含根本身）。 */
  dirs: string[]
  /** 路径里有以 . 开头的段：需要打开「显示隐藏文件」。 */
  hidden: boolean
  /** 规范化后的定位路径（树里的行按它高亮）。 */
  target: string
}

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

/** 去掉末尾的 . / .. / 重复斜杠（纯字符串整理，不解析路径语义）。 */
function tidy(p: string): string {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      out.pop()
      continue
    }
    out.push(seg)
  }
  return '/' + out.join('/')
}

/**
 * 目标不在根之下（含根本身）时返回 undefined：不定位，由调用方给出「不在工作区内」的提示。
 * 本机 Windows 根只差大小写时沿用根的写法拼出剩余部分（文件树按根的写法拼接子路径）。
 */
export function revealPlan(root: string, target: string): RevealPlan | undefined {
  const base = tidy(trimSlash(root))
  const norm = tidy(trimSlash(target))
  const fold = (s: string): string => (/^\/[A-Za-z]:(\/|$)/.test(base) ? s.toLowerCase() : s)
  if (fold(norm) === fold(base)) return undefined
  if (!fold(norm).startsWith(base === '/' ? '/' : `${fold(base)}/`)) return undefined
  const segments = norm.slice(base === '/' ? 1 : base.length + 1).split('/').filter(Boolean)
  if (segments.length === 0) return undefined
  const dirs: string[] = []
  let cur = base
  for (const seg of segments.slice(0, -1)) {
    cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`
    dirs.push(cur)
  }
  return { dirs, hidden: segments.some((s) => s.startsWith('.')), target: `${base === '/' ? '' : base}/${segments.join('/')}` }
}

/** 远程路径相对某根目录的相对路径；不在根下时原样返回绝对路径（只用于显示）。 */
export function relativeTo(root: string, abs: string): string {
  const r = root.replace(/\/+$/, '')
  if (abs === r) return '.'
  return abs.startsWith(`${r}/`) ? abs.slice(r.length + 1) : abs
}
