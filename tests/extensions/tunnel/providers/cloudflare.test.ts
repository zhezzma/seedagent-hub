// tests/extensions/tunnel/providers/cloudflare.test.ts
// Cloudflare provider 状态机单测：子进程全 mock（spawnImpl 回放「Registered tunnel
// connection」/ quick 盒子输出 / 静默多态；会话裁定：全 mock，不真起进程、不真联网）。
// 模式二分（主人精化裁定）：token 与 publicUrl **两全** = token 模式（现状逻辑）；其余
// （任一留空，含只填 publicUrl 不填 token）一律 quick 模式（零配置，随机 trycloudflare.com 域名）。
// 覆盖任务书 Review Focus #1（token 轮换后 stale guard 仍命中）、ready 判定（stdout/
// stderr 双流；quick 双条件：域名+Registered 行）、URL 唯一来源（token=配置 publicUrl、
// quick=输出解析绝不自拼）、ready 超时 failed + 日志尾、进程退出退避重连、「failed to
// connect」不立即 failed、stale guard 清理、token 不入日志/状态。
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@seedagent/sdk";
import { configureTunnelRuntime } from "@/extensions/tunnel/runtime.js";

const store: { config: Record<string, unknown> } = { config: {} };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function installTunnelCtx() {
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
}
installTunnelCtx();

// killProcessTree 换 mock（其余 process-guard 导出保留真实实现）：不真发信号/不真 spawn taskkill
vi.mock("@/extensions/tunnel/process-guard.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/tunnel/process-guard.js")>();
    return { ...actual, killProcessTree: vi.fn(async () => undefined) };
});

import { cloudflareProvider, setCloudflareRuntimeForTests } from "@/extensions/tunnel/providers/cloudflare.js";
import { URL_PROBE_ATTEMPTS, URL_PROBE_RETRY_DELAY_MS } from "@/extensions/tunnel/providers/cloudflare.js";
import { killProcessTree, readGuardFile } from "@/extensions/tunnel/process-guard.js";
import type { CloudflareProviderConfig } from "@/extensions/tunnel/config.js";
import type { CloudflareRuntimeDeps } from "@/extensions/tunnel/providers/cloudflare.js";

// ─── 环境与夹具 ───────────────────────────────────────────────────────────

const TOKEN = "TEST-TOKEN";
const PUBLIC_URL = "https://cf.example.com";
const HOME_PORT = 18789;

const FULL_CONFIG: CloudflareProviderConfig = { token: TOKEN, publicUrl: PUBLIC_URL, autostart: false };

function seedCloudflareConfig(partial: Partial<CloudflareProviderConfig> = {}): void {
    store.config["tunnel"] = { providers: { cloudflare: { ...FULL_CONFIG, ...partial } } };
}

/** 冲刷微任务链（probe/fetch mock 的 resolve 都在微任务里；fake timers 不劫持微任务）。 */
async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
}

// ─── quick 模式夹具（publicUrl 留空）────────────────────────────────────────

const QUICK_URL = "https://rand-quick-tunnel.trycloudflare.com";
/** quick 模式盒子输出夹具：含 ANSI 色码与 +---+ 边框线，URL 在框内（解析前必须先剥 ANSI）。 */
const QUICK_BOX_OUTPUT = [
    "\x1b[1m+-------------------------------------------------------------+\x1b[0m",
    "\x1b[1m|  Your quick Tunnel has been created! Visit it at:           |\x1b[0m",
    `\x1b[1m|  ${QUICK_URL}             |\x1b[0m`,
    "\x1b[1m+-------------------------------------------------------------+\x1b[0m",
    "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0",
    "",
].join("\n");

/** token 模式的 run 子命令 spawn 计数（quick 模式用 --url 过滤，两个互不混入）。 */
function runSpawnCount(): number {
    return spawnLog.filter((c) => c.args[0] === "tunnel").length;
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

let nextPid = 51000;
/** --version 探测行为；code 非 0 = 探测失败（不影响 installed：bin 文件在即已装）。 */
let versionBehavior: { stdout: string; code: number };
/** run 子命令回放字节；null = 静默（ready 超时用例）。 */
let runPayload: string | null;
/** 回放目标流。 */
let runStream: "stdout" | "stderr";
/** spawn 后是否自动回放输出（手动时序用例关掉）。 */
let runAutoEmit = true;

const spawnLog: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
const runChildren: FakeChild[] = [];

const spawnImpl = vi.fn((cmd: string, args: string[], opts: Record<string, unknown>) => {
    spawnLog.push({ cmd, args, opts });
    const fake = newFakeChild(nextPid++);
    if (args[0] === "--version") {
        Promise.resolve().then(() => {
            fake.stdout.emit("data", Buffer.from(versionBehavior.stdout, "utf8"));
            fake.emit("close", versionBehavior.code);
        });
    } else if (args[0] === "tunnel" || args[0] === "--url") {
        // "tunnel" = token 模式 run 子命令；"--url" = quick 模式（无 run 子命令）
        runChildren.push(fake);
        Promise.resolve().then(() => {
            if (!runAutoEmit) return;
            const payload = runPayload ?? "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0\n";
            (fake[runStream] as EventEmitter).emit("data", Buffer.from(payload, "utf8"));
        });
    }
    return fake;
});

/** 注入 runtime deps（多数用例共用；extra 透传其余依赖）。 */
function wireRuntime(extra: Partial<CloudflareRuntimeDeps> = {}, opts: { installed?: boolean } = {}): void {
    setCloudflareRuntimeForTests({
        spawnImpl: spawnImpl as unknown as typeof import("node:child_process").spawn,
        fetchImpl: vi.fn(async () => ({ ok: true, status: 200, statusText: "" }) as unknown as Response),
        guardPath,
        installDir: opts.installed === false ? emptyInstallDir : installDir,
        ...extra,
    });
}

// 环境隔离：resolveLocalServerPort 优先读 process.env.PORT（与 ssh/devbridge.test 同理）
let guardDir: string;
let guardPath: string;
let installDir: string;
let emptyInstallDir: string;
let binPath: string;
const savedPortEnv = process.env.PORT;
beforeAll(() => {
    delete process.env.PORT;
    guardDir = mkdtempSync(join(tmpdir(), "cf-guard-"));
    guardPath = join(guardDir, "cloudflared.guard.json");
    installDir = mkdtempSync(join(tmpdir(), "cf-install-"));
    mkdirSync(join(installDir, "bin"), { recursive: true });
    // 与 cloudflaredBinaryPath 的平台探测契约一致：两个平台文件名都落位（部分用例注入
    // platform:"linux" 测 win32 分支，探测的是无 .exe 的名字），binPath 取当前平台名
    writeFileSync(join(installDir, "bin", "cloudflared"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(installDir, "bin", "cloudflared.exe"), "#!/bin/sh\nexit 0\n");
    binPath = join(installDir, "bin", process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
    emptyInstallDir = mkdtempSync(join(tmpdir(), "cf-empty-"));
});
afterAll(() => {
    if (savedPortEnv !== undefined) process.env.PORT = savedPortEnv;
    rmSync(guardDir, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
    rmSync(emptyInstallDir, { recursive: true, force: true });
});

describe("cloudflareProvider", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        seedCloudflareConfig();
        versionBehavior = { stdout: "cloudflared version 2026.1.0 (built 2026-01-01)\n", code: 0 };
        runPayload = null;
        runStream = "stdout";
        runAutoEmit = true;
        spawnLog.length = 0;
        runChildren.length = 0;
        vi.clearAllMocks();
        cloudflareProvider.stop();
        try {
            rmSync(guardPath, { force: true });
        } catch {
            /* ignore */
        }
        setCloudflareRuntimeForTests(null);
    });

    afterEach(() => {
        cloudflareProvider.stop();
        setCloudflareRuntimeForTests(null);
        vi.useRealTimers();
    });

    // ─── isConfigured / 模式走向（主人精化裁定：恒可启动；走向靠 spawn argv 区分）───

    it("isConfigured 矩阵：两全/仅 token/仅 publicUrl/全空全 → true（quick 零配置可用，恒可启动）", () => {
        seedCloudflareConfig();
        expect(cloudflareProvider.isConfigured()).toBe(true); // 两全：token 模式
        seedCloudflareConfig({ token: "" });
        expect(cloudflareProvider.isConfigured()).toBe(true); // 仅 publicUrl：走 quick
        seedCloudflareConfig({ token: "   " });
        expect(cloudflareProvider.isConfigured()).toBe(true); // 纯空白 token：走 quick
        seedCloudflareConfig({ token: "", publicUrl: "" });
        expect(cloudflareProvider.isConfigured()).toBe(true); // 全空：quick 零配置可用
        seedCloudflareConfig({ publicUrl: "" });
        expect(cloudflareProvider.isConfigured()).toBe(true); // 仅 token：走 quick（token 不参与）
    });

    it("仅 publicUrl 不填 token → quick 模式：spawn 无 --token/tunnel run，URL 为输出解析随机域名", async () => {
        seedCloudflareConfig({ token: "" }); // 主人精化规则：不再 reject，直接走随机
        wireRuntime();
        runPayload = QUICK_BOX_OUTPUT;
        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        expect(state.url).toBe(QUICK_URL);
        expect(spawnLog.filter((c) => c.args[0] === "--url")).toHaveLength(1); // 仅 quick run 子进程（另有 --version 探测）
        const quickSpawn = spawnLog.find((c) => c.args[0] === "--url")!;
        expect(quickSpawn.args).not.toContain("--token");
        expect(quickSpawn.args).toContain("--url");
    });

    it("仅 token（publicUrl 留空）→ quick 模式：spawn argv 无 --token，URL 为随机域名（模式走向断言）", async () => {
        seedCloudflareConfig({ publicUrl: "" });
        wireRuntime();
        runPayload = QUICK_BOX_OUTPUT;
        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        expect(state.url).toBe(QUICK_URL);
        expect(spawnLog.filter((c) => c.args[0] === "--url")).toHaveLength(1); // 仅 quick run 子进程（另有 --version 探测）
        const quickSpawn = spawnLog.find((c) => c.args[0] === "--url")!;
        expect(quickSpawn.args).not.toContain("--token");
        expect(quickSpawn.args).toContain("--url");
    });

    it("cloudflared 未安装 → reject 带安装指引，不 spawn（token 模式）", async () => {
        wireRuntime({}, { installed: false });
        await expect(cloudflareProvider.start()).rejects.toThrow(/未安装/);
        expect(cloudflareProvider.getState().status).toBe("idle");
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(0);
    });

    it("cloudflared 未安装（quick 模式全空配置）→ 同样 reject：quick 仅依赖 cloudflared 探测", async () => {
        seedCloudflareConfig({ token: "", publicUrl: "" });
        wireRuntime({}, { installed: false });
        await expect(cloudflareProvider.start()).rejects.toThrow(/未安装/);
        expect(cloudflareProvider.getState().status).toBe("idle");
        expect(spawnLog).toHaveLength(0);
    });

    // ─── 正常启动：ready 判定 / URL 来源 / spawn 形状 / guard 快照 ──────────

    it("正常 start → ready：URL 取配置 publicUrl（非输出解析）、spawn 形状、guard 快照、探测可达", async () => {
        wireRuntime();
        // 输出故意不含公网域名：锁定 URL 唯一来源是 publicUrl 配置
        runPayload = "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0\n";

        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        expect(state.url).toBe(PUBLIC_URL);
        expect(state.error).toBeNull();
        expect(state.lastReadyAt).not.toBeNull();
        expect(state.pendingReconnect).toBe(0);

        // spawn 形状：cloudflared tunnel run --token <T>，windowsHide
        const runSpawns = spawnLog.filter((c) => c.args[0] === "tunnel");
        expect(runSpawns).toHaveLength(1);
        expect(runSpawns[0]!.args).toEqual(["tunnel", "run", "--token", TOKEN, "--protocol", "http2"]);
        expect(runSpawns[0]!.cmd).toBe(binPath);
        expect(runSpawns[0]!.opts).toMatchObject({ windowsHide: true });

        // guard 快照：pid + 脱敏后的 spawn argv（绝不明文写 token）
        const guard = readGuardFile(guardPath);
        expect(guard).toEqual({ pid: runChildren[0]!.pid, argv: [binPath, "tunnel", "run", "--token", "<redacted>", "--protocol", "http2"] });

        // 公网探测：HTTPS GET publicUrl，连通即 true
        await flushMicrotasks();
        expect(cloudflareProvider.getState().urlVerified).toBe(true);

        // token 绝不写日志（只进 argv 与 guard 快照）
        const logged = [...(logger.info as ReturnType<typeof vi.fn>).mock.calls, ...(logger.warn as ReturnType<typeof vi.fn>).mock.calls]
            .map((args) => args.join(" "))
            .join("\n");
        expect(logged).not.toContain(TOKEN);
    });

    it("ready 判定走 stderr 双流：标记只出现在 stderr 也能 ready", async () => {
        wireRuntime();
        runStream = "stderr";

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("ready");
        expect(state.url).toBe(PUBLIC_URL);
    });

    it("token 轮换后 stale guard 清理仍命中（fake 存活进程；任务书 Review Focus #1）", async () => {
        // 上一实例用旧 token 拉起的 cloudflared 仍存活：guard 快照记录旧 argv
        writeFileSync(
            guardPath,
            JSON.stringify({ pid: 424242, argv: [binPath, "tunnel", "run", "--token", "OLD-TOKEN"] }),
            "utf8",
        );
        const kill = vi.fn(async () => undefined);
        const liveCmdline = vi.fn(async () => [binPath, "tunnel", "run", "--token", TOKEN]);
        const isAlive = vi.fn(() => true);
        wireRuntime({ guardDeps: { isAlive, liveCmdline, kill } });
        seedCloudflareConfig({ token: TOKEN }); // 新 token

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("ready");
        // pid 活 + 形状匹配（--token 值归一化容忍轮换）→ kill 命中
        expect(isAlive).toHaveBeenCalledWith(424242);
        expect(liveCmdline).toHaveBeenCalledWith(424242);
        expect(kill).toHaveBeenCalledWith(424242);
        // 旧守卫清掉后写入新进程快照（token 已脱敏）
        const guard = readGuardFile(guardPath);
        expect(guard).toEqual({ pid: runChildren[0]!.pid, argv: [binPath, "tunnel", "run", "--token", "<redacted>", "--protocol", "http2"] });
    });

    // ─── quick 模式（publicUrl 留空）：零配置随机 trycloudflare.com 域名 ─────

    it("quick：spawn 形状（无 token、--url 指向 localhost:serverPort）、盒子输出 URL 解析（含 ANSI/边框线）、guard 快照", async () => {
        seedCloudflareConfig({ token: "", publicUrl: "" });
        const fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: "" }) as unknown as Response);
        wireRuntime({ fetchImpl: fetchMock });
        runPayload = QUICK_BOX_OUTPUT;

        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        // url = 解析出的随机域名（绝不自拼）
        expect(state.url).toBe(QUICK_URL);

        const quickSpawns = spawnLog.filter((c) => c.args[0] === "--url");
        expect(quickSpawns).toHaveLength(1);
        // 不用 run 子命令（run 需要隧道名）、无 --token；端口 = 内嵌服务端（config mock server.port 18789）
        expect(quickSpawns[0]!.args).toEqual(["--url", "http://localhost:18789", "--protocol", "http2"]);
        expect(quickSpawns[0]!.cmd).toBe(binPath);
        expect(quickSpawns[0]!.opts).toMatchObject({ windowsHide: true });
        expect(JSON.stringify(quickSpawns[0]!.args)).not.toContain("--token");
        expect(runSpawnCount()).toBe(0); // token 模式形状零混入

        // guard 快照以实际 spawn argv 写死（quick 形状无 token，matchesShape 零改动兼容）
        const guard = readGuardFile(guardPath);
        expect(guard).toEqual({ pid: runChildren[0]!.pid, argv: [binPath, "--url", "http://localhost:18789", "--protocol", "http2"] });

        // 公网探测打在解析出的随机域名上
        await flushMicrotasks();
        expect(cloudflareProvider.getState().urlVerified).toBe(true);
        expect(fetchMock).toHaveBeenCalledWith(QUICK_URL, expect.anything());
    });

    it("quick：Registered 行先到但 URL 未解析 → 不 ready，URL 到达后才就绪（双条件缺一不 ready）", async () => {
        seedCloudflareConfig({ token: "", publicUrl: "" });
        wireRuntime();
        runAutoEmit = false;
        const pending = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1);

        runChildren[0]!.stdout.emit("data", Buffer.from("2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0\n", "utf8"));
        await flushMicrotasks();
        expect(cloudflareProvider.getState().status).toBe("connecting"); // 域名未解析：不 ready

        runChildren[0]!.stdout.emit("data", Buffer.from(QUICK_BOX_OUTPUT, "utf8"));
        const state = await pending;
        expect(state.status).toBe("ready");
        expect(state.url).toBe(QUICK_URL);
    });

    it("quick：只有 Registered 行（域名始终未解析）→ 既有超时终态路径，错误文案含双条件提示", async () => {
        seedCloudflareConfig({ token: "", publicUrl: "" });
        wireRuntime({ readyTimeoutMs: 300 });
        runPayload = "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0\n"; // 无域名

        const pending = cloudflareProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        const state = await pending;

        expect(state.status).toBe("failed");
        expect(state.error).toContain("未就绪");
        expect(state.error).toContain("trycloudflare"); // quick：域名缺失也是超时原因
        expect(state.url).toBeNull();
        expect(runChildren[0]!.kill).toHaveBeenCalled();
    });

    it("quick：ready 后进程退出 → 退避重连带新随机域名（重启换域名属预期）", async () => {
        seedCloudflareConfig({ token: "", publicUrl: "" });
        wireRuntime();
        runPayload = QUICK_BOX_OUTPUT;
        const first = await cloudflareProvider.start();
        expect(first.url).toBe(QUICK_URL);

        runChildren[0]!.emit("close", 1);
        // 重连 = 同命令重跑：换一个随机域名回放（域名变化属预期，状态机零特殊处理）
        runPayload = QUICK_BOX_OUTPUT.replace("rand-quick-tunnel", "renewed-quick");
        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();

        expect(cloudflareProvider.getState().status).toBe("ready");
        expect(cloudflareProvider.getState().url).toBe("https://renewed-quick.trycloudflare.com");
        expect(spawnLog.filter((c) => c.args[0] === "--url")).toHaveLength(2);
    });

    it("模式切换：运行中清空 publicUrl → sameConfig 失配停旧起新换 quick 模式（无需额外模式字段）", async () => {
        wireRuntime();
        await cloudflareProvider.start();
        const oldChild = runChildren[0]!;
        expect(runSpawnCount()).toBe(1);

        seedCloudflareConfig({ token: "", publicUrl: "" });
        runPayload = QUICK_BOX_OUTPUT;
        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        expect(state.url).toBe(QUICK_URL);
        expect(oldChild.kill).toHaveBeenCalled(); // 旧 token 模式子进程被收尸
        expect(spawnLog.filter((c) => c.args[0] === "--url")).toHaveLength(1); // 新 quick 子进程
    });

    it("模式切换双向：两全运行中删 token → quick；quick 运行中补齐两全 → token（sameConfig 路径）", async () => {
        wireRuntime();
        await cloudflareProvider.start();
        const tokenChild = runChildren[0]!;
        expect(runSpawnCount()).toBe(1);

        // 两全 → 仅 publicUrl（删 token）：sameConfig 失配 → 停旧起新换 quick
        seedCloudflareConfig({ token: "" });
        runPayload = QUICK_BOX_OUTPUT;
        const quickState = await cloudflareProvider.start();
        expect(quickState.status).toBe("ready");
        expect(quickState.url).toBe(QUICK_URL);
        expect(tokenChild.kill).toHaveBeenCalled();
        expect(spawnLog.filter((c) => c.args[0] === "--url")).toHaveLength(1);

        // 仅 publicUrl → 两全（补齐 token）：sameConfig 失配 → 停旧起新换 token
        seedCloudflareConfig();
        const quickChild = runChildren[runChildren.length - 1]!;
        const tokenState = await cloudflareProvider.start();
        expect(tokenState.status).toBe("ready");
        expect(tokenState.url).toBe(PUBLIC_URL);
        expect(quickChild.kill).toHaveBeenCalled();
        expect(runSpawnCount()).toBe(2); // 新 token 模式子进程
    });

    // ─── 「failed to connect」不立即 failed（cloudflared 自重试，主人裁定）──

    it("连接报错行（failed to connect）只进日志：状态保持 connecting，随后 ready 正常落地", async () => {
        wireRuntime();
        runAutoEmit = false;
        const pending = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1);

        runChildren[0]!.stderr.emit("data", Buffer.from("2026-01-01T00:00:00Z ERR failed to connect to origin\n", "utf8"));
        await flushMicrotasks();
        // 不立即 failed：cloudflared 会自重试
        expect(cloudflareProvider.getState().status).toBe("connecting");
        expect(cloudflareProvider.getState().error).toBeNull();

        runChildren[0]!.stdout.emit("data", Buffer.from("2026-01-01T00:00:01Z INF Registered tunnel connection connIndex=0\n", "utf8"));
        const state = await pending;
        expect(state.status).toBe("ready");
        expect(state.url).toBe(PUBLIC_URL);
    });

    it("1 次报错后紧跟 10 条正常输出仅触发 1 次 logger.warn 且输出真实报错行（无日志洪泛）", async () => {
        wireRuntime();
        runAutoEmit = false;
        const pending = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1);

        const errLine = "2026-01-01T00:00:00Z ERR failed to connect to origin";
        runChildren[0]!.stderr.emit("data", Buffer.from(`${errLine}\n`, "utf8"));
        for (let i = 1; i <= 10; i += 1) {
            runChildren[0]!.stderr.emit("data", Buffer.from(`2026-01-01T00:00:0${i}Z INF heartbeat ok #${i}\n`, "utf8"));
        }
        runChildren[0]!.stdout.emit("data", Buffer.from("2026-01-01T00:00:11Z INF Registered tunnel connection connIndex=0\n", "utf8"));
        const state = await pending;
        expect(state.status).toBe("ready");

        // ready 后继续收到正常输出也不得再次触发报错 warn
        for (let i = 11; i <= 15; i += 1) {
            runChildren[0]!.stderr.emit("data", Buffer.from(`2026-01-01T00:00:${i}Z INF post-ready ok #${i}\n`, "utf8"));
        }

        const retryWarns = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
            .map((args) => args.join(" "))
            .filter((msg) => msg.includes("连接报错"));
        expect(retryWarns).toHaveLength(1);
        expect(retryWarns[0]).toContain(errLine);
        expect(retryWarns[0]).not.toContain("heartbeat ok");
    });

    it("跨 chunk 拆分的报错行（含 ANSI 色码）仍能正确触发 1 次 logger.warn", async () => {
        wireRuntime();
        runAutoEmit = false;
        const pending = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1);

        runChildren[0]!.stderr.emit("data", Buffer.from("\x1b[31m2026-01-01T00:00:00Z ERR failed to ", "utf8"));
        runChildren[0]!.stderr.emit("data", Buffer.from("connect to edge\x1b[0m\n", "utf8"));
        runChildren[0]!.stderr.emit("data", Buffer.from("2026-01-01T00:00:01Z INF normal follow-up\n", "utf8"));
        runChildren[0]!.stdout.emit("data", Buffer.from("2026-01-01T00:00:02Z INF Registered tunnel connection connIndex=0\n", "utf8"));
        const state = await pending;
        expect(state.status).toBe("ready");

        const retryWarns = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
            .map((args) => args.join(" "))
            .filter((msg) => msg.includes("连接报错"));
        expect(retryWarns).toHaveLength(1);
        expect(retryWarns[0]).toContain("2026-01-01T00:00:00Z ERR failed to connect to edge");
        expect(retryWarns[0]).not.toContain("\x1b[");
    });

    // ─── ready 超时：failed + 日志尾，终态不重连 ─────────────────────────

    it("ready 超时（注入 300ms，静默输出）→ failed + 日志尾，kill 子进程并删 guard；不再自动重连", async () => {
        wireRuntime({ readyTimeoutMs: 300 });
        runPayload = "2026-01-01T00:00:00Z INF Initiating connection\n"; // 有输出无 ready 标记

        const pending = cloudflareProvider.start();
        // provider 的 300ms 超时定时器走 fake clock：必须推进才能触发
        await vi.advanceTimersByTimeAsync(300);
        const state = await pending;

        expect(state.status).toBe("failed");
        expect(state.error).toContain("未就绪");
        expect(state.error).toContain("Registered tunnel connection"); // 日志尾里没有，错误文案有
        expect(state.error).toContain("Initiating connection"); // 日志尾携带可观测输出
        expect(state.url).toBeNull();
        // 超时路径必须终止卡死的子进程
        expect(runChildren[0]!.kill).toHaveBeenCalled();
        expect(existsSync(guardPath)).toBe(false);
        // ready 超时不进退避重连（紧循环重启无意义）：推进 2 分钟无第二轮
        await vi.advanceTimersByTimeAsync(120_000);
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(1);
        expect(cloudflareProvider.getState().status).toBe("failed");
        expect(cloudflareProvider.getState().pendingReconnect).toBe(0);
    });

    it("ready 超时后 SIGTERM 未生效（无 close）→ 延迟升级 killProcessTree 兜底（审查 I-2）", async () => {
        // 超时的前提恰是 cloudflared 卡死：SIGTERM 可能不生效，只 kill 不补杀会留孤儿
        //（仍持 token，公网侧继续进流量）而 guard 已删无从收尸。锁定：超时路径先 SIGTERM，
        // 升级延迟窗口后仍未退出则 killProcessTree 兜底，与 stop 路径强度对齐。
        wireRuntime({ readyTimeoutMs: 300, platform: "linux" });
        runAutoEmit = false; // 静默：必超时
        const pending = cloudflareProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        const state = await pending;

        expect(state.status).toBe("failed");
        expect(runChildren[0]!.kill).toHaveBeenCalled(); // SIGTERM 已发
        expect(vi.mocked(killProcessTree)).not.toHaveBeenCalled(); // 升级前不动进程树

        await vi.advanceTimersByTimeAsync(2_000); // 越过升级延迟窗口
        expect(vi.mocked(killProcessTree)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(killProcessTree)).toHaveBeenCalledWith(runChildren[0]!.pid, { platform: "linux" });
    });

    it("ready 超时后 SIGTERM 生效（close 已到达）→ 不再升级补杀（审查 I-2）", async () => {
        wireRuntime({ readyTimeoutMs: 300, platform: "linux" });
        runAutoEmit = false;
        const pending = cloudflareProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        await pending;

        runChildren[0]!.emit("close", null); // SIGTERM 生效，进程退出
        await vi.advanceTimersByTimeAsync(5_000);
        expect(vi.mocked(killProcessTree)).not.toHaveBeenCalled(); // 已死 pid 不补杀
        expect(cloudflareProvider.getState().status).toBe("failed");
    });

    // ─── 进程退出：退避重连（ready 前/后均走，与 ssh/devbridge 对齐）────────

    it("ready 后进程退出（close 非零）→ failed + 指数退避重连，到点重启并再次 ready", async () => {
        wireRuntime();

        const first = await cloudflareProvider.start();
        expect(first.status).toBe("ready");
        const firstChild = runChildren[0]!;

        firstChild.emit("close", 1);
        let state = cloudflareProvider.getState();
        expect(state.status).toBe("failed");
        expect(state.url).toBeNull();
        expect(state.pendingReconnect).toBe(1);

        // 1s 退避未到不重启
        await vi.advanceTimersByTimeAsync(999);
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();

        state = cloudflareProvider.getState();
        expect(state.status).toBe("ready");
        expect(state.url).toBe(PUBLIC_URL);
        expect(state.pendingReconnect).toBe(0);
        // 重启后 guard 更新为新子进程快照（token 已脱敏）
        expect(readGuardFile(guardPath)).toEqual({
            pid: runChildren[1]!.pid,
            argv: [binPath, "tunnel", "run", "--token", "<redacted>", "--protocol", "http2"],
        });
    });

    it("ready 前进程退出（close 非零）→ failed + 退避重连（任务书：只有进程退出才重连）", async () => {
        wireRuntime();
        runAutoEmit = false; // 挂起：spawn 后不出料
        const pending = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1);

        runChildren[0]!.emit("close", 3);
        await pending;

        expect(cloudflareProvider.getState().status).toBe("failed");
        expect(cloudflareProvider.getState().error).toContain("提前退出");
        expect(cloudflareProvider.getState().pendingReconnect).toBe(1);

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(2);
    });

    // ─── stop / 幂等 / 配置轮换 ──────────────────────────────────────────

    it("stop：kill 子进程 + 删 guard 文件 → idle，此后不再重连", async () => {
        wireRuntime();
        await cloudflareProvider.start();
        expect(existsSync(guardPath)).toBe(true);

        const state = cloudflareProvider.stop();
        expect(state.status).toBe("idle");
        expect(state.url).toBeNull();
        expect(runChildren[0]!.kill).toHaveBeenCalled();
        expect(existsSync(guardPath)).toBe(false);

        await vi.advanceTimersByTimeAsync(120_000);
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(1);
    });

    it("stop 后立即 start：不返回被作废的旧轮 promise，新一轮真正 spawn 自己的子进程（审查 I-1）", async () => {
        // 旧轮悬在 cleanupStaleGuard 的 liveCmdline 探测上（win32 PowerShell 分支可达秒级）。
        // 回归双断言：① stop 后 start 不得命中在途去重返回旧 promise（其 resolve 为 idle，
        // 会吞掉用户请求）；② 旧轮恢复后必须 spawn 前 epoch 复查放弃，不 spawn 不覆盖 guard。
        writeFileSync(
            guardPath,
            JSON.stringify({ pid: 424242, argv: [binPath, "tunnel", "run", "--token", "OLD-TOKEN"] }),
            "utf8",
        );
        let releaseGate: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const isAlive = vi.fn(() => true);
        const liveCmdline = vi.fn(() => gate.then(() => [binPath, "tunnel", "run", "--token", "OLD-TOKEN"]));
        const kill = vi.fn(async () => undefined);
        wireRuntime({ guardDeps: { isAlive, liveCmdline, kill } });
        runAutoEmit = false;

        const poisoned = cloudflareProvider.start(); // 旧轮：悬在 cleanupStaleGuard
        await flushMicrotasks();
        expect(liveCmdline).toHaveBeenCalledWith(424242); // 旧轮确实挂在探测上
        expect(runChildren).toHaveLength(0);

        cloudflareProvider.stop(); // 作废旧轮 + 清 startInFlight
        expect(cloudflareProvider.getState().status).toBe("idle");

        releaseGate(); // 放行旧轮
        await flushMicrotasks();
        expect(kill).toHaveBeenCalledWith(424242); // 旧轮探测恢复后完成收尾
        expect(runChildren).toHaveLength(0); // epoch 失配：旧轮不 spawn、不覆盖 guard

        // 紧随 stop 的 start：必须开全新一轮（若回归为复用作废轮，这里拿到 idle）
        wireRuntime(); // 恢复默认 guard deps
        rmSync(guardPath, { force: true });
        const fresh = cloudflareProvider.start();
        await flushMicrotasks();
        expect(runChildren).toHaveLength(1); // 新一轮真正 spawn 了自己的子进程
        runChildren[0]!.stdout.emit("data", Buffer.from("2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0\n", "utf8"));
        const state = await fresh;
        expect(state.status).toBe("ready");
        expect(state.url).toBe(PUBLIC_URL);
    });

    it("failed 终态后重新 start：新一轮真正拉起而非原样递回 failed（终审 M1）", async () => {
        // cloudflare.ts 注释承诺 ready 超时为终态、「需用户排障后再次手动 start」——
        // 旧码幂等早退会把 failed 原样递回，重拉承诺失效；锁定 failed 态重按 start
        // 必须 stop 复位 → 重新拉起（再次 spawn cloudflared）且状态离开 failed
        wireRuntime({ readyTimeoutMs: 300 });
        runAutoEmit = false; // 静默 → ready 超时进 failed 终态
        const pending = cloudflareProvider.start();
        await vi.advanceTimersByTimeAsync(300);
        const first = await pending;
        expect(first.status).toBe("failed");
        expect(first.error).toContain("未就绪");
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(1);

        // 排障完成（cloudflared 恢复输出 Registered 行）后再次手动 start
        runAutoEmit = true;
        const second = await cloudflareProvider.start();
        expect(second.status).toBe("ready"); // 状态离开 failed
        expect(second.url).toBe(PUBLIC_URL);
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(2); // 新一轮真正再次 spawn
    });

    it("version 探测期间 stop：探测 resolve 后本轮静默放弃，不起轮不吞停止意图（终审 M2）", async () => {
        // start 前置的 --version 探测是真 spawn（默认 5s 超时），await 窗口内用户 stop——
        // 旧码探测后会拿探测前读的旧配置 desired=true 起轮，静默复活停止意图。
        // 锁定：探测 resolve 后世代号漂移 → 本轮放弃（不 spawn cloudflared、推进时钟也不复活）
        let releaseProbe: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { releaseProbe = resolve; });
        const gatedSpawn = vi.fn((cmd: string, args: string[], opts: Record<string, unknown>) => {
            if (args[0] === "--version") {
                const fake = newFakeChild(nextPid++);
                void Promise.resolve().then(() => fake.stdout.emit("data", Buffer.from(versionBehavior.stdout, "utf8")));
                void gate.then(() => fake.emit("close", versionBehavior.code)); // close 挂在门上：探测悬停
                return fake;
            }
            return spawnImpl(cmd, args, opts);
        });
        wireRuntime({ spawnImpl: gatedSpawn as unknown as CloudflareRuntimeDeps["spawnImpl"] });

        const pending = cloudflareProvider.start(); // 悬在 --version 探测的 close 上
        await flushMicrotasks();
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(0);

        cloudflareProvider.stop(); // 探测期间用户 stop（最新意图：停）
        releaseProbe(); // 放行探测
        const state = await pending;

        expect(state.status).toBe("idle");
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(0); // 不起轮
        await vi.advanceTimersByTimeAsync(120_000); // desired 保持 false：时钟推进也不复活
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(0);
        expect(cloudflareProvider.getState().status).toBe("idle");
        expect(cloudflareProvider.getState().pendingReconnect).toBe(0);
    });

    it("重复 start 幂等：ready 中再次 start 返回当前状态，不重复拉起", async () => {
        wireRuntime();
        const first = await cloudflareProvider.start();
        const second = await cloudflareProvider.start();
        expect(second.status).toBe("ready");
        expect(second.url).toBe(PUBLIC_URL);
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(1);
        expect(first.url).toBe(second.url);
    });

    it("publicUrl 轮换（运行中改配置）→ 停旧起新：旧子进程被收尸，新 URL 生效", async () => {
        wireRuntime();
        await cloudflareProvider.start();
        const oldChild = runChildren[0]!;

        seedCloudflareConfig({ publicUrl: "https://renamed.example.com" });
        const state = await cloudflareProvider.start();

        expect(state.status).toBe("ready");
        expect(state.url).toBe("https://renamed.example.com");
        expect(oldChild.kill).toHaveBeenCalled();
        expect(spawnLog.filter((c) => c.args[0] === "tunnel")).toHaveLength(2);
    });

    // ─── 公网探测 ────────────────────────────────────────────────────────

    it("公网探测：首探失败重试成功 → urlVerified=true（ready 后首探撞瞬断不单次定论）", async () => {
        let probeAttempts = 0;
        wireRuntime({
            fetchImpl: vi.fn(async () => {
                probeAttempts += 1;
                if (probeAttempts < URL_PROBE_ATTEMPTS) throw new TypeError("fetch failed");
                return { ok: true, status: 200, statusText: "" } as unknown as Response;
            }) as unknown as typeof fetch,
        });

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("ready");
        // 前 URL_PROBE_ATTEMPTS-1 次失败：未到终态，urlVerified 保持 null（不单次定论）
        await flushMicrotasks();
        expect(cloudflareProvider.getState().urlVerified).toBeNull();
        // 推进重试间隔：末次成功 → verified
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        expect(probeAttempts).toBe(URL_PROBE_ATTEMPTS);
        expect(cloudflareProvider.getState().urlVerified).toBe(true);
    });

    it("公网探测全部尝试失败（fetch reject）→ urlVerified=false，ready 不受影响，失败逐次记原因", async () => {
        let probeAttempts = 0;
        wireRuntime({
            fetchImpl: vi.fn(async () => {
                probeAttempts += 1;
                throw new TypeError("fetch failed");
            }) as unknown as typeof fetch,
        });

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("ready");
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        expect(probeAttempts).toBe(URL_PROBE_ATTEMPTS);
        expect(cloudflareProvider.getState().urlVerified).toBe(false);
        // 每次失败记原因（原 catch{} 空吞不可观测；与 devbridge 同口径）
        const warns = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((args) => args.join(" "));
        expect(warns.filter((w) => w.includes("公网探测第"))).toHaveLength(URL_PROBE_ATTEMPTS);
        expect(warns.filter((w) => w.includes("公网探测第")).every((w) => w.includes("fetch failed"))).toBe(true);
        expect(warns.some((w) => w.includes(PUBLIC_URL) && w.includes("不可达"))).toBe(true);
        // ready 不受影响：显式断言（非间接由 urlVerified 写回守卫证明）
        expect(cloudflareProvider.getState().status).toBe("ready");
    });

    it("公网探测：重试等待期间 stop() 后不白发下一次 fetch；探测成功及时 cancel response.body 释放连接", async () => {
        // 1. 首探失败进入重试 sleep，期间 stop() → sleep 醒来后循环首行 stale() 短路，不白发第 2 次 fetch
        let stopProbeAttempts = 0;
        wireRuntime({
            fetchImpl: vi.fn(async () => {
                stopProbeAttempts += 1;
                throw new TypeError("fetch failed");
            }) as unknown as typeof fetch,
        });

        await cloudflareProvider.start();
        await flushMicrotasks();
        expect(stopProbeAttempts).toBe(1);
        cloudflareProvider.stop();
        await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS * URL_PROBE_ATTEMPTS);
        expect(stopProbeAttempts).toBe(1);

        // 2. 探测成功时及时 cancel response.body，避免占住连接池槽位
        const cancelMock = vi.fn(async () => undefined);
        wireRuntime({
            fetchImpl: vi.fn(async () => ({
                ok: true,
                status: 200,
                statusText: "",
                body: { cancel: cancelMock },
            }) as unknown as Response) as unknown as typeof fetch,
        });

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("ready");
        await flushMicrotasks();
        expect(cloudflareProvider.getState().urlVerified).toBe(true);
        expect(cancelMock).toHaveBeenCalledTimes(1);
    });

    // ─── 运行态错误不冒泡 ────────────────────────────────────────────────

    it("运行态错误（spawn 同步抛错）→ resolve 出 failed 态（绝不 reject 带崩路由层）", async () => {
        // 版本探测已过（bin 文件在），run 阶段注入同步抛错的 spawn
        wireRuntime();
        setCloudflareRuntimeForTests({
            spawnImpl: ((cmd: string, args: string[], opts: Record<string, unknown>) => {
                if (args[0] === "tunnel") throw new Error("EACCES: permission denied");
                return spawnImpl(cmd, args, opts);
            }) as unknown as typeof spawn,
            guardPath,
            installDir,
            readyTimeoutMs: 300,
        });

        const state = await cloudflareProvider.start();
        expect(state.status).toBe("failed");
        expect(state.error).toContain("EACCES");
    });
});
