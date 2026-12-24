# audio-gen — 声音生成扩展

通过多家提供商的 REST API 生成音频（音效、环境音、人声台词、背景音乐、完整歌曲、语音合成 TTS），保存到
`<agentDir>/sessions/<sessionId>/audio/` 并返回 `/assets` 可访问地址（与 image-gen / video-gen
的 `sessions/<sessionId>/{image,video}` 平行）。

## 工具

| 工具 | 说明 |
| --- | --- |
| `generate_sound` | 同步生成声效、环境音、人声台词或简短背景音（秒级返回 `/assets` 音频链接）。仅面向同步提供商（ElevenLabs / StepAudio）。参数：`prompt`（主提示词；StepAudio 提供 scripts 时可省略）、`provider`（可选；缺省使用 `defaultProvider`，失效或未配置密钥时直接报错；留空则在已配置声效提供商中随机）、`durationSeconds` / `promptInfluence` / `loop`（ElevenLabs 专属）、`instruction` / `speed` / `volume` / `roles` / `scripts` / `pronunciationMap`（StepAudio 专属） |
| `generate_music` | 异步后台生成结构化完整音乐（整首歌曲或纯器乐 BGM），提交即返回，完成后经 `MusicGenTask` 注入 `[音乐生成…]` 回执。仅面向异步音乐提供商（StepMusic 等）。参数：`prompt`（必填，风格描述 caption）、`provider`（可选；缺省使用 `defaultMusicProvider`，失效或未配置密钥时直接报错；留空则在已配置音乐提供商中随机）、`lyrics` / `instrumental` / `temperature` / `topP` / `topK` / `repetitionPenalty` / `maxTokens` / `lyricsRewrite` / `disableCaptionRewrite` / `referenceAudioPath` / `referenceTask` |
| `generate_speech` | 同步文字转语音（TTS，秒级返回 `/assets` 音频链接）。区别于 `generate_sound`（音效/环境音/多角色剧本对白）与 `generate_music`（异步整首歌曲/BGM），仅面向同步语音提供商（Fish Audio 等）。参数：`text`（必填，待朗读文本）、`provider`（可选；缺省使用 `defaultSpeechProvider`，失效或未配置密钥时直接报错；留空则在已配置语音提供商中随机）、`voice`（音色 ID，Fish Audio 对应 `reference_id`）、`speed`（0.5–2.0 语速倍率）、`volumeDb` / `temperature` / `topP`（Fish Audio 专属） |

### 与官方 API 参数的对应

**ElevenLabs `POST /v1/sound-generation`**（[文档](https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert)）：

| 官方参数 | 本扩展暴露面 |
| --- | --- |
| `text`（必填） | 工具参数 `prompt` |
| `model_id`（当前仅 eleven_text_to_sound_v3；官方已废弃 v2 并定于 2027-03-01 移除，非支持/已废弃模型在校验期显式报错） | 设置项 `model` |
| `duration_seconds`（0.5-30，null = 按描述自动决定） | 工具参数 `durationSeconds` |
| `prompt_influence`（0-1，默认 0.3） | 工具参数 `promptInfluence` |
| `loop`（生成可无缝循环的音效） | 工具参数 `loop` |
| `output_format`（官方 28 值枚举；默认 wav_44100；pcm/ulaw/alaw 为裸流会被拒） | 设置项 `outputFormat`（枚举校验） |
| `enable_logging`（false = 零保留模式，仅企业版可用） | 设置项 `enableLogging`（勾选常规日志；仅显式关闭时发送 `enable_logging=false`） |

**StepAudio `POST /v1/audio/generate`**（[文档](https://platform.stepfun.com/docs/zh/api-reference/audio/generate)）：

| 官方参数 | 本扩展暴露面 |
| --- | --- |
| `model`（stepaudio-3-gen-preview） | 设置项 `model` |
| `task`（固定 `text_to_audio`） | 适配器硬编码 |
| `scripts[]`（speaker + text，合计 ≤1000 字符） | 工具参数 `scripts`（提供时替代 prompt → 单条 script 的映射） |
| `roles[]`（name + description 同填，合计 ≤500 字符） | 工具参数 `roles`（speaker 必须能在 roles 里找到，适配器预校验） |
| `instruction`（≤500 字符） | 工具参数 `instruction` |
| `speed`（0.5-2）/ `volume`（0.1-2） | 工具参数 `speed` / `volume` |
| `sample_rate`（8000/16000/22050/24000/48000，默认 24000） | 设置项 `sampleRate`（非默认值时发送） |
| `text_normalization`（standard/enhanced，缺省 standard） | 设置项 `textNormalization`（enhanced 时发送） |
| `pronunciation_map`（{tone: ["文字/发音", ...]}，声调 1-5） | 工具参数 `pronunciationMap`（字符串数组，适配器包装成 API 形状） |
| `response_format`（mp3/wav/flac/opus/pcm；默认 wav；pcm 裸流不可播不提供） | 设置项 `responseFormat` |
| `stream_format`（audio/sse） | 不暴露（本扩展用非流式 audio 形态） |
| `return_url`（返回 URL 而非字节） | 不发送；响应侧已兼容两种形态（字节直存 / JSON 里提 URL 再下载） |

**StepMusic 音乐生成 `POST /v1/audio/music/submit` + `POST /v1/audio/music/query`**（[文档](https://platform.stepfun.com/docs/zh/api-reference/audio/music)）：

异步任务协议：`generate_music` 提交任务（同步 fetch）后**立即返回**；后台 durable 任务
（`seed.audio.music-gen`，见 `music-task.ts`）每 5 秒轮询一次 query，直到终态：
`SUCCESS` 存盘并把音频链接以 `[音乐生成完成]` 回执注入本会话（驱动主代理交付）；
`FAILED` / 10 分钟超时注入 `[音乐生成失败]` 回执（带原因与 task_id）。回执是机器
followUp（requestId 幂等，受保护队列前缀），主会话 Esc 不级联后台任务。

| 官方参数 | 本扩展暴露面 |
| --- | --- |
| `task`（固定 `text_to_music`；music_cover / vocal_to_music 需 base64 音频输入，v1 不实现） | 适配器硬编码 |
| `model_id`（stepaudio-3-music-preview，限免期名称，正式版会换名） | 设置项 `model` |
| `caption`（必填：曲风/人声/律动/音色质感/情绪/调式风格描述） | 工具参数 `prompt` |
| `lyrics`（可选；`[Intro]/[Verse]/[Pre-Chorus]/[Chorus]/[Bridge]/[Outro]` 段落标签独占一行；不传自动写词；与 instrumental 互斥——同传上游 400，本地预校验中文报错） | 工具参数 `lyrics` |
| `instrumental`（可选 bool，纯器乐 BGM；与 lyrics 互斥） | 工具参数 `instrumental` |
| `response_format`（mp3/wav/flac/opus/pcm；默认 wav——3 分钟约 34MB，在 64MB 容量守卫内；pcm 裸流不可播不提供） | 设置项 `responseFormat` |
| `song_audio` / `vocal_audio`（翻唱/干声配乐的 base64 输入） | 不暴露（v1 不做） |
| `bit_rate` / `sample_rate` / `max_tokens` / `temperature` / `top_k` / `top_p` / `repetition_penalty` / `lyrics_rewrite` / `disable_caption_rewrite` | 不暴露（保持最小面） |
| `audio`（SUCCESS 响应的 base64 音频） | 适配器解码为字节（0 字节 / 超 64MB 拒绝）存盘 |

计费：16 元／输出音频小时（无音频输入档：歌曲创作、纯音乐）；32 元／输出音频小时
（有音频输入档：歌曲改编、清唱配乐）；最小计价单位秒。模型 `stepaudio-3-music-preview`
限免至 2026-11-08（限免期不扣费，之后按上表计价）。

未实现：ElevenLabs 的 `/v1/audio-generation` 新端点尚未公开进官方 OpenAPI 规范
（文档页需登录），待公开后评估接入。

**Fish Audio `POST /v1/tts`**（[文档](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech.md)）：

> **高危计费提醒**：Fish Audio 的 `model` 通过 **HTTP 请求头 `model: <name>`** 传递（不在 JSON body 中）；若请求头缺失、拼错或被自配中转站丢弃，上游会**静默回退到收费的 `s3-pro`**。本扩展默认选用免费档 `s3-pro-free`（与旗舰 `s3-pro` 同模型，但受 fair-use 限流、无企业级 SLA/DPA/零保留保障且不支持 `latency: "low"`），并在发请求前做白名单硬校验拦截任何拼写错误。返回 **HTTP `402`** 表示免费额度用尽、账户余额不足，或中转站未透传 `model` 请求头导致回退收费模型。

| 官方参数 | 本扩展暴露面 |
| --- | --- |
| 请求头 `model`（`s3-pro-free` / `s3-pro` / `s2.1-pro-free` / `s2.1-pro` / `s2-pro` / `drama-3` / `s1`） | 设置项 `model`（默认 `s3-pro-free`；仅走 HTTP header，白名单硬校验） |
| `text`（必填；支持 `[laughter]` / `[whispering]` 等方括号语气提示，S3 Pro 另支持 `<whisper>...</whisper>`） | 工具参数 `text` |
| `reference_id`（音色 ID） | 工具参数 `voice`（缺省回退设置项 `defaultVoice`，双空走服务端默认） |
| `format`（`mp3` / `wav` / `opus` / `pcm`；官方默认 `mp3`；`pcm` 裸流不可播） | 设置项 `format`（默认 `mp3`；拒绝 `pcm` 裸流） |
| `mp3_bitrate`（`64` / `128` / `192` kbps，默认 `128`） | 设置项 `mp3Bitrate`（仅 `format === "mp3"` 时随请求发送） |
| `normalize`（bool，默认 `true`，数字/日期/缩写转口语读法） | 设置项 `normalize` |
| `prosody.speed`（0.5–2.0，默认 1.0） | 工具参数 `speed` |
| `prosody.volume`（-20..20 dB，默认 0） | 工具参数 `volumeDb` |
| `temperature`（0–1，默认 0.7）/ `top_p`（0–1，默认 0.7） | 工具参数 `temperature` / `topP` |
| `references[]`（零样本音频克隆，需 `application/msgpack`） | 不暴露（v1 不支持；建议在 Fish Audio 控制台预建音色并使用 `reference_id`） |
| `sample_rate` / `latency` / `chunk_length` / `max_new_tokens` / `repetition_penalty` | 不暴露（保持最小面，由上游按格式自动选优） |

## 提供商

| id | 端点 | 说明 |
| --- | --- | --- |
| `elevenlabs` | `POST {baseUrl}/v1/sound-generation` | 文生音效（最长约 30 秒），英文描述效果最佳 |
| `stepaudio` | `POST {baseUrl}/v1/audio/generate` | 统一生成人声/音效/环境音/BGM；prompt 中 `[方括号]` 标记音效/BGM、`（圆括号）` 描述语气，中文效果最佳 |
| `stepmusic` | `POST {baseUrl}/v1/audio/music/submit` + `/query` | 生成结构化完整音乐（整首歌曲可带歌词 / 纯器乐 BGM）；由 `generate_music` 工具触发异步后台任务，提交即返回，完成后自动注入会话 |
| `fishaudio` | `POST {baseUrl}/v1/tts` | 多语种高自然度同步文字转语音（TTS）；支持音色 ID（`reference_id`）、语速/音量偏移及 `[laughter]` / `<whisper>` 等内联语气标签，由 `generate_speech` 工具调用 |

密钥：ElevenLabs 在 [elevenlabs.io → Profile → API Keys]；StepAudio / StepMusic 共用
[platform.stepfun.com → API Key]（同账号密钥，两个 provider 各配一份）；Fish Audio 在
[fish.audio → API Keys]。

> 历史注记：`stepaudio` 前身为 `stepfun`（provider id 已改名，旧配置键
> `providers.stepfun` 不迁移不回读——在 StepAudio 页重填密钥即可）。

## 配置

设置面板：**扩展管理 → 声音生成 → 设置**（Tabs：默认声效提供商 + 默认音乐提供商 + 默认语音提供商 +
ElevenLabs + StepAudio + StepMusic + Fish Audio；密钥掩码回显，未修改则保持；声效、音乐、语音三类默认候选分别从对应注册表派生，互不串台）。
等价的 `config.json` 片段（`extensions` 键下）见 [config.example.json](./config.example.json)：

```jsonc
{
  "defaultProvider": "elevenlabs",          // 默认声效提供商：generate_sound 未指定 provider 时使用（失效/未配密钥直接报错）；留空随机（仅同步声效注册表）
  "defaultMusicProvider": "stepmusic",     // 默认音乐提供商：generate_music 未指定 provider 时使用（失效/未配密钥直接报错）；留空随机（仅异步音乐注册表）
  "defaultSpeechProvider": "fishaudio",    // 默认语音提供商：generate_speech 未指定 provider 时使用（失效/未配密钥直接报错）；留空随机（仅同步语音注册表）
  "providers": {
    "elevenlabs": {
      "baseUrl": "https://api.elevenlabs.io", // 中转站可改
      "apiKey": "sk_...",
      "model": "eleven_text_to_sound_v3",     // 唯一可选（v2 已废弃并将于 2027-03 移除；非支持模型在校验期显式报错）
      "outputFormat": "wav_44100",            // 官方 28 值枚举（默认 wav_44100）；pcm/ulaw/alaw 裸流不可播
      "enableLogging": true                    // false = 零保留模式（仅企业版可用）
    },
    "stepaudio": {
      "baseUrl": "https://api.stepfun.com",
      "apiKey": "sk_...",
      "model": "stepaudio-3-gen-preview",
      "responseFormat": "wav",                // mp3/wav/flac/opus（默认 wav）；mp3 体积更小
      "sampleRate": 24000,                     // 8000/16000/22050/24000/48000
      "textNormalization": "standard"         // standard（默认）/ enhanced（播报类）
    },
    "stepmusic": {
      "baseUrl": "https://api.stepfun.com",
      "apiKey": "sk_...",
      "model": "stepaudio-3-music-preview",   // 限免期名称（限免至 2026-11-08，正式版会换名）
      "responseFormat": "wav"                 // wav（默认）/mp3/flac/opus；mp3 体积更小
    },
    "fishaudio": {
      "baseUrl": "https://api.fish.audio",    // 中转站可改（须透传 model 请求头）
      "apiKey": "xxxxxxxxxxxxxxxxxxxxxxxx",
      "model": "s3-pro-free",                 // 走 HTTP header model；默认免费档（可切 s3-pro 等）
      "defaultVoice": "",                     // 默认音色 reference_id（留空走服务端默认）
      "format": "mp3",                        // mp3（默认）/ wav / opus（禁 pcm 裸流）
      "mp3Bitrate": 128,                      // 64 / 128（默认）/ 192（仅 format=mp3 发送）
      "normalize": true                       // 文本归一化（数字/日期/缩写转口语读法）
    }
  }
}
```

## 新增提供商（预留接口）

provider 适配层是预留的扩展点，见 `providers/types.ts` 契约：

1. 新建 `providers/<id>.ts`：导出默认常量（baseUrl / 模型 / 格式）与 `SoundProvider`
   实现（`resolve` 缺省值 → `isConfigured` → `generate` 组装自家 API）；
2. 在 `providers/index.ts` 的 `REGISTRY` 登记一行；
3. `settings-form.ts` 为其加一个 Tab（表单是手写声明的）。

工具参数枚举、工具描述、默认提供商候选与未配置指引全部从注册表动态派生，
其余代码零改动。异步音乐提供商（如 stepmusic）实现 `MusicTaskProvider` 并登记在
`MUSIC_TASK_REGISTRY`，`generate_music` 的 provider 枚举/描述与后台轮询任务同样自动派生。
同步语音合成（TTS）提供商（如 fishaudio）实现 `SpeechProvider` 并登记在
`SPEECH_REGISTRY`，`generate_speech` 的 provider 枚举/描述、默认语音提供商候选与未配置指引同样自动派生。

## 存储与生命周期

- 存盘：`<agentDir>/sessions/<sessionId>/audio/sound-<timestamp>-<uuid8>.<ext>`，工具返回
  `/assets/agents/<agentId>/sessions/<sessionId>/audio/...` 地址；LLM 按工具描述提示以 Markdown 链接嵌入回复
  （工具结果只报 provider 与地址；StepMusic 后台完成时由注入回执引导同样交付）。
- 清理：session 物理清除（purge）时经核心 session-data-cleanup 级联删除（软删可恢复不删盘）；
  孤儿对账同样由核心启动期统一清扫（主 session 已不存在的目录清除，24h mtime 宽限）。
- 校验：同步 provider 的下载音频做大小上限（25MB）与容器魔数校验；StepMusic 音频
  来自官方 JSON base64 通道，做 0 字节与 64MB 容量守卫（无魔数校验）。

## 注意

- `/assets` 公开静态端点已放行媒体白名单（图片 + 音视频，见核心 `media-whitelist.ts`）；
  音视频流式返回设 256MB 硬顶（audio-gen 产物 ≤64MB，只挡病态值），图片走 IMAGE_MAX_BYTES
  （32MB，与 4K master 预览对齐）。本扩展自持 provider 格式 → 扩展名/MIME 映射，与核心白名单语义对齐。
- **交付面残余风险（已知取舍）**：音频地址靠 LLM 按工具描述提示转写成 Markdown
  链接交付，存在「链接丢失/改写」的残余风险（与 image-gen 同构）。种子注入的
  Prompt 约束 + 工具描述内的交付指引是当前防线，不做字符串扫描式保底。
- 工具描述不烘焙「已配置/未配置」状态（装载时生成，热改配置后会陈旧）；
  选错 provider 时 execute 阶段有明确报错引导。


### Deepgram Flux TTS

The TTS tab includes Fish Audio and Deepgram Flux. Select the provider to edit, then choose a default or Random independently. Deepgram uses its own API key (not the voice-call key), a regional endpoint and a Flux voice model, e.g. `flux-lijuan-zh`. The `generate_speech` tool accepts `provider: "deepgram"`, `text` and optional `voice`; Fish Audio-specific speed/volume/temperature/topP controls are not supported. The output is 24 kHz mono PCM in a WAV container. One request is limited to 120 seconds and 4 MiB PCM, and cancellation closes the socket.
