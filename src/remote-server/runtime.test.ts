/*
 * @Description: 隔离运行时的 pnpm 参数与 store 路径
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/runtime.test.ts
 *
 * 这两个参数不是「顺手加的开关」，而是两个真实故障的唯一修法：
 *   - store 不一致 → ERR_PNPM_UNEXPECTED_STORE，插件永远装不上；
 *   - 构建脚本被拦 → ERR_PNPM_IGNORED_BUILDS，包其实装好了却报失败。
 * 都在 10.7.30.150 上实测复现过，所以这里锁住它们的形式。
 */
import { describe, expect, it } from 'vitest'
import { PNPM_ALLOWED_BUILDS, RUNTIME_PNPM_STORE, pnpmBuildArgs, pnpmPluginArgs, pnpmStoreArgs, runtimeEnv } from './runtime.js'

describe('pnpm store 参数', () => {
  it('store 落在隔离运行时内（与 PNPM_HOME 同级）', () => {
    // 远端实测：profile 的 node_modules 就是从这份 store 装的
    expect(RUNTIME_PNPM_STORE).toBe('$HOME/.dsh/dsh-workspace/pnpm/store')
  })

  it('用 --config.store-dir= 形式而不是环境变量', () => {
    // 实测结论：npm_config_store_dir 与 .npmrc 的 store-dir 都**不能**改变 pnpm 的
    // store 解析（pnpm store path 仍是 ~/.local/share/pnpm/store/v11），
    // 只有 CLI 参数生效。写成环境变量的话这个 bug 会原样复发。
    expect(pnpmStoreArgs()).toBe('--config.store-dir=$HOME/.dsh/dsh-workspace/pnpm/store')
    expect(pnpmStoreArgs()).not.toContain('export')
  })
})

describe('pnpm 构建许可', () => {
  it('放行 ssh2 与 cpu-features 的 install 脚本', () => {
    // pnpm 12 默认拒绝执行依赖的构建脚本，并以 ERR_PNPM_IGNORED_BUILDS 让整条命令失败
    expect(PNPM_ALLOWED_BUILDS).toEqual(['ssh2', 'cpu-features'])
    expect(pnpmBuildArgs()).toBe('--allow-build=ssh2 --allow-build=cpu-features')
  })

  it('插件安装参数同时包含 store 与构建许可', () => {
    const args = pnpmPluginArgs()
    expect(args).toContain('--config.store-dir=')
    expect(args).toContain('--allow-build=ssh2')
    expect(args).toContain('--allow-build=cpu-features')
  })
})

describe('runtimeEnv', () => {
  it('不再导出无效的 store 环境变量', () => {
    // 曾经写过 export npm_config_store_dir=...，实测无效，留着只会误导后来人
    const env = runtimeEnv()
    expect(env).not.toContain('npm_config_store_dir')
    expect(env).not.toContain('PNPM_STORE_DIR')
  })

  it('node / npm / pnpm 都排在 PATH 最前', () => {
    const env = runtimeEnv()
    const path = env.split('; ').find((part) => part.startsWith('export PATH=')) ?? ''
    expect(path.indexOf('node/bin')).toBeLessThan(path.indexOf('pnpm/bin'))
    expect(path.indexOf('pnpm/bin')).toBeLessThan(path.indexOf('$PATH'))
  })
})
