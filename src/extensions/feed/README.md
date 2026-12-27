# 动态（Feed）

独立、默认关闭的兴趣研究扩展。打开页面、保存兴趣和设置、刷新列表都不发起研究；只有所有者明确触发更新或启用的计划到期才可开始研究。所有业务代码、配置、记录、界面和测试归 Feed；不导入另一个扩展的源码，不在 SeedAgent/SeedCode 写 Feed 专用逻辑。

## 绑定、计划和清理

- 使用同一 Agent 下的独立隐藏研究根；`feed.sqlite` 保存绑定、配置版本、运行回执、待发布稿、帖子、收藏和退役台账。`createScheduledSession` 在原生创建事务写入所有者与 origin。手动和定时均只使用有原生所有权的研究根；历史数据不自动迁移或删除。
- 原生 Pi durable task 的 owner 必须为 conversation 或 task，不能挂在 Agent 上。启用日程时使用一个独立隐藏 `origin.feedClock` 根作为唯一 wake 的 owner（不发起模型，工具为空）；多个每日时间仍由同一原生任务按时钟计划睡眠，不造另一计时器。绑定 Agent 变更或停用后退役旧时钟。旧研究会话上残余 wake 仅撤销，不作为新计划锚。
- 清理只列出已核验归属、非忙碌的 Feed 研究根及其历史退役根；确认时同一交易将当前研究 `sessionId`/`bindingId` 清空并保存待退役 ID，再软删除会话。保留已发动态、收藏、计划和独立 wake 锚。运行刷新/到期时检查空引用，为绑定 Agent 懒创建新研究根；不在清理时提前建立新研究会话。失败恢复只重查持久化的明确退役 ID，不触碰普通会话或其他扩展会话。

## 研究、传输与回执

- 手动更新与计划到期统一使用原生 `submitScheduledInput`（manual / schedule），仅本扩展创建的专属研究根可使用此路径和指定模型。模型选择同 CAS 与输入回执原子提交；不向忙碌会话排队，不触发普通输入钩子。
- `feed_submit` 要求实际 model ToolExecutionApi 同根会话、真实 Agent、准确 claim；原生 LiveDoc 必须仅持有该 claim 的 placed input，且调用 taskId/callId 属于这次 feed_submit。原子暂存持有 native submission ID，只有匹配且已完成的真实输入回执及仍有效授权才发布。重启后直接读原始 native receipt，不凭 staged 宣布完成，不重放未知计费请求。取消只尝试终止确认属于该 claim 的 live input。
- 本轮模型上下文只含当前研究输入及工具回合，不发送旧研究历史；原生 AgentDoc 移除宿主工作区/技能资源段，保留通用权限与脱敏钩子。Feed 通过宿主的 `public-web-search` 工具能力查询绑定 Agent 可用的搜索工具，再加上 `feed_read` 和 `feed_submit`；执行时核验实际选中的工具归属、拒绝歧义，不依赖特定搜索扩展或工具名。`feed_read` 使用 Feed 自己的证据读取器，不调用普通 `web_fetch`；返回有界文本及页面声明的配图候选地址，供模型选择。读取使用宿主系统网络栈的 HTTPS fetch，对初始及重定向 URL 做协议、名称及身份信息校验，并限制单次文章 2MB、单次图 4MB、最多 8 张候选及每批总图 16MB、最多 32 次图片尝试；不接收 active SVG 或含认证信息的 URL，不把源站登录凭据或 Cookie 传给模型。URL 校验本身不能证明实际连接目的地是公网，当前实现没有对所有真实内网目标的拒绝保证。引用原句、日期、事件版本再次以实际读取的正文核验；无法核验则不发布。
- 独立普通 HTTPS 公网连通性探测中，4 个域名返回 HTTP 200、summerengine 主页返回 HTTP 301；这仅说明探测连接的响应，尚未验证实际 Feed 端到端读取、重定向链或访问边界。
- 源码门禁限制每轮所有搜索工具合计 6 次、feed_read 16 次（按 native taskId 去重持久化）、12 个 native tool rounds。Feed hook 对本扩展拥有的研究/clock 根实施授权与预算；5 分钟等待超时仅取消已证实的 Feed 输入，下一轮生成/工具调用也检查时限。底层搜索提供商混合请求可能多于逻辑工具调用次数，不将此作为提供商绝对计费上限。
- HTTP 管理仅 owner 可调用；设备只能读取帖子及经过裁剪的状态，不可发起研究、改设置、收藏或清理。所有产物在 Feed dataDir，UI 只是展示/设置。公开 Http 接口不提供宿主模型或浏览器凭据。

## 开发验证

`node node_modules/vitest/vitest.mjs run tests/extensions/feed`，再执行仓库 `npm run check`。隔离测试使用合成模型和真实 native Pi Harness/sqlite 验证实际醒来、原生 input/tool/receipt、重开恢复、同日去重、取消、清空研究引用与后续懒建；单测用本地内存 fixture 验证页面正文/图片和权限。不会调用真实搜索/模型或安装扩展，不改变生产目录。真实浏览器 E2E desktop/mobile 和完整宿主集成需单独验收，生产启用及计费测试需明确授权。
- 设置仅使用 `times[]`，图片仅使用 `images[]`。来源日期包含 `publishedAt` 和 `dateOnly`；原文未证明完整时间戳时只保存证实的日期。WS 仍使用 `ext.feed_changed`，通过 `postsChanged` 区分实际帖子变化和纯状态变化。
