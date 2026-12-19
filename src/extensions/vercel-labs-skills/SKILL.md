---
name: vercel-labs-skills
description: vercel-labs/skills 技能市场接入。主人想找/安装/卸载/更新社区技能、提到 skills.sh 或技能市场时使用。执行 = bash 跑本技能给出的命令行，路径取系统提示「运行时」段，不要手拼或猜测路径。
---

# Vercel Skills 技能市场

## CLI 入口

```bash
node "<数据目录>/vendor/vercel-labs-skills/node_modules/skills/bin/cli.mjs" <args>
```

`<数据目录>` = 系统提示「运行时」段的**数据目录**行；下同。**默认 CLI 已安装，直接执行，不要预检、不要预防性安装**。

仅当命令报入口不存在（Cannot find module / ENOENT）时，才执行一次安装并重试原命令：

```bash
mkdir -p "<数据目录>/vendor/vercel-labs-skills" && npm install --prefix "<数据目录>/vendor/vercel-labs-skills" skills@latest --ignore-scripts --no-audit --no-fund
```

npm 不可用（如桌面端）→ 提示主人在设置面板「Vercel Skills」点「安装 / 更新依赖」。安装命令只由失败触发，成功后不要重复执行。

## 三级安装范围（唯一变量 = bash 的 cwd，落点恒为 `<cwd>/skills/`）

| 范围 | bash 先 cd 到 | 落点 |
|---|---|---|
| 全局（所有 agent 可见） | `<数据目录>` | `<数据目录>/skills/` |
| 某 agent | `<Agent 目录>`（运行时段；点名其他 agent 时主人会给 agentId） | 该 agent 的 `skills/` |
| 工作区（随项目走） | `<工作区>/.seedcode`（不存在先 `mkdir -p`） | `.seedcode/skills/` |

主人没说范围 = 当前 agent（cd 到运行时段的 Agent 目录）。

## 命令模板

```bash
# 搜索（不需要 CLI 已装；响应 .skills[]：name/id/source/installs）
curl -s "https://skills.sh/api/search?q=<关键词>&limit=20"

# 安装（装整仓库 -s '*'；--json 字段含 name/status/reason/error/path 等）
node …cli.mjs add <owner/repo> -a openclaw --copy -y --json -s <技能名>

# 卸载
node …cli.mjs remove -s <技能名> -a openclaw -y

# 更新（-p 必带；该范围从未装过——cwd 下无 skills-lock.json——不要跑 update，会越界 home 全局）
node …cli.mjs update [技能名] -p -y

# 列出已装
node …cli.mjs list --json
```

## 结果解读

- `status: "installed"` → 成功；`path` 即落点。
- `status: "skipped"` → **该技能名在源仓库中不存在**（不是已安装跳过），检查技能名后重试。
- 退出码 1 且 stdout 仍有 JSON 数组 → 部分失败（含仅有 skipped、无 failed 的情形）：逐条汇报，成功项照常生效。
- 安装的技能自**下一轮对话**起可见（技能注入按轮刷新）；之后按技能正文行动。

## 注意

- 固定参数 `-a openclaw --copy -y` 有含义：openclaw 的项目级技能目录是相对路径 `skills`（cwd 决定落点）、`--copy` 直落真实目录（不产生软链和 `.agents/` 隐藏目录）、`-y` 非交互。不要改动或省略。
- git 源安装需要系统 git 在 PATH。
- cwd 根会多一个 `skills-lock.json`（安装来源锁，卸载/更新依赖它），不要手工删除。
- 与内置/上级目录技能同名时按 workspace > agent > global 覆盖——装同名技能即是有意覆盖。
