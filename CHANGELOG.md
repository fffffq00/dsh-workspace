# 更新日志

本文件记录 dsh-workspace 各版本的主要变化。开发中的改动先写在「未发布」下，发布时（`npm run release`）自动定稿为对应版本。

## 未发布

### 改进：远程主机插件同步清单改为「本地自动同步 ∪ 本机额外勾选」

- **并集语义**：`effectiveSyncPlugins` 现在等于「本地自动同步清单」∪「该主机额外勾选」。在「插件 → 本地」页新开一个自动同步的插件，所有已有主机下次同步时自动包含它；主机上单独补勾的插件不会被本地设置抹掉。连接 / 重启的自动同步与「立即同步插件」走同一份清单。
- **主机只存额外项**：主机配置里的 `syncPlugins` 只持久化「本地没开自动同步、但这台机器单独勾上」的插件。老版本把它当白名单存（往往是整份快照），读取时自动减掉当前基线，过期快照不会再把已关闭自动同步的插件装回远端；空清单不再写进绑定文件。
- **界面**：主机列表里继承自本地自动同步的插件显示为已开启、开关置灰并标注「继承自本地自动同步」，其余插件可自由切换（写入该主机的额外勾选）；工具栏「跟随本地默认 / 全不选」改为「清空本机额外勾选」，「全选」把当前所有非继承插件加入额外勾选。
- 测试：新增「本地新增自动同步插件后已有主机清单自动包含它且不丢额外勾选」「老白名单快照迁移」「额外勾选不挤掉本地基线」等用例；全量 1428 例通过。

### 修复：多工作区共用一台容器主机重连时报 `Timed out while waiting for handshake`

- **单主机握手串行化**：连接池原本按「用途」分池（terminal / file / agent），同一台主机会**同时**打出三条尚未认证的 SSH 连接；三个工作区共用一个容器主机时正好撞上 OpenSSH 的 `MaxStartups`（默认 10:30:100），表现为握手超时。现在 `SshPool` 增加按 `hostId` 的握手锁，同一主机同一时刻只允许一条拨号在飞，其余排队；不同主机之间仍可并行，通道隔离不受影响。
- **引导流程串行化**：`RemoteServerService` 的「重启 / 立即同步 / 插件页读工具清单」等入口会各自起一条引导流程，现在按 `hostId` 排队执行；排队期间若前一条已把主机带到 `ready`，后一条直接复用结果，不再重复探测。
- **握手超时下限 20 秒**：新增 `readyTimeoutOf()`，无论配置填多少，`readyTimeout` 都不低于 `MIN_READY_TIMEOUT_MS = 20_000`，避免容器高负载时被误判超时（配得更大时仍按用户值）。
- **断开状态暂停后台轮询**：连接日志面板的「远端 Server 日志」只在主机 `phase === 'ready'` 时每 3 秒轮询，断开 / 引导中 / 出错时只做一次读取并显示「已断开：暂停自动刷新」，手动「刷新」仍然可用 —— 这条命令本身要经 SSH 读文件，无脑轮询等于持续拨号。
- 测试：新增「同一主机不同用途的握手串行执行（peak = 1）」「握手锁按主机隔离」「前一条失败不卡死后一条」「同一主机引导串行 + 已就绪直接复用」「`readyTimeoutOf` 下限」等用例；全量 1424 例通过。

### 修复：`spawn "$HOME/…/dsh" ENOENT`（远端 dsh web 起不来）

- **根因**：`dshBin` / `nodeBin` 是给 shell 用的表达式（`"$HOME/.dsh/dsh-workspace/npm/bin/dsh"`），却被原样序列化交给 `child_process.spawn()`。spawn 是 `shell:false`：既不展开 `$HOME`，也不剥外层双引号，于是远端 `launcher.err` 里只有一行 `spawn "$HOME/…/dsh" ENOENT`。
- 新增 `resolveRemotePath(raw, homeDir)`：剥掉首尾 `"` / `'`，把 `$HOME`、`${HOME}`、`~` 展开成 `process.env.HOME || os.homedir()`，并还原 `\"`、`\$` 转义；启动器里内联同一套逻辑（`nodeResolvePath`）在运行时求值，**传给 spawn 的始终是无引号绝对路径**。
- 启动器同时接收 `nodeBin`，把 `path.dirname(nodeBin)` 插到子进程 `PATH` 最前 —— 远端没有系统级 `node` 时，dsh 的 `#!/usr/bin/env node` 也能解析，不会再报一次 ENOENT。
- 启动日志里多写一行 `[launcher] dsh=… PATH=…`，以后同类问题看日志就能确认路径对不对。
- 测试：新增「resolveRemotePath 归一」「传入带引号 + `$HOME` 的 dshBin 时脚本运行时还原真实路径并更新 PATH」两例（后者真跑启动器脚本、stub 掉 `spawn`/`fs`，直接断言传给 spawn 的值）；全量 1418 例通过。

### 修复：明明装好了每次连接还在「下载 Node」+ 拉起命令易碎

- **先探二进制，再谈安装**。新增 `runtimeBinaryProbeCommand()`：一次 `node -v` + `dsh --version`（不再跑 `npm --version` / `pnpm --version`，它们各要起一个 node 进程，慢且偶尔超时，超时就被当成「没装好」→ 重新下载）。两者都能跑且 Node ≥ 24.9.0 就直接复用，进度文案显示「隔离运行时已就绪（跳过下载）」；只有这次探测失败才落到原来的完整探测 / 安装流程。
- **dsh 的两种安装布局都能认**：探测依次尝试 `~/.dsh/dsh-workspace/npm/bin/dsh` 与 `~/.dsh/dsh-workspace/node_modules/.bin/dsh`，命中哪个用哪个（只探一种正是「每次连接都在下载」的根因）；主机配置里的 `dshBin` 仍然优先。
- **拉起命令不再依赖 `~` 展开**：启动器脚本改为 Base64 传给 `node -e`（`launcherCommand()`），避免 `~` 与嵌套引号在 SSH 的 `bash -lc` / `sh -s` / 不同登录 shell 下被展开或截断；启动后 100ms × 50 轮询 `remote-server.pid`，拿到数字 PID 并 `kill -0` 确认存活才算成功。
- **失败必带原因**：启动器自身的 stdout / stderr 落到 `~/.dsh/launcher.err`，拉起失败时随报错附上该文件内容 + `remote-server.log` 最后 20 行。
- 日志面板在渲染前统一 `stripAnsi()`，`[INFO]` / `[ERR]` 行的颜色转义不再显示成 `^[[32m` 之类的乱码。
- 测试：新增「二进制都在（sentinel 标记缺失）时直接复用」「二进制探测到但版本过低仍重装」两例；remote-server 217 例、全量 1416 例通过。

### 修复：拉起远端 dsh web 失败（报错里只有一个 PID）+ 日志面板每秒闪烁

- **不再用 shell 管道拉起守护进程**。原来的 `setsid nohup dsh web … | 过滤器 >> 日志 &` 有两个致命问题：
  - `$!` 拿到的是**管道右侧过滤器**的 PID，报错里的「拉起远端 dsh web 失败（1049741）」其实是过滤器的进程号；
  - SIGHUP 只送到 `nohup` 那一个进程，SSH 断开时过滤器先死，`dsh web` 再往管道写就 SIGPIPE 退出。
- 改由一个**脱离启动器**接管（`detachedLauncherScript`）：隔离运行时的 node 跑一小段脚本，用
  `spawn(dsh, ['web','--no-open','--host','127.0.0.1', …], { detached: true, stdio: ['ignore','pipe','pipe'] })`
  在**新会话**里拉起 `dsh web`，自己按行加 `[2026-12-09 00:42:10] [INFO]` / `[ERR]` 前缀追加写 `~/.dsh/remote-server.log`，
  把**真实的** `child.pid` 写进 `~/.dsh/remote-server.pid`，退出时补一行 `[EXIT] dsh web 退出（code=…, signal=…）`，
  然后 `child.unref()` 让启动器干净退出。启动器自己崩了也会先写一行 `[ERROR] 启动器失败：…`。
- **失败报错不再是光秃秃一个数字**：启动器没写出 PID 时，自动附带远端日志最后 20 行与启动命令的 stderr
  （`tailRemoteLog()`），「为什么起不来」直接可读。
- **远端日志面板不再高频闪烁**：只有**首次打开 / 切换主机**（还没有任何内容）时才显示「正在读取远端日志…」；
  3 秒轮询改为**静默刷新**——内容、PID、最后写入时间原地更新，文本没变时连 React 渲染都跳过；
  手动点「刷新」才把按钮切成「刷新中」。`useEffect` 依赖收敛到 `tab` 与 `hostKey`，
  进度 `elapsedMs` 每秒变化不会再重启定时器与 SSH 拉取。
- 测试：新增 `detachedLauncherScript` 6 例（spawn 形态、按行加前缀、pid 文件 + unref、启动器异常、退出记录、单行可嵌入 `node -e`）；
  全量 1407 例通过。

### 「查看详情」直达日志 + 远端日志可读性

- **全局状态条「查看详情」不再只是切到页面**：改为跳到「连接日志」分区并直接定位到出问题的那台主机（`requestSectionNow(section, target)` 支持带目标，`takeRequestedTarget()` 与分区成对消费）。日志分区因此拆成两个视图：
  - **连接日志**：原来的宿主内存日志（引导每一步、隧道重连、同步结论）。
  - **远端 Server 日志**：远端 `~/.dsh/remote-server.log` 的尾部，头部显示日志文件路径、运行状态与 PID、最后写入时间，正文等宽可滚，支持「刷新」与「自动滚动到底部」（往上翻时自动停止跟随，翻回底部自动恢复）。空态按原因区分：没选主机 / 正在读取 / 文件为空。
- **插件同步不再卡在 55% 一动不动**：宿主每秒补报一次进度（`elapsedMs`），进度条右侧显示「已用 42 秒」，插件逐个安装时显示 `(1/2) 正在安装 <包名>` 与秒数，用户能判断是在装还是卡死。
- **远端日志统一带时间戳**：拉起 `dsh web` 的 stdout 走一个逐行过滤器（优先隔离运行时的 node，退回 GNU awk，再退回 perl；三者都没有时退回原来的 `>>` 直写），每行形如 `[2026-12-09 00:42:10] [INFO] …`；每次拉起先写一行 `[SYNC] 拉起远端 dsh web（端口 …）` 分隔标记，重启前后一眼可分。宿主侧同步 / 进度日志同样加 `[时间] [级别]` 前缀，并对重复文案去重（等日志时每 250ms 一次的进度不再刷屏）。
- 新增 `logsWithInfo()`（bootstrapper / service / `host.action('logs')`）与 wire 字段 `RemoteServerActionResult.logInfo`；`RemoteServerStatusView.elapsedMs` 供进度条显示秒数。
- 测试：全量 1401 例通过；新增 `state-log.test.ts` 9 例（过滤器命令、行解析、时间戳往返）、`progress.test.ts` 补步骤计时与耗时合并 2 例、`global-status-logic.test.ts` 补带目标跳转 3 例、`bootstrapper.test.ts` 补 `logsWithInfo` 2 例。

### 「插件」页新增「本地」视图（本机插件 + 自动同步）

- **左栏改为「本地」+ 分隔线 + 远程主机**：顶部「本地」是本机已装插件，下面是按主机去重的远程主机列表（同主机的多个工作区合并为一行、显示数量角标）。选中「本地」时右侧展示本机插件，每行两个开关：
  - **只列第三方插件**：`@deepseek-ai/*` 内置系统组件（120+ 个 `dsh-client-ui-*` / `dsh-plugin-*` 等）全部过滤掉，与 DSH 原生「已安装插件」列表口径一致；判定函数 `isSystemPlugin()` 与远端同步的过滤规则同源。宿主若将来给出 `isBuiltin` 字段则一并按它判。
  - **行布局不再被截断**：名称/描述容器 `flex: 1 1 0; min-width: 0`（长包名只在自己这半边换行、描述最多两行省略），右侧操作区 `flex-shrink: 0; white-space: nowrap`，两个开关始终完整显示在视口内。
  - **本地启用**：走宿主 `pluginManager.setPluginEnabled`，写 profile 补丁并热重载，整个 profile（所有窗口、所有会话）生效；只读行（`readOnlyReason`）开关禁用并给出原因。
  - **自动同步**：映射全局 `defaultExcludeSyncPlugins`（开 = 不在排除名单里）。内置 `@deepseek-ai/*` 与本机路径包不在远端同步候选内（`syncable: false`），开关禁用。
- **新增 gateway 方法** `localPlugins` / `setLocalPluginEnabled`（`src/local-plugins.ts` + wire 契约 + zod schema）。数据源与宿主「插件」页同一份 `pluginManager.listPlugins()`；宿主缺席时返回 `available: false`，界面引导用户去宿主插件页，不弹红条。`LocalPluginsView` 额外回传整份 `excluded` 名单 —— 保存时用整份重写，避免「未装在本机的排除项」被悄悄丢掉。
- **全局配置页删除「新主机默认同步清单」卡片**及 `settings.defaultExclude*` 全部文案：清单改由「本地」页每个插件的「自动同步」开关维护，比手工输入包名直观。
- **远程主机视图去掉药丸按钮**，每行只留一个同步开关；工具栏保留「全选 / 全不选 / 跟随本地默认 / 立即同步插件 / 刷新」，「跟随本地默认」按本地自动同步集合显式写出（不再传 `null`）。
- 新增文案：`plugins.local*` / `plugins.notSyncable` / `plugins.followLocal`；删除 `plugins.addGlobalExclude` / `plugins.inGlobalExclude` / `plugins.globalExcludeShadowed` / `plugins.section.syncHintCustom` / `plugins.followDefault`。
- 测试：全量 1385 例通过（`locale.test.ts` 校验中英键集一致、`plugin-view.test.ts` 25 例、`gateway.test.ts` 75 例、新增 `local-plugins.test.ts` 17 例）。

### 「插件」页改为按主机管理（重构）

- **插件是主机级的，不再按工作区展示**：一台远程主机只跑一个远端 DSH 进程、只装一份插件，所以左侧列表由「工作区」改为「远程主机」（规范化 `user@host:port`），同主机的多个工作区合并为一行并显示数量角标，悬停可看全部工作区标题。`RemotePluginsView` 随之调整：去掉 `localPath` / `disabledPlugins`，新增 `hostLabel` / `workspaces`。
- **gateway op `plugin-tools` 参数收窄为 `{ hostKey }`**（原为 `{ hostKey, localPath }`），`manifest.ts` 的 zod schema 同步收紧；`RemoteServerHost.pluginTools(hostKey)` 不再按工作区查绑定，白名单取该主机任意一个 Server 工作区的配置（写回时本来就按主机一次性写回所有绑定，正常情况下必然一致）。
- **移除工作区级插件开关界面**：`disabledPlugins` 的存储与 `selectOffloadTools` 过滤逻辑保留（向后兼容、供高级用法），但「插件」页不再提供逐工作区开关。原因：插件在远端进程启动时就已注册，按工作区屏蔽只能做到「本地不转发这些工具」，用户看到的是「工具莫名消失」；开关只在主机维度提供更符合实际模型。未归因工具（`unknown` 组）恒启用。
- **新增「跟随默认清单」**：主机自定义过白名单后可一键恢复为「全量减全局默认排除」，对应 `sync-plugins-config` 传 `null`。
- 文案调整：全局配置页区块更名为「新主机默认同步清单」（`settings.defaultExclude*`），并说明它只对未自定义清单的主机生效；插件页新增 `plugins.hostWorkspaces` / `plugins.followDefault`，删去 `plugins.section.enable*` / `plugins.section.unknown*`。
- 测试：全量 1364 例通过（`locale.test.ts` 校验中英键集一致、`plugin-view.test.ts`、`plugin-selection.test.ts`、`gateway.test.ts` 均未回退）。

### 全局「默认不同步插件」配置（新增）

- `Prefs` 新增 `defaultExcludeSyncPlugins`：首次未设置时预填 `plugin-catalog.ts` 的纯本地/UI 插件名单（含 `dsh-progress-rules`、`dsh-turn-rewind` 等）；显式 `[]` 表示「什么都不排除、回到老的全量同步」，与「缺字段」严格区分；损坏的 prefs.json 整体回退默认。
- 三层白名单联动：`effectiveSyncPlugins(config, defaults, available)` 统一三个消费点的语义——主机**未保存**显式 `syncPlugins` 时，前端展示与「立即同步插件」都按「全量减去全局默认排除」执行；一旦主机定制过 `syncPlugins`，则以主机白名单为准，全局排除不再参与。`host.ts` 的 `pluginSyncFor` / `pluginTools` 已改用该纯函数，`RemotePluginsView` 新增 `effectiveSyncPlugins` / `defaultExcludeSyncPlugins` 供界面显示真正勾选的那份。
- 全局配置页新增「默认不同步插件」区块（列表 + 手动添加 / 移除 + 恢复默认），插件页每个插件行新增「加入 / 移出全局排除」快捷按钮；主机已自定义白名单时按钮 tooltip 说明全局排除不生效。新增 gateway op `setDefaultExcludeSyncPlugins`（`plugins: null` = 恢复默认）。
- 测试：`prefs.test.ts`(6)、`config.test.ts` +7、`plugin-view.test.ts` +1、`gateway.test.ts` +1。

### 远端 DSH Server 模式（新增，默认关闭，老工作区行为完全不变）

- 新增第三种工作区连接模式：创建远程工作区时可选「远端 DSH Server（完整代理）」或「远端 DSH Server（仅工具卸载）」。绑定里新增可选字段 `server`（`{ enabled, submode, remotePort?, localPort?, token?, autoSyncPlugins?, proxy?, installCommand?, workspaceSource?, dshBin? }`）；**没有该字段的旧绑定一律按原来的轻量 SSH（agentless）模式处理**，映射表与占位目录 meta 的旧格式不被改写（`src/remote-server/config.ts`、`src/workspace/bindings.ts`）。
- 单主机多工作区复用：同一台机器（按规范化的 `user@host:port` 识别）全局只运行一个远端 `dsh web` 进程，该主机下的所有工作区共享同一份 `remotePort` / `localPort` / `token`；新建同主机工作区时直接继承已有端口，不再重复引导（`groupServerBindings`、`sharedServerPorts`）。
- 远端引导器 `RemoteServerBootstrapper`：**自带一套完全隔离的 Node + npm + pnpm 运行时**，固定在远端 `$HOME/.dsh/dsh-workspace/` 下（`node/` 放 Node 官方 linux-x64 / linux-arm64 发行版，`npm/` 作 `NPM_CONFIG_PREFIX`，`.npm-cache/` 作 `NPM_CONFIG_CACHE`，`pnpm/` 作 `PNPM_HOME`），不再探测或依赖远端系统 / Conda / nvm 里的默认 `node`；按 `uname -m` 自动选架构，从 `https://nodejs.org/dist/latest-v24.x/` 下载到临时目录解压后原子 `mv` 到 `node/`（中断只留 tmp 垃圾，不会出现半截 `node/`），再用隔离 npm 装 pnpm；运行时缺失或版本低于 24.9.0 时自动重装；`dsh` 固定装在隔离 prefix（`npm/bin/dsh`），安装 dsh、同步插件、拉起 `dsh web` 全部注入隔离 PATH 与 `NPM_CONFIG_*` / `PNPM_HOME`，但**不修改远端 `~/.bashrc` / `~/.profile`，也不影响普通 SSH 终端与 agent bash 的 PATH**；代理只内联在下载 Node、`npm install`、`dsh plugin add` 上，守护进程显式 `NO_PROXY=127.0.0.1,localhost`；可选同步本地 web profile 的插件清单（排除本插件与 `@deepseek-ai/*` 内置 bundle，剔除 `link:` / `file:` 本地路径）；用 `flock`（无则降级 `mkdir` 原子目录锁）串行化并发引导；读 `~/.dsh/remote-server.json` 并用 `kill -0` + `ps -o stat=`（排除 `STAT=Z` 僵尸）+ 端口探活判断复用；`setsid nohup dsh web --no-open --host 127.0.0.1 --port <free>` 拉起，轮询日志正则提取实际端口与 `?token=`（30s 超时，失败把最后 30 行抛给前端）（`src/remote-server/bootstrapper.ts`、`runtime.ts`、`state.ts`、`shell.ts`）。
- 远端命令通道改为 `bash -s` + heredoc（经 stdin 传入脚本）而不是 `bash -c '<script>'`：单引号包裹会让 `$HOME` 与嵌套引号原样保留、不展开，`cat '$HOME/x'` 在远端就是字面量路径必然失败；现在远端能按正常规则展开（`src/remote-server/shell.ts`）。
- 高可用隧道管理器 `TunnelManager`：复用现有 SSH 主机配置（密码 / 私钥 / Agent / ProxyJump / 非标端口），本地 `127.0.0.1:0` 动态分配端口 → 远端 `127.0.0.1:<remotePort>`；**懒加载**（进入工作区才连接）；断线自愈并**保持原 localPort**（浏览器 cookie 绑定 authority，换端口等于重新登录）；插件卸载 / DSH 退出时销毁全部监听与活动连接，杜绝 Windows 孤儿进程（`src/remote-server/tunnel-manager.ts`）。
- 协议级反向代理：`/_dsh_remote/<hostKey>/*` 的 HTTP（含 SSE 流式）与 WebSocket 升级转发，重写 `Host` / `Origin` 为 `http://127.0.0.1:<remotePort>` 并注入远端 token（`src/remote-server/proxy.ts`）。注意：远端 DSH 前端使用绝对路径与按 authority 绑定的 SameSite cookie，整站前缀代理不可行，因此 full-proxy 的入口是「新标签页打开 `http://127.0.0.1:<localPort>/?token=…`」，代理只服务诊断与工具端点。
- tool-offload：本地会话通过 SSH 隧道从远端拉取工具 Schema（`/_dshws_tools/list`）并注册同名工具，执行转发到远端（`/_dshws_tools/call`）；底座工具（read / write / edit / bash / glob / grep …）**永不**被接管，仍走本插件自己的远程通道；端点要求 loopback + Bearer 令牌（`src/remote-server/offload.ts`、`offload-route.ts`）。
- 远端安装本插件：默认「本地 `npm pack` → SFTP 上传 → `dsh plugin --profile web add <tgz>`」（内网 GPU 节点无需访问 npm registry），也支持 git / npm 来源；远端 profile 已有本插件时跳过（`src/remote-server/workspace-install.ts`、`host.ts`）。
- 前端：添加远程工作区弹窗新增「连接模式」三选一 + 「自动同步本地插件」勾选 + 高级选项（代理 / 安装命令 / 安装来源）；工作区页新增「远端服务」分区，展示状态（未连接 / 初始化远端中… / 已连接 (localPort → remotePort) / 重连中 / 错误）与运维操作（连接、重启远端 Server、查看远端日志、立即同步插件、断开隧道、新标签页打开）（`src/client/page/RemoteServerPane.tsx`、`AddWorkspaceFlow.tsx`）。
- 初始化进度条：状态结构新增 `progress`（0–100）/ `stage`（阶段标识）/ `detail`（当前命令或最近一行日志）。阶段固定为 10% 检查 SSH 与 ~/.dsh/dsh-workspace 隔离运行时、30% 安装或校验远端 dsh、45% 安装本插件、55% 同步插件、80% 拉起 `dsh web` 守护进程、95% 建隧道、100% 就绪；同一主机已有健康实例时走**快路径**直接跳到 80% 并进隧道，不重复安装。进度只增不减（乱序上报不会让进度条回退），隧道断线自愈时回到 95%、恢复后回到 100%。前端在工作区页顶部渲染醒目状态条、在「远端服务」卡片内渲染内联进度条（百分比 + 阶段名 + 实时命令 + 失败阶段 + 最后 30 行日志 + 重试），引导失败时进度条切错误态（`src/remote-server/progress.ts`、`bootstrapper.ts`、`service.ts`、`src/client/page/RemoteServerProgress.tsx`）。
- 工作区「属性」弹窗：工作区页右上角「更多」菜单新增「属性」，只读展示名称、远端 / 本地路径（均可一键复制）、SSH 主机、连接模式（本地 / 轻量远程 SSH / 完整代理 / 仅工具卸载）、连接状态、`127.0.0.1:<localPort> → 127.0.0.1:<remotePort>` 端口映射、同主机共用实例数、已配置的同步插件清单与安装代理，并提供「修改连接模式」「打开远端服务面板」「在新标签页打开远端 DSH」入口；多个工作区时可在弹窗内切换（`src/client/page/WorkspacePropertiesModal.tsx`）。
- 新增配置项：`remoteServerProxy`（安装用代理，默认空）、`remoteServerLaunchTimeoutSeconds`（引导等待上限，默认 60s）。
- 创建 Server 模式工作区时**弹窗不再静默关闭**：确认创建后留在弹窗内切到「正在准备远端环境」步骤，就地渲染进度条（百分比 + 阶段 + 实时命令 + 失败阶段 + 最后 30 行日志 + 重试），底部「后台运行」可随时关窗去忙别的，「在新标签页打开」在 100% 就绪后高亮（已有实例走快路径时同样直接到就绪）；`createRemoteWorkspace` 返回值新增 `hostKey`，网关新增 `remoteServer` 的 `warm` op —— 只点火不等结果，引导在宿主端后台继续，弹窗靠 1 秒一次的 `status` 轮询刷新，不必阻塞创建流程。
- 远端安装代理改为**一等可编辑配置**：新增 `remoteServer` 的 `proxy` op，按 hostKey 一次写回该主机下所有 Server 模式工作区（代理是主机级设置，同主机共享一个远端进程），空串表示清除；状态视图新增 `proxy` 字段（含未懒加载的 idle 主机）。「远程工作区 → 远端服务」的主机卡片新增「远端安装代理（可选）」输入框与保存 / 清除按钮（带当前生效值展示），「添加工作区」弹窗选择 Server 模式时把代理输入框从「高级选项」提到主表单，并在打开弹窗 / 切换主机时从该主机已存的 Server 工作区回填；两处文案都明确「只给远端下载 Node / 装 dsh / 装插件用，不写远端 dotfile，与主机 SSH 出站代理无关」。
- 全局状态条：注册到宿主的 `shell.overlay` 插槽，当有 Server 工作区处于初始化 / 建隧道 / 重连 / 出错、**且当前不在「远程工作区」页面**时，在顶部浮出一条精简进度（可「×」暂时隐藏，「查看详情」直接切到「远程工作区 → 远端服务」）；全部 ready / idle 时自动消失。页面自己顶部已有醒目进度条时全局条自动避让，不重复打扰（`src/client/page/GlobalServerStatus.tsx`、`global-status-logic.ts`、`panel-presence.ts`）。
- 测试：新增 `src/remote-server/*.test.ts`（引导器与日志解析 / 僵尸进程判定 / Windows 路径过滤、隧道分配与自愈回收、代理头与 token 重写、offload Schema 发现与调用转发、服务编排与单主机复用、进度模型），并补充 `bindings.test.ts` 的 serverMode 向后兼容与主机级去重用例；另加 `global-status-logic.test.ts`（全局条判定、页面在场标记、分区跳转订阅）与 `gateway.test.ts` 的 `warm` / `hostKey` 用例。
- 修复：远端插件同步时报 `spawn pnpm ENOENT`。pnpm 被装进 `$HOME/.dsh/dsh-workspace/pnpm/bin/pnpm`，但隔离运行时的 `PATH` 只带了 `pnpm/` 根目录，`dsh plugin add` 内部是 `spawn('pnpm')`（只认 PATH），于是找不到可执行文件。现在 `PATH` 前置 `pnpm/bin` 与 `pnpm/` 两者，`runtimeProbeCommand()` 也先注入同一份 `PATH` 再跑 `pnpm --version` 校验（避免「文件存在但跑不起来」被误判为就绪）（`src/remote-server/runtime.ts`）。
- 修复：插件同步把包名裸传给 npm，导致未发布到 registry 的插件（如 `github:` 来源）404。现在读本地 web profile 时**保留完整安装 spec**（`dsh-code-index@^0.14.1`、`dsh-code-graph-plugin@github:hoyyang/dsh-code-graph`、`@scope/name@git+https://…`），只跳过指向本机盘符的 `link:` / `file:` 路径（`link:` 一律视为本机绝对路径；`file:` 仅跳过盘符 / 反斜杠 / 绝对路径，相对路径保留），并在步骤日志里明确列出被跳过的插件名；scoped 包名不会被剥掉 `@scope/` 前缀（`src/remote-server/plugin-sync.ts`）。
- 修复：插件同步改为**逐个安装**并逐包容错。原先 `dsh plugin add a b c` 是一条 pnpm 事务，任何一个包解析失败整条命令失败，其余正常插件全部装不上。现在逐包执行、记录成功数与每个失败包的末行原因，同步完成后若远端守护进程在跑则自动重启使其加载新插件；「立即同步插件」走 `skipReuse` 强制真正执行同步（否则健康实例会命中快路径把同步整段跳过），结果经 `remoteServer` 的 `action` 返回 `plugins: { installed, failed[], skipped[] }`，前端在通知里逐条列出失败包（`bootstrapper.ts`、`service.ts`、`host.ts`、`gateway.ts`、`src/wire/remote-server.ts`、`src/client/page/RemoteServerPane.tsx`）。
- 新增：**一键同步本地登录 / 模型配置与自动挂载目标工作区**，消除打开远端页面时的「开始使用（登录 / API Key）」与「无法创建默认工作区」两个弹窗（新增 `src/remote-server/profile-sync.ts`）：
  - 登录凭据：读本机 `~/.dsh/.credentials.yaml`（DSH 自身的明文库，无需解密），按 `records` / `refs` 段与远端**合并**后写入远端同名文件 —— 同名以本地为准（本地 key 更新），远端独有项保留。对外只暴露 `summarizeCredentials()` 的名字列表与字节数，**任何日志、报告、前端提示里都不出现密钥值**。
  - 模型配置：读本机 `~/.dsh/profiles/web/cordis.patch.yml`，按 patch 条目的 `id` 合并（`llm-pi-ai` 的 provider / baseURL / models、`agent-default-model` 的默认模型等），同名以本地为准、远端独有 id 保留。
  - 工作区注册：把本次远程目录（同主机多工作区时是**全部**目录）写进远端 `~/.dsh/storages/workspace.json`，同时置 `global.initialized = true`、补 `workspaceIds`、把 `defaultWorkspaceId` 指向默认目录，并清掉上次中断遗留的 `pendingMutation`。远端已有工作区、归档 / 置顶集合原样保留；同路径已注册时复用 id 只刷新 `updatedAt`（幂等）。
  - 时序：两者都在**拉起守护进程之前**完成 —— 远端启动时只读一次 `~/.dsh`，晚写要等下次重启才生效。复用快路径上也照样同步；若注册表内容真的变了，会先停掉旧进程再重启（这是唯一允许在快路径上重启的场景）。
  - 全局记忆（可选，默认关）：按条目 `id` 并集合并 `workspaces/memory/global.json` 与 `settings.json`；项目记忆绑定本机工作区 uuid，不同步。
  - 新配置项（绑定级，均可在「添加工作区」弹窗勾选）：`autoSyncProfile`（默认 true）、`autoRegisterWorkspace`（默认 true）、`syncMemory`（默认 false）；新增进度阶段 `sync-profile`（62%）与 `register-workspace`（70%），中英文案与 `WireServerStage` 同步补齐。
- 修复：**「添加工作区」弹窗选项变多后被截断**。宿主 `Modal` 的 `.dialog` 是 `flex column + overflow: hidden`，`.body` 本身不滚动，模式下拉 + 四组勾选说明 + 代理 + 高级选项叠起来就超出 `max-height` 被直接裁掉。改为「固定标题 + 正文 `overflow-y: auto` + 固定底栏」（`contentClassName="dshws-picker-content"`，与 `HostForm` 同一套做法，并留一条兜底规则防止宿主改名）；文件浏览器高度改用 `clamp(220px, calc(100dvh - 330px), 400px)`，矮窗口下不再被压成一条缝。
- 修复：**`tool-offload` 模式不再把本机凭据与工作区推到远端**。该子模式不打开远端 Web 页面（对话与模型请求都在本地），远端只跑插件工具、经 `/_dshws_tools/*` 的 Bearer 令牌鉴权，用不到浏览器登录态；原先却照样同步 `.credentials.yaml` 并注册工作区，等于把本机密钥扩散到内网 GPU 节点。判定抽成 `shouldSyncProfile` / `shouldRegisterWorkspace`（`src/remote-server/config.ts`），`autoSyncPlugins` 在 offload 下仍然保留（远端要跑 code-index / code-graph 才有可转发的工具）。
- 修复：**`tool-offload` 下远端插件工具扫描的是错误目录**。远端端点调用 `definition.execute(args, { signal })` 时没有 cwd，而 `dsh-code-index` 的 `resolveRoot` 读 `agent.session.header.cwd ?? session.header.cwd ?? exec.cwd`、`dsh-code-graph` 缺省 `repo_path` 时同样按会话 cwd 推断 —— 三者都缺失时落到远端守护进程的 `process.cwd()`（通常是 `$HOME`），于是「工具调通了，但索引的是错的仓库」。现在 `/_dshws_tools/call` 接受 `cwd` 并注入到三处（`remoteExec()`），本地按 `binding.execPath ?? binding.remotePath` 传远端真实目录，远端侧 `normalizeRemoteCwd()` 再剥掉 `user@host:/path` 形式的主机前缀、折叠 `//` 与 `..`、拒绝相对路径与 Windows 盘符。
- 改进：**首轮对话即可用上远端工具**。工具清单按 hostKey 缓存，缓存命中时 `registerOffloadTools` 走**同步**注册路径（不再等一次网络往返），用户打开工作区后立刻发的第一条消息也能看到 `code_context` / `codegraph` 等工具；未命中时仍走异步拉取。`registerOffloadTools` 返回值从裸 disposer 改为 `{ names, ready, dispose }` —— `names` 同步可用（此前日志里永远是 `offload(pending)`），`ready` 供测试与调用方等待最终结果。
- 测试：新增 `src/remote-server/config.test.ts`（10 条：同步开关在三种模式下的判定、`normalizeServerConfig` 向后兼容、`hostKeyOf` 规范化、`looksLikeWindowsPath`）、`src/client/workspace/mode-options.test.ts`（7 条：选项显隐与「隐藏项显式提交为 false」）、`proxy-and-offload.test.ts` 新增 12 条（cwd 三处注入、不带 cwd 时不伪造 session、路径规范化各分支、同步注册、dispose 幂等与异步竞态、函数式 cwd 跟随绑定更新、`ready` 解析与失败降级）。
- 修复：**「正在准备远端环境」弹窗在 tool-offload 下给出错误操作**。原先 100% 后统一显示「在新标签页打开」，但该模式不访问远端 Web 页面、也没同步登录凭据，点开只会撞上「开始使用」。完成态交互抽成纯函数 `prepCompletion(mode, ready, hasUrl)`（`src/client/workspace/prep-completion.ts`）：full-proxy 保留「在新标签页打开」；tool-offload 改为提示「远端工具节点已就绪，可直接在当前窗口的左侧工作区中使用」+ 主按钮「进入工作区」（`report('picked', localPath)` 让宿主在当前窗口激活刚建好的工作区，不再 `window.open`）；full-proxy 就绪但拿不到 url 时也退化为「进入工作区」，不显示点了没反应的按钮。`prep` state 记录创建时的 mode，避免弹窗期间模式变动导致错配。新增 `prep-completion.test.ts`（8 条）。
- 修复：**tool-offload 下远端同名工具被本机插件遮蔽，调用根本没转发到远端**。实机表现：在 `/root/test` 工作区调用 `code_index` / `cbm_arch`，实际执行的是 Windows 本机的同名插件（报 `no git repository found from E:\root\test`，`cbm` 只返回本机项目）。根因有三层：① `registerOffloadTools` 的 `mount()` 把 `registry.register()` 包在 `try/catch` 里，失败只记一条「已跳过」，重名冲突被静默吞掉；② `index.ts` 的快路径用 `peek(hostKey).offloadToken ?? ''` 拼 transport，令牌为空时远端一律 401，工具「看着注册了」却调不通，而用户看到的是本机工具在跑；③ 注册成功 ≠ 生效，没有任何回查确认该会话解析到的确实是远端版本。
  - `offload.ts`：`OffloadRegistration` 新增 `skipped: Array<{ name, reason }>`；注册失败不再静默，日志明确写「本会话仍用本地同名工具」；新增 `scope` 选项，注册后通过 `registry.get(name, scope)` 回查，若解析到的不是刚注册的定义则列入 `skipped` 并告警「注册后仍被同名工具遮蔽」。
  - `index.ts`：快路径改为仅在 `offloadToken` 非空时启用，否则退回异步 `ensure` 重新取令牌；两条路径都把 `agent` 作为 `scope` 传入并上报 `skipped`；`mountOffloadTools` 增加 `agent` 参数。
  - 作用域机制已用真实 cordis + dsh-tools + dsh-scope 探针验证：`createScope(ctx, agent)` 让 agent 的 `ctx` 带 scope tag，其 `tools.register` 落在 own 层，`view(scope)` 中 own 最后写入覆盖 inherited —— 该会话解析到远端工具，global 层与本机工具完全不受影响，`dispose` 后完整恢复。
- 测试：`proxy-and-offload.test.ts` 新增 15 条（3 条用真实 cordis/dsh-tools/dsh-scope 复现「global 已注册 code_index → agent 作用域遮蔽 → 本机会话仍用本机工具 → dispose 恢复」全链路；3 条 `scope` 回查；9 条 `skipped` 与令牌守卫），共 34 条。
- 修复：**远端装不上 dsh-workspace，导致 `/_dshws_tools` 端点始终 404**。这是上一轮「工具被本机遮蔽」在实机上的真正源头 —— 遮蔽逻辑本身没问题，是远端根本没有这个插件在跑。实机（`10.7.30.150:32093`）逐层定位出三个串联故障：
  - **`ERR_PNPM_UNEXPECTED_STORE`**：profile 的 `node_modules` 由隔离运行时的 store（`~/.dsh/dsh-workspace/pnpm/store/v11`）安装，而 `pnpm add` 默认去找 XDG 的 `~/.local/share/pnpm/store/v11`，两者不一致时 pnpm 直接拒绝执行。实测 `npm_config_store_dir` 环境变量与 `.npmrc` 的 `store-dir` **都无效**，只有 CLI 参数 `--config.store-dir=` 生效，故新增 `pnpmStoreArgs()` 走参数而非环境变量。
  - **`ERR_PNPM_IGNORED_BUILDS`**：pnpm 12 默认拒绝执行依赖的 install 脚本，并以该错误让整条命令失败 —— 包其实已经装好，却报失败。`ssh2` 的 `cpu-features` 原生绑定需要编译，故新增 `PNPM_ALLOWED_BUILDS = ['ssh2', 'cpu-features']` 与 `pnpmBuildArgs()`，两处安装命令统一走 `pnpmPluginArgs()`。
  - **装好但没加载**：`dsh plugin add` 只写 `dependencies`，**不会**把新包加进 `dsh.profile.bundles`，而 profile 只加载 bundles 里列出的包 —— 于是插件装好、进程重启，端点依然 404。DSH 自己在 `dsh-plugin-manager` 的 `reconcile()` 里做这件事，但 `dsh plugin add` 走 pnpm 直通绕过了它。新增 `registerBundleCommand()`：用 node 读改写 profile 的 `package.json`（幂等，已在列表则不动），安装成功后自动执行。
  - 另外两处配套修复：`installWorkspace` 改为返回 `boolean`（是否本次真装了），引导器据此在「新装 + 已有存活进程」时主动 `stop()`，否则复用的旧进程里没有插件；插件逐个安装的超时从 `INSTALL_TIMEOUT_MS`（10 分钟）改为 `PLUGIN_INSTALL_TIMEOUT_MS`（120 秒），「立即同步插件」按钮不再卡十分钟。
  - 测试：新增 `src/remote-server/runtime.test.ts`（8 条）与 `src/remote-server/workspace-install.test.ts`（7 条，含包名注入转义、幂等、不硬编码 `/root`、不依赖 jq）。
- 修复：**`tool-offload` 下 `code_index` / `code_search` 报 `tool "code_index" returned invalid output: "value" must be an object`**。远端执行其实成功了，是本地注册时把 `output.schema` 写死成 `{ type: 'object' }`，而宿主 `dsh-tools` 会用这份 schema 校验工具返回值：`dsh-code-index` 的 `code_index` 返回多行字符串（`{ type: 'string' }`）、`code_search` 返回命中数组（`{ type: 'array' }`），于是被判非法；`cbm_arch` 恰好返回对象才侥幸通过。现在改为**沿用远端声明的 `output.schema`**（深拷贝，多个会话互不共享），远端没给或给了宿主不支持的子集（如 `$ref` / `format`）时退化为 `{}` —— 宿主对空 schema 只要求「无损 JSON」，不会再误判任何返回值（`src/remote-server/offload.ts`）。
- 改进：**远端错误原样透传**。`/_dshws_tools/call` 的 `error` 现在除 `message` / `code` 外还带 `name` 与 `stack`，本地据此还原同名错误（例如 `IndexBusyError`）并保留远端栈帧，调用方可以按错误类型分支，而不是永远只看到 `OffloadError`（`src/remote-server/offload.ts`、`offload-route.ts`）。
- 测试：`proxy-and-offload.test.ts` 新增 8 条（字符串 / 数组 / 对象输出 schema 沿用、缺省与不支持子集退化为 `{}`、schema 深拷贝、远端错误 `name` / `stack` 透传、无 `name` 时保持 `OffloadError` 身份），共 42 条。
- 构建：`scripts/` 纳入版本库（此前被 `.gitignore` 忽略，导致 clone 后 `pnpm run build` 缺脚本），`build` / `bundle` 改为 `pnpm run build:monaco` / `build:viewers` / `build:mobile` 串行调用；移除已不存在的 `check:host` / `verify:viewers` / `pack:dev` / `release` 脚本。
- 修复：编辑器静态资源缺失时的报错不再误导。`editorAsset` 先用 `existsSync` 判断，缺 `lib/assets` 时明确提示「请先执行 `pnpm run build:monaco`」，而不是被 guard 改写成「路径不存在（可能已被删除或移动）」（`src/gateway.ts`）。
- 新增：**主机级「按需同步插件白名单」**。绑定 `server` 新增可选 `syncPlugins`（`undefined` = 全量，与老配置完全一致；`[]` = 一个都不同步；数组 = 只同步这些）。`pluginSyncFor` 把它作为 `only` 传给插件同步源，`collectPluginSpecs` 在枚举阶段就跳过白名单外的包 —— 不再每次把本地 web profile 的插件全量推到远端。主机级设置：一次写回该主机下所有 Server 模式工作区（`remoteServer` 新增 `sync-plugins-config` op，`plugins: null` 表示恢复全量）。白名单语义的纯函数集中在 `src/remote-server/config.ts`（`pluginListOf` / `pluginInWhitelist` / `filterByWhitelist` / `pluginEnabled`），上限 200 项、trim 去空去重、非字符串忽略。
- 新增：**工作区级「插件启用开关」（无需重启远端 Server）**。绑定 `server` 新增可选 `disabledPlugins`；本地 `offload.ts` 的 `selectOffloadTools` 新增 `disabledPlugins` 过滤，`mountOffloadTools` 两条注册路径都按 `disabledPluginSet(binding.server)` 只注册该工作区已启用插件的工具。开关**纯本地生效**：远端进程完全不知道谁被禁用，所以切换即时生效、不重启、也不影响同主机其它工作区。空禁用列表不写回绑定文件（保持文件干净），而 `syncPlugins: []` 必须写回（否则语义反转）。
- 新增：**远端工具携带插件归属**。`/_dshws_tools/list` 的每项新增可选 `pluginName`（注册该工具的插件包名）。DSH 内核的 `ToolDefinition` 不记录注册者，故新增 `src/remote-server/tool-owner.ts`：利用 cordis 的 traceable shadow ctx，在 `register()` 调用瞬间读 `this.ctx.fiber.name` 拿到调用方插件名（已用探针验证，无需私有符号 hack）；补丁幂等、`dispose()` 完整还原原型上的 `register`、注册异常绝不吞。归因失败一律 `UNKNOWN_PLUGIN`，**并且未归因的工具永远保留**（归因失败不能变成工具消失）。`primeOwnerIndex` 明确不做猜测。
- 新增：**「插件」标签页**（工作区页顶部标签栏，与「记忆」并排）。左侧按工作区切换，右侧分两块：上半部分「同步到该主机的插件」逐项开关 + 全选/全不选（写 `sync-plugins-config`），下半部分「本工作区启用的插件」按插件聚合的卡片开关（写 `workspace-plugins`），并单独展示「未归因工具」且不可关闭；顶部提供「立即同步插件」「刷新」。远端不可达时展示「未连接」提示而不是错误红条（`src/client/page/PluginsPane.tsx`、`src/client/workspace/plugin-view.ts`）。展示逻辑抽成纯函数（`whitelistState` / `togglePlugin` / `toggleDisabled` / `splitGroups`），其中 `togglePlugin` 专门处理「从未设置白名单开始取消一项」不能变成「只勾那一项」的语义陷阱。
- 新增：`remoteServer` 的三个新 op —— `sync-plugins-config`（主机级白名单）、`workspace-plugins`（工作区级禁用）、`plugin-tools`（插件页数据：候选清单 + 远端工具按插件聚合 + 本工作区禁用项）。`RemoteWorkspaceServerView` 补 `hostKey`，前端据此直接发请求而不必猜主机 key。
- 新增：`src/remote-server/plugin-catalog.ts` 的「默认不建议同步」名单（本插件自身、`dsh-plugin`、`dsh-skill-hub`、`dsh-rewind-plugin`、`dsh-memory-context-lab`、`dsh-mnemon`、`billion-context`、`dsh-free-search`），仅用于界面提示，不改变实际同步行为。
- 测试：新增 `src/remote-server/plugin-selection.test.ts`（20 条：白名单 `undefined` / `[]` / 数组三态、序列化往返、禁用集合、offload 过滤、未归因工具保留、按插件分组）、`src/remote-server/tool-owner.test.ts`（11 条：归属记录、多插件隔离、无 fiber 归 unknown、`root` 归 unknown、快照只读、dispose 还原、补丁幂等、注册异常不吞）、`src/client/workspace/plugin-view.test.ts`（20 条：勾选状态推导、取消勾选语义、顺序稳定、unknown 拆分）。

## 0.14.0（2026-11-23）

- 新增：独立的手机 H5 页面 `/dsh-workspace/m/`（只能经「远程访问」反向代理打开，受登录 cookie 保护，本机直连返回 404）。不加载宿主 Web 外壳，自带 React 独立打包、按面板分片懒加载并预压缩 gzip，首屏入口 gzip 约 56KB（原外壳主包约 970KB 且未压缩）。手机访问首页时代理 302 跳到 H5；页面菜单「切换桌面版」写入 `dshws_desktop` cookie，30 天内不再跳转。
  - 首页：跨工作区的最近会话按活跃时间排序，本地缓存秒开、加载骨架屏（会话列表未到时不先按工作区乱排）；工作区筛选、「最近 / 按工作区」分组、搜索、新建会话、左滑置顶 / 归档；运行中 / 待审批 / 待回答标记。回到前台或连接重连时按需增量刷新，不再每次重连都全量重拉会话列表。
  - 会话详情：follow 快照 + 流式输出，断线重连按序号去重、断档补齐，上滑分页加载更早消息；思考过程、工具调用、上下文注入默认折叠，发出消息后立即显示「思考中」并计时；审批卡片；多题提问逐题作答（上一题 / 下一题 / 提交，支持单选、多选、自定义输入、跳过）；交付文件卡片点击在抽屉中打开；停止生成、切换模型、标题重命名。输入框自增高，可粘贴 / 选择图片与文件。
  - 底部抽屉（半屏 / 全屏）：文件、Git、SSH（带 Tab / Ctrl / Esc / 方向键快捷键条）、上下文（占比、token 用量、会话记忆、压缩上下文；装了 dsh-context 时显示分类占比）、浏览器（本机端口经 `/dsh-workspace/m/fwd/<端口>/` 转发：只连 127.0.0.1、拒绝 DSH 与代理自身端口、剥离 Cookie、响应加 CSP sandbox）。
  - 视觉参照 vigil-guard 规范：首页深色控制台风，会话页白底、输入区加阴影，图标为内联 lucide 线性图标。
- 修复：经代理在手机上打开时会话详情一片空白。窄屏下宿主会在布局最前面插入抽屉遮罩，旧的 H5 外壳样式按 `:first-child` / `:nth-child(2)` 定位左栏与主区，遮罩一插入主区就落进了 0 宽的列；现在改为相对 `[data-rightbar-col]` 定位（`src/client/lan/styles.ts`）。
- 修复：宿主 0.2.2-rc.5 起，右侧边栏标签右键菜单里插件注入的选项变成了无样式的浏览器原生按钮。宿主改用 `contextMenus.register` 声明菜单动作，菜单里不再有旧的 `[data-dockkit-tab-menu]` 容器，插件样式随之失效；现在宿主提供该服务时注册为宿主动作，由宿主渲染（老宿主仍走原插槽）。禁用项的悬浮原因提示因宿主菜单不支持 `title` 而不再显示（`src/client/tabs/`）。
- 修复：远程工作区会话不会自动注入项目的 AGENTS.md / CLAUDE.md（issue #16）。宿主指令加载器只读本机文件，而远程会话的 cwd 是本地占位目录。现在每步开始前（`agent/pre-step`，在加载器读取之前完成；会话创建时预热）经 SFTP 把远端「项目根 ~ 会话 cwd」各层的 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md` 镜像进占位目录对应层，并在项目根层放空的 `.git` 目录作为根标记（git 会忽略无效的 `.git` 目录）。远端项目根（含 `.git` 的目录）只在工作区根及其以下查找，位于工作区根之上时以工作区根为项目根（占位目录的父层可能是别的工作区或被折叠，无法可靠对应）。按远端 mtime + 大小缓存、同一会话 30 秒内不重复探测、单次最多等 3 秒（超时后台继续，下一步生效）、超过 1MB 跳过；任何错误只记日志不阻断会话。镜像清单记在 `.dsh-workspace.mirror.json`，只覆盖 / 删除登记过且未被改动的文件，用户自己放的同名文件不动（`src/workspace/instructions-mirror.ts`）。
- 修复：SFTP 根与 SSH 命令根不同的主机（如群晖 DSM：SFTP 把 `/volume1` 当作 `/`）上，经 SFTP 浏览添加的远程工作区绑定了 SFTP 视角路径，会话里 bash / glob / grep / git / 终端都报 `workdir not found`（issue #17）。现在按主机检测路径映射（比较 SFTP `realpath('.')` 与 SSH `cd ~ && pwd -P`，再用根目录列表核对；判定不了时按两者一致处理，与旧行为相同），绑定仍以 SFTP 视角 `remotePath` 为准（占位目录名、已有绑定不变），另登记可选的 SSH 视角 `execPath`：添加时 SFTP 校验后在 SSH 里探测，进不去则明确报错并列出尝试过的路径；旧绑定在会话接管时推算、自检并补写。Agent 提示词、bash 工作目录、glob / grep、git、作用域记忆的分支读取与终端起始目录使用 SSH 视角，read / write / edit / 上传经 SFTP 时自动换回；侧栏复制、文件名搜索的远端命令同样换算；交付卡片与 open_in_sidebar 交给侧栏前换回 SFTP 视角。添加工作区弹窗新增「绝对路径」手动输入（SFTP 或 SSH 写法均可，宿主归一化），检测到映射时提示「SFTP 的 / 对应 SSH 中的 /volume1」（`src/ssh/path-view.ts`）。

## 0.13.0（2026-11-09）

### 远程访问（局域网访问，新增，默认关闭）

- 远程工作区页新增「远程访问」页签：总开关与运行状态、访问地址（本机全部局域网 IPv4）+ 二维码；监听地址（默认 `0.0.0.0`）/ 端口（默认 `3088`，被占用时报错停止，不自动换端口）/ 协议（HTTP 默认，标红提示明文风险；HTTPS 用插件自签证书）；密码二选一：定时随机（6 位数字，周期 30 分钟 / 1 小时 / 1 天或自定义，显示、复制、立即刷新）或固定（只存 scrypt 哈希）；登录有效期 1 / 7 / 30 天；同一 IP 连续输错 5 次锁定 5 分钟；已登录设备列表（设备、IP、最后活跃），可单个 / 全部踢出（同时断开其 WebSocket）。DSH Desktop 未开启「允许在浏览器中打开」时给出提示与一键开启。
- 插件自起带密码门禁的反向代理，转发到本机 DSH Web 服务（含 /api、WebSocket、插件路由）。除登录页外所有路径都要求插件登录 cookie；代理以本机回环身份访问宿主（改写 Host / Origin、用宿主启动 token 换取宿主 cookie 并注入），手机端拿不到宿主 cookie；跨站请求（Origin 与 Host 不一致）直接拒绝。
- 刷新随机密码不影响已登录设备；配置只能在本机修改（经代理打开的页面只读、看不到当前密码）。启用状态持久化，DSH 启动时自动恢复；改密码 / 周期 / 有效期不重启服务。数据：`~/.dsh/workspaces/lan.json`（配置 + 设备，token 只存 sha256）、`lan.secret`（随机密码，Windows 下 DPAPI 加密）、`lan-cert.json`（自签证书）。
- 手机 H5 外壳（只在经代理访问且宽度 < 768px 时启用，可切到桌面版）：首页是工作区列表（本机 / 远程标记、最近会话、时间、运行中数量，按最近活跃排序，可搜索）→ 会话列表（新建会话，左滑重命名 / 归档；DSH 没有删除会话接口）→ 宿主原版会话页（隐藏左栏与会话顶部 tab，标题栏加「返回」「更多」，「更多」打开右侧栏）。三级页用 hash 记入浏览器历史，返回键 / 侧滑返回逐级回退，刷新停在当前会话。本机 Desktop 与本机浏览器不受影响。

### 远程工作区

- 修复：macOS / Linux 上远程工作区会话的每一次 bash 调用都报 `tool "bash" returned invalid output: "value" must match exactly one oneOf branch (matched 0)`（issue #14）。DSH 0.2.1-rc.2 起内置 bash 的前台结果要求 `cwd` 字段，插件接管时沿用内置 schema 却没返回它，命令在远端其实已执行、结果在宿主校验阶段被丢弃（模型往往会重试，写文件 / `nohup` 起服务等可能被执行两遍）。现在远程 bash 结果带上实际执行目录（远程路径），并按宿主声明的 schema 自适应：0.2.0 及更早的宿主（前台结果禁止多余字段、没有 `cwd`）不带，新旧宿主都能通过校验；本机没有内置 bash（Windows）时插件自有定义的 schema 同步补上 `cwd`。Windows 开发机上走的是插件自有定义，所以此前测不出来（`src/agent/register.ts`、`src/agent/remote-tools.ts`）。
- 修复：主机改地址（hostname / 用户名 / 端口）后，同一主机新建的远程工作区落在按新地址生成的占位根下，与原有工作区不再是祖先关系，「按工作区树」分组里挂不进原父工作区（issue #15）。现在占位根一经确定就跟随 hostId 沿用：该主机已有登记时，新工作区落在其最早创建的登记所在的占位根下，没有登记才按当前地址生成；不迁移、不改动任何已有目录与会话。代价是改地址后磁盘上的占位目录名仍是旧地址（只是锚点，不影响连接）。旧版本已经分叉成两个根的，之后新建的工作区统一落到最早的那个根（`src/workspace/bindings.ts`）。

## 0.12.4（2026-10-26）

### 兼容 DSH 0.2.1

- 修复：DSH 0.2.1 起宿主不再提供 `webRuntime` 服务（信任列表移到 `connection` 服务），插件此前把它当作 HTTP 路由的硬依赖，新内核下上传离线包、文件上传 / 下载、终端 WebSocket、编辑器资源与 HTML 预览路由全部没有挂载，宿主对这些请求一律回 405（「上传失败(HTTP405)」）。现在只等 `webServer`，信任列表每次请求从 `webRuntime` 或 `connection` 现取，都取不到时只放行本机回环。

### 作用域记忆（新增，默认关闭）

- 三层记忆：会话（固定 7 个分节：目标 / 约束与用户纠正 / 已定决策 / 进度 / 关键事实 / 已排除方案 / 待确认问题）、项目（按宿主登记的工作区，子目录会话归入最近的已登记祖先）、全局。本机与远程会话都生效，数据存本机 `~/.dsh/workspaces/memory/`。
- 注入走系统提示词片段（不进对话历史，文本稳定时命中提示词缓存）：全局 + 项目记忆即时生效；会话记忆只在新开 / 恢复 / 压缩后刷新，保证压缩后仍在。项目记忆可限定 git 分支（读不到分支时不注入）。子代理不注入。
- 后台总结：每 N 轮（默认 8；旧设置里的默认值 3 自动迁移为 8）用独立的模型调用整理会话记忆，并为项目 / 全局提出待选记忆。门槛从严：只自动记录工作流（编译 / 运行 / 发布等固定步骤）、依赖约束、用户要求与纠正、关键决策、任务目标与进度、反复用到的关键事实；每次最多新增 2 条会话记忆、1 条待选，会话记忆生效满 15 条后只合并 / 清理不再新增；对话被压缩后自动对照压缩摘要补漏；会话记忆 tab 可手动「重新整理」。模型默认沿用会话模型，可在设置里指定。
- 助手工具 `scoped_memory`（add / update / disable / list / search，无删除）：会话层直接写；项目 / 全局只生成待选记忆；搜索只限当前项目与全局。可在设置里关闭。
- 远程工作区页新增「记忆」页签：总开关与设置、全局 / 项目 / 会话树、单条新增 / 编辑 / 启用禁用 / 置顶 / 重要程度 / 删除 / 修改历史与回退、待审批（通过 / 拒绝 / 修改后通过 / 改层级 / 全部通过 / 全部拒绝）、最近删除（30 天可恢复）、关键词搜索、清理已不存在会话的记忆。
- 会话顶部新增「记忆」标签（启用时出现，带待审批数）：本会话的会话记忆、待选记忆、本项目记忆、全局记忆；会话条目可一键提升到项目 / 全局。分叉的会话继承父会话当时的会话记忆。
- 标签上的待审批数与「待审核」列只算当前会话所在工作区相关的条目（指向本项目的、本项目会话提出的全局候选；不属于任何项目的会话只算自己提出的），「全部通过 / 拒绝」也只作用于这一批。数字随切换会话、页面数据刷新即时更新（宿主不会自己重读标签文字，插件变化时主动触发一次插槽刷新），后台每 5 秒校准一次。

### 远程工作区

- 新增：主机配置「远程会话保留本机 shell」（默认关闭，在「添加 / 编辑主机」的「高级」里）。接管远程工作区时 `pwsh` / `powershell` / `cmd` 默认从工具清单里去掉；对某台主机打开后，该主机的远程会话保留它们，用于偶尔需要本机环境的场合（对比两边环境、用本机工具访问服务器上的服务等）。这些命令在**本机**执行、看不到远程文件，仅 Windows 本机有效；表单有橙色警示，开关变化与会话挂载都按 warn 级别写日志，系统提示词会告诉模型这些 shell 跑在本机。保存后立即生效：已打开的会话不用重建，下一轮对话起按新设置保留或隐藏（关闭即收回）。主机字段 `allowLocalShell`。
- 修复（随上一条）：「AI 改动」页签在远程会话里不再把本机 shell 的删除命令误记成远程文件被删除。
- 新增：主机配置「远程会话允许读写本机文件」（`allowLocalFiles`，默认关闭，在「添加 / 编辑主机」的「高级」里）。远程工作区接管内置 read / write / edit / glob / grep 后，工具的路径参数若是本机 Windows 绝对路径（盘符 `C:\…` / `C:/…` 或 UNC `\\server\share`），交还宿主内置实现在本机执行，用于偶尔需要在远程会话里读写本机配置、日志等文件；相对路径与 `/` 开头的路径仍作用于远程主机（glob / grep 的可选 `path` 同口径）。与「远程会话保留本机 shell」同族：明文存 vault（保险箱上锁也能读）、不参与分组继承，系统提示词会说明两种路径口径。本机分支走宿主内置实现，受会话沙箱策略约束（工作区写入模式下写工作区外的本机文件可能被拒绝）；每次本机读写按 info 级别留痕（工具名 + 路径 + 会话）；本机写入不计入远程工作区的「AI 改动」页签。保存后立即生效：已打开的会话从下一轮对话起按新设置分发；关闭后行为与从前完全一致（`src/agent/register.ts`、`src/workspace/bindings.ts`）。
- 修复：不同主机（hostId 不同）的同一远程路径此前可能共用同一个占位目录，后创建的会覆盖先创建的登记；现在不同主机的落位一律让位（追加确定性短哈希），互不挤占。
- 修复：大小写不敏感的文件系统上，创建大小写变体的远程路径（如已有 /root/Yunzai 时创建 /Root）可能收编它的中间层目录，把已登记的子工作区挂错父节点；现在收编末级目录前检查其子树内的同类登记，有外面的工作区就让位。
- 改进：选择「保留旧布局登记」后，同一个远程目录会同时有旧布局与新布局两个 DSH 工作区并列出现在侧栏，功能不受影响；确认新工作区可用后，可手动删除旧的工作区。
- 修复：旧版平铺布局（占位目录在 `<endpoint>/<标题>`）的登记在对应远程目录再次创建时，原实现会删掉旧登记、只留新布局登记——仍指向旧目录的已有会话从此不再被认作远程工作区，工具静默退化到本地占位目录上执行，无任何提示。现在同一主机的同一远程目录允许新旧两条登记并存：再次创建只新增新布局登记，旧登记与旧目录原样保留，旧会话照常工作；并删除了阻止旧目录凭 meta 复活的「幽灵防线」，`bindings.json` 映射表丢失后新旧目录各自按目录内 meta 自愈恢复（`src/workspace/bindings.ts`）。
- 修复：目录段撞车（不同远程目录消毒后落到同一段，如 `/srv/a:b` 与 `/srv/a*b`）追加短哈希让位后，再次创建同一远程目录会被误判成「需要迁移」，把刚建好的登记当旧登记删掉。现在落位是确定性的（目录段与撞车哈希都只由 hostId + remotePath 决定），先落位再判幂等：同主机同远程目录已有登记落在同一位置（含带哈希后缀的目录）时直接返回，迁移分支整个移除。
- 修复：占位目录落位原来只检查末级目录是否被占，撞车的中间层会把占位目录挂进别人的地盘（`/srv/a*b/c` 落进 `/srv/a:b` 建好的目录；大小写不敏感的文件系统上 `/root/App` 落进 `/root/app` 的占位目录）。现在从 endpoint 根到末级逐级检查，某层已被不包含自己的远程目录占据时，从该层起追加确定性短哈希让位；让位父目录的子工作区挂回让位目录内部，不与父目录拆成兄弟，「按工作区树」分组正确嵌套。
- 改进：远程路径超过 8 层时保留前 7 段、剩余部分折叠为一个 8 位十六进制短哈希段（确定性，重复创建落位一致），避免深层远程路径在 Windows 上触发 MAX_PATH 限制（`remotePathSegments`）。补 5 组回归测试（`src/workspace/bindings.test.ts`：撞车幂等、子工作区挂回、大小写让位、映射表丢失双自愈、段折叠）。

## 0.12.3（2026-10-12）

### SSH 连接

- 修复：远程工作区连接建立后，服务器侧断开连接（ECONNRESET）或保活超时会让整个 DSH 崩溃（宿主进程 exit 1，issue #6）。根因是 `rawDial` 握手成功后摘掉了 ssh2 Client 的 `error` 监听，已建立连接上的 `error` 无人接收成为未捕获异常。现在保留一个常驻监听只记 warn 日志（握手期错误仍由原逻辑记录并 reject，不重复记），断线回收与自动重连沿用连接池的 close / end 处理；跳板链每一跳同样受益。补回归测试 `src/ssh/connection.test.ts`。

### HTML 预览

- 修复：HTML 预览出问题时只留一片白、看不出原因。`.html` / `.htm` 预览页注入纯 ASCII 的预览探针（`src/wire/preview-probe.ts`，桌面版在 srcdoc 内联时注入，网页版由预览路由对带 `?probe=1` 的主文档按 latin1 原字节插入、相对资源不受影响；页面自带 meta CSP、svg / xhtml 不注入），把页面脚本报错、资源加载失败、加载完成但正文为空、10 秒内未完成加载回报给查看器，显示在沙箱提示条下方；沙箱里访问 localStorage / cookie 被拒（SecurityError）时提示可临时解除沙箱，未加载时提示打开开发者工具（标题栏扳手菜单或 Ctrl+Shift+I）看 Console。
- 改进：预览 iframe 的渲染决策抽成纯函数 `framePlan`（`src/client/viewers/html-frame.ts`），键同时包含 nonce 与沙箱状态（解除 / 恢复沙箱、保存、刷新都重建浏览上下文），补回归测试（探针注入位置、沙箱切换换键、预览路由注入后长度与 CSP）。
- 修复：Windows 桌面版（兼容模式页面是 `http://127.0.0.1:<端口>`）解除沙箱后，页面里 `new Worker('worker.js')`、`fetch`、动态 `import` 等运行时相对地址解析到 DSH 根目录（如 comlink 示例报 `Failed to construct 'Worker'`）。根因是桌面版一律走 srcdoc，srcdoc 文档基址是父页面地址。现在加载方式由 `frameLoadMode` 决定：http(s) 页面上网页版两种模式、桌面版解除沙箱都让 iframe 直接加载预览路由（文档基址 = 文件所在目录，同源，Worker 可用）；桌面版沙箱仍走 srcdoc 内联（不透明源的请求拿不到桌面渲染进程令牌，关闭「允许浏览器访问」时会被拒），非 http(s) 页面（dsh-app:// / file:）走 srcdoc；srcdoc 能拿到预览路由时注入 `<base href>` 指向文件目录（尽力而为，页面自带 `<base>` 时不覆盖；签发失败不报错，照常内联）。
- 改进：探针提示分类（`probeNotes`）：沙箱下报错含 `origin 'null'` / SecurityError / Worker / 内联模块导入失败 / localStorage / sessionStorage / cookie 时追加「该页面需要同源能力，请点击『临时解除沙箱』」；页面有自己的脚本但没有可见元素时改为中性说明「页面没有可见元素（内容可能由脚本弹窗或控制台输出）」，不再按故障提示（探针统计可见元素时排除 script / style 等，并回报脚本数）。沙箱 iframe 与预览路由 CSP sandbox 均含 `allow-modals`（alert / confirm / prompt 不再被静默忽略，仍无 `allow-same-origin`）。

### 右侧栏标签右键菜单与固定标签

- 新增：右侧栏标签右键菜单（宿主「关闭」之后，分隔线开头）增加「关闭左侧 / 关闭右侧 / 关闭其他 / 关闭全部」——只作用于该标签所在窗格、跳过固定标签，没有可关闭目标时禁用；以及「固定 / 取消固定」。文件类标签（插件文件查看器、宿主文档预览等 `dsh-resource://file/...` 地址）另有「复制路径」「在文件管理中显示」（文件不在当前会话工作区内或文件管理未开启时禁用；远程工作区会话不提供「在文件管理中显示」，只保留「复制路径」）。对所有停靠窗格标签生效（含宿主文件 / 浏览器 / 终端）。
- 新增：固定标签。固定后排在所在窗格最左（多个按固定先后），不显示关闭按钮（只能右键关闭）；以任何方式关闭固定标签即取消固定。打开侧边栏（或切到已展开的会话）时自动补开缺失的固定标签到记住的窗格（不存在则最左窗格；窗格只有引导页时顶替它），并恢复原来的激活标签；分屏下同一内容已在任意窗格 / 浮窗时不重复打开；拖到另一窗格后记住新窗格。终端、浏览器、SSH 终端等可开多个的标签不能固定（菜单项禁用并说明原因）。固定按会话独立保存在浏览器 `localStorage`（`dshws.sidebar-pins.v1.<会话>`），新会话不继承。
- 新增：「侧边栏」管理页开关「标签右键菜单增强与固定」（偏好 `sidebar.tabEnhance`，默认开）；关闭后撤销菜单项与隐藏关闭按钮的样式、停止补开与排序（固定记录保留）。
- 说明：排序 / 补开 / 关闭即取消固定依赖宿主右侧栏控制器的非公开字段（`adopted` 布局仓库、`placeTab`、`closeIn` / `openResourceIn` / `openTabIn`、`tabDomain`），缺失时自动降级为只提供可实现的菜单项、不抛错。预览场景：`node scripts/preview-ui.mjs tabmenu`。

### Git 侧栏

- 修复：右侧栏被拖窄时，Git 顶部页签（文件 / 改动 / 历史 / AI 改动）文字逐字折行成竖排。页签与角标改为不换行，放不下时页签栏横向滚动（隐藏滚动条，触控板横滑、普通滚轮纵向滚动自动转为横向），切换页签时激活项自动滚到可见。抽出通用类 `.dshws-tabstrip` + `useTabStrip`（`src/client/tabstrip.ts`）；任务页、AI 改动、文件标签等标题行里的分段按钮（`.dshws-side-seg`）同样改为不压缩、不换行。
- 新增：「历史」页签悬停浮窗展示完整提交说明。鼠标停在提交行约 400ms（或键盘聚焦该行）后，在行左侧（放不下时下方 / 上方，自动避让视口边界）弹出浮窗：加粗标题、作者、时间、可点击复制的短 hash，正文按 Markdown 渲染（单个换行保留），右上角可切换「渲染 / 原文」；最大宽 420px、最大高 60vh 内部滚动。移出约 150ms 后隐藏，移入浮窗时保持（可选中复制、点链接、滚动）；Esc、列表滚动即关闭，同一时间只显示一个。触屏 / 窄屏（≤640px）没有悬停，改为在展开的提交详情里点「说明」按钮打开同一浮窗。展开详情不再内嵌提交说明，只保留提交信息与改动文件。渲染做 XSS 安全处理：原始 HTML 一律转义、链接只放行 http(s) / mailto 且新窗口打开（noopener）、图片不加载改为链接，再经 `stripActiveTags` 纵深防御。
- 改进：提交说明浮窗按所在容器固定方向。右侧栏里固定显示在行的左侧（伸进主区，纵向对齐行并收进视口，极窄窗口放不下才退回下方 / 上方）；会话顶部「Git 仓库」标签页（主区）里固定显示在行的右侧（伸进详情区，放不下时退回左侧 / 下方）。`placeCommitPopover` 新增 `prefer: 'left' | 'right'` 参数，容器经 `CommitPopoverSideContext` 传入（会话顶部标签注册处提供 `'right'`）。
- 改进：移动端（≤640px 或无悬停设备）长按提交行约 500ms 弹出屏幕居中的模态弹窗查看完整说明：半透明遮罩、宽 min(92vw, 420px)、最大高 70vh 内部滚动，点遮罩 / 关闭按钮 / Esc / 手机返回键关闭；手指移动超过 10px 或列表滚动即取消，短按仍是展开 / 收起详情，长按后浏览器补发的 click 被吞掉不会误展开；长按期间屏蔽系统长按菜单与文字选中。展开详情里的「说明」按钮保留为备用入口，同样打开居中弹窗。长按逻辑抽成纯状态机 `createLongPress` + `useLongPress`（`src/client/sidebar/long-press.ts`，带单测）。
- 改进：`git log` 改用 `-z` + `%B`（完整说明放在最后一个字段，只按前 5 个字段分隔符切分），提交说明里出现 `\x1f` / `\x1e` 等控制字符也不会让字段错位；提交对象新增 `body` 字段（单条正文上限 2 万字符），远程与本机仓库同样适用。

### 侧边栏管理页与 dsh-better-sidebar

- 新增：「远程工作区」主页新增「侧边栏」页签（位于「连接日志」与「全局配置」之间），集中管理侧栏能力：
  - 标签开关：文件管理、Git、文件查看器、SSH 终端、任务、侧边对话，切换即时注册 / 撤下（文件管理与 Git 同时作用于会话顶部标签；关闭文件查看器后文件交还宿主查看器）。
  - 「接管 DSH『文件』侧栏」从「全局配置」迁入（偏好键不变，已有设置照常生效）。
  - 文件关联（扩展名 → 查看器 + 默认预览 / 编辑，可增删改、一键恢复默认）、忽略规则编辑（复用原 `ignore` 偏好）、大文件阈值（默认 20MB）、HTML 默认不沙箱、文件树自动刷新、自定义「打开方式」URL 模板。
  - Agent 打开工具 `open_in_sidebar` 开关与「自动打开任务页」开关（均默认开）。
  - 外观：IME 守卫、自定义 CSS（见下）。
  - 偏好统一存于宿主 `prefs.json` 的 `sidebar` 字段（新网关方法 `setSidebarPrefs`，严格校验），浏览器端经 `src/client/sidebar-prefs.ts` 读取与订阅。
- 新增：dsh-better-sidebar 状态检测与一键禁用 / 重新启用（网关 `betterSidebarStatus` / `betterSidebarSetEnabled`，经宿主 pluginManager，整个 profile 生效，界面先确认；完成后提示刷新页面）。禁用后本插件自动接管「文件」侧栏；pluginManager 不可用时引导到宿主插件页手动处理。本插件的侧栏能力已覆盖 dsh-better-sidebar，不再依赖它。
- 新增：IME 守卫（默认开）—— 输入法组字期间的按键在 document 捕获阶段停止传播，不再误触宿主 / 其他插件的快捷键（只 stopPropagation，不 preventDefault；终端与代码编辑器放行）。
- 新增：自定义 CSS —— 注入 `<style data-dshws-custom>`，输入即实时生效，插件卸载 / 重载时自动撤销。

### 文件查看器

- 新增：文件查看器统一（本机会话 + 远程会话）。
  - 右侧栏文件查看器同时认领本机文件：本机会话里的聊天文件链接、交付卡片、@ 引用都由插件查看器打开；卸载 dsh-better-sidebar 后 `absolute` 地址也有人认领。远程会话里解析不了的地址仍交还宿主。
  - 「文件管理」窄面板里的本机文件改用会话范围地址（与宿主聊天链接同一写法），同一文件不会开出两个标签。
  - 新增网关方法 `localRead` / `localReadData`：本机任意路径只读（带大小上限与 mtime；拒绝相对、UNC 与设备路径）。写入仍只走 `sftpWrite` + `local:<会话>`，限当前工作区（realpath 防逃逸）；工作区外的文件在查看器里只读。
  - 下载路由支持 `HEAD` 与单区间 `Range`（206），`inline=1` 时图片 / 音视频 / PDF 按真实类型内联（HTML、SVG 永不内联）；`host=local:*` 为本机任意路径只读。
- 新增：按扩展名分派查看器 —— 代码 = Monaco、Markdown / HTML = 增强预览、图片 / 音视频 = 原生（音视频走 Range 流，不受大小限制）、PDF / Word（docx、doc、odt）/ 表格（xlsx、xls、csv、ods）/ PPTX / 压缩包 / TIFF、HEIC = file-viewer；`.ppt`、CAD 只提供下载。超过大文件阈值（默认 20MB）的文件先提示再加载。文件关联、大文件阈值、HTML 沙箱默认值集中在 `src/client/viewers/defaults.ts`，经 `viewers/prefs.ts` 读取，可在「侧边栏」页签修改。
- 新增：直接依赖 file-viewer（`@file-viewer/core` 与 pdf / word / spreadsheet / pptx / media / archive / image 渲染器，版本锁死 3.1.2），不含 CAD 与 `.ppt`。查看器资源（ESM 分片、Worker、WASM、cMap、字体）单独构建到 `lib/assets/viewers/`，经插件 `/dsh-workspace/assets` 路由托管，离线可用、按格式懒加载（`scripts/build-viewers.mjs`；`npm run verify:viewers` 在无头浏览器里实测 PDF / CSV / ZIP / Markdown 增强）。
- 新增：Markdown 增强预览 —— 单栏「预览 / 代码」切换（与 HTML 的切换按钮一致；预览 = 渲染结果，代码 = Monaco 源码可编辑保存，切回预览即渲染未保存的草稿；默认模式按文件关联偏好，默认预览。原宽屏左右分栏实时预览已按反馈移除）；highlight.js 代码高亮、KaTeX 公式（MathML 输出）、Mermaid 图表（点击放大，滚轮缩放）全部按需加载；front matter 展示、浮动目录；选中文字出现「加入对话」，把引文写入对话输入框（宿主没有公开的插入接口，模拟粘贴实现，找不到输入框时复制到剪贴板）。仍是无脚本 iframe：增强内容在父文档离屏渲染后以静态 HTML / SVG 注入。
- 新增：HTML 预览 / 源码双模式（源码可编辑保存）；默认沙箱，可「临时解除沙箱」（本次会话对该文件有效，需确认），解除时预览路由换用不带 CSP sandbox 的独立令牌。
- 新增：`.doc` / `.dot`（Word 97-2003）在线预览 —— 不再滤掉 renderer-word 自带的 Word Binary 渲染器（`@file-viewer/doc` 3.1.2，MIT，纯 JS、无 Worker / WASM，按需分片），并将其列为精确版本的直接依赖；修复打开 .doc 时显示「.doc 格式已在支持矩阵中，但当前项目尚未装配 Word Binary renderer」。
- 新增：已装配渲染器本就支持的格式补进默认关联（不增加体积）：odp、dotm、pptm、potm、ppsm、xlt、xltm、fods、dbf。
- 变更：`.rtf` 改为按文本（Monaco）打开 —— renderer-word 的 RTF 需要额外的 rtf.js，本项目不装；压缩包内的 .rtf 同样按纯文本显示。
- 新增：file-viewer 兜底渲染器（`src/client/viewers/lazy/fallback-renderers.ts`）—— 支持矩阵里未装配的类别（`.ppt` / `.pot`、CAD、3D、电子书等，定义复用 core 格式表）统一显示「该格式不支持在线预览，请下载后用系统应用打开」（中英文跟随查看器语言）；压缩包内的代码 / Markdown 等文本类别解码为纯文本（最多 2MB，含 NUL 字节视为二进制）。压缩包内预览与自定义关联都不再出现「尚未装配 xx renderer」的集成方提示。
- 新增：分派白名单 `FILE_VIEWER_EXTS`（`src/client/viewers/dispatch.ts`，与装配的渲染器定义由单测校验一致）：用户把扩展名关联到 file-viewer、但该格式未装配时，文本类退回 Monaco，其余退回下载。
- 文档：查看器第三方声明（`lib/assets/viewers/fv/NOTICE.md`，由 `scripts/build-viewers.mjs` 生成）补充 `@file-viewer/doc`（MIT）与 heic2any 内含 libheif（LGPL-3.0）的说明；`scripts/verify-viewers-browser.mjs` 新增兜底提示 / 纯文本兜底 / 不出现「尚未装配」检查，设置 `DSHWS_DOC_FIXTURE` 时另验证 .doc 正文渲染。
- 修复：会话消息里指向**文件夹**的文件链接（以及 `dshWorkspace.openFile`、远程交付卡片「打开」等经查看器打开的地址）点击后显示「只能预览普通文件」。宿主打开前不知道目标类型，现在查看器挂载前先探测（远程 / 本机工作区内用 `sftpDirStamps`，本机工作区外用 `localList`，不新增网关方法）：是目录就用宿主标签动作 `tab.actions.openTab(文件管理, { replaceTab: true })` 在同一窗格原位替换为「文件管理」并定位 + 展开该文件夹（导航参数与 `open_in_sidebar` 文件夹分支共用 `revealParams`）；旧宿主没有标签动作时另开「文件管理」。文件夹不在标签所在会话的工作区内（或远程主机不同、文件管理未启用）时提示原因，并提供「在系统文件管理器中打开」（仅本机且宿主支持 open-in-app）与「复制路径」。探测失败（不存在 / 无权限）照常交给查看器显示原有错误；分支判断抽为纯函数 `folderAction`（`src/client/sidebar/folder-redirect.ts`，带单测）。
- 修复：链接指向**工作区根目录本身**（如工作区 `C:/TestChat/` 下的 `[TestChat](<C:/TestChat/>)`）点击后右栏报「读取失败：path is required」。根因：宿主 `fileAddressFor` 对等于工作区根的路径生成空相对路径（`dsh-resource://file/session/<id>/`），本插件 `resolveLocalAddress` 不认领空路径，地址落到宿主自带查看器，它拿空路径调用工作区读接口被拒。现在空路径 / `.` / `./` / 结尾斜杠 / 反斜杠 / 重复斜杠一律规范化，空与 `.` 视为工作区根并由本插件认领，探测为目录后只打开「文件管理」不定位；地址缺结尾 `/`（`.../session/<id>`）也能解析；远程会话链接指向远程根（`/home/ps/testdsh/`）同样定位到根。
- 修复：文件夹定位不能跳出工作区。`folderAction`、`isInsideLocal`、`revealPlan` 改为先规范化（统一分隔符、折叠 `.` / `..`、Windows 盘符段不被 `..` 弹出、Windows 不区分大小写、Linux / macOS 区分）再带 `/` 边界比较，`C:/TestChat/../TestChat2`、`C:/TestChat2` 不再被当成 `C:/TestChat` 内；`open_in_sidebar` 文件夹与 `dshWorkspace.reveal` 改用同一判断，工作区根只打开文件管理，工作区外改按地址打开、由查看器提示「不在工作区内」并提供复制路径 / 系统打开。服务端读接口的工作区限制不变。

### 文件管理（文件树）

- 新增：「文件管理」文件树增强（本机与远程会话通用）。
  - 文件名搜索：工具栏搜索按钮展开搜索框（复用 `sftpSearch`，300ms 防抖）；点文件打开并在树中定位，点目录退出搜索并展开定位。
  - 自动刷新：每 3 秒批量取展开目录的 mtime（新网关方法 `sftpDirStamps`，最多 200 个目录），变了的目录静默重载、被删的目录重载其父目录；页面隐藏或标签不在前台时暂停。「侧边栏」页签新增「文件树 → 自动刷新」开关（偏好 `sidebar.autoRefresh`，默认开）。
  - Git 状态：文件显示 M / A / D / R / U（冲突）/ ??（未跟踪）徽标并着色，含改动的目录按最严重的改动着色；非 Git 仓库静默不显示；开启自动刷新时每 10 秒或目录变化时更新，手动刷新也会更新。
  - 右键「在对话中引用」：单个文件以宿主原生 @ 引用芯片插入输入框（`slash/input-insert-reference`），目录 / 多选写入文本 `@路径`（工作区内为相对路径）；找不到输入框时复制到剪贴板。
  - 右键「打开方式」子菜单：本机会话可用系统默认应用 / 在文件管理器中显示（宿主 open-in-app）；内置 VS Code / Cursor / Zed（远程文件走 `vscode-remote/ssh-remote+user@host`、`zed://ssh/...`）；自定义 URL 模板（偏好 `sidebar.openWith`，变量 `{path}` `{host}` `{user}` `{port}`，在「侧边栏」页签编辑）。桌面版经新网关方法 `openExternalUrl` 由宿主调用系统 URL 处理程序（不经 shell），只放行内置编辑器协议、http(s) 与已保存模板的协议，`file:` / `javascript:` / `ms-*` 等一律拒绝。
  - 拖放上传：把文件 / 文件夹拖到目录行（上传到该目录）、文件行（其所在目录）或空白处（根目录），文件夹保留目录结构（含空目录），同名时询问覆盖；窄屏不提供拖放。
  - 多选：Ctrl/⌘ 点选、Shift 连选，Esc 或「取消选择」清空；多选右键为批量菜单：复制相对 / 绝对路径、在对话中引用、压缩并下载、删除（确认框写明数量，已被选中目录包含的子项不重复删除）。
  - 压缩并下载 ZIP：新 HTTP 路由 `POST /dsh-workspace/sftp/archive`（遍历并检查上限，返回一次性令牌）+ `GET /dsh-workspace/sftp/archive?token=`（流式输出），远程经 SFTP 读流、本机限会话工作区内；上限 10000 个文件 / 2GB，超限在下载开始前报错；符号链接不打包。ZIP 写入器为自带的最小实现（deflate + 数据描述符 + UTF-8 文件名，`src/sftp/zip.ts`），未引入新依赖。
  - 右键菜单支持子菜单（悬停或点击展开，放不下时向左翻）。

### Git 仓库

- 新增：「Git 仓库」侧栏新增「AI 改动」页签（本机与远程会话通用），列出模型在本会话里写入 / 编辑 / 删除过的文件。
  - 「本轮 / 全部会话」两档切换（本轮 = 最近一个轮次），每个文件带操作类型（W 写入 / E 编辑 / D 删除）与操作次数；页签与右侧栏「Git 仓库」标题上显示本轮改动文件数角标。
  - 数据来源：新网关方法 `aiChanges` 在宿主读会话事件（运行中的会话读 `sessions.get(id).snapshotEvents()`，冷会话只读打开 `sessionPersistence`），折叠 `tool/call` + `tool/result`：识别 write / create / edit / str_replace_editor / upload_to_remote，以及 bash / pwsh 里的 `rm`、`Remove-Item`、`del` 等删除命令（带通配、变量的参数不计）；结果报错的调用剔除。远程会话按远程工作区规则换算路径（本机路径不计），本机会话相对 cwd 解析。
  - 点开文件：远程会话优先与「本会话第一次改它之前」的原文对比（远程写入工具存下的基线，新网关方法 `aiChangeBase`）；否则在 git 仓库内相对 HEAD 对比（新增 diff 目标 `head`：最近提交 → 工作区）；仓库外或非 git 目录直接打开文件。非 git 目录也显示该页签。
- 变更：Git 文件列表整行可点 —— 「历史」提交详情的改动文件（原来只能点到文字）、「改动」页（含查看分支时的改动 / 比较列表）与「AI 改动」页，点击行内任意位置打开 diff；行带悬停高亮与手型光标，可键盘操作（`role="button"`、Tab 聚焦、Enter / Space 打开），行内的暂存 / 丢弃等按钮不触发整行点击（`src/client/sidebar/row-activate.ts`）。
- 新增：Git 对比视图对疑似密钥打码（只作用于显示，暂存 / 提交 / 写回仍是真实内容）：常见令牌前缀（sk-、ghp_、github_pat_、AKIA、xoxb- 等）、PEM 私钥正文、`.env` 风格 `KEY=VALUE` 中名称含 SECRET / TOKEN / KEY / PASSWORD 的值、YAML / JSON 的 password / apiKey 等字段、行内 `password=` / `token=` / `secret=`、URL 里的口令、Bearer 凭据；保留首尾少量字符。命中时标题下出现「已打码 · 显示原文」开关，可临时显示原文，换一个 diff 自动恢复打码（`src/client/sidebar/redact.ts`）。

### 任务页、侧边对话

- 新增：右侧栏「任务」页（kind `dshws-tasks`，出现在右侧栏引导列表，受「侧边栏」页签的「任务」开关控制），范围是当前会话所在的任务树（沿父链找到根 + 全部子代理）：
  - 后台任务：经宿主 `ctx.jobs` 列出任务树内的后台任务（进行中在前，带类型、时长、退出码 / 结束详情），展开看实时输出（`observe`，不移动模型的 `job_output` 读取游标；输出缺口 / 流中断有提示），运行中的任务可终止（两击确认，3 秒内有效）。页签不可见时停止 watch。
  - 子代理：树视图 / 拓扑图视图（自绘分层 DAG + SVG，不引入布局库）切换并记住选择；数据来自会话投影 `subagentCatalog`，节点显示运行状态、正在执行的工具 / 最近文本、本轮工具次数；点击在侧栏打开子代理对话（宿主 `subagentchat` 资源），「↗」在主区打开，树根回到主会话。
  - 子代理实时活动摘要：新网关方法 `tasksSubagentLive`（`subagents.listDescendants` + 各会话 `snapshotEvents()` 尾部折叠）；工作流 run：新网关方法 `tasksWorkflowRuns`（折叠任务树各会话的 `tool-workflow/*` 四种事件，并合并 `session/event` 实时镜像；冷树根只读打开持久化日志），页签可见时每 3 秒轮询。
  - 团队看板：读 Lead 会话投影 `agentTeam`（成员 + 待办 / 进行中 / 已完成三列），新建 / 完成 / 重新打开 / 删除（两击确认）经新网关方法 `teamsTaskCreate` / `teamsTaskUpdate` 代表 Lead 调 `agentTeams.createTask` / `updateTask`；revision 过期提示「已被其他成员修改」，Lead 不在运行 / 不是 Lead / 实验层缺失分别提示。
  - 自动打开：新子代理或新后台任务出现时，若「自动打开任务页」开启、视口宽于 640px，打开任务页（只观察显示中的会话；切到老会话不触发；每个新对象只触发一次）。
  - 宿主内部对象（subagents / agentTeams / agents / 会话事件 / `session/event`）统一封装在 `src/host-internal/`，只做结构探测；缺失时网关返回不可用、页面对应区块显示「当前 DSH 版本不支持」或隐藏，不影响插件加载。
- 新增：侧边对话（右侧栏标签 kind `dshws-sidechat`，受「侧边栏」页签的「侧边对话」开关控制）。
  - 会话页头工具区新增「侧边对话」按钮，右侧栏引导列表新增入口：经宿主 `ctx.sessions.fork` 分叉当前会话（复制到最近一个已完成轮次），改名为 `Side: <父会话标题前 20 字>`，在侧栏新窗格打开。子会话是普通会话，也会出现在左侧会话列表；空会话 / 子代理会话不显示按钮。
  - 嵌入方式照搬宿主子代理查看器：资源协议 `dshws-sidechat`（`sessions.retain` 持有引用）+ 自声明子插槽 `dshws.sidechat.conversation` + `SessionProvider` + `conversation.content`（embedded，固定「对话」视图）；输入框、消息流、停止 / 排队均为宿主原生组件。会话已删除时提示并可移除记录。
  - 侧边对话边界：嵌入视图上方提示条说明「历史只作参考、回答不回主对话」；分叉后把边界说明预填进新会话的输入框草稿（宿主按会话持久化的草稿），用户接着写问题发送即带上边界，不额外开模型轮次、不改动会话。
  - 线程列表：从引导入口打开时显示当前会话的侧边对话（标题、创建时间、在侧栏打开 / 在主区打开 / 删除），已删除的会话不列出。来源记录存于宿主偏好 `sidebar.sidechats`（父 → 子 + 时间，最多 200 条，严格校验）。
- 变更：线程列表的「移除记录」改为「删除」，同时从左侧工作区移除该会话：先确认（说明会一并移除左侧会话、记录不可恢复）→ 调宿主 `ctx.uiWorkspace.archiveSession`（与左侧会话列表的移除同一接口；DSH 没有公开的会话删除接口，宿主侧效果是归档，可在「已归档」里找回）→ 关闭各会话侧栏里已打开的该侧边对话标签 → 移除记录。会话仍在运行时宿主拒绝（`workspace/session-active`），与左侧列表一样再确认一次「停止并删除」（`stopActivity`）；宿主失败时显示错误并保留记录。会话已不存在时嵌入页仍提供「移除记录」。
- 修复：会话第一轮进行中点「侧边对话」报 `session/fork-unavailable: ... has no completed turn to fork from`（宿主摘要 `blank` 在轮次开始时就变 false，但分叉要求至少一个已完成轮次）。现在遇到该错误改为友好提示「本轮结束后即可创建侧边对话」，并在该会话运行期间禁用页头按钮与线程页「新建侧边对话」，轮次结束（`running` 变 false）后自动恢复；其他错误仍原样显示。
- 修复：任务页反复自动弹出、手动关闭后还一直弹。根因是每个新子代理 / 新后台任务都调用 `sidebarRight.openTab('dshws-tasks', { revealIfOpened: true })`，而宿主对页面标签的 openTab 总会展开侧栏并激活已有标签，插件又不记录用户的关闭；另外切会话时子代理目录未到达就以空集建基线，随后到达的老子代理（无创建时间）被当成新的，名册里的无主任务 / 孙代理也会触发，去重只存在内存里，插件重挂即丢。现在：
  - 去重键 = 会话 id + 对象 id，持久到 sessionStorage（`dshws.tasksAutoOpen`），订阅回调、会话切换、插件重挂、刷新都不重复触发；
  - 尊重手动关闭：经宿主 `registerCloseHandler('dshws-tasks')` 监听关闭（不可用时以 `tabsIn` 检测「曾自动打开、之后消失」兜底），该会话不再自动打开（刷新后保持），用户手动打开任务页后恢复；
  - 任务页已在该会话侧栏里（含非激活、侧栏收起）时完全不调用 openTab，不再抢焦点；
  - 只算当前会话直接产生的对象：它目录里的直接子代理、owner 为它的后台任务；子代理目录到达前不建基线；
  - 管理页「自动打开任务页」说明补充「已打开时不切换标签；手动关闭后本会话不再自动打开」。
- 不提供：底部 dock（输入框上方的终端 / 后台任务 / Git 改动面板，方案 3.9）—— 按用户决定取消，开发中的实现、页头开合按钮、「侧边栏」页签的「底部 dock」开关与偏好 `sidebar.tabs.dock` 均已删除。已有 `prefs.json` 里残留的 `tabs.dock` 读取时被忽略、下次保存不再写出；升级后仍开着的旧页面提交该键也不会让整次保存被拒。Git 标签的导航参数 `aiOpen`（打开某文件的 AI 改动 diff）保留。

### 终端

- 新增：远程工作区会话里，右侧栏引导页的「新建终端」卡片改开插件 SSH 终端（连到当前工作区主机、初始目录为远程工作区路径），卡片显示「终端（SSH · 主机名）」，下拉菜单只有 SSH 一项，不显示 Ctrl+` 提示。本机会话完全保持 DSH 自带终端：插件以更低 priority 占用宿主同一插槽 key，但 inject 转调宿主卡片条目的 inject、locale 用宿主命名空间，本机会话里直接渲染宿主卡片组件本身（Shell 列表仍由宿主服务端发现）；宿主卡片重注册时跟着重注册，渲染异常时宿主插槽自动回退到宿主卡片。
  - 「侧边栏」页签新增开关「远程工作区使用插件 SSH 终端」（偏好 `sidebar.remoteSshTerminal`，默认开）；关闭（或关闭「SSH 终端」标签）后撤销接管，全部回到宿主行为。
  - 接管生效时，引导页不再单独显示插件的「SSH 终端」卡片（「新建终端」已自适应：本机 = 宿主终端、远程 = 插件 SSH）；关闭接管后恢复显示，远程会话仍有入口。实现为偏好变化时重注册 `dsh-workspace:ssh` 标签类型（带 / 不带 guide），标签类型本身始终保留；已打开的 SSH 标签不受影响（宿主不会因类型重注册关闭标签，正文按不变的类型 id 渲染）。
  - 未覆盖：Ctrl+` 快捷键与其他直接打开宿主 `terminal` 标签的入口仍开宿主终端（宿主快捷键注册表不允许同 id 覆盖、无按会话优先级；「打开后再替换」会先创建本机 PTY，已评估放弃）。
  - 「SSH 终端」标签支持导航参数 `{ hostId?, cwd?, title? }`：有 `hostId` 连指定主机，否则连当前远程工作区；本机会话未指定主机时仍提示「不是远程工作区」。
  - 预览：`node scripts/preview-ui.mjs terminal` 执行 DSH 安装目录里的宿主卡片原码，对照宿主原版 / 本机会话接管后（像素一致）/ 远程会话卡片与下拉菜单。

### 对外打开入口

- 新增：Agent 工具 `open_in_sidebar`（参数 `target` 必填：绝对路径 / 相对会话 cwd 的路径 / http(s) 网址，`title` 可选），在调用方会话的右侧栏打开文件（插件查看器）、文件夹（「文件管理」中定位并展开）或网页（宿主浏览器标签）。
  - 本机会话与远程会话都注册（受「侧边栏」页签的开关控制，切换即时生效，无需重开会话）；远程会话里路径按远程根解析并经 SFTP 区分文件 / 文件夹，盘符 / UNC 仍是本机，macOS / Linux 上根外的 `/` 开头路径按「本机存在且远端不存在」判为本机。返回值与 dsh-better-sidebar 的 `sidebar_open` 一致，远程目标另带 `remoteHost`。
  - 在 Agent 作用域遮蔽 dsh-better-sidebar 的 `sidebar_open`（优先从工具清单中去掉，去不掉时以同一实现同名遮蔽；dsh-better-sidebar 不存在时不做任何事）。
  - 打开在浏览器端执行：工具卡片（`tool.call.toolview`）看到调用由进行中变为成功时打开，按 callId 去重（内存 + sessionStorage），历史重放不会重复打开；**只在当前显示该会话的页面里生效**。卡片显示打开的类型与目标，可「再次打开」。
- 新增：浏览器端客户端服务 `dshWorkspace`（`ctx.provide`，供其他插件使用）：`openFile(path, { line?, mode?: 'preview' | 'edit', sessionId? })`、`openTab('files' | 'git' | 'ssh' | 'tasks' | 'sidechat')`、`reveal(path)`，返回是否已交给侧栏。文件查看器支持 `line`（跳到该行并切到代码视图）与 `mode` 导航参数。

### 文档

- 文档：README（中英）移除「侧边栏依赖 dsh-better-sidebar」的过时说明，新增「侧边栏」章节与「与 dsh-better-sidebar 的关系」；GitHub Release 说明不再要求先装 dsh-better-sidebar；`cordis.patch.yml`、客户端入口注释与需求文档 / 开发计划中按 better-sidebar 设计的描述改为现状（宿主原生右栏）。

## 0.12.2（2026-10-09）

- 新增：Git 对比视图默认折叠未改动的部分（与 VS Code 一致，只显示改动及上下 3 行，折叠处可点开）；标题栏「展开全部」开关可显示完整文件。
- 新增：代码编辑器右侧默认显示缩略图（minimap），底部状态栏的「缩略图」开关可关闭。两项开关都记在本机，并在所有打开的编辑器间同步。

## 0.12.1（2026-10-08）

- 修复：远程会话的 `read` 每次只返回一行，传 `limit` 也会报 `limit must be less than or equal to 1`。原因是取默认行数时误读了 `offset` 说明里的 `Defaults to 1.`；现在只读 `limit` 自己的默认值，读不到就用 2000。（#3，感谢 @slj1935024637）

## 0.12.0（2026-09-30）

- 新增：远程会话的 Agent 工具 `upload_to_remote`，把对话里的图片 / 文件（用户粘贴的，或 `generate_image`、`read_image` 等工具产生的）上传到远程工作区。只在远程会话注册，本地会话的工具清单不变。
  - 来源：只接受 `attachment_id`（`sha256:…`），并且必须是本会话里出现过的附件。附件经 DSH 附件服务读取，写入生效前核对内容哈希等于 id。**不接受任何本机路径**，这个工具不能被用来把本机文件外传到远端。
  - 来源里的生图结果：只认 `generate_image` / `edit_image` / `get_image_generation_task` 这三个工具结果里的 `meta.images`，其他工具结果里的同名字段不算，防止被伪造的引用扩大范围。图片在写入时才读取。
  - 目标：只接受相对工作区根的路径，拒绝绝对路径、`..`、`~`、反斜杠、以 `/.` 结尾的写法、控制字符（含 C1），以及双向控制符、零宽字符等会让显示与实际不一致的字符。
    - 在远端用 SFTP `realpath` 按真实路径校验，工作区内的目录链接允许，指向工作区外的一律拒绝。
    - 目标本身是符号链接时拒绝，不跟随。
    - 临时文件独占创建（O_EXCL）后再改名，改名前与写完后各复核一次；临时文件名里的原文件名按字节截断，不会超过 255 字节上限。
    - 覆盖时优先原子改名；只有服务端不支持该扩展时才退化为「删旧 + 改名」，权限不足等真实失败直接报错，不会丢掉原文件（远程编辑器保存也一并修正）。
  - 受保护位置：任意层级的 `.git/`、`.ssh/`、`.gnupg/`、`.husky/`，以及 `authorized_keys`、`.envrc`；远端家目录下紧接的点文件和点目录（`.bashrc`、`.config/autostart/…`），按真实路径判断，工作区根是家目录本身还是它的上级（`/home`、`/`）都拦得住。
  - 新建文件不带可执行位（请求 0644，实际权限再受远端 umask 约束）；覆盖会替换整个文件，原文件的属主和权限不保留。默认不覆盖（需显式 `overwrite`）。单文件上限 100 MB。
  - 同一会话的上传串行执行；排队中的调用可以被中止；前一个上传卡住超过 10 分钟后，不再挡住后面的上传。
  - 上传成功后才把覆盖前的原内容存入改动前存档（与 write / edit 共用）。上传后对该文件的「已读」登记同时覆盖模型原来的写法和真实位置。
  - 每次调用（包括被拒绝的）都写一条连接日志，不含文件内容；日志里的外部输入经过转义并截断，不能伪造出新的一行。
  - 注意：DSH 保存图片附件时会做归一化，传到远端的是 DSH 存档的那一版，不一定和原始文件逐字节相同。
- 新增：远程会话里 `present` 支持远程文件，交付卡片和收尾正文里的文件链接会在侧栏打开远程预览。
  - 原因：宿主的 `present` 用本机文件系统检查路径，远程路径一律报 file not found，卡片出不来。
  - 做法：在远程会话里接管 `present`，在远端检查文件存在、是普通文件、不是符号链接；工具成功返回后，按宿主格式追加 `deliverables/presented` 事件（核对版本 0.2.0-rc.2），卡片界面完全复用宿主的。
  - 路径统一记为规范化后的远程绝对路径；相对路径和照抄占位目录的路径都会换算过去。
  - 一次调用里全部是本机文件时（如生图后复制到本机的预览图），交回宿主原实现；本机与远程混在一起时报错，提示分两次调用。
    - Windows 宿主：盘符 / UNC 路径是本机文件。macOS / Linux 宿主：`/` 开头又不在远程工作区根下的路径，本机存在且远端不存在时按本机文件处理（例如 `/Users/me/pic.png`）。
    - 插件写入的交付事件给每个文件加上 `remoteHost` 标记，▾ 菜单的服务端查询以它为准，与 present 时的判断保持一致。
  - 卡片右侧 ▾ 菜单对远程文件改为：菜单里的应用只有「侧栏预览」（默认），「打开」会在侧栏打开远程预览；「显示文件位置」会打开插件的「文件管理」，逐级展开到该文件，高亮并滚动到它所在的行（路径含隐藏目录时自动显示隐藏文件）。之前这两项都会报「无法在文件管理器中显示」。
    - 实现：▾ 控件直接调用全局 `fetch('api/present.open?…')`，宿主没有可替换的回调，所以在浏览器端包装 `fetch`，只处理这一个路径、并且只处理远程工作区会话里的远程文件。
    - 其余请求，包括本地会话的，以及远程会话里交付的本机文件，一律原样交给宿主；查询失败也交还宿主。
    - 新增网关方法 `presentedFile`：按「会话 + 事件序号 + 文件下标」读交付事件，判断该文件是不是远程文件、远程路径是什么。
    - 文件不在工作区根下，或当前显示的会话属于别的工作区时，「显示文件位置」返回宿主的「没有可用的主机路径」提示，而不是假装成功。
    - 接管了 DSH「文件」侧栏时，定位到接管的那个标签，不会出现两个文件树。
    - 标签重新挂载（切换会话后回来）时不会重复执行定位。
    - `fetch` 包装全局只装一层，插件热更新时不会层层叠加。
    - 菜单里「显示文件位置」及执行后的提示文字来自宿主，实际行为是在插件「文件管理」里定位，文字对不上属于宿主控件的限制。

## 0.11.1（2026-09-30）

- 修复：「添加工作区」弹窗里在连不上与连得上的主机之间来回切换会卡住，连带正常主机与状态轮询一起排队直到超时。
  - 原因：连不上的主机每次请求要挂约 107 秒（5 次 × 20 秒握手超时重试），切走后请求也不会撤回；挂着的请求占满浏览器对同一地址的并发连接（HTTP/1.1 每个来源 6 个），后面的请求全部排队。
  - 主机连不上（拒绝连接、不可达、域名解析失败、握手超时）不再重试：拒绝连接立即失败，不可达最多等一次握手超时（默认 20 秒）；连接中途断开仍按原策略重试。
  - 弹窗里同一台主机的家目录请求复用进行中的那一次，成功后记住，来回切换不再重复发请求。
  - 页面状态轮询：上一次还没返回就不再发新的，不再在排队时越堆越多。
  - 「新建终端」不再因为一台主机正在连接而整个禁用。

## 0.11.0（2026-09-30）

- 新增：全局配置里的「更新」卡片。
  - 检查更新：先直连 GitHub（`releases/latest` API，失败时改读发布页跳转地址），再不通回退 npm 官方源（`registry.npmjs.org`，不用同步滞后的 npmmirror）。
  - 下载并更新：安装包下载到 `~/.dsh/workspaces/updates/`，按发布页的 sha256（npm 来源用 sha512 integrity）校验，再检查包名、版本与插件声明，然后交给 DSH 插件管理器安装。
    - 安装不先卸载：先卸载会把插件自身的后端停掉，后续安装就没人执行了。
    - 安装包文件名每次带时间戳，避免宿主报 `ambiguous-install`。
  - 上传离线包：上传 `.tgz` 后先检查，显示版本、大小、sha256，以及相对当前版本是新、同版还是降级；确认后才安装。
  - 安装完成后提示重启：桌面版提供「立即重启 DSH」按钮，其他环境提示手动重启。
  - 未打包的开发构建不检查更新；GitHub 访问频率受限时有提示。
- 升级完成后提示重启：在全局配置里看着安装完成时弹窗「升级完成」（桌面版可直接「立即重启 DSH」或「稍后重启」，网页版提示手动完全退出再打开）；更新卡片顶部常驻醒目的待重启提示条（刷新页面后仍在），直到重启加载新版本
- 修复：在「远程工作区」页面安装新版本后，宿主会重载插件的浏览器端代码、把页面关回会话，「升级完成」提示随之丢失，要手动再进来才看到。现在开始安装时在浏览器里留下标记，重载后自动回到全局配置并弹出重启提示（弹过即清，30 分钟后失效；后台已是新版本时静默清除）
- 新增：「远程文件」「远程 Git」改名为「文件管理」「Git 仓库」，并支持本地工作区。
  - 本地会话直接读写本机文件、执行本机 git。
  - 根目录由宿主按会话 cwd 推导，浏览器只传会话 id。
  - 路径限定在工作区内（含同仓库的其他 git 工作目录）；词法检查后再做 realpath 校验，拒绝经符号链接或目录联接逃出工作区。
  - 按用户决定，本地写操作不受 DSH 会话沙箱策略限制。
- 新增：文件树右键菜单补齐新建文件、新建文件夹、上传到此处、下载、删除（远程与本地都有）；名称输入与删除确认改用侧栏内浮层（桌面版不支持 `window.prompt`）。
- 新增：接管 DSH 自带的「文件」侧栏（kind `files`，含 Ctrl/⌘+P），改开「文件管理」。
  - 在全局配置里可以开关，默认开启。
  - 若已被其他插件（如 better-sidebar）接管则不抢，只在全局配置里提示去关闭它的「文件」标签；关闭后自动接管，无需刷新。
- 升级后只刷新了页面、DSH 后台仍是旧版本时，本地工作区的「文件管理」「Git 仓库」直接提示完全重启 DSH，不再报「主机不存在：local:…」
- 「文件管理」「Git 仓库」的左侧列表与右侧预览各自滚动：会话顶部标签的宿主视图区高度随内容增长，原来列表与预览会被外层会话容器一起滚动；现在面板高度钉成可视高度（扣除上方内容与输入框），宽屏两列各自滚动
- 文件树、改动列表（含查看分支的改动、与当前分支比较）改为虚拟滚动：只渲染可见区附近的行，5000 个文件 / 3000 条改动实测只渲染约 40 行；分区标题（已暂存 / 更改 / 未跟踪）滚动时吸顶
- 重构：远程 Git 的执行方式改为「参数数组 + 执行器」（远程 = 逐个单引号转义后经 SSH，本地 = 直接起 git 进程、不经 shell）。
  - 所有 git 命令统一加 `-c core.fsmonitor=false`，防止恶意仓库借 fsmonitor 执行命令。
  - 新增用本机 sh 代替 SSH 的执行器测试。

## 0.10.1（2026-09-30）

- 修复：宿主目录选择能力为 native（macOS 桌面版，只能弹系统对话框）时，「添加工作区」的本机一栏直接显示 `directory-picker/unavailable ... serves "native"` 报错。现在改由插件宿主端自己列本机目录（新增远程方法 `localList` / `localMkdir`，Node fs 实现，只列子目录），macOS 上也能应用内浏览、新建文件夹；「使用系统对话框…」按钮仍保留（取用顺序与官方 native picker 一致）
- 修复：桌面版远程文件侧栏的 HTML / Markdown 预览白屏或报 `Browser access is disabled`。桌面版本机 Web 服务只放行 DSH 自身页面来源的请求，而预览 iframe 刻意不带 `allow-same-origin`（远程 HTML 不可信），它的请求拿不到放行令牌。桌面版改为 srcdoc 预览：页面里的相对样式表 / 脚本 / 图片 / CSS `url()` 与 `@import` 经新增的远程方法 `sftpReadData` 取回后内联（单个资源上限 8 MB），iframe 仍是不透明来源；网页版保持原来的预览路由。已知限制：脚本运行时 fetch / 动态加载的相对资源不可用
- 修复：Monaco 编辑器样式丢失时（macOS 反馈：代码行乱飘、多出一个原生输入框）不会自己恢复——monaco.js 只执行一次，样式标签被移除后就再也不注入。现在构建产物把 CSS 全文存到 `window.__dshwsMonacoCss`，每次创建编辑器 / 对比视图前核对并补回（也兼容挂在 Shadow DOM 里的情况）
- 桌面版预览内联增加兜底：`sftpReadData` 失败（典型是宿主端仍为旧版本、新方法 404）时，样式表 / 脚本 / SVG 退回用 `sftpRead` 按文本读取，页面不再整页丢样式；仍失败的资源在预览上方提示（含「请用 ⌘Q 完全退出」），不再静默
- DSH NEXT（页面为 `dsh-app://app`）适配：HTTP 请求（上传 / 下载 / 预览路由 / 图片）保持页面同源的相对地址——NEXT 只给主框架的同源请求附渲染进程令牌，直连 `streamBaseUrl` 的 http 地址会被拒（`Browser access is disabled`）；WebSocket 仍走 `streamBaseUrl`。下载在自定义协议页面上改为 fetch 取回再存盘（`<a download>` 是导航请求，拿不到令牌），失败时弹出原因
- 编辑器创建后自检隐藏输入框的定位，样式未生效时在控制台输出定位信息（样式标签数量 / 长度、是否 Shadow DOM、UA 等）；补样式时改用编辑器所在文档
- 信任围栏：回环主机名视为同一族（`localhost` / `127.x` / `[::1]` 互访放行，含 `sec-fetch-site: cross-site`），外站与局域网规则不变
- 插件宿主端还是旧版本（升级后只刷新了页面）时，「添加工作区」不再显示 `transport failure ... HTTP 404`，改为提示完全重启 DSH
- Windows：原子写的改名步骤遇到杀毒 / 索引占用（EPERM / EACCES / EBUSY）时退避重试约 0.6 秒，失败则清理临时文件；自动解锁的 DPAPI 调用改用 `%SystemRoot%` 下 PowerShell 的绝对路径，被系统策略（AppLocker / 受限语言模式）拦截时给出可读原因
- macOS：本机路径比较不区分大小写（APFS 默认不区分），与 Windows 一致
- 跨平台修正（macOS / Linux）：
  - 远程工作区路径映射：占位目录在 macOS / Linux 上本身以 `/` 开头，原先会被当成远程路径原样发给远端（Agent 工具与侧栏打开文件都受影响）；现在先判断是否位于占位目录下（宿主端同时比较字面路径与 realpath），客户端比较键只在 Windows 风格路径上忽略大小写
  - 私钥路径支持 `~/.ssh/...`（原先 readFileSync 不认 `~`），中文占位提示同步改为 `~/.ssh/id_ed25519`
  - 终端：macOS 搜索改为 ⌘F（Ctrl+F 留给 readline / vim / less），Option 当 Meta（Alt+B/F/D 按词移动）；Ctrl+Shift+C / V 补 `preventDefault`，修复 Chromium 上粘贴两次；右键菜单的快捷键提示按平台显示
  - 保险箱、known-hosts、绑定、终端记录、偏好文件以 0600 写入、数据目录 0700 创建（macOS / Linux 原先是 0644 / 0755，明文字段对同机其他用户可读）
  - ssh-agent 认证在 Windows 上回退到 OpenSSH 命名管道；Windows 保留名判定补上带扩展名的情况（`aux.api` 等）
- 「添加工作区」目录浏览的错误改为横幅样式：标题说明哪个目录/操作失败，不可读时给出可能原因，原始报错折叠在「详情」里（可选中复制），带「重试」与关闭；进不去的子目录不再影响当前列表
- Windows 卷根的系统保留目录（`System Volume Information`、`$RECYCLE.BIN` 等）按隐藏处理——部分磁盘 / 网盘挂载（如 115 网盘）不会给它们打隐藏属性，点进去会报 `EINVAL ... readdir`
- 修复：115 网盘等挂载盘上的**空文件夹**打不开（报 `EINVAL: invalid argument, readdir`）。这类驱动对空目录的枚举直接返回失败（cmd `dir` 显示 File Not Found），现在遇到该错误时先列上一级确认目录存在，存在就按空文件夹显示，可以正常选作工作区
- 终端 WebSocket 地址改为优先使用宿主注入的 `__DSH_TRANSPORT__.streamBaseUrl`（与宿主自身流通道一致），不再只看页面地址——针对 macOS 桌面版终端一直「连接中断，正在重连」而 SFTP 正常的反馈；首次断开时在控制台输出目标地址，服务端拒绝终端连接的日志补上 Origin / Sec-Fetch-Site 便于排查

## 0.10.0（2026-09-29）

- 移动端/窄屏适配：新增 `useNarrow()`（主区按视口宽度判断）与 `@media (max-width: 640px)` 样式段——主机列表不再换行、改为整卡左右滑动；页签横向滚动；页面内边距与头部收紧（简介在窄屏隐藏）
- 「上锁」与「更多」（改主密码 / 导出 / 导入）从头部移到「全局配置」页签新增的「保险箱」区，头部只留标题
- 远程文件在窄屏改为自适应单列；点文件后的预览/编辑改成全屏浮层（带关闭按钮，未保存修改仍会确认），不再占用右侧一列；浮层以本页为定位上下文（`absolute`，不再压住宿主网页版头部），并在窄屏隐藏编辑器顶部的「大小 · 权限 · 修改时间」一行
- 隐藏 Monaco 在 iPad / 触屏 UA 下自带的悬浮键盘按钮（`iPadShowKeyboard`，点了不会按预期唤出输入法）
- 「新建/编辑主机」表单去掉「SSH Agent」认证方式（旧数据在表单里按「密码」展示，底层类型与存储保留；`vault/store.ts` 的四个 switch 顺带补 `default` 兜底），并修正窄屏表单单列排布
- 「添加工作区」弹窗：窄屏改单列并收紧高度预算（左栏限高、底栏竖排），避免输入框与按钮被挤出屏幕
- 接管「添加工作区」的优先级由 -200 降到 -1000，注册回调加 try/catch 与「head 是否为自己」自检——针对网页端被 dsh-bridge 抢占弹窗的问题（dsh-bridge 用 -10、dsh-remote 用 -100，宿主规则是 priority 最小者渲染）
- 修复：公网访问时「添加工作区」仍弹出 dsh-bridge 的弹窗。根因有两条：① 动态包的 priority 会被宿主运行器改写成页内递减计数，-1000 不生效——改为「不是 head 就重注册」直到压过 dsh-bridge，并订阅插槽变化随时抢回；② dsh-bridge 在 document 捕获阶段按按钮文字截走点击（`stopImmediatePropagation`），宿主根本不会打开插槽——改为在更早的 window 捕获阶段临时中和按钮的 aria-label，事件照常交给宿主（仅在开启接管时生效，见 `workspace/bridge-compat.ts`）
- 修复：移动端「添加工作区」进入盘符后目录列表无法滚动、只显示前几行（窄屏单列用的 grid + 自适应高度让列表拿不到有限高度）——改为固定高度的纵向 flex，目录列表独立滚动
- 修复：手机上点左侧「远程工作区」进入本页时，抽屉图标收成窄栏但抽屉容器仍然打开（装了 dsh-bridge 时抽屉容器由它的 `body.dsh-drawer-open` 控制）——收起时两边一起收
- 手机上从抽屉里点「添加工作区」打开弹窗后，自动收起抽屉（同样同时收宿主与 dsh-bridge 两侧）

## 0.9.1（2026-09-29）

- 修复：浏览器 bundle 注册到 `window.__ModuleLoader__` 的 id 仍写死旧包名，宿主 `dsh-client-modules` 按包名核对不通过（`loaded without registering "<id>"`），会让 DSH Desktop 直接启动失败（0.8.0 / 0.9.0 都受影响）；现改为从 `package.json` 现读包名，并补冒烟断言 `ModuleLoader 注册 id = 包名` 兜住这类改名漏改

## 0.9.0（2026-09-29）

- 适配 DSH 0.2.0-rc.1 内核：`peerDependencies` 里 `@deepseek-ai/dsh-*` 的范围由 `^0.1.5-rc.2` 改为 `^0.1.5-rc.2 || ^0.2.0-rc.1`（旧内核仍可安装；0.2.x 内核不再被宿主判定为不兼容而禁用插件）
- 开发依赖（`@deepseek-ai/*`）同步升到 0.2.0-rc.1，README 的依赖表注明同时兼容 0.1.x / 0.2.x

## 0.8.0（2026-09-29）

- 包名由 `dsh-workspace` 改为 `@yh4922/dsh-workspace`（npm 上原名已被他人占用）；`cordis.patch.yml` 里 insert 的 name 必须与包名一致（否则插件加载不到），远程清单的身份名 `PACKAGE` 也一并对齐
- 发布流程新增发布到 npm（`registry.npmjs.org`，`publishConfig.access=public`），并在 GitHub Release 额外上传固定文件名 `dsh-workspace.tgz` 供不带版本号的安装地址使用
- 安装说明改为不带版本号：主推 `dsh plugin add @yh4922/dsh-workspace`，补充升级方式与旧包名迁移说明

## 0.7.7（2026-09-29）

首个公开发布版本。以下为自 0.7.2 以来的变化，更早的版本仅为本地开发版本。

- 远程工作区页面新增「全局配置」页签：接管「添加工作区」、自动解锁两个开关移到这里（标题栏只保留上锁 / 更多）
- 「全局配置」里新增「关于」：版本、作者、许可证，以及仓库、更新日志、版本发布、使用说明、问题反馈的链接
- 修复：「接管添加工作区」开关被撑变形、挤出可视区，且开关旁没有文字说明
- 远程文件、远程 Git 在宽屏分栏时，左侧列表宽度可拖动调整：最小 240px、右侧至少保留 320px；双击恢复默认，按面板分别记住
- 远程文件 / 远程 Git 的复制提示改为浮窗，不再插在列表顶部造成抖动
- 添加工作区弹窗：远程主机按分组树形展示；选中主机显示「连接中」、不阻塞界面、失败可重试；「此电脑」「远程主机」可展开收起
- 修复：远程工作区页面被宽内容撑开

## 0.7.2

- 远程文件树、Git「文件」页与改动列表加右键菜单（重命名 / 复制 / 粘贴 / 复制路径 / 暂存 / 放弃等）
- 修复：Agent 运行时远程 Git 面板反复刷新、关掉右侧预览

## 0.7.1

- 主机 / 分组弹窗加宽；分组表单精简为名称 + 父级分组；分组下拉支持筛选与新建
- 主机可拖到分组里换分组

## 0.7.0

- 重做「添加工作区」弹窗：左侧本机快捷位置、盘符与远程主机，右侧目录浏览（上一级、面包屑、路径输入）
- 接管开关即时生效，不用刷新

## 0.6.x

- 0.6.4：远程 Git 统一为 文件 / 改动 / 历史 三个页签
- 0.6.3：分支切换移到顶部下拉（筛选、刷新、一行式提示）
- 0.6.2：可为每个会话设置默认查看的分支
- 0.6.1：远程文件 / 远程 Git 界面样式优化（统一图标、状态徽标、分叉图引用胶囊）
- 0.6.0：保险箱「在本机记住」自动解锁（Windows 使用 DPAPI）

## 0.5.x

- 0.5.4：改动页自动刷新；diff 可「查看源文件」
- 0.5.3：检出在另一个 git 工作目录的分支可直接修改与提交；修复会话顶部标签不出现
- 0.5.2：修复 diff 左右 / 上下切换、右侧内容不更新
- 0.5.1：查看分支时可编辑与提交（未检出分支经临时索引提交）
- 0.5.0：远程文件 / 远程 Git 自适应分栏；会话顶部新增「远程文件」「远程 Git」标签

## 0.4.x

- 0.4.1：分支改为只读查看（不检出）
- 0.4.0：远程 Git 面板：改动、diff、分支、带分叉图的历史

## 0.3.x

- 0.3.1：Markdown 预览；离线安装脚本自动关闭 DSH
- 0.3.0：远程工作区右侧栏：远程文件查看编辑、远程文件树、SSH 终端；HTML 预览

## 0.2.x

- 0.2.1：修复远程会话的 write 写到了本机
- 0.2.0：远程工作区绑定、Agent 远程工具（read / write / edit / glob / grep / bash）、添加工作区弹窗

## 0.1.x

- 主机与分组管理、凭据保险箱、SSH 连接池（跳板、代理、指纹校验）、交互式终端、SFTP 文件浏览、Monaco 编辑器
