# vercel-labs-skills 扩展

接入 [vercel-labs/skills](https://github.com/vercel-labs/skills) 技能市场（`npx skills` 生态）：AI 把社区 `SKILL.md` 技能装入 seedagent 的三级技能目录，装入即被 ResourceLayer 发现注入（盘外自愈，下一轮对话生效）。

## 形态：零工具、技能驱动（master 2026-10-14 裁决）

工具 schema 常驻系统提示会持续占用上下文，而技能管理是低频操作——因此**不注册任何工具**。扩展根 `SKILL.md`（身份技能位，`extension-skills.ts` 自动发现）承载完整 CLI 用法；AI 按需 `read` 后用 **bash 直接执行**。上下文开销收敛为技能索引一行 description。执行锚点是 `renderRuntime` 暴露的运行时路径（数据目录 / Agent 目录 / 工作区），技能正文只写相对语义。

## 三级 scope（openclaw cwd 伪装）

skills CLI 的项目级安装落点 = `join(cwd, "skills")`（openclaw 条目的 `skillsDir` 是相对路径，CLI 对 cwd 无感知）——**同一条命令，唯一变量是 bash 的 cwd**：

| scope | bash cd 到 | 落点 | 语义 |
|---|---|---|---|
| global | `<DATA_DIR>` | `<DATA_DIR>/skills/` | 所有 agent 可见 |
| agent（缺省） | `<DATA_DIR>/agents/<id>` | 该 agent 技能目录 | 单 agent 专属 |
| workspace | `<workspace>/.seedcode` | `.seedcode/skills/` | 随工作区、跨 agent 共享 |

固定参数 `add <source> -a openclaw --copy -y --json`：显式 `-a openclaw` 绕过 `detectInstalled`（不要求 `~/.openclaw` 存在）；**`--copy` 直落真实目录**（symlink 模式会生成 canonical 隐藏目录 `<cwd>/.agents/`，且目标目录不存在时静默跳过）；`-y --json` 非交互 + 机器可读输出（结果字段 `name/status/reason/error/path`，对齐上游 AddJsonResult；`skipped` = 技能名在源仓库未命中；任一技能 failed/skipped 即 exit 1 但 JSON 明细完整在 stdout）。

## CLI 本体安装：失败驱动 + 面板兜底

技能侧无预检流程：AI 默认 CLI 已就位直接执行，**仅当入口不存在报错时**才按 SKILL.md 里的安装命令装一次（`npm install --prefix` 到 `<DATA_DIR>/vendor/vercel-labs-skills`，npm 自带 integrity 校验、`--ignore-scripts` 不执行上游脚本）并重试。桌面端无 npm 时提示主人走面板。

面板按钮（`installer.ts`）是人工兜底路径：registry 元数据动态依赖闭包 + 逐包 SRI 校验 + 原子顶替（复用 vendor-install 机制，与 ocr 安装器同源），同一安装位，谁先装都一样。版本永远跟随 `dist-tags.latest`。

刻意不走 npx / 不做前置检查：桌面端可能无 npm、版本漂移；预检是每次都付的成本，失败驱动只在真需要时付一次。

## 数据残留说明

- `<cwd>/skills-lock.json`：CLI 项目锁（记录安装来源，remove/update 依赖）；落在 DATA_DIR / agentDir / `.seedcode` 根，管理面不扫它。update 缺省"全部更新"前必须确认该文件存在（上游无锁时会越界 home 全局，技能正文已教 AI 前置检查）。
- `~/.local/state/skills/.skill-lock.json`：CLI 全局锁（仅 `-g` 安装使用，本扩展不用 `-g`，实际不会产生）。

## 前置条件

- 源为 git 仓库时需要系统 `git` 在 PATH（npm tarball / 直链下载不需要）
- 安装类操作需联网；搜索（`curl skills.sh/api/search`）不需要 CLI

## 测试

```bash
npx vitest run tests/extensions/vercel-labs-skills/
```
