/**
 * providers/ssh.ts — SSH 反向隧道 provider（现 tunnel-service.ts 状态机 +
 * server-routes.ts 的 startTunnelWithProvisioning 一键预热逻辑整体迁入）。
 *
 * 数据流（裸奔版，与主人确认三轮的方案）：
 *   手机 → http://<vps-ip>:<remotePort>
 *       → VPS sshd（GatewayPorts yes，0.0.0.0 绑定）
 *       → SSH 加密隧道（本进程主动拨出的长连接，每请求一个 channel）
 *       → 本进程 'tcp connection' accept() ↔ net.connect(127.0.0.1, localPort)
 *       → 内嵌服务端（Bearer token 校验）→ 原路返回
 *
 * 状态机：Idle → Connecting → Ready{url} / Failed{reason}
 *   - Ready 后断线（网络抖动/sshd 重启）→ Connecting + 指数退避重连 + 重新 forwardIn
 *   - 所有 error 事件必须接住：本服务跑在内嵌服务端进程里，任何未处理异常都会
 *     带崩整个服务端，故状态机 start()/stop() 保证不 throw，错误只进状态与日志。
 *
 * 对外只暴露 sshProvider（TunnelProvider 薄封装：id="ssh"，label="SSH 反向隧道"）：
 * 路由/registry/表单经接口消费，本文件内的状态机与预热轮为 provider 私有实现细节。
 */
import * as net from "node:net";
import type { Client } from "ssh2";
import { readTunnelProvidersConfig, verifyAndPinHostFingerprint, writeProviderConfig, type SshProviderConfig } from "../config.js";
import { resolveLocalServerPort } from "../local-port.js";
import { assertTunnelCredentialsReady, getTunnelLog, isHostShuttingDown } from "../runtime.js";
import type { TunnelProvider, TunnelState } from "../tunnel-provider.js";
import { resolveSsh2 } from "./ssh2-runtime.js";
import { generateTunnelPassword, provisionVps } from "./vps-provision.js";

/** 状态机的连接参数子集（自 SshProviderConfig 投影；指纹/管理字段与连接无关）。 */
export interface TunnelConfig {
    /** VPS 公网地址（SSH host） */
    host: string;
    /** SSH 端口，默认 22 */
    port: number;
    /** SSH 用户名（专用 tunnel 账号） */
    username: string;
    /** SSH 密码（由宿主负责配置存储与保护） */
    password: string;
    /** VPS 侧监听端口（sshd PermitListen 限制该端口），默认 18799 */
    remotePort: number;
    /** 服务端启动时自动拉起 */
    autostart: boolean;
}

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const READY_TIMEOUT_MS = 20_000;

function describeError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

/** 判定是否为永久性 SSH 鉴权/主机密钥拒绝错误：此类错误退避重连无意义，应转终态停止重连。 */
function isPermanentSshError(error: unknown): boolean {
    const level = typeof error === "object" && error !== null && "level" in error
        ? (error as { level?: unknown }).level
        : undefined;
    if (level === "client-authentication") return true;
    const message = describeError(error);
    return /all configured authentication methods failed|authentication failed|host verification failed|host denied/i.test(message);
}

/** ssh2 accept() 返回的通道流（Duplex）：这里只依赖 pipe/end/destroy/on。 */
interface TunnelChannelStream extends NodeJS.ReadWriteStream {
    destroy?: (error?: Error) => void;
}

class TunnelService {
    private client: Client | null = null;
    private config: TunnelConfig | null = null;
    /** 用户意图：true = 想要隧道运行（start 后），false = 已 stop */
    private desired = false;
    /**
     * 停止世代号：每次 stop 自增。异步预热等长流程在拿到结果后比对世代号，
     * 可发现「预热期间用户已 stop」并放弃后续 start（否则预热结果会覆盖停止意图）。
     */
    private stopEpoch = 0;
    private status: TunnelState["status"] = "idle";
    private error: string | null = null;
    private url: string | null = null;
    private lastReadyAt: number | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private urlVerified: boolean | null = null;
    /** 在飞公网可达性探测句柄：stop()/新一轮探测时立即清理，避免残留 socket 与定时器。 */
    private probeSocket: net.Socket | null = null;
    private probeTimer: NodeJS.Timeout | null = null;

    getState(): TunnelState {
        return {
            status: this.status,
            url: this.url,
            error: this.error,
            lastReadyAt: this.lastReadyAt,
            pendingReconnect: this.reconnectTimer ? this.reconnectAttempts : 0,
            urlVerified: this.urlVerified,
        };
    }

    /** 拉起隧道（幂等：运行中重复 start 直接返回当前状态，不重建连接）。 */
    start(config: TunnelConfig): TunnelState {
        if (this.desired) {
            // 幂等早退仅限活跃运行态（connecting/ready）：failed 是终态/退避挂起点，
            // 重按 start 必须落入重启路径真正再拨号——否则早期返回会把 failed 原样递回
            if ((this.status === "connecting" || this.status === "ready")
                && this.config && isSameConfig(this.config, config)) {
                return this.getState();
            }
            this.stop(); // 配置变化或 failed 态：复位（清退避定时器/残留配置）→ 重新拉起
        }

        this.desired = true;
        this.config = { ...config };
        this.reconnectAttempts = 0;
        this.connect();
        return this.getState();
    }

    /** 停止世代号（异步流程检测预热期间 stop 用）：每次 stop 自增。 */
    getStopEpoch(): number {
        return this.stopEpoch;
    }

    /** 停止隧道并回到 Idle（幂等）。 */
    stop(): TunnelState {
        this.desired = false;
        this.stopEpoch += 1;
        this.clearReconnectTimer();
        this.cancelProbe();
        this.teardownClient();
        this.config = null;
        this.status = "idle";
        this.error = null;
        this.url = null;
        this.reconnectAttempts = 0;
        this.urlVerified = null;
        return this.getState();
    }

    private connect(): void {
        const config = this.config;
        if (!config || !this.clientShouldExist()) return;
        try { assertTunnelCredentialsReady(); }
        catch { this.fail("Credential storage is locked or unreadable"); this.scheduleReconnect(); return; }

        this.status = "connecting";
        this.error = null;
        // 新一轮连接尝试：清掉上次会话残留的公网探测结果（失败/重连期间无意义）
        this.urlVerified = null;

        const ssh2 = resolveSsh2();
        const client = new ssh2.Client();
        this.client = client;
        // TOFU 主机密钥校验：与预热腿共用同一指纹（host 变更自动重新固定），
        // 指纹在 hostVerifier 内实时读取。校验失败时记录 hostRejected，
        // error 事件据此识别为永久性拒绝并转终态停止重连。
        let hostRejected = false;

        client.on("ready", () => {
            if (!this.clientShouldExist() || this.client !== client) return;
            const onForwardedIn = (err: Error | undefined, actualPort: number) => {
                if (!this.clientShouldExist() || this.client !== client) return;
                if (err) {
                    this.fail(`forwardIn 0.0.0.0:${config.remotePort} 失败: ${describeError(err)}`);
                    // 必须显式关掉这条已认证的连接：连接本身是活的（keepalive 自持），
                    // 不 teardown 会随每轮退避重试泄漏一条僵尸 SSH 连接
                    this.teardownClientIf(client);
                    this.scheduleReconnect();
                    return;
                }
                this.reconnectAttempts = 0;
                this.status = "ready";
                // IPv6 字面量 host 必须加方括号，否则生成非法 URL（SSH 连接本身不受影响）
                const hostPart = config.host.includes(":") ? `[${config.host}]` : config.host;
                this.url = `http://${hostPart}:${actualPort}`;
                this.lastReadyAt = Date.now();
                getTunnelLog().info(`[tunnel] ready: ${this.url} → 127.0.0.1:${resolveLocalServerPort()}`);
                this.probePublicUrl();
            };
            // 必须显式请求 0.0.0.0：PermitListen 0.0.0.0:port 精确匹配请求的绑定地址，
            // 且 GatewayPorts yes 下 sshd 才会把监听绑到公网网卡（"localhost" 只会绑回环）。
            // 真实 ssh2 在 socket 不可写时 forwardIn 会同步 throw：必须接住，绝不冒泡。
            try {
                client.forwardIn("0.0.0.0", config.remotePort, onForwardedIn);
            } catch (error) {
                this.fail(`forwardIn 0.0.0.0:${config.remotePort} 失败: ${describeError(error)}`);
                this.teardownClientIf(client);
                this.scheduleReconnect();
            }
        });

        client.on("tcp connection", (info, accept, reject) => {
            if (!this.clientShouldExist() || this.client !== client) {
                // 已 stop：拒绝新 channel
                try { reject?.(); } catch { /* ignore */ }
                return;
            }
            this.handleTcpConnection(accept, reject);
        });

        // 所有 error 必须接住：ssh2 对未监听 error 的 Client 会 throw 带崩进程。
        // 连接期错误（认证失败/不可达）与运行期错误（断线）都走这里。
        client.on("error", (err) => {
            // stale-client 守卫：事件是异步的，改配置重启/快速 stop→start 后，
            // 旧连接的错误不得污染新连接的状态机，更不得为它调度重连
            if (!this.clientShouldExist() || this.client !== client) return;
            const message = describeError(err);
            const permanent = hostRejected || isPermanentSshError(err);
            this.fail(`SSH 连接错误: ${message}`);
            // error 后 ssh2 通常会触发 close；这里主动兜底 teardown。
            // 永久性鉴权/主机密钥拒绝转终态停连，避免无效退避刷爆 VPS auth.log / 触发 fail2ban；
            // 其余瞬态网络错误保持指数退避重连。
            this.teardownClientIf(client);
            if (!permanent) {
                this.scheduleReconnect();
            }
        });

        client.on("close", () => {
            // 同 error：只处理「当前」连接的断开（clean-close 且无 error 时也由此兜底）
            if (!this.clientShouldExist() || this.client !== client) return;
            this.fail("SSH 连接已断开");
            this.teardownClientIf(client);
            this.scheduleReconnect();
        });

        client.on("end", () => {
            // end 只是半关闭信号，等 close 统一处理
        });

        try {
            client.connect({
                host: config.host,
                port: config.port,
                username: config.username,
                password: config.password,
                keepaliveInterval: KEEPALIVE_INTERVAL_MS,
                readyTimeout: READY_TIMEOUT_MS,
                // 压缩协商（无布尔开关，只能从协商列表移除 none 强制启用；双向同配置）。
                // 隧道内响应全是 text（HTML/JSON/JS），zlib 压缩率 ~70%，直击 VPS 带宽
                // 瓶颈（实测 8.3MB bundle @2Mbps 规格走隧道 32s）。前提：服务端
                // Compression yes（sshd 默认 no）——由预热流程先写入 40-tunnel.conf；
                // 移除 none 后若服务端仍只提供 none 会无交集握手失败（error → failed +
                // 退避），正常路径 start 必经预热，不会命中。
                // @types/ssh2 的 AlgorithmList 用全键 Record（append/prepend/remove 均必填），
                // remove-only 对象过不了类型检查；空 append/prepend 运行时为无操作
                algorithms: { compress: { append: [], prepend: [], remove: ["none"] } },
                hostHash: "sha256",
                hostVerifier: (fingerprint: string) => {
                    const ok = verifyAndPinHostFingerprint(config.host, fingerprint);
                    if (!ok) hostRejected = true;
                    return ok;
                },
            });
        } catch (error) {
            // connect 同步抛错（配置非法等）：进 Failed + 退避重连，绝不向上冒泡
            this.fail(`SSH connect 启动失败: ${describeError(error)}`);
            this.teardownClientIf(client);
            this.scheduleReconnect();
            return;
        }
        // TCP_NODELAY：ssh2 不默认开启（setNoDelay 是显式方法），Nagle+延迟 ACK 会给
        // 隧道内的多次小写（HTTP 头/体分块 pipe 进 channel）加 RTT 级额外延迟。
        // connect() 同步创建 _sock，此处必然可用
        client.setNoDelay(true);
    }

    /** 每个远端 channel：accept() 流与本地服务端口双向 pipe；任一端异常即双向销毁。 */
    private handleTcpConnection(
        accept: () => TunnelChannelStream,
        _reject: (() => void) | undefined,
    ): void {
        const localPort = resolveLocalServerPort();
        let stream: TunnelChannelStream;
        try {
            stream = accept();
        } catch (error) {
            getTunnelLog().warn(`[tunnel] accept() failed: ${describeError(error)}`);
            return;
        }

        const socket = net.connect({ host: "127.0.0.1", port: localPort }, () => {
            // 本地端口连上后再双向 pipe，避免把「连接被拒」的 EOF 误当正常 EOF
            stream.pipe(socket);
            socket.pipe(stream);
        });

        const destroyBoth = (reason: string) => {
            try { stream.destroy?.(); } catch { /* ignore */ }
            socket.destroy();
            getTunnelLog().info(`[tunnel] channel closed: ${reason}`);
        };

        stream.on("error", (error) => destroyBoth(`stream: ${describeError(error)}`));
        socket.on("error", (error) => destroyBoth(`socket: ${describeError(error)}`));
        stream.on("close", () => {
            if (!socket.destroyed) socket.end();
        });
        socket.on("close", () => {
            try { stream.end?.(); } catch { /* ignore */ }
        });
    }

    private fail(reason: string): void {
        this.cancelProbe();
        this.status = "failed";
        this.error = reason;
        this.url = null;
        // 失效上次会话的公网探测结果：failed 状态下残留 urlVerified=true/false 都会误导 /state 消费方
        this.urlVerified = null;
        getTunnelLog().warn(`[tunnel] ${reason}`);
    }

    /**
     * 公网可达性探测：从 PC 直连 VPS:remotePort（非回环），
     * 验证 sshd 真的绑到了 0.0.0.0（GatewayPorts 生效）且云安全组已放行。
     * 连不上时手机必然访问不了，面板据此给出明确警告，不用猜。
     */
    private probePublicUrl(): void {
        this.cancelProbe();
        const config = this.config;
        if (!config) return;
        this.urlVerified = null;

        let settled = false;
        let socket: net.Socket | undefined;
        let fallbackTimer: NodeJS.Timeout | undefined;
        // 会话快照：探测期间若 stop/断线/重连（this.client 变化），迟到的探测结果不得写回，
        // 否则 /state 会出现 idle/failed 状态下残留 urlVerified 的矛盾组合
        const probeClient = this.client;
        const settle = (ok: boolean) => {
            if (settled) return;
            settled = true;
            if (fallbackTimer) {
                clearTimeout(fallbackTimer);
                if (this.probeTimer === fallbackTimer) this.probeTimer = null;
            }
            if (socket && this.probeSocket === socket) this.probeSocket = null;
            try { socket?.destroy(); } catch { /* ignore */ }
            if (this.client !== probeClient || !this.clientShouldExist()) return;
            this.urlVerified = ok;
            if (!ok) {
                getTunnelLog().warn(`[tunnel] 公网探测失败：${config.host}:${config.remotePort} 不可达（安全组未放行或 GatewayPorts 未生效），手机将无法访问`);
            }
        };

        try {
            socket = net.connect({ host: config.host, port: config.remotePort });
        } catch {
            this.urlVerified = false;
            return;
        }
        if (!socket || typeof socket.once !== "function") {
            this.urlVerified = false;
            return;
        }
        this.probeSocket = socket;
        fallbackTimer = setTimeout(() => settle(false), 4000);
        fallbackTimer.unref?.();
        this.probeTimer = fallbackTimer;
        socket.setTimeout?.(3000, () => settle(false));
        socket.once("connect", () => settle(true));
        socket.once("error", () => settle(false));
    }

    /** 中止在飞公网探测（清定时器 + 销毁 socket，防止 stop() 后句柄与定时器残留）。 */
    private cancelProbe(): void {
        if (this.probeTimer) {
            clearTimeout(this.probeTimer);
            this.probeTimer = null;
        }
        if (this.probeSocket) {
            const socket = this.probeSocket;
            this.probeSocket = null;
            try { socket.destroy(); } catch { /* ignore */ }
        }
    }

    private clientShouldExist(): boolean {
        return this.desired;
    }

    private teardownClientIf(client: Client): void {
        if (this.client === client) {
            this.client = null;
        }
        try {
            client.end();
            client.destroy();
        } catch {
            // ignore：teardown 永不抛
        }
    }

    private teardownClient(): void {
        if (this.client) {
            this.teardownClientIf(this.client);
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    /** 指数退避：1s → 2s → 4s → ... → 60s 封顶；成功后归零。 */
    private scheduleReconnect(): void {
        if (!this.desired || this.reconnectTimer) return;
        this.reconnectAttempts += 1;
        const delay = Math.min(INITIAL_BACKOFF_MS * 2 ** (this.reconnectAttempts - 1), MAX_BACKOFF_MS);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.desired) return;
            this.connect();
        }, delay);
        this.reconnectTimer.unref?.();
        getTunnelLog().info(`[tunnel] reconnect #${this.reconnectAttempts} in ${delay}ms`);
    }
}

function isSameConfig(a: TunnelConfig, b: TunnelConfig): boolean {
    return a.host === b.host && a.port === b.port && a.username === b.username
        && a.password === b.password && a.remotePort === b.remotePort;
}

// 模块级单例（单模块宇宙）。
export const tunnelService = new TunnelService();

// ─── 一键「初始化 + 连接」（/start/:ssh 与服务端 autostart 共用）───────────

/** 连接前置条件：VPS 地址 + 管理凭据（面板 502 提示去设置填写）。 */
function isSshReadyToStart(config: SshProviderConfig): boolean {
    return config.host.trim() !== "" && config.adminPassword !== "";
}

/**
 * 一键「初始化 + 连接」，并发去重：预热含多条 SSH 往返
 *（秒级），并发触发共享同一次执行——避免双击下两轮预热各自生成不同密码，导致 VPS 侧
 * 密码与本地落盘配置不一致（隧道认证永远失败）。
 *
 * 例外：预热期间发生过 stop（stopEpoch 漂移）时，在途执行会被 epoch 守卫废弃——
 * 此时新到达的 start 不能绑到旧结果上（意图会被静默吞掉），而是排队串行开新一轮。
 */
let startInFlight: Promise<TunnelState> | null = null;
/** 在途执行发起时的停止世代号，用于区分「常规双击去重」与「已被 stop 毒化的执行」。 */
let startInFlightEpoch = 0;

/**
 * 登记 in-flight 启动轮；settle 时仅在「自己仍是当前登记」时才清位。
 * 必须用身份守卫：旧执行 settle 时 startInFlight 可能已指向后继排队轮，
 * 若旧链的 finally 无条件置 null，会把排队轮运行期的注册位抹成 null，
 * 窗口内的新请求就会与排队轮并发预热（并发写 VPS sshd_config）。
 */
function registerStartRun(run: Promise<TunnelState>): Promise<TunnelState> {
    const wrapped = run.finally(() => {
        if (startInFlight === wrapped) startInFlight = null;
    });
    startInFlight = wrapped;
    return wrapped;
}

function startTunnelWithProvisioning(): Promise<TunnelState> {
    // 世代号在请求/排队时快照（而非执行时）：排队轮才能感知「排队期间发生的 stop」，
    // 否则执行时快照会把该 stop 吞进基线，最新的停止意图被静默吞掉
    const requestEpoch = tunnelService.getStopEpoch();
    if (startInFlight) {
        if (requestEpoch === startInFlightEpoch) {
            return startInFlight;
        }
        // 旧执行已被 stop 作废：排队等它 settle 后开全新一轮（仍串行，
        // 任意时刻至多一轮预热在跑，双击去重语义不变；排队期间再次 stop 时
        // 本轮会在执行入口即被废弃（不跑预热），需再点一次）
        const queued = startInFlight
            .then(() => doStartTunnelWithProvisioning(requestEpoch), () => doStartTunnelWithProvisioning(requestEpoch));
        startInFlightEpoch = requestEpoch;
        return registerStartRun(queued);
    }
    startInFlightEpoch = requestEpoch;
    return registerStartRun(doStartTunnelWithProvisioning(requestEpoch));
}

async function doStartTunnelWithProvisioning(stopEpochBeforeProvision: number): Promise<TunnelState> {
    // 停机守卫（入口）：优雅停机若发生在本轮 epoch 基线快照之前，末尾的 stopEpoch
    // 比对拦不住它（基线已包含该 stop），必须显式复查
    if (isHostShuttingDown()) {
        throw new Error("服务端正在停机，已取消隧道启动");
    }
    // 入口 epoch 复查：排队轮的基线在排队时快照，排队期间发生的 stop 已毒化本轮——
    // 直接废弃，不跑预热（否则用户停止意图之后仍发生一轮完整 VPS 写入）
    if (tunnelService.getStopEpoch() !== stopEpochBeforeProvision) {
        getTunnelLog().info("[tunnel] 启动轮基线已因 stop 漂移，执行前废弃");
        return tunnelService.getState();
    }
    const config = readTunnelProvidersConfig().ssh;
    if (!config.host.trim()) throw new Error("请先在扩展设置中填写 VPS 地址");
    if (!config.adminPassword) throw new Error("请先在扩展设置中填写管理账号密码");

    // 隧道专用凭据：缺失则一次性生成并保存（后续连接复用，不在面板暴露）
    let next = config;
    if (!next.username || !next.password) {
        next = {
            ...next,
            username: next.username || "tunnel",
            password: next.password || generateTunnelPassword(),
        };
        writeProviderConfig("ssh", next);
        getTunnelLog().info("[tunnel] 已生成隧道专用账号凭据（tunnel）");
    }

    // stopEpochBeforeProvision 由调用方在请求/排队时快照传入：预热含多条 SSH 往返
    //（秒级），期间用户可能已 stop（断开按钮 / 保存设置 / 服务端停机）——
    // 完成后必须放弃 start，尊重最新意图
    const steps = await provisionVps({
        host: next.host,
        sshPort: next.port,
        adminUsername: next.adminUsername,
        adminPassword: next.adminPassword,
        remotePort: next.remotePort,
        tunnelUsername: next.username,
        tunnelPassword: next.password,
    });
    if (tunnelService.getStopEpoch() !== stopEpochBeforeProvision) {
        getTunnelLog().info("[tunnel] 预热期间隧道已被停止，放弃建立连接");
        return tunnelService.getState();
    }
    // 停机守卫（预热后）：预热期间收到 SIGTERM 时，isRestarting 已置位但 epoch
    // 也已在本轮执行前快照——stopEpoch 守卫拦不住，必须显式复查
    if (isHostShuttingDown()) {
        throw new Error("服务端正在停机，已取消隧道启动");
    }
    getTunnelLog().info(`[tunnel] VPS 预热完成: ${steps.join(" | ")}`);

    return tunnelService.start(next);
}

// ─── TunnelProvider 封装（registry 消费）──────────────────────

/** SSH 反向隧道 provider：状态机 + 一键预热 + TOFU 指纹全在内，分发层协议无关。 */
export const sshProvider: TunnelProvider = {
    id: "ssh",
    label: "SSH 反向隧道",
    /** 凭据是否齐备：VPS 地址 + 管理密码（未配置时 start 由预热前置校验拒绝）。 */
    isConfigured(): boolean {
        return isSshReadyToStart(readTunnelProvidersConfig().ssh);
    },
    /** 当前状态快照（纯读取，不触发连接）。 */
    getState(): TunnelState {
        return tunnelService.getState();
    },
    /** 一键「初始化 + 连接」（幂等 + 并发去重；前置缺失/预热失败以 reject 带出指引）。 */
    start(): Promise<TunnelState> {
        return startTunnelWithProvisioning();
    },
    /** 停止隧道并回到 Idle（幂等）：断开 SSH 连接，VPS 侧监听随 sshd 析构自动释放。 */
    stop(): TunnelState {
        return tunnelService.stop();
    },
};
