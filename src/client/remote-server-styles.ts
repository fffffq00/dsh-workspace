/*
 * @Description: 远端 DSH Server 模式的样式（独立常量，与主样式表拼接注入）
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/client/remote-server-styles.ts
 *
 * 所有类名沿用 dshws- 前缀；颜色一律取宿主 --dsw- 主题变量，跟随明暗主题。
 */
export const REMOTE_SERVER_CSS = `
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
.dshws-rs-logs-title { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshws-rs-logs pre {
  margin: 0; padding: 8px; max-height: 320px; overflow: auto; font-size: 12px; line-height: 1.5;
  background: var(--dsw-alias-bg-secondary); border-radius: 6px; white-space: pre-wrap; word-break: break-all;
}
.dshws-pane-note { padding: 12px; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
`
