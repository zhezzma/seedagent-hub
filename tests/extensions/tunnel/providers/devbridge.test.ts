// tests/extensions/tunnel/providers/devbridge.test.ts
// DevBridge provider 状态机单测：REST 全 mock（fetchImpl 路由器）+ 子进程全 mock
//（spawnImpl 回放带 ANSI 色码的 Tunnel URL/Ready 行；全 mock，不真起进程、不真联网）。
// 覆盖 Review Focus：#1 apiKey 轮换后 stale guard 仍命中、#2 ensurePorts 清理多余
// 旧端口、#3 过期隧道重建单次封顶；另含 registry 接线防线（键集 = [ssh, devbridge, cloudflare]）。
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@seedagent/sdk";
import { configureTunnelRuntime } from "@/extensions/tunnel/runtime.js";

const store: { config: Record<string, unknown> } = { config: {} };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

configureTunnelRuntime({
    id: "tunnel",
    log: logger,
    paths: { vendorDir: () => "/tmp/vendor/tunnel" },
    config: {
        get: () => store.config["tunnel"],
        update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
            store.config["tunnel"] = updater({ ...((store.config["tunnel"] as Record<string, unknown>) ?? {}) });
        },
        host: () => ({ serverHost: "0.0.0.0", serverPort: Number(process.env.PORT || 18789) }),
    },
    host: { isShuttingDown: () => false, credentials: { assertReady: () => {} } },
} as unknown as ExtensionContext);

// killProcessTree 换 mock（其余 process-guard 导出保留真实实现）：不真发信号/不真 spawn taskkill
vi.mock("@/extensions/tunnel/process-guard.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/tunnel/process-guard.js")>();
    return { ...actual, killProcessTree: vi.fn(async () => undefined) };
});

import { providerRegistry } from "@/extensions/tunnel/registry.js";
import { killProcessTree, readGuardFile } from "@/extensions/tunnel/process-guard.js";
import {
    URL_PROBE_ATTEMPTS,
    URL_PROBE_RETRY_DELAY_MS,
    devbridgeProvider,
    setDevbridgeRuntimeForTests,
} from "@/extensions/tunnel/providers/devbridge.js";
import type { DevbridgeProviderConfig } from "@/extensions/tunnel/config.js";

// ─── fake-devbridge.sh OUTPUT 区块加载（回放字节 = 真实 CLI 输出形态）──────────

const FAKE_OUTPUT = [
    "\x1b[36m[devbridge]\x1b[0m connecting to relay (cluster devbridge-s2)\n",
    "\x1b[32mTunnel URL:\x1b[0m https://t-fixture-1.devbridge-s2.hwtunnel.com\n",
    "\x1b[1;32mReady to accept connections\x1b[0m\n",
].join("");
const FIXTURE_URL = "https://t-fixture-1.devbridge-s2.hwtunnel.com";

// ─── REST mock（fetch 路由器）─────────────────────────────────────────────

const API_BASE = "https://db.test/v1";
interface ApiRoute {
    method: string;
    path: string;
    status?: number;
    body?: string;
}
interface ApiCall {
    method: string;
    path: string;
    body?: unknown;
}

function makeApiWorld(initialRoutes: ApiRoute[]) {
    let routes = [...initialRoutes];
    const calls: ApiCall[] = [];
    const probeCalls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        // 非本 mock 的 API base 前缀 = 公网探测腿（HTTPS GET 隧道 URL）
        if (typeof url === "string" && !url.startsWith(API_BASE)) {
            probeCalls.push(url);
            return { ok: true, status: 200, statusText: "", json: async () => ({}), text: async () => "" } as unknown as Response;
        }
        const path = url.slice(API_BASE.length);
        const method = (init?.method ?? "GET").toUpperCase();
        const raw = typeof init?.body === "string" ? (init.body as string) : undefined;
        calls.push({ method, path, body: raw === undefined ? undefined : JSON.parse(raw) });
        const hit = routes.find((r) => r.method === method && r.path === path);
        if (!hit) {
            return { ok: false, status: 599, statusText: "no-route", json: async () => ({}), text: async () => "" } as unknown as Response;
        }
        const status = hit.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            statusText: "",
            json: async () => JSON.parse(hit.body ?? "null"),
            text: async () => hit.body ?? "",
        } as unknown as Response;
    });
    return {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        calls,
        probeCalls,
        setRoutes(next: ApiRoute[]) {
            routes = next;
        },
    };
}

const NOW_MS = Date.UTC(2026, 0, 1);
const FUTURE_EXP = Math.floor(NOW_MS / 1000) + 720 * 3600;
const PAST_EXP = Math.floor(NOW_MS / 1000) - 3600;

const LIVE_TUNNEL = {
    tunnelId: "t-live-1",
    name: "seedagent",
    clusterId: "devbridge-s2",
    tunnelExpiration: FUTURE_EXP,
    url: "https://t-live-1.devbridge-s2.hwtunnel.com",
};

/** 复用既有隧道（未过期）的常规路由集。 */
function reuseTunnelRoutes(portsBody = "[]"): ApiRoute[] {
    return [
        { method: "GET", path: "/tunnels", body: JSON.stringify([LIVE_TUNNEL]) },
        { method: "GET", path: "/tunnels/t-live-1", body: JSON.stringify(LIVE_TUNNEL) },
        { method: "GET", path: "/tunnels/t-live-1/ports", body: portsBody },
        { method: "POST", path: "/tunnels/t-live-1/ports", body: '{"tunnelId":"t-live-1","port":18789,"protocol":"http","allowAnonymous":true}' },
        { method: "PUT", path: "/tunnels/t-live-1", body: "true" },
    ];
}

// ─── 子进程 mock（spawnImpl）──────────────────────────────────────────────

/** 假子进程：EventEmitter 本体（可 emit close/error）+ stdout/stderr 流 + pid/kill。 */
type FakeChild = EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
};
function newFakeChild(pid: number): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    return child;
}

let nextPid = 41000;
let versionBehavior: { stdout: string; code: number };
/** host 子命令回放字节；null = 输出 URL 行但永不 Ready（ready 超时用例）。 */
let hostPayload: string | null;
/** 把回放字节拆成两块（模拟 ANSI 码跨 chunk 分裂）；null = 单块。 */
let hostSplitAt: number | null;
/** false = spawn 后不自动回放输出（I-2 回归用例手动控制旧轮迟到 Ready 的时机）。 */
let hostAutoEmit = true;
const spawnLog: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
const versionChildren: FakeChild[] = [];
const hostChildren: FakeChild[] = [];

const spawnImpl = vi.fn((cmd: string, args: string[], opts: Record<string, unknown>) => {
    spawnLog.push({ cmd, args, opts });
    const fake = newFakeChild(nextPid++);
    if (args[0] === "version") {
        versionChildren.push(fake);
        Promise.resolve().then(() => {
            fake.stdout.emit("data", Buffer.from(versionBehavior.stdout, "utf8"));
            fake.emit("close", versionBehavior.code);
        });
    } else if (args[0] === "host") {
        hostChildren.push(fake);
        Promise.resolve().then(() => {
            if (!hostAutoEmit) return;
            const payload = hostPayload ?? FAKE_OUTPUT;
            const chunks =
                hostSplitAt !== null
                    ? [payload.slice(0, hostSplitAt), payload.slice(hostSplitAt)]
                    : [payload];
            for (const chunk of chunks) fake.stdout.emit("data", Buffer.from(chunk, "utf8"));
        });
    }
    return fake;
});

// ─── 环境与夹具 ───────────────────────────────────────────────────────────

let guardDir: string;
let guardPath: string;
const HOME_DIR = "/tmp/seedagent-test-home";

const FULL_CONFIG: DevbridgeProviderConfig = { apiKey: "TEST-KEY", tunnelName: "seedagent", autostart: false };

function seedDevbridgeConfig(partial: Partial<DevbridgeProviderConfig> = {}): void {
    store.config["tunnel"] = { providers: { devbridge: { ...FULL_CONFIG, ...partial } } };
}

/** 冲刷微任务链（probe/fetch mock 的 resolve 都在微任务里；fake timers 不劫持微任务）。 */
async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
}

const callsOf = (calls: ApiCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);
const hostSpawns = () => spawnLog.filter((c) => c.cmd === "devbridge" && c.args[0] === "host");

/** 注入 runtime deps 并接线 API 路由（大多数用例共用；extra 透传其余依赖）。 */
function wireRuntime(api: ReturnType<typeof makeApiWorld>, extra: Partial<import("@/extensions/tunnel/providers/devbridge.js").DevbridgeRuntimeDeps> = {}) {
    setDevbridgeRuntimeForTests({
        apiBaseUrl: API_BASE,
        fetchImpl: api.fetchImpl,
        spawnImpl: spawnImpl as unknown as typeof import("node:child_process").spawn,
        homeDir: HOME_DIR,
        now: () => NOW_MS,
        guardPath,
        ...extra,
    });
}

// 环境隔离：resolveLocalServerPort 优先读 process.env.PORT（与 ssh.test.ts 同理）
const savedPortEnv = process.env.PORT;
beforeAll(() => {
    delete process.env.PORT;
    guardDir = mkdtempSync(join(tmpdir(), "db-guard-"));
    guardPath = join(guardDir, "devbridge-host.guard.json");
});
afterAll(() => {
    if (savedPortEnv !== undefined) process.env.PORT = savedPortEnv;
    rmSync(guardDir, { recursive: true, force: true });
});

describe("providerRegistry 接线（T3 审查防线：忘注册必红）", () => {
    it("registry 键集恰为 [ssh, devbridge, cloudflare]", () => {
        expect(providerRegistry.map((p) => p.id)).toEqual(["ssh", "devbridge", "cloudflare"]);
        const devbridge = providerRegistry.find((p) => p.id === "devbridge");
        expect(devbridge?.label).toBe("DevBridge 隧道");
    });
});

describe("devbridgeProvider", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        seedDevbridgeConfig();
        versionBehavior = { stdout: "devbridge version 0.2.2-release (abc)\n", code: 0 };
        hostPayload = null;
        hostSplitAt = null;
        hostAutoEmit = true;
        spawnLog.length = 0;
        versionChildren.length = 0;
        hostChildren.length = 0;
        vi.clearAllMocks();
        devbridgeProvider.stop();
        try {
            rmSync(guardPath, { force: true });
        } catch {
            /* ignore */
        }
        setDevbridgeRuntimeForTests(null);
    });

    afterEach(() => {
        devbridgeProvider.stop();
        setDevbridgeRuntimeForTests(null);
        vi.useRealTimers();
    });

    it("isConfigured：apiKey 非空才算已配置", () => {
        seedDevbridgeConfig({ apiKey: "KEY" });
        expect(devbridgeProvider.isConfigured()).toBe(true);
        seedDevbridgeConfig({ apiKey: "" });
        expect(devbridgeProvider.isConfigured()).toBe(false);
        seedDevbridgeConfig({ apiKey: "   " });
        expect(devbridgeProvider.isConfigured()).toBe(false);
    });

    it("前置缺失（apiKey 为空）→ reject 带指引（路由层映射 4xx/502），状态保持 idle", async () => {
        seedDevbridgeConfig({ apiKey: "" });
        await expect(devbridgeProvider.start()).rejects.toThrow(/API Key/);
        expect(devbridgeProvider.getState().status).toBe("idle");
        expect(spawnLog).toHaveLength(0);
    });

    it("CLI 未安装（version 探测失败）→ reject 带安装指引，不触碰 REST", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        versionBehavior = { stdout: "", code: 127 };
        await expect(devbridgeProvider.start()).rejects.toThrow(/未安装|版本过低/);
        expect(api.calls).toHaveLength(0);
        expect(devbridgeProvider.getState().status).toBe("idle");
    });

    it("CLI 版本过低（0.1.9 < 0.2）→ reject 带指引", async () => {
        wireRuntime(makeApiWorld(reuseTunnelRoutes()));
        versionBehavior = { stdout: "devbridge version 0.1.9\n", code: 0 };
        await expect(devbridgeProvider.start()).rejects.toThrow(/未安装|版本过低/);
    });

    it("正常 start → ready，URL 取自子进程输出（非拼接）+ 请求形状 + guard 快照", async () => {
        const api = makeApiWorld([
            { method: "GET", path: "/tunnels", body: "[]" },
            { method: "POST", path: "/tunnels", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-new-1", name: "seedagent" }) },
            { method: "GET", path: "/tunnels/t-new-1", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-new-1" }) },
            { method: "GET", path: "/tunnels/t-new-1/ports", body: "[]" },
            { method: "POST", path: "/tunnels/t-new-1/ports", body: '{"tunnelId":"t-new-1","port":18789,"protocol":"http","allowAnonymous":true}' },
            { method: "PUT", path: "/tunnels/t-new-1", body: "true" },
        ]);
        wireRuntime(api);

        const state = await devbridgeProvider.start();

        // URL 必须来自 stdout 输出（fixture 里的域名），绝非拼接构造
        expect(state.status).toBe("ready");
        expect(state.url).toBe(FIXTURE_URL);
        expect(state.error).toBeNull();
        expect(state.lastReadyAt).not.toBeNull();

        // 建隧道请求体：实测常量精确匹配（ClusterId=devbridge-s2、expiration 裸数字）
        const create = callsOf(api.calls, "POST", "/tunnels");
        expect(create).toHaveLength(1);
        expect(create[0]!.body).toEqual({
            name: "seedagent",
            description: expect.any(String),
            ClusterId: "devbridge-s2",
            expiration: 720,
        });

        // 端口：目标 = 内嵌服务端端口 18789（mock 配置），http + 匿名可访问
        const createPort = callsOf(api.calls, "POST", "/tunnels/t-new-1/ports");
        expect(createPort).toHaveLength(1);
        expect(createPort[0]!.body).toEqual({ port: 18789, protocol: "http", allowAnonymous: true });

        // 连接成功后续期到 720h：PUT /tunnels/{id} {expiration:720}
        const renew = callsOf(api.calls, "PUT", "/tunnels/t-new-1");
        expect(renew).toHaveLength(1);
        expect(renew[0]!.body).toEqual({ expiration: 720 });

        // spawn 形状：devbridge host <id> --api-key <key>，windowsHide，PATH 前置 ~/.huawei/bin
        const host = hostSpawns();
        expect(host).toHaveLength(1);
        expect(host[0]!.args).toEqual(["host", "t-new-1", "--api-key", "TEST-KEY"]);
        expect(host[0]!.opts).toMatchObject({ windowsHide: true });
        expect(String(host[0]!.opts.env?.PATH ?? "")).toContain(join(HOME_DIR, ".huawei", "bin"));

        // guard 快照：pid = 子进程 pid，argv 落盘前已脱敏（绝不明文写 api-key）
        const guard = readGuardFile(guardPath);
        expect(guard).toEqual({ pid: hostChildren[0]!.pid, argv: ["devbridge", "host", "t-new-1", "--api-key", "<redacted>"] });

        // 公网探测：HTTPS GET 隧道 URL，连通即 true
        await flushMicrotasks();
        expect(api.probeCalls).toEqual([FIXTURE_URL]);
        expect(devbridgeProvider.getState().urlVerified).toBe(true);
    });

    it("win32：host spawn 同样子 env PATH 前插官方落位（官方脚本只写注册表 PATH，运行中进程不可见）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api, { platform: "win32" });

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        const host = hostSpawns();
        expect(host).toHaveLength(1);
        expect(String(host[0]!.opts.env?.PATH ?? "")).toContain(
            `${join(HOME_DIR, ".huawei", "bin")}${delimiter}`,
        );
    });

    it("ANSI 码跨 chunk 分裂也能解析 URL/Ready（剥码在累计缓冲上进行）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        // 在第一个 ANSI 码中间切开：'\x1b' 与 '[36m...' 分属两个 data 事件
        hostSplitAt = FAKE_OUTPUT.indexOf("\x1b") + 1;

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        expect(state.url).toBe(FIXTURE_URL);
    });

    it("同名未过期隧道 → 直接复用（不建新隧道）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        expect(callsOf(api.calls, "POST", "/tunnels")).toHaveLength(0);
        expect(callsOf(api.calls, "GET", "/tunnels/t-live-1")).toHaveLength(1);
        // 复用隧道同样续期（每次 connect 后 PUT 720h）
        expect(callsOf(api.calls, "PUT", "/tunnels/t-live-1")).toHaveLength(1);
    });

    it("过期隧道（list 返回 tunnelExpiration 已过期）→ delete+create 各一次（Review Focus #3）", async () => {
        const expired = { ...LIVE_TUNNEL, tunnelId: "t-old-1", tunnelExpiration: PAST_EXP };
        const api = makeApiWorld([
            { method: "GET", path: "/tunnels", body: JSON.stringify([expired]) },
            { method: "DELETE", path: "/tunnels/t-old-1", body: "true" },
            { method: "POST", path: "/tunnels", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-fresh-1" }) },
            { method: "GET", path: "/tunnels/t-fresh-1", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-fresh-1" }) },
            { method: "GET", path: "/tunnels/t-fresh-1/ports", body: "[]" },
            { method: "POST", path: "/tunnels/t-fresh-1/ports", body: '{"tunnelId":"t-fresh-1","port":18789,"protocol":"http","allowAnonymous":true}' },
            { method: "PUT", path: "/tunnels/t-fresh-1", body: "true" },
        ]);
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-old-1")).toHaveLength(1);
        expect(callsOf(api.calls, "POST", "/tunnels")).toHaveLength(1);
    });

    it("重建后的新隧道仍过期 → failed 态，不再二次重建（单次 start 重建 ≤1）", async () => {
        const expired = { ...LIVE_TUNNEL, tunnelId: "t-old-1", tunnelExpiration: PAST_EXP };
        const api = makeApiWorld([
            { method: "GET", path: "/tunnels", body: JSON.stringify([expired]) },
            { method: "DELETE", path: "/tunnels/t-old-1", body: "true" },
            // create 返回的新隧道依旧过期：直接 failed，不进第三轮
            { method: "POST", path: "/tunnels", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-bad-1", tunnelExpiration: PAST_EXP }) },
        ]);
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        // 运行态错误不冒泡：resolve 出 failed 态（路由层只把「前置缺失」映射 4xx/502）
        expect(state.status).toBe("failed");
        expect(state.error).toContain("仍不可用");
        expect(callsOf(api.calls, "POST", "/tunnels")).toHaveLength(1);
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-old-1")).toHaveLength(1);
        // 未走到 spawn/端口阶段
        expect(hostSpawns()).toHaveLength(0);
    });

    it("重建失败后为终态：推进多个退避周期无新增 create/delete，不重连（审查 I-1）", async () => {
        // 回归锁定：重建失败若走通用退避重连，每轮到点都会重入 ensureTunnel
        // 再 DELETE+POST（审查探针实测 5 分钟 9 次），与「不再循环」口径矛盾。
        const expired = { ...LIVE_TUNNEL, tunnelId: "t-old-1", tunnelExpiration: PAST_EXP };
        const api = makeApiWorld([
            { method: "GET", path: "/tunnels", body: JSON.stringify([expired]) },
            { method: "DELETE", path: "/tunnels/t-old-1", body: "true" },
            { method: "POST", path: "/tunnels", body: JSON.stringify({ ...LIVE_TUNNEL, tunnelId: "t-bad-1", tunnelExpiration: PAST_EXP }) },
        ]);
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("failed");
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-old-1")).toHaveLength(1);
        expect(callsOf(api.calls, "POST", "/tunnels")).toHaveLength(1);

        // 推进远超退避封顶（60s）的时钟：failed 必须停住——无重连定时器、
        // 不重入 ensureTunnel（DELETE+POST 计数不变）、无新 spawn
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await flushMicrotasks();
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-old-1")).toHaveLength(1);
        expect(callsOf(api.calls, "POST", "/tunnels")).toHaveLength(1);
        expect(hostSpawns()).toHaveLength(0);
        expect(devbridgeProvider.getState().status).toBe("failed");
        expect(devbridgeProvider.getState().pendingReconnect).toBe(0);
    });

    it("ensurePorts 删除多余旧端口（serverPort 未变，只清多余；Review Focus #2）", async () => {
        const ports = JSON.stringify([
            { tunnelId: "t-live-1", port: 18789, protocol: "http", allowAnonymous: true },
            { tunnelId: "t-live-1", port: 8080, protocol: "http", allowAnonymous: true },
        ]);
        const api = makeApiWorld(reuseTunnelRoutes(ports));
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-live-1/ports/8080")).toHaveLength(1);
        // 目标端口已存在 → 不重复建
        expect(callsOf(api.calls, "POST", "/tunnels/t-live-1/ports")).toHaveLength(0);
    });

    it("serverPort 变更：删旧端口对象再建新端口", async () => {
        const ports = JSON.stringify([{ tunnelId: "t-live-1", port: 8080, protocol: "http", allowAnonymous: true }]);
        const api = makeApiWorld(reuseTunnelRoutes(ports));
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        expect(callsOf(api.calls, "DELETE", "/tunnels/t-live-1/ports/8080")).toHaveLength(1);
        const createPort = callsOf(api.calls, "POST", "/tunnels/t-live-1/ports");
        expect(createPort).toHaveLength(1);
        expect(createPort[0]!.body).toEqual({ port: 18789, protocol: "http", allowAnonymous: true });
    });

    it("apiKey 轮换后 stale guard 清理仍命中（fake 存活进程；Review Focus #1）", async () => {
        // 上一实例用旧 key 拉起的 host 进程仍存活：guard 快照记录旧 argv
        writeFileSync(
            guardPath,
            JSON.stringify({ pid: 424242, argv: ["/usr/local/bin/devbridge", "host", "t-live-1", "--api-key", "OLD-KEY"] }),
            "utf8",
        );
        const kill = vi.fn(async () => undefined);
        const liveCmdline = vi.fn(async () => ["/usr/local/bin/devbridge", "host", "t-live-1", "--api-key", "TEST-KEY"]);
        const isAlive = vi.fn(() => true);
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api, { guardDeps: { isAlive, liveCmdline, kill } });
        seedDevbridgeConfig({ apiKey: "TEST-KEY" }); // 新 key

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        // pid 活 + 形状匹配（--api-key 值已归一化容忍轮换）→ kill 命中
        expect(isAlive).toHaveBeenCalledWith(424242);
        expect(kill).toHaveBeenCalledWith(424242);
        expect(liveCmdline).toHaveBeenCalledWith(424242);
        // 旧守卫清掉后写入新进程快照（密钥已脱敏）
        const guard = readGuardFile(guardPath);
        expect(guard).toEqual({ pid: hostChildren[0]!.pid, argv: ["devbridge", "host", "t-live-1", "--api-key", "<redacted>"] });
    });

    it("host 未 Ready → 超时（注入 300ms）→ failed + 日志尾，kill 子进程并删 guard；不再自动重连", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        // 注入短超时：不真等 30s（真实等待换确定性）；断言语义不变
        wireRuntime(api, { readyTimeoutMs: 300 });
        // 只回放前两行（有 Tunnel URL 无 Ready）
        hostPayload = FAKE_OUTPUT.split("Ready")[0];

        const pending = devbridgeProvider.start();
        // provider 的 300ms 超时定时器走 fake clock：必须推进才能触发（advanceTimers
        // 同时冲刷微任务链，probe 已验证）；直接 await 会永不 settle 并毒化单例 startInFlight
        await vi.advanceTimersByTimeAsync(300);
        const state = await pending;

        expect(state.status).toBe("failed");
        expect(state.error).toContain("未就绪");
        // 日志尾（剥 ANSI 后）带在 error 里，可观测
        expect(state.error).toContain(FIXTURE_URL);
        // 超时路径必须终止卡死的子进程
        expect(hostChildren[0]!.kill).toHaveBeenCalled();
        expect(existsSync(guardPath)).toBe(false);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(hostSpawns()).toHaveLength(1);
    });

    it("ready 超时后 SIGTERM 未生效（无 close）→ 延迟升级 killProcessTree 兜底（审查 I-2）", async () => {
        // 超时的前提恰是 host 进程卡死：SIGTERM 可能不生效，只 kill 不补杀会留孤儿
        //（仍持 apiKey，公网侧继续进流量）而 guard 已删无从收尸。锁定：超时路径先 SIGTERM，
        // 升级延迟窗口后仍未退出则 killProcessTree 兜底，与 stop 路径（teardownChild）强度对齐。
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api, { readyTimeoutMs: 300, platform: "linux" });
        hostPayload = FAKE_OUTPUT.split("Ready")[0]; // 有输出无 Ready

        const pending = devbridgeProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        const state = await pending;

        expect(state.status).toBe("failed");
        expect(hostChildren[0]!.kill).toHaveBeenCalled(); // SIGTERM 已发
        expect(vi.mocked(killProcessTree)).not.toHaveBeenCalled(); // 升级前不动进程树

        await vi.advanceTimersByTimeAsync(2_000); // 越过升级延迟窗口
        expect(vi.mocked(killProcessTree)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(killProcessTree)).toHaveBeenCalledWith(hostChildren[0]!.pid, { platform: "linux" });
    });

    it("ready 超时后 SIGTERM 生效（close 已到达）→ 不再升级补杀（审查 I-2）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api, { readyTimeoutMs: 300, platform: "linux" });
        hostPayload = FAKE_OUTPUT.split("Ready")[0];
        const pending = devbridgeProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        await pending;

        hostChildren[0]!.emit("close", null); // SIGTERM 生效，进程退出
        await vi.advanceTimersByTimeAsync(5_000);
        expect(vi.mocked(killProcessTree)).not.toHaveBeenCalled(); // 已死 pid 不补杀
        expect(devbridgeProvider.getState().status).toBe("failed");
    });

    it("进程退出（ready 后）→ failed + 指数退避重连计时器挂起，到点重启（fake timers）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);

        const first = await devbridgeProvider.start();
        expect(first.status).toBe("ready");
        const firstChild = hostChildren[0]!;

        firstChild.emit("close", 1);
        let state = devbridgeProvider.getState();
        expect(state.status).toBe("failed");
        expect(state.url).toBeNull();
        expect(state.pendingReconnect).toBe(1);

        // 1s 退避未到不重启
        await vi.advanceTimersByTimeAsync(999);
        expect(hostSpawns()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(hostSpawns()).toHaveLength(2);

        // 重启轮照常走完整流程（ensure → spawn → ready）
        await flushMicrotasks();
        state = devbridgeProvider.getState();
        expect(state.status).toBe("ready");
        expect(state.url).toBe(FIXTURE_URL);
        expect(state.pendingReconnect).toBe(0);
        // 重启后 guard 更新为新子进程快照（密钥已脱敏）
        expect(readGuardFile(guardPath)).toEqual({ pid: hostChildren[1]!.pid, argv: ["devbridge", "host", "t-live-1", "--api-key", "<redacted>"] });
    });

    it("stop 后旧轮迟到 Ready：作废分支只收旧进程，不碰守卫与状态（审查 I-2）", async () => {
        // 场景：轮 1 spawn 后挂起未出料 → stop（epoch 推进、子进程被收尸、守卫删除）
        // → 旧轮 stdout 此刻才迟到 flush 出 Ready 行 → 旧轮 resolve 进入作废分支。
        // 锁定：分支只 kill 本轮局部持有的子进程（不碰 this.child 语义）、
        // 不再动守卫文件、状态保持 idle、不调度重连。
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        hostAutoEmit = false;
        const first = devbridgeProvider.start(); // 轮 1：spawn 后挂起（无输出）
        await flushMicrotasks();
        expect(hostChildren.length).toBe(1);
        const staleChild = hostChildren[0]!;

        devbridgeProvider.stop(); // epoch 推进；staleChild 由 stop 收尸；守卫删除
        expect(staleChild.kill).toHaveBeenCalled();
        expect(existsSync(guardPath)).toBe(false);

        staleChild.stdout.emit("data", Buffer.from(FAKE_OUTPUT, "utf8")); // 迟到 Ready → 旧轮 resolve → 作废分支
        await first; // 轮 1 续体被作废分支吞掉，以 idle 收场

        expect(devbridgeProvider.getState().status).toBe("idle");
        expect(devbridgeProvider.getState().pendingReconnect).toBe(0);
        expect(existsSync(guardPath)).toBe(false); // 不因旧轮迟到出料而复活/残留守卫
    });

    it("新一轮已 spawn 后旧轮子进程迟到出料：新进程未被杀、guard 仍在（审查 I-2）", async () => {
        // 场景：轮 1 spawn 后挂起 → stop + close 让轮 1 以 reject 收场（epoch 推进）
        // → start 拉起轮 2（spawn child2 → ready，this.child = child2）→
        // 旧轮子进程 SIGTERM 非瞬时，此刻才 flush 出完整 Ready 行。
        // 锁定：旧轮迟到出料绝不影响新一轮——新子进程不被 kill、守卫仍是轮 2 快照、
        // 状态保持 ready（审查 I-2 的核心断言：新进程未被杀、guard 文件仍在）。
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        hostAutoEmit = false;
        const first = devbridgeProvider.start(); // 轮 1：spawn 后挂起
        await flushMicrotasks();
        const staleChild = hostChildren[0]!;

        devbridgeProvider.stop();
        staleChild.emit("close", 1); // 轮 1 以「提前退出」reject 收场（作废：epoch 已推走）
        await first;
        expect(devbridgeProvider.getState().status).toBe("idle");

        hostAutoEmit = true; // 轮 2 恢复自动出料
        const second = await devbridgeProvider.start(); // 轮 2：spawn child2 → ready
        expect(second.status).toBe("ready");
        const liveChild = hostChildren[1]!;
        expect(liveChild).not.toBe(staleChild);
        expect(readGuardFile(guardPath)?.pid).toBe(liveChild.pid);

        // 旧轮子进程此刻才 flush 出 Ready 行（真实窗口：SIGTERM 非瞬时）
        staleChild.stdout.emit("data", Buffer.from(FAKE_OUTPUT, "utf8"));
        await flushMicrotasks();

        // 新一轮子进程未被误杀、守卫文件仍是新一轮快照、状态保持 ready
        expect(liveChild.kill).not.toHaveBeenCalled();
        expect(readGuardFile(guardPath)?.pid).toBe(liveChild.pid);
        expect(devbridgeProvider.getState().status).toBe("ready");
        expect(devbridgeProvider.getState().url).toBe(FIXTURE_URL);
        expect(devbridgeProvider.getState().error).toBeNull();
    });

    it("stop：kill 子进程 + 删 guard 文件 → idle，此后不再重连", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        await devbridgeProvider.start();
        expect(existsSync(guardPath)).toBe(true);

        const state = devbridgeProvider.stop();
        expect(state.status).toBe("idle");
        expect(state.url).toBeNull();
        expect(hostChildren[0]!.kill).toHaveBeenCalled();
        expect(existsSync(guardPath)).toBe(false);

        await vi.advanceTimersByTimeAsync(120_000);
        expect(hostSpawns()).toHaveLength(1);
    });

    it("failed 终态后重新 start：新一轮真正拉起而非原样递回 failed（终审 M1）", async () => {
        // devbridge.ts 头注释承诺「failed 即终态，需用户排障后再次手动 start」——
        // 旧码幂等早退会把 failed 原样递回，重拉承诺失效；锁定 failed 态重按 start
        // 必须 stop 复位 → 重新拉起（再次 ensure/spawn host）且状态离开 failed
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api, { readyTimeoutMs: 300 });
        hostPayload = FAKE_OUTPUT.split("Ready")[0]; // 有 URL 无 Ready → 超时进 failed 终态

        const pending = devbridgeProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        const first = await pending;
        expect(first.status).toBe("failed");
        expect(first.error).toContain("未就绪");
        expect(hostSpawns()).toHaveLength(1);

        // 排障完成（host 恢复输出 Ready）后再次手动 start
        hostPayload = null; // 恢复完整回放（URL + Ready）
        const second = await devbridgeProvider.start();
        expect(second.status).toBe("ready"); // 状态离开 failed
        expect(second.url).toBe(FIXTURE_URL);
        expect(hostSpawns()).toHaveLength(2); // 新一轮真正再次 spawn host
        expect(callsOf(api.calls, "GET", "/tunnels")).toHaveLength(2); // ensure 隧道也重跑
    });

    it("version 探测期间 stop：探测 resolve 后本轮静默放弃，不起轮不吞停止意图（终审 M2）", async () => {
        // start 前置的 version 探测是真 spawn（默认 5s 超时），await 窗口内用户 stop——
        // 旧码探测后会拿探测前读的旧配置 desired=true 起轮，静默复活停止意图。
        // 锁定：探测 resolve 后世代号漂移 → 本轮放弃（不 spawn host、不触碰 REST、
        // 推进时钟也不复活）
        const api = makeApiWorld(reuseTunnelRoutes());
        let releaseProbe: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { releaseProbe = resolve; });
        const gatedSpawn = vi.fn((cmd: string, args: string[], opts: Record<string, unknown>) => {
            if (args[0] === "version") {
                const fake = newFakeChild(nextPid++);
                void Promise.resolve().then(() => fake.stdout.emit("data", Buffer.from(versionBehavior.stdout, "utf8")));
                void gate.then(() => fake.emit("close", versionBehavior.code)); // close 挂在门上：探测悬停
                return fake;
            }
            return spawnImpl(cmd, args, opts);
        });
        wireRuntime(api, { spawnImpl: gatedSpawn as unknown as typeof import("node:child_process").spawn });

        const pending = devbridgeProvider.start(); // 悬在 version 探测的 close 上
        await flushMicrotasks();
        expect(api.calls).toHaveLength(0);
        expect(hostSpawns()).toHaveLength(0);

        devbridgeProvider.stop(); // 探测期间用户 stop（最新意图：停）
        releaseProbe(); // 放行探测
        const state = await pending;

        expect(state.status).toBe("idle");
        expect(hostSpawns()).toHaveLength(0); // 不起轮：绝不 spawn host
        expect(api.calls).toHaveLength(0); // 不触碰 REST
        await vi.advanceTimersByTimeAsync(120_000); // desired 保持 false：时钟推进也不复活
        expect(hostSpawns()).toHaveLength(0);
        expect(devbridgeProvider.getState().status).toBe("idle");
        expect(devbridgeProvider.getState().pendingReconnect).toBe(0);
    });

    it("stop 后立即 start：不返回被作废的旧轮 promise，新一轮真正 spawn host（审查 I-1）", async () => {
        // 旧轮悬在 cleanupStaleGuard 的 liveCmdline 探测上（win32 PowerShell 分支可达秒级）。
        // 回归双断言：① stop 后 start 不得命中在途去重返回旧 promise（其 resolve 为 idle，
        // 会吞掉用户请求）；② 旧轮恢复后必须 spawn 前 epoch 复查放弃，不 spawn 不覆盖 guard。
        const api = makeApiWorld(reuseTunnelRoutes());
        writeFileSync(
            guardPath,
            JSON.stringify({ pid: 424242, argv: ["devbridge", "host", "t-live-1", "--api-key", "OLD-KEY"] }),
            "utf8",
        );
        let releaseGate: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const isAlive = vi.fn(() => true);
        const liveCmdline = vi.fn(() => gate.then(() => ["devbridge", "host", "t-live-1", "--api-key", "OLD-KEY"]));
        const kill = vi.fn(async () => undefined);
        wireRuntime(api, { guardDeps: { isAlive, liveCmdline, kill } });
        hostAutoEmit = false;

        const poisoned = devbridgeProvider.start(); // 旧轮：悬在 cleanupStaleGuard
        await flushMicrotasks();
        expect(liveCmdline).toHaveBeenCalledWith(424242); // 旧轮确实挂在探测上
        expect(hostChildren).toHaveLength(0);

        devbridgeProvider.stop(); // 作废旧轮 + 清 startInFlight
        expect(devbridgeProvider.getState().status).toBe("idle");

        releaseGate(); // 放行旧轮
        await flushMicrotasks();
        expect(kill).toHaveBeenCalledWith(424242); // 旧轮探测恢复后完成收尾
        expect(hostChildren).toHaveLength(0); // epoch 失配：旧轮不 spawn、不覆盖 guard

        // 紧随 stop 的 start：必须开全新一轮完整走通（若回归为复用作废轮，这里拿不到新 ready）
        hostAutoEmit = true;
        rmSync(guardPath, { force: true });
        const fresh = await devbridgeProvider.start();
        expect(fresh.status).toBe("ready");
        expect(fresh.url).toBe(FIXTURE_URL);
        expect(hostSpawns()).toHaveLength(1); // 仅新一轮 spawn 了自己的 host
    });

    it("重复 start 幂等：ready 中再次 start 返回当前状态，不重复拉起", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        const first = await devbridgeProvider.start();
        const second = await devbridgeProvider.start();
        expect(second.status).toBe("ready");
        expect(second.url).toBe(FIXTURE_URL);
        expect(hostSpawns()).toHaveLength(1);
        expect(callsOf(api.calls, "POST", "/tunnels/t-live-1/ports")).toHaveLength(1);
    });

    it("续期失败仅记日志：ready 不受影响、不重试", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        api.setRoutes(reuseTunnelRoutes().map((r) => (r.method === "PUT" ? { ...r, status: 401, body: '{"error":{"code":"UNAUTHORIZED","message":"expired key"}}' } : r)));
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        await flushMicrotasks();
        expect(callsOf(api.calls, "PUT", "/tunnels/t-live-1")).toHaveLength(1); // 不重试
        expect(devbridgeProvider.getState().status).toBe("ready");
    });

    it("运行态 REST 错误（list 500）→ resolve 出 failed 态（绝不 reject 带崩路由层）", async () => {
        const api = makeApiWorld([
            { method: "GET", path: "/tunnels", status: 500, body: '{"error":{"code":"INTERNAL","message":"relay down"}}' },
        ]);
        wireRuntime(api);

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("failed");
        expect(state.error).toContain("relay down");
        expect(hostSpawns()).toHaveLength(0);
    });

    it("公网探测全部尝试失败（fetch reject）→ urlVerified=false，ready 不受影响", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        wireRuntime(api);
        // 探测腿（非 API base 前缀）直接 reject；本地计数尝试次数（mockImplementation
        // 顶替后 api.probeCalls 闭包不再累加）
        let probeAttempts = 0;
        (api.fetchImpl as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: RequestInit) => {
            if (typeof url === "string" && !url.startsWith(API_BASE)) {
                probeAttempts += 1;
                throw new TypeError("fetch failed");
            }
            return (makeFetchRouteHandler(reuseTunnelRoutes()))(url, init);
        });

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        // 单次失败不定论：越过全部重试间隔（3 次 × 间隔 2s）后仍全失败才判 false
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        await flushMicrotasks();
        expect(probeAttempts).toBe(URL_PROBE_ATTEMPTS);
        expect(devbridgeProvider.getState().urlVerified).toBe(false);
    });

    it("公网探测瞬态失败 → 重试后成功即 verified（ready 后首探常撞中继边缘冷启动）", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        let probeAttempts = 0;
        wireRuntime(api, {
            fetchImpl: (async (url: string, init?: RequestInit) => {
                if (typeof url === "string" && !url.startsWith(API_BASE)) {
                    probeAttempts += 1;
                    if (probeAttempts < 3) throw new TypeError("fetch failed");
                    return { ok: true, status: 200 } as unknown as Response;
                }
                return api.fetchImpl(url, init);
            }) as unknown as typeof fetch,
        });

        const state = await devbridgeProvider.start();
        expect(state.status).toBe("ready");
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        await flushMicrotasks();
        expect(probeAttempts).toBe(3);
        expect(devbridgeProvider.getState().urlVerified).toBe(true);
    });

    it("公网探测成功后取消 response body 释放连接；stop 后 stale 轮次不再发探测请求", async () => {
        const api = makeApiWorld(reuseTunnelRoutes());
        const cancel = vi.fn(async () => undefined);
        let probeCalls = 0;
        wireRuntime(api, {
            fetchImpl: (async (url: string, init?: RequestInit) => {
                if (typeof url === "string" && !url.startsWith(API_BASE)) {
                    probeCalls += 1;
                    if (probeCalls === 1) throw new TypeError("first attempt transient");
                    return { ok: true, status: 200, body: { cancel } } as unknown as Response;
                }
                return api.fetchImpl(url, init);
            }) as unknown as typeof fetch,
        });

        await devbridgeProvider.start();
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS);
        await flushMicrotasks();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(devbridgeProvider.getState().urlVerified).toBe(true);

        // 重启后首次探测失败进入退避等待，等待期间 stop → stale() 提前退出，不发第二次 fetch
        devbridgeProvider.stop();
        probeCalls = 0;
        await devbridgeProvider.start();
        await flushMicrotasks();
        expect(probeCalls).toBe(1);
        devbridgeProvider.stop();
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        await flushMicrotasks();
        expect(probeCalls).toBe(1);
    });

    it("401 / 403 永久鉴权错误转终态停止重连（不再无限退避刷中继）", async () => {
        for (const status of [401, 403]) {
            const api = makeApiWorld([
                { method: "GET", path: "/tunnels", status, body: `{"error":{"code":"UNAUTHORIZED","message":"bad api key ${status}"}}` },
            ]);
            wireRuntime(api);

            const state = await devbridgeProvider.start();
            expect(state.status).toBe("failed");
            expect(state.pendingReconnect).toBe(0);
            expect(state.error).toContain(`bad api key ${status}`);

            const callsBefore = api.calls.length;
            await vi.advanceTimersByTimeAsync(120_000);
            await flushMicrotasks();
            expect(api.calls.length).toBe(callsBefore);
            devbridgeProvider.stop();
        }
    });
});

/** 探测腿 mock 失败用例的辅助：标准路由回放（不记 calls）。 */
function makeFetchRouteHandler(routes: ApiRoute[]) {
    return async (url: string, init?: RequestInit): Promise<Response> => {
        const path = url.slice(API_BASE.length);
        const method = (init?.method ?? "GET").toUpperCase();
        const hit = routes.find((r) => r.method === method && r.path === path);
        if (!hit) return { ok: false, status: 599, statusText: "no-route", json: async () => ({}), text: async () => "" } as unknown as Response;
        const status = hit.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            statusText: "",
            json: async () => JSON.parse(hit.body ?? "null"),
            text: async () => hit.body ?? "",
        } as unknown as Response;
    };
}
