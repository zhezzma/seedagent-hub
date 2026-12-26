# 项目运行 (Project Runtime)

在当前智能体的工作区内管理终端和开发服务；同一项目的会话可以查看同一组运行实例。

- **终端**：真实 PTY（官方 Pi Env），支持终端输入、尺寸变化、输出回放、停止和清理。面板关闭、切换会话、连接断开不停止终端。工具栏停止按钮保留终端及输出；运行中的终端标签 X 经一次确认停止其进程并移除记录和输出，未确认停止时不移除；已结束的终端可直接关闭。宿主退出时按现有宿主清理机制处理，历史会显示中断状态，不自动重放命令。
- **端口**：输入本地 HTTP(S) 开发地址或点击当前项目检测到的端口。PC 本机保留直连；移动端或远程连接的 localhost 通过当前 SeedAgent/Tunnel 私有预览，不需要额外公网端口。显式回环地址仅允许 1024–65535、拒绝 SeedAgent 自身端口，禁止转发至任意 LAN/公网地址。
  - 私有预览绑定当前设备与 Agent，使用内存短期票据（3 分钟无续期即失效），关闭、切换项目或撤销设备时失效。页面始终处于不允许同源权限的沙盒；不透传 SeedAgent 令牌、Cookie 或上游 Set-Cookie。支持常规 HTML、图片、CSS、JS 模块和同端口 HTTP 请求；跨端口/外部重定向、WebSocket 热更新、登录 Cookie/浏览器存储不在此安全预览范围，改用刷新。仅预览可信的开发服务：票据不是独立浏览器登录凭据，也不用于隔离恶意网页的主动网络导航。
- **开发服务绑定**：用于 SeedCode 端口预览时，默认监听 `127.0.0.1`，将 `http://localhost:<port>` 告诉用户。远程或手机通过现有授权通道转发，不必开放局域网端口。仅在用户明确要求绕过 SeedAgent 直接访问时才绑定局域网 IP 或 `0.0.0.0`；用户明确指定的绑定地址优先。
- **权限**：AI 发起的终端操作遵循工具权限门禁。交互终端等同于运行宿主账号下的 Shell，不是文件系统沙箱。仅适合受信任的本地项目；不要在会被回放的终端中输入秘密。无自动公网暴露。

普通一次性命令继续由 `bash`、`powershell` 工具承担；只在需要长时间运行、交互或观察持续输出时使用本扩展。终端与端口分别使用工作区「终端」「端口」标签，不依赖其他扩展。

**Windows 已知限制（Pi Env 1.12.0）**：持久 PTY 的 Ctrl+C 会发送原始 ETX 字节，原始输入模式程序可以收到，但 PowerShell 启动的部分普通前台程序不会中断。需要结束运行时请使用停止终端按钮；它关闭该托管终端及其进程树，不将 Ctrl+C 悄悄替换为强杀。


### Session-local terminal and HTTP preview

`terminal_open` defaults to the Agent workspace. To work in the active
conversation's own data directory, pass `cwdScope: "session"` (omit
`cwd` for that root), or use an absolute path within that exact session
directory. Relative paths are resolved in the selected root; existing
subdirectories are supported. No other session or arbitrary data root is
allowed. The UI's New Terminal still opens the workspace by default.
Session-scoped terminals remain associated with that session across
workspace changes, and are closed by session deletion/purge. HTTP previews
discover only listeners owned by running managed terminals, regardless of
the chosen root. Bind a development server to `127.0.0.1` by default.
