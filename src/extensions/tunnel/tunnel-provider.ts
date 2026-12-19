/**
 * tunnel-provider.ts — 多后端隧道 provider 统一接口（SSH / DevBridge / Cloudflare 并发架构的第一块基建）。
 *
 * 各 provider 独立实现同一接口，由上层（路由/状态聚合）并发持有多个实例：
 *   - id：机器标识（稳定，用于持久化 key / 日志 / API 路径）。
 *   - label：面板展示名。
 *   - isConfigured()：凭据是否齐备（未配置的 provider 面板置灰，start 直接拒绝）。
 *   - getState()：纯读取，永不 throw（面板轮询用）。
 *   - start()/stop()：与既有 TunnelService 的约定一致——请求级前置缺失（未安装/
 *     未配置/密钥为空）可以 reject 拒绝，由路由层映射 502 带出指引（404 仅未知
 *     provider id 时使用）；
 *     运行态错误则绝不冒泡（provider.start 内部吞掉，只进状态与日志——隧道跑在
 *     内嵌服务端进程里，未处理异常会带崩整个服务端）。
 */

/** provider 机器标识（如 "ssh" / "devbridge" / "cloudflare"，由各 provider 自定义）。 */
export type TunnelProviderId = string;

/** 隧道状态：字段与 providers/ssh.ts 状态机的 TunnelState 完全同构（各 provider 共用的状态形状）。 */
export interface TunnelState {
    status: "idle" | "connecting" | "ready" | "failed";
    /** 对外访问 URL（Ready 时非空：SSH 为 http://host:port，DevBridge/Cloudflare 为公网 https 域名——如 cloudflare 的 publicUrl），其余为 null */
    url: string | null;
    /** Failed 时的原因描述 */
    error: string | null;
    /** 最近一次进入 Ready 的时间戳（ms），从未成功为 null */
    lastReadyAt: number | null;
    /** 当前退避重连等待中的尝试序号（0 = 不在重连周期） */
    pendingReconnect: number;
    /** Ready 后的公网可达性探测：true 可达 / false 不可达 / null 未探测 */
    urlVerified: boolean | null;
}

/** 隧道 provider 契约：一个 provider 管理一条（类别的）隧道生命周期。 */
export interface TunnelProvider {
    id: TunnelProviderId;
    label: string;
    /** 该隧道对公网可信透传的代理请求头（小写名称列表）。 */
    readonly trustsProxyHeaders?: readonly string[];
    /** 凭据/配置是否齐备（isConfigured=false 时 start 应 reject 拒绝，由路由层映射 502 带出指引——404 仅未知 provider id，与 start 契约一致）。 */
    isConfigured(): boolean;
    /** 当前状态快照（纯读取，不触发连接）。 */
    getState(): TunnelState;
    /** 拉起隧道（幂等：运行中重复 start 返回当前状态，不重建）。 */
    start(): Promise<TunnelState>;
    /** 停止隧道并回到 Idle（幂等，同步清理）。 */
    stop(): TunnelState;
}
