---
name: context-compressor
description: 工具输出被上下文压缩器折叠时，用 headroom_retrieve 取回原文。当工具输出出现 [headroom:v2] 标记、展开内容里有「⋯ …（省略 N 行）」且你需要被省略的完整内容（而不是摘要）时使用。
---

# Context Compressor

## Overview

工具输出（bash/grep/MCP 等）在进入上下文前会被启发式压缩：重复行折叠、超长行截断、大数组只留首尾、日志保严重级行。压缩后的输出末尾带 `[headroom:v2]` 标记和一个 16 位 hash，原文已按 hash 存档 24 小时。

**压缩是为了省 token，不是为了丢信息**——你随时可以把原文分页取回。另外，新产生的压缩块在紧接着的 1–2 次请求中仍会以原文形态出现（宽限期），无需立刻取回。

## When to Use

- 工具输出里有 `[headroom:v2]` 标记，且当前任务需要**被折叠掉的那部分**完整内容时：
  - 需要看到「⋯ …（省略 N 行）」中间的日志行/匹配行；
  - 需要 JSON 数组里被折叠的中段条目；
  - 需要被截断的超长字符串尾部。
- 不需要全文、摘要已够用时**不要**调用（取回原文会把省下的 token 又花回去）。

## How to Use

调用 `headroom_retrieve` 工具（分页式）：

- 标记：`[headroom:v2] 本输出已压缩（log，省约 72%）… 原文 hash=a1b2c3d4e5f60718 已存档`
- 首页：`headroom_retrieve({ "hash": "a1b2c3d4e5f60718" })`（offset 缺省 0）
- 续读：把返回头里的 `next_offset` 传给下一页的 `offset`，直到 `eof=true`

返回头部示例：`[headroom_retrieve hash=… offset=0 next_offset=16384 eof=false chunk_bytes=… chunk_lines=…]`

另见 `[headroom:receipt]` 回执（LLM 压缩产物）：其 verified_evidence 里的行号与引文即关键信息，一般无需取回原文。

## 注意

- 不要臆测被折叠的内容——需要精确内容（如丢失的报错行、具体条目）就取回原文；
- 用户问「完整日志/全部结果」时优先取回原文再回答；
- 宽限期内（标记出现后的前 1–2 轮）你会看到原文形态，属正常现象，无需额外操作。
