# diagram-design 扩展

编辑级图表设计技能包（上游 [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design)，MIT）：让代理把图**当作一个自包含 HTML + 内联 SVG 文件**画出来——44 种图表类型，4px 网格布局、1px 细线、无阴影、单一强调色，支持品牌色定制（onboarding）。

## 提供什么

| 资源 | 来源 | 触发方式 |
|---|---|---|
| `diagram-design` 技能（SKILL.md + 61 篇 references + assets + scripts） | 上游 `skills/diagram-design/` | 自然语言匹配自动选用，或 `/skill:diagram-design` 显式调用 |
| 5 个提示词模板（`export-diagram` / `import-mermaid` / `import-excalidraw` / `profile` / `doctor`） | 上游 `prompts/`（pi 原生版） | `/export-diagram <file> [--svg-only] …` 等斜杠触发，`$1`/`$ARGUMENTS` 原生展开 |

上游 `commands/*.md` 与 `prompts/*.md` 同源（后者是前者的 pi 改写版），不引入；`/import-drawio` 仅存在于 commands 面，随之不提供。

## 安装

技能包**不随包携带**：在扩展设置面板点击「安装 / 更新依赖」，从 GitHub 下载该仓库最新 commit 的 tarball（约 20MB，需联网），解压后仅保留 `skills/` + `prompts/` 两个子树（约 5MB）落盘到：

```
<数据目录>/vendor/diagram-design/
  content/
    skills/diagram-design/**
    prompts/*.md
    status.json   ← {commit, installedAt}
```

版本策略与 superpowers 一致：永远跟随上游最新 commit（status.json 记录实装 commit，供「检查更新」对比）。安装/更新成功后设置表单主动失效资源快照（`ResourceLayer.invalidateAll`，vendor 位不在指纹观测面内），技能与模板自动出现/换新；未安装时扩展不注入任何内容。

## 机制说明（与 superpowers 的差异）

- **无根 SKILL.md**：superpowers 的根 SKILL.md 承担 bootstrap 注入正文；本扩展无注入需求，技能本体（vendor 安装位）即唯一发现面。
- **无 sections / 无 commands**：`index.ts` 只导出最小 `defineExtension`，让扩展可装载——pi.skills / pi.prompts 声明路径由 ResourceLayer 静态扫描；扩展未装载则声明不生效。
- 声明路径里的 `<vendor>` 占位符由 ResourceLayer 解析为数据目录 vendor 根（`src/config/paths.ts` 的 `paths.vendorRoot`）。
- 安装器对同一 tarball 做**两次解压**（include `skills` / `prompts` 各一次）：`extractTarball` 的 include 一次只接受一个模式。

## 已知取舍

- `/doctor`、`/profile` 是通用名：若用户在项目/全局/agent/workspace 层自带同名提示词模板，会按 tier 优先级遮蔽扩展层模板。
- 提示词模板引导代理「按技能索引里暴露的 SKILL.md 绝对路径定位 references/」，不依赖当前工作目录。
- 技能内 `scripts/*.py`（导入摘要 / self_check / export_svg）需要目标机器 PATH 上有 python3；PNG 导出按 `references/export.md` 可能需要 Playwright——均为运行时依赖，不影响装载。
