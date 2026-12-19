---
name: mattpocock-skills
description: mattpocock/skills 技能库总览与路由。主人点名 tdd、diagnosing-bugs、to-spec、grilling、code-review、triage、wayfinder 等 Matt Pocock 技能，或要求"红绿重构""架构深化调研""需求拷问"类工作流时先读本技能选路。技能包需已安装（设置面板「Matt Pocock Skills」），未安装时提示主人安装。
---

# Matt Pocock Skills 技能库

[mattpocock/skills](https://github.com/mattpocock/skills) 的工程与效能技能集合：
对抗 AI 编码的四大失败模式（需求错配、实现漂移、缺少反馈回路、泥球架构）的
纪律性工作流。安装位（系统提示「运行时」段的数据目录记为 `<数据目录>`）：

```
<数据目录>/vendor/mattpocock-skills/content/skills/<分类>/<技能名>/SKILL.md
```

## 本环境工具映射

上游技能正文按 Claude Code 习惯写「Call the Skill tool with "xxx"」——本环境
没有 Skill 工具，一律转换为：**用 read 工具读取对应技能的 SKILL.md 全文，然后
按其正文执行**。技能目录与文件路径以系统提示「可用技能」索引中列出的位置为准。

上游技能向用户提问时（grilling / grill-me / grill-with-docs / ask-matt 等），
不要照搬正文的纯文本 Markdown 问法（❓ **Q1** ... ➡️ 推荐答案）：**优先改用当前
环境已启用的交互面板工具（单题交互面板或一次装载多题的问卷工具，具体工具名见系统提示
「交互提问工具映射」段）**。
推荐答案写进题干或放首个选项；多轮节奏不变（出新卷等作答 → 消化答案 → 下一轮）。
事实自己查，决策才问用户。例外：`to-questionnaire` 是给第三方写 Markdown 问卷文档
（写文件），不走交互面板。系统提示「交互提问工具映射」段是常驻单点。

上游部分技能是 Claude Code 语境专属（`setup-matt-pocock-skills`、
`git-guardrails-claude-code`、`claude-handoff`、`migrate-to-shoehorn`、
`scaffold-exercises`）：正文假设 `.claude/`、`CLAUDE.md`、hooks 等目录存在，
本环境没有这些——这些技能视为不适用，不要照搬正文去建目录；同需求的配置走
本仓对应机制。

## 技能分类（安装后可用）

上游按目录分类，名字取自各技能 frontmatter（扁平，无分类前缀）：

| 分类 | 代表技能 | 用途 |
| --- | --- | --- |
| `engineering` | `tdd`、`diagnosing-bugs`、`to-spec`、`implement`、`code-review`、`improve-codebase-architecture`、`triage`、`wayfinder`、`wizard`、`research`、`prototype` | 主干工程流：idea → spec → tickets → implement → tdd → review → ship |
| `productivity` | `grilling`、`grill-me`、`teach`、`handoff`、`wait-what`、`to-questionnaire`、`writing-for-agents` | 澄清、教学、交接、提问质量 |
| `in-progress` | `loop-me`、`software-factory`、`writing-*` 等 | 上游实验中的技能，可用但未定型 |
| `misc` | `setup-pre-commit` 等 | 零散工具技能 |

## 调用模型（上游约定）

- **用户可调用**（frontmatter 带 `disable-model-invocation: true`，如 `grill-me`、
  `ask-matt`、`wayfinder`）：编排入口，只应由主人点名触发或在其明确同意后使用；
  它们的工作是路由到下面的纪律技能。
- **模型可调用**（其余，如 `tdd`、`grilling`、`diagnosing-bugs`）：承载可复用
  纪律，任务匹配时可自主进入。

一个用户可调用技能可以调用模型可调用技能，反之不行。

## 与 superpowers 技能的关系

两者互补不冲突（名字无重叠）：superpowers 是流程框架（brainstorming → 写计划 →
TDD → 验证），本库是更细的工程纪律与交互技法（如 grilling 的追问质量、tdd 的
测试好坏判据）。同主题时以主人点名的为准；未点名时按任务匹配度选择并在开工前
说明用了哪套。

## 未安装时

技能索引里看不到 `tdd`/`grilling` 等条目 = 技能包未安装。提示主人在设置面板
「Matt Pocock Skills」点「安装 / 更新依赖」（约 0.3MB，需联网），安装完成即
失效资源快照，下一轮对话生效。不要代替主人执行安装。
