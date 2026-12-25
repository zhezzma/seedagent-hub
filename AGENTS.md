# 开发与验收约定

## 基本规则

- 先读相关源码、现有测试及文档；复用已有模块和约定，不为一次修改复制整套实现。
- 不污染正式数据目录，不擅自重启真实服务、修改真实凭据、调用付费模型、安装扩展或覆盖用户工作区。开发测试必须使用独立的临时 DATA_DIR、工作区、端口和测试账号/凭据；只停止、清理本次测试启动及创建的资源。
- 不在代码、测试、报告、截图、日志或提交中保存真实密钥、令牌和用户数据。外部模型与外部网络默认不用；需要真实供应商或实机时先明确范围。
- 不覆盖其他会话的未提交修改；用 Git 确认本次范围。

## 代码规范

- 修改前完整阅读相关文件、SDK/依赖实际类型和同类实现；优先复用已有 Pi 原生能力、宿主契约及工具，不另建重复执行器、状态机或跨扩展私有依赖。
- 用明确类型和带判别字段的联合类型表达状态、事件和结果，减少 `any`、无依据的强制转换和内部重复形状检查。只在外部输入、HTTP、文件、持久化数据及第三方接口等信任边界做必要的运行时校验；已有版本化格式按实际契约处理。
- 按职责与状态所有权组织代码，而非按行数机械拆分；保持入口和 facade 稳定，函数职责清晰，注释解释非显然的原因或约束，避免无意义的单行 helper、重复实现及未要求的兼容分支。不得擅自删除有意保留的功能。
- 热路径优先身份或字段比较，不为比较而序列化整份对象；缓存、索引、动态加载等优化应有实际测量或回归依据，保留 Vue 按需加载及必要的序列化边界。
- 依赖与锁文件按代码审查。维持 Pi 相关依赖及 SDK 版本一致，新直接依赖优先固定版本；升级前核实 API、变更和安全风险，禁止为消除类型/测试错误而盲目降级、忽略校验或扩大无关升级。未知安装脚本先审查，不自动运行。
- 只修改和暂存本次授权的明确路径；提交前检查 Git 状态、diff 与 `git diff --check`，不得用全量暂存、强制重置、清理、stash 或跳过检查来覆盖其他会话的工作。

- 依赖按所有权单向流动：入口/装配层依赖业务层，业务层依赖基础类型、协议和公共工具；基础层不得反向导入上层实现。跨层需要行为时，通过已有接口、显式注入或事件传递，不反向引用上层单例。
- 禁止循环依赖，包括通过字面动态 `import()` 或 barrel re-export 形成的运行时环。类型引用也遵守层级；共享领域类型由其所有者定义，不能为了复用类型反向引入业务模块。动态导入只用于真实的按需加载，不用于绕过依赖检查。
- 共享模块只有在职责独立且复用成立时才下沉，不把业务逻辑堆进 `shared`/`utils`；数据、注册表、缓存和状态机只有一个所有者。避免把同一个状态存放在多层再同步，也不为消除告警而添加无意义转发层。
- 三仓库的生产代码不得直接导入相邻仓库源码。SeedAgent 提供公共 SDK 与 HTTP/WS 契约；Hub 扩展只依赖 SDK 及自身/公共模块，禁止私有互引和 shared 反向导入扩展；SeedCode 通过公开服务与扩展 UI 契约通信。SDK 同步与隔离 E2E 是明确的构建/测试依赖，不是运行时依赖。
- 供模型调用的低频专项扩展工具声明 `deferred: true`，使用宿主 `tool_search` 按需加载；高频基础能力、交互及会话关键工具保留常驻。不得用 deferred 代替权限过滤。
- Hub：扩展独立打包；`src/shared` 只持有通用实现和 SDK 契约，不拥有扩展私有配置/状态。扩展内的后端入口与 UI 使用明确定义的数据契约，UI 不导入 Node 后端执行模块作为运行时依赖。

## 修改后的验收顺序

1. 先跑相关回归测试和类型检查，再跑本仓库全量测试。修复失败，不能将未跑/被跳过的检查写成通过。
2. 涉及跨层功能、API、会话、扩展、文件、权限、同步或 UI 时，到 SeedCode 仓库执行可重复的真实浏览器 E2E。使用实际前端和实际 SeedAgent 后端，不以接口 mock、源码断言或单元测试冒充端到端测试。
3. UI 变更检查桌面和移动端路径、宽度、滚动、返回、关闭、状态与错误提示；查看截图，不交付明显溢出或半成品。涉及 Windows/Android 原生行为时，还须构建对应真实客户端并进行实机验证；浏览器手机尺寸只是移动 Web 布局测试，不代表 APK 真机通过。
4. 修复后重新跑受到影响的测试；重大改动使用独立子代理审核，处理阻塞与高风险问题后复验。
5. 向用户汇报改了什么、功能测试通过什么、未验证什么；仅在用户明确授权后提交和推送。先测试、再审核、最后提交推广，禁止先推送再验证。

如果修改影响一个未被 E2E 覆盖的真实用户流程，优先在现有 E2E 套件补充测试，而不是每次另写一次性脚本。

## 仓库命令

- 统一检查：`npm run check`（类型检查与完整单元/契约测试）。代码修改完成后、提交前运行；不代替真实客户端 E2E、构建或原生验证。现有项目没有统一 formatter/linter，先维护当前文件风格，不批量改写或关闭已有规则。
- 扩展类型：`npm run typecheck`
- 扩展全量：`npm test`
- 构建指定扩展：`node scripts/build-official.mjs --only <extension-id>`（先按需构建 SDK）。
- 扩展客户端联调：在相邻 SeedCode 仓库执行 `npm run test:e2e`，复用新构建的扩展与隔离服务。不要拿本机正式扩展配置做自动化测试。

## 本机 PC 开发热更新（Windows）

- 本仓库 `D:\Workspace\seedagent-hub`；SeedAgent SDK 来自相邻 `D:\Workspace\seedagent\packages\sdk`。初次或 SDK 变更，运行 `npm run sync:sdk`（生成受 gitignore 的本地副本）、按需 `npm ci`、`npm run build:sdk`；SDK 不变可直接增量构建。指定扩展：`node scripts/build-official.mjs --only <扩展目录名>`（多个用逗号分隔）；输出 `dist/extensions/<扩展ID>/` 和 `dist/<扩展ID>.tgz`，全量构建才用 `npm run build`，免去每次编译所有官方扩展。
- **已安装官方扩展的本机开发覆盖**：仅用户授权且确认服务/相关会话空闲、无其他构建时，复制本次构建的单个扩展包文件到 `D:\Applications\seedcode\data\extensions\<扩展ID>`。不要把源码目录复制过去，不覆盖整个 extensions、不删除或伪造 `.seedagent-install.json`，保留 extension-data/配置/启用状态。以下示例只覆盖 subagents，实际任务改为真实已安装扩展 ID：

  ```powershell
  $id = 'subagents'
  $src = "D:\Workspace\seedagent-hub\dist\extensions\$id"
  $dst = "D:\Applications\seedcode\data\extensions\$id"
  $marker = Join-Path $dst '.seedagent-install.json'
  if (!(Test-Path "$src\package.json") -or !(Test-Path $marker)) { throw '扩展构建或安装路径错误' }
  $before = (Get-FileHash -LiteralPath $marker).Hash
  robocopy $src $dst /E /XF .seedagent-install.json
  if ($LASTEXITCODE -ge 8) { throw '扩展覆盖失败' }
  if ((Get-FileHash -LiteralPath $marker).Hash -ne $before) { throw '安装元数据发生变化' }
  ```

  对比实际部署的 entry（常见 `index.cjs`）、package.json 和 UI 产物哈希与本次构建；然后若修改扩展后端/声明/工具或 UI manifest，使用 `& 'D:\Applications\seedcode\data\restart-desktop.ps1'` 重启当前本机实例（不构建宿主），检查 `data\logs\restart-desktop.log` 末行退出码、实际本机 `http://127.0.0.1:<实际端口>/api/health` 及扩展功能，再刷新客户端。不假定只刷新就会重新加载 Node 扩展；纯 UI 静态产物且未改 manifest/后端时，可先重新加载扩展页验证，必要时重启。此为本机开发覆盖，不是官方发行版安装，市场完整更新可能覆盖开发包。
- 尚未安装或已属 local 来源的扩展，可经客户端扩展中心的本地 `.tgz` 上传，按真实 preview→install 风险确认流程执行，宿主原子更新会自动重载扩展；已有 official 来源不可拿 local 包强装（宿主会拒绝 source conflict），不要为热更新卸载官方扩展/修改来源或发布远程 Release。
- 本机端口通常 18789（实际以客户端为准），统一回环 `127.0.0.1`。只改 Hub 扩展通常不需重构建 SeedAgent/SeedCode EXE 或 Android APK；公共 SDK/宿主协议或客户端原生/页面契约同时修改时，分别按相邻仓 AGENTS.md 进行相应构建。自动化测试使用独立数据和端口；不复制 `extension-data`、`.env`、凭据，不手动执行启动同步脚本/远程发布或将开发产物同步至远程 Linux。
