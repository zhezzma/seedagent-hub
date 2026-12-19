# hallmark 扩展

上游 [Nutlope/hallmark](https://github.com/Nutlope/hallmark)（MIT，Together AI 出品）设计技能包的**原样移植**：让代理产出的页面 look made, not generated——一条对抗模型默认审美的设计底线、每屏一个主意、51 个可选主题方向，配套 sloplint 静态检测器与渲染门禁。本扩展不改写任何上游内容，增值点全在安装与接线。

## 提供什么

| 资源 | 来源 | 触发方式 |
|---|---|---|
| `hallmark` 技能（SKILL.md 七步流程 + 21 篇 references 主题文档 + 51 个主题 + 宏结构 + scripts 运行时工具） | 上游 `skills/hallmark/` 子树 | 自然语言匹配自动选用（"build/design something new"），或 `/skill:hallmark` 显式调用 |

技能内脚本按上游运行时设计用 `node <skill-dir>/scripts/theme.mjs ...` 调用（bash 可跑，无需适配）；`sloplint.mjs` 静态检查不需要浏览器，`--render` 档才需要 puppeteer-core + Chrome（缺失时上游原生降级，不影响装载）。

## 安装

技能包**不随包携带**：在扩展设置面板点击「安装 / 更新依赖」，从 GitHub 下载该仓库最新 commit 的 tarball（约 61MB，需联网），解压后仅保留 `skills/` 子树（约 7MB）落盘到：

```
<数据目录>/vendor/hallmark/
  content/
    skills/hallmark/**   ← SKILL.md + references/ + scripts/ + agents/ + LICENSE
    status.json          ← {commit, installedAt}
```

版本策略与 superpowers / diagram-design 一致：永远跟随上游最新 commit（status.json 记录实装 commit，供「检查更新」对比）。安装/更新成功后设置表单主动失效资源快照（`ResourceLayer.invalidateAll`，vendor 位不在指纹观测面内），技能自动出现/换新；未安装时扩展不注入任何内容（声明路径不存在时静默跳过，是预期行为）。

## 机制说明

- **无根 SKILL.md（关键约束）**：`collectExtensionSkills` 按 skill.name 先到先得去重，扩展根技能会先入坑把 vendor 装来的上游真技能（`name: hallmark`）顶掉——上一轮被否掉的实现正是死在这里。扩展根目录**完全没有** SKILL.md，技能只从 vendor 安装位来（与 diagram-design 同款）。
- **无 sections / 无 tools**：`index.ts` 只导出最小 `defineExtension`，让扩展可装载——pi.skills 声明路径由 ResourceLayer 静态扫描；扩展未装载则声明不生效。
- 声明路径里的 `<vendor>` 占位符由 ResourceLayer 解析为数据目录 vendor 根（`src/config/paths.ts` 的 `paths.vendorRoot`）。
- 安装器对 tarball 只做**一次解压**（include `hallmark-<commit>/skills`，strip=1）：上游只有 skills 一个子树，无 prompts——比 diagram-design（两次解压）简单一档。
- `tests/extensions/hallmark/skills-root-declaration.test.ts` 钉死上述约束：扩展根无 SKILL.md + 声明与安装位路径一致 + 安装后 collectExtensionSkills 能收到 hallmark 技能。

## 已知取舍

- 技能的 `--render` 渲染门禁与截图依赖 puppeteer-core + 本机 Chrome：缺失时上游原生降级为纯静态检查，不影响技能装载与使用。
- `agents/openai.yaml`（上游为 OpenCode 准备的 agent 配置）随 skills 子树原样落盘，本仓库不消费，仅为保持上游原样完整。
- 上一轮遗留的 `hallmark.injectMethodology/strict/maxFiles` 配置键属于被否掉的改写版，本扩展无消费者，不复用。
