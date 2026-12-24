# 移动端隧道（tunnel）——多后端并发架构

tunnel 扩展把本机内嵌服务端暴露给手机：局域网直连**始终可用**（无需任何配置），
远程访问由三个可并发的隧道 provider 提供——**SSH 反向隧道 / 华为云 DevBridge / Cloudflare Tunnel**。
三者互不感知，可同时启用、同时在线；面板逐个展示状态与连接/断开按钮。

## 整体架构

```
registry.ts（provider 注册表：[sshProvider, devbridgeProvider, cloudflareProvider]）
   ↑ 只认 TunnelProvider 接口（tunnel-provider.ts）
   ├── index.ts / server-routes.ts：HTTP 分发层（协议无关，查表分发）
   │     GET  /state        → 聚合全部 provider 状态 + 局域网地址
   │     POST /start/:id    → 拉起指定 provider（失败 502 带原因；未知 id 404）
   │     POST /stop/:id     → 停止指定 provider（幂等）
   ├── index.ts onStart     → 服务端启动时按各自 autostart 逐个预热
   ├── index.ts onStop      → 停机时全部停止
   └── settings-routes.ts / ui-src/SettingsPanel.vue → 三个 provider 各一个设置页（tab）
```

新后端接入 = `providers/` 加一个实现 `TunnelProvider` + `registry.ts` 追加一行。

三个 provider 的公共约定：

- **状态形状统一**（`TunnelState`）：`idle → connecting → ready{url} / failed{error}`，
  附 `lastReadyAt`、`pendingReconnect`（当前退避重连序号，0 = 不在重连周期）、
  `urlVerified`（Ready 后公网可达性探测：true/false/null 未探测）。
- **错误边界**：请求级前置缺失（未安装/未配置）→ `start()` reject，路由层映射 502 带指引；
  运行态错误绝不冒泡（只进状态与日志）——隧道跑在内嵌服务端进程里，未处理异常会带崩整个服务端。
- **断线重连**：Ready 后断线 → 指数退避重启（1s → 60s 封顶），三个 provider 同策略。
- **子进程守卫**：DevBridge host 与 cloudflared 子进程 spawn 前写 guard 快照
  （`<DATA_DIR>/vendor/tunnel/*.guard.json`），spawn 前 `cleanupStaleGuard` 收尸上一实例孤儿。

## 手机或其他设备配对

- 在 LAN 或实际已连接的隧道地址上点击「生成配对码」。扩展调用宿主 owner-only `POST /api/devices/pairing`，仅将一次性 `code` 放入实际地址的 `#pair=` URL fragment；不会取得或显示主控令牌。
- 配对码10分钟有效、仅可核销一次；生成新码后旧码失效。面板关闭、地址切换或到期会清除当前显示。设备核销后获得独立可撤销的凭据，管理入口在客户端设备设置。
- HTTP 地址只用于可信网络，公网首选 HTTPS 隧道；即使是一次性配对码，核销 HTTP 请求也不具备传输加密。

- 与客户端设备管理共用同一个配对状态：通过 owner-only `GET /api/devices/pairing/:id` 轮询，成功兑换、过期或被替换时立即清除二维码与链接；两处生成的新码都会使旧码失效。

## API 契约（挂载于 `/api/extensions/tunnel`）

### `GET /state`

面板 3s 轮询的生命线（任何内部失败不 500）：

```jsonc
{
  "serverPort": 3000,          // 内嵌服务端监听端口（env PORT > config server.port > 3000）
  "lanIps": ["192.168.1.10"],  // 本机真实局域网地址（过滤虚拟网卡；面板生成直连二维码）
  "providers": {
    "ssh":        { "status": "ready", "url": "http://…", "error": null,
                    "lastReadyAt": 1730000000000, "pendingReconnect": 0,
                    "urlVerified": true, "configured": true, "label": "SSH 反向隧道" },
    "devbridge":  { … },
    "cloudflare": { … }
  }
}
```

每个 provider 记录 = `TunnelState` + `configured`（凭据是否齐备，未配置时面板置灰）+ `label`。

### `POST /start/:id` / `POST /stop/:id`

- `id` 取值：`ssh` / `devbridge` / `cloudflare`；未知 id → 404。
- start：幂等（运行中重复 start 返回当前状态）；前置缺失 → 502 + 中文指引消息。
- stop：幂等；断开连接/收尸子进程，远端监听随之自动释放。
- 认证由宿主统一处理：没有合法的主控凭据，宿主不会启动；扩展不读取、返回或共享主控凭据。

## 配置结构（application.json）

配置命名空间为扩展配置 `extensions.tunnel.providers.{ssh,devbridge,cloudflare}`，
每个 provider 一份独立切片，缺失字段回退默认值：

```jsonc
{
  "extensions": {
    "tunnel": {
      "providers": {
        "ssh": {
          "host": "",                 // VPS 公网地址
          "port": 22,                 // SSH 端口
          "username": "",             // 专用 tunnel 账号（首次连接自动生成，不在面板暴露）
          "password": "",             // 隧道账号密码（自动生成并保存）
          "remotePort": 18799,        // VPS 侧监听端口（sshd PermitListen 限制）
          "adminUsername": "root",    // 管理账号（仅用于首次自动配置 VPS，幂等预热）
          "adminPassword": "",
          "autostart": false,         // 服务端启动时自动拉起
          "hostFingerprint": null,    // TOFU 固定的主机密钥指纹（sha256 hex）
          "hostFingerprintHost": null // 指纹所属 host（host 变更即自动重新固定）
        },
        "devbridge": {
          "apiKey": "",               // 华为云 API Key（X-API-Key）
          "tunnelName": "seedagent",  // 隧道名（按名复用/重建，全局唯一）
          "autostart": false
        },
        "cloudflare": {
          "token": "",                // Zero Trust 面板创建隧道后复制的 token（仅与 publicUrl 同时填写时生效 → 固定域名）
          "publicUrl": "",            // 面板绑定的公网域名：与 token 同时填写 = 固定域名（token 模式）；任一留空 = 随机 trycloudflare.com 域名（quick 模式）
          "autostart": false
        }
      }
    }
  }
}
```

保存路径：扩展设置表单（写入时整体重建 `{providers:{...}}` 对象）；SSH 凭据自动生成与
TOFU 指纹固定也会写回 `providers.ssh` 切片。

> **破坏性变更（旧扁平键不再读取）**：旧版本的顶层散键
> `extensions.tunnel.host / port / username / …` 已**不读、不迁移**。升级后请在
> 扩展设置里重新填写（首次保存时旧扁平死键随重建自然消失）。

## 三个 Provider 的使用

### 局域网直连（始终可用，无需配置）

内嵌服务端本就监听全部网卡。面板常驻展示局域网地址二维码（自动识别真实网卡，
过滤 Docker/WSL/Hyper-V/VPN 虚拟网卡；多候选时可在面板切换）。若手机打不开，
检查 Windows 防火墙放行。

### SSH 反向隧道（自有 VPS）

**数据流**：

```
手机 → http://<vps-ip>:<remotePort>
     → VPS sshd（GatewayPorts yes，0.0.0.0 绑定）
     → SSH 加密隧道（本机主动拨出的长连接，每请求一个 channel）
     → 127.0.0.1:<内嵌服务端口> → Bearer token 校验 → 原路返回
```

出站方向连接，无需路由器端口映射。使用步骤：

1. **唯一的人工前置**：云控制台安全组放行入站 TCP `<remotePort>`（默认 18799，源 0.0.0.0/0）；
2. ssh2 运行时已随扩展内置打包（纯 JS 模式，无需按需安装）；
3. 扩展设置 SSH 页填 VPS 地址 + 管理账号密码（默认 root）；
4. 面板点「连接」：自动完成 VPS 幂等预热（建专用 tunnel 账号、GatewayPorts、Match
   最小权限；已就绪则跳过 sshd 重启秒过），然后以专用账号建立隧道；
   隧道账号/密码首次连接时自动生成并保存，不在表单暴露；
5. 就绪后 URL 为 `http://<vps-ip>:<remotePort>`，配合访问令牌即可在手机使用。

**VPS 侧变更明细（预热自动执行，幂等，仅供审计）**：

```
useradd -m -s /usr/sbin/nologin tunnel            # 专用账号，不可登录 shell
chpasswd                                          # 设置强密码
/etc/ssh/sshd_config.d/40-tunnel.conf             # GatewayPorts yes + Compression yes（全局项，不能进 Match；
                                                  # Compression 关乎隧道吞吐：sshd 默认 no，客户端强制压缩协商会握手失败）
/etc/ssh/sshd_config 末尾追加 Match 块：
    Match User tunnel
        PermitListen 0.0.0.0:18799                # 仅允许监听该端口
        AllowTcpForwarding yes
        PermitOpen none                           # 禁 -L 本地转发（堵出口跳板/内网 SSRF）
        PasswordAuthentication yes                # 全局禁密码的加固 VPS 上隧道账号仍可登录
        AllowStreamLocalForwarding no
        PermitTTY no
        X11Forwarding no
        ForceCommand /bin/false                   # 不允许执行任何命令
sshd -t && systemctl restart sshd                 # 校验后生效（restart 不断已建立连接）
```

全部命令幂等（Ubuntu 22.04 / OpenSSH 8.9 验证通过）。如需手工清理 VPS 侧配置，
请整块删除（从 `# seedcode 移动端隧道` 注释行到 `ForceCommand /bin/false` 行），
只删中间行会导致下次预热误删其后追加的配置。

### DevBridge（华为云开发隧道中继）

**数据流**：

```
手机 → 隧道公网 URL（devbridge host 子进程输出，authoritative）
     → 华为云中继 → devbridge host（本机子进程，自带断线重连）
     → 127.0.0.1:<内嵌服务端口> → Bearer token 校验 → 原路返回
```

1. 扩展设置 DevBridge 页填**华为云 API Key**（X-API-Key）；隧道名默认 `seedagent`；
2. DevBridge CLI 首次使用时经**官方安装脚本**按需安装（POSIX 拉 install.sh 执行、
   win32 拉 install.ps1 执行；落位与 PATH 由官方脚本自管，通常 `~/.huawei/bin`；
   脚本不可用时明确报错提示手动安装，不静默降级）。版本要求 ≥0.2；
3. 面板点「连接」后的生命周期（自动管理）：
   - 隧道按 `tunnelName` 复用；已过期（`tunnelExpiration`）或远端 404 → 删除重建，
     **单次 start 重建 ≤1 次**（重建后仍不可用 → 直接 failed，不再循环）；
   - 端口对象与服务端端口对齐：start 时 diff 现存 ports，多余的 DELETE、缺的补建；
   - 连接成功后续期到 720h（失败仅日志，不重试不进失败态）；
   - host 子进程退出 → 指数退避重启（1s→60s）；ready 超时 30s → failed + 日志尾；
4. 就绪后 URL 取自 host 子进程输出的 `Tunnel URL:` 行（唯一权威来源）。

### Cloudflare Tunnel（cloudflared 双模式：token+publicUrl 两全 = 固定域名，其余 = 随机域名）

**模式二分（自动，无开关，主人精化裁定）**：**只有 Token 和公网地址同时存在才走固定域名；否则一律随机**——

- **Token 与 publicUrl 同时填写 = token 模式（固定域名）**：

  ```
  手机 → publicUrl（主人配置，authoritative）→ Cloudflare 边缘
       → cloudflared（本机子进程，长连接出站，自带断线重试）
       → 127.0.0.1:<内嵌服务端口> → Bearer token 校验 → 原路返回
  ```

- **任一留空（含只填 publicUrl 不填 Token）= quick 模式（随机域名，零配置）**：

  ```
  手机 → <随机>.trycloudflare.com（cloudflared 输出解析，authoritative）→ Cloudflare 边缘
       → cloudflared --url http://localhost:<内嵌服务端口> --protocol http2（本机子进程）
       → 内嵌服务端 → Bearer token 校验 → 原路返回
  ```

**token 模式使用步骤**：

1. 在 Cloudflare **Zero Trust 面板**创建一条隧道（cloudflared token 模式）：
   Networks → Tunnels → Create a tunnel → 选 Cloudflared → 复制安装命令里的
   `--token` 值；并在面板 Public Hostname 里把域名绑定到 `http://localhost:<服务端端口>`；
2. 扩展设置 Cloudflare 页粘贴 **token** 并填写 **publicUrl**（面板绑定的公网域名，
   `https://…`）——两者必须同时填写才进入 token 模式（任一留空走 quick 随机域名）；
   token 模式下 cloudflared 不打印公网地址，URL 唯一来源就是该配置，
   绝不从输出解析/拼接；
3. cloudflared 二进制首次使用时按需安装（GitHub releases latest → 平台资产 →
   sha256 强校验 → 原子顶替到 `<DATA_DIR>/vendor/tunnel/bin/`；digest 缺失时回退
   旁文件 `.sha256`，两者都拿不到则不落位；darwin .tgz 形态暂不支持）；
4. 面板点「连接」：spawn `cloudflared tunnel run --token <T> --protocol http2`；ready 信号 =
   输出出现 `Registered tunnel connection` 行（30s 超时 → kill + failed，不进重连）；
   进程退出（任意码）→ 指数退避重启。token 只进 spawn argv 与 guard 快照，
   绝不写日志/状态/URL；
5. 就绪后 URL 即配置的 `publicUrl`。

**quick 模式使用步骤**：扩展设置 Cloudflare 页的 Token/publicUrl 任一留空（即非两全，
含只填 publicUrl 不填 Token）即可，
点「连接」spawn `cloudflared --url http://localhost:<服务端端口> --protocol http2`，URL 从输出解析
首个 `*.trycloudflare.com` 随机域名（绝不自拼）；ready = 域名已解析 &&
`Registered tunnel connection` 已出现。**quick 限制（Cloudflare 官方定位为临时调试）**：

- 每次重启（含断线重连）域名都会变化，面板展示的始终是当前域名；
- 无 SLA、不承诺可用性，受 Cloudflare 速率/滥用限制；
- **不适合长期生产使用**——需要固定域名与可控入站规则请走 token 模式。

## autostart 行为

各 provider 切片的 `autostart` 勾选项独立生效：服务端启动时（onStart，fire-and-forget，
不阻塞启动）遍历 registry，凡「勾了 autostart **且** 凭据齐备」的 provider 各自独立拉起。
凭据不完整时跳过并留 warn 日志（`autostart 已启用但配置不完整`）。
宿主统一校验非空 `BEARER_TOKEN` 后才启动；扩展不重复读取。表单保存策略：autostart/隧道名等变化不断开
现有隧道，重启服务端时按新配置预热。

## 安全现状（已确认的取舍）

- 宿主启动必需主控凭据；不要把主控凭据分享给设备。
- SSH 隧道账号与管理账号密码明文存于服务端扩展配置（application.json，已接受取舍；
  v2 可换 ed25519 密钥）；
- SSH 管理密码、DevBridge API Key 与 Cloudflare token 均明文存于服务端扩展配置（`application.json`），设置页接口（`settings-routes.ts`）统一通过 `maskSecret` 掩码返回，前端均使用 `type="password"` 密码框输入；
- 手机 → VPS 段为 HTTP 明文（裸奔版，无 TLS）；DevBridge/Cloudflare 两条链路由
  中继侧提供传输加密；
- SSH 主机密钥采用 TOFU（Trust-On-First-Use）：首次连接自动固定 sha256 指纹至
  `extensions.tunnel.providers.ssh.hostFingerprint`（配套 `hostFingerprintHost` 记录
  所属 host），此后严格比对；**VPS 重装/换机后指纹失配会被拒绝连接**——若属预期，
  需**先停止服务端**再删除这两个字段，然后启动并重新连接即可重新固定
  （运行中直接改文件无效且会被内存态写回；更换 VPS 地址时自动重新固定）；
- Cloudflare token 只进子进程 spawn argv，绝不写日志/状态/URL；`process-guard.ts` 的 `writeGuardFile` 在落盘前将 token 参数脱敏为 `<redacted>` 并以 `0o600` 权限写入。
