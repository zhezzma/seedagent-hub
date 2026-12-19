# 本地 MCP 服务端（mcp-server）

将本机受控目录（与可选的本地 Agent 工作区）以**无状态 Streamable HTTP MCP 服务端**暴露给 Gemini、ChatGPT、Claude 网页端以及外部 MCP 客户端。

## 快速接入

### 1. 配置目录白名单与权限
1. 打开本扩展的**设置** → **「目录白名单」**标签页，填写允许访问的本地绝对路径（每行一条）或勾选已有 Agent 工作区，点击保存。
2. 在**「权限与高级」**按需开启读写、删除、终端命令、`codemode` 批量脚本或跨 Agent 编排开关（保存后实时生效，无需重启）。

### 2. 获取连接地址（服务器直连 / 本机隧道）
- **部署在有公网 IP / 域名的服务器**：配置 HTTPS 反向代理后，在设置页填入「公网基址」（如 `https://mcp.example.com`），保存后直接复制推荐连接地址。
- **运行在本机（无公网 IP）**：开启「隧道」扩展中的 **Cloudflare Tunnel**（支持零配置随机 HTTPS 域名或固定域名）或 **DevBridge**，回到本扩展设置页点「刷新地址与状态」，即自动拼出完整 HTTPS 连接地址。
- **本机客户端（Claude Code / Cursor / Codex）**：直接使用本机回环地址 `http://127.0.0.1:<port>/mcp/<secretKey>`，或 `http://127.0.0.1:<port>/mcp` 配合 Header `Authorization: Bearer <secretKey>` / `x-secret-key: <secretKey>`。

### 3. 粘贴到网页端 AI
- **无认证直连（推荐，适配 Gemini / ChatGPT 网页端）**：选择「无认证 / No Authentication」，直接粘贴含路径密钥的 `https://<公网域名>/mcp/<secretKey>`。
- **OAuth 2.1 自动发现模式**：粘贴不带密钥的 `https://<公网域名>/mcp`，客户端会自动发现 `/.well-known/oauth-protected-resource` 并跳转到本地授权确认页，输入设置页中的 `Secret Key` 即可完成授权。

## 安全说明
- 本扩展使用独立生成的 32 字节随机 `secretKey`，**与全局 `BEARER_TOKEN` 彻底隔离**；泄露 MCP URL 不会暴露 SeedAgent 的管理接口。
- **访问日志泄露提醒**：路径密钥（`/mcp/<secretKey>`）和 Query 密钥（`?secret-key=` / `?key=`）是为适配 Gemini / ChatGPT 网页端「无认证」模式的设计取舍，它们**必然会进入反向代理、CDN 或隧道服务的访问日志**。日志即泄露——切勿在明文 HTTP 链路或不受控日志中传播，一旦怀疑日志或链接暴露请立即点击**「轮换密钥」**；有条件时优先使用 HTTPS + OAuth 2.1 或 Header 鉴权。
- 随时可在设置页点击**「轮换密钥」**即时作废所有旧能力链接**并同步吊销全部已签发的 OAuth 令牌**，也可单独点击**「吊销全部 OAuth 令牌」**。
- **反代与 `trustProxy` 安全边界**：
  - 服务器公网直连并启用 OAuth 2.1 时，请在设置页填写「公网基址（`publicOrigin`）」以固定发现元数据与 `iss` 来源。
  - **仅当 SeedAgent 部署在已覆写代理头的本机或外置反向代理（Nginx / Caddy）后方且监听端口不可从公网直连**（例如仅绑定 `127.0.0.1` 或被防火墙隔离）时，才可开启「信任反向代理头（`trustProxy`）」；仅公网直连或仅使用 Cloudflare Tunnel 时请保持关闭（命中已注册 Cloudflare Tunnel 入口的回环流量无需开启 `trustProxy`）。
  - 开启 `trustProxy` 后，限流来源识别**仅采信 `X-Forwarded-For`（最右侧 IP）与 `X-Real-IP`，绝不采信 `CF-Connecting-IP`**，源站推导采信 `X-Forwarded-Host` / `X-Forwarded-Proto`；反代必须**主动覆写或剥离**客户端传入的 `X-Forwarded-For`、`X-Real-IP`、`X-Forwarded-Host` 与 `X-Forwarded-Proto`（例如 `proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Real-IP $remote_addr;`），防止外部请求伪造代理头。
- 所有**文件类工具**（`read` / `write` / `edit` / `ls` / `find` / `grep` / `move_path` / `delete_path`）均经过 `GuardedExecutionEnv` 与多根路径守卫，严格限制在白名单目录内，禁止符号链接（含 Windows Junction）、路径穿越、系统根目录与 `DATA_DIR` 敏感凭据目录，永不删除或移走白名单根目录及其祖先。**注意**：操作系统层面的**硬链接（Hard Link）无法通过路径守卫识别**，请勿在白名单目录内手工创建指向敏感外部文件的硬链接。
- **高权限开关提醒**：
  - `allowShell`（默认关闭）：执行前会锁定初始工作目录 `cwd`、限制并发槽位、拦截交互式命令并**剥离 `BEARER_TOKEN` / API Key / `DATA_DIR` 等敏感环境变量**，但无法提供 OS 容器级文件系统隔离——开启即等同授予当前系统用户级命令执行权限，公网暴露时请谨慎启用。
  - `allowAgents`（默认关闭）：仅暴露已勾选在「Agent 工作区」白名单内的本地 Agent，且强制隔离 MCP 专属会话、禁止向用户主 UI 对话注入提示；但**开启 `allowAgents` 等价于授予目标 Agent 自身的完整工具权限（含 bash）**，请谨慎启用。
- 关闭本扩展后，所有 `/mcp*` 与 OAuth 端点立即返回 404。
