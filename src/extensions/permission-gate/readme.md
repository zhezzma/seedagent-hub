# 权限门禁

四类权限面 × 三态策略的 per-agent 门禁 + 会话流内审批面板。危险操作按策略放行、询问或拒绝。

## 权限面与三态

| 面 | 覆盖 | 默认 |
|---|---|---|
| 读（read） | `read` 工具 · bash/PowerShell 读命令（cat/ls/grep/git log…；Get-Content/Get-ChildItem/Select-String…） | 允许 |
| 写（write） | `write`/`edit` 工具 · bash/PowerShell 写命令（tee/mv/sed -i/重定向…；Set-Content/Copy-Item/Move-Item/New-Item/Out-File…） | 允许 |
| 删（delete） | bash/PowerShell 删除命令（rm/rmdir/del/sudo/doas…；Remove-Item/ri/erase…、内联脚本删除惯用法） | 允许 + 预填 1 条询问规则 |
| 执行（execute） | 无法归类的 bash/PowerShell 段（fail-closed 兜底面） | 允许 |

- 删面预填仅 1 条（表单可见可删，升级不丢已保存配置）：`sudo *`。递归删等其余危险形态不在默认拦截面，可在面板自配。
- 每面三态默认动作：**允许 / 询问 / 拒绝**（deny > ask > allow，多面取最严）。
- 规则每行 `pattern => allow|ask|deny`：**规则优先于默认动作**——命中规则以规则为准，都没命中才用默认动作。glob 通配（`*` 跨一切字符、大小写不敏感、`\` 与 `/` 等价），**最后一个命中者胜**（先广后细叠加例外）。

## 审批面板

命中「询问」规则时，面板作为 `permission-gate:request` 条目进入**会话流**（不是弹窗）：

- 三个决定：**允许（仅这一次）/ 本会话总是允许 / 拒绝**；附言框（提交 = 拒绝并附言，告诉模型接下来怎么做）。
- 面板**常驻会话流、无限等待**（无超时）：审批绑定实际挂起的工具请求。插入消息不是同意或拒绝；只有处理该审批或中止才能解除等待。已结束的请求不会因为加载历史或重启而重新获得权限。
- 「本会话总是允许」写入会话批准记忆（锚定会话根；独立 fork 不继承）。
- 面板常驻会话流：客户端离线时面板照样落流，回连后可见可点（无限等待语义不变）。

## 策略配置

管理面「扩展管理 → 权限门禁」：按 agent 独立配置四面三态与规则（策略存 durable doc `permission-gate.policy`）。

## 会话模式（v1.2）

输入栏下拉三档粗调，叠加在 agent 基线策略之上（doc：`permission-gate.mode`，锚定会话根，缺省 autonomous）：

| 档 | 语义 |
|---|---|
| 变更前确认（careful） | 写/删/执行三面默认 allow→ask（**只收紧默认值，规则原样**；deny 不动） |
| 自主模式（autonomous） | = agent 基线行为（默认档，零回归） |
| 完全访问（full） | 四面默认与规则的 ask→allow（**deny 硬底不赦免**） |

- **单调性红线**：模式只在 ask↔allow 之间移动，永不触碰 deny（默认值与规则同理）。
- **创建期可选**：新会话页下拉即可选档，随首条消息体（`permissionMode` 字段，模型/思考覆盖同款链路）在 prompt 前落账——首轮 tool call 即读到所选档，无「创建后补切」竞态窗口。
- 任务子会话读自身根：无 doc → autonomous（扩展互不感知，不做父链继承）。
- 切档无 busy 门禁（运行中切 full 解卡是主用例）；模型不能改模式/策略（无工具面）。
- **命令面（v1.2）**：`/permission` 无参回显当前档 + 用法；`/permission <careful|autonomous|full>` 切档（大小写不敏感）。读写与 HTTP 路由同源（`applySessionPermissionMode` / `readSessionPermissionMode`）；命令只在用户输入分发层拦裁（CommandHandler），模型无法触达，「模式只由人改」红线不变。
- HTTP：`GET/POST /api/extensions/permission-gate/:sessionId/mode`（body `{ mode }`）。

## 边界（v1）

- 分类是**词表/信号级**，不做完整 shell 解析：`echo rm -rf` 类拼接不会落删面——可在执行面自配规则收紧。
- 内联脚本只识别常见删除惯用法（`os.remove`/`shutil.rmtree`/`rmSync`/`unlinkSync` 等）。
- 匹配主体不做 cwd 绝对路径解析（仅大小写 + 斜杠归一）。

## 项目终端

- `terminal_list` / `terminal_read` 只检查读取；`terminal_resize` / `terminal_stop` 检查执行；`terminal_delete` 检查删除和执行。
- `terminal_open` / `terminal_send` 是任意交互式 shell 能力，检查读、写、删除、执行四面。输入可能是分段字符或控制键，无法证明具体命令；终端输出也无法证明具体文件来源。不透明能力保守处理相关面的默认策略和所有限制：存在拒绝则阻止，存在询问则沿用原会话审批。允许某个普通命令的规则/历史审批不能授权任意终端能力；终端输出审批也不能授权输入。`full` 仍不能绕过拒绝规则。
- 这是工具能力门禁，不是 OS 文件/进程沙箱；不提供逐字符命令解析或终端凭据隔离保证。
## 智能体通信

- `agent_list` / `agent_result` 只检查读取。委派结果可能来自目标智能体的工具，无法证明具体文件来源，因此 `agent_result` 采用独立不透明读取能力。
- `agent_send` 是跨智能体委派能力（目标可调用工具），在**调用方**检查读、写、删除、执行四面；不解析消息正文来降级权限。相关默认策略或规则有拒绝就阻止，有询问就沿用原审批面板，委派能力与终端、结果读取、普通命令/路径审批互不通用。`full` 仍不能越过拒绝规则。
- 这是调用方的能力门禁，不是智能体身份/数据访问控制模型或 OS 沙箱。目标智能体仍受自身策略约束；请求/结果的所有权、可见范围及可访问的目标由通信扩展独立校验。
- `agent_history_search` / `agent_history_read` 只检查读取，使用独立不透明历史读取审批（不复用委派结果、终端或普通路径审批）；不展示查询词、历史原文或凭据。该能力审批**不代表目标智能体授权**；目标智能体必须另行明确授权其普通会话历史，通信扩展负责限制可检索范围和精确读取。
## 能力文档

`capability_read` 的 `extension` / `skill` 会实际读取文档，使用独立不透明 `capability-docs` 读取审批，不复用普通路径、终端或智能体历史/结果读取审批。明确拒绝优先；询问卡仅展示安全类别/能力标识，不展示文档原文、路径或凭据。`capability_list` 与 `capability_read(kind:"tool")` 仅提供当前模型已可见的元数据，无需新增权限面；该能力门禁不扩大宿主原有可见能力范围。