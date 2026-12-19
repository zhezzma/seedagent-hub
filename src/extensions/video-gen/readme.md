# video-gen 视频生成扩展

通过视频生成提供商（当前注册渠道：MiniMax 视频生成 V2，MiniMax-H3 系列）在对话里生成视频：文生视频、图生视频（首/尾帧）与多模态参考生视频。视频生成是分钟级任务，走后台 durable 任务：`generate_video` 工具提交即返回，后台每 10 秒轮询上游，成功后把成片下载到本地并把 `[视频生成完成]` 回执（带 `/assets` 播放链接）注入会话。

渠道契约与注册表见 `src/extensions/video-gen/providers/`（形态对齐 audio-gen）：新增渠道只需实现 `VideoTaskProvider`、注册表登记一行、设置表单加一个 Tab——工具、后台任务、下载、回执、状态面、停止路由、客户端零改动。

## 工具 generate_video

| 参数 | 说明 |
| --- | --- |
| `provider` | 视频提供商 id（枚举 = 注册表渠道；当前 `minimax`）。选择规则见下节。 |
| `prompt` | 必填。视频内容描述，按字符数计最长 7000 字符（MiniMax 渠道）。 |
| `model` | MiniMax 渠道：`MiniMax-H3`（768P/2K，4~15 秒）/ `MiniMax-H3-Highspeed`（480P/768P，4~15 秒）/ `MiniMax-H3-Lite`（480P/768P，4~15 秒）/ `MiniMax-H3-Max`（480P/768P，**5~15 秒**，支持 `promptExpansionMode`）。缺省用该渠道配置默认。 |
| `resolution` | MiniMax 渠道：`480P` / `768P` / `2K`（2K 仅 H3）。缺省用渠道配置默认；对所选模型非法时回落 768P。显式传入非法值报错。 |
| `duration` | 整数秒。MiniMax 渠道：H3/Highspeed/Lite 4~15；Max 5~15（不支持 4 秒）。回落规则同上。 |
| `ratio` | `adaptive` / `21:9` / `16:9` / `4:3` / `1:1` / `3:4` / `9:16`。文生视频必填且不能为 adaptive（缺省 16:9）；图生视频比例由输入图片决定（传了也会被忽略）；参考生视频可选（缺省 adaptive），但 **Lite 必须显式指定具体比例**。均为 MiniMax 渠道规则。 |
| `firstFrame` / `lastFrame` | 首帧 / 尾帧图片地址（图生视频；lastFrame 与 firstFrame 成对）。 |
| `referenceImages` | 参考图地址列表（MiniMax 渠道 ≤9 张）。 |
| `referenceVideos` | 参考视频地址列表（MiniMax 渠道 ≤3 段）。 |
| `referenceAudios` | 参考音频地址列表（MiniMax 渠道 ≤3 段）。首尾帧与参考素材互斥；混合总数 ≤12（MiniMax 渠道）。 |
| `promptExpansionMode` | 仅 MiniMax 渠道 H3-Max：`disabled` / `balanced` / `quality`。 |

### 渠道（provider）

`provider` 参数与配置 `defaultProvider` 的选择规则（`selectVideoProvider`）：

1. 显式 `provider`：必须是已注册 id，否则报「未知的视频提供商」并列出可用 id；同时传的 `model` 登记在别的渠道时报错配并指明模型归属（「模型 X 属于 Kling（kling），与 provider="minimax" 不匹配…」）；命中渠道未配置密钥时报该渠道「未配置 API 密钥」。
2. 未指定 `provider` 但传了 `model`：在全部已注册渠道里按模型清单反查（模型名跨渠道唯一）。命中即视同显式指定——渠道未配置密钥时报「未配置 API 密钥」，不落到随机；查不到交给第 3 步，由选中渠道的校验报「未知模型」。
3. 兜底：若显式配置了 `defaultProvider`（非空），必须已注册且已配置密钥，否则**直接报错**提示前往设置页修正（绝不静默随机换别家付费渠道）；`defaultProvider` 留空时从已配置渠道随机；一个都没有报「未配置任何可用的视频提供商」，引导设置页。渠道内显式配置了无效的 `defaultModel` 且调用未指定 `model` 时同样直接报错。

`provider` 传 `null`、空串或全空白均按未指定处理；配置里的 `defaultProvider` 读取时同样 trim。后台 durable 任务的输入带 `provider` 字段，轮询与停止按它找渠道；渠道未注册（如降级了渠道配置）的在途任务会收到「视频提供商 X 未注册」的失败回执，不无限轮询。

### 模式判定

- 只给 prompt → 文生视频；
- 传 `firstFrame` / `lastFrame` → 图生视频（与参考素材互斥）；
- 传任一 `reference*` → 多模态参考生视频（与首尾帧互斥）。

### 素材地址形式（三种）

1. `/assets/...` 地址——包括用户附图标注 `[用户附图：/assets/...]` 里的地址、image-gen / audio-gen 产物、以及**之前生成的成片（新产物位于 `/assets/agents/<agentId>/sessions/<sessionId>/video/...`，历史旧路径仍可解析，可直接作为参考视频）**；
2. 磁盘绝对路径——不限目录（与 view_image 同一信任模型，单用户本地工具）。注意外发对象不同：view_image 把图片交给已配置的对话模型，本工具把白名单内的图片/视频/音频**上传到所选渠道**；
3. 工作区相对路径——按会话工作区 cwd 解析，与客户端 `@相对路径` 语义一致。

素材先全部过本地校验（按所选渠道的 `materialLimits` 校验扩展名白名单 / 存在性 / 大小上限）再联网上传。MiniMax 渠道规格：图片 jpg/jpeg/png/webp/heic/heif ≤30MB（**不含 gif**）；参考视频 mp4/mov ≤50MB；参考音频 wav/mp3 ≤15MB。上传走 `/v1/files/upload`（purpose=`video_generation_input`），content 里以 `mm_file://<file_id>` 引用（file_id 为 int64，从响应原文提取保精度；7 天有效）。

### 新增渠道三步

1. 新建 `src/extensions/video-gen/providers/<id>.ts`：实现 `VideoTaskProvider` 契约（`isConfigured` / `validate` / `submit` / `query` / 可选 `cancel`），导出渠道常量（baseUrl / 模型 / 档位 / `materialLimits`）；
2. 在 `providers/index.ts` 的 REGISTRY 登记一行——工具 `provider` 参数枚举、模型/分辨率/比例枚举并集、工具描述、默认渠道候选自动派生；
3. `settings-form.ts` 加一个 Tab，并在 save 里加该渠道切片的校验与合并写（表单手写声明，同 audio-gen）。

接入约束：渠道 id 须匹配 `[a-z0-9]+`（注册表测试守卫）；`submit` 返回的上游 taskId 须匹配 `[A-Za-z0-9_-]+`（成片落盘文件名）。投递 requestId（`video-report:<渠道>:<taskId>`）与落盘文件名按渠道隔离，不同渠道同号 taskId 不撞；停止路由与状态面仍以裸 taskId 寻址（客户端不带渠道），同一会话内跨渠道撞号时停止只命中其一。渠道不支持的素材类别在 `materialLimits` 里不声明即可（工具描述写「不支持」，本地校验直接拒绝）；`validate` 对本渠道不消费的渠道专属字段须报错。

## 存储与生命周期

- 成片下载到 `<agentDir>/sessions/<sessionId>/video/video-<渠道 id>-<上游 taskId>.mp4`（文件名按渠道 + 上游任务确定，崩溃重跑覆盖同名不留孤儿；先写 `.part` 再 rename；上限 256MB；校验 MP4 `ftyp` 文件头）。
- session 软删不删盘（可恢复），物理清除（purge）时经核心 session-data-cleanup 级联删除 `<agentDir>/sessions/<id>/video/`；孤儿对账由核心启动期统一清扫（vitest 下跳过）。

## 后台任务与回执

- 任务名 `seed.video.video-gen`：poll 相每 10 秒按 `input.provider` 找注册表渠道查询（30 分钟硬顶），成功后流式下载（下载重试预算 10 次，独立于硬顶；可重试错误下一轮重新查询拿新地址——签名 URL 过期自愈），deliver 相投递回执（投递确认 / 撤回重投 / 2 分钟窗口 / 16 次上限，与 music-task 同构）。
- 完成回执：`[视频生成完成] {model} 已生成：{caption}` + `[🎬 播放](/assets/...)`；失败回执：`[视频生成失败] 原因：…（taskId: …）`。
- 状态面：`ext.video_state`（推送 / attach 快照 / stop 响应三到达线）驱动客户端视频状态条；回执注入后广播 `ext.video_report`。

## 停止语义

`POST /api/extensions/video-gen/sessions/:sessionId/video/:taskId/stop`（状态条停止按钮）→ durable abortTask → 本地终态 aborted，不注入回执。任务在 poll 相、未进入下载重试且渠道有 `cancel` 实现、上游状态在渠道 `whileStatus` 白名单内时，才会调渠道取消（MiniMax 渠道仅 **queued** 能上游取消；**running 无法取消（照常计费）**，本地停止只是不再轮询/交付）。上游已 succeeded（开始下载前落盘 `lastStatus=succeeded`）或已进入下载重试时不调取消：停止只放弃本地下载/交付，不动上游记录。

## 配置（extensions.video-gen）

```json
{
    "defaultProvider": "minimax",
    "providers": {
        "minimax": {
            "baseUrl": "https://api.minimax.cn",
            "apiKey": "sk-xxxxxxxxxxxxxxxxxxxxxxxx",
            "defaultModel": "MiniMax-H3",
            "defaultResolution": "768P",
            "defaultDuration": 5,
            "aigcWatermark": false
        }
    }
}
```

各渠道切片的形状由渠道适配器解析（MiniMax 见 `providers/minimax.ts` 的 `resolveMiniMaxSettings`）；渠道切片内的未知字段与其它渠道切片在保存时原样保留。

设置页（扩展管理 → 视频生成）：顶部默认视频提供商（「随机选择」+ 各渠道，未配置密钥的标「（未配置密钥）」）+ Tabs 按渠道分页。MiniMax 页：Base URL / API Key（掩码）/ 默认模型 / 默认分辨率 / 默认时长 / AIGC 水印。默认分辨率与默认时长按默认模型档位校验（非法组合拒绝保存）；工具显式传入的非法值直接报错不静默改写。
