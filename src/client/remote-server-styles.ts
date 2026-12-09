/*
 * @Description: 远端 DSH Server 模式的样式（独立常量，与主样式表拼接注入）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/remote-server-styles.ts
 *
 * 所有类名沿用 dshws- 前缀；颜色一律取宿主 --dsw- 主题变量，跟随明暗主题。
 */
export const REMOTE_SERVER_CSS = `
/* 「全局配置」页：默认不同步插件清单的输入框（沿用主题变量，跟随明暗主题）。 */
.dshws-set-input {
  flex: 1 1 240px; min-width: 0; padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border-secondary); border-radius: 6px;
  background: var(--dsw-alias-bg-primary); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px;
}
.dshws-set-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.dshws-set-input:focus { outline: none; border-color: var(--dsw-alias-state-business-primary); }

/* ---------------------------------------------------------------- 远端 DSH Server 模式 */

/* 添加工作区弹窗里的「连接模式」块：与其它表单行同宽，但允许内部换行。 */
.dshws-add-mode { flex-direction: column; align-items: stretch; gap: 6px; }
.dshws-add-mode > span { width: auto; }
.dshws-add-mode > select { width: 100%; }
.dshws-add-mode .dshws-check { margin-top: 2px; }
.dshws-add-advanced {
  display: flex; flex-direction: column; gap: 8px; padding: 8px 0 0 8px;
  border-left: 2px solid var(--dsw-alias-border-secondary);
}
.dshws-link-btn {
  align-self: flex-start; padding: 0; border: none; background: none; cursor: pointer;
  font-size: 12px; color: var(--dsw-alias-brand-primary);
}
.dshws-link-btn:hover { text-decoration: underline; }

/* 主机卡片里的「远端安装代理」块：一行输入 + 保存 / 清除。 */
.dshws-rs-proxy {
  display: flex; flex-direction: column; gap: 6px; padding-top: 8px;
  border-top: 1px dashed var(--dsw-alias-border-secondary);
}
.dshws-rs-proxy-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.dshws-rs-proxy-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dshws-rs-proxy-current {
  font-size: 12px; color: var(--dsw-alias-label-tertiary);
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dshws-rs-proxy-row { display: flex; align-items: center; gap: 8px; }
.dshws-rs-proxy-row .dshws-input { flex: 1; min-width: 0; }

/* 远端服务分区：一张主机卡片，状态点 + 端口 + 运维按钮。 */
.dshws-remote-server { display: flex; flex-direction: column; gap: 12px; padding: 4px 0 16px; }
.dshws-rs-card {
  border: 1px solid var(--dsw-alias-border-secondary); border-radius: 10px; padding: 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.dshws-rs-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dshws-rs-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); flex-shrink: 0; }
.dshws-rs-dot[data-tone='ok'] { background: var(--dsw-alias-status-success, #2ea043); }
.dshws-rs-dot[data-tone='busy'] { background: var(--dsw-alias-status-warning, #d29922); animation: dshws-rs-pulse 1.2s ease-in-out infinite; }
.dshws-rs-dot[data-tone='error'] { background: var(--dsw-alias-status-error, #f85149); }
@keyframes dshws-rs-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.dshws-rs-host { font-size: 13px; font-weight: 600; }
.dshws-rs-phase { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshws-rs-ports { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshws-rs-shared { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshws-rs-step { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshws-rs-error { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: var(--dsw-alias-status-error, #f85149); }
.dshws-rs-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dshws-rs-working { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshws-rs-logs { display: flex; flex-direction: column; gap: 4px; }
.dshws-rs-logs-title { font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dshws-rs-logs-meta { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshws-rs-logs-meta[data-tone='ok'] { color: var(--dsw-alias-status-success, #2ea043); }
.dshws-rs-logs-meta[data-tone='error'] { color: var(--dsw-alias-status-error, #f85149); }
.dshws-rs-logs pre {
  margin: 0; padding: 8px; max-height: 320px; overflow: auto; font-size: 12px; line-height: 1.5;
  background: var(--dsw-alias-bg-secondary); border-radius: 6px; white-space: pre-wrap; word-break: break-all;
}
.dshws-pane-note { padding: 12px; font-size: 13px; color: var(--dsw-alias-label-tertiary); }

/* ---------------------------------------------------------------- 进度条 */

/* 等宽文本（端口、主机键、路径、命令）：宿主没有通用的 mono 工具类，
   而 .dshws-mono 之前只挂在输入框上，这里补一条通用规则。 */
.dshws-mono { font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); }

/* 顶部状态条：进度条嵌在 banner 里，宽度跟着文本区。 */
.dshws-rs-banner { align-items: flex-start; }
.dshws-rs-banner .dshws-banner-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.dshws-rs-banner-title { font-weight: 600; }
.dshws-rs-banner-actions { flex-shrink: 0; }

.dshws-rs-progress { display: flex; flex-direction: column; gap: 6px; }
.dshws-rs-progress[data-compact='true'] { gap: 4px; }
.dshws-rs-progress-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dshws-rs-progress-title { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshws-rs-progress-percent { font-size: 12px; color: var(--dsw-alias-label-tertiary); display: inline-flex; gap: 8px; flex-shrink: 0; }
.dshws-rs-progress-elapsed { color: var(--dsw-alias-label-tertiary); }
.dshws-rs-progress-track {
  height: 6px; border-radius: 999px; overflow: hidden; background: var(--dsw-alias-bg-secondary);
  border: 1px solid var(--dsw-alias-border-secondary);
}
.dshws-rs-progress[data-compact='true'] .dshws-rs-progress-track { height: 4px; }
.dshws-rs-progress-fill {
  height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, #4d6bfe);
  transition: width 300ms ease;
}
/* 进行中：填充条带流动高光，避免「百分比没动」时看着像卡死。 */
.dshws-rs-progress:not([data-failed='true']) .dshws-rs-progress-fill {
  background-image: linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, .35) 50%, rgba(255, 255, 255, 0) 100%);
  background-size: 200% 100%;
  animation: dshws-rs-flow 1.6s linear infinite;
}
@keyframes dshws-rs-flow { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.dshws-rs-progress[data-failed='true'] .dshws-rs-progress-fill { background: var(--dsw-alias-status-error, #f85149); }
.dshws-rs-progress-detail {
  font-size: 12px; color: var(--dsw-alias-label-tertiary);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dshws-rs-progress-error { font-size: 12px; color: var(--dsw-alias-status-error, #f85149); }
.dshws-rs-progress-log {
  margin: 0; padding: 8px; max-height: 180px; overflow: auto; font-size: 12px; line-height: 1.5;
  background: var(--dsw-alias-bg-secondary); border-radius: 6px; white-space: pre-wrap; word-break: break-all;
}
.dshws-rs-progress-actions { display: flex; gap: 8px; }
/* 就绪：填充条变绿、停止流动，给「可以点了」的视觉信号。 */
.dshws-rs-progress[data-ready='true'] .dshws-rs-progress-fill {
  background: var(--dsw-alias-status-success, #3fb950);
  animation: none;
}

/* ---------------------------------------------------------------- 创建弹窗的「准备远端环境」步骤 */

.dshws-prep-body { display: flex; flex-direction: column; gap: 12px; padding: 8px 2px; min-height: 120px; }
.dshws-prep-hint { font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dshws-prep .dshws-pk-footer { align-items: center; }
.dshws-prep .dshws-pk-footer-left { min-width: 0; overflow: hidden; }

/* ---------------------------------------------------------------- 全局状态条（shell.overlay） */

/*
 * shell.overlay 是 absolute inset:0 的层，子元素默认 pointer-events:auto。
 * 这里只占顶部中间一条，其余区域仍可点击（层本身 pointer-events:none）。
 */
.dshws-global-rs {
  position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
  z-index: 40; display: flex; align-items: flex-start; gap: 12px;
  width: min(720px, calc(100vw - 32px));
  padding: 10px 12px; box-sizing: border-box;
  background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base));
  border: 1px solid var(--dsw-alias-border-secondary);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, .18);
  font-size: 13px;
}
.dshws-global-rs[data-tone='error'] { border-color: var(--dsw-alias-status-error, #f85149); }
.dshws-global-rs-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.dshws-global-rs-head { display: flex; align-items: flex-start; gap: 8px; }
.dshws-global-rs-title { flex: 1; min-width: 0; font-weight: 600; }
.dshws-global-rs[data-tone='error'] .dshws-global-rs-title { color: var(--dsw-alias-status-error, #f85149); }
.dshws-global-rs-close {
  flex-shrink: 0; border: none; background: transparent; cursor: pointer; line-height: 1;
  padding: 0 2px; font-size: 16px; color: var(--dsw-alias-label-tertiary);
}
.dshws-global-rs-close:hover { color: var(--dsw-alias-label-primary); }
.dshws-global-rs-actions { flex-shrink: 0; }
/* 移动端：避开顶部 AppBar，宽度铺满。 */
@media (max-width: 640px) {
  .dshws-global-rs { top: 8px; width: calc(100vw - 16px); padding: 8px 10px; }
}

/* ---------------------------------------------------------------- 「属性」弹窗 */

.dshws-props { display: flex; flex-direction: column; gap: 16px; font-size: 13px; }
.dshws-props-picker { display: flex; align-items: center; gap: 8px; }
.dshws-props-picker .dshws-select { flex: 1; }
.dshws-props-section { display: flex; flex-direction: column; gap: 8px; }
.dshws-props-title {
  margin: 0; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
  color: var(--dsw-alias-label-tertiary);
}
.dshws-props-row { display: flex; align-items: flex-start; gap: 12px; }
.dshws-props-label { flex: 0 0 108px; color: var(--dsw-alias-label-secondary); }
.dshws-props-value {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px;
  color: var(--dsw-alias-label-primary); word-break: break-all;
}
.dshws-props-path { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dshws-props-muted { color: var(--dsw-alias-label-tertiary); }
.dshws-props-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.dshws-props-phase[data-phase='ready'] { color: var(--dsw-alias-status-success, #2ea043); }
.dshws-props-phase[data-phase='error'] { color: var(--dsw-alias-status-error, #f85149); }
.dshws-props-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.dshws-props-note { font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.dshws-props-error { font-size: 13px; color: var(--dsw-alias-status-error, #f85149); }

/* ---------- 「插件」标签页 ---------- */
/* 一行一个插件：左侧名字 + 说明，右侧开关。名字可能很长（@scope/name），必须能换行。 */
.dshws-mem-row {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
  margin-top: 8px; min-width: 0;
}
.dshws-mem-row:hover { border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); }
.dshws-mem-row .dshws-mem-node-label { font-size: 13px; word-break: break-all; }
.dshws-mem-row .dshws-mem-hint { flex: 0 1 auto; }

/*
 * 插件页专用行样式。
 *
 * 与 dshws-mem-row（记忆 / 设置页共用，一行一张带边框的卡片）刻意分开：
 * 插件页是「一屏十几个插件」的列表，每行都画一圈边框会显得又碎又吵。
 * 这里改成**单卡片 + 行间细分割线**，并且把右侧的「药丸按钮 + 开关」收成一个
 * 靠右对齐的操作组 —— 开关与按钮在同一行右端，视线扫下来是一条直线。
 */
.dshws-plugins-list {
  display: flex; flex-direction: column; min-width: 0;
  margin-top: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  overflow: hidden; background: var(--dsw-alias-bg-layer-1, transparent);
}
.dshws-plugins-item {
  display: flex; align-items: center; gap: 12px; justify-content: space-between;
  padding: 10px 14px; min-width: 0; flex-wrap: nowrap;
  border-top: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}
.dshws-plugins-item:first-child { border-top: none; }
.dshws-plugins-item:hover { background: var(--dsw-alias-bg-layer-2, transparent); }
/* 必需插件（本插件自身）：整行压暗 + 明确告知不可改，避免用户以为只是暂时禁用。 */
.dshws-plugins-item[data-locked="true"] { opacity: 0.62; }
.dshws-plugins-item[data-locked="true"]:hover { background: transparent; }
.dshws-plugins-item[data-locked="true"] .dshws-plugins-switch { cursor: not-allowed; }
/* 名称 / 描述吃掉全部剩余宽度并允许收缩：长包名只在自己这半边换行，绝不把开关挤出视口。 */
.dshws-plugins-meta { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dshws-plugins-name {
  font-size: 13px; color: var(--dsw-alias-label-primary);
  min-width: 0; overflow-wrap: anywhere; word-break: break-word;
}
.dshws-plugins-desc {
  font-size: 12px; color: var(--dsw-alias-label-tertiary);
  min-width: 0; overflow-wrap: anywhere; word-break: break-word;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
/* 操作区永远不收缩：两个开关+两个标签是固定宽度的原子块。 */
.dshws-plugins-actions {
  flex: 0 0 auto; flex-shrink: 0; display: flex; align-items: center; gap: 12px; justify-content: flex-end;
  white-space: nowrap;
}
.dshws-plugins-actions > * { flex: 0 0 auto; }
/* 「开关 + 文字」成对出现（本地页每行两个开关）：文字在左、开关在右，纵向居中对齐。 */
.dshws-plugins-switch {
  display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
}
.dshws-plugins-switch-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
/* 左栏「本地」与远程主机之间的分隔线：两组语义不同的入口，靠一条线分开。 */
.dshws-plugins-divider {
  height: 1px; margin: 6px 0 8px;
  background: var(--dsw-alias-border-l2);
}
/* 进度 / 错误横幅：比普通 hero 更窄，避免和上方工作区标题抢空间。 */
.dshws-mem-hero[data-tone='progress'] { border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); }
.dshws-mem-hero[data-tone='error'] {
  border-color: color-mix(in srgb, var(--dsw-alias-status-error, #f85149) 45%, transparent);
}
.dshws-mem-hero[data-tone='error'] .dshws-mem-hero-title { color: var(--dsw-alias-status-error, #f85149); }
`
