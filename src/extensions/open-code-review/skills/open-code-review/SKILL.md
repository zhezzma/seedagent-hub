---
name: open-code-review
description: AI 代码审查（阿里 OpenCodeReview）。主人要求审查代码改动、或完成较大改动交付前自查时使用 code_review 工具。
---

# OpenCodeReview 代码审查

## 何时使用

- 主人明确要求「审查一下改动 / review my changes / check 一下」
- 完成一组较大的 edit/write 交付前，想自查明显缺陷（NPE、线程安全、XSS、SQL 注入等）
- 面对陌生代码库/目录，需要整体质量审计

## 如何使用

若 `code_review` 未出现在当前工具表，先通过 `tool_search` 按名称查找并加载，再直接调用。

- `code_review(mode="review", path="<仓库根>")`：审查指定仓库的**未提交改动**（git diff）。最常用。
- `code_review(mode="scan", path="<仓库根>")`：**整目录审计**，适合陌生代码库。

## 注意

- 一次调用 = 一条独立的 LLM 审查流水线，有真实 token 成本；无改动时不要调 review。
- 结果按 severity 排序（critical/high/medium/low），优先处理 critical/high。
- 未配置 provider/model 或找不到 ocr 二进制时会返回配置指引，按指引行动，不要盲目重试。
- 本 skill 只负责判断"何时用"；执行一律走 code_review 工具，不要手拼 ocr 命令行。
