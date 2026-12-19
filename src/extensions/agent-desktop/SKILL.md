---
name: agent-desktop
description: vercel-labs/agent-desktop 桌面自动化 CLI。主人要求看或操作桌面 GUI——点按钮、填表单、读 UI 状态、导航菜单、勾选/开关、滚动、拖拽、打字、按快捷键、截图、管理窗口、用剪贴板、启动/关闭应用、读通知（触发词：computer use、桌面自动化、accessibility tree、snapshot app、agent-desktop）时使用。执行 = bash 跑本技能给出的命令行，路径取系统提示「运行时」段，不要手拼或猜测路径。
---

# Agent Desktop 桌面自动化

通过操作系统原生无障碍树观察与操作桌面应用（macOS / Windows / Linux）。它是工具不是代理：每条命令输出一个 JSON 信封（`ok` + `data` 或 `error`），「观察 → 行动 → 验证」循环由你执行。按需参考内容用 `skills get` 现场取——技能文档编译在二进制里，永远与本机安装版本一致。

## CLI 入口

`<数据目录>/vendor/agent-desktop/node_modules/agent-desktop/bin/` 下按平台直接执行二进制（npm tarball 自带全平台二进制与 .sha256）：：

| 平台 | 入口文件 |
|---|---|
| Windows x64 / arm64 | `agent-desktop-win32-x64.exe` / `agent-desktop-win32-arm64.exe` |
| macOS arm64 / x64 | `agent-desktop-darwin-arm64` / `agent-desktop-darwin-x64` |
| Linux x64 / arm64 | `agent-desktop-linux-x64` / `agent-desktop-linux-arm64` |

`<数据目录>` = 系统提示「运行时」段的**数据目录**行。**默认 CLI 已安装，直接执行，不要预检、不要预防性安装**。平台文件名拿不准时用兜底入口 `node "<上述 bin 目录>/agent-desktop"`（Node 启动器自动分发平台二进制，每次调用约慢 125ms）。macOS/Linux 首次执行报权限错误 → 对入口文件 `chmod +x` 一次。

仅当入口不存在（No such file / ENOENT / Cannot find module）时，执行一次安装并重试原命令（tarball 约 30MB）：

```bash
mkdir -p "<数据目录>/vendor/agent-desktop" && npm install --prefix "<数据目录>/vendor/agent-desktop" agent-desktop@latest --ignore-scripts --no-audit --no-fund && node "<数据目录>/vendor/agent-desktop/node_modules/agent-desktop/scripts/postinstall.js"
```

npm 不可用（如桌面端）→ 提示主人在设置面板「Agent Desktop」点「安装 / 更新依赖」。安装命令只由失败触发，成功后不要重复执行。`--ignore-scripts` 防任意 npm 脚本面；末步手动跑 postinstall 补齐它的职责——把 bundled 平台助手实体化成运行时名（macOS 助手 / Linux clipboard-owner，缺它 Linux X11 clipboard-set 会 PLATFORM_NOT_SUPPORTED）并做直链优化，全程纯本地复制无网络下载。

## PowerShell 注记（Windows）

bash 里按本技能原样执行；若确实要在 PowerShell 中跑：每个 ref 都必须加引号（`'@s8f3k2p9:e1'`——裸 `@token` 是 splatting 操作符，参数会消失）；环境变量用 `$env:NAME = 'value'` 而非 `export`。

## 首跑三步

1. `<入口> status` —— 平台、权限状态、supported_surfaces（macOS 需无障碍权限；Windows/Linux 开箱即用）。
2. `<入口> skills get platform` —— 当前 OS 的差异（Windows：PowerShell 引号、UIPI/提权、Chromium/Electron、shell surfaces…）。
3. 单命令参数查 `<入口> <command> --help`；本技能不复述参数表。

## 循环（观察 → 行动 → 验证）

知道角色或确切名称用 `find`；否则先映射应用再钻取一个区域：

```bash
agent-desktop snapshot --skeleton --app "Notes" -i --compact   # 浅层地图；剪枝分支带 children_count
agent-desktop snapshot --root @s8f3k2p9:e3 -i --compact       # 钻取一个区域
agent-desktop click @s8f3k2p9:e12                             # 对限定 ref 行动
agent-desktop snapshot --root @s8f3k2p9:e3 -i --compact       # 验证：重读同一区域
```

- 小应用不需要 skeleton，直接全量 `snapshot -i`。
- `-i` 只保留可交互节点（行内静态文本标签被丢弃）。判断重复按钮属于哪一行：钻取该行容器（`--root`）并去掉 `-i`。
- `--root` 钻取的 ref 并入同一 snapshot id：被钻子树外的 ref 与钻取根本身仍有效，子树内的旧 ref 被替换（再用返回 STALE_REF）。
- 永远不要 skeleton 一个 surface（`--surface menu/sheet/alert`）——surface 本身已聚焦。
- 打开菜单/sheet/alert 的动作会在 `data.surfaces` 列出它；下一步瞄准那个 overlay。
- 异步步骤后用 `wait`（等元素/等文本/等窗口出现）——固定 sleep 是竞态。

## Refs

- 输出 ref 是限定形式 `@<snapshot_id>:e<N>`（如 `@s8f3k2p9:e1`），原样传给后续命令。
- ref 只在一个 snapshot 内有效；UI 变了就重钻受影响区域或拍新 snapshot。
- 只有可寻址元素有 ref；静态文本与惰性容器没有。
- 命令行动前会重新识别元素。Windows/Linux 上 ref 仅当它是窗口内唯一匹配（角色/原生 id/名称/描述都相同）的元素时才可解析：完全相同的孪生元素没有 ref 路径，只能 `--headed mouse-click --xy X,Y` 选其一（抢占前台；Linux Wayland 拒绝该操作）。
- `STALE_REF`：元素没了或不匹配 → 重拍 snapshot 用新 ref。
- `AMBIGUOUS_TARGET`（`saved_ref_ambiguous` / `identity_not_unique`）：出现了相同元素或捕获时未证明唯一——重复该 ref 或重拍孪生元素得到的是同样拒绝；改用一个窗口内唯一的控件。`identity_not_unique` 也可能因 snapshot 没读完窗口 → 加大 `--timeout-ms` 重拍。
- `SNAPSHOT_NOT_FOUND`：snapshot id 过期 → 重拍。

## 送达与重试（最关键的安全语义）

动作结果带 `data.disposition`，错误带 `error.disposition`（各含 `delivery` 与 `retry`）。观察命令（snapshot 等）成功时无 disposition；其错误与一切 `INVALID_ARGS` 拒绝都是 `not_delivered` + `retry: safe`。

- **只有 `disposition.retry === "safe"` 才允许重试或换等价动作**（只有 not_delivered 是 safe）。
- 其他 delivery 值 = 动作可能已落地：重复执行可能点两次/提交两次/把 toggle 翻回去。此时先读活状态（`get` / `is` / 新 snapshot）再决策；有 `details.post_state` 优先用它。
- 按 `error.code` 与 `error.disposition` 分支判断，message/suggestion 文案会变。`details.retryable: false` = 等待改变不了结果，换路子。

## Headless 与 headed

ref 动作默认 headless：语义无障碍调用，不抢焦点、不动鼠标、不合成按键、不用剪贴板；没有语义路径就 fail closed。全局 `--headed`（物理输入：双击、hover、drag、抢焦点）**仅在主人明确许可时使用**；绝不用 headed 模式从 headless 失败中恢复。原始坐标（`--xy`）不隐含焦点。哪些动作需要 `--headed` 因 OS 而异：读 platform 技能。

## 参考内容（按需加载一条）

`<入口> skills get desktop <reference>`

| reference | 什么时候打开 |
|---|---|
| `commands-observation` | snapshot/find/get/is/screenshot/list-surfaces 语义、部分树、`--root` 规则 |
| `commands-interaction` | 在 click/type/set-value/select/toggle/scroll/press/mouse 之间选动作、调试动作错误 |
| `commands-system` | 启动/关闭应用、窗口管理、剪贴板、wait、batch、session、trace |
| `workflows` | 成熟模式（表单/菜单/对话框/等新窗口/滚动查找/拖拽）与反模式清单 |

`<入口> skills list` 看当前版本全部可用技能（含平台技能与 ffi / jev-desktop）。
