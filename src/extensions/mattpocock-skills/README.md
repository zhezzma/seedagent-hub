# Matt Pocock Skills 扩展 —— SeedAgent

## 概述

将 [mattpocock/skills](https://github.com/mattpocock/skills) 技能库引入
SeedAgent：tdd、diagnosing-bugs、to-spec、grilling、code-review、
improve-codebase-architecture 等工程与效能技能（上游按 engineering /
productivity / in-progress / misc / deprecated 五类目录组织，技能名取自
frontmatter，扁平无前缀；deprecated/ 仅 README 无技能，不产出条目）。

**技能包不随包携带**——经扩展设置面板「安装 / 更新依赖」按钮按需下载到
`<DATA_DIR>/vendor/mattpocock-skills`（GitHub 默认分支最新 commit 的
codeload tarball，抽取 `skills/` 子树，安装器见 `vendor-installer.ts`）。
安装后由 ResourceLayer 扩展技能层静态扫描进 systemPrompt「## 可用技能」
索引与 `/skill:` 解析面，并主动失效资源快照（vendor 位不在指纹观测面内）；
未安装时扩展静默无技能。

**无 bootstrap 注入**：与 superpowers 不同，本库是纯技能库（没有
using-superpowers 式方法论启动器），扩展根 SKILL.md（身份技能位）承载库
总览/路由/环境工具映射，不做 system prompt 常驻方法论注入。唯一常驻
section 是「交互提问工具映射」：grilling / grill-me / grill-with-docs /
ask-matt 等向用户提问时改用 `ask_question` / `show_questionnaire` 交互面板，
不再照搬上游纯文本 Markdown 问法（仅 question/questionnaire 工具在场时渲染）。

## 目录结构

```
src/extensions/mattpocock-skills/
├── index.ts              ← 扩展装配（无工具；交互提问工具映射 section）
├── SKILL.md              ← 扩展根技能（★随包、手动维护：总览/路由/工具映射）
├── README.md             ← 本文档
├── package.json          ← pi 扩展清单（pi.skills 声明 <vendor> 安装位）
├── routes.ts             ← 设置路由（安装状态 + 安装/更新/检查更新按钮）
├── settings-routes.ts    ← 按需安装/检查更新 REST 路由（配合 ui-src/settings.ts）
└── vendor-installer.ts   ← 按需安装器（GitHub tarball → <DATA_DIR>/vendor/mattpocock-skills）
```

## 技能清单（安装后可用，名字取自 frontmatter）

### engineering（主干工程流：idea → ship）
`ask-matt` `code-review` `codebase-design` `diagnosing-bugs` `domain-modeling`
`grill-with-docs` `implement` `implement-spec` `improve-codebase-architecture`
`pr` `prototype` `research` `retro` `setup-matt-pocock-skills` `tdd` `to-spec`
`to-tickets` `triage` `wayfinder` `wizard`

### productivity（澄清 / 教学 / 交接）
`grill-me` `grilling` `handoff` `teach` `to-questionnaire` `wait-what`
`writing-for-agents`

### in-progress / misc（上游实验与零散技能）
`chief-of-staff` `claude-handoff` `loop-me` `setup-ts-deep-modules`
`software-factory` `writing-beats` `writing-fragments` `writing-shape`
`git-guardrails-claude-code` `migrate-to-shoehorn` `scaffold-exercises`
`setup-pre-commit`

与 superpowers 技能名无重叠，两者可同时安装互补使用。

**已知上游数据缺陷**：`in-progress/software-factory` 的 frontmatter
`description` 值含未加引号的 `: `（冒号+空格），严格 YAML 解析失败，装载器
降级为 warning 跳过——实际可用 38/39（2026-11 验证，上游修复前不变）。
不做安装期改写：改写上游内容会让「检查更新」对比失真。

## 安装与更新

1. 扩展设置面板「安装 / 更新依赖」按钮 → `vendor-installer.ts` 通过 GitHub API
   解析上游默认分支最新 commit → 从 codeload 下载该 commit 的 tarball →
   解压 `skills/` 子树到 `<DATA_DIR>/vendor/mattpocock-skills/content/`
   （实际安装的 commit 记录在 `content/status.json`）；
2. 版本策略：永远跟随上游最新（不钉 commit / 不做 sha256 校验，与 superpowers
   2026-10 拍板一致）——「检查更新」按钮对比已装 commit 与远程最新 commit，
   落后时点安装即升级；
3. 原子顶替：staging 内构建载荷后整体换 `content/`，中途失败旧安装原样保留。

## 与 superpowers 扩展的关系

| | superpowers | mattpocock-skills |
| --- | --- | --- |
| 上游 | obra/superpowers | mattpocock/skills |
| 定位 | 流程框架（brainstorming → 计划 → TDD → 验证），有 bootstrap 注入 | 更细的工程纪律与交互技法（追问质量、测试判据、架构调研），纯技能库 |
| 技能名前缀 | 无（frontmatter 扁平名） | 无（frontmatter 扁平名） |

## 技术栈

- **语言**：TypeScript
- **API**：SeedAgent ExtensionAPI（pi-durable 契约）
- **共享安装核心**：`@/agent/extension/vendor-install.ts`（下载/解压/原子顶替）、
  `@/agent/extension/install-rpc.ts`（安装/检查更新 rpc 流）
- **无额外外部依赖**

## 源码参考

改编自 [mattpocock/skills](https://github.com/mattpocock/skills)
