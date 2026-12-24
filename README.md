# SeedAgent Extension Hub

SeedAgent 官方与社区扩展中心，采用**单分支 `main` 纯源码仓库**（零编译产物提交，零 `packages/sdk` 重复副本）。全部 **43 个官方扩展**均托管于此，并通过 GitHub Actions 自动构建发布到 GitHub Releases：

- **开发/测试滚动预发布标签 `hub-build-latest`**：每次推送 `main` 或由 `seedagent` 主仓触发 `seedagent-updated` 后自动覆盖更新；
- **正式版本标签 `v*`**：推送 `v*` tag 或手动触发 `release.yml` 发布正式 Release；
- **固定包名 `<id>.tgz` + 同版本 `integrity` 热更新**：每个官方扩展构建为独立确定性单包 `dist/<id>.tgz`（全量 `sha256` SRI 校验）与 `format: 1` 多版本市场索引 `dist/index.json`；即使版本号未变，只要 `integrity` 哈希变化，客户端即可识别 `hasUpdate: true` 并完成热更新。

> 默认市场索引地址：`https://github.com/zhezzma/seedagent-hub/releases/download/hub-build-latest/index.json`  
> `seedagent` 主仓默认预装 **0 个扩展**，所有官方扩展均按需从市场安装。

---

## 目录结构

```text
seedagent-hub/
├── src/
│   ├── extensions/<id>/           # 43 个官方扩展源码（0 条宿主 @/ 引用）
│   └── shared/                    # 17 个扩展侧共享助手（构建时由 esbuild 按需内联，
│                                  #   含 model-selection.ts、vendor-status-routes.ts、
│                                  #   npm-closure-install.ts）及 src/shared/ui/（4 个共享
│                                  #   Vue 设置组件：ExtensionSettingsShell、VendorInstallCard、
│                                  #   SessionModelOverrideField、VendorOnlySettingsView）
├── scripts/
│   ├── sync-sdk.mjs               # 从 ../seedagent/packages/sdk（或 SEEDAGENT_DIR）同步 @seedagent/sdk
│   ├── build-official.mjs         # 进程内并发构建 43 个扩展并打确定性 dist/<id>.tgz 包
│   └── gen-index.mjs              # 无状态生成 format: 1 多版本 dist/index.json（仅认 GitHub Releases）
├── tests/
│   ├── extensions/<id>/           # 扩展独立单测（零依赖 seedagent 源码）
│   ├── shared/                    # 共享助手单测
│   └── helpers/                   # mock-ctx 与 tgz 夹具
├── plugins.txt                    # 社区插件注册表（每行 1 个 npm 包名或 GitHub 仓库 URL）
├── .github/workflows/
│   ├── _build-and-publish.yml     # 可复用构建流程：同步 SDK → 类型检查 → 测试 → 打包 → 上传 Release
│   ├── ci.yml                     # push main / seedagent-updated → 更新滚动预发布 hub-build-latest
│   └── release.yml                # push v* / workflow_dispatch → 发布正式 Release
├── vitest.config.ts               # 启用 @vitejs/plugin-vue 支持 .vue SSR 单测
└── package.json
```

> `dist/`、`*.tgz` 与 `/packages/` 均已加入 `.gitignore`，仓库内零编译产物、零 SDK 重复拷贝。

---

## 官方扩展清单（43 个 / 8 大分类）

| 分类 | 数量 | 扩展 ID |
|---|---:|---|
| `coding` | 7 | `action-fusion`, `codemode`, `mattpocock-skills`, `open-code-review`, `project-runtime`, `subagents`, `superpowers` |
| `productivity` | 12 | `agent-to-agent`, `deliverables`, `diagram-design`, `familiar`, `goal`, `hallmark`, `question`, `questionnaire`, `reply-prediction`, `scheduler`, `spaces`, `tasklist` |
| `media` | 3 | `audio-gen`, `image-gen`, `video-gen` |
| `channels` | 2 | `channel-wechat`, `voice-call` |
| `integrations` | 3 | `acp-agents`, `mcp-server`, `rea` |
| `memory` | 2 | `context-compressor`, `memory` |
| `security` | 3 | `permission-gate`, `secret-vault`, `shell-gate` |
| `utilities` | 11 | `agent-desktop`, `external-links`, `hooks`, `judge`, `key-rotator`, `notify`, `status`, `tunnel`, `vercel-labs-skills`, `web-fetch`, `web-search` |

网页搜索和网页读取已从宿主内置工具移至 [`web-search`](src/extensions/web-search/readme.md) 与 [`web-fetch`](src/extensions/web-fetch/readme.md) 官方扩展。更新宿主后安装扩展，分别在设置中配置 Tavily、Keenable 或混合搜索，以及网页读取专用 HTTP/HTTPS 代理；旧配置不自动迁移。

---

## 快速开始（本地开发与测试）

环境要求：**Node.js 24+**。默认相邻目录存在 `../seedagent`（否则通过环境变量 `SEEDAGENT_DIR` 指定）。

```bash
# 1. 从 seedagent 同步 @seedagent/sdk 到本地 ./packages/sdk（已 .gitignore）
npm run sync:sdk

# 2. 安装依赖（含 file:packages/sdk 链接）
npm ci

# 3. 构建 @seedagent/sdk + 类型检查
npm run typecheck

# 4. 运行全量单元测试
npm test

# 5. 并发构建全部 43 个官方扩展并生成确定性 dist/<id>.tgz
npm run build

# 增量构建指定扩展（保留其余 official-manifest.json 条目）
node scripts/build-official.mjs --only goal,spaces

# 6. 生成 format: 1 多版本市场索引 dist/index.json
npm run gen-index
```

> CI 流程中 `sync:sdk` 执行完毕后会删除临时 `.seedagent` 检出目录，因此 `build:sdk` 刻意不包含 `sync:sdk`。

---

## 扩展开发规范

### 1. `package.json` 最小形态

```json
{
  "name": "@seedagent-ext/my-plugin",
  "version": "1.0.0",
  "type": "module",
  "description": "扩展功能说明",
  "engines": { "seedagent": ">=1.0.0 <2.0.0" },
  "peerDependencies": {
    "@earendil-works/pi-durable": "*",
    "hono": "*",
    "typebox": "*"
  },
  "pi": {
    "id": "my-plugin",
    "name": "我的扩展",
    "category": "productivity",
    "icon": "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M5.5 6.8h4.2a2.2 2.2 0 1 1 4.4 0h3.4a1.5 1.5 0 0 1 1.5 1.5v3.2a2.2 2.2 0 1 1 0 4.4v3.1a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V8.3a1.5 1.5 0 0 1 1.5-1.5Z' fill='currentColor' fill-opacity='0.14'/></svg>",
    "extensions": ["./index.cjs"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "views": [],
    "tags": []
  }
}
```

常用 `pi` 字段说明：
- `id`：匹配 `/^[a-z0-9][a-z0-9_-]*$/`，且不得命中宿主保留字（`market`、`ui-manifest`、`install`、`extensions`、`node_modules`、`seed-resources`、`session-media-context`、`coding-tools`、`custom-tools`、`builtin-tools`、`mcp`、`tool-search`）。
- `category`：8 选 1 闭集（`coding` / `productivity` / `media` / `channels` / `integrations` / `memory` / `security` / `utilities`）。
  按用户的主要用途归类，而不是实现语言、调用 API 或是否使用命令：编程开发聚焦研发与代码分析；效率协作聚焦委派、任务和桌面自动化；媒体生成用于图像、声音、视频及图表产出；消息渠道承载会话入口；外部集成接入外部平台或技能市场；记忆知识用于记忆、上下文及网页知识获取；安全防护用于权限与凭据保护；实用工具用于通用运行时增强。动作融合、代码模式属于通用工具增强，不归编程开发。
- `icon`：两种写法任一——内联 `<svg>…</svg>` 字面量（推荐单引号属性免转义；用 `stroke="currentColor"` 才能跟随主题色；服务端会净化，`<script>` / 事件属性 / 外链一律剥离），或扩展目录内相对路径的 `.svg` 文件（如 `./assets/icon.svg`，不限于 `ui/`）。视图级 `pi.views[].icon` 与 `sessionOrigins[].icon` 同规则；市场列表与会话分类读不到扩展目录，只有内联生效。
- `extensions`：有代码扩展编译后固定为 `["./index.cjs"]`（纯技能/提示词扩展可省略）。
- `skills` / `prompts`：仅允许 `./` 扩展内路径或 `<vendor>/<id>/` 路径，严禁 `..` 越界。
- `views`：声明前端视图，模式仅限 `bundle` / `declarative`（由 `parsePiViews` 统一严格校验）。扩展设置使用 `slot: "extension-settings"`（`mode: "bundle"`，每个扩展最多 1 个），可复用 `@seedagent/sdk/ui` 提供的 `ModelPicker`、`ThinkingLevelPicker` 以及 `src/shared/ui/` 共享设置组件；已彻底移除旧 A2UI `settings-form.ts` 体系。
- `sessionOrigins`：静态会话溯源与能力开关声明（如 `scheduler`、`channel-wechat`、`familiar`）。
- `publicPrefixes`：静态公网路由前缀声明（仅 `system` 与受信任 `official` 扩展可挂载 `mountPublicRoutes`）。

### 2. 唯一入口 `activate(ctx)` 与 7 大能力域

有代码扩展需导出 `activate(ctx: ExtensionContext): ExtensionActivation | Promise<ExtensionActivation>`，通过 `ctx` 访问宿主提供的 7 大能力域：

1. `ctx.id` / `ctx.onDispose(fn)` / `ctx.log`
2. `ctx.config`（本扩展配置切片、只读宿主快照、`onChange`）
3. `ctx.paths`（`dataDir`、`vendorDir()`、`agentDir`、`sessionMediaDir` 等）
4. `ctx.agents`（配置读写、技能/命令/工具/提示词目录）
5. `ctx.sessions`（会话生命周期、Durable 文档三原语、执行与活控制面，含 `appendCommandReceipt` / `postCustomMessage` / `expandResource(agentId, invocation)`）
6. `ctx.models`（模型查询、生图、直连调用、目录枚举）
7. `ctx.events` & `ctx.host`（事件广播、A2UI action、契约查询、受管 MCP、内建工具、媒体压缩、Codemode、受控 `createVendorTsLoader`）

### 3. 硬红线约束

- 严禁在扩展源码中使用 `@/` 宿主内部别名导入。
- 严禁在扩展源码中使用 `Symbol.for(...)`。
- 严禁将宿主 18 项共享包（见 `packages/sdk/shared-packages.json`）写入扩展的 `dependencies`（需放入 `peerDependencies: "*"`）。
- 扩展使用 `@seedagent/sdk`（UI 使用 `@seedagent/sdk/ui`），通过 `seedagent-build-ext` 编译为自包含单文件 `index.cjs`。

```bash
npx seedagent-build-ext --ext ./src/extensions/my-plugin --out ./dist/extensions/my-plugin
```

---

## 社区扩展上架与直装流程

**仓库零产物**：不再支持从 Git 仓库分支源码或 `codeload` 直接安装（已移除 `type: "git"` 安装描述）。

1. 使用 `seedagent-build-ext` 编译出包含 `package.json`、`index.cjs`（以及可选 `ui/*.mjs`）的完整 `.tgz` 单包。
2. 发布方式二选一：
   - **npm 包**：发布到 `https://registry.npmjs.org`（自带 `dist.integrity`）。
   - **GitHub Release 资产**：将 `<id>.tgz` 上传至公开仓库的 GitHub Release（多扩展仓库可附带 `index.json`）。
3. 在本仓库 [plugins.txt](plugins.txt) 中追加一行（npm 包名或 `https://github.com/<owner>/<repo>`）并提交 PR。
4. `gen-index.mjs` 仅拉取纯 HTTP 元数据（支持 `GITHUB_TOKEN` 认证、并发池、30s 超时、`semver.rcompare` 排序、严格校验与重复 ID 拦截），**绝不执行社区代码**。
5. 服务端直装接口支持以下规格：直链 `.tgz`/`.tar.gz` URL、GitHub Release 仓库 URL `https://github.com/<owner>/<repo>[@<tag>][#<id>]`、npm 包规格或本地 `.tgz` 上传（统一强制 `sha256`/`sha512` SRI 校验与 `preview -> install` 凭证锁定）。

> 注意：社区与本地扩展无运行期 JS 沙箱，与服务端拥有同等权限，客户端安装前会显式弹出风险确认。

---

## 自动化 CI 与跨仓联动发布

- **滚动预发布（开发/测试）`ci.yml`**：
  - 触发源：推送 `main`、手动 `workflow_dispatch`，或 `zhezzma/seedagent` 推送 `main` 后经 `trigger-seedagent-hub.yml`（`SEEDAGENTHUB_TOKEN`）发出的 `repository_dispatch: seedagent-updated`。
  - 自动创建/原地移动 `hub-build-latest` tag 至当前 commit，调用 `_build-and-publish.yml` 覆盖上传全量 43 个 `dist/<id>.tgz` 与 `dist/index.json`（零下载空窗，同版本 `integrity` 变更即可触发客户端热更新）。
- **正式发版 `release.yml`**：
  - 触发源：推送 `v*` tag 或手动 `workflow_dispatch`（指定 `tag_name`）。
  - 创建对应 GitHub Release 并调用 `_build-and-publish.yml` 上传资产。
- **跨仓密钥配置**：
  - `zhezzma/seedagent-hub` 需配置 `SEEDAGENT_TOKEN`（对私有仓 `zhezzma/seedagent` 授予 `Contents: Read-only`），供 `_build-and-publish.yml` 检出 `packages/sdk`。
  - `zhezzma/seedagent` 需配置 `SEEDAGENTHUB_TOKEN`（触发本仓 `repository_dispatch`）。
- **`_build-and-publish.yml` 执行步骤**：
  1. 检出 `seedagent-hub` 与 `zhezzma/seedagent@main`（至 `.seedagent`）
  2. `node scripts/sync-sdk.mjs` 并删除 `.seedagent`
  3. `npm ci` → `npm run build:sdk` → `npm run typecheck` → `npm test`
  4. `node scripts/build-official.mjs`（产出 43 个确定性 `dist/<id>.tgz`）
  5. `node scripts/gen-index.mjs`（生成 `./<id>.tgz` 相对路径 + `sha256` SRI 的 `dist/index.json`）
  6. `softprops/action-gh-release@v3` 覆盖上传 `dist/*.tgz` 与 `dist/index.json` 到目标 Release。
