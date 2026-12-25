# Subagents 扩展

这是一个子代理委派工具扩展，包含一个工具：

- **`subagent`** — 将任务委派给当前 Agent 下定义的子代理（Subagent）

它通过在进程内创建轻量级临时会话（Session）来驱动目标代理执行任务，执行完毕后自动销毁会话释放资源。

---

## Subagent 工具

将任务委派给具有独立上下文的专属子代理。**参数面 v3（破坏性重构）**：两个正交模式 + 统一 action，砍掉了调度包装（parallel/chain）——它们只是 single 的循环编排，LLM 自己做得更好。

> 破坏性升级：旧 mode `single`/`parallel`/`chain`/`resume` 与 `task`/`tasks`/`chain` 字段全部移除。

### 参数面

| 字段 | 说明 |
|---|---|
| `mode` | 可选，缺省 `foreground`（前台，同步等结果）。`background` = 后台（立即返回，自动回传） |
| `action` | 可选，缺省 `spawn`（= 执行/派活）。`resume`（仅前台）：恢复中断任务；`send`/`stop`/`status`（仅后台）：工人管理 |
| `agent` | 子代理：预设 id 字符串，或动态对象 `{"name","systemPrompt",...}` |
| `message` | 任务或消息文本（spawn 的任务 / resume 的追问或补充指令 / send 的追加消息） |
| `session` | resume：精确恢复的子会话 id |
| `name` / `followUp` | 后台工人名 / send 的排队语义 |

### 前台（缺省）—— 同步执行

```json
{"agent": "researcher", "message": "找三个质数"}
{"agent": {"name": "writer", "systemPrompt": "你是科普写手…"}, "message": "写一篇…"}
```

**并行 = 一轮发多个前台调用**（模型原生多 toolCall，天然并发）；**串行 = 依次调用**，把上一步结果写进下一个 message（比旧 chain 的 `{previous}` 模板更灵活——模型自己决定怎么用上下文）。

### 恢复或继续对话（action: "resume"，仅前台）

查看当前分支运行过的前台子代理，或向任意非运行中的前台子代理发消息继续（不限中断态，已完成/无输出/报错/中止均可 fork 承接完整历史）：

```json
{"action": "resume"}                                              // 列出当前分支全部前台子代理及状态（running/completed/error/aborted/interrupted）
{"action": "resume", "session": "34"}                             // 按 id 精确续跑/催办汇报（前台每次返回末尾均附 session=<id>）
{"action": "resume", "agent": "researcher", "message": "补充说明"} // 按名续跑/追问（多候选时列出要求传 session）
{"action": "resume", "session": "34", "message": "把结论整理输出"} // 按 id 精确追问/补充指令
```

仅限当前主会话名下、非运行中、非后台在册的前台子代理；清单按当前分支过滤（含祖先分支历史，排除兄弟分支），且保留续跑链（不再隐藏曾被 fork 过的源）。沿用该子代理当前的模型/思考档（改 .md 或切换主会话模型不影响 resume；要换模型，先在轨迹抽屉里改该子代理）；用量只统计续跑新增。

**后台工人不需要 resume**——它的会话常驻：error/stop 之后 `send` 一条消息即续跑（有完整记忆）。

### 动态子代理模型池

扩展设置中点「添加模型」追加空行，逐行下拉选模型，按需填写别名、勾选适用任务或关闭该行。换模型保留行设置。内置「快速任务」「编程开发」「深度推理」可多选，未选表示通用；说明全局共享、可恢复默认，也可以创建自己的标签。下拉只提供已授权的聊天模型，授权不代表远端服务一定可访问。

- 可以说「让 dev 模型检查这次改动」，也可以在输入框（新对话页和已有会话页均可）输入 `#dev` 确认补全为 `model:beta/family/b`。补全只插入完整引用，不切主会话模型、不发起任务；`@` 仍补全文件。直接传别名按新建时的最新绑定解析，完整引用不会跟随别名变化。
- 动态调用示例：`{"agent":{"name":"review","systemPrompt":"检查回归风险并列出依据","model":"dev"},"message":"检查本次改动"}`。`agent.model` 也可填 `beta/family/b`。同名有歧义时先澄清；点名不可用时停止该次委派，未经同意不替换。
- 自动选择默认开启，未点名时主 AI 可参考标签选择，不是固定路由。关闭后仅点名使用。空池或无合适模型时省略 `model`，继承主会话当前模型，再回退到父 Agent 默认值。预设仍用自己的配置。
- 前台卡显示创建时配置与实际响应模型；后台提交卡只显示创建快照，查看轨迹可见最近一次助手响应的实际模型。已经存在的工人不会随池设置改变。

### 配置生命周期

子代理会话的 `pi.agent` 是它运行配置的唯一来源：

| 时机 | 对 model / thinkingLevel 做什么 |
|---|---|
| spawn（前台、后台新建） | 按模板和继承链推导，写入一次 |
| 主人 PUT | 写入 |
| send、同名复用 spawn | 不动 |
| resume | fork 复制源子会话当前的整份 `pi.agent` |
| 崩溃重放（rerun 找回已建的子会话或 fork） | 不动 |

instructions（身份提示词、技能索引、运行时段）仍在 send、复用、resume 时刷新，与本规则无关。

生效时机（改动从下一次模型请求起生效）：

| 子代理状态 | 生效点 |
|---|---|
| 后台空闲 | 下一条 send 的第一次请求 |
| 运行中（前台或后台） | 同一轮的下一次模型请求（当前回复结束、工具轮跑完之后） |
| 429 退避重试中 | 下一次重试 |
| 正在进行的那次请求 | 不受影响 |
| 已中断的前台子代理 | resume 时 |

主人改配置的入口：轨迹抽屉的「运行配置」行，或 `GET/PUT /api/extensions/subagents/sessions/:sessionId/subagents/:subId/config`。已被 resume 过的旧会话：PUT 照常写入它自己的 `pi.agent`，不重定向到续跑后的新会话——在旧 tab 上改配置不影响之后的 resume。

### 后台模式（mode: "background"）—— 异步自动回传

```json
{"mode": "background", "agent": "researcher", "message": "写一篇 300 字的科普短文"}
{"mode": "background", "agent": {"systemPrompt": "你是科普写手…"}, "message": "写天空是蓝的"}
{"mode": "background", "agent": "researcher", "name": "reader", "message": "长期跟踪 X 项目"}
{"mode": "background", "action": "send", "name": "bg-1", "message": "改成 5 岁版"}
{"mode": "background", "action": "stop", "name": "bg-1"}
{"mode": "background", "action": "status"}
```

语义细则：

- **spawn（action 可省）**：name 缺省自动编号 `bg-1`/`bg-2`…（任务优先——每次 spawn 一个新任务，重复执行同一 prompt 互不干扰）；显式 name = 长期持有工人（同 name 再 spawn 幂等复用，有记忆，本次 agent 配置被忽略）
- **自动回传**：结果完成后作为 `[bg-subagent-report] name=<name> status=<completed|error>` user input 发回本对话（requestId 幂等防重启双发；aborted 无报告）；注入后 WS 广播 `ext.subagent_report`（客户端拉 /messages 兑现报告气泡——idle 期 SSE 已断时对话列表的唯一到达线）。主会话忙碌时的交付时机可在扩展设置表单「后台交付模式」（`config.extensions["subagents"].backgroundDeliveryMode`）切换：默认 `steer`（立即插入，当前工具轮结束后的 `postTools` 边界即注入，不打断正在执行的工具），可选 `followUp`（排队等待，主会话本轮全部结束后交付）。
- **send**：向工人追加消息（会话有记忆；工人出错的续跑也用 send）
- **stop**：中止其当前工作（会话保留，仍可 send）；主会话 Esc 打不到它（background 边界）
- **状态面**：`ext.subagent_state` 双线推送（SSE 快线 + WS 慢线）；轨迹抽屉与前台共用（点击工具卡/面板眼睛图标打开）
- **HTTP 路由**：`GET /api/extensions/subagents/sessions/:id/background`（清单）、`POST .../background/:name/stop`（busy 期可用）

---

### 本地子代理定义（`.md` 文件）

本地静态子代理文件保存在 `data/agents/{agentId}/subagents/*.md`，采用 YAML 前言 +
Markdown 格式：

```markdown
---
name: coder
description: 专注编写高质量代码的专家。
model: anthropic/claude-3-5-sonnet-20241022
thinkingLevel: high
tools:
    - bash
    - write
    - edit
---

你是一个高级程序员，能够执行所有代码编写工作。
在写代码时必须直接使用工具修改文件，而不是把代码输出到对话里。
```

**配置项：**

| 字段          | 必填 | 说明                                                      |
| ------------- | ---- | --------------------------------------------------------- |
| `name`        | ✅   | 子代理名称，调用时通过 `agent` 参数指定                   |
| `description` | ✅   | 描述子代理的作用和专长                                    |
| `model`       | ❌   | 专用 LLM 模型（如 `openai/gpt-4o`），未设置则继承父 agent |
| `thinkingLevel` | ❌ | 子代理思考程度（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），未设置时按 父 session → 父 agent → 系统默认 顺序回退 |
| `tools`       | ❌   | 允许使用的工具列表，未设置则使用默认工具集                |
| Markdown 主体 | —    | 作为子代理的 System Prompt                                |

---

## 轨迹存储（durable SQLite 单一权威源）

子代理会话与主会话共享同一 durable SQLite 存储（`SubagentProfile` 承载父会话归属、
子代理身份与续跑链 `resumedFrom`，`conversation.entries()` 承载完整对话消息与工具调用）：

- **只读轨迹路由**（`GET /sessions/:sessionId/subagents`、`GET /sessions/:sessionId/subagents/:subId?offset=N`）：
  经 `sessionOps.withSessionDocs` 零激活直查 durable SQLite（校验 `SubagentProfile.parentSessionId` 归属），
  按与实时推送同源的 `{ kind: "entry", type: "message", message }` 投影返回增量条目及 `status`/`done`/`turns`。
- **实时增量推送**（`ext.subagent_trace`）：执行期轮询进展并向父会话流扇出增量载荷，与只读路由共用同一 `offset`/`total` 游标口径。
- **生命周期随主会话托管**：不再双写 `DATA_DIR/subagents/` 下的 v4 `.jsonl` / `runs.jsonl` 侧车文件，随主会话树在 durable 存储中统一保留与物理清除。

---

## 文件结构

```
src/extensions/subagents/
├── index.ts                    # pi 扩展工厂：注册 subagent 工具
├── routes.ts                   # 扩展路由注册入口（/api/extensions/subagents）
├── server-routes.ts            # 子代理轨迹只读 API 与运行配置读写 API
├── child-config.ts             # 子代理运行配置（模型/思考档）读写核心（GET/PUT config 路由后端）
├── settings-form.ts            # 默认扩展集设置表单（全局默认扩展集，a2ui）
├── extension-mounts.ts         # 动态子代理默认扩展集读写（application.json 扩展配置区块）
├── package.json                # 扩展清单（元数据 + pi 入口声明，扩展开关 UI 展示）
├── types.ts                    # 共享类型定义
├── utils.ts                    # 工具函数（格式化、并发控制等）
├── executor.ts                 # Subagent 执行器（创建/恢复共用驱动核心 driveChildToSettle）
├── subagent-config-loader.ts   # Subagent 配置加载/保存
└── README.md
```

---

## 扩展化迁移带来的行为变化

- **可被扩展开关禁用**：本扩展以扩展机制加载（`package.json` pi 清单），在扩展开关 UI 中关闭后 `subagent` 工具从 agent 工具列表移除；但子代理轨迹只读 API（`/api/extensions/subagents/...`）与子代理定义 CRUD（`/api/extensions/subagents/agents/...`）不受开关影响，历史轨迹仍可查看。
- **嵌套调用防护（黑名单）**：子会话恒剥离本扩展（`FORCE_REMOVE_EXTENSIONS` 黑名单，优先级最高），无 `subagent` 工具、无 `subagent-catalog` section，物理不可嵌套委派；挂载表单也不列出本扩展（勾选永不生效）。

## 子代理扩展挂载（白名单语义）

子代理可按白名单挂载扩展：**基线零扩展，勾选=挂载**（与 tools/skills 的黑名单语义相反，不共用 inherit/custom 开关）。挂载面是主人的显式决策：`AgentTarget` 工具参数不提供 extensions 字段，LLM 无权自选。

- **预设子代理**：frontmatter `extensions: [id, ...]`（归一化小写、去重）；随子代理编辑表单一起编辑，走 `/api/extensions/subagents/agents` CRUD 的 `extensions` 字段（显式传数组覆盖，空数组=不挂载，未传保留原值）。
- **预设子代理的数据来源切换**：frontmatter `extensionsMode: config` 时，运行时忽略自身 `extensions` 白名单（字段仍保留，切回不丢），改读全局默认扩展集（与动态子代理同源，全局改一次所有 config 模式子代理自动跟随）。缺省/`custom` = 按自身白名单（旧文件行为不变）；非法值容错降级为 custom，路由层对非法入参 fail-loud 400。
- **动态子代理**（LLM 临时创建）：读取全局默认扩展集，存储在 application.json 扩展配置区块（`config.extensions["subagents"].defaultExtensions`，与其余扩展同惯例），通过本扩展的设置表单（`/api/extensions/subagents/settings`）编辑。

### 挂载现状（2026-11 重构后）

白名单已有运行时消费方：子会话创建时 `buildSubagentAgentChange` 按基线（`coding-tools` + `custom-tools`）+ 白名单组装 keepExtensions，黑名单（`subagents`）恒剔、优先级最高；预设/动态子代理的白名单字段与管理界面均为有效输入。子代理身份提示词不再走 `subagent-preamble` section——改用 pi-durable `AgentChange.instructions` 在创建/resume/send/复用边界直写（SYSTEM + 技能快照 + 运行时段），子代理会话内无本扩展的任何 section。
