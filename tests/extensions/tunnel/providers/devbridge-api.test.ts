// tests/extensions/tunnel/providers/devbridge-api.test.ts
// DevBridge REST client 单测：envelope 两态（成功裸 JSON 直返 / 非 2xx 错误对象
// 抛 DevBridgeApiError 且带 code）、create/renew 请求体字段与实测常量精确匹配
//（ClusterId=devbridge-s2、expiration 裸数字小时、X-API-Key 头）。fetch 全 mock，
// 无网络、不占真实隧道资源。
import { describe, expect, it, vi } from "vitest";
const assertReady = vi.hoisted(()=>vi.fn());
vi.mock("@/extensions/tunnel/runtime.js",()=>({assertTunnelCredentialsReady:assertReady}));

import {
    DEVBRIDGE_API_BASE,
    DevBridgeApi,
    DevBridgeApiError,
} from "@/extensions/tunnel/providers/devbridge-api.js";

/** 记录型 fetch mock：按 (method, url) 回放 status/body，捕获 init 供精确断言。 */
interface RecordedCall {
    url: string;
    init: RequestInit | undefined;
}
interface Route {
    method: string;
    url: string;
    status?: number;
    body?: string;
}
function makeFetch(routes: Route[]) {
    const calls: RecordedCall[] = [];
    const impl = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const method = (init?.method ?? "GET").toUpperCase();
        const hit = routes.find((r) => r.method === method && r.url === url);
        if (!hit) {
            return { ok: false, status: 599, statusText: "no-route", json: async () => ({}), text: async () => "" } as unknown as Response;
        }
        return {
            ok: (hit.status ?? 200) >= 200 && (hit.status ?? 200) < 300,
            status: hit.status ?? 200,
            statusText: "",
            json: async () => JSON.parse(hit.body ?? "null"),
            text: async () => hit.body ?? "",
        } as unknown as Response;
    });
    return { impl: impl as unknown as typeof fetch, calls };
}

/** 解析记录到的请求体 JSON。 */
function bodyOf(fetchMock: ReturnType<typeof makeFetch>, index: number): Record<string, unknown> {
    const raw = fetchMock.calls[index]?.init?.body;
    expect(typeof raw).toBe("string");
    return JSON.parse(raw as string) as Record<string, unknown>;
}

const BASE = DEVBRIDGE_API_BASE;

it("rejects a cached DevBridge API key before a new outbound fetch if protection is locked", async()=>{
    const fetchMock=makeFetch([]);
    const api=new DevBridgeApi({apiKey:"synthetic",fetchImpl:fetchMock.impl});
    assertReady.mockImplementationOnce(()=>{throw Error("locked");});
    await expect(api.listTunnels()).rejects.toThrow("locked");
    expect(fetchMock.calls).toHaveLength(0);
});

describe("DevBridgeApi envelope 两态", () => {
    it("成功：GET /tunnels 裸 JSON 数组直返（请求带 X-API-Key 头）", async () => {
        const fetchMock = makeFetch([
            { method: "GET", url: `${BASE}/tunnels`, body: '[{"tunnelId":"t-1","name":"seedagent","tunnelExpiration":1893456000}]' },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY-1", fetchImpl: fetchMock.impl });
        const tunnels = await api.listTunnels();
        expect(tunnels).toEqual([{ tunnelId: "t-1", name: "seedagent", tunnelExpiration: 1893456000 }]);
        expect(fetchMock.calls).toHaveLength(1);
        expect(fetchMock.calls[0]!.init?.headers).toMatchObject({ "X-API-Key": "KEY-1" });
        expect((fetchMock.calls[0]!.init?.headers as Record<string, string>)["Content-Type"]).toContain("application/json");
        expect(fetchMock.calls[0]!.init?.method).toBe("GET");
    });

    it("401：错误对象 {error:{code,message}} → 抛 DevBridgeApiError 且带 code", async () => {
        const fetchMock = makeFetch([
            { method: "GET", url: `${BASE}/tunnels`, status: 401, body: '{"error":{"code":"UNAUTHORIZED","message":"invalid api key","target":"apiKey"}}' },
        ]);
        const api = new DevBridgeApi({ apiKey: "BAD", fetchImpl: fetchMock.impl });
        const error = await api.listTunnels().then(
            () => null,
            (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(DevBridgeApiError);
        expect((error as DevBridgeApiError).code).toBe("UNAUTHORIZED");
        expect((error as DevBridgeApiError).message).toBe("invalid api key");
        expect((error as DevBridgeApiError).status).toBe(401);
    });

    it("非 JSON 错误体（网关 HTML）→ 仍抛 DevBridgeApiError（HTTP 状态兜底 code）", async () => {
        const fetchMock = makeFetch([
            { method: "GET", url: `${BASE}/tunnels`, status: 502, body: "<html>Bad Gateway</html>" },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        await expect(api.listTunnels()).rejects.toBeInstanceOf(DevBridgeApiError);
    });

    it("网络层失败（fetch reject）→ DevBridgeApiError（NetworkError code），不带崩调用方状态机语义由 provider 兜底", async () => {
        const impl = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: impl });
        const error = await api.getTunnel("t-1").then(
            () => null,
            (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(DevBridgeApiError);
        expect((error as DevBridgeApiError).code).toBe("NetworkError");
    });

    it("成功但空体（DELETE 204）→ 正常 resolve，不因 json() 解析炸裂", async () => {
        const fetchMock = makeFetch([
            { method: "DELETE", url: `${BASE}/tunnels/t-1`, status: 204, body: "" },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        await expect(api.deleteTunnel("t-1")).resolves.toBeUndefined();
    });
});

describe("DevBridgeApi 请求形状（实测常量精确匹配）", () => {
    it("createTunnel：POST /tunnels body 恰为 {name,description,ClusterId:'devbridge-s2',expiration:<h>}", async () => {
        const fetchMock = makeFetch([
            { method: "POST", url: `${BASE}/tunnels`, body: '{"tunnelId":"t-new","name":"seedagent"}' },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        const created = await api.createTunnel({ name: "seedagent", description: "seedagent 远程隧道", expirationHours: 720 });
        expect(created.tunnelId).toBe("t-new");
        expect(fetchMock.calls[0]!.init?.method).toBe("POST");
        expect(bodyOf(fetchMock, 0)).toEqual({
            name: "seedagent",
            description: "seedagent 远程隧道",
            ClusterId: "devbridge-s2",
            expiration: 720,
        });
    });

    it("renewTunnel：PUT /tunnels/{id} body 恰为 {expiration:<h>}，裸 true 直返", async () => {
        const fetchMock = makeFetch([
            { method: "PUT", url: `${BASE}/tunnels/t-9`, body: "true" },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        await expect(api.renewTunnel("t-9", 720)).resolves.toBe(true);
        expect(fetchMock.calls[0]!.init?.method).toBe("PUT");
        expect(bodyOf(fetchMock, 0)).toEqual({ expiration: 720 });
    });

    it("renew 走 PUT：PATCH 形态不存在（405 于服务端，客户端请求形状锁定 PUT）", async () => {
        const fetchMock = makeFetch([
            { method: "PUT", url: `${BASE}/tunnels/t-9`, body: "true" },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        await api.renewTunnel("t-9", 24);
        expect(fetchMock.calls[0]!.init?.method).toBe("PUT");
    });

    it("createPort：POST /tunnels/{id}/ports body 恰为 {port,protocol,allowAnonymous}", async () => {
        const fetchMock = makeFetch([
            { method: "POST", url: `${BASE}/tunnels/t-1/ports`, body: '{"tunnelId":"t-1","port":18789,"protocol":"http","allowAnonymous":true}' },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        const port = await api.createPort("t-1", { port: 18789, protocol: "http", allowAnonymous: true });
        expect(port).toEqual({ tunnelId: "t-1", port: 18789, protocol: "http", allowAnonymous: true });
        expect(bodyOf(fetchMock, 0)).toEqual({ port: 18789, protocol: "http", allowAnonymous: true });
    });

    it("listPorts / getTunnel / deletePort 的 URL 形状", async () => {
        const fetchMock = makeFetch([
            { method: "GET", url: `${BASE}/tunnels/t-1/ports`, body: "[]" },
            { method: "GET", url: `${BASE}/tunnels/t-1`, body: '{"tunnelId":"t-1"}' },
            { method: "DELETE", url: `${BASE}/tunnels/t-1/ports/8080`, status: 200, body: "true" },
        ]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl });
        await expect(api.listPorts("t-1")).resolves.toEqual([]);
        await expect(api.getTunnel("t-1")).resolves.toEqual({ tunnelId: "t-1" });
        // 实测 DELETE 成功回裸 true：裸 JSON 直返
        await expect(api.deletePort("t-1", 8080)).resolves.toBe(true);
        expect(fetchMock.calls.map((c) => c.url)).toEqual([
            `${BASE}/tunnels/t-1/ports`,
            `${BASE}/tunnels/t-1`,
            `${BASE}/tunnels/t-1/ports/8080`,
        ]);
    });

    it("baseUrl 可注入（测试密封；默认常量为校准值）", async () => {
        expect(DEVBRIDGE_API_BASE).toBe("https://bridge.developer.myhuaweicloud.com/open-api-inner/v1/relay-controller");
        const fetchMock = makeFetch([{ method: "GET", url: "http://localhost:1/base/tunnels", body: "[]" }]);
        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: fetchMock.impl, baseUrl: "http://localhost:1/base" });
        await api.listTunnels();
        expect(fetchMock.calls[0]!.url).toBe("http://localhost:1/base/tunnels");
    });

    it("所有请求默认挂载超时 AbortSignal，挂死 fetch 在超时后转为 NetworkError（P-16）", { timeout: 2_000 }, async () => {
        let receivedSignal: AbortSignal | undefined;
        const hangingFetch = vi.fn(async (_url: string, init?: RequestInit) => {
            receivedSignal = init?.signal ?? undefined;
            return await new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")));
            });
        }) as unknown as typeof fetch;

        const api = new DevBridgeApi({ apiKey: "KEY", fetchImpl: hangingFetch, timeoutMs: 40 });
        const err = await api.listTunnels().then(
            () => null,
            (e: unknown) => e,
        );
        expect(receivedSignal).toBeInstanceOf(AbortSignal);
        expect(receivedSignal?.aborted).toBe(true);
        expect(err).toBeInstanceOf(DevBridgeApiError);
        expect((err as DevBridgeApiError).code).toBe("NetworkError");
    });
});
