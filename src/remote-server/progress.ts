/*
 * @Description: 远端 Server 引导 / 连接阶段的进度模型（纯函数，宿主与前端共用）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/remote-server/progress.ts
 *
 * 为什么要单独一层：引导可能要几十秒（装 dsh、装插件、拉起守护进程），
 * 前端只有一句「初始化远端中…」时用户会以为卡死。这里把流程切成固定阶段，
 * 每个阶段对应一个百分比，宿主上报 { progress, stage, detail }，前端画进度条。
 *
 * 阶段是稳定标识（前端据此查文案），detail 才是给人看的原始信息（命令 / 日志行）。
 */

/** 引导阶段标识（顺序即流程顺序）。 */
export type BootstrapStage =
  | 'check-env'
  | 'install-dsh'
  | 'install-workspace'
  | 'sync-plugins'
  | 'sync-profile'
  | 'register-workspace'
  | 'reuse'
  | 'launch'
  | 'tunnel'
  | 'ready'
  | 'error'

/** 阶段 → 进度百分比。数值只在这里定义，前后端不再各自写一份。 */
export const STAGE_PROGRESS: Record<BootstrapStage, number> = {
  'check-env': 10,
  'install-dsh': 30,
  'install-workspace': 45,
  'sync-plugins': 55,
  // 登录 / 模型配置同步：紧接插件同步之后，都在「起进程」之前完成。
  'sync-profile': 62,
  // 工作区注册必须在进程起来之前写好：远端启动时读一次注册表决定默认工作区。
  'register-workspace': 70,
  reuse: 80,
  launch: 80,
  tunnel: 95,
  ready: 100,
  error: 100
}

/** 阶段顺序（进度条据此判断「还能不能前进」，避免回退）。 */
const STAGE_ORDER: readonly BootstrapStage[] = [
  'check-env',
  'install-dsh',
  'install-workspace',
  'sync-plugins',
  'sync-profile',
  'register-workspace',
  'reuse',
  'launch',
  'tunnel',
  'ready',
  'error'
]

/** 宿主上报给前端的一次进度事件。 */
export interface BootstrapProgress {
  /** 0–100。 */
  progress: number
  stage: BootstrapStage
  /** 当前正在执行的命令或最近一行日志。 */
  detail?: string
  /** 当前步骤已耗时（毫秒）。前端据此显示「已用 42 秒」，用户能判断是在动还是卡死。 */
  elapsedMs?: number
}

/** 当前步骤的起始时刻（同一段文案反复上报时不重置）。 */
export interface StepClock {
  text: string
  startedAt: number
}

/**
 * 进入一个新步骤，返回新的时钟状态。
 *
 * 引导过程中同一段文案会被反复上报（等待日志时的「等待远端 dsh 就绪：…」每 250ms 一次），
 * 每次都重置会让「已耗时」永远停在 0，所以只在文案变化时才重新计时。
 */
export function tickStepClock(clock: StepClock | undefined, text: string, now: number): StepClock {
  if (clock !== undefined && clock.text === text) return clock
  return { text, startedAt: now }
}

/** 由阶段推出进度事件。 */
export function progressOf(stage: BootstrapStage, detail?: string): BootstrapProgress {
  return {
    progress: STAGE_PROGRESS[stage],
    stage,
    ...(detail === undefined || detail === '' ? {} : { detail })
  }
}

/**
 * 合并两次进度：进度只增不减（并发引导、复用快路径都会上报，回退会让进度条抖动），
 * 阶段与 detail 跟随更新的那一次。
 */
export function mergeProgress(previous: BootstrapProgress | undefined, next: BootstrapProgress): BootstrapProgress {
  if (previous === undefined) return next
  const progress = Math.max(previous.progress, next.progress)
  // 同一阶段内只更新 detail；跨阶段时才换 stage 文案。
  const order = (s: BootstrapStage): number => {
    const index = STAGE_ORDER.indexOf(s)
    return index === -1 ? 0 : index
  }
  const stage = order(next.stage) >= order(previous.stage) ? next.stage : previous.stage
  const detail = next.detail ?? (stage === previous.stage ? previous.detail : undefined)
  // 计时跟随 detail：detail 换了就是新步骤，没换就沿用旧起点，别让秒数反复归零。
  const elapsedMs = next.elapsedMs ?? (detail === previous.detail ? previous.elapsedMs : undefined)
  return {
    progress,
    stage,
    ...(detail === undefined ? {} : { detail }),
    ...(elapsedMs === undefined ? {} : { elapsedMs })
  }
}

/** 该阶段是否仍在进行中（前端据此决定是否显示进度条）。 */
export function stageInProgress(stage: string | undefined): boolean {
  return stage !== undefined && stage !== 'ready' && stage !== 'error'
}
