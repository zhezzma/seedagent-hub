# Browser 浏览器扩展一期设计（送审稿）

> **2026-12-27 收束裁决**：移除宿主级浏览器会话保护记录、HTTP 传输策略开关与专用模型传输层；浏览器扩展自行持有任务/Profile 授权与账号，宿主只保留通用身份认证、加密凭据存储和敏感表单渲染。

状态：**独立审核通过，首席执行阶段开始（最后敏感投影双门禁补充）**。目标是在当前 SeedAgent 服务器经营独立浏览器，PC、Web、Android 均可从 SeedCode 查看/接管真实网页、处理登录、交还任务。先审核本稿再实施；不擅自安装真实依赖、部署或提交推送。

## 1. 产品范围与交互

- Hub 新官方扩展 browser，单一受控 Playwright/Chromium BrowserDriver。默认 Playwright 管理完整 Chromium，支持 owner 指定服务器已有 Chrome/Edge executablePath 并自检。浏览器不运行在连接它的客户端，不复用日常个人 profile。
- **不新增左侧导航。** 现有扩展设置弹窗包含三个页签：① 浏览器（默认）：运行数、任务名称/状态/缩略图/RSS估算、右上＋新建、停止和全部停止；② 网站账号：账号所属 profile 与精准网站 origin、名称/用户名掩码、每次询问/自动使用、改名/更换/删除；③ 设置：安装与检测更新、管理 Chromium 或系统 Chrome/Edge 路径、专用 profile 目录、清理时间、内存限制、可信主机安全模式与设备授权。owner可在设置页从宿主实际配对设备列表选active设备授权/撤销；被授权手机的任务页显示明确可用权限。
- 会话仅一张浏览器任务卡，按 taskId 管理、显示缩略图/状态/打开浏览器；每个待办另有一张登录卡、实际域名+继续。点击直接打开相应 task 的实时网页 viewer overlay；移动端沿用 host 全屏适配。真实鼠标/触摸点击/拖动滚动、键盘/IME提交文本、导航和标签页命令映射至真实浏览器，viewport 坐标与缩放从当前 frame metadata 换算。AI接管时暂停；交还后实际恢复。不是仅展示截图。独占控制 lease+generation 拒 stale input；地址栏与标签栏由宿主 UI 映射真实网页状态。
- PC viewer 使用宽屏完整 toolbar/地址栏/tab、鼠标滚轮/快捷键，接管与交还始终可见；移动端全屏紧凑地址栏/tab、触摸点击滑动和滚动、双端viewport坐标校准、软键盘和IME只在commit后送动作、刘海/底栏安全区；横竖屏改变须更新 frame metadata，废弃旧坐标。登录卡、host固定密码表单、任务列表各自验证窄屏、横屏、手机后台恢复，保留主操作，不能用桌面简单缩放冒充移动UX。
- 一期默认完整 Chromium 的新 headless 模式，无图形桌面/Xvfb；Linux 安装启动前检查系统库与 sandbox。Xvfb/headed、OS原生窗口、VNC、浏览器自身 chrome UI、系统 Passkey/dialog 不做、不承诺。OAuth/MFA/CAPTCHA 人工接管；网页能操作，不绕过原生认证。截图/输入受控通道不能暴露调试端口。
- 启动卫生（实测 Chromium 149）：`ignoreDefaultArgs` 去掉 `--enable-automation / --hide-scrollbars / --blink-settings=…HoverType/PointerType`，追加 `--disable-blink-features=AutomationControlled`，`userAgent` 用 browsers.json 版本号生成普通桌面 UA（HeadlessChrome→Chrome，UA-CH 品牌本就是 Chromium），`screen` 1920x1080。代理、WebRTC、QUIC、密码管理器守卫不变；headless 本身残留的 `window.chrome.runtime` 缺失与 outer==inner 不处理。
- 不做二期日常 Chrome 插件/CDP桥、通用远控平台、任意JS/开发者工具、Cookie/export、任意本地文件上传、浏览器插件安装、多浏览器引擎、后台持续录像。仅保留小型 BrowserDriver interface。正式真实网站操作、购买/外部通信依据原用户授权。

## 2. 已核对的仓库实际契约

读过三仓 AGENTS.md；邻仓生产源码不互导、私有扩展不互导，保护现有其他未提交文件 SeedCode e2e/scheduled-input.spec.ts、SeedAgent packages/sdk/bin/build-ext.mjs。测试只用隔离 DATA_DIR、workspace、端口、fixture账号，不使用付费模型、正式 profile 或远端数据。

| 真实现有位置 | 拟复用/差距 |
|---|---|
| Hub agent-desktop/installer.ts、settings-routes.ts、ui-src/settings.ts；shared/vendor-install.ts、npm-closure-install.ts、vendor-status-routes.ts、process-tree.ts | 复用下载校验、精确版本、原子 staging、状态controller、共享安装UI、进程清理；参考 agent-desktop，不互导私有模块。npm tarball 默认150MB上限不套在Chromium下载。 |
| SeedAgent packages/sdk/src/types.ts、src/bootstrap/create-extension-context.ts | ctx.host.authPrincipal、isAuthPrincipalActive、onAuthPrincipalRevoked、runMaintenanceWork、credentials、events.emit/collect、withSessionDocs、onDispose、server.maintenanceBusy 已存在；不自行解析 token 或冒充设备。 |
| SeedAgent src/agent/contracts/extension-events.ts；SeedCode useChatState.ts、extension-events.ts、notify-server-connection.ts、notify-client.ts | 复用 /ws ext_event 全局推送、attach 快照/回放、Web/Tauri 连接恢复。瞬态事件不是持久账本。 |
| Hub question/index.ts | 现有 A2UI + terminate + steer，不是可靠 native park，更不能承载秘密。 |
| pi-durable 1.12.0 实际安装类型 ToolExecutionApi.taskId/callId/checkpoint/wake/readSignal、ToolPark、defineSignal、Harness.signal | 真正 native durably park/signal。replay unsafe 的外部动作不自动重跑；实测验证 parked waiter restart 与早到 signal。 |
| Hub subagents/package.json；SeedCode tool-card/message-block/chat-dock/headless/extension-settings slots | 复用实际 slot；任务列表在 settings modal，不另外占 sidebar/app-page。可信密码表单由 SeedCode host 实现，不能让普通 A2UI 读参数。 |
| SeedAgent credential-runtime.ts、credential-seal.ts、credential-protection.ts 的 secureCredentialConnection | assertReady() 返回void，未开启加密底层可写明文；须最小 SDK 暴露 host 权威 enabled 状态和安全连接事实。secret-vault 占位符和返回明文的 REST 不复用。 |
| SeedAgent host/local-backup.ts、config/credential-snapshot-sync.ts | extension-data 默认纳普通备份/同步，浏览器本机私有数据必须明确排除并测试恢复。 |

## 3. 产品安全裁决，应用安全不等于 OS 隔离

### 3.1 两种模式

默认 manual-only：用户显式接管，在浏览器自行登录，交还模型；密码不经聊天、模型、普通工具参数、日志、历史、事件或持久等待状态。模型在人工控制期不可查看/动作。独立 profile 会保留登录 Cookie；同UID（Windows同账号/Linux同用户）或 root shell 可以读取主机数据/进程内存/host token，无法承诺对恶意任意 shell 隐藏。设置和首次接管明确此限制。应用保护正常协议；模型工具和 extension/host 是可信计算基。

owner 可在安全连接中**明确同意风险后**启用 trusted-host（默认关闭）：专门 host 可信密码表单支持仅此次填写、保存并填写、按精准 origin 自动使用、账号列表改名/更新/撤销自动/删除。仅 trusted-host 才有保存/自动填写。任何存储必须 host credential protection 已启用，安全运输每次重新验证；禁止不加密保存。每次询问为默认，自动只对 owner 精确选定 profile+origin+account 开启。离开 trusted-host 后取消未完成请求、停止凭据访问/清内存；加密账号保留，删除另行用户操作。仅一次填写不写盘，用户在当前真实页面授权输入，不等于授权提交表单、支付或其他副作用。此模式明确是**信任本机的非对抗型安全**，不声称抵抗能执行任意 root/same UID shell 的恶意 Agent。

若要求真正 OS 隔离：必须独立受控 broker（不受 Agent root 控制）、由权限受限 Agent 调用、profile/密钥属隔离账户/VM、可信 UI 直接连 broker，且 host/Agent shell 无法获取凭据和控制权。单纯新UID/子进程/加密盘面不等于真实隔离。独立 broker/hardened agent env 为后续专项，一期不假称支持，不为完成密码功能偷偷放宽。

Chromium renderer sandbox 尽量强制 chromiumSandbox:true，不默默传 --no-sandbox。Linux host 常以root运行，owner 可以指定**已存在且验证过**的非root OS 账户 uid/gid，或在初始化资料时弹窗确认后创建专用系统账户 `seedagent-browser`（`useradd --system --user-group --no-create-home --no-mail --no-log-init --shell nologin`，无 nologin 时回退 `/bin/false`；已存在则只读复用其 uid/gid，不修改该账户）。专用 HOME/data 路径由 root 父进程 spawn worker 降权，无 sudo、无系统包安装；仅对本次创建的资料目录链做定向 chown（不开放 /root、不递归改用户目录）。实际可用的 scoped worker 能保护网页 renderer，但 root Agent 仍可读。无有效账户或 sandbox 自检失败则阻断相应启动，解释配置要求。Windows 同账号 worker 的沙箱仍不隔离同账号恶意 Agent。Headless 只网页viewport，不需要 Xvfb，不伪称系统认证可自动做。

### 3.2 Owner 权限、传输及秘密边界

- 所有 API 实际由 ctx.host.authPrincipal(c.req.raw)、isAuthPrincipalActive、onAuthPrincipalRevoked、目标 agent/session/task/profile 及服务器权限账本裁决，不信body的 deviceId 或自报owner，不绕过常规宿主 auth。owner可管理所有自身任务；owner专有：安装/升级、全局设置、profile管理、trusted-host启用/关闭、永久保存/编辑/自动使用账号、设备授权与全局 stop-all。
- **普通配对手机应当能真正完成工作。** owner从现有GET /api/devices（owner限定）宿主权威配对清单中选择真实active deviceId，赋予可撤销 browser.viewer / browser.control / browser.login-once 权限；范围为指定 task、agent、profile 组合或owner明确选择本机全部任务（scope 不隐式扩权），服务端保存 grantId、实际deviceId、scope、flags、revision、expiresAt/owner操作记录。viewer允许安全观看授权任务和待办；control可接管/交还、输入、停止授权任务；login-once可在安全传输下对当前真实登录请求一次领取、一次填写（不提供任何已保存密码读接口；不保存、不启用自动、不改全局配置）。control不自动授予login-once；login-once需实际授权scope内viewer/control状态，请求和租约独占。grant仅owner通过CAS增删改，body选项必须核对实际配对列表；在REST/帧poll、claim/resolve、每次input、异步worker副作用前重验真实 active principal+grant+任务scope+rev，撤销或设备失效立即停帧、失效租约/nonce、取消该设备领取的待办或置明确未决状态（不转让秘密、不盲目恢复AI）；同请求 owner 与配对端共用服务端 claim CAS，不产生第二个密码输入动作。只读安全状态可显示给普通未授权配对设备，真实画面、origin/DOM、输入和待办内容只有安全传输+相应权限才可用。设置页明确授权设备/范围/权限/有效期/撤销，手机显示owner管理入口或“请求授权”提示，不反复要求用户输入主token。
- 模型工具无 token 参数，从 api/context 与SDK解析实际 session/branch/agent（包含子代理）且仅操作自己会话 task，须owner已配置允许，扩展未被禁用。前述 device grant 是给实际客户端的能力，不赋予模型任意控制其他设备/任务或访问凭据。
- **权限与秘密边界。** 浏览器 API 与模型工具均按宿主真实 authPrincipal、isAuthPrincipalActive、目标 agent/session/task/profile 与扩展自身 viewer/control/login-once 授权裁决；凭据读写仍要求宿主已启用加密凭据保护，永久账号仅 owner 可管理，模型工具不接收凭据参数。不再维护浏览器专属的会话标记或 HTTP/模型传输策略。
- owner启用信任模式/保存/自动填/改删账号与一次登录真实动作在安全请求、实际可撤销权限与 host.runMaintenanceWork 短 admission 下验证；不在 park 持维护租约。维护期间停止/禁止新工作，maintenanceBusy 报真实活跃浏览器/安装。
- SeedCode **固定可信 host modal**：用户点登录卡继续才弹，输入框无自动完成、禁止本地存储、提交/关闭清值，经实际owner或授权login-once设备的安全HTTP body 交给后端，no-store，返回固定状态。新增极窄 ctx.ui.openBrowserCredentialPrompt({requestId})（或者固定 host 事件桥），宿主校验调用方 browser、当前 gateway 和 server pending，扩展/网页不可自设域名/POST任意路由/读取输入回调；host 自己渲染真实 origin、表单、账号选项；配对 login-once 设备仅本次输入，隐藏保存/自动选项，不展示已有凭据的秘密。禁止 A2UI question、普通聊天、SSE/WS/tool args/历史、URL/query、文件、日志/error detail、截屏、cmdline/env 与待办 JSON携带秘密。
- 凭据通过 ctx.host.credentials.writeJson 或 sealValue 于本扩展受保护路径（生产不能以未加密 fallback），账户列表不返回密码，username 可掩码，写新密码才变更，无 reveal 接口，不复用 secret-vault 读取明文/placeholder。scope精确 origin=(scheme,ASCII host,有效port)+profileId+accountId，不使用 eTLD+1 或模糊域名；多个账号/新域/port/iframe/跳转默认询问。手动输入不记录，密码期所有模型观测和截图停止，提交后立即释放引用（不承诺 JS 内存绝对擦除）。浏览器 Cookie/下载保留在专用 profile，仅本机；移除账号不代表注销站点。

### 3.3 实际浏览器安全

默认仅公开 HTTP/HTTPS 目标，拒 file/chrome/devtools/javascript/data顶层、本地路径、URL userinfo、loopback/private/link-local/metadata/保留 IP（含IPv6映射、DNS rebind）。实际由 context route、所有 redirect/popup/frame/subresource、受控 HTTP/CONNECT egress proxy 统一执行，ServiceWorker 禁用；proxy 解析DNS并校验允许IP、连接**刚验证的同一IP**，HTTPS不MITM、浏览器验证站点证书；Chromium强制代理，取消默认回环bypass，限制 QUIC/WebRTC 非代理UDP/DNS bypass，禁止公开调试端口。复用 shared vendor-install 实际IP判定；代理失效/无支持 fail closed，未验证OS egress封锁不宣传绝对隔离。

**真实内部开发网站的例外**：owner 在设置专用“内部开发origin”区逐个输入 exact scheme+ASCII hostname+port（如获授权开发服务器的明确origin），要求展示解析IP、确认安全范围，服务端固定 profile/agent或特定task scoped grant、可撤销/有效期、再次解析并只连接白名单允许的、被核验的确切IP，禁止通配内网网段/任意本机地址/跳转扩大授权；跨origin资源需各自批准，不让模型临时授予或配置。即使owner也不能准许 metadata（含链路本地/云保留特殊主机）、SeedAgent管理API或调试端口、worker控制入口、凭据管理服务等硬拒目标；owner自选开发server origin 若与这些同一host:port冲突则拒绝，不能把“允许一个开发页”当成全站内部管理权限。真实 HTTPS 或真正本地安全 transport 仍强制用于查看/控制/密码，授权一个内部HTTP目标不等于允许从该目标向用户不安全链路传秘密。TLS/direct-loopback受控的授权开发fixture测试与纯测试启动白名单分开：测试 fixture 白名单只在隔离测试入口内，不可成为线上通配API。网页作为不可信数据，不能自行扩权或要求提供密码；网络拦截必须覆盖 DNS rebind/redirect/popup/subresources/WS、内部 origin grant scope与撤销。


worker 从实际当前 task/tab/frame 枚举唯一可见 password input + username/form，计算实际 frame origin、顶层origin、pageEpoch、form action resolve 与 fingerprint。仅同源 HTTPS 表单（真实受控开发HTTPS例外仍须精确许可），未知JS submit、不同源iframe、跨域/MFA/OAuth/多个歧义form→人工接管。绑定 **实际 ElementHandle 与实际 Frame/同 document navigation epoch**（generation+tab ID+frame identity+document epoch+form handle+password element handle+username handle+action+一次性 challenge nonce/expiry），不是可重选的selector、可复用CSS locator或指纹猜测；challenge只在 worker 内存、durable pending仅存非秘密opaque reference及真实origin/epoch，worker重启自然失效。领取、最终执行前在任务互斥锁内立即验证这些实际 handles仍connected、可见、可编辑、仍属原document/frame/原form、type仍password、原action同源且未改变；不能 locator重试/导航重绑/替换字段，handle detach/page或frame导航/DOM替换/表单method/action改变均stale。consume challenge CAS 一次后在同一worker命令使用原handle、禁止自动重查找；用户分别决定密码填写及是否提交。执行中网页JS可以在输入时读取其自己的值、动态改变或导航，因此不能以事前检查保证站点行为；动作后再检测实际document/epoch/form及worker ack，跳转、异常、断连造成无法证明效果即 uncertain，绝不重试填密码/提交或信任新页面。真实站点同源JS仍可读自己的password，不能绝对防止其恶意脚本行为。测试在claim后/开始执行前/执行中同步替换element、切frame/导航、change action、断连ack，证明未误填、旧challenge不可再用。


模型 snapshot 只返回有界语义树/可见 element opaque refs/短文本，不读取表单值、hidden field、原始DOM/JS、cookie/storage，人工接管/秘密期不返回任何真实页面语义。**一期不提供模型截图、ImageContent 或截图作为ToolOutcome**：实际 pi-durable ToolOutcome 会进入转录，不能虚假保证模型观测不落历史。DOM语义本身也可能敏感并实际进入正常模型/工具 transcript，明确告诉用户；必须执行上文安全transport、权限、敏感会话历史访问规则与审计。用户实时 viewer 的截图是独立授权二进制通道、仅短期内存、无缓存/录像/历史，秘密输入期冻结/遮罩，不将二进制帧作为工具结果。站点自行显示的秘密无法保证自动识别；涉及秘密阶段彻底停止采集，解除时重新验证实际页面，任何业务数据观察遵循原任务授权/人工交还。

## 4. 安装、profile 与存储

### 4.1 已验证基线

本机实际 SeedCode node_modules/playwright-core 1.61.0，browsers.json Chromium revision 1228 / Chrome for Testing 149.0.7827.55。官方 CLI 实际 --help 支持 install chromium --no-shell --no-progress。生产采用明确审核的精确版本+revision（实施核官方 registry/SRI、安全与目标OS），不随模型换。设置“检查更新”查远程 stable 并提示，只有扩展内已验配对的版本允许用户主动安装；未知新版本先随扩展升级审核，避免自动漂移。只管理完整 Chromium，不下载 headless-shell/Firefox/WebKit，不 --with-deps，没有系统 npm/npx；系统 Chrome/Edge 由其自己更新，指定系统模式只装 PW 驱动不必下 Chromium。

用 ctx.paths.vendorDir()/runtime，复用 shared installVendorPayload 同卷原子 staging，内层 installNpmClosure 精确 playwright-core（当前无依赖），再用宿主 process.execPath + staging/node_modules/playwright-core/cli.js install chromium --no-shell --no-progress。PLAYWRIGHT_BROWSERS_PATH=staging内browsers、禁GC、官方CDN、TLS严禁禁用证书校验，剥离 NODE_OPTIONS/NODE_TLS_REJECT_UNAUTHORIZED/任意 download override/host bearer/credential 等非必要环境。安装限时/下载体积总额/解压限制和清理由正式 builder 检查；真实 browser revision/executable 启动 smoke 用独立临时 profile，保存 manifest(platform,pwVersion,revision,actualVersion,hash)，整个配对成功后原子替换且新路径重新验证，否则回滚旧，运行中任务/安装冲突409。无自动安装网络动作，工具缺依赖返回设置提示。Windows签名/系统既知绝对路径、Linux/macOS可信安装路径/真实文件权限/版本；指定exe仅 owner 可设置，拒 UNC、相对、junction/软链路径越权、任意脚本/参数，spawn argv无shell。测试按真实能力报告。Linux headless 预检 OS库和 sandbox 权限，缺依赖仅提示，不自动sudo/Xvfb安装。

### 4.2 数据目录

- extension-data/browser/profiles/<validated-profileId>/ 默认专用 Chromium user-data-dir；downloads/<profileId>/ 下载文件，stop 不删盘；profile-registry.json owner 配置；tasks.json 非秘密任务账本/进程证明；login-requests.json 非秘密 durable 待办+outbox；credentials/accounts.json trusted-host 加密。
- 自定义 profile 路径仅 owner 选安全绝对目录，首用须空目录/本扩展已建立 marker，实际 realpath 及每级 lstat 防父子越界、junction/软链、UNC/系统/home root/日常浏览器 User Data/已有任意 profile、项目 workspace/其他 agent/credentials/host data（默认本扩展根例外），相同 canonical profile 不重复绑定。专用 marker 标记 extension/Profile ID；每次启动再次核验。单profile单实例 OS锁+扩展锁（真实其他 Chromium 锁阻止）。停止/空闲/重启/unload不删Cookie/下载；一期不自动清用户资料，删除另批准。下载仅验证浏览器自己的 basename 后 saveAs 到指定 root，限单文件50MB/总500MB；避免覆盖/路径穿越/模型任意本地路径导出，不运行下载。实现时确认实际 Chromium 持久 context 的下载保留语义。
- local-backup/restore 普通 extension-data 包含该目录，必须新增 browser本机私有排除（profile、downloads、registry、pending、进程锁、账号；此扩展可以重新安装/配置，不把用户登录搬机）。credential-snapshot-sync deny browser root/子路径、拒通过父目录间接覆盖，保留 credential-only 密钥保护的正式迁移/换密码能力（不能在普通跨服务器复制 browser secret）；真实用户启动同步脚本若绕过宿主 API，必须报告需显式排除，不擅自修改现有脚本或数据。本机任务和账号不跨服务器同步；同一个服务器跨PC/Android/Web实时状态共享。

## 5. Runtime 分工与文件

Hub src/extensions/browser：
- package.json、index.ts 注册 browser deferred tool、extension event source、route scope、onStart/onStop/onDispose、session/agent delete/disable、maintenanceBusy。
- types/protocol.ts BrowserDriver 最小接口：open/close/tabs, navigate/snapshot/act/input/screenshot, detect+validate form, process health；playwright-driver.ts + worker.cjs 从绝对 vendor path load，真实一worker/task，一persistent context/profile，Node子进程 IPC（version/nonce/generation/seq、schema、fixed command set、bounded response/deadline），不开放调试CDP或任意 eval，最小环境无 bearer/password args/env。worker 使用现有官方包 asset 机制发布固定审计文件，不改用户未提交 build-ext.mjs。
- installer/settings-routes、profile-store、task-store/task-manager、network-policy/egress-proxy、process-monitor、login-store/coordinator、credentials、routes、tool；按真实职责适度合并，不造多层转发。
- ui-src SettingsPanel tabs、BrowserTaskViewer overlay、BrowserToolCard/LoginCard、headless-state；注册 settings/tool-card/message-block/headless，不新 sidebar；SeedCode host固定可信 modal及恢复 bridge。UI只通过 SDK/正式HTTP/WS契约。

BrowserTask 持久非秘密字段 {taskId UUID,ownerAgentId,ownerSessionId,branchId,profileId,generation,lifecycle,control holder, tabs/current,createdAt,lastActivity,rss estimate,pid proof,revision}；启动前登记profile锁及task intent，真实 worker/浏览器成功后running。状态 starting→running↔idle→stopping→stopped，失败/crash→lost/stopped/owner新开generation；另正交 control agent/human。每任务唯一命令串行锁，action到安全边界后原子接管，由一个 owner或授权device connection+lease nonce+revision 控制，其他客户端409；接管后所有agent action及观测停。点击/触摸/scroll/键盘/IME committed text/导航/tab command从真实 viewer 输入，坐标按最新 viewport/frame epoch 归一换算，服务器校验边界、generation、lease、principal active；普通模型动作opaque elementRef+tab epoch，导航/DOM失效410，禁止任意selector/JS及 password hidden field。无原CDP、真实浏览器由服务器工作。人工 lease 失效后清除 lease、按会话归属返回 agent/human；操作结果不确定时由 needsObservation 禁止相关 AI 操作，需接管检查后交还。

实时画面：用户点开 overlay 才拉 owner或授权viewer的安全transport无缓存帧，独立受控 HTTPS 二进制通道/REST，默认 ≤2fps 可调、全task token bucket、1280×800/512KB每帧，帧带seq/epoch/viewport、失效取消，关闭 viewer/隐藏/后台零采样；系统 WS只状态不带图，不持续视频。模型snapshot只返回有界DOM语义文本，不提供任何图片工具结果；人工接管/登录/秘密期禁止真实语义观测。用户密码/敏感输入时冻结/遮罩帧，恢复后按授权。副作用操作明确遵守用户授权（表单提交/支付/删除/发消息非默认“点击即允许”，遇需要判断转用户确认/接管）。

默认资源2同时task/每task4tabs/4待办；启动、导航30s，单action10s，idle10min/授权pending15min TTL；owner可调在硬上限内。真实轻量 RSS 每5s（Linux /proc、Windows经绝对系统API/CIM读取实际 working set，own worker子进程树；共享页可能重复，明确估算，失败显示未知而非虚构）。总软1.2GiB、硬1.5GiB，先拒新open/停最旧idle，活动人控不随机杀；严重持续超限明确停止理由。stop/stop-all 幂等只作用自己已登记进程；先 browser/context close，再限时退出worker、核实自己残余进程树，复用 killProcessTree（Linux detached POSIX group/Windows taskkill），进程异常恢复必须核 PID、创建时间、实际exe及专用profile/generation marker，PID复用/未知 fail closed；不按image名杀Chrome，归属未证实不解除可能在用profile锁，提示手工检查。保留磁盘，short terminal metadata清理不等于删profile。

## 6. 工具与 API

一个 browser 工具 deferred:true、callers:["model"]、executionMode:"sequential"、replay:"unsafe"，TypeBox discriminated action schema，不接受任意额外JSON。输出固定安全 error/status、bounded semantic snapshot（16KiB上限），不回显秘密/任意网页错误URL token。actual session/branch/agent权限由 SDK 解析，模型不传权限、exe/绝对路径或账号密钥。工具也不提供 callers tools，code mode不绕过权限；显式禁止聊天传密码。

| action | 职责 |
|---|---|
| open | 已配置profileId、可选符合策略URL，实际创建/同session task，唯一taskId |
| navigate | tabId URL；新page epoch，redirect策略全覆盖 |
| snapshot | tabId 可见语义树/opaque refs+epoch、无输入值，人工/秘密期拒绝 |
| click/fill/scroll | ref+epoch 唯一可见元素或 bounded scroll；fill只非secret字段，password提示 wait |
| wait | 有界等待page state；mode login/manual 建真实 user request并native park |
| tab | list/new/select/close 自家tab |
| list/stop | 当前实际session 自己task，幂等、不删盘 |

管理 API /api/extensions/browser：
GET status，vendor/status/install/check-update shared；GET/PUT settings、POST settings/launch-test；GET /api/devices（沿用宿主owner清单、不另造设备API）、GET/POST/PUT/DELETE device-grants（owner实际配对列表和CAS）；GET/POST/DELETE internal-origin-grants（owner，因此不可通过模型创建）；GET/POST profiles、PUT profiles/:id；GET tasks（owner或按scope的已授权设备，可safe session view）、POST tasks/:id/stop、POST tasks/stop-all；GET tasks/:id/frame（二进制no-store）、POST tasks/:id/{takeover,heartbeat,input,release,navigate,tab}；GET login-requests?state=pending 和 /:id、POST /:id/{claim,resolve,cancel}；GET/POST accounts、PUT/DELETE accounts/:id。不可匿名/public，鉴权头 bearer、scope/body schema/size、no-store/revision/operationId、owner或相应device scoped grant/transport/maintenance gate。固定 400 malformed、403 permission/transport、404 unknown、409 stale/busy、410 expired、429 budget、503 unavailable。危险重复请求 exact idempotency，服务器永远权威。一次真实授权的秘密经短安全HTTP body，不经状态WS。

会话 BrowserTaskCard keyed taskId、仅 browser.open initial card/唯一非秘密 durable ref（可 displayableKinds browser:task/message-block），每步不堆多个任务卡。登录卡 keyed requestId，真实域名从owner或授权viewer/login-once安全GET，未授权普通配对设备只显示“需owner”。headless 登记与任务页/卡片共享唯一数据store；浏览器任务列表嵌现有 extension-settings dialog。点击 task card 即打开 viewer 控制 overlay，移动全屏；登录继续走固定 trusted modal 或人工接管，terminal所有客户端关闭/更新。切 gateway 清表单/图/lease/缓存，旧服务迟到结果不写新服务器。

## 7. Durable 待办、原子授权和恢复

Pi-durable安装类型已确认 defineSignal({name,version,schema}), signal.key(requestId)，Tools可返回 ToolPark {kind:"sleep",until,signals:[key],checkpoint:{requestId}}，api.taskId/callId/checkpoint/wake/readSignal，harness.signal。browser replay unsafe 仅 wait 返回 native park，禁止中断click/fill等自动重放。若 installed harness 的 parked recovery与预期不同，先真实 harness集成验证并修正为只读非秘密 native wait 任务/信号，不可用 question/terminate+后发伪用户消息；不把 durable park 包进不可恢复 in-memory Promise。

1. 从实际 worker 页面或用户显式控制动作发现需要人工处理，冻结Agent。由实际 nativeTaskId/callId + session/branch/generation/epoch 得出稳定 requestId；原子 JSON store单锁登记 {requestId,nativeTaskId,agentId,sessionId,branchId,taskId,profileId,generation,tabId,pageEpoch,frameRef,origin,formFingerprint,expiresAt,revision,state}，没有密码/username/页面文本。重复同call返回同row；emit只是失效通知，模型park checkpoint只含requestId。早到 resolution 先持久 terminal，然后 native signal，必须实测信号在park前/后都有效。
2. owner或实际授权login-once设备 safe GET truth → claim expectedRevision CAS pending→claimed，同时验证 actual principal/active grant scope+rev/lease/task generation/expiry。两个客户端同一行只能一个获claim；claim不是填写完成。取消、过期、撤销、tab nav/closed、session reset/delete/active branch切换、extension disable、stop/server restart 同一store变为 terminal，释放控制权并通知。
3. 真正用户授权（owner或实际login-once设备，后者仅本次、不得保存/auto）或已启trusted-host的owner精准自动授权，最终真实form element/frame handle、document epoch、一次性challenge/action/origin/tab/generation再次验证；secure transport/current principal与grant+maintenance+加密状态按需复核，禁止selector重试、rebind或挑战重放。先持久 non-secret effect intent+唯一attemptId，再单任务锁下一次执行实际输入。临时密码直接专有IPC、无history/log/DOM snapshot。收到worker ack并核后置document/epoch/目标表单状态才持久化terminal；导航/异常/ack无法证明或crash中介态 → uncertain，要求主人重查，不能盲填/重提交。存账号和登录效果各自明确结果，不能不确定时重发秘密。等待过期不执行外部动作。
4. terminal同一个 durable commit写 outbox {signal key,enum outcome,pendingDelivery}，随后通过原session的 withSessionDocs 获取原agent harness（不能以current withDockedBranchDocs / active分支代替原scope），核存储中的原agent/session identity、原branch所属session、实际nativeTaskId在harness中所属conversation等，active branch已变化则取消旧pending或明确原等待关闭，不投向新支路；Harness.signal不核调用者，故必须服务器先证明归属且不采client传入的nativeTaskId。验证后 harness.signal(taskId, token, key, {requestId,revision,outcome}, context)。结果只枚举 completed/cancelled/expired/stale/uncertain，不含密码/URL/token。实际SignalResult严格枚举 delivered|duplicate|invalid|closed|not_found；delivered/duplicate→记录送达，closed/not_found→原wait已关闭/不存在并终态收敛，invalid→delivery_failed 终态、记录固定错误码，TTL/cancel原wait收敛、不再投；只有未知网络/进程异常可按有界退避重送**同一signal**，最大重试/TTL后终态提示，不无限投或另造user message。原 tool醒来读取api.checkpoint+server终态，不重跑open/fill/click。cancel hook幂等结束请求；until+server定期收敛。exactly-once指 claim/终态/native signal；网页不支持事务的外部效果最多一次attempt、不确定不重放，不虚假保证网页 exactly once。
5. host restart：已持久terminal+outbox可安全重投；未完成且旧browser generation/frame丢失，一律 stale/uncertain并signal原会话，主人在新真实页面重新授权才能继续，绝不凭旧form/token补填；崩溃profile锁和进程证明先校验。abort/delete/disable 清理等待和资源，回收terminal12h或设置有限保留，但原native receipt仍由宿主拥有。维护不持无限lease。

WS沿用 ctx.events.emit(sessionId,"ext.browser_state",{taskId,requestId?,revision,changed:true})，eventSource attach重放仅同类非秘密 invalidation，普通事件不携带origin/截图/明文。headless UI订阅现有 extension-events、notify-server-connection 的真实 hello_ok/reconnect、focus/visibility/online、active gateway revision，主动 GET authoritative pending/task list；迟到旧gateway/rev丢弃，跨设备terminal自动关闭。必要只增SDK只读 connection event，不直接读token、不新建第二通知WS；frame通道owner或授权viewer的安全transport、单独低帧率，不持续录屏。系统通知仅“浏览器需要操作”不透露网站/账号。不同服务器数据绝不混用。

## 8. 实施步骤、阶段阻断与交付

1. **方案独立审查并裁决，不先生产改动**：owner/trusted-host、root限制、headless真实接管、nativepark/signal、公开网络与代理、内部开发exact-origin授权及profile backup/sync。
2. **合同基础**：SeedAgent SDK最小真实安全连接/加密状态/现有实际设备清单能力（GET /api/devices，不新增泛权限系统），复用现有helper；paired scoped grant与撤销、真实内部origin policy、敏感会话传输门禁先验证端到端；browser本机data backup/restore/snapshot sync排除。SDK同步构建，两仓契约测试；宿主可信表单及连接event只增加最窄通用接口，不私有跨repo引。测试真实 Piwake parked/signal restart 后方可进入下一步。
3. **driver与生命周期**：实际vendor installer+精确配对、system executable/profile校验、worker IPC、网络代理/策略、真实 browser launching/headless、tasks registry/lease/idle/memory/cleanup；安装指定浏览器依赖放隔离目录，真实 managed install能测才写已通过，系统Edge fixture不冒充Chromium下载。
4. **durable 登录+工具**：正式 browser tool、待办CAS/outbox、真实form origin+action、可信模式加密账号store + host secure modal接口、one-time/manual/control权限。真实本地fixtures验证早signal/崩溃/重启/跨端。
5. **UI**：extension-settings三个页签、task cards、headless restore/跨端同步、真实viewer接管/鼠标触摸/键盘/IME/导航/标签、主人主动交还，移动全屏和modal焦点。用户确认设置页不新增左导航。
6. **质量验收**：定向→三仓 npm run check→真实隔离desktop+390×844 mobile E2E→独立审核/视觉截图→报告并授权后才提交/推送/部署。检查 git status/diff --check/新文件；用户两个在途文件不触碰。实际官方只构建browser与必要SDK；若宿主安全API变化PC host:update（授权+空闲+保护同步钩子），browser官方包单独覆盖保marker。SeedCode可信modal/协议UI变化Android需新APK；Hub单独扩展后端/服务器提供UI不必。此任务不部署/重启/安装APK，也不改正式数据。

### 真实验收矩阵（不是mock冒充E2E）

| 区域 | 审核/测试阻断条件 |
|---|---|
| 安装 | pw revision/Chromium成对单装；检查版本/失败保旧/互斥；无npm/sudo/其他浏览器；真实启动 smoke，系统Edge/Chrome拒伪装/UNC/个人profile，Linux实际系统库/sandbox，未验证平台明确。 |
| 任务 | 真浏览器两个profile多tab真实导航/点击/fill/scroll、opaque stale refs、跨session禁止、deferred；stopAll/idle/kill/重启孤儿/PID reuse不杀日常Chrome，Cookie与已完成下载保留；RSS实测和预算拒新任务。 |
| 网络 | 真实 local/metadata/private redirect/popup/subresource/frame/WS/IP映射及DNS rebinding pinned connect；owner内部开发exact origin可用、scope/撤销、禁止host管理/metadata及跨域扩大，代理失效fail closed，禁止file/chrome/CDP；未验证 OS egress 不承诺强隔离。 |
| 权限 | owner/未授权device/授权viewer/control/login-once scope、两端CAS、撤销立即断帧/lease/claim、伪造body/headers/真实代理与回环隧道、安全transport覆盖frame/DOM/chat history/search/export/SSE/WS/attach/retry/模型provider/手动输入，额外真实viewer scope/owner gate，HTTPS未授权配对也不得读取转录；HTTP LAN只安全状态，加密off，trusted-host默认关/风险同意明确，精确origin/port/profile/account授权，真实frame+element handle+document epoch+challenge/action/navigation TOCTOU变化、禁止selector重绑、后置ack uncertain、OAuth/MFA手动。账号列表无明文，保存加密。 |
| Durable | native park before/after signal，设备竞争 claim/resolve一次、cancel/过期、双客户端更新、实际分支切换race只取消原pending、不投新支路、SignalResult invalid/closed/not_found有界终态、crash前后/outbox重投/原wait醒来不重跑外部动作/无重复用户气泡、restart旧page stale，session delete/extension disable。 |
| 真实接管 | 桌面+390×844实际网页frames、真实pointer点击/触摸滚动/键盘/IME、坐标缩放、导航/tab、AI暂停/交还恢复、另设备冲突、失联lease与stale input；后台不采集、modal焦点/Tab/Esc/overflow，系统OS窗口不假称。 |
| 零泄密 | 使用独特假密码检测所有模型工具参数、history、nativecheckpoint、persisted pending、SSE/WS/截图/日志/error、argv/env、HTTP响应、普通备份/同步均不存在；仅trusted-host明确加密存盘，manual不存密码，原profile Cookie本机保留。坦诚同UID/root不能绝对隔离。 |
| 性能/部署 | 当前真实frame采样有界，hidden无poll、进程内存释放；三仓全量check、真实官方bundle、实际浏览器E2E、独立安全审查和PC/移动截图人工验收。手机viewport不是APK真机，Linux/macOS/物理安卓未测明确写。 |

## 9. 审核所需裁决

- 默认 manual-only + owner显式可信主机模式（明确不能抵御同UID/root）是否接受？若要求真正对抗任意shell则禁止保存/auto，另行建设独立信任边界。
- 配对 Android 正常入口已裁决支持：owner可对服务器实际active配对设备授予可撤销viewer/control/login-once和task/agent/profile scope；默认未授权仅安全状态；永久账号、trusted-host、安装和全局设置仍owner，不把所有配对设备提升为owner。
- 接受 headless完整 Chromium，不需要Xvfb；真实接管只网页viewport、默认2tasks/4tabs/10min idle/15min pending、公开网络策略且不关闭renderer sandbox，不安全系统状态明确阻断。
- 接受 native unsafe tool/park + non-secret durable outbox，只保证claim/terminal/signalexactly-once，未知网页外部效果不自动重放。

审核需逐条验证可实现性、关键安全边界和验收矩阵；非必要可逆细节由执行者自行收口，不反复问主人。

## 10. 实际使用与安全边界

1. 先安装并启用正式扩展「浏览器」。在现有扩展设置弹窗打开「设置」，选择受管 Chromium 或已存在的真实 Chrome/Edge 可执行文件。更新检测比较本扩展当前认证支持版本与已安装版本，不追随未经审查的 npm upstream；扩展升级后若 pair 变化明确要求重装。受管包固定 Playwright 1.61.0 与 Chromium revision 1228、只下载 Chromium、不使用系统 npm、不安装系统依赖。安装事务验证包及受管浏览器真实路径后才切换 runtime；随后显式执行启动测试，确认本机依赖、sandbox 和浏览器能够真正启动。
2. 在「浏览器」页点「初始化资料」创建首个专用 profile（owner 显式触发，安装/启动不再隐式创建）。默认位于扩展 dataDir/profiles；可配置独立 profile 根目录或新专用目录，不可使用日常浏览器资料、宿主数据目录或工作区。Linux root 下由配置的 worker 身份创建并拥有资料目录链。停止任务不会删除用户资料或下载。清理身份不确定时阻止复用有关 profile，由管理员查清原进程，不盲杀。
3. 「浏览器」页新建任务，点击任务卡打开真正的网页 viewport；需要时接管，再交还。PC 使用鼠标、滚轮、键盘；移动端使用触摸与专用输入框，旋转后重新映射真实 viewport。不是系统窗口远程桌面，不支持操作浏览器原生系统窗口、Passkey 或 MFA 系统对话；此类流程需要用户按网站要求人工处理。自动识别填写仅支持单一、可见、可验证同源顶层 POST 登录表单；其它 iframe/登录跳转/表单不确定时转人工接管，而非放松域验证。
4. 默认 manual-only，模型控制须由 owner 启用。只在 owner 明确接受同 UID/root 风险后才能启用 trusted-host。非对抗性安全：秘密不经模型工具参数、常规扩展 UI、SSE/WS、持久化 pending、日志；但恶意同 UID 或 root 任意 shell 可绕开应用边界读取浏览器 profile，也能改变或观察运行环境，不能声称 OS 级隔离。永久账号及自动填充要求已启用真实凭据加密。一次登录填充仅表示实际字段填入，不代表已提交、已登录或网站确认成功；可信填写成功后，若已开启模型浏览和模型凭据权限且原会话、页面和授权均仍有效，控制权交还原会话，由模型按用户授权重新观察并单独操作提交按钮、核实结果；填充本身不提交。未开启模型凭据权限时仍由用户接管并自行提交。恶意网页可以自行展示任何输入内容；网页画面不是与该网站之间的秘密隔离边界。为便于在查看器内完成网站登录，密码焦点不暂停画面或键盘输入，也不遮罩输入框；请谨慎授予 viewer。明确的 manual release 表示用户确认交还。
5. 配对设备默认没有 browser viewer/control/login-once；owner 逐设备及范围授权，登录一次必须同时具备有效 viewer 和 control。撤销可切断后续帧和输入，已经跨越不可撤销网页 effect 边界的命令标记 uncertain，不能盲目重放。默认远程 HTTP 只提供安全状态；owner 明确开启「允许 HTTP 连接」后，真实已认证且在授权范围内的 IP 客户端可正常查看页面、操作、查看受保护历史和使用账号。HTTP 未加密，不等于 TLS。
6. 远程部署建议使用可信 HTTPS 或可信本机/代理连接；HTTP 链路未加密，风险由部署者自行评估。
7. 内部开发站点默认禁止，需要 owner 预览准确域、端口、解析地址并授予具体范围和有效期。禁止 metadata/保留映射/宿主管理端口；每次代理连接重新验证，已建立连接在授权到期或撤销后实际断链。浏览器内代理不是对同 UID/root 的 OS 级网络隔离。
8. Linux 默认完整 headless Chromium、renderer sandbox 打开，不装 Xvfb、不 sudo。若宿主以 root 运行，初始化资料时弹窗确认创建专用非 root worker `seedagent-browser`（或手动配置已有账户 UID/GID），并准备属于该用户、可访问的专用 profile/download 条件；vendor 运行时需 worker 可读（/root 路径链 o+x），默认 dataDir 也需 worker 可穿过；不满足就明确失败。已知限制：Node spawn/fork 的 uid/gid 不重置补充组，worker 会继承 root 的 supplementary groups（root 通常无补充组，若存在需额外用 setpriv --clear-groups 收紧）。此次实机验证为 Windows 系统 Edge 和纯本机测试站点，Linux/macOS、正式 APK、实际 HTTPS/SSH 隧道部署、受管 Chromium 真实联网下载安装均未实机验收，不应宣称已经通过。

### 安全回归与运行说明

- Hub 定向：tests/extensions/browser/safety.test.ts；实际 DNS/CONNECT 使用隔离本机连接，不访问外站。
- 实机 worker 定向：tests/extensions/browser/real-worker.test.ts。显式设置 SEED_BROWSER_TEST_EXECUTABLE 指向实际签名的本机系统浏览器，同时设置 SEED_BROWSER_TEST_PLAYWRIGHT 指向已安装的 Playwright 1.61.0 目录；测试复制至隔离 vendor，创建临时 profile，双本机 origin，无真实用户秘密或资料。未配置这两个环境变量时自动 skip，而不是把 mock 当实机。
- SeedCode 浏览器集成：e2e/browser-ui.spec.ts，按项目隔离 E2E 环境执行 desktop/mobile；真实浏览器驱动、实际 native park 及可信宿主登录模态框是单独验收门。
- Linux root 定向：tests/extensions/browser/default-profile.test.ts 的 `it.runIf(linuxRoot)` 用例（worker 缺失阻断、专用目录归属、部分配置拒绝、非法 JSON 400）；非 root 环境跳过。`real-worker.test.ts` 在 Linux root 下需为 fixture 配置 workerUid/Gid，否则 `profileWorker` 直接拒绝。

### 实施验收记录（Windows 隔离环境）

- Hub 全量最终 `npm run check`：333 文件通过、3625 项通过、15 项跳过（包含默认无显式系统浏览器测试路径的实机测试；以下另行显式运行）。
- 安全定向 12/12：认证支持 pair 更新检测、登录验证期间取消、intent 后取消/不重放、登录权限组合、分支改变/删除、open 请求指纹、mark 失败关闭、未知效果必须重新观察、restart 不重放、metadata/host port、DNS 复核、实际 CONNECT 到期断链。
- 实际签名 Edge + 独立 Playwright 1.61.0：1/1 单独启用，完整 driver 启动、PID/启动身份与错误身份拒清理、真实 RSS、正常结束后 profile 可复用、真实跨源 iframe 密码拒写、隐藏/透明 DOM 不进入 snapshot、正常文本实际输入、真实 form 识别/精确填写/不提交、密码不进入 snapshot、密码焦点暂停帧、撤销 origin 后真实浏览器不再访问 fixture。测试 profile、vendor、HOME、AppData/Local、AppData/Roaming、临时目录均隔离。未使用现有浏览器个人资料、真实秘密或外网。
- 官方包 `npm run build -- --only browser`：通过。浏览器 1.0.0，44 项官方 manifest 中 browser.tgz 126473 字节，构建产物 SHA256 202CB27994E6A9238B09839276ECC5E06CE30AF67510D97B1E25A88010CA2E9D，实际字节与 manifest SRI/长度验证一致；未安装到生产目录。

- SeedCode 完整 check：1487/1487，类型检查通过。Hub Browser UI 独立严格 Vue 类型检查通过。SeedAgent 核心完整 check：2233 通过 / 15 跳过；核心独立安全定向 24/24。
- 真实隔离 SeedCode 浏览器 E2E：PC 实际网页画面、点击、中文输入、滚轮、接管/交还/停止通过；移动 390×844 实际 touch tap、中文输入、旋转到 844×390 后第二次 tap、交还/停止通过（移动最后单独回归 1/1，12.4 秒）。独立登录 PC/移动两端均通过真实模型工具发现/open/native park、重载恢复且不重复卡片、真实可信宿主密码模态、字段填入、敏感资产无授权拒绝/设备授权和撤销；既有 Familiar 抽屉高度链及真实终端 PTY PC/移动两端均通过。调试早期的失败未计作通过：真实 worker fork 参数继承和 Windows 隔离 shell 目录、Vue frame identity 侦听与触摸映射逐项修复并重新实测。不是 mock 浏览器，也未声称真实物理 Android、Linux 或外网 TLS 已验收。
- 真实整页截图：SeedCode test-results/browser-final-e2e 的桌面 browser-controlled.png、双方 browser-login-card.png 与 browser-trusted-host-form-empty.png；最后移动修复证据 test-results/browser-mobile-mapping 中 browser-tasks.png、browser-controlled.png、browser-landscape.png。截图仅使用隔离 fixture 页面及空白密码模态。竖屏保留远端真实 1280×800 比例，因此会 letterbox，不拉伸；横屏操作体验更宽。

## 11. 宿主边界与升级顺序（2026-12-27 收束）

- Browser 持有任务/Profile scope、viewer/control/login 授权、账号与 UI。宿主不保存浏览器会话保护记录，不提供 `ctx.host.protectedSessions`、`isSecureCredentialRequest` 或传输策略开关；历史、分支、资产与模型调用不再按浏览器标记额外拦截，统一使用宿主身份认证与扩展自身权限。
- 浏览器账号与 Profile 属于机器本地数据：普通凭据/快照同步不传播 `extension-data/browser`，普通全备份也不包含该目录；不再保留 `browser-sensitive-sessions.json` 或 `browser-transport-policy.json` 特殊台账。
- Browser 激活不再依赖宿主保护会话接口；旧版本宿主/扩展混装时不注册失效路由。SeedCode 只保留通用可信敏感表单宿主渲染能力，不含浏览器专用传输警告。
