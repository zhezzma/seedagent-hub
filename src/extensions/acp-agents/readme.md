# acp-agents — 把 ACP agent 当工具调用

把 **ACP（Agent Client Protocol）** agent 接进 seedagent：seedagent 站在 **client（编辑器位）**，把 Antigravity、Claude Code、Codex 这类 ACP agent 当子进程拉起，委托任务、只把最终回答带回本会话。对标 Zed 的 ACP 集成与 `buihongduc132/pi-acp-agents` 的委派面。

## 为什么是 client 侧

[ACP 官方 introduction](https://agentclientprotocol.com/get-started/introduction)：ACP 标准化「编辑器 ↔ 编码 agent」通信，本地 agent 是客户端拉起的子进程。社区已有的 `pi-acp` 系列是 **agent 侧** adapter（把 pi 包成 ACP agent 给 Zed 用），方向相反；本扩展对标 `buihongduc132/pi-acp-agents`（在 agent 内调用 ACP agent），按 seedagent 的扩展模型落地。

## 快速开始

1. 打开扩展设置里的「ACP Agents」双 Tab 表单：ACP SDK 已随扩展内置打包、开箱即用；在「助手管理」Tab 安装内置助手（Claude Code / Codex 走 npm 装进受管位；Antigravity 在 macOS/Linux 跑官方安装脚本，Windows 展示 PowerShell 官方脚本 `irm https://antigravity.google/cli/install.ps1 | iex` 与「重新检测」），支持启用勾选、检查更新、测试连接与重启连接；在「高级设置」Tab 配置权限策略、超时/回收周期与调试日志（保存后立即热生效）。**安装新助手或开关启用状态后需重启 seedagent**（模型工具表在模块装载时同步构建一次，只依赖装载瞬间的 `PATH`、受管安装位与常见兜底目录）。自己用 npm / brew / winget / 官方脚本装好、命令在 `PATH` 或常见兜底目录（POSIX：`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；Windows：`%LOCALAPPDATA%\agy\bin`、`%LOCALAPPDATA%\Microsoft\WinGet\Links`、`%USERPROFILE%\.local\bin`）也会在装载期自动识别；若可执行文件仅存在于 POSIX 登录 shell 或 Windows 注册表 `PATH`（不在服务初始 `PATH` 与上述兜底目录中），启动后后台异步运行的 `refreshSystemPath()` 会将其补登记进运行态连接池（`acp_status` / `acp_login` / `acp_fanout` / 设置页「测试连接」立即可用），对应的独立 `acp_<alias>` 工具则需重启 seedagent 生效。
2. 第一次用某个 agent 时在对话里说「登录 Antigravity」：模型调用 `acp_login`，登录进程的提示（网址 / 验证码说明）会回到对话里，你把验证码告诉它、它再交一次即完成。
3. 直接说「让 Claude Code 把这个仓库的 TODO 清了」：模型调用 `acp_claude`。客户端里它以**子代理卡片**显示——状态行、工具进度、可回看的完整轨迹。

## 内置预设

| 别名 / 工具名 | 展示名 | 启动命令 | 安装方式（设置卡一键，或手动） |
| --- | --- | --- | --- |
| `agy` / `acp_agy` | Antigravity | `agy acp` | macOS/Linux：`curl -fsSL https://antigravity.google/cli/install.sh \| bash`（`~/.local/bin/agy`）；Windows：`irm https://antigravity.google/cli/install.ps1 \| iex`（`%LOCALAPPDATA%\agy\bin\agy.exe`）；也有 `brew install --cask antigravity-cli` / `winget install Google.AntigravityCLI` |
| `claude` / `acp_claude` | Claude Code | `claude-agent-acp` | npm 包 `@agentclientprotocol/claude-agent-acp` |
| `codex` / `acp_codex` | Codex | `codex-acp` | npm 包 `@agentclientprotocol/codex-acp` |

预设**优先用设置卡装的受管版本**（能显示版本、能一键更新），其次 PATH 上的。同别名写配置即覆盖预设，`disabled: true` 关掉。

## 工具

| 工具 | 作用 |
| --- | --- |
| `acp_<alias>` | 委托一轮任务给某个 agent。工具名后缀按 `[^a-zA-Z0-9_]` 统一替换为 `_`（例如 `config.example.json` 里的别名 `front-end` 对应工具 `acp_front_end`；`status` / `fanout` / `login` 为保留名，清洗后重名的别名会被跳过并告警）。参数：`prompt`、`cwd`、`sessionId`（续接上次会话）、`images`（本地图片路径）、`addDirs`（附加工作区目录）、`model` / `thoughtLevel` / `mode`（单次覆盖；省略则沿用配置默认或 agent 当前值）。 |
| `acp_<group>` | 配置了别名组才有（组名同样按 `[^a-zA-Z0-9_]` → `_` 清洗，且不得与保留名或已有 agent 工具名冲突）：同一个任务交给组里多个 agent。`failover` 按顺序换人（前一个连不上 / 要登录 / 熔断才换）；`race` 并行、首个成功者胜。 |
| `acp_fanout` | 同一任务同时发给多个 agent（各自新开会话），结果并列返回——交叉验证、比较方案。 |
| `acp_status` | 各 agent 的安装 / 默认配置 / 已探测可选模型·思考深度·模式 / 连接 / 会话 / 熔断 / 登录方式，以及别名组。 |
| `acp_login` | 登录 / 登出：`{alias, method?}` 发起；终端型登录返回提示后用 `{alias, code}` 交码；`{alias, cancel: true}` 取消；`{alias, logout: true}` 登出（v2）。 |

**会话**：每次调用默认新开 agent 会话（不带历史、互不排队）；把结果末尾的 `sessionId` 传回可续接（上下文连续）。会话按 seedagent 会话隔离，闲置 30 分钟回收。

**稳定性**：握手超时 60 秒（agent 起来了却不应答——典型是卡在交互式登录）；一轮里 5 分钟没有任何更新判定卡住，取消并重启该 agent；agent 进程崩溃后在途调用报「连接已断开」，下次调用自动重新拉起；连续 3 次连不上熔断 60 秒（到点放行一次试探）。

**显示**：`acp_*` 的工具 details 采用通用 `AgentTraceDetails` 形状，轨迹侧车写到 `DATA_DIR/extension-data/acp-agents/traces/<会话>/`，经自有事件 `ext.acp_trace` 实时推送，并由本扩展自有只读路由 `GET /api/extensions/acp-agents/sessions/:sessionId/traces/:subId` 提供历史回放——与 `subagents` 扩展完全解耦，即使禁用 `subagents` 扩展也不影响 ACP 卡片与轨迹抽屉使用。

## 配置

`application.json` 的 `extensions.acp-agents` 段，完整样例见 [`config.example.json`](./config.example.json)：

| 字段 | 说明 |
| --- | --- |
| `agents.<alias>` | 自定义 agent：`command` / `args` / `env` / `cwd`；或 `preset: "claude"` 借内置启动方式；支持 `model` / `thoughtLevel` / `mode` 配置新会话默认值（热生效，优先级：单次传参 > 配置默认 > agent 默认）。与内置预设同别名即覆盖。 |
| `agents.<alias>.protocol` | `"v1"` / `"v2"`：强制协议版本（缺省协商：v2 优先，对端只认 v1 时回退）。某个双栈 agent 的 v2 模式出问题时的逃生门。 |
| `groups.<name>` | `{ agents: [...], strategy: "failover" \| "race" }`：生成一个 `acp_<name>` 工具。成员必须是已启用的 alias。 |
| `promptTimeoutMs` | 单轮总时限，默认 10 分钟；到点取消并在结果里说明。 |
| `idleTimeoutMs` | 会话闲置回收，默认 30 分钟；0 不回收。 |
| `handshakeTimeoutMs` | 握手超时，默认 60 秒。 |
| `stallTimeoutMs` | 卡住判定，默认 5 分钟；0 不检测。 |
| `debugLog` | `true` 时把每个 agent 的协议帧写到 `DATA_DIR/extension-data/acp-agents/logs/<alias>.log`（单帧 4000 字符截断、1MB 轮转）。**注意内容范围**：会明文记录提示词、文件内容、工具 diff、终端输出及 stdout 杂行，仅对常见敏感字段名（如 `apiKey`/`token`/`secret`/`password`/`authorization`）、`env` 字段值与 `Bearer ` 值前缀脱敏；仅排障时临时开启，用完建议关闭并经 `DELETE /agents/<id>/log` 清空。 |
| `permission` | agent 的权限请求怎么答：`ask`（默认，等价拒绝本次）/ `allow` / `reject`。见下节。 |

**改 agent 清单（新增 / 删除 / 开关预设启用） / 别名组 / 装了新 agent 需重启**（工具表在装载时构建）；以下配置保存后无需重启 seedagent，经 `configManager.onChange` 热同步：
- **不重启子进程直接热生效**：`promptTimeoutMs`、`idleTimeoutMs`、`stallTimeoutMs`、`handshakeTimeoutMs`、`debugLog`、各 agent 的默认 `model` / `thoughtLevel` / `mode`，以及权限策略 `permission`（每次请求重读）。
- **热重启该 agent 连接（会断开其活跃会话）**：修改已有 alias 的启动参数（`command` / `args` / `env` / `cwd` / `protocol`）时会立即重建并重启该 agent 子进程，原活跃会话上下文会丢失。

## HTTP 端点

挂在 `/api/extensions/acp-agents/*`（沿用后台鉴权）：

- `GET /state`：各预设的安装 / 启用 / 连接状态与别名组；`?latest=1` 另查 npm 最新版。
- `GET /settings` / `PUT /settings`：读写扩展设置（预设启用/默认模型与高级超时、权限、调试日志）。
- `POST /agents/<id>/install`：安装 / 更新到受管位（只在用户点击时发生，没有后台自动安装）。
- `POST /agents/<id>/refresh` / `POST /agents/<id>/check-update`：重新检测安装态 / 查询 npm 最新版。
- `POST /agents/<id>/test`：测试与该 agent 的连通性（重置熔断、完成握手并返回协议版本 / 自述 / 登录方式；支持内置预设与已配置/已登记的自定义 alias）。
- `POST /agents/<id>/restart`：重启该 agent 的子进程连接并重置熔断（支持内置预设与已配置/已登记的自定义 alias）。
- `GET /agents/<id>/log?bytes=65536` / `DELETE /agents/<id>/log`：调试日志尾部 / 清空。
- `GET /sessions/<sessionId>/traces/<subId>`：轨迹历史回放。

## 权限请求（已知边界）

agent 发来 `session/request_permission`（改文件 / 跑命令前的确认）时，按 `permission` 配置作答。**`ask` 目前等价于「拒绝本次」**：权限请求到达时 `acp_*` 工具正在等待 agent，模型回合被占用，无法再向用户提问。要放行请设 `allow`，或在 agent 自己的权限配置里预授权。

## v1 的文件与终端透传

ACP v1 允许 agent 把「读文件 / 写文件 / 起终端」交给 client 做（`clientCapabilities.fs` / `terminal`）。本扩展声明了这两项能力并实现：文件读写**只允许落在该会话的工作目录与附加目录内**（按 resolve 后的路径比较，`..` 与同名前缀的兄弟目录都拦），终端是用户的 shell、不设目录限制；终端输出会流回那一轮的事件与轨迹。ACP v2 已移除这套透传，在 v2 连接上不声明也不注册。

## 登录

协议定义了两类登录方式，`acp_login` 都支持：

- **终端型**（agent 报 `type: "terminal"`，且只在本端声明了 `auth.terminal` 能力时才报）：client 用 agent 的启动命令加方式自带的参数另起一个交互进程，退出码 0 即成功。我们的交互形态是对话原生的三步：发起 → 把提示转述给用户 → 用户给出验证码后带 `code` 再调一次。
- **agent 自处理**（浏览器授权、API key 等）：把方式 id 发给 agent（v1 `authenticate` / v2 `auth/login`），agent 打到 stderr 的提示经工具输出流回。

agent 没报任何登录方式却要求登录时，退回预设里的登录命令（如 `agy acp --login`）。

## 文件

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 入口：工具表（委托 / 组 / fanout / 状态 / 登录）、轨迹接线、运行态登记 |
| `presets.ts` | 内置预设（启动方式、安装来源、登录命令）与可执行文件探测 |
| `config.ts` | 配置读取、agent 清单解析、别名组解析 |
| `acp-sdk-runtime.ts` | 内置打包的 `@agentclientprotocol/sdk`（v1/v2 具名导入 + 测试注入）与公共结构类型 |
| `acp-client.ts` | 连接层：拉起子进程、握手（超时 / 分类 / v2→v1 回退）、stdout 噪声过滤、崩溃防护、登录方式归一化 |
| `session-pool.ts` | 进程 / 会话池：事件流、图片与附加目录、模型 / 模式、卡住检测、后台闲置清扫、崩溃自愈、熔断与配置热更新 |
| `client-capabilities.ts` | v1 的 fs / terminal 能力实现（路径校验、终端生命周期） |
| `auth.ts` | 登录流程（终端型 / agent 自处理 / 预设退路） |
| `trace-writer.ts` | 子代理同构的轨迹：details、侧车文件、增量推送载荷 |
| `options-cache.ts` | 已探测的会话选项缓存（模型 / 思考深度 / 模式，落盘到 `extension-data/acp-agents/options-cache.json`） |
| `debug-log.ts` | 协议帧日志（截断、轮转） |
| `shell-env.ts` | 启动时并入 POSIX 登录 shell PATH 与 Windows 注册表 PATH（设置页「重新检测」也会同步 Windows 注册表 PATH） |
| `src/shared/win-process.ts` | （仓内公共模块）Windows 子进程 `cmd.exe` 参数安全转义、`.cmd/.bat` 批处理解析、可执行文件探测与 `taskkill /T /F` 进程树强杀 |
| `installers/adapter-installer.ts` | agent adapter 的受管安装（npm 型 / 官方脚本型、回滚与 `.bak-*` 自愈）与最新版查询 |
| `registry-state.ts` / `server-routes.ts` / `settings-routes.ts` / `ui-src/SettingsPanel.vue` / `ui-src/AcpPresetCard.vue` | 运行态汇总与连通性探测、HTTP 端点、双 Tab Vue 设置界面 |

## 协议实现注记

均由端到端测试（`tests/extensions/acp-agents/`，真实子进程 + 官方 SDK）实证：

- `ndJsonStream(output, input)`：**第一参是写端**（子进程 stdin）。
- **协议版本协商**（2026-12 对三家 adapter 实测）：claude-agent-acp / codex-acp 用 SDK 的 `agentProtocolRouter` 双栈（client 请求 2 就给 v2）；Antigravity（`agy acp`）与 Gemini CLI 钉在 v1。协商点在 `initialize`：v2 client 收到 v1 形状的应答会直接抛错并关连接，所以回退 = 重拉子进程按 v1 握手（`connectAcpAgent`）。
- 回退只认两种实证过的失败形态（`isNotV2Agent`，与 Zed 的判定同款）：① 对端回了 v1 形状的握手应答 → v2 client 抛 `ZodError`——没有路由器的 v1-only agent、以及「挂了官方路由器但只注册 v1」的过渡形态都是它；② 对端按规范明确拒绝：`-32022` + `data.supported` 含 1 且不含 2（只认 v1）。`supported` 里有 2 或没有 1 都不回退（换了版本也没用）。命令不存在、子进程秒退、连接关闭等与版本无关的失败**不回退**（不白拉第二次）。
- v2 与 v1 的行为差异与统一收口（`session-pool.ts` 的 `drive`）：v2 进度只有 `tool_call_update`（没有 `tool_call` 变体）；回合由 `state_update: idle` 收尾，停止原因在这个更新里（可为 null，还多了 `error` 与自定义值）；`prompt` 的应答只带 `messageId`，**更新与 idle 可能排在应答之后**。为避免丢掉队列中尚未读完的尾部更新，当前实现将 **v1 与 v2 统一由 `nextUpdate()` 的 `stop` 消息收尾**（SDK v1 的 `prompt()` 会在应答后把 `stop` 压入更新队列末尾，不在 `promptPromise.then` 抢跑落幕）。
- 文本按 `messageId` 聚合，照抄 SDK `readTextUntilIdle` 的语义：`agent_message_chunk` 追加到自己的消息号上，整条 `agent_message` 替换同号内容（**不带 content 的整条消息只登记消息号**，不清空已有分块）；最终文本按消息首次出现的顺序拼接。v1 只有分块，等价于按号追加。
- `session/cancel` 是 client → agent 的 **notification**（无应答），不是 request；agent 以 `stopReason: "cancelled"` 结束本轮作间接确认。
- agent 在应答 `initialize` 前对所有请求回 `-32600`（协议门禁）。
- 握手失败时错误信息带出 agent stderr 尾部（最近 50 行），用于定位「命令不存在 / 未登录 / 参数错」。
- `ToolExecutionApi` 自身即 `DocumentReader`（`api.snapshot`，无 `api.read`）——会话身份编码 `encodeSessionIdFromConversationId(api, …)` 与 image-gen/hooks 同款。
- 同一 alias 的并发首连共用同一个建槽 promise——否则每个调用各拉一个子进程（`__stats__` 的 pid / session 清单可证）。
- `session/close` 是 agent 的**可选能力**（`sessionCapabilities.close`）。`ActiveSession.dispose()` 只停本地路由，**不会**关 agent 侧会话；真要释放得发 `session/close`。
- 取消 prompt 回合用 `session/cancel`。`SendRequestOptions.cancellationSignal` 是 JSON-RPC 层的 `$/cancel_request`，不是同一件事。
- pi-durable 的 `ConversationId` 是带品牌的 number、工具执行 `context.abortSignal` 可为 `undefined`——接工具参数时要 `String()` / 给缺省信号。
- `ActiveSession.nextUpdate()` 的消息判别值是 `kind: "session_update"`（不是 `"update"`）与 `kind: "stop"`；stop 的形状两版不同（v1 带 `response`，v2 直接带 `stopReason`）。`SessionUpdate` 的变体清单 v1 / v2 不同（v1 共 19 个），`content` 的形状随变体而异（文本块是对象、工具调用是数组），读取前必须运行时判别。
- **思考流**（`agent_thought_chunk` / v2 的整条 `agent_thought`）：ACP v1/v2 均携带标准 `ContentBlock`（`type: "text"`），由 `sessionUpdate` 判别值区分思考与正文。本侧按 `(kind, messageId)` 分槽聚合（对齐 Zed `keyed_message_location`）：chunk 追加，v2 整条 `agent_thought` 替换同槽位内容；思考块进轨迹（`thinking`），最终文本只拼 `text` 块、不含思考。
- **notice**（两版）：转成 `agent_notice` 事件 → 轨迹文本行 + `api.output` 转述给模型。v1 需在 initialize 声明 `session.notices` 能力 agent 才发（本侧照 Zed 声明）。
- **工具调用的结构化内容**（`tool_call_update.content` 与 v2 的 `tool_call_content_chunk`）：diff（v1 整段替换 `{path, oldText?, newText}`；v2 `{changes, patch?}`——patch 优先，git 补丁进 diff 代码块）、文本块（`{ type: "content", content: ContentBlock }` 单对象，同时兼容数组）、终端 / 会话引用，按 `toolCallId` 累积并 markdown 化后在终态（`completed`/`failed`/`cancelled`）进轨迹的工具卡结果。v2 的路径在 `changes[].path`（顶层没有 path）。
- **上下文压缩**（`compaction_update` / `compaction_summary_chunk`）：进度与摘要成为轨迹行。v1 需声明 `session.compaction`（本侧已声明）。
- **plan**（v1 整条 `plan` / `plan_update` / `plan_removed`）：v1 需声明 `plan` 能力（本侧已声明——此前处理了 `plan_update` 却没声明能力，agent 根本不会发，是死代码）。
- **`config_option_update`（两版）**：选项清单中途变化（模型上新 / 改名）会刷新会话选项，之后的 `model` 参数按新表校验。
- **输入能力采集**（两版位置不同：v1 `agentCapabilities.promptCapabilities` 布尔、v2 `capabilities.session.prompt` 对象存在即支持）：agent 未声明支持图片时，`images` 参数被过滤并在 `note` 里注明（对齐 Zed 输入框的判定）。
- **登出**（仅 v2 `auth/logout`）：`acp_login` 加 `logout: true`。v1 协议没有该方法，返回指引文本。
- v2 的 `state_update` 变体里 `error` 是 `Error` 对象（v1 compaction 的 `error` 是 string）——同名字段两版形状不同，与 `size` 同款坑，本地类型放宽为 `unknown`、读取处运行时判别。
- SDK（`@agentclientprotocol/sdk@2.15.0` + `zod`）已直接打包进 `index.cjs`（默认入口为 v1，`./experimental/v2` 为 v2），无 vendor 与根 `node_modules` 之间的 `ZodError` 分裂。

## 测试

`tests/extensions/acp-agents/`：

| 文件 | 覆盖 |
|---|---|
| `session-pool.test.ts` | 握手、更新流聚合、进度；会话按任务线划分——默认新开无历史、传 sessionId 续接（agent 侧记到第 N 条）、续接沿用创建时的 cwd、会话即命名空间、未知句柄报错、并发不排队且单子进程、同会话串行不重叠、闲置回收 / `0` 不回收；取消、反向权限（allow / reject / 未注册）、启动失败；**协议版本**——六类对端的协商结果（双栈 → v2、v1-only → 回退 v1、只认 v2 → v2、只注册 v1 的路由器 → 回退 v1、按规范拒绝 v2 且只认 v1 → 回退 v1、拒绝 v2 但也不认 v1 → 不回退）、回退只在首连发生（记数包装脚本实证拉起 2 个子进程）、与版本无关的失败不回退；v2 文本聚合（整条替换同号分块不重复、多消息交错按首次出现排序） |
| `extension-load.test.ts` | 真实 extension-loader 装载（`resolveExtensionEntries` → `loadExtensionModule` → `readExtensionExport`）：工具表、disabled 过滤、alias 字母序、非 deferred 直达模型工具表；真实执行工具，断言模型收到的结果文本与会话句柄，以及「默认新开 / 传回 sessionId 续接」的模型视角链路；**内置预设**——PATH 桩住后零配置（PATH 上有 agy）也有 `acp_agy` 且真能调用、同别名覆盖 / 禁用 / `preset` 简写 |
| `config.test.ts` | 清单解析（纯逻辑）：预设注册表的启动命令、PATH 探测（顺序 / 无执行位 / 同名目录 / 空段 / win32 PATHEXT）、零配置自动启用、同别名覆盖、禁用、显式命令不探测、`preset` 简写、配置写错的原因与日志 |
| `acp-sdk-runtime.test.ts` | 内置打包的 v1 / v2 SDK 入口导出与 `setAcpSdkForTests` 覆盖/恢复 |
| `settings-routes.test.ts` | `GET`/`PUT /settings` 校验与精度保持、`/agents/:id/{refresh,check-update}` 与状态文案助手 |
| `options-cache.test.ts` | 已探测会话选项（模型 / 思考深度 / 模式）落盘缓存的读写、清洗去重、空响应不覆盖、原子写入与损坏文件降级 |
| `acp-client.test.ts` | 连接层（真实子进程）：握手超时并回收、stdout 噪声过滤、崩溃时请求干净失败、启动失败分类、登录方式归一化、能力声明透传、帧钩子 |
| `auth.test.ts` | 登录流程：终端型（输出流回 → 等码 → 交码 / 错码 / 超时 / 取消）、agent 自处理（v1 authenticate / v2 auth/login）、不认识的方式、连不上、预设登录命令 |
| `debug-log.test.ts` | 协议帧日志：关闭态空操作、帧格式、截断、轮转、尾部读取、清空 |
| `shell-env.test.ts` | 登录 shell PATH 捕获：成功 / 无 shell / Windows / 非零退出 / 超时 |
| `adapter-installer.test.ts` | adapter 受管安装：受管位优先于 PATH、npm 命令形态、失败带输出尾部、超时、官方脚本型、最新版查询 |
| `client-capabilities.test.ts` | v1 fs / terminal 能力：路径校验、读写、终端全流程、中止、真实 SDK + 假 agent 端到端 |
| `trace-writer.test.ts` | 轨迹写入器：details 形状、状态行、增量游标、侧车文件与清理、非法 id |
| `server-routes.test.ts` | HTTP 端点：状态、安装成功 / 失败 / 未知 id、日志读取与清空 |
| `routes.test.ts` | `activate(ctx)` 返回形状与 HTTP 子路由挂载（及释放清理） |
| `acp-sdk-compat.ts` | 类型哨兵（已纳入根 `tsconfig.json`，随 `npm run typecheck` 常驻校验）：本地结构类型必须容纳真实 SDK 的 v1、v2 对应类型 |
| `fake-acp-agent.mjs` | 官方 SDK `agent()` 实现的假 agent（stdio NDJSON），**有状态**（按 sessionId 记轮次、协议版本与关闭）。环境变量 `ACP_FAKE_PROTOCOLS` 决定它扮演哪类真实对端：`auto`（缺省，官方 `agentProtocolRouter` 双栈，同 claude / codex）/ `v1`（同 `gemini --acp`）/ `v2`（只认 v2）/ `router-v1`（挂了路由器但只注册 v1）/ `rejects-v2`、`rejects-all`（在 SDK 之前截下 initialize，按规范回 -32022 + `data.supported`，分别是 [1] 与 [3]）。模式 echo / multi / permission / hang / slow / rendezvous；prompt 为 `__stats__` 时回 agent 侧状态 JSON。 |
| `fake-acp-caps-agent.mjs` | 面向 v1 `fs/*` 与 `terminal/*` 能力测试的假 agent（供 `client-capabilities.test.ts` 端到端验证读写边界校验与终端生命周期） |

**装载测试不可省**：只直接 import 模块的单测会绕过 loader 的 jiti 转译路径。`resolveAgents().agents` 的排序比较器曾按 entry 元组解构已 map 成对象的数组，`≥2` 个 alias 才触发——单 alias 的单测全绿，是装载测试（3 alias）抓出的。

**探测类测试要桩住 PATH**：内置预设按 PATH 探测，装载测试每个用例都把 `PATH` 换成空的临时目录（要用预设时往里放包装脚本）——否则「未配置时工具表为空」这类断言会随「这台机器装了什么」翻车。

**2026-12 第二轮（对齐 Zed / pi-acp-agents）新增，均经 SDK 2.12.1 的 schema 与端到端测试核实：**

- **登录方式的字段两版不同**：v1 用 `id`、agent 型不带 `type`、`env` 是对象；v2 一律 `methodId` + `type`、`env` 是 `[{name, value}]`。连接层归一化成 `AcpAuthMethod`。
- **终端型登录方式没有 `command` 字段**：client 用该 agent 的启动配置 + 方式的 `args` / `env` 另起进程。且 agent **只在 client 声明 `clientCapabilities.auth.terminal` 时**才报终端型方式（v1 是布尔，v2 是空对象 `{}`）。
- 登录请求：v1 是 `authenticate`，v2 是 `auth/login`，参数都是 `{methodId}`；终端型方式不能传给它们。「需要登录」是规范定义的 `-32000`（Antigravity 同码同文案）。
- **`session/set_mode` 只存在于 v1**；v2 只有 `session/set_config_option`，且请求要带 `type: "id"`（v1 直接带 `value`）。应答两版都必带 `configOptions` 数组。选项项的字段名：v1 `id`、v2 `configId`。
- v1 的 `session/new` 请求必填 `mcpServers: []`——必须经 SDK 的 `buildSession` 发，裸 `request` 会被判 `Invalid params`。
- **fs / terminal 方法只存在于 v1 的 ClientApp**：在 v2 连接上 `onRequest("fs/read_text_file", …)` 会在注册时直接抛错（类型层同样不成立，所以本地类型拆出 `AcpV1ClientApp`）。
- `ClientContext.request(method, params)` 对方法表里没有的方法：v1 拿不到规格（内部 `cx` 为 undefined）、v2 直接断言失败——不能跨版本乱发方法。
- 不能把 `context.request` 解构出来调用：它是原型方法，丢了 `this` 就拿不到连接。
- agent 的 stdout 可能混入非 JSON 的横幅 / 进度行，会让 NDJSON 解析器报错：连接层按行过滤，是 JSON 对象才放行。agent 崩溃后 SDK 还会往它的 stdin 写，`EPIPE` 必须有人接住。
- 同一个字段名在两版里类型可以不同：`size` 在 `usage_update` 是数值、在 v2 的 `terminal_update` 是终端尺寸对象；`tool_call_update.kind` 可为 null。本地类型照实声明，读取处按变体判别。
- agent 侧的 zod schema 会给 `clientCapabilities` 补默认值（如 `auth.terminal: false`）——断言到达对端的能力时只比我们声明的字段。
