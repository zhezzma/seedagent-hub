# agent-desktop 扩展

接入 [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop) 桌面自动化 CLI：AI 通过操作系统原生无障碍树观察与操作桌面 GUI（点按钮、填表单、读 UI 状态、截图、窗口/剪贴板/通知管理），跨 macOS / Windows / Linux。

## 形态：零工具、技能驱动（对齐 vercel-labs-skills 2026-10-14 裁决）

不注册任何工具。扩展根 `SKILL.md`（身份技能位，`extension-skills.ts` 自动发现）承载 CLI 入口与失败驱动安装约定；AI 按需 `read` 后用 **bash 直接执行**。上下文开销收敛为技能索引一行 description。命令语义（60+ 命令、refs、disposition/retry 安全规则）全部委托给 CLI 内置的 `skills get` 文档系统——编译在二进制里，永远与本机版本一致，存根不发霉。

## CLI 本体安装：失败驱动 + 面板兜底

与 skills-cli 同款双路径，收敛同一安装位 `<DATA_DIR>/vendor/agent-desktop/node_modules/agent-desktop`：

- **技能侧（缺省）**：AI 直接执行平台二进制；仅当入口不存在报错时，按 SKILL.md 里的命令 `npm install --prefix` 装一次（约 30MB tarball；`--ignore-scripts` 防任意 npm 脚本面，末步显式跑包内 postinstall 实体化 macOS/Linux 平台助手，不交给 npm 生命周期是为了行为确定）。
- **面板侧（兜底）**：`installer.ts` 从 npm registry 解析 `dist-tags.latest` → 单包 tarball SRI 校验 → 原子顶替（复用 vendor-install 机制）。agent-desktop 上游**零 npm 依赖**且 tarball 自带全平台二进制，无需 skills-cli 那套 BFS 依赖闭包与 caret 选版器。

版本策略沿用 ocr / skills-cli 拍板：永远跟随 `dist-tags.latest`，不钉版本，上游坏了就修。

## 入口形态

tarball 的 `bin/` 下是「Node 启动器 + 平台二进制」：`bin/agent-desktop`（启动器，解析平台后 spawn 对应二进制）与 `bin/agent-desktop-<platform>-<arch>[.exe]`。SKILL.md 教 AI **优先直接执行平台二进制**（快、不依赖 bash 里有 node、无启动器 stderr 提示），平台名拿不准时回落 Node 启动器。

## 前置条件

- 安装类操作需联网；执行类操作系统开箱（macOS 需无障碍权限，`status` 会报）。
- 技能侧安装路径需要 bash 里有 npm；桌面端无 npm 时走面板按钮。

## 测试

```bash
npx vitest run tests/extensions/agent-desktop/
```
