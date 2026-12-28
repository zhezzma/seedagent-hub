# 微信消息通道

把微信好友/群聊消息接入 agent 会话：手机上发消息就是给 agent 下指令，回复直接推送到微信。支持会话路由与图片收发。

## 怎么用

1. 在 Web 管理界面进入微信通道页面，点击登录；
2. 用微信扫描二维码完成登录（`POST /api/extensions/channel-wechat/login/start` 生成二维码，`login/wait` 等待扫码确认）；
3. 登录成功后，微信里的每条私聊/群聊消息会路由到对应 agent 会话，agent 回复自动发回微信。

## 微信内命令

| 命令 | 作用 |
|---|---|
| `/agents` | 列出可用 agent |
| `/agents <agentId>` | 切换当前会话路由到的 agent |

## 注意

- 需要已配置可用的 agent；未用 `/agents` 切换时按默认路由规则分配；
- 图片消息会作为图片附件进入会话，agent 也可通过图片回复通道发图；
- 语音消息：服务端转写文本（voice_item.text）可直接当文本处理；无转写时提示暂不支持；
- 引用回复：被引用内容的 title/内嵌文本会拼入 prompt（仅 svr_id 无内联内容的引用显示占位提示，完整还原需 quote-store，见下）；
- 长回复期间每 5s 续发“正在输入”，回复结束/异常时发送 cancel 清除滞留状态；
- **流式形态为分块流（多条消息分段到达）**：ilink 开放协议不支持真流式（同气泡更新）。已实测（2026-09）：① 同 `client_id` 重复发送被服务端幂等去重（第二条不投递）；② 不同 `client_id` 的 `message_state=GENERATING` 消息在微信端各自独立显示、不聚合替换。`GENERATING` 状态无可用流式语义，协议上限即分块流；
- 消息处理失败时给用户发送分类提示（下载失败/处理失败），不再静默；
- 本扩展主要为 Web 宿主设计，TUI 模式下不提供扫码界面。

## 上游同步基线

协议实现基于 [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin) `2.4.9-beta.0`（2026-09-08）同步：

- `get_bot_qrcode` 改为 POST 并携带 `local_token_list`（最新优先）；登录轮询支持 `binded_redirect`（复用本地凭据，含未绑定账号）、`scaned_but_redirect`（IDC 切换轮询主机）、`need_verifycode` / `verify_code_blocked`（明确报错，配对码输入链路未实现）；
- `base_info.bot_agent`、`iLink-App-Id` / `iLink-App-ClientVersion`（协议基线 2.4.9 编码值）请求头、uint64（message_id/msg_id/svr_id）无损 JSON 解析、`notifyStart` / `notifyStop`、getUpdates 外部中止信号与三分支响应处理（业务码错误不消费 msgs/buf）、getconfig 按用户缓存、CDN 上传重试（3 次 + 4xx 短路 + `x-error-message`）与 `upload_full_url`、入站 `media.full_url` 优先与 AES key 双格式兼容、入站媒体 100MB 上限；
- `errcode -14` 按上游 session-guard 语义处理：暂停 1 小时后自动重试（出站 fail-fast），不销毁登录态；
- 出站长文本按 4000 字符切片发送；每个 peer 的状态由扩展保存为 `<DATA_DIR>/extension-data/channel-wechat/peers/<UTF-8 十六进制 ID>/state.json`，通过宿主凭据文件接口按配置加密。
- 不兼容旧 `state.sqlite` 及其 SQLite 附属文件，不读取、迁移或回退。旧数据存在时明确拒绝；移走旧库及附属文件后需要重新扫码登录。若需留存旧数据，可先移到数据目录外。

### 安全与创建配置

- `extensions['channel-wechat'].allowPeers`：入站 peer 白名单（微信用户 ID 数组）。配置后仅名单内用户可进入会话；未配置时保持首个发消息者自动绑定（与上游 pairing 语义不同，属简化模型）。
- `extensions['channel-wechat'].defaultModel` + `defaultProvider`：登录自动创建微信专属 agent 时使用的默认模型（也可在扩展设置表单填写，两者需成对配置）。未配置时落到上游 SDK 的默认模型表（不推荐——会按硬编码表序选中带认证的第一个 provider）。
- **登录成功即创建专属 agent**（含默认 name/description/disabledExtensions/默认模型）并绑定扫码用户，客户端立即可见、可配置后再聊天；不再等到首条消息。
- 新建 agent 默认禁用不适合微信渠道的扩展（仅交互/面板类）：`question`、`questionnaire`、`permission-gate`、`tasklist`。其余扩展（含 `superpowers`、`shell-gate`、`memory`、`subagents` 等）全部保留。

上游未同步的大特性（需要额外基建，待定）：SQLite 引用消息还原（quote-store，含 partial-quote 局部引用——依赖全文缓存数据源）、文件/视频消息下载、语音 silk 转码、工具调用进度消息（run_id）、登录配对码输入链路、出站远程 URL 图片（需 SSRF 防护设计）。
