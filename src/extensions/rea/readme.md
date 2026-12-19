# rea

seedagent 对 [morluto/rea](https://github.com/morluto/rea)（Reverse Engineer Anything）的集成扩展：**一键托管**——装包、MCP 注册、技能、启停全部由扩展开关与设置面板收编，底层工具调用走 seedagent 既有 MCP 子系统，扩展自身零工具包装。

## 设计：编排型扩展（薄壳）

rea 官方是 MCP-first 形态（`rea-agents mcp` stdio 服务器，几十个分析工具）。本扩展不做工具转接，只做三件事：

1. **装包**（设置面板「安装 / 更新依赖」一键装齐两棵载荷）：
   - 运行时：`npm install --prefix <DATA_DIR>/vendor/rea rea-agents@latest`（30+ 运行时依赖交给 npm 解析，见 `installer.ts`）；版本策略沿用 ocr 先例：永远装 latest。
   - workflow 技能包：GitHub codeload 下载 morluto/rea 钉 commit tarball，抽 `.agents/skills/reverse-engineer-anything` 子树到 `<DATA_DIR>/vendor/rea/content/skills/`（见 `vendor-installer.ts`，形态对位 superpowers）；永远跟随上游最新 commit。
2. **MCP 托管条目**：扩展 enable（进程启动已启用 / 运行期开启）→ 向 `<DATA_DIR>/mcp/servers.json` upsert 带 `managedBy: "extension:rea"` 标记的条目（stdio：`<nodePath> <vendor>/rea/node_modules/rea-agents/scripts/rea.mjs mcp`）；disable → 只删自家标记的条目并断连。用户手写的同名 `rea` 条目（无标记）永不被触碰，冲突在设置面板显式提示。连接/重连/工具注册（`mcp__rea__<tool>`）/换柄全部由 `src/mcp/` 既有链路承担。
3. **技能**：
   - `reverse-engineer-anything`（上游 workflow，vendor 按需安装）——安装前缺席，装后随扩展开关启停。
   - 扩展根 `SKILL.md`（随包身份技能，手动维护）——seedagent 适配注记：本环境的连接修复走扩展/MCP 管理页，不是上游的 npx setup；同时作为 agent 侧"rea 在本环境怎么用"的入口说明。

扩展 disable = MCP 条目注销 + 技能随扩展下线，**vendor 安装位保留**（重新启用无需重装；重装走设置面板）。

## 目录布局

```
<DATA_DIR>/vendor/rea/
  node_modules/            ← rea-agents 运行时（npm --prefix，installer.ts）
  content/                 ← 技能载荷（原子顶替单位，vendor-installer.ts）
    skills/reverse-engineer-anything/{SKILL.md, references/**}
    status.json            ← {commit, installedAt}
```

## 设置面板

- 「安装 / 更新依赖」「检查更新」：运行时 + 技能包一键装齐 / 对比远程（install-rpc 三件套，与 ocr/sol-pi/superpowers 同实现）。
- **node 可执行文件路径**：拉起 rea mcp 子进程的 node，缺省本进程 node。rea 要求 `^22.19.0 || ^24.11.0 || >=26.0.0`；本进程版本不符时在此指向受支持版本（状态行会给出版本探测结论）。
- **可见 agent**：每 agent 一个勾选框（对位 notify 交互）；全勾 = "*"（未来新增 agent 自动可见），部分勾 = 显式白名单。
- **响应体上限（字节）**：注入 `REA_MCP_MAX_RESPONSE_BYTES`，防大型分析结果撑爆上下文。

## 能力预期（服务器环境）

| 目标 | 开箱可用 | 依赖 |
|---|---|---|
| JS / Electron 静态分析 | ✅ | 仅 node（Linux 另需 procps `ps`） |
| .NET 程序集 / SQLite / pcap 摘要 | ✅ | 无外部引擎 |
| native 二进制 | ❌ 需自装 | Hopper / Ghidra / IDA |
| APK | ❌ 需自装 | JADX + full JDK |
| 固件 / 深度 pcap | ❌ 需自装 | Binwalk / Unblob / TShark |

`rea doctor` 可做全面体检（上游 CLI 能力，与本扩展托管不冲突）。

## 已知边界

- **agents 白名单变更不触发存量句柄换柄**：MCP 子系统现状——纯 agents 字段变更不重连、不递增 toolingVersion，已有活跃会话的工具可见性不变，新装配（新会话/重启）才生效。这是核心侧 stamp 机制的存量问题（REST 编辑同等受害），修复属独立工作项。
- **agent 级扩展禁用不下线 MCP 条目**：生命周期热同步只认全局名单；单 agent 不想看 rea 工具，用设置面板的可见 agent 白名单。
- **MCP 管理页手改托管条目**（改 agents/env/传输）会脱离扩展管控吗？不会——标记仍在，扩展下次 upsert 会按自身配置覆盖回去；想让某台服务器彻底手工化，改个 id 即可。
- **扩展配置只覆盖常用项**：其余 `REA_*` 环境变量（schema profile 等）可在 MCP 管理页手改条目 env，但扩展 upsert 时会重写条目（env 只保留 maxResponseBytes）——需要更多官方变量的话，扩展设置面板加字段是正路。

## 配置

`application.json` 的 `extensions["rea"]` 区块（扁平键）：

```json
{ "agents": "*", "nodePath": "/root/.nvm/versions/node/v24.15.0/bin/node", "maxResponseBytes": 1048576 }
```

全部可选；未配置即默认（agents 全部、node 用本进程、不注入上限）。
