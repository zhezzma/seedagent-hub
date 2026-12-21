/**
 * acp-agents 的 HTTP 端点：用 Hono 的 app.request 直接打（不起服务器），依赖全注入
 * （不真的安装、不联网、不碰真实数据目录）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";
import { createAcpAgentsRoutes } from "@/extensions/acp-agents/server-routes.js";
import { setLiveAcpTraceStatus } from "@/extensions/acp-agents/trace-writer.js";
import { getAcpRuntime, probeAcpAgentConnection, setAcpRuntime } from "@/extensions/acp-agents/registry-state.js";
import { AdapterInstallError, type AdapterStatus } from "@/extensions/acp-agents/installers/adapter-installer.js";
import type { AcpAgentPreset } from "@/extensions/acp-agents/presets.js";

const mockConfig = vi.fn(() => ({} as unknown));
const mockPathState = { dataDir: "" };
setAcpContext({
    config: { get: mockConfig },
    paths: {
        get dataDir() { return mockPathState.dataDir; },
        vendorDir: (s = "") => join(mockPathState.dataDir || tmpdir(), "vendor", s),
        logsDir: tmpdir(),
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as any);

const notInstalled: AdapterStatus = { installed: false, managed: false };
/** Hono 的 response.json() 类型是 unknown：测试里统一收窄成 any 再读字段。 */
const json = async (response: Response): Promise<any> => (await response.json()) as any;
describe("acp-agents HTTP 端点", () => {
    const dirs: string[] = [];
    // 测试建的临时目录（日志目录）用完即删，不在 /tmp 留垃圾
    afterEach(() => {
        vi.restoreAllMocks();
        mockConfig.mockReturnValue({});
        mockPathState.dataDir = "";
        while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    });
    const tempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), "acp-http-"));
        dirs.push(dir);
        return dir;
    };

    function routes(
        options: {
            install?: () => Promise<{ version: string; installDir: string; binPath: string }>;
            latest?: string;
            logDir?: string;
            testAgent?: (alias: string) => Promise<{ protocol: "v1" | "v2"; agentInfo: { name: string; version?: string }; authMethods: []; needsAuth: boolean }>;
            restartAgent?: (alias: string) => Promise<void>;
        } = {},
    ) {
        const installed: string[] = [];
        const restarted: string[] = [];
        const logDir = options.logDir ?? tempDir();
        const app = createAcpAgentsRoutes({
            installAdapter: options.install ?? (async (preset: AcpAgentPreset) => { installed.push(preset.id); return { version: "9.9.9", installDir: "/vendor/x", binPath: "/vendor/x/bin" }; }),
            fetchLatest: async () => options.latest,
            readState: async ({ fetchLatest }: { fetchLatest: boolean }) => ({
                generatedAt: 1,
                groups: [],
                agents: [
                    { id: "claude", displayName: "Claude Code", args: [], install: { ...notInstalled, source: "npm", installCommand: "npm i" }, debugLog: false, ...(fetchLatest ? { latest: "9.9.9" } : {}) },
                ],
            }),
            logPath: (alias: string) => join(logDir, `${alias}.log`),
            testAgent: options.testAgent ?? (async (alias: string) => ({ protocol: "v2", agentInfo: { name: alias, version: "1.0.0" }, authMethods: [], needsAuth: false })),
            restartAgent: options.restartAgent ?? (async (alias: string) => { restarted.push(alias); }),
        });
        return { app, installed, restarted };
    }

    it("GET /state：返回汇总状态；?latest=1 时带远程最新版", async () => {
        const { app } = routes();
        const plain = await json(await app.request("/state"));
        expect(plain.ok).toBe(true);
        expect(plain.payload.agents[0].latest).toBeUndefined();
        const withLatest = await json(await app.request("/state?latest=1"));
        expect(withLatest.payload.agents[0].latest).toBe("9.9.9");
    });

    it("POST /agents/:id/install：成功 → 201 带版本与重启提示（npm 型附远程最新版）；未知 id → 404", async () => {
        const { app, installed } = routes({ latest: "9.9.9" });
        const response = await app.request("/agents/claude/install", { method: "POST" });
        expect(response.status).toBe(201);
        const body = await json(response);
        expect(body.payload).toMatchObject({ version: "9.9.9", latest: "9.9.9", note: expect.stringContaining("重启") });
        expect(installed).toEqual(["claude"]);
        // 脚本型（agy）不查 npm
        const agy = await json(await app.request("/agents/agy/install", { method: "POST" }));
        expect(agy.payload.latest).toBeUndefined();
        const missing = await app.request("/agents/nobody/install", { method: "POST" });
        expect(missing.status).toBe(404);
        expect((await json(missing)).error).toContain("可选：");
    });

    it("POST /agents/:id/install：安装失败 → 500 带原因与输出尾部，不抛", async () => {
        const { app } = routes({
            install: async () => {
                throw new AdapterInstallError("npm install 失败", "npm ERR! code E404\nnpm ERR! 404 Not Found");
            },
        });
        const response = await app.request("/agents/codex/install", { method: "POST" });
        expect(response.status).toBe(500);
        const body = await json(response);
        expect(body.ok).toBe(false);
        expect(body.error).toContain("E404");
        expect(body.error).toContain("npm install 失败");
    });

    it("GET /agents/:id/log：没内容 → 404 并说明怎么开；有内容 → 尾部；?bytes= 限长；DELETE 清空", async () => {
        const dir = tempDir();
        writeFileSync(join(dir, "claude.log"), "a".repeat(3000) + "\nlast line\n");
        const { app } = routes({ logDir: dir });
        const missing = await app.request("/agents/codex/log");
        expect(missing.status).toBe(404);
        expect((await json(missing)).error).toContain("debugLog");
        const full = await json(await app.request("/agents/claude/log"));
        expect(full.payload.tail).toContain("last line");
        const short = await json(await app.request("/agents/claude/log?bytes=256"));
        expect(short.payload.tail.length).toBeLessThanOrEqual(256);
        expect(short.payload.tail).toContain("last line");
        // 小数 ?bytes= 向下取整而不触发 ERR_OUT_OF_RANGE 500
        const floatRes = await app.request("/agents/claude/log?bytes=300.5");
        expect(floatRes.status).toBe(200);
        expect((await app.request("/agents/claude/log", { method: "DELETE" })).status).toBe(200);
        expect((await app.request("/agents/claude/log")).status).toBe(404);
        expect((await app.request("/agents/ghost/log")).status).toBe(404);
    });

    it("POST /agents/:id/install：同 id 并发安装 → 409 拒绝（防并发写坏 node_modules）", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { app } = routes({
            install: async () => {
                await gate;
                return { version: "9.9.9", installDir: "/vendor/x", binPath: "/vendor/x/bin" };
            },
        });
        const first = app.request("/agents/claude/install", { method: "POST" });
        const second = await app.request("/agents/claude/install", { method: "POST" });
        expect(second.status).toBe(409);
        release();
        expect((await first).status).toBe(201);
    });

    it("POST /agents/:id/test 与 POST /agents/:id/restart：成功返回载荷，失败 500，未知 id 返回 404", async () => {
        const { app, restarted } = routes();
        const testRes = await app.request("/agents/claude/test", { method: "POST" });
        expect(testRes.status).toBe(200);
        expect((await json(testRes)).payload).toMatchObject({ protocol: "v2", agentInfo: { name: "claude", version: "1.0.0" }, needsAuth: false });

        const restartRes = await app.request("/agents/claude/restart", { method: "POST" });
        expect(restartRes.status).toBe(200);
        expect((await json(restartRes)).payload).toEqual({ restarted: true, alias: "claude" });
        expect(restarted).toEqual(["claude"]);

        expect((await app.request("/agents/nobody/test", { method: "POST" })).status).toBe(404);
        expect((await app.request("/agents/nobody/restart", { method: "POST" })).status).toBe(404);

        const failing = routes({
            testAgent: async () => { throw new Error("handshake failed"); },
            restartAgent: async () => { throw new Error("slot stuck"); },
        });
        const failTest = await failing.app.request("/agents/codex/test", { method: "POST" });
        expect(failTest.status).toBe(500);
        expect((await json(failTest)).error).toContain("handshake failed");

        const failRestart = await failing.app.request("/agents/codex/restart", { method: "POST" });
        expect(failRestart.status).toBe(500);
        expect((await json(failRestart)).error).toContain("slot stuck");
    });

    it("GET /state 读取失败 → 500 带原因，不抛", async () => {
        const app = createAcpAgentsRoutes({ readState: async () => { throw new Error("boom"); }, logPath: () => "/nonexistent/x.log" });
        const response = await app.request("/state");
        expect(response.status).toBe(500);
        expect((await json(response)).error).toContain("boom");
    });

    it("config.agents 非对象（如字符串或数组）时 resolveKnownAlias 不误命中索引键", async () => {
        mockConfig.mockReturnValue({ agents: "broken" });
        const { app } = routes();
        expect((await app.request("/agents/0/test", { method: "POST" })).status).toBe(404);
        mockConfig.mockReturnValue({ agents: ["claude"] });
        expect((await app.request("/agents/0/test", { method: "POST" })).status).toBe(404);
    });

    it("POST /agents/:id/test 与 POST /agents/:id/restart：接受已配置自定义别名与池中已登记别名", async () => {
        // 1. 配置文件中声明的自定义别名
        mockConfig.mockReturnValue({
            agents: {
                "custom-bot": { command: "/usr/local/bin/custom-acp" },
            },
        });
        const { app, restarted } = routes();
        const customTest = await app.request("/agents/custom-bot/test", { method: "POST" });
        expect(customTest.status).toBe(200);
        expect((await json(customTest)).payload).toMatchObject({ protocol: "v2", agentInfo: { name: "custom-bot" } });

        const customRestart = await app.request("/agents/custom-bot/restart", { method: "POST" });
        expect(customRestart.status).toBe(200);
        expect((await json(customRestart)).payload).toEqual({ restarted: true, alias: "custom-bot" });
        expect(restarted).toContain("custom-bot");

        // 2. 未出现在 config.agents 中、但已在运行态池中登记的别名
        mockConfig.mockReturnValue({});
        const prevRuntime = getAcpRuntime();
        setAcpRuntime({
            pool: async () =>
                ({
                    has: (alias: string) => alias === "pool-bot",
                    aliases: () => ["pool-bot"],
                }) as never,
            loginSessions: async () => ({}) as never,
        });
        try {
            const poolTest = await app.request("/agents/pool-bot/test", { method: "POST" });
            expect(poolTest.status).toBe(200);
            expect((await json(poolTest)).payload).toMatchObject({ protocol: "v2", agentInfo: { name: "pool-bot" } });

            const poolRestart = await app.request("/agents/pool-bot/restart", { method: "POST" });
            expect(poolRestart.status).toBe(200);
            expect((await json(poolRestart)).payload).toEqual({ restarted: true, alias: "pool-bot" });
            expect(restarted).toContain("pool-bot");

            // 未知别名 404 的可选提示应包含池中已登记的别名
            const unknown = await app.request("/agents/ghost-bot/test", { method: "POST" });
            expect(unknown.status).toBe(404);
            expect((await json(unknown)).error).toContain("pool-bot");
        } finally {
            setAcpRuntime(prevRuntime);
        }
    });

    it("probeAcpAgentConnection：对 disabled: true 的自定义别名仍保留用户配置的 command（不再报找不到启动命令）", async () => {
        const missingBin = join(tempDir(), "definitely-missing-acp-bin");
        mockConfig.mockReturnValue({
            agents: {
                "disabled-custom": {
                    disabled: true,
                    command: missingBin,
                    args: ["--acp"],
                    cwd: tempDir(),
                    env: { CUSTOM_FLAG: "1" },
                    protocol: "v1",
                },
            },
        });
        const err = await probeAcpAgentConnection("disabled-custom").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        // 已经解析到用户配置的 command 并进入 connectAcpAgent（而非因 disabled 丢弃配置报「找不到 ... 的启动命令」）
        expect((err as Error).message).not.toContain("找不到 disabled-custom 的启动命令");
    });

    it("GET /sessions/:sessionId/traces/:subId：保留 error / aborted 真实终态，不一律回 completed", async () => {
        const rootDir = tempDir();
        mockPathState.dataDir = join(rootDir, "extension-data", "acp-agents");

        const sessionId = "main-123";
        const traceDir = join(rootDir, "extension-data", "acp-agents", "traces", sessionId);
        mkdirSync(traceDir, { recursive: true });
        writeFileSync(
            join(traceDir, "1000_sub-failed.jsonl"),
            `${JSON.stringify({ kind: "entry", type: "message", message: { role: "assistant", content: [{ type: "text", text: "boom" }], stopReason: "error" } })}\n`,
        );
        writeFileSync(
            join(traceDir, "1000_sub-aborted.jsonl"),
            `${JSON.stringify({ kind: "entry", type: "message", message: { role: "assistant", content: [{ type: "text", text: "cancelled" }], stopReason: "stop" } })}\n`,
        );
        setLiveAcpTraceStatus("sub-failed", "error", true);
        setLiveAcpTraceStatus("sub-aborted", "aborted", true);

        const { app } = routes();
        const errRes = await app.request(`/sessions/${sessionId}/traces/sub-failed`);
        expect(errRes.status).toBe(200);
        expect((await json(errRes)).payload).toMatchObject({ status: "error", done: true, total: 1 });

        const abortRes = await app.request(`/sessions/${sessionId}/traces/sub-aborted`);
        expect(abortRes.status).toBe(200);
        expect((await json(abortRes)).payload).toMatchObject({ status: "aborted", done: true, total: 1 });

        writeFileSync(
            join(traceDir, "1000_sub-meta.jsonl"),
            `${JSON.stringify({ kind: "entry", type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } })}\n`,
        );
        setLiveAcpTraceStatus("sub-meta", "completed", true, {
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "accept-edits",
        });

        const metaRes = await app.request(`/sessions/${sessionId}/traces/sub-meta?metaOnly=1`);
        expect(metaRes.status).toBe(200);
        expect((await json(metaRes)).payload).toEqual({
            subagentSessionId: "sub-meta",
            status: "completed",
            done: true,
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "accept-edits",
        });

        const fullMetaRes = await app.request(`/sessions/${sessionId}/traces/sub-meta`);
        expect(fullMetaRes.status).toBe(200);
        expect((await json(fullMetaRes)).payload).toMatchObject({
            status: "completed",
            done: true,
            total: 1,
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "accept-edits",
        });

        // 归属校验与路径安全：带 sessionId 的 live 不得跨会话泄露，非法 sessionId 一律 404
        setLiveAcpTraceStatus("sub-scoped", "thinking", false, { model: "secret-model" }, "owner-a");
        const scopedOk = await app.request(`/sessions/owner-a/traces/sub-scoped?metaOnly=1`);
        expect(scopedOk.status).toBe(200);
        expect((await json(scopedOk)).payload).toEqual({
            subagentSessionId: "sub-scoped",
            status: "thinking",
            done: false,
            model: "secret-model",
        });
        const scopedCross = await app.request(`/sessions/owner-b/traces/sub-scoped?metaOnly=1`);
        expect(scopedCross.status).toBe(404);
        const scopedBadPath = await app.request(`/sessions/${encodeURIComponent("../escape")}/traces/sub-scoped?metaOnly=1`);
        expect(scopedBadPath.status).toBe(404);

        // live 缺失/被逐出时：?metaOnly=1 不返回 entries；文件也不存在时返回 404
        writeFileSync(
            join(traceDir, "1000_sub-evicted.jsonl"),
            `${JSON.stringify({ kind: "entry", type: "message", message: { role: "assistant", content: [{ type: "text", text: "huge" }], stopReason: "error" } })}\n`,
        );
        const evictedMetaRes = await app.request(`/sessions/${sessionId}/traces/sub-evicted?metaOnly=1`);
        expect(evictedMetaRes.status).toBe(200);
        const evictedPayload = (await json(evictedMetaRes)).payload;
        expect(evictedPayload).toEqual({
            subagentSessionId: "sub-evicted",
            status: "error",
            done: true,
        });
        expect("entries" in evictedPayload).toBe(false);

        const missingMetaRes = await app.request(`/sessions/${sessionId}/traces/sub-does-not-exist?metaOnly=1`);
        expect(missingMetaRes.status).toBe(404);
    });
});
