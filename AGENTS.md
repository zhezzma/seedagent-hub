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


## 审核必审项目
检查是否有过度设计 
检查是否过度保护  
检查扩展是否相互引用
禁止代码间相互依赖和反向依赖
扩展要把自己的代码收束到扩展内，禁止污染底层seedagent和seedcode项目，必要的情况下才允许再底层增加通用接口
检查是否有bug

## 仓库命令

- 统一检查：`npm run check`（类型检查与完整单元/契约测试）。代码修改完成后、提交前运行；不代替真实客户端 E2E、构建或原生验证。现有项目没有统一 formatter/linter，先维护当前文件风格，不批量改写或关闭已有规则。
- 扩展类型：`npm run typecheck`
- 扩展全量：`npm test`
- 构建指定扩展：`node scripts/build-official.mjs --only <extension-id>`（先按需构建 SDK）。
- 扩展客户端联调：在相邻 SeedCode 仓库执行 `npm run test:e2e`，复用新构建的扩展与隔离服务。不要拿本机正式扩展配置做自动化测试。

## 本机 PC 开发热更新（Windows）

**先理解：热更新不是改源码、不是只跑 npm build，而是把本次构建产物更新到实际运行的本机 SeedCode，验证入口/服务和功能。** 此处仅指 zhepama-PC 上的 Windows 本机，不是远程 Linux，不是安卓发布，不是另起 dev 服务。三仓源码：`D:\Workspace\seedcode`、`D:\Workspace\seedagent`、`D:\Workspace\seedagent-hub`。正式本机实际从 `D:\Applications\seedcode\seedcode.exe` 启动，Node 内置服务及前端在 `D:\Applications\seedcode\resources\seedagent`，已安装扩展在 `D:\Applications\seedcode\data\extensions\<id>`；它们都不是源码仓的 dist。

### 第一步：按本次实际改动选择唯一正确路线

| 本次改动 | PC 实际热更新路线 | 是否重启 |
|---|---|---|
| 仅 SeedCode Vue/TS/CSS 前端，不涉及 host/协议 | SeedCode `npm run build` → dist 覆盖 `resources\seedagent\web`，先资源后 index（详见 SeedCode AGENTS.md） | 通常只刷新 WebView |
| SeedAgent 宿主后端，或 SeedAgent + SeedCode 同时改/API协议变更 | **到 SeedCode 仓执行 `npm run host:update`**，不是 SeedAgent 仓单独 build 或拷贝 dist | **自动重启 SeedCode 与内置 Node**，不重编 Windows EXE |
| Hub 已安装扩展，仅改 UI 静态产物且 manifest 未改 | Hub 指定扩展构建 → 仅覆盖该扩展的 `ui\` 产物 → 重新进入/刷新扩展页 | 通常不重启，必要时当前实例重启 |
| Hub 已安装扩展的 Node 逻辑、工具声明、package/manifest 等 | Hub 指定扩展构建 → 仅覆盖该扩展安装目录 → `restart-desktop.ps1` | 重启，不重构建宿主或EXE |
| Windows Rust/Tauri 原生代码或配置 | SeedCode 完整 `scripts/package-desktop.ps1`（先 `-SkipDeploy` 验证，授权后再部署） | 完整编译/重启 |
| Android 原生 App 自身的内嵌 Vue 前端或原生能力改动 | PC更新结束后到 SeedCode 仓运行 `scripts/build_android.ps1`（默认 release） | 重新构建 APK；不自动安装手机 |

只改服务端/由服务器提供的扩展视图，不需要重打 Android。浏览器/隧道 Web 由 PC 的 `resources\seedagent\web` 提供，更新该份 Web 不会自动更新安装在手机的 Android App 自带前端。改公共 SDK 按 SDK 使用方涉及范围分别同步、构建、测试；不要无关全量构建。**示例：本次历史消息内联附件编辑同时改SeedAgent与SeedCode新API，此时执行宿主热更新，然后需要新Android APK，不是仅刷新前端。**

### 第二步：确认真实实例及可重启状态

- 明确用户已经说“开始热更新/本机部署”即授权本次 Windows 本机操作，不需要再反复问同一授权；仅改源码或测试的请求不推断部署许可。远程发布、Git提交/推送、手机安装仍分别授权。
- 先核查实际 `seedcode.exe` 和它启动的 bundled `node.exe`（路径必须在上述安装目录），查该 Node PID 的实际监听端口（`Get-NetTCPConnection -State Listen -OwningProcess <PID>`）；端口通常18789，可能18789–18798，默认不用LAN或远程服务。查实际 `http://127.0.0.1:<port>/api/health`，确认 `status=ok` 并**查看 `activeStreams` 是否为空**，必要时查看当前实际执行的子进程、相关后台任务及其他构建。不要把健康=ok当作空闲；也不要一看到某个node就kill。
- 有真实进行中的会话（例如health显示 `tools:1`）、相关后台任务或构建，则等待该任务结束；未明确授权中止不主动杀它。当前必须准备构建而实际服务忙碌时，可以在无真实 debug/staging 占用的前提下进行下面明确的 `-StageOnly`，但绝不替换运行目录或重启。正在运行的 debug 实例也需要确认，因为脚本会停止 debug 路径内的残留进程。用户授权热更新不意味着授权丢掉正在执行的任务。
- 本机数据目录、配置、凭据、会话、`extension-data`、安装状态与远程 Linux 不属于热更新覆盖目标；自动化测试另用隔离数据、工作区和端口。用户的 `data\sync-from-remote.ps1` 是正常启动同步钩子，不是热更新命令，**不要手动执行**，不改变同步/加密配置。正常重启可能触发它，尤其会同步 GYJClient skills 等；有本轮授权本地技能/文档修改时先对相关文件做精确快照与SHA、待启动钩子完成后验证；若被覆盖，仅恢复本轮已授权且明确的文件，不恢复或覆盖其他数据。

### Hub 官方扩展本机开发覆盖（仅真实修改的扩展）

在 `D:\Workspace\seedagent-hub`，SDK来自相邻 `D:\Workspace\seedagent\packages\sdk`；初次或实际SDK变更才 `npm run sync:sdk`（生成gitignore本地副本），按需 `npm ci`、`npm run build:sdk`。SDK未变直接指定增量构建，**不每次 build 全部官方扩展，不默认重启宿主**。

```powershell
Set-Location 'D:\Workspace\seedagent-hub'
$id = 'spaces'  # 示例；必须换成本轮真实已安装扩展目录/ID
node scripts/build-official.mjs --only $id
if ($LASTEXITCODE -ne 0) { throw 'Extension build failed' }
$src = "D:\Workspace\seedagent-hub\dist\extensions\$id"
$dst = "D:\Applications\seedcode\data\extensions\$id"
$marker = Join-Path $dst '.seedagent-install.json'
if (!(Test-Path -LiteralPath "$src\package.json") -or !(Test-Path -LiteralPath $marker)) { throw 'Wrong build or installed extension' }
$before = (Get-FileHash -LiteralPath $marker).Hash
```

构建输出 `dist/extensions/<id>/` 及 `dist/<id>.tgz`；多个目录 `--only id1,id2`。确认产物package id、实际安装marker与源一致。按实际变更二选一，**不要两个都做**：

**A. 纯 UI**（bundle的 `ui/*.mjs` 等，manifest/入口契约、Node后端均无改动）：只覆盖这个扩展的 ui 子目录，不动 package.json / index.cjs / marker / 其他资源，不复制源码。

```powershell
if (!(Test-Path -LiteralPath "$src\ui") -or !(Test-Path -LiteralPath "$dst\ui")) { throw 'UI paths missing' }
$pkgHash = (Get-FileHash -LiteralPath "$dst\package.json").Hash
robocopy "$src\ui" "$dst\ui" /E
if ($LASTEXITCODE -ge 8) { throw 'Extension UI copy failed' }
if ((Get-FileHash -LiteralPath "$dst\package.json").Hash -ne $pkgHash -or (Get-FileHash -LiteralPath $marker).Hash -ne $before) { throw 'Manifest/install metadata changed' }
```

核对真实构建的 ui entry（如 `ui/sidebar.mjs` / `ui/app-page.mjs`）和依赖资源SHA与已安装产物一致；退出并重新进入扩展页/刷新WebView实测。若页面缓存导致仍用旧bundle，首先重新加载页面和确认实际请求版本；确需重启时先确认空闲，使用安装的restart脚本，不重新打宿主。若实际manifest的UI入口变更，走B。

**B. Node后端、工具/声明/manifest、package变更**：覆盖这一已安装扩展的完整构建包，保留安装marker、原extension-data和配置；不覆盖整个extensions目录、不使用 /MIR 清掉用户扩展数据、不伪造安装来源。

```powershell
robocopy $src $dst /E /XF .seedagent-install.json
if ($LASTEXITCODE -ge 8) { throw 'Extension copy failed' }
if ((Get-FileHash -LiteralPath $marker).Hash -ne $before) { throw 'Install metadata changed' }
& 'D:\Applications\seedcode\data\restart-desktop.ps1'
```

核对本次构建与已安装实际 `index.cjs`、package.json、UI SHA，本次 `data\logs\restart-desktop.log` exit=0、新PID/实际health、扩展加载及真实功能。单纯刷新页面不能保证Node扩展重载。仅覆盖Hive/Hub扩展不需用host:update；若公共宿主或SeedCode API/前端也变，按对应实际改动一起走宿主热更新/客户端构建。

尚未安装或已属local来源的扩展，通过客户端市场真实本地.tgz preview→install审批流程；宿主原子安装可自动重载。已有official来源不能强拿local包安装（source conflict），不要为本机热更新卸载官方扩展、改marker或远程Release。用户extension-data、启用状态和凭据不迁移。官方市场完整更新可能覆盖本地开发包；这不是官方发布。

### 宿主热更新及其他构建
只有SeedAgent宿主或SeedCode/SeedAgent协议同时变更才进入 `D:\Workspace\seedcode` 执行 `npm run host:update`；若AI本身在SeedCode会话里则 `& 'D:\Applications\seedcode\data\run-package-desktop.ps1' -PackageArgs @('-HostUpdateServer')`；完成后检查本次日志/实际PID/health和staging与部署SHA。完整步骤、忙时StageOnly和安卓另打规则见SeedCode的AGENTS.md，**不要因Hub变更直接跑宿主整包**。只有客户端Vue独立变化才按SeedCode dist→web静态覆盖。宿主热更新不会自动更新Hub已安装扩展，须执行上面的A或B。Android自身嵌入前端变更才重新打APK，单Hub服务端/扩展UI不需要。

**本机实证（2026-12-26）**：真实健康接口发现用户 `activeStreams` 仍在执行 AGY 工具，没有强杀；无debug/staging占用，`-StageOnly` 先编译两仓并装配，待实际空闲后检查同一最新stage SHA和源指纹，`-HostUpdateServer -SkipStage` 成功仅替换内置资源、重启新实例。实际服务健康且部署 server/web SHA与stage完全相同、EXE SHA未变；正常启动同步完成后本轮12份技能Markdown SHA全部不变。这是上述命令的真实验证，不意味着可以不查当前实例/端口/忙碌状态；不要重复构建或拿旧日志/旧产物冒充新更新。
