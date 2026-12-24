/**
 * providers/devbridge-api.ts — 华为云 DevBridge 中继 REST client（薄封装）。
 *
 * API 校准（2026-10 实测，以此为准）：
 *   - base：https://bridge.developer.myhuaweicloud.com/open-api-inner/v1/relay-controller
 *   - 鉴权：header X-API-Key（CLI 同源 --api-key）
 *   - envelope 两态：成功 = 裸 JSON 直返（数组/对象/true）；错误 = 非 2xx +
 *     {"error":{code,message,target}} → 抛 DevBridgeApiError(code,message[,status])
 *   - 建隧道：POST /tunnels，body {"name","description","ClusterId":"devbridge-s2","expiration":<h>}
 *   - 续期：PUT /tunnels/{id}，body {"expiration":<h>} → true（PATCH=405，勿用）
 *   - 列表 GET /tunnels；删除 DELETE /tunnels/{id}；端口 GET|POST /tunnels/{id}/ports、
 *     DELETE /tunnels/{id}/ports/{port}
 *
 * 本文件只做 HTTP 形状与 envelope 解析；生命周期/重建策略/退避全在 devbridge.ts
 * 状态机（provider）。fetchImpl/baseUrl 可注入（测试密封，不真联网）。
 */

/** 校准定的中继 API base（测试经 baseUrl 注入替换，绝不真连）。 */
import { assertTunnelCredentialsReady } from "../runtime.js";

export const DEVBRIDGE_API_BASE = "https://bridge.developer.myhuaweicloud.com/open-api-inner/v1/relay-controller";

/** 建隧道 body 的集群标识（实测常量，大写 ClusterId）。 */
export const DEVBRIDGE_CLUSTER_ID = "devbridge-s2";

/** 隧道对象（校准字段；未消费字段宽松保留）。 */
export interface DbTunnel {
    tunnelId: string;
    name: string;
    clusterId?: string;
    description?: string;
    /** 建隧道时申请的时长（小时）。 */
    expirationHours?: number;
    /** 过期时刻（unix 秒）。≤ now 秒 → 已过期，需删除重建。 */
    tunnelExpiration?: number;
    created?: string | number;
    /** 隧道公网 URL（以 host 输出为准，本字段仅供参考）。 */
    url?: string;
    type?: string;
}

/** 端口对象（隧道内的本地转发端口；host 子命令托管全部已配置端口）。 */
export interface DbPort {
    tunnelId: string;
    port: number;
    protocol: string;
    allowAnonymous: boolean;
}

/**
 * DevBridge API 错误：code 取错误 envelope {"error":{code,message}}；
 * 非 JSON 错误体（网关 HTML 等）回退 HTTP_<status>；网络层失败 code=NetworkError。
 * status 附带 HTTP 状态码——envelope code 的「不存在」字面量未校准，
 * 404 语义判定以 status 为准（isNotFound）。
 */
export class DevBridgeApiError extends Error {
    readonly code: string;
    readonly status: number | undefined;

    constructor(code: string, message: string, status?: number) {
        super(message);
        this.name = "DevBridgeApiError";
        this.code = code;
        this.status = status;
    }

    /** 「资源不存在」类错误（GET 404 → 触发隧道删除重建的那一种）。 */
    isNotFound(): boolean {
        return this.status === 404 || /not[_-]?found/i.test(this.code);
    }

    /** 永久鉴权/权限拒绝（401 / 403）：密钥无效或权限不足，退避重连无意义。 */
    isAuthError(): boolean {
        return this.status === 401 || this.status === 403 || /^(UNAUTHORIZED|FORBIDDEN)$/i.test(this.code);
    }
}

/** 单次 REST 请求默认超时（防止中继挂死把 devbridge.startInFlight 永久锁死）。 */
export const DEVBRIDGE_API_TIMEOUT_MS = 15_000;

export interface DevBridgeApiOptions {
    /** 华为云 API Key（X-API-Key）。 */
    apiKey: string;
    /** fetch 实现（默认 globalThis fetch），测试注入。 */
    fetchImpl?: typeof fetch;
    /** base 覆盖（默认 DEVBRIDGE_API_BASE），测试注入。 */
    baseUrl?: string;
    /** 单次请求超时毫秒数（默认 15s），测试可注入短超时。 */
    timeoutMs?: number;
}

function describeUnknown(value: unknown): string {
    if (value instanceof Error) return value.message;
    return String(value);
}

export class DevBridgeApi {
    private readonly apiKey: string;
    private readonly baseUrl: string;
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;

    constructor(options: DevBridgeApiOptions) {
        this.apiKey = options.apiKey;
        this.baseUrl = options.baseUrl ?? DEVBRIDGE_API_BASE;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.timeoutMs = options.timeoutMs ?? DEVBRIDGE_API_TIMEOUT_MS;
    }

    /**
     * 统一请求：成功（2xx）裸 JSON 直返，空体按 undefined 处理（204/DELETE）；
     * 非 2xx 解析 {"error":{code,message}} 抛 DevBridgeApiError（envelope 缺失时
     * 以 HTTP_<status> + 状态文本兜底）；网络层失败或超时抛 NetworkError。
     */
    private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        assertTunnelCredentialsReady();
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        let response: Response;
        try {
            response = await this.fetchImpl(`${this.baseUrl}${path}`, {
                method,
                headers: { "X-API-Key": this.apiKey, "Content-Type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: combinedSignal,
            });
        } catch (error) {
            throw new DevBridgeApiError("NetworkError", `DevBridge API 网络请求失败（${method} ${path}）: ${describeUnknown(error)}`);
        }
        if (!response.ok) {
            let code = `HTTP_${response.status}`;
            let message = response.statusText?.trim() || `DevBridge API ${method} ${path} 失败（HTTP ${response.status}）`;
            try {
                const text = await response.text();
                if (text.trim() !== "") {
                    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
                    if (typeof parsed.error?.code === "string") code = parsed.error.code;
                    if (typeof parsed.error?.message === "string" && parsed.error.message !== "") message = parsed.error.message;
                }
            } catch {
                // 非 JSON 错误体：保留 HTTP 兜底 code/message
            }
            throw new DevBridgeApiError(code, message, response.status);
        }
        let text: string;
        try {
            text = await response.text();
        } catch (error) {
            throw new DevBridgeApiError("NetworkError", `DevBridge API 读取响应体失败（${method} ${path}）: ${describeUnknown(error)}`);
        }
        if (text.trim() === "") return undefined as T;
        try {
            return JSON.parse(text) as T;
        } catch {
            throw new DevBridgeApiError("BadResponse", `DevBridge API 响应不是合法 JSON（${method} ${path}）`, response.status);
        }
    }

    /** 隧道列表（GET /tunnels，成功裸数组）。 */
    listTunnels(): Promise<DbTunnel[]> {
        return this.request<DbTunnel[]>("GET", "/tunnels");
    }

    /** 单隧道（GET /tunnels/{id}；404 抛 isNotFound 的 DevBridgeApiError）。 */
    getTunnel(tunnelId: string): Promise<DbTunnel> {
        return this.request<DbTunnel>("GET", `/tunnels/${encodeURIComponent(tunnelId)}`);
    }

    /** 建隧道（POST /tunnels；body 按实测常量 {name,description,ClusterId,expiration:<h>}）。 */
    createTunnel(input: { name: string; description: string; expirationHours: number }): Promise<DbTunnel> {
        return this.request<DbTunnel>("POST", "/tunnels", {
            name: input.name,
            description: input.description,
            ClusterId: DEVBRIDGE_CLUSTER_ID,
            expiration: input.expirationHours,
        });
    }

    /** 删隧道（DELETE /tunnels/{id}）。 */
    deleteTunnel(tunnelId: string): Promise<void> {
        return this.request<void>("DELETE", `/tunnels/${encodeURIComponent(tunnelId)}`);
    }

    /** 端口列表（GET /tunnels/{id}/ports，成功裸数组）。 */
    listPorts(tunnelId: string): Promise<DbPort[]> {
        return this.request<DbPort[]>("GET", `/tunnels/${encodeURIComponent(tunnelId)}/ports`);
    }

    /** 建端口（POST /tunnels/{id}/ports；body {port,protocol,allowAnonymous}）。 */
    createPort(tunnelId: string, input: { port: number; protocol: string; allowAnonymous: boolean }): Promise<DbPort> {
        return this.request<DbPort>("POST", `/tunnels/${encodeURIComponent(tunnelId)}/ports`, {
            port: input.port,
            protocol: input.protocol,
            allowAnonymous: input.allowAnonymous,
        });
    }

    /** 删端口（DELETE /tunnels/{id}/ports/{port}）。 */
    deletePort(tunnelId: string, port: number): Promise<void> {
        return this.request<void>("DELETE", `/tunnels/${encodeURIComponent(tunnelId)}/ports/${port}`);
    }

    /** 续期（PUT /tunnels/{id}，body {"expiration":<h>} → 裸 true；PATCH=405 勿用）。 */
    renewTunnel(tunnelId: string, expirationHours: number): Promise<boolean> {
        return this.request<boolean>("PUT", `/tunnels/${encodeURIComponent(tunnelId)}`, { expiration: expirationHours });
    }
}
