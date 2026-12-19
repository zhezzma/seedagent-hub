# Superpowers 扩展 —— SeedAgent

## 概述

将 [Superpowers](https://github.com/obra/superpowers) 的技能系统引入
SeedAgent，技能经 ResourceLayer 扩展技能层收编进「可用技能」索引。**技能包不随包携带**——
经扩展设置面板「安装 / 更新依赖」按钮按需下载到 `<DATA_DIR>/vendor/superpowers`
（GitHub 默认分支最新 commit 的 codeload tarball，跟随上游最新、不钉 commit 不做
sha256 校验，安装器见 `vendor-installer.ts`），未安装时扩展静默无注入。

## 目录结构

```
src/extensions/superpowers/
├── index.ts              ← 扩展代码（bootstrap 注入 + 技能注册）
├── SKILL.md              ← 扩展根技能/bootstrap 内容源（★随包、手动维护）
├── README.md             ← 本文档
├── routes.ts             ← 设置路由（安装状态 + 安装按钮）
├── settings-routes.ts    ← 按需安装/检查更新 REST 路由（配合 ui-src/settings.ts）
└── vendor-installer.ts   ← 按需安装器（GitHub tarball → <DATA_DIR>/vendor/superpowers）
```

## 技能清单（安装后可用）

| 技能                             | 说明                     |
| -------------------------------- | ------------------------ |
| `brainstorming`                  | 创意工作前的头脑风暴流程 |
| `writing-plans`                  | 编写实施计划             |
| `executing-plans`                | 执行计划                 |
| `test-driven-development`        | 测试驱动开发流程         |
| `systematic-debugging`           | 系统化调试               |
| `verification-before-completion` | 完成前验证               |
| `requesting-code-review`         | 请求代码审查             |
| `receiving-code-review`          | 接收代码审查             |
| `dispatching-parallel-agents`    | 调度并行子代理           |
| `subagent-driven-development`    | 子代理驱动开发           |
| `finishing-a-development-branch` | 完成开发分支             |
| `using-git-worktrees`            | 使用 Git Worktrees       |
| `writing-skills`                 | 编写新技能               |
| `using-superpowers`              | Superpowers 使用指南     |

## 工具

### `use_skill` — 加载技能

```typescript
use_skill({ skill_name: "brainstorming" });
use_skill({ skill_name: "superpowers:test-driven-development" });
use_skill({ skill_name: "project:my-project-skill" });
```

### `find_skills` — 发现技能

```typescript
find_skills({});
```

## 技能解析优先级

1. **项目技能** `.seedagent/skills/<name>/` — 最高优先级
2. **个人技能** 用户主目录下的技能 — 用户自定义
3. **本扩展技能** `<DATA_DIR>/vendor/superpowers/content/skills/` — 按需安装后可用
4. **外部 Superpowers** `~/.claude/superpowers/skills/` 等 — 兜底

### 命名空间前缀

- `brainstorming` — 按优先级自动解析
- `project:xxx` — 强制使用项目技能
- `personal:xxx` — 强制使用个人技能
- `superpowers:xxx` — 强制使用 Superpowers 技能

## 安装与更新

技能包不再随包携带（2026-09 vendor 统一化，构建期同步机制已退役）：

1. 扩展设置面板「安装 / 更新依赖」按钮 → `vendor-installer.ts` 通过 GitHub API
   解析上游默认分支最新 commit → 从 codeload 下载该 commit 的 tarball →
   解压 skills 子树到 `<DATA_DIR>/vendor/superpowers/content/`（实际安装的 commit
   记录在 `content/status.json`）；
2. 版本策略：永远跟随上游最新（不钉 commit / 不做 sha256 校验，2026-10 拍板）——
   「检查更新」按钮对比已装 commit 与远程最新 commit，落后时点安装即升级。

## 可选配置

在 `DATA_DIR/settings.json` 中添加（一般不需要修改）：

```json
{
  "skills": {
    "superpowersDirectory": "~/my-superpowers/skills",
    "personalDirectories": ["~/my-personal-skills"]
  }
}
```

**默认扫描路径**（未配置时）：

| 类型        | Claude Code                     | Codex                          | OpenCode                                 |
| ----------- | ------------------------------- | ------------------------------ | ---------------------------------------- |
| Superpowers | `~/.claude/superpowers/skills/` | `~/.codex/superpowers/skills/` | `~/.config/opencode/superpowers/skills/` |
| 个人        | `~/.claude/skills/`             | `~/.codex/skills/`             | `~/.config/opencode/skills/`             |

## 技术栈

- **语言**：TypeScript
- **API**：SeedAgent ExtensionAPI（上游 pi-coding-agent 0.87.x 契约的本地化，包已移除）
- **Node API**：`fs`、`path`、`os`、`url`
- **无额外外部依赖**

## 源码参考

改编自 [obra/superpowers](https://github.com/obra/superpowers)
