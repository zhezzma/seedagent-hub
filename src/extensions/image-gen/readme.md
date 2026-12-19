# 图片生成

通过 API 网关调用 Gemini / Imagen / Flux 等生图模型。agent 使用 `generate_image` 工具文生图，支持图片编辑与识图回退（vision 模型）。

## 怎么用

直接在对话里让 agent 画图即可，例如「画一只赛博朋克风格的猫」。agent 会调用 `generate_image` 工具：

- 生成结果持久化到 `<agentDir>/sessions/<sessionId>/image/`，会话内以 `/assets/agents/<agentId>/sessions/<sessionId>/image/...` URL 引用；
- 上轮生成的图片可作为下一轮编辑的输入（图片编辑）；
- **基于指定路径的图画图（图生图）**：传 `images` 参数指定输入图地址（`generate_image` 返回的 `/assets/...` 地址、data 目录下相对路径，或磁盘绝对路径），prompt 描述要对该图做什么；仅 `editable` 模型支持，最多 4 张；
- 主模型不支持图片输入时，`view_image` 工具内部自动改用识图模型（visionModels）看图，识别结果回填给主模型；
- 多模态主模型调用 `view_image` 时，image 块附带一条 read 式 info 备注（`Viewed image [mime] at <url>...`）落库：历史轮次剥掉图片后这行字留痕，模型不会把空结果误判成「工具没返回」而反复重调（备注尾句提示：要同屏对比多图，在同一条消息里并行调用 view_image）；
- `generate_image` 工具结果只报模型与图片地址；展示纪律（地址以 Markdown 图片嵌入回复）常驻 system prompt 的 `image-gen-reply-policy` section，不随每次生成重复。若 LLM 仍漏图，onYield 安全网按差集补发 `generated_image`。

## 模型配置

模型列表配置在全局配置的 `extensions.image-gen` 段（结构参考本目录 `config.example.json`）：

```json
{
  "defaultQuality": "high",
  "defaultContextTurns": 1,
  "defaultModel": "vercel-ai-gateway/google/gemini-3-pro-image",
  "defaultVisionModel": "vercel-ai-gateway/google/gemini-3-pro",
  "imageModels": [
    { "model": "google/imagen-4.0-fast-generate-001", "provider": "vercel-ai-gateway", "generateType": "openai" },
    { "model": "google/gemini-3-pro-image", "provider": "vercel-ai-gateway", "generateType": "gemini-chat" }
  ],
  "visionModels": [
    { "model": "google/gemini-3-pro", "provider": "vercel-ai-gateway" }
  ]
}
```

`defaultQuality` 为默认图片质量（`auto` / `high` / `medium` / `low`），openai-chat 模型在工具调用未显式指定 quality 时向上游发送该值，缺省 `high`。

`defaultContextTurns` 为默认附带上下文轮数（editable 模型），工具调用未显式指定 contextTurns 时使用，缺省 `1`。

`imageCompression`（智能体级配置，位于各 agent 的 settings.json / 智能体设置页，不属于本扩展配置）：发往生图/识图模型的图片共用一套压缩限制，缺省 `{ "enabled": true, "maxWidth": 2000, "maxHeight": 2000, "maxBytes": 4718592 }`：

- 生效链路：`generate_image` 的 `images` 参考图、`view_image` 的当轮注入图、编辑模型上下文图（chat 类生成路径）、识图 fallback；磁盘原件永远不动，只压缩发出去的请求字节
- 语义（与内置 read 工具同款 pi-durable Photon 处理器）：限内且已摆正且格式可内联的图逐字节直传；超限图 EXIF 摆正 + 等比缩到限内 + JPEG 质量阶梯（80/70/55/40）直到塞进预算；解码失败原样回退
- `maxBytes` 为单图 base64 字符数预算（4.5MB = 4718592，Anthropic 5MB 请求限余量）；view_image 注入另有 4.5MB 硬上限兑底，压缩后仍超则降级为文本提示
- `"enabled": false` 关闭后所有链路原样直传（view_image 超限图恢复「不注入」的旧行为）
- 压缩失效场景提醒：透明 PNG 缩放后转 JPEG 会丢透明通道（黑底）；被缩放的 view_image 注入图附带坐标换算提示文本

`generateType` 说明：`openai` 走 `/images/generations`（Imagen、Flux、xAI 等），模型配置 `editable: true` 后支持传 `images` 走 `/images/edits` 图生图（gpt-image 系列中转站）；`gemini-chat` 走 `/chat/completions`；`openai-chat` 优先 `/images/edits`（无输入图时回退 generations）。

`responseFormat`（可选，仅 `openai` / `openai-chat` 生成类型使用）：`response_format` 的发送策略，缺省 `b64_json`（不发送该参数——官方 GPT image 模型不支持这个 legacy 参数，缺省 b64 靠上游默认行为）；配置 `url` 时 generations 与 edits 均显式携带 `response_format=url`。部分轻量中转站仅支持 URL 出图（请求 `b64_json` 会报错），这类模型需配 `"responseFormat": "url"`——扩展会把返回的图片 URL 立即下载转 base64 后走统一存盘链路（中转站 URL 多带过期签名，不可直接引用）。

`sizeFormat`（可选，仅 `openai` / `openai-chat` 生成类型使用）：`size` 参数的传值格式，缺省 `official`——按官方 API 语义把工具的 `aspectRatio` 映射为 `WIDTHxHEIGHT`（1:1 → 1024x1024，横向 → 1536x1024，纵向 → 1024x1536）；配 `ratio` 时原样传宽高比语法（如 `16:9`），适配只认比例、不认非方 WxH 的中转站。工具的显式 `size` 参数（官方 WIDTHxHEIGHT/auto）优先于 aspectRatio 原样透传（见下文官方参数节）。站点差异由配置区分，不在代码里硬编码。`openai` 生成类型的文生图对网关模型族（google/imagen、bfl/）不发顶层 size——imagen 的宽高比走 googleVertex.aspectRatio 专用通道，bfl 当前未接 aspectRatio（保持旧行为）。

`disabled`（可选，仅 imageModels 支持）：临时禁用某条生图模型（如额度用完暂不充值、上游维护）——配置原样保留，但该条目不注册进 modelBridge、不出现在 `generate_image` 工具提示词与 `model` 参数描述、不参与随机选择，显式指定时按未知模型报错。`defaultModel` 指向已禁用或不存在的条目时，未显式指定 `model` 的工具调用会**直接抛出明确错误**（不静默随机换别家付费模型），引导用户前往设置面板改选其他模型或保存回「随机选择」。全部条目禁用时 `generate_image` 不可用：未显式指定 model 且 `defaultModel` 留空时报「所有图片模型均已被禁用」，显式指定报未知模型并附带重新启用提示。重新启用：删除该字段或改为 `false`，重启生效。`visionModels` 暂不支持该字段。

多图编辑的字段名：多图 `image[]`（openai-node SDK 对数组字段加 `[]` 后缀的语义），单图 `image`（官方 curl 文档惯例；SDK 对单元素数组也会发 `image[]`，这里有意对齐文档）——对官方与主流中转站均兼容，已实测 tomapi / mlgb7。

## generate_image 的官方 API 参数（openai / openai-chat 生成类型）

对齐官方 `/images/generations` 与 `/images/edits`（GPT image 模型）的参数面，LLM 可在工具调用里显式传递；均未提供时不发送，走上游默认：

- `size`：官方 size 语义——精确分辨率 `WIDTHxHEIGHT`（如 `1536x864`；宽高均需 16 的倍数、比例 1:3~3:1、最大 3840x2160）或 `auto`。提供时优先于 `aspectRatio` 原样透传；仅 GPT image 系列模型生效（网关模型族 google/imagen、bfl/ 不发顶层 size）。
- `quality`：官方全集 `auto/high/medium/low/xhigh/max/standard/hd`（xhigh/max 仅 gpt-image-2.5 sunburst/flare；standard/hd 为 dall-e-3 旧值）。未提供时图生图与 openai-chat 发送扩展配置 `defaultQuality`（缺省 high）；openai 纯文生图不发送（走上游缺省 auto）。
- `n`：生成数量 1-10（官方上限）。
- `background`：`transparent/opaque/auto`（transparent 需配 png/webp 输出格式）。
- `complexity`：`low/medium/high`（规划复杂度，独立于渲染质量）。
- `moderation`：`low/auto`（low 为更宽松过滤）。
- `inputFidelity`：`high/low`，仅图生图/编辑路径携带（gpt-image-1.5 支持；gpt-image-2 应省略）。
- `outputFormat`：`png/webp/jpeg/gif`，透传为官方 `output_format`；gif 为多帧动画格式（GPT image 系列如 gpt-image-2.6 支持生成 GIF 动画，配合 frameCount/frameDurationMs）。BFL Flux 网关模型族仍走 providerOptions 且仅支持 png/jpeg。官方另有 svg，但 /assets 媒体白名单出于同源脚本安全不收 svg，生成结果无法被服务，故不开放。
- `outputCompression`：0-100，仅 webp/jpeg 输出生效。
- `frameCount` / `frameDurationMs`：仅 outputFormat=gif 生效（GIF 动画帧数 2-16、帧间隔 ≥20ms）。

网关模型族（google/imagen、bfl/）的纯文生图不发任何官方顶层参数（quality/size/background 等）——这些模型族只认 providerOptions（googleVertex.aspectRatio/safetyFilterLevel、blackForestLabs.outputFormat/safetyTolerance）。

未开放的官方参数：`stream`/`partial_images`（SSE 流式，与工具同步请求/响应语义不符）、`svg`（对象，需项目权限且 svg 不在服务端媒体白名单内）、`mask`/`markup`（编辑输入结构特性）、`safety_identifier`/`user`（组织级滥用监控标识）、`style`（dall-e legacy，GPT image 不支持）。

## 模型标识（provider/model）

工具参数、`defaultModel`、`defaultVisionModel`、设置面板与工具描述里的模型均以复合标识 `provider/model` 表示（如 `tomapi/gpt-image-2.5`）。`model` 本身可含 `/`（如 `google/imagen-4.0-fast-generate-001`），解析时取第一个 `/` 作为 provider 分隔符。同名 `model` 配在不同 provider 下互不遮蔽。

## 上下文图片纪律（核心 session-media-context）

每次 LLM 请求前，核心 session-media-context 静态段（自 image-gen context-hook 上提）对消息做图片面控制：

- **当轮保留**：最后一条 assistant 消息中 toolCall 对应的 toolResult（不区分工具名，与官方 pi 语义对齐——模型能看到刚调用的工具返回的图），其 image 块保留给多模态模型：`view_image` 与 `read`（落库前已由核心 `session-media-context` 的 `ToolTask.afterTool` 引用化）的 url 形式读盘还原并压缩，其余 inline 形式直接过压缩（智能体 `imageCompression` 配置，超 4.5MB 硬上限降级文本）；
- **历史剥离**：更早轮次的 toolResult 图片一律清成纯文本（token 纪律；模型在当轮已看过；view_image 的 info 备注与 read 的 harness 诊断文本会保留留痕，不会剥成空结果）；
- **非多模态模型**：全部剥离，防 400；
- **generated_image custom 消息**：仅供客户端渲染，整条不进 LLM 上下文。

## 设置面板

「扩展管理 → 图片生成 → 设置」可选默认生图模型与默认识图模型（默认均为随机选择；上游图片压缩已迁至智能体设置页）：

- **默认生图模型**：`generate_image` 未显式指定 model 时使用；显式配置但模型失效/被禁用时直接报错提示修正，仅留空时随机选择；
- **默认识图模型**：主模型不支持图片输入时，`view_image` 的 fallback 使用；显式配置但模型失效时直接报错提示修正，仅留空时随机选择；
- **上游图片压缩**（已迁智能体设置页，落 agent settings.json 的 `imageCompression`）：启用开关 + 最大宽度/最大高度（像素）+ 单图大小上限（MB，按 base64 字符数计）；留空回默认（2000/2000/4.5），null 删键回落默认，非法值整单拒绝不落盘。

## 图片生命周期

生成图片持久化到 `<agentDir>/sessions/<sessionId>/image/`，session 历史里只存 `/assets/agents/<agentId>/sessions/<sessionId>/image/...` url。

- **级联清理**：主 session 物理清除（purge）时经 session purge hook 清掉对应图片目录
- **无 session 不落盘**：上下文缺失 sessionManager（无法锚定主 session）时跳过存盘、
  按保存失败反馈，不落无归属的 `unknown` 兜底桶（该桶无生命周期锚点，
  孤儿对账会在宽限期后清掉，落进去等于先报告成功再悄悄丢图）
- **孤儿对账**：purge 钩子与启动期孤儿对账统一收口在核心 session-data-cleanup（遍历
  agentsRoot 下各 agent 的 sessions 目录，清扫主 session 已不存在的图片目录，带 24h mtime
  宽限，防误删仍在写入的目录；单测环境跳过，避免对真实数据目录产生删除副作用）——
  扩展不再各自注册 purge/sweep，避免重复删除与漏注册
- **尽力而为**：清理/对账失败只记日志，绝不影响生图与对话主流程
- **路径安全**：sessionId 拼路径前做格式校验（同 SDK `assertValidSessionId` 规则），
  防篡改 session 文件头注入路径
