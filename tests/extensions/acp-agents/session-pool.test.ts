/**
 * session-pool 端到端：真实 spawn 子进程（fake-acp-agent.mjs，官方 SDK agent()
 * 实现）+ 真实 stdio NDJSON + 官方 client()。断言面是「调用方实际拿到的
 * PromptOutcome」，以及 fake agent 经 __stats__ 暴露的 agent 侧状态。
 *
 * 覆盖：握手、更新流聚合、进度回调；会话按任务线划分——不带 sessionId 每次新开
 * （无历史、并发不排队）、带 sessionId 续接（上下文连续、同会话串行不重叠）、
 * 会话即命名空间、未知句柄报错、闲置回收（agent 侧真的收到 session/close）；
 * 取消；反向权限请求；启动失败；
 * 协议版本：client 优先 ACP v2，对端不是 v2 时回退 v1（fake agent 经 ACP_FAKE_PROTOCOLS
 * 扮演六类对端：auto = 同 claude / codex 的双栈路由，v1 = 同 gemini --acp 的 v1-only，
 * v2 = 只认 v2，router-v1 = 挂了路由器但只注册 v1，rejects-v2 / rejects-all = 按规范
 * 回「不支持该协议版本」）；v2 的文本聚合语义（整条 agent_message 替换同号分块、多消息按首次出现排序）。
 *
 * 稳定性与体验：槽状态快照、图片与附加目录、模型 / 模式选项（两版请求形状不同）、事件流（标题 / 用量 /
 * 模式 / 工具进度 / 消息终稿）、卡住检测并重启、崩溃自愈、熔断（半开）、需登录的自救指引、单轮时限、能力接线。
 *
 * 隔离纪律：每个用例独立 pool + 独立 alias + 独立 ownerKey，afterEach 关闭并等子进程退出。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
    AcpPromptError,
    AcpSessionPool,
    mergeSessionOptions,
    readSessionOptions,
    type AcpPromptEvent,
    type AcpSessionOptions,
    type PromptInput,
} from "@/extensions/acp-agents/session-pool.js";
import { setAcpSdkForTests, type AcpClientApp, type AcpClientConnection, type AcpSdk } from "@/extensions/acp-agents/acp-sdk-runtime.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

setAcpContext({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, paths: { logsDir: tmpdir(), vendorDir: (s = "") => join(tmpdir(), s) }, config: { get: () => ({}), host: () => ({}) } } as any);

const here = dirname(fileURLToPath(import.meta.url));
const agentScript = join(here, "fake-acp-agent.mjs");
/** fake agent 对这个 prompt 回 agent 侧状态的 JSON。 */
const STATS_PROMPT = "__stats__";
/** protocols 即 fake agent 的 ACP_FAKE_PROTOCOLS（缺省 auto）。 */
const spawnOptions = (mode: string, protocols?: string, extraEnv: Record<string, string> = {}) => ({
    command: process.execPath,
    args: [agentScript, mode],
    env: { ...(protocols ? { ACP_FAKE_PROTOCOLS: protocols } : {}), ...extraEnv },
});
const idle = () => new AbortController().signal;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const tempDirs: string[] = [];
afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * 会记数的 agent 启动脚本：每次被拉起往 countFile 追加一行，再转交 fake agent
 * （exitCode 非零时直接退出，用来模拟「起来了但立刻死」）。用 Node 包装脚本，POSIX 与 Windows 通用。
 */
function countingAgent(mode: string, exitCode = 0): { options: ReturnType<typeof spawnOptions>; countFile: string } {
    const dir = mkdtempSync(join(tmpdir(), "acp-count-"));
    tempDirs.push(dir);
    const countFile = join(dir, "starts.log");
    const script = join(dir, exitCode ? "dying-agent.mjs" : "counting-agent.mjs");
    const body = exitCode
        ? `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(countFile)}, "start\\n");\nprocess.exit(${exitCode});\n`
        : `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(countFile)}, "start\\n");\nprocess.argv = [process.execPath, ${JSON.stringify(agentScript)}, ${JSON.stringify(mode)}, ...process.argv.slice(2)];\nawait import(${JSON.stringify(new URL("./fake-acp-agent.mjs", import.meta.url).href)});\n`;
    writeFileSync(script, body);
    return { options: { command: process.execPath, args: [script], env: {} }, countFile };
}
const startCount = (countFile: string) => readFileSync(countFile, "utf8").split("\n").filter(Boolean).length;

describe("acp-agents session-pool（单元逻辑，无 SDK 依赖）", () => {
    const unitPools: AcpSessionPool[] = [];
    const newUnitPool = (extra: NonNullable<ConstructorParameters<typeof AcpSessionPool>[0]> = {}) => {
        const pool = new AcpSessionPool(extra);
        unitPools.push(pool);
        return pool;
    };
    afterEach(async () => {
        setAcpSdkForTests(undefined);
        await Promise.all(unitPools.splice(0).map((pool) => pool.closeAll()));
    });

    const failure = async (run: () => Promise<unknown>): Promise<AcpPromptError> => {
        const error = await run().catch((e) => e);
        expect(error).toBeInstanceOf(AcpPromptError);
        return error as AcpPromptError;
    };

    const dummyLaunch = (tag: string) => ({
        command: process.execPath,
        args: ["-e", "process.stdin.resume(); setInterval(() => {}, 10000)"],
        env: { ACP_TEST_TAG: tag },
        protocol: "v2" as const,
    });

    interface Deferred<T> {
        readonly promise: Promise<T>;
        resolve: (value: T) => void;
        reject: (reason?: unknown) => void;
    }
    const deferred = <T,>(): Deferred<T> => {
        let resolve!: (value: T) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        // 防止在断言前提前 reject 触发 Unhandled Rejection
        promise.catch(() => {});
        return { promise, resolve, reject };
    };

    it("未登记的 alias：prompt / logout 均直接报 AcpPromptError（未登记），不拉子进程也不污染槽状态", async () => {
        const pool = newUnitPool();
        const error = await failure(() => pool.prompt("nobody", { prompt: "x", cwd: here, ownerKey: "owner", abortSignal: idle() }));
        expect(error.kind).toBe("other");
        expect(error.message).toContain("未登记");
        const logoutErr = await failure(() => pool.logout("nobody"));
        expect(logoutErr.kind).toBe("other");
        expect(logoutErr.message).toContain("未登记");
        expect(pool.listSlots()).toEqual([]);
    });

    it("并发竞态：在途 connectSlot 期间触发 restartSlot，旧连接晚到必须被关闭丢弃且不覆盖新配置槽、不误删新 connecting、不污染熔断/错误", async () => {
        const handshakes: Array<{ attempt: number; init: Deferred<unknown>; closed: boolean }> = [];
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        const attempt = handshakes.length + 1;
                        const entry = { attempt, init: deferred<unknown>(), closed: false };
                        handshakes.push(entry);
                        return {
                            agent: {
                                request: async (method: string) => {
                                    if (method === "initialize") return entry.init.promise;
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("not used in handshake race test");
                                },
                            },
                            close: () => {
                                entry.closed = true;
                            },
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        // 场景 1：旧建连在途 → 换配置 + restartSlot → 新建连成功落槽 → 旧建连晚到必须被关闭并拒绝，不能覆盖新槽
        const pool = newUnitPool({ circuitBreaker: { threshold: 1, cooldownMs: 60_000 } });
        pool.register("svc", dummyLaunch("old"));
        const firstPending = pool.testConnection("svc").catch((error: unknown) => error);
        await sleep(30);
        expect(handshakes).toHaveLength(1);
        expect(pool.listSlots()[0].state).toBe("connecting");

        pool.register("svc", dummyLaunch("new"));
        await pool.restartSlot("svc");
        expect(pool.listSlots()[0].state).toBe("disconnected");

        // 在旧握手仍未返回时发起新连接：不应复用已作废的旧 connecting
        const secondPending = pool.testConnection("svc");
        await sleep(30);
        expect(handshakes).toHaveLength(2);
        // 同时让第三个并发调用进来，验证其复用第 2 次建连，且第 1 次晚到结束时不会把第 2 次从 connecting 误删
        handshakes[0].init.resolve({ info: { name: "old-agent", version: "1.0.0" } });
        const firstErr = await firstPending;
        expect(firstErr).toBeInstanceOf(AcpPromptError);
        expect((firstErr as AcpPromptError).kind).toBe("connection-closed");
        expect((firstErr as AcpPromptError).message).toContain("重启");
        expect(handshakes[0].closed).toBe(true);

        // 第 1 次的 finally 不得把仍在途的第 2 次从 connecting 删掉：此时第 3 个调用应复用第 2 次，不再拉第 3 个进程
        const thirdPending = pool.testConnection("svc");
        await sleep(20);
        expect(handshakes).toHaveLength(2);

        handshakes[1].init.resolve({ info: { name: "new-agent", version: "2.0.0" } });
        const [secondRes, thirdRes] = await Promise.all([secondPending, thirdPending]);
        expect(secondRes.agentInfo).toEqual({ name: "new-agent", version: "2.0.0" });
        expect(thirdRes.agentInfo).toEqual({ name: "new-agent", version: "2.0.0" });
        expect(pool.listSlots()[0]).toMatchObject({ state: "ready", agentInfo: { name: "new-agent", version: "2.0.0" } });
        expect(handshakes[1].closed).toBe(false);

        // 场景 2：旧建连在途 → restartSlot → 旧建连晚到失败，不得污染熔断器或 lastError
        await pool.restartSlot("svc");
        const failingOld = pool.testConnection("svc").catch((error: unknown) => error);
        await sleep(30);
        expect(handshakes).toHaveLength(3);
        await pool.restartSlot("svc");
        handshakes[2].init.reject(new Error("old handshake crashed"));
        const failErr = await failingOld;
        expect(failErr).toBeInstanceOf(AcpPromptError);
        expect((failErr as AcpPromptError).kind).toBe("connection-closed");
        expect(pool.listSlots()[0].breakerOpenUntil).toBeUndefined();
        expect(pool.listSlots()[0].lastError).toBeUndefined();

        // 场景 3：closeAll() 期间在途 connectSlot 仍被拦截、关闭并清空 connecting
        const closingConnect = pool.testConnection("svc").catch((error: unknown) => error);
        await sleep(30);
        expect(handshakes).toHaveLength(4);
        await pool.closeAll();
        expect(pool.listSlots()[0].state).toBe("disconnected");
        handshakes[3].init.resolve({ info: { name: "after-close", version: "0.0.1" } });
        const closeErr = await closingConnect;
        expect(closeErr).toBeInstanceOf(AcpPromptError);
        expect((closeErr as AcpPromptError).kind).toBe("connection-closed");
        expect((closeErr as AcpPromptError).message).toContain("关闭");
        expect(handshakes[3].closed).toBe(true);
        expect(pool.listSlots()[0].state).toBe("disconnected");
    }, 20000);

    it("readSessionOptions & mergeSessionOptions：完整解析 agy configOptions（model / thought_level / mode），并在缺 configOptions 时兜底旧版 v1 models", () => {
        // 真实 agy acp 形状：同时给出 configOptions 与旧版 models，优先采用标准 configOptions
        const agyParsed = readSessionOptions({
            models: {
                currentModelId: "gemini-4-neon-high",
                availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
            },
            modes: {
                currentModeId: "default",
                availableModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
            },
            configOptions: [
                {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-4-neon",
                    options: [
                        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                    ],
                },
                {
                    id: "thought_level",
                    name: "Thinking Level",
                    category: "thought_level",
                    type: "select",
                    currentValue: "high",
                    options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                        { value: "xhigh", name: "Extra" },
                    ],
                },
            ],
        });
        expect(agyParsed.legacyModels).toBeUndefined();
        expect(agyParsed.modelConfigId).toBe("model");
        expect(agyParsed.currentModel).toBe("gemini-4-neon");
        expect(agyParsed.models.map((m) => m.id)).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
        expect(agyParsed.thoughtLevelConfigId).toBe("thought_level");
        expect(agyParsed.currentThoughtLevel).toBe("high");
        expect(agyParsed.thoughtLevels.map((t) => t.id)).toEqual(["low", "high", "xhigh"]);
        expect(agyParsed.modes.map((m) => m.id)).toEqual(["default", "auto"]);

        // 切模型后 config_option_update 联动刷新 thought_level 列表与当前值
        const merged = mergeSessionOptions(agyParsed, [
            {
                id: "model",
                category: "model",
                type: "select",
                currentValue: "claude-opus-5-5",
                options: [{ value: "claude-opus-5-5", name: "Claude Opus 5.5" }],
            },
            {
                id: "thought_level",
                category: "thought_level",
                type: "select",
                currentValue: "medium",
                options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                ],
            },
        ]);
        expect(merged.currentModel).toBe("claude-opus-5-5");
        expect(merged.currentThoughtLevel).toBe("medium");
        expect(merged.thoughtLevels.map((t) => t.id)).toEqual(["low", "medium", "high"]);

        // 旧版 v1 仅报 models.availableModels（无 configOptions）→ 自动走 legacyModels 兜底
        const legacy = readSessionOptions({
            models: {
                currentModelId: "legacy-a",
                availableModels: [
                    { modelId: "legacy-a", name: "Legacy A" },
                    { modelId: "legacy-b", name: "Legacy B" },
                ],
            },
        });
        expect(legacy.legacyModels).toBe(true);
        expect(legacy.modelConfigId).toBeUndefined();
        expect(legacy.currentModel).toBe("legacy-a");
        expect(legacy.models).toEqual([
            { id: "legacy-a", name: "Legacy A" },
            { id: "legacy-b", name: "Legacy B" },
        ]);
    });

    it("applyOptions 顺序（mode → model → thoughtLevel）、旧版 v1 session/set_model 兜底、以及 testConnection(probeOptions) 探测并释放临时会话", async () => {
        const requests: Array<{ method: string; params: unknown }> = [];
        let closedSessions: string[] = [];
        let disposedCount = 0;
        let mode: "standard" | "legacy" | "auth-required" = "standard";

        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string, params?: unknown) => {
                                    if (method === "initialize") {
                                        // 强制返回 v1 形状以便验证 v1 set_mode / set_config_option / set_model 与 session/close
                                        return {
                                            protocolVersion: 1,
                                            agentInfo: { name: "Stub ACP", version: "1.0.0" },
                                            agentCapabilities: { sessionCapabilities: { close: {} } },
                                            authMethods: [{ id: "oauth", name: "OAuth" }],
                                        };
                                    }
                                    requests.push({ method, params });
                                    if (method === "session/close") {
                                        closedSessions.push((params as { sessionId: string }).sessionId);
                                        return {};
                                    }
                                    if (method === "session/set_config_option") {
                                        const p = params as { configId: string; value: string };
                                        if (p.configId === "model" && p.value === "claude-opus-5-5") {
                                            return {
                                                configOptions: [
                                                    {
                                                        id: "model",
                                                        category: "model",
                                                        type: "select",
                                                        currentValue: "claude-opus-5-5",
                                                        options: [
                                                            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                                                            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                                                        ],
                                                    },
                                                    {
                                                        id: "thought_level",
                                                        category: "thought_level",
                                                        type: "select",
                                                        currentValue: "high",
                                                        options: [
                                                            { value: "low", name: "Low" },
                                                            { value: "medium", name: "Medium" },
                                                            { value: "high", name: "High" },
                                                        ],
                                                    },
                                                ],
                                            };
                                        }
                                        return {};
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    const starter = {
                                        withAdditionalDirectories: () => starter,
                                        start: async () => {
                                            if (mode === "auth-required") {
                                                throw Object.assign(new Error("Authentication required"), { code: -32000 });
                                            }
                                            const newSessionResponse =
                                                mode === "legacy"
                                                    ? {
                                                          models: {
                                                              currentModelId: "legacy-a",
                                                              availableModels: [
                                                                  { modelId: "legacy-a", name: "Legacy A" },
                                                                  { modelId: "legacy-b", name: "Legacy B" },
                                                              ],
                                                          },
                                                      }
                                                    : {
                                                          modes: {
                                                              currentModeId: "default",
                                                              availableModes: [
                                                                  { id: "default", name: "Default" },
                                                                  { id: "auto", name: "Auto" },
                                                              ],
                                                          },
                                                          configOptions: [
                                                              {
                                                                  id: "model",
                                                                  category: "model",
                                                                  type: "select",
                                                                  currentValue: "gemini-4-neon",
                                                                  options: [
                                                                      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                                                                      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                                                                  ],
                                                              },
                                                              {
                                                                  id: "thought_level",
                                                                  category: "thought_level",
                                                                  type: "select",
                                                                  currentValue: "high",
                                                                  options: [
                                                                      { value: "low", name: "Low" },
                                                                      { value: "high", name: "High" },
                                                                      { value: "xhigh", name: "Extra" },
                                                                  ],
                                                              },
                                                          ],
                                                      };
                                            let stopped = false;
                                            return {
                                                sessionId: `sess-${mode}`,
                                                newSessionResponse,
                                                prompt: async () => ({ stopReason: "end_turn" }),
                                                nextUpdate: async () => {
                                                    if (!stopped) {
                                                        stopped = true;
                                                        return { kind: "stop" as const, response: { stopReason: "end_turn" as const } };
                                                    }
                                                    return new Promise<never>(() => {});
                                                },
                                                dispose: () => {
                                                    disposedCount += 1;
                                                },
                                            };
                                        },
                                    };
                                    return starter;
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const observedOptions: Array<{ alias: string; options: AcpSessionOptions }> = [];
        const pool = newUnitPool({
            onOptions: (alias, options) => observedOptions.push({ alias, options }),
        });
        pool.register("agy", { ...dummyLaunch("std"), protocol: "v1" });

        // 1. testConnection(probeOptions=true) 顺带探测模型清单，并立即 session/close + dispose 临时会话
        const probeRes = await pool.testConnection("agy", { probeOptions: true, cwd: here });
        expect(probeRes.options?.models.map((m) => m.id)).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
        expect(probeRes.options?.thoughtLevels.map((t) => t.id)).toEqual(["low", "high", "xhigh"]);
        expect(closedSessions).toEqual(["sess-standard"]);
        expect(disposedCount).toBe(1);
        expect(observedOptions.at(-1)?.alias).toBe("agy");

        // 2. 同时指定 mode + model + thoughtLevel：按 mode → model → thoughtLevel 顺序下发，
        //    切到 claude-opus-5-5 后 thought_level 被刷新为含 medium，因此 thoughtLevel="medium" 能成功落盘
        requests.length = 0;
        const outcome = await pool.prompt("agy", {
            prompt: "hi",
            cwd: here,
            ownerKey: "o1",
            abortSignal: idle(),
            mode: "auto",
            model: "Claude Opus 5.5",
            thoughtLevel: "medium",
        });
        expect(requests.map((r) => r.method)).toEqual(["session/set_mode", "session/set_config_option", "session/set_config_option"]);
        expect(requests[1].params).toEqual({ sessionId: "sess-standard", configId: "model", value: "claude-opus-5-5" });
        expect(requests[2].params).toEqual({ sessionId: "sess-standard", configId: "thought_level", value: "medium" });
        expect(outcome.options?.currentModel).toBe("claude-opus-5-5");
        expect(outcome.options?.currentThoughtLevel).toBe("medium");
        expect(outcome.options?.currentModeId).toBe("auto");

        // 3. 指定非法 thoughtLevel → 明确报错 unknown-option 并列出可用档位（绝不静默降级）
        const badThought = await failure(() =>
            pool.prompt("agy", { prompt: "hi", cwd: here, ownerKey: "o2", abortSignal: idle(), thoughtLevel: "ultra" }),
        );
        expect(badThought.kind).toBe("unknown-option");
        expect(badThought.message).toContain("ultra");
        expect(badThought.message).toContain("low、high、xhigh");

        // 4. 旧版 v1 仅报 models.availableModels → 通过 session/set_model 切换
        mode = "legacy";
        requests.length = 0;
        pool.register("oldv1", { ...dummyLaunch("old"), protocol: "v1" });
        const legacyOut = await pool.prompt("oldv1", {
            prompt: "hi",
            cwd: here,
            ownerKey: "o3",
            abortSignal: idle(),
            model: "Legacy B",
        });
        expect(requests.map((r) => r.method)).toEqual(["session/set_model"]);
        expect(requests[0].params).toEqual({ sessionId: "sess-legacy", modelId: "legacy-b" });
        expect(legacyOut.options?.currentModel).toBe("legacy-b");

        // 5. 未登录（session/new 回 -32000）时 testConnection(probeOptions=true) 仍成功返回并标记 authRequired=true
        mode = "auth-required";
        pool.register("unauth", { ...dummyLaunch("unauth"), protocol: "v1" });
        const unauthRes = await pool.testConnection("unauth", { probeOptions: true, cwd: here });
        expect(unauthRes.authRequired).toBe(true);
        expect(unauthRes.options).toBeUndefined();
    }, 20000);

    it("M4(2)/(3)：mergeSessionOptions 清除已消失的 thought_level；readSessionOptions 在同时报 modes 与 configOptions(mode) 时保留 modeConfigId", () => {
        const dual = readSessionOptions({
            modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }] },
            configOptions: [
                {
                    configId: "mode",
                    category: "mode",
                    type: "select",
                    currentValue: "code",
                    options: [{ value: "code", name: "Code" }, { value: "plan", name: "Plan" }],
                },
                {
                    configId: "thought_level",
                    category: "thought_level",
                    type: "select",
                    currentValue: "high",
                    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
                },
            ],
        });
        expect(dual.modeConfigId).toBe("mode");
        expect(dual.thoughtLevelConfigId).toBe("thought_level");
        expect(dual.thoughtLevels.map((t) => t.id)).toEqual(["low", "high"]);

        // 切到不支持思考深度的模型：新 configOptions 完整清单不再含 thought_level → 不应残留旧值
        const withoutThought = mergeSessionOptions(dual, [
            {
                configId: "mode",
                category: "mode",
                type: "select",
                currentValue: "plan",
                options: [{ value: "code", name: "Code" }, { value: "plan", name: "Plan" }],
            },
        ]);
        expect(withoutThought.currentModeId).toBe("plan");
        expect(withoutThought.thoughtLevels).toEqual([]);
        expect(withoutThought.currentThoughtLevel).toBeUndefined();
        expect(withoutThought.thoughtLevelConfigId).toBeUndefined();
    });

    it("H2 / H3 / M4(4)/(6) / M12 / L5 / L10：v1 prompt 拒绝防僵尸与新会话回收、清扫保护在途槽级操作、排队期 abort 立即取消、set_mode/set_model 触发 onOptions、onSlotChange 覆盖全生命周期", async () => {
        const closedSessions: string[] = [];
        let disposedSessions = 0;
        let failPrompt = false;
        let holdRequest: Deferred<unknown> | undefined;
        let holdTurn1: Deferred<void> | undefined;
        let sessionSeq = 0;
        let staleModeUpdates = 0;
        let emitNonStringTitle = false;

        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string, params?: unknown) => {
                                    if (method === "initialize") {
                                        return {
                                            protocolVersion: 1,
                                            info: { name: "Stub", version: "1.0.0" },
                                            agentInfo: { name: "Stub", version: "1.0.0" },
                                        };
                                    }
                                    if (method === "session/close") {
                                        closedSessions.push((params as { sessionId: string }).sessionId);
                                        return {};
                                    }
                                    if (method === "auth/login" && holdRequest) {
                                        return holdRequest.promise;
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    const starter = {
                                        withAdditionalDirectories: () => starter,
                                        start: async () => {
                                            const sid = `s-${++sessionSeq}`;
                                            let turnQueue: Array<() => Promise<unknown>> = [];
                                            return {
                                                sessionId: sid,
                                                newSessionResponse: {
                                                    modes: {
                                                        currentModeId: "code",
                                                        availableModes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }],
                                                    },
                                                },
                                                prompt: async () => {
                                                    if (failPrompt) {
                                                        throw Object.assign(new Error("prompt failed"), { code: -32603 });
                                                    }
                                                    if (holdTurn1) {
                                                        await holdTurn1.promise;
                                                    }
                                                    turnQueue.push(async () => {
                                                        if (emitNonStringTitle) {
                                                            emitNonStringTitle = false;
                                                            return {
                                                                kind: "session_update",
                                                                update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: 12345 as unknown as string, status: "completed" },
                                                            };
                                                        }
                                                        return { kind: "stop", stopReason: "end_turn" };
                                                    });
                                                    if (emitNonStringTitle) {
                                                        turnQueue.push(async () => ({ kind: "stop", stopReason: "end_turn" }));
                                                    }
                                                    return { stopReason: "end_turn" };
                                                },
                                                nextUpdate: async (signal?: AbortSignal) => {
                                                    if (staleModeUpdates > 0) {
                                                        staleModeUpdates -= 1;
                                                        return { kind: "session_update" as const, update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } };
                                                    }
                                                    if (turnQueue.length > 0) {
                                                        return (await turnQueue.shift()!()) as never;
                                                    }
                                                    if (signal?.aborted) throw new Error("aborted");
                                                    return await new Promise<never>((resolve, reject) => {
                                                        const onAbort = () => {
                                                            clearInterval(poll);
                                                            reject(new Error("aborted"));
                                                        };
                                                        signal?.addEventListener("abort", onAbort, { once: true });
                                                        const poll = setInterval(() => {
                                                            if (turnQueue.length > 0) {
                                                                clearInterval(poll);
                                                                signal?.removeEventListener("abort", onAbort);
                                                                void turnQueue
                                                                    .shift()!()
                                                                    .then((msg) => resolve(msg as never), reject);
                                                            }
                                                        }, 5);
                                                        poll.unref?.();
                                                    });
                                                },
                                                dispose: () => {
                                                    disposedSessions += 1;
                                                },
                                            };
                                        },
                                    };
                                    return starter;
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        // 1. onSlotChange 覆盖 connecting / ready / closeAll（L5）+ set_mode 触发 onOptions（L10）
        const slotStates: string[] = [];
        const optionsEvents: AcpSessionOptions[] = [];
        const pool = newUnitPool({
            idleTimeoutMs: 60,
            sweepIntervalMs: 25,
            handshakeTimeoutMs: 0, // L5: <= 0 不得把 probe 超时算成 0ms
            onSlotChange: (info) => slotStates.push(`${info.alias}:${info.state}`),
            onOptions: (_alias, opts) => optionsEvents.push({ ...opts }),
        });
        pool.register("v1svc", { ...dummyLaunch("v1"), protocol: "v1" });

        // H3: 在途 request（auth/login）期间，空槽即使超过 idleTimeoutMs 也不得被后台清扫误杀
        holdRequest = deferred<unknown>();
        const inFlightLogin = pool.request("v1svc", "auth/login", { methodId: "oauth" });
        await sleep(140);
        expect(pool.listSlots()[0].state).toBe("ready");
        holdRequest.resolve({});
        await inFlightLogin;
        holdRequest = undefined;

        // L5: handshakeTimeoutMs=0 时 testConnection(probeOptions=true) 不应 0ms 立即超时
        const probed = await pool.testConnection("v1svc", { probeOptions: true, cwd: here });
        expect(probed.options?.modes.map((m) => m.id)).toEqual(["code", "plan"]);

        // H2: 第 1 轮新会话 prompt() 拒绝时主动摘除并 closeSession（不泄漏）
        failPrompt = true;
        await failure(() => pool.prompt("v1svc", { prompt: "boom", cwd: here, ownerKey: "o1", abortSignal: idle() }));
        expect(pool.listSlots()[0].sessions).toBe(0);
        await sleep(20);
        expect(closedSessions.length).toBeGreaterThanOrEqual(1);
        expect(disposedSessions).toBeGreaterThanOrEqual(1);

        // M4(6) + L10: 非字符串 update.title 不崩溃，且 session/set_mode 后触发 onOptions
        failPrompt = false;
        emitNonStringTitle = true;
        optionsEvents.length = 0;
        const ok1 = await pool.prompt("v1svc", { prompt: "ok", cwd: here, ownerKey: "o1", abortSignal: idle(), mode: "plan" });
        expect(ok1.stopReason).toBe("end_turn");
        expect(optionsEvents.some((o) => o.currentModeId === "plan")).toBe(true);

        // H2: v1 已存在会话第 2 轮 prompt() 拒绝时主动 detachSession 防僵尸 waiter
        failPrompt = true;
        await failure(() => pool.prompt("v1svc", { prompt: "boom2", cwd: here, ownerKey: "o1", sessionId: ok1.sessionId, abortSignal: idle() }));
        expect(pool.listSlots()[0].sessions).toBe(0);

        // M12: 排队等待 slot.chains 期间触发 abortSignal 立刻以 cancelled 返回，且不影响前序与后续轮次串行
        failPrompt = false;
        const basePool = newUnitPool({ idleTimeoutMs: 0 });
        basePool.register("q", { ...dummyLaunch("q"), protocol: "v2" });
        const first = await basePool.prompt("q", { prompt: "t1", cwd: here, ownerKey: "o1", abortSignal: idle() });
        holdTurn1 = deferred<void>();
        const turn2 = basePool.prompt("q", { prompt: "t2", cwd: here, ownerKey: "o1", sessionId: first.sessionId, abortSignal: idle() });
        await sleep(20);
        const queuedAbort = new AbortController();
        const turn3Queued = basePool.prompt("q", {
            prompt: "t3-aborted-in-queue",
            cwd: here,
            ownerKey: "o1",
            sessionId: first.sessionId,
            abortSignal: queuedAbort.signal,
        });
        queuedAbort.abort();
        const t3Res = await turn3Queued;
        expect(t3Res.cancelled).toBe(true);
        expect(t3Res.stopReason).toBe("cancelled");
        holdTurn1.resolve();
        holdTurn1 = undefined;
        await turn2;

        // M4(4): v2 drainStaleV2Updates 处理 current_mode_update 并有上限不死循环
        staleModeUpdates = 2;
        const afterDrain = await basePool.prompt("q", { prompt: "t4", cwd: here, ownerKey: "o1", sessionId: first.sessionId, abortSignal: idle() });
        expect(afterDrain.options?.currentModeId).toBe("plan");

        await pool.closeAll();
        expect(slotStates[0]).toBe("v1svc:connecting");
        expect(slotStates.at(-1)).toBe("v1svc:disconnected");
    }, 20000);

    it("I-2：auth-required（-32000）绝不计入/触发熔断；loginHandle 重置并穿透已打开的熔断器", async () => {
        let initMode: "auth-required" | "boom" | "ok" = "auth-required";
        let initCalls = 0;
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string) => {
                                    if (method === "initialize") {
                                        initCalls += 1;
                                        if (initMode === "auth-required") {
                                            throw Object.assign(new Error("Authentication required"), { code: -32000 });
                                        }
                                        if (initMode === "boom") {
                                            throw Object.assign(new Error("server exploded"), { code: -32603 });
                                        }
                                        return {
                                            info: { name: "AuthStub", version: "1.0.0" },
                                            authMethods: [{ type: "agent", methodId: "oauth", name: "OAuth" }],
                                        };
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool({ circuitBreaker: { threshold: 1, cooldownMs: 60_000 } });
        pool.register("authsvc", dummyLaunch("auth"));

        // 1. 连续多次 auth-required 握手失败：不打开熔断器，每次都能继续尝试
        for (let i = 0; i < 3; i++) {
            const err = await failure(() => pool.prompt("authsvc", { prompt: "hi", cwd: here, ownerKey: "o1", abortSignal: idle() }));
            expect(err.kind).toBe("auth-required");
            expect(pool.listSlots()[0].breakerOpenUntil).toBeUndefined();
            expect(pool.listSlots()[0].lastError?.kind).toBe("auth-required");
        }
        expect(initCalls).toBe(3);

        // 2. 非 auth-required 错误触发熔断打开（threshold=1）
        initMode = "boom";
        const boomErr = await failure(() => pool.prompt("authsvc", { prompt: "hi", cwd: here, ownerKey: "o1", abortSignal: idle() }));
        expect(boomErr.kind).toBe("other");
        expect(pool.listSlots()[0].breakerOpenUntil).toBeGreaterThan(Date.now());
        // 普通 prompt 被熔断拦截
        const blocked = await failure(() => pool.prompt("authsvc", { prompt: "hi", cwd: here, ownerKey: "o1", abortSignal: idle() }));
        expect(blocked.kind).toBe("circuit-open");

        // 3. loginHandle 重置并穿透已打开的熔断器
        initMode = "ok";
        const handle = await pool.loginHandle("authsvc");
        expect(handle.protocol).toBe("v2");
        expect(handle.authMethods.map((m) => m.id)).toEqual(["oauth"]);
        expect(pool.listSlots()[0].state).toBe("ready");
        expect(pool.listSlots()[0].breakerOpenUntil).toBeUndefined();
    }, 20000);

    it("I-4：openSession 与 applyOptions 支持 abort 与有界超时（回收晚到会话并重启卡住槽，不漏会话也不阻塞清扫）", async () => {
        let startGate: Deferred<void> | undefined;
        let setConfigGate: Deferred<void> | undefined;
        const closedSessions: string[] = [];
        let disposedCount = 0;
        let sessionSeq = 0;

        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string, params?: unknown) => {
                                    if (method === "initialize") {
                                        return { info: { name: "ControlStub", version: "1.0.0" } };
                                    }
                                    if (method === "session/close") {
                                        closedSessions.push((params as { sessionId: string }).sessionId);
                                        return {};
                                    }
                                    if (method === "session/set_config_option") {
                                        if (setConfigGate) await setConfigGate.promise;
                                        return {};
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    const starter = {
                                        withAdditionalDirectories: () => starter,
                                        start: async () => {
                                            if (startGate) await startGate.promise;
                                            const sid = `ctrl-${++sessionSeq}`;
                                            return {
                                                sessionId: sid,
                                                newSessionResponse: {
                                                    configOptions: [
                                                        {
                                                            configId: "model",
                                                            category: "model",
                                                            type: "select",
                                                            currentValue: "m1",
                                                            options: [
                                                                { value: "m1", name: "M1" },
                                                                { value: "m2", name: "M2" },
                                                            ],
                                                        },
                                                    ],
                                                },
                                                prompt: async () => ({ stopReason: "end_turn" }),
                                                nextUpdate: async () => ({ kind: "stop" as const, stopReason: "end_turn" }),
                                                dispose: () => {
                                                    disposedCount += 1;
                                                },
                                            };
                                        },
                                    };
                                    return starter;
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool({ handshakeTimeoutMs: 120, idleTimeoutMs: 0 });
        pool.register("ctrl", dummyLaunch("ctrl"));
        // 先完成建连，避免把握手时间算进控制操作测试
        await pool.testConnection("ctrl");

        // 1. openSession 期间 abort：立刻返回 cancelled，晚到的会话被关闭并 dispose
        startGate = deferred<void>();
        const acOpen = new AbortController();
        const openAbortedPending = pool.prompt("ctrl", { prompt: "x", cwd: here, ownerKey: "o1", abortSignal: acOpen.signal });
        await sleep(25);
        acOpen.abort();
        const openAborted = await openAbortedPending;
        expect(openAborted.cancelled).toBe(true);
        expect(openAborted.stopReason).toBe("cancelled");
        expect(pool.listSlots()[0].sessions).toBe(0);
        // 放行晚到的 builder.start()：应自动 session/close + dispose，不入池
        startGate.resolve();
        startGate = undefined;
        await sleep(30);
        expect(closedSessions).toContain("ctrl-1");
        expect(disposedCount).toBe(1);
        expect(pool.listSlots()[0].sessions).toBe(0);

        // 2. openSession 超时：报 timeout 并重启卡住的槽（disconnected），晚到会话被 dispose
        startGate = deferred<void>();
        const openTimeoutErr = await failure(() => pool.prompt("ctrl", { prompt: "x", cwd: here, ownerKey: "o2", abortSignal: idle() }));
        expect(openTimeoutErr.kind).toBe("timeout");
        expect(openTimeoutErr.message).toContain("session/new");
        await sleep(40);
        expect(pool.listSlots()[0].state).toBe("disconnected");
        startGate.resolve();
        startGate = undefined;
        await sleep(30);
        expect(disposedCount).toBe(2);

        // 3. applyOptions 期间 abort：立刻返回 cancelled 并主动释放新开会话（不泄漏孤儿会话）
        await pool.testConnection("ctrl");
        setConfigGate = deferred<void>();
        const acApply = new AbortController();
        const applyAbortedPending = pool.prompt("ctrl", {
            prompt: "x",
            cwd: here,
            ownerKey: "o3",
            abortSignal: acApply.signal,
            model: "m2",
        });
        await sleep(25);
        acApply.abort();
        const applyAborted = await applyAbortedPending;
        expect(applyAborted.cancelled).toBe(true);
        expect(applyAborted.stopReason).toBe("cancelled");
        expect(applyAborted.sessionId).toBe("");
        expect(pool.listSlots()[0].sessions).toBe(0);
        setConfigGate.resolve();
        setConfigGate = undefined;
        await sleep(30);
        expect(disposedCount).toBe(3);

        // 4. applyOptions 超时：报 timeout 并重启卡住的槽
        setConfigGate = deferred<void>();
        const applyTimeoutErr = await failure(() =>
            pool.prompt("ctrl", { prompt: "x", cwd: here, ownerKey: "o4", abortSignal: idle(), model: "m2" }),
        );
        expect(applyTimeoutErr.kind).toBe("timeout");
        await sleep(40);
        expect(pool.listSlots()[0].state).toBe("disconnected");
        setConfigGate.resolve();
        setConfigGate = undefined;
    }, 20000);

    it("I-10：sweepAllIdle 遇到挂死的 connection.close() 时按上限放行，不阻塞后续槽清扫，也不把 sweeping 卡死为 true", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "SweepStub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool({ idleTimeoutMs: 50, sweepIntervalMs: 0 });
        pool.register("hung", dummyLaunch("hung"));
        pool.register("healthy", dummyLaunch("healthy"));
        await pool.testConnection("hung");
        await pool.testConnection("healthy");

        // 篡改 hung 槽的 connection.close 使其永不 resolve（保留原始 close 以便测试结束真实回收子进程）
        const slotsMap = (pool as unknown as { slots: Map<string, { connection: { close: () => Promise<unknown> }; lastActivityAt: number }> }).slots;
        const hungSlot = slotsMap.get("hung")!;
        const healthySlot = slotsMap.get("healthy")!;
        const origHungClose = hungSlot.connection.close.bind(hungSlot.connection);
        const origHealthyClose = healthySlot.connection.close.bind(healthySlot.connection);
        let healthyClosed = false;
        hungSlot.connection.close = () => new Promise(() => {});
        healthySlot.connection.close = () => {
            healthyClosed = true;
            return Promise.resolve({ code: 0, signal: null });
        };

        try {
            vi.useFakeTimers();
            const past = Date.now() - 10_000;
            hungSlot.lastActivityAt = past;
            healthySlot.lastActivityAt = past;
            const sweepPromise = (pool as unknown as { sweepAllIdle: () => Promise<void> }).sweepAllIdle();
            // 推进超过 10s connection.close 上限：hung 槽超时降级，继续清扫 healthy 槽，sweeping 必须复位为 false
            await vi.advanceTimersByTimeAsync(11_000);
            await sweepPromise;
            vi.useRealTimers();

            expect(healthyClosed).toBe(true);
            expect(pool.listSlots().every((s) => s.state === "disconnected")).toBe(true);
            expect((pool as unknown as { sweeping: boolean }).sweeping).toBe(false);
        } finally {
            vi.useRealTimers();
            await Promise.allSettled([origHungClose(), origHealthyClose()]);
        }
    }, 20000);

    it("Minor 47 & Minor 48：drainStaleV2Updates 记录 plan_update 的 planId 使下轮 plan_removed 生效；fail() 落盘已缓冲的 assistant 文本", async () => {
        let queuedStale: Array<Record<string, unknown>> = [];
        let pendingTurnMessages: Array<Record<string, unknown>> = [];
        let liveQueue: Array<Record<string, unknown>> = [];
        let failTurnAfterStream = false;
        let liveFailAfterDrain = false;

        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "V2Stub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    const starter = {
                                        withAdditionalDirectories: () => starter,
                                        start: async () => ({
                                            sessionId: "v2-s1",
                                            newSessionResponse: {},
                                            prompt: async () => {
                                                liveQueue.push(...pendingTurnMessages.splice(0));
                                                if (failTurnAfterStream) {
                                                    failTurnAfterStream = false;
                                                    liveFailAfterDrain = true;
                                                }
                                                return { messageId: "m1" };
                                            },
                                            nextUpdate: async (signal?: AbortSignal) => {
                                                if (queuedStale.length > 0) {
                                                    return queuedStale.shift() as never;
                                                }
                                                if (liveQueue.length > 0) {
                                                    return liveQueue.shift() as never;
                                                }
                                                if (liveFailAfterDrain) {
                                                    liveFailAfterDrain = false;
                                                    throw new Error("stream broke mid-turn");
                                                }
                                                if (signal?.aborted) throw new Error("aborted");
                                                return await new Promise<never>((resolve, reject) => {
                                                    const onAbort = () => {
                                                        clearInterval(poll);
                                                        reject(new Error("aborted"));
                                                    };
                                                    signal?.addEventListener("abort", onAbort, { once: true });
                                                    const poll = setInterval(() => {
                                                        if (liveQueue.length > 0) {
                                                            clearInterval(poll);
                                                            signal?.removeEventListener("abort", onAbort);
                                                            resolve(liveQueue.shift() as never);
                                                        } else if (liveFailAfterDrain) {
                                                            clearInterval(poll);
                                                            signal?.removeEventListener("abort", onAbort);
                                                            liveFailAfterDrain = false;
                                                            reject(new Error("stream broke mid-turn"));
                                                        }
                                                    }, 5);
                                                    poll.unref?.();
                                                });
                                            },
                                            dispose: () => {},
                                        }),
                                    };
                                    return starter;
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool({ idleTimeoutMs: 0 });
        pool.register("v2s", dummyLaunch("v2s"));

        // Turn 1：正常完成建立会话
        pendingTurnMessages = [{ kind: "stop", stopReason: "end_turn" }];
        const t1 = await pool.prompt("v2s", { prompt: "t1", cwd: here, ownerKey: "o1", abortSignal: idle() });

        // Minor 47：回合间残留一条 plan_update(planId:"p-inter")，Turn 2 收到 plan_removed(planId:"p-inter") 应正常发出 removed 事件
        queuedStale = [
            {
                kind: "session_update",
                update: { sessionUpdate: "plan_update", plan: { planId: "p-inter", type: "items", entries: [] } },
            },
        ];
        pendingTurnMessages = [
            {
                kind: "session_update",
                update: { sessionUpdate: "plan_removed", planId: "p-inter" },
            },
            { kind: "stop", stopReason: "end_turn" },
        ];
        const t2Events: AcpPromptEvent[] = [];
        await pool.prompt("v2s", {
            prompt: "t2",
            cwd: here,
            ownerKey: "o1",
            sessionId: t1.sessionId,
            abortSignal: idle(),
            onEvent: (e) => t2Events.push(e),
        });
        expect(t2Events.some((e) => e.kind === "plan" && e.removed === true)).toBe(true);

        // Minor 48：回合中途收到 assistant 文本分块后流报错 → fail() 必须先 flushAll() 把已缓冲文本作为 assistant_message 交出
        pendingTurnMessages = [
            {
                kind: "session_update",
                update: { sessionUpdate: "agent_message_chunk", messageId: "m-partial", content: { type: "text", text: "已收到的半截回复" } },
            },
        ];
        failTurnAfterStream = true;
        const failEvents: AcpPromptEvent[] = [];
        const err = await failure(() =>
            pool.prompt("v2s", {
                prompt: "t3",
                cwd: here,
                ownerKey: "o1",
                sessionId: t1.sessionId,
                abortSignal: idle(),
                onEvent: (e) => failEvents.push(e),
            }),
        );
        expect(err.message).toContain("stream broke mid-turn");
        const flushedMsgs = failEvents.filter(
            (e): e is Extract<AcpPromptEvent, { kind: "assistant_message" }> => e.kind === "assistant_message",
        );
        expect(flushedMsgs).toHaveLength(1);
        expect(flushedMsgs[0].blocks).toEqual([{ type: "text", text: "已收到的半截回复" }]);
    }, 20000);

    it("域 2 #4 & #5：v2 远端已关闭会话摘除防反复撞墙、业务错误含 connection closed 不误判断连、v2 state_update(idle) 先到不掩盖 prompt 拒绝", async () => {
        let promptMode: "ok" | "remote-closed" | "biz-closed-code" | "biz-closed-text" | "transport-closed" | "idle-before-reject" | "idle-before-resolve" = "ok";
        let setConfigClosed = false;
        let promptCalls = 0;
        let disposedCount = 0;
        let sessionSeq = 0;

        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string) => {
                                    if (method === "initialize") return { info: { name: "V2EdgeStub", version: "1.0.0" } };
                                    if (method === "session/set_config_option" && setConfigClosed) {
                                        throw Object.assign(new Error("Session not found"), { code: -32002 });
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    const starter = {
                                        withAdditionalDirectories: () => starter,
                                        start: async () => {
                                            const sid = `v2-edge-${++sessionSeq}`;
                                            let queue: Array<Record<string, unknown>> = [];
                                            let wake: (() => void) | undefined;
                                            const push = (msg: Record<string, unknown>) => {
                                                queue.push(msg);
                                                wake?.();
                                                wake = undefined;
                                            };
                                            return {
                                                sessionId: sid,
                                                newSessionResponse: {
                                                    configOptions: [
                                                        {
                                                            configId: "model",
                                                            category: "model",
                                                            type: "select",
                                                            currentValue: "m1",
                                                            options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
                                                        },
                                                    ],
                                                },
                                                prompt: async () => {
                                                    promptCalls += 1;
                                                    if (promptMode === "remote-closed") {
                                                        throw Object.assign(new Error("Session not found"), { code: -32002 });
                                                    }
                                                    if (promptMode === "biz-closed-code") {
                                                        throw Object.assign(new Error("Upstream connection closed by peer"), { code: -32603 });
                                                    }
                                                    if (promptMode === "biz-closed-text") {
                                                        throw new Error("Upstream HTTP connection closed unexpectedly");
                                                    }
                                                    if (promptMode === "transport-closed") {
                                                        throw new Error("ACP connection closed");
                                                    }
                                                    if (promptMode === "idle-before-reject") {
                                                        // 模拟 v2 竞态：state_update(idle) 先于 session/prompt RPC 拒绝到达
                                                        push({ kind: "stop", stopReason: "end_turn" });
                                                        await sleep(25);
                                                        throw Object.assign(new Error("Authentication required"), { code: -32000 });
                                                    }
                                                    if (promptMode === "idle-before-resolve") {
                                                        // 模拟正常 v2：state_update(idle) 先于 session/prompt RPC 应答到达
                                                        push({
                                                            kind: "session_update",
                                                            update: { sessionUpdate: "agent_message_chunk", messageId: "m-ok", content: { type: "text", text: "ok-after-idle" } },
                                                        });
                                                        push({ kind: "stop", stopReason: "end_turn" });
                                                        await sleep(25);
                                                        return { messageId: "m-ok" };
                                                    }
                                                    push({ kind: "stop", stopReason: "end_turn" });
                                                    return { messageId: "m-1" };
                                                },
                                                nextUpdate: async (signal?: AbortSignal) => {
                                                    if (queue.length > 0) return queue.shift() as never;
                                                    if (signal?.aborted) throw new Error("aborted");
                                                    return await new Promise<never>((resolve, reject) => {
                                                        const onAbort = () => {
                                                            wake = undefined;
                                                            reject(new Error("aborted"));
                                                        };
                                                        signal?.addEventListener("abort", onAbort, { once: true });
                                                        wake = () => {
                                                            signal?.removeEventListener("abort", onAbort);
                                                            resolve(queue.shift() as never);
                                                        };
                                                    });
                                                },
                                                dispose: () => {
                                                    disposedCount += 1;
                                                },
                                            };
                                        },
                                    };
                                    return starter;
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool({ idleTimeoutMs: 0 });
        pool.register("v2edge", dummyLaunch("v2edge"));

        // 1. 正常建会话（Turn 1）
        const t1 = await pool.prompt("v2edge", { prompt: "hi", cwd: here, ownerKey: "o1", abortSignal: idle() });
        expect(pool.listSlots()[0].sessions).toBe(1);

        // 2. #4b：活槽上的业务错误文案含 "connection closed"（带 JSON-RPC 码或业务前缀）不得误判为 connection-closed
        promptMode = "biz-closed-code";
        const bizCodeErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "biz1", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() }),
        );
        expect(bizCodeErr.kind).toBe("other");
        expect(pool.listSlots()[0].state).toBe("ready");
        expect(pool.listSlots()[0].sessions).toBe(1);

        promptMode = "biz-closed-text";
        const bizTextErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "biz2", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() }),
        );
        expect(bizTextErr.kind).toBe("other");
        expect(pool.listSlots()[0].sessions).toBe(1);

        // 3. #5：v2 下 state_update(idle) 先到、prompt 随后拒绝（-32000）→ 必须报出拒绝而非被 idle 掩盖成成功
        promptMode = "idle-before-reject";
        const raceErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "race", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() }),
        );
        expect(raceErr.kind).toBe("auth-required");

        // 3b. 正常 v2 下 state_update(idle) 先到、prompt 随后正常应答 → 正常完成并返回文本
        promptMode = "idle-before-resolve";
        const okAfterIdle = await pool.prompt("v2edge", { prompt: "race-ok", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() });
        expect(okAfterIdle.stopReason).toBe("end_turn");
        expect(okAfterIdle.text).toBe("ok-after-idle");

        // 4. #4a：v2 远端已关闭会话（-32002）→ 立刻摘除并 dispose，本次报 unknown-session，后续续接不再撞到远端
        promptMode = "remote-closed";
        const closedErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "dead", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() }),
        );
        expect(closedErr.kind).toBe("unknown-session");
        expect(pool.listSlots()[0].sessions).toBe(0);
        expect(disposedCount).toBe(1);
        const callsBeforeRetry = promptCalls;
        const retryErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "dead2", cwd: here, ownerKey: "o1", sessionId: t1.sessionId, abortSignal: idle() }),
        );
        expect(retryErr.kind).toBe("unknown-session");
        expect(promptCalls).toBe(callsBeforeRetry);

        // 4b. applyOptions（session/set_config_option）收到 -32002 同样摘除已关闭会话
        promptMode = "ok";
        const t2 = await pool.prompt("v2edge", { prompt: "fresh", cwd: here, ownerKey: "o1", abortSignal: idle() });
        setConfigClosed = true;
        const optClosedErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "opt", cwd: here, ownerKey: "o1", sessionId: t2.sessionId, model: "m2", abortSignal: idle() }),
        );
        expect(optClosedErr.kind).toBe("unknown-session");
        expect(pool.listSlots()[0].sessions).toBe(0);
        expect(disposedCount).toBe(2);
        setConfigClosed = false;

        // 5. #4b 对照：真实 SDK 传输层断连（无 JSON-RPC 码且命中传输层断连前缀）仍归类为 connection-closed
        const t3 = await pool.prompt("v2edge", { prompt: "fresh2", cwd: here, ownerKey: "o1", abortSignal: idle() });
        promptMode = "transport-closed";
        const transportErr = await failure(() =>
            pool.prompt("v2edge", { prompt: "drop", cwd: here, ownerKey: "o1", sessionId: t3.sessionId, abortSignal: idle() }),
        );
        expect(transportErr.kind).toBe("connection-closed");
    }, 20000);

    it("P-20(扩) killAllSync：同步强杀在册真实 agent 子进程并清空 slots", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string) => {
                                    if (method === "initialize") {
                                        return { info: { name: "SyncKillStub", version: "1.0.0" }, authMethods: [] };
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const pool = newUnitPool();
        pool.register("sync-agent", dummyLaunch("sync-kill"));
        await pool.testConnection("sync-agent");
        const slotBefore = pool.listSlots().find((s) => s.alias === "sync-agent");
        expect(slotBefore?.state).toBe("ready");
        const pid = slotBefore?.pid;
        expect(pid).toBeGreaterThan(0);

        // 同步强杀：立即清空槽位，且真实子进程被 SIGKILL 结束
        pool.killAllSync();
        expect(pool.listSlots().find((s) => s.alias === "sync-agent")?.state).toBe("disconnected");
        await vi.waitFor(() => {
            let errCode: string | undefined;
            try {
                process.kill(pid!, 0);
            } catch (err) {
                errCode = (err as NodeJS.ErrnoException).code;
            }
            expect(errCode).toBe("ESRCH");
        }, { timeout: 2_000 });
    }, 10000);

    it("回归：killAllSync 透传 options 给 connection.killSync，且能同步强杀正在 connecting 握手期的子进程（含 pid > 0 守卫）", async () => {
        // 1. 正在 connecting 握手期（initialize 永不返回）的真实子进程，在调用 killAllSync() 后必须立即被同步强杀
        let handshakeStarted!: () => void;
        const handshakeReady = new Promise<void>((r) => {
            handshakeStarted = r;
        });
        const stubHangSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string) => {
                                    if (method === "initialize") {
                                        handshakeStarted();
                                        return await new Promise(() => {});
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubHangSdk);

        const pool = newUnitPool({ handshakeTimeoutMs: 30_000 });
        let childPid = 0;
        pool.register("hang-connecting", {
            command: process.execPath,
            args: ["-e", "console.error('PID:' + process.pid); setInterval(() => {}, 1000)"],
            protocol: "v2",
        });
        const connectingPromise = pool.testConnection("hang-connecting").catch((e) => e);
        await handshakeReady;
        // 通过 stderr 捕获或等短暂输出拿不到也可通过 spawnSyncMock 透传验证；这里直接用 options 透传验证同步强杀被触发
        const winSpawnSyncMock = vi.fn(() => ({ status: 0 }) as any);
        pool.killAllSync({ platform: "win32", spawnSyncImpl: winSpawnSyncMock as any });
        expect(winSpawnSyncMock).toHaveBeenCalledTimes(1);
        const calledArgs = winSpawnSyncMock.mock.calls[0] as unknown[];
        expect(calledArgs[1]).toEqual(["/PID", expect.stringMatching(/^[1-9]\d*$/), "/T", "/F"]);
        childPid = Number((calledArgs[1] as string[])[1]);
        expect(childPid).toBeGreaterThan(0);
        // 测试中用 win32 stub 拦截了真实 kill，手动清理该测试子进程并等待连接错误收敛
        try {
            process.kill(childPid, "SIGKILL");
        } catch {
            /* ignore */
        }
        await connectingPromise;

        // 2. 已就绪槽位：killAllSync(options) 必须透传 options 到 slot.connection.killSync(options)
        const stubReadySdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string) => (method === "initialize" ? { info: { name: "ReadyStub", version: "1.0.0" }, authMethods: [] } : {}),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubReadySdk);
        const pool2 = newUnitPool();
        pool2.register("ready-opt", dummyLaunch("ready-opt"));
        await pool2.testConnection("ready-opt");
        const readyPid = pool2.listSlots().find((s) => s.alias === "ready-opt")?.pid!;
        expect(readyPid).toBeGreaterThan(0);
        const readySpawnSync = vi.fn(() => ({ status: 0 }) as any);
        pool2.killAllSync({ platform: "win32", spawnSyncImpl: readySpawnSync as any });
        expect(readySpawnSync).toHaveBeenCalledTimes(1);
        expect(readySpawnSync.mock.calls[0]?.[1]).toEqual(["/PID", String(readyPid), "/T", "/F"]);
        try {
            process.kill(readyPid, "SIGKILL");
        } catch {
            /* ignore */
        }

        // 3. 回退分支（无 connection.killSync）：pid <= 0 不调用 taskkill；Windows status !== 0 回退 process.kill(pid, "SIGKILL")
        const pool3 = newUnitPool();
        const slotsMap = (pool3 as unknown as { slots: Map<string, any> }).slots;
        const zeroPidSpawnSync = vi.fn(() => ({ status: 0 }) as any);
        slotsMap.set("bad-pid", {
            connection: { pid: 0 },
            sessions: new Map(),
            chains: new Map(),
            lastActivityAt: Date.now(),
            inFlightOps: 0,
        });
        pool3.killAllSync({ platform: "win32", spawnSyncImpl: zeroPidSpawnSync as any });
        expect(zeroPidSpawnSync).not.toHaveBeenCalled();

        const failSpawnSync = vi.fn(() => ({ status: 1 }) as any);
        const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        try {
            slotsMap.set("fallback-win", {
                connection: { pid: 77777 },
                sessions: new Map(),
                chains: new Map(),
                lastActivityAt: Date.now(),
                inFlightOps: 0,
            });
            pool3.killAllSync({ platform: "win32", spawnSyncImpl: failSpawnSync as any });
            expect(failSpawnSync).toHaveBeenCalledTimes(1);
            expect(processKillSpy).toHaveBeenCalledWith(77777, "SIGKILL");
        } finally {
            processKillSpy.mockRestore();
        }
    }, 10000);
});

describe("acp-agents session-pool（端到端，真实子进程 + stdio NDJSON）", () => {
    const pools: AcpSessionPool[] = [];
    type PoolOptions = NonNullable<ConstructorParameters<typeof AcpSessionPool>[0]>;
    const newPool = (idleTimeoutMs?: number, onPermission?: PoolOptions["onPermission"], extra: Partial<PoolOptions> = {}) => {
        const pool = new AcpSessionPool({ idleTimeoutMs, onPermission, ...extra });
        pools.push(pool);
        return pool;
    };
    afterEach(async () => {
        // 等子进程真的退出：用例之间不串台、不留残留进程
        await Promise.all(pools.splice(0).map((pool) => pool.closeAll()));
    });

    /** 发一轮 prompt 的最简形态；ownerKey 默认随 alias 区分，需要时显式传。 */
    const call = (pool: AcpSessionPool, alias: string, prompt: string, extra: Partial<PromptInput> = {}) =>
        pool.prompt(alias, { prompt, cwd: here, ownerKey: `owner-${alias}`, abortSignal: idle(), ...extra });

    it("echo：握手 + session/new + 更新流聚合为最终文本，结果带会话句柄", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const events: AcpPromptEvent[] = [];
        const outcome = await call(pool, "echo", "查找所有 TODO", { onEvent: (event) => events.push(event) });
        expect(outcome.stopReason).toBe("end_turn");
        expect(outcome.cancelled).toBe(false);
        // 三段 chunk 被拼接：前缀 + 原样回显的 prompt + agent 侧的会话内条数
        expect(outcome.text).toBe("回复(echo)：查找所有 TODO｜本会话第 1 条");
        expect(outcome.turn).toBe(1);
        expect(outcome.sessionId).toMatch(/^s-/);
        // tool_call + tool_call_update 两条进度
        const progress = events.filter((e) => e.kind === "tool_call");
        expect(progress.map((e) => e.title)).toEqual(["搜索仓库", "搜索仓库"]);
        expect(progress.map((e) => e.status)).toEqual(["in_progress", "completed"]);
    }, 20000);

    it("不带 sessionId：同一会话里每次调用都新开 agent 会话，互不带入历史", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "任务一");
        const second = await call(pool, "echo", "无关的任务二");
        expect(second.sessionId).not.toBe(first.sessionId);
        // agent 侧每个会话都只见过一条：前一个任务的历史没有带过来
        expect([first.turn, second.turn]).toEqual([1, 1]);
        expect(second.text).toBe("回复(echo)：无关的任务二｜本会话第 1 条");
    }, 20000);

    it("带 sessionId：续接同一个 agent 会话，上下文连续（agent 侧记到第 2 条）", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "先分析");
        const second = await call(pool, "echo", "照分析去改", { sessionId: first.sessionId });
        expect(second.sessionId).toBe(first.sessionId);
        expect(second.turn).toBe(2);
        expect(second.text).toBe("回复(echo)：照分析去改｜本会话第 2 条");
    }, 20000);

    it("续接沿用会话创建时的工作目录：传了别的 cwd 也不换（结果如实带出实际目录）", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "先分析");
        const second = await call(pool, "echo", "续接", { sessionId: first.sessionId, cwd: "/tmp" });
        expect(second.sessionId).toBe(first.sessionId);
        expect(second.cwd).toBe(here);
    }, 20000);

    it("别的 seedagent 会话拿同一个 sessionId 续接不到（会话即命名空间）", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "x", { ownerKey: "A" });
        await expect(call(pool, "echo", "y", { ownerKey: "B", sessionId: first.sessionId })).rejects.toThrow(/不存在或已回收/);
    }, 20000);

    it("未知的 sessionId：报错并提示怎么继续，不悄悄新开", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        await expect(call(pool, "echo", "x", { sessionId: "s-never-existed" })).rejects.toThrow(/请不带 sessionId 重试/);
    }, 20000);

    it("并发：同一会话里两次新开调用同时执行互不排队，且落在同一个 agent 子进程里", async () => {
        const pool = newPool();
        pool.register("rdv", spawnOptions("rendezvous"));
        // rendezvous 模式：每个回合要等「另一个 session 的回合也开跑了」才结束；
        // 被串行化的话第一个等不到对方，只能超时回 TIMEOUT
        const [x, y] = await Promise.all([call(pool, "rdv", "a"), call(pool, "rdv", "b")]);
        expect([x.text, y.text]).toEqual(["STARTED:a\ndone:a", "STARTED:b\ndone:b"]);
        expect(x.sessionId).not.toBe(y.sessionId);
        // 两次调用 + 这次查询的三个 session 都在同一个 agent 进程里：
        // 并发首连没有各拉一个子进程，更新流也没有在两个 session 间串线
        const stats = JSON.parse((await call(pool, "rdv", STATS_PROMPT)).text);
        expect(stats.sessions[x.sessionId]).toBe(1);
        expect(stats.sessions[y.sessionId]).toBe(1);
        expect(Object.keys(stats.sessions)).toHaveLength(3);
    }, 20000);

    it("同一 sessionId 的并发调用串行执行：agent 侧不出现回合重叠", async () => {
        const pool = newPool();
        pool.register("slow", spawnOptions("slow"));
        const first = await call(pool, "slow", "a");
        const [x, y] = await Promise.all([
            call(pool, "slow", "b", { sessionId: first.sessionId }),
            call(pool, "slow", "c", { sessionId: first.sessionId }),
        ]);
        // slow 模式下若两轮重叠，agent 会直接回 OVERLAP
        expect([x.text, y.text]).toEqual(["done:b", "done:c"]);
        expect([x.turn, y.turn]).toEqual([2, 3]);
    }, 20000);

    it("闲置回收：超时的会话先在 agent 侧 session/close，再不可续接", async () => {
        const pool = newPool(60);
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "旧任务");
        await sleep(120);
        // 下一次调用顺带清扫
        await call(pool, "echo", "新任务");
        const stats = JSON.parse((await call(pool, "echo", STATS_PROMPT)).text);
        expect(stats.closed).toEqual([first.sessionId]);
        await expect(call(pool, "echo", "续接旧任务", { sessionId: first.sessionId })).rejects.toThrow(/不存在或已回收/);
    }, 20000);

    it("idleTimeoutMs 为 0：不回收，旧会话一直可续接", async () => {
        const pool = newPool(0);
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "旧任务");
        await sleep(120);
        await call(pool, "echo", "新任务");
        const stats = JSON.parse((await call(pool, "echo", STATS_PROMPT)).text);
        expect(stats.closed).toEqual([]);
        expect((await call(pool, "echo", "续接", { sessionId: first.sessionId })).turn).toBe(2);
    }, 20000);

    it("取消：abort 后发 session/cancel 并以 cancelled 落幕（hang 模式不响应，靠宽限兜底）", async () => {
        const pool = newPool();
        pool.register("hang", spawnOptions("hang"));
        const controller = new AbortController();
        const pending = call(pool, "hang", "永不返回", { abortSignal: controller.signal });
        // 避免 pending 在 sleep 期间提前拒绝触发 Unhandled Rejection（下方 await pending 仍照常抛出原错）
        pending.catch(() => {});
        // 给握手 + session/new + prompt 发出的时间（探针实测全链路 ~300ms）
        await sleep(800);
        controller.abort();
        const outcome = await pending;
        expect(outcome.cancelled).toBe(true);
        expect(outcome.stopReason).toBe("cancelled");
        expect(outcome.sessionId).toMatch(/^s-/);
    }, 20000);

    it("反向权限请求：client 侧 onPermission 的裁决回到 agent（allow）", async () => {
        const pool = newPool(undefined, async () => ({ outcome: "selected", optionId: "allow" }));
        pool.register("permission", spawnOptions("permission"));
        const outcome = await call(pool, "permission", "写文件");
        expect(outcome.text).toBe("permission→allowed");
        expect(outcome.stopReason).toBe("end_turn");
    }, 20000);

    it("反向权限请求：client 侧 onPermission 选 reject，agent 收到拒绝", async () => {
        const pool = newPool(undefined, async () => ({ outcome: "selected", optionId: "reject" }));
        pool.register("permission", spawnOptions("permission"));
        const outcome = await call(pool, "permission", "写文件");
        expect(outcome.text).toBe("permission→rejected");
    }, 20000);

    it("反向权限请求：未注册 onPermission 时 client 回 -32601（经 RequestError 原样过线），agent 的 prompt 失败", async () => {
        const pool = newPool();
        const frames: Array<{ dir: string; payload: unknown }> = [];
        const poolWithFrames = new AcpSessionPool({ onFrame: (_alias, dir, payload) => frames.push({ dir, payload }) });
        pools.push(poolWithFrames);
        poolWithFrames.register("permission", spawnOptions("permission"));
        await expect(call(poolWithFrames, "permission", "写文件")).rejects.toThrow();
        const errResp = frames.find((f) => f.dir === "send" && typeof (f.payload as { error?: { code?: unknown } })?.error?.code === "number");
        expect((errResp?.payload as { error: { code: number } }).error.code).toBe(-32601);
        await pool.closeAll();
    }, 20000);

    it("启动失败：命令不存在时握手报错并带出可读原因（不挂死）", async () => {
        const pool = newPool();
        pool.register("ghost", { command: "/nonexistent/acp-agent-binary", args: [] });
        await expect(call(pool, "ghost", "x")).rejects.toThrow(/无法启动 ACP agent.*命令不存在或没有执行权限/s);
    }, 20000);

    // ─── 协议版本：v2 优先，对端不是 v2 时回退 v1 ───────────────────────────

    /** agent 侧记到的协议版本（__stats__ 的 sessionProtocols）：协商结果的直接证据。 */
    const protocolOfAgent = async (pool: AcpSessionPool, alias: string, sessionId: string) =>
        (JSON.parse((await call(pool, alias, STATS_PROMPT)).text) as { sessionProtocols: Record<string, string> }).sessionProtocols[
            sessionId
        ];

    it("双栈对端（同 claude / codex）：协商到 ACP v2；整条 agent_message 替换同号分块，文本不重复", async () => {
        const pool = newPool();
        pool.register("dual", spawnOptions("echo"));
        const events: AcpPromptEvent[] = [];
        const outcome = await call(pool, "dual", "查 TODO", { onEvent: (event) => events.push(event) });
        // v2 下 agent 先发两段分块、再发同一条消息的整条内容：只认整条（追加会得到重复文本）
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(outcome.stopReason).toBe("end_turn");
        expect(events.filter((e) => e.kind === "tool_call").map((e) => e.status)).toEqual(["in_progress", "completed"]);
        expect(await protocolOfAgent(pool, "dual", outcome.sessionId)).toBe("v2");
    }, 20000);

    it("多消息交错：按消息号聚合，按首次出现的顺序拼接", async () => {
        const pool = newPool();
        pool.register("multi", spawnOptions("multi"));
        expect((await call(pool, "multi", "x")).text).toBe("A1A2B1");
    }, 20000);

    it("v1-only 对端（同 gemini --acp）：v2 握手被拒后回退 v1，结果与 v2 路径一致", async () => {
        const pool = newPool();
        pool.register("legacy", spawnOptions("echo", "v1"));
        const outcome = await call(pool, "legacy", "查 TODO");
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(outcome.stopReason).toBe("end_turn");
        expect(await protocolOfAgent(pool, "legacy", outcome.sessionId)).toBe("v1");
    }, 20000);

    it("挂了官方路由器但只注册 v1 的对端：同样回退 v1（谈回 v1 后回的是 v1 形状的应答）", async () => {
        const pool = newPool();
        pool.register("r1", spawnOptions("echo", "router-v1"));
        const outcome = await call(pool, "r1", "查 TODO");
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(await protocolOfAgent(pool, "r1", outcome.sessionId)).toBe("v1");
    }, 20000);

    it("对端按规范拒绝 v2（-32022，data.supported:[1] = 只认 v1）→ 回退 v1", async () => {
        const pool = newPool();
        pool.register("picky", spawnOptions("echo", "rejects-v2"));
        const outcome = await call(pool, "picky", "查 TODO");
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(await protocolOfAgent(pool, "picky", outcome.sessionId)).toBe("v1");
    }, 20000);

    it("对端拒绝 v2 但也不认 v1（data.supported:[3]）：换了版本也没用，不回退、只拉一次子进程", async () => {
        const pool = newPool();
        const counting = countingAgent("echo");
        pool.register("future", { ...counting.options, env: { ACP_FAKE_PROTOCOLS: "rejects-all" } });
        await expect(call(pool, "future", "x")).rejects.toThrow(/不支持 ACP v2.*Unsupported protocol version/s);
        expect(startCount(counting.countFile)).toBe(1);
    }, 20000);

    it("配置强制 protocol: v1（双栈 agent 的 v2 模式出问题时的逃生门）→ 不试探 v2，直接 v1，只拉一次子进程", async () => {
        const pool = newPool();
        const counting = countingAgent("echo");
        pool.register("forced", { ...counting.options, protocol: "v1" });
        const outcome = await call(pool, "forced", "查 TODO");
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(await protocolOfAgent(pool, "forced", outcome.sessionId)).toBe("v1");
        expect(startCount(counting.countFile)).toBe(1);
    }, 20000);

    it("配置强制 protocol: v2 而对端只认 v1 → 握手失败，不回退（强制就是强制）", async () => {
        const pool = newPool();
        pool.register("forced2", { ...spawnOptions("echo", "v1"), protocol: "v2" });
        await expect(call(pool, "forced2", "x")).rejects.toThrow(/不支持 ACP v2/);
    }, 20000);

    it("只认 v2 的对端：按 v2 连上（v1 路径根本不发）", async () => {
        const pool = newPool();
        const counting = countingAgent("echo");
        pool.register("strict", { ...counting.options, env: { ACP_FAKE_PROTOCOLS: "v2" } });
        const outcome = await call(pool, "strict", "查 TODO");
        expect(outcome.text).toBe("回复(echo)：查 TODO｜本会话第 1 条");
        expect(await protocolOfAgent(pool, "strict", outcome.sessionId)).toBe("v2");
        expect(startCount(counting.countFile)).toBe(1);
    }, 20000);

    it("回退只发生在首连：v1-only 对端首连拉起 2 个子进程（v2 试探 + v1），之后复用连接", async () => {
        const pool = newPool();
        const counting = countingAgent("echo");
        pool.register("legacy", { ...counting.options, env: { ACP_FAKE_PROTOCOLS: "v1" } });
        const first = await call(pool, "legacy", "第一轮");
        const second = await call(pool, "legacy", "第二轮", { sessionId: first.sessionId });
        expect([first.turn, second.turn]).toEqual([1, 2]);
        expect(startCount(counting.countFile)).toBe(2);
    }, 20000);

    it("与协议版本无关的握手失败不回退：子进程起来即死只拉一次", async () => {
        const pool = newPool();
        const dying = countingAgent("echo", 3);
        pool.register("dying", dying.options);
        await expect(call(pool, "dying", "x")).rejects.toThrow(/启动后即退出/);
        expect(startCount(dying.countFile)).toBe(1);
    }, 20000);

    /** 读出 fake agent 的状态（agent 侧视角）。 */
    const statsOf = async (pool: AcpSessionPool, alias: string) => {
        const outcome = await call(pool, alias, STATS_PROMPT);
        return JSON.parse(outcome.text.slice(outcome.text.indexOf("{"), outcome.text.lastIndexOf("}") + 1)) as Record<string, any>;
    };
    /** 轮询到条件成立（最多 maxMs），用于等「进程退出 → 槽作废」这类异步收尾。 */
    async function until(condition: () => boolean | Promise<boolean>, maxMs = 4000): Promise<void> {
        const deadline = Date.now() + maxMs;
        while (Date.now() < deadline) {
            if (await condition()) return;
            await sleep(25);
        }
        throw new Error("until: 超时未满足");
    }
    const failure = async (run: () => Promise<unknown>): Promise<AcpPromptError> => {
        const error = await run().catch((e) => e);
        expect(error).toBeInstanceOf(AcpPromptError);
        return error as AcpPromptError;
    };

    it("槽状态：登记未连 = disconnected；连上后 = ready 并带协议 / 自述 / 会话数；closeAll 后回到 disconnected", async () => {
        const changes: string[] = [];
        const pool = newPool(undefined, undefined, { onSlotChange: (info) => changes.push(`${info.alias}:${info.state}:${info.sessions}:${info.busySessions}`) });
        pool.register("echo", spawnOptions("echo"));
        expect(pool.listSlots()).toEqual([expect.objectContaining({ alias: "echo", state: "disconnected", sessions: 0, busySessions: 0 })]);
        await call(pool, "echo", "你好");
        expect(pool.listSlots()).toEqual([
            expect.objectContaining({
                alias: "echo",
                state: "ready",
                protocol: "v2",
                agentInfo: { name: "fake-agent", version: "0.0.0" },
                pid: expect.any(Number),
                sessions: 1,
                busySessions: 0,
            }),
        ]);
        // 状态变化的完整轨迹：连接中 → 连接建立 → 在途（busy=1）→ 收尾（busy=0）
        expect(changes).toEqual(["echo:connecting:0:0", "echo:ready:0:0", "echo:ready:1:1", "echo:ready:1:0"]);
        await pool.closeAll();
        expect(pool.listSlots()[0].state).toBe("disconnected");
    });

    it("图片与附加目录：图片作为内容块排在文本之后到达 agent，附加目录进 session/new（相对路径被丢弃）", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const extra = mkdtempSync(join(tmpdir(), "acp-extra-"));
        tempDirs.push(extra);
        await call(pool, "echo", "看图", { images: [{ data: "aGVsbG8=", mimeType: "image/png" }], addDirs: [extra, "relative/dir"] });
        const stats = await statsOf(pool, "echo");
        expect(stats.promptHistory[0][0]).toEqual([{ type: "text", text: "看图" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
        expect(stats.sessionNew[0].additionalDirectories).toEqual([extra]);
    });

    for (const protocol of ["v2", "v1"] as const) {
        it(`rich（${protocol}）：标准 ContentBlock thought 进事件且不重复；content/diff/terminal/session、部分工具更新、notice/plan/compaction/分组选项更新全交出`, async () => {
            const pool = newPool();
            pool.register("rich", { ...spawnOptions("rich", protocol), protocol });
            const events: AcpPromptEvent[] = [];
            const outcome = await call(pool, "rich", "干活", { onEvent: (event) => events.push(event) });
            const kinds = events.map((event) => event.kind);
            // 思考流：delta 事件带 thinking 块（真实 ACP 协议传的是 type:"text"，池子映射为 thinking）
            const thoughtDeltas = events.filter((event) => event.kind === "assistant_delta" && event.block.type === "thinking");
            expect(thoughtDeltas.length).toBeGreaterThanOrEqual(1);
            // 思考终稿：v2 的整条 agent_thought 替换同号分块，不重复拼接
            const thoughtFinals = events
                .filter((event): event is Extract<AcpPromptEvent, { kind: "assistant_message" }> => event.kind === "assistant_message")
                .flatMap((event) => event.blocks.filter((block) => block.type === "thinking"));
            expect(thoughtFinals).toHaveLength(1);
            expect(thoughtFinals[0].text).toBe(protocol === "v2" ? "思考：先定位文件再改。（整条）" : "思考：先定位文件再改。");
            // 思考不进最终文本（textNow 只拼 text 块）
            expect(outcome.text).toBe("rich:干活");
            expect(outcome.text).not.toContain("思考");
            // notice → agent_notice 事件（severity 原样）
            expect(events.find((event) => event.kind === "agent_notice")).toMatchObject({ severity: "warning", title: "MCP server unavailable", description: "已回退到内置工具" });
            // plan：v1 是整条 plan，v2 是 plan_update（items）——都归一成 plan 事件
            expect(events.find((event) => event.kind === "plan")?.entries).toHaveLength(2);
            // compaction：in_progress + completed(summary)
            const compactions = events.filter((event) => event.kind === "compaction");
            expect(compactions.some((event: any) => event.status === "completed" && event.summary === "已压缩 3 轮对话")).toBe(true);
            // 工具内容：单对象 content / terminal / session + 部分更新合并到终态 + v2 tool_call_content_chunk
            const contentCalls = events.filter(
                (event): event is Extract<AcpPromptEvent, { kind: "tool_call" }> => event.kind === "tool_call" && event.toolCallId === "t-content",
            );
            const lastContentCall = contentCalls.at(-1);
            expect(lastContentCall?.status).toBe("completed");
            expect(lastContentCall?.content).toContain("扫描完成：命中 3 处");
            expect(lastContentCall?.content).toContain("term-9");
            expect(lastContentCall?.content).toContain("sub-ref-1");
            if (protocol === "v2") expect(lastContentCall?.content).toContain("流式追加段");
            // 工具内容：diff → markdown（v1 整段替换 / v2 git patch）
            const diffCall = events
                .filter((event): event is Extract<AcpPromptEvent, { kind: "tool_call" }> => event.kind === "tool_call" && event.toolCallId === "t-rich")
                .at(-1);
            expect(diffCall?.content).toContain("src/a.ts");
            expect(diffCall?.content).toContain("let a = 2;");
            // config_option_update（含 Grouped 分组选项）：新模型进入选项，currentModel 更新并抛出 options 事件
            expect(outcome.options?.models.map((model) => model.id)).toEqual(["new-model", "fast-model"]);
            expect(outcome.options?.currentModel).toBe("new-model");
            expect(events.some((event) => event.kind === "options" && event.model === "new-model")).toBe(true);
            expect(kinds).toContain("assistant_message");
        }, 20000);
    }

    it("图片过滤：agent 未声明输入能力时图片被丢弃并在 note 里注明；同时超时取消时不覆盖丢图提示", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo", undefined, { ACP_FAKE_NO_IMAGE: "1" }));
        const outcome = await call(pool, "echo", "看图", { images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
        expect(outcome.note).toContain("已忽略 1 张附带图片");
        const stats = await statsOf(pool, "echo");
        expect(stats.promptHistory[0][0]).toEqual([{ type: "text", text: "看图" }]);

        const slowPool = newPool(undefined, undefined, { promptTimeoutMs: 300 });
        slowPool.register("slow", spawnOptions("slow", undefined, { ACP_FAKE_NO_IMAGE: "1", ACP_FAKE_SLOW_MS: "2500" }));
        const timedOut = await call(slowPool, "slow", "看图超时", { images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
        expect(timedOut.cancelled).toBe(true);
        expect(timedOut.note).toContain("达到单轮时限");
        expect(timedOut.note).toContain("已忽略 1 张附带图片");
    }, 20000);

    it("登出：v2 的 auth/logout 成功执行；v1 协议给出指引而不是硬失败", async () => {
        const dir = mkdtempSync(join(tmpdir(), "acp-logout-"));
        tempDirs.push(dir);
        const marker = join(dir, "auth.json");
        const pool = newPool();
        pool.register("auth", { ...spawnOptions("auth", "v2"), env: { ACP_FAKE_PROTOCOLS: "v2", ACP_FAKE_AUTH_MARKER: marker } });
        // 未登录时 prompt 会被拒；先经 authenticate 登录，再 logout，然后 prompt 应再次被拒
        await pool.request("auth", "auth/login", { methodId: "oauth-personal" });
        expect(existsSync(marker)).toBe(true);
        await pool.logout("auth");
        expect(existsSync(marker)).toBe(false);
        await expect(call(pool, "auth", "anything")).rejects.toThrow(/Authentication required/);

        const poolV1 = newPool();
        poolV1.register("auth", { ...spawnOptions("auth", "v1"), env: { ACP_FAKE_PROTOCOLS: "v1", ACP_FAKE_AUTH_MARKER: marker } });
        await poolV1.request("auth", "authenticate", { methodId: "oauth-personal" });
        await expect(poolV1.logout("auth")).rejects.toThrow(/ACP v1/);
        poolV1.closeAll();
        pool.closeAll();
    });

    it("事件流：标题 / 用量 / 模式 / 工具进度 / 消息终稿都交出去，终稿文本与结果文本一致", async () => {
        const pool = newPool();
        pool.register("echo", { ...spawnOptions("echo", "v1"), protocol: "v1" });
        const events: AcpPromptEvent[] = [];
        const outcome = await call(pool, "echo", "查找所有 TODO", { onEvent: (event) => events.push(event) });
        const kinds = events.map((event) => event.kind);
        expect(kinds).toEqual(expect.arrayContaining(["title", "usage", "mode", "tool_call", "assistant_delta", "assistant_message"]));
        expect(events.find((event) => event.kind === "title")).toMatchObject({ title: "回复：查找所有 TOD" });
        expect(events.find((event) => event.kind === "usage")).toMatchObject({ used: 1200, size: 200000 });
        expect(events.find((event) => event.kind === "mode")).toMatchObject({ modeId: "code" });
        const final = events.filter((event) => event.kind === "assistant_message");
        expect(final).toHaveLength(1);
        expect(final[0].blocks.map((block: { text: string }) => block.text).join("")).toBe(outcome.text);
        expect(outcome.title).toBe("回复：查找所有 TOD");
        // 终稿只交一次：终稿之后不再有同号增量
        const lastFinalIndex = kinds.lastIndexOf("assistant_message");
        expect(events.slice(lastFinalIndex + 1).some((event) => event.kind === "assistant_delta")).toBe(false);
    });

    it("v1 选项：model / mode 按 id 或显示名匹配，发 set_mode + set_config_option，并回填结果", async () => {
        const pool = newPool();
        pool.register("opts", spawnOptions("options", "v1"));
        const events: AcpPromptEvent[] = [];
        const first = await call(pool, "opts", "hi", { mode: "Plan", onEvent: (event) => events.push(event) });
        expect(first.options).toEqual({
            models: [{ id: "agy-default", name: "Default" }, { id: "gemini-4", name: "Gemini 4" }],
            currentModel: "agy-default",
            thoughtLevels: [],
            modes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }],
            currentModeId: "plan",
            modelConfigId: "model",
        });
        expect(events.find((event) => event.kind === "assistant_message")).toMatchObject({ blocks: [{ type: "text", text: expect.stringContaining("回复(options)") }] });
        expect(events.find((event) => event.kind === "options")).toMatchObject({ model: "agy-default", mode: "plan" });
        await call(pool, "opts", "再来", { sessionId: first.sessionId, model: "gemini-4" });
        // 第三轮沿用上轮的 model、不提 mode：不该再发任何设置请求
        await call(pool, "opts", "第三轮", { sessionId: first.sessionId, model: "gemini-4" });
        const stats = await statsOf(pool, "opts");
        expect(stats.setCalls).toEqual([
            { method: "session/set_mode", params: { sessionId: expect.any(String), modeId: "plan" } },
            { method: "session/set_config_option", params: { sessionId: expect.any(String), configId: "model", value: "gemini-4" } },
        ]);
        const bad = await failure(() => call(pool, "opts", "x", { model: "gpt-5" }));
        expect(bad.kind).toBe("unknown-option");
        expect(bad.message).toContain("agy-default、gemini-4");
    });

    it("v2 选项：没有 set_mode，模型与模式都走 set_config_option（type:id）；没报模式时切模式报 unknown-option", async () => {
        const pool = newPool();
        pool.register("opts2", spawnOptions("options", "v2"));
        const outcome = await call(pool, "opts2", "hi", { model: "Gemini 4", mode: "plan" });
        expect(outcome.options).toMatchObject({ currentModel: "gemini-4", currentModeId: "plan", modes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }] });
        const stats = await statsOf(pool, "opts2");
        expect(stats.setCalls).toEqual([
            { method: "session/set_config_option", params: { sessionId: expect.any(String), configId: "mode", type: "id", value: "plan" } },
            { method: "session/set_config_option", params: { sessionId: expect.any(String), configId: "model", type: "id", value: "gemini-4" } },
        ]);
        pool.register("nomode", spawnOptions("echo", "v2"));
        const error = await failure(() => call(pool, "nomode", "x", { mode: "plan" }));
        expect(error.kind).toBe("unknown-option");
        expect(error.message).toContain("没有报告任何模式");
    });

    it("卡住检测：超过 stallTimeoutMs 没有任何更新 → 取消、note 说明、agent 被重启（下次调用是新进程）", async () => {
        const pool = newPool(undefined, undefined, { stallTimeoutMs: 400 });
        pool.register("slow", { ...spawnOptions("slow"), env: { ACP_FAKE_SLOW_MS: "2500" } });
        const notices: string[] = [];
        const outcome = await call(pool, "slow", "x", { onEvent: (event) => event.kind === "notice" && notices.push(event.text) });
        expect(outcome.cancelled).toBe(true);
        expect(outcome.stopReason).toBe("cancelled");
        expect(outcome.note).toMatch(/没有任何更新（卡住）/);
        expect(notices).toHaveLength(1);
        // 重启是收尾后异步做的：等槽作废，再调用会拉起新进程
        await until(() => pool.listSlots()[0].state === "disconnected");
        // 重启后的 agent 恢复正常速度（慢速是同一个 alias 的启动参数，要显式换掉）
        pool.register("slow", { ...spawnOptions("slow"), env: { ACP_FAKE_SLOW_MS: "100" } });
        const again = await call(pool, "slow", "y");
        expect(again.note).toBeUndefined();
        expect(again.text).toContain("done:y");
        expect(pool.listSlots()[0].state).toBe("ready");
    }, 20_000);

    it("崩溃自愈：agent 进程被杀后，带旧 sessionId 续接报错，不带 sessionId 的调用重新拉起并成功", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const first = await call(pool, "echo", "第一轮");
        const pid = pool.listSlots()[0].pid!;
        process.kill(pid, "SIGKILL");
        await until(() => pool.listSlots()[0].state === "disconnected");
        expect(pool.listSlots()[0].lastError).toMatchObject({ kind: "connection-closed", message: expect.stringMatching(process.platform === "win32" ? /code \d+/ : /signal SIGKILL/) });
        const resumed = await failure(() => call(pool, "echo", "第二轮", { sessionId: first.sessionId }));
        expect(resumed.kind).toBe("unknown-session");
        const fresh = await call(pool, "echo", "重新开始");
        expect(fresh.turn).toBe(1);
        expect(pool.listSlots()[0].pid).not.toBe(pid);
    });

    it("在途一轮遇到 agent 崩溃：调用以 connection-closed 失败并带退出码；之后的调用自愈", async () => {
        const pool = newPool();
        pool.register("die", spawnOptions("die-on-prompt"));
        const error = await failure(() => call(pool, "die", "x"));
        expect(error.kind).toBe("connection-closed");
        expect(error.message).toMatch(/code 3/);
        await until(() => pool.listSlots()[0].state === "disconnected");
        pool.register("die", spawnOptions("echo"));
        const outcome = await call(pool, "die", "好了");
        expect(outcome.text).toContain("回复(echo)");
    });

    it("熔断：连续 N 次连接失败后直接拒绝（不再拉子进程），冷却期满放行一次", async () => {
        const dying = countingAgent("echo", 7);
        const pool = newPool(undefined, undefined, { circuitBreaker: { threshold: 2, cooldownMs: 400 } });
        pool.register("dying", dying.options);
        for (let attempt = 0; attempt < 2; attempt++) {
            const error = await failure(() => call(pool, "dying", "x"));
            expect(error.kind).toBe("exited");
        }
        expect(startCount(dying.countFile)).toBe(2);
        const open = await failure(() => call(pool, "dying", "x"));
        expect(open.kind).toBe("circuit-open");
        expect(open.message).toMatch(/连续 2 次连接失败，已暂停/);
        expect(pool.listSlots()[0].breakerOpenUntil).toBeGreaterThan(Date.now());
        expect(startCount(dying.countFile)).toBe(2);
        // 冷却期满：半开，放行一次（子进程又被拉起）；再失败则重新熔断
        await sleep(450);
        const halfOpen = await failure(() => call(pool, "dying", "x"));
        expect(halfOpen.kind).toBe("exited");
        expect(startCount(dying.countFile)).toBe(3);
        // 半开的这一次失败 → 立刻重新熔断（不必再累积到阈值次）
        const reopened = await failure(() => call(pool, "dying", "x"));
        expect(reopened.kind).toBe("circuit-open");
        expect(startCount(dying.countFile)).toBe(3);
    });

    it("连接成功后熔断计数清零：失败一次、成功一次、再失败两次才会熔断", async () => {
        const dying = countingAgent("echo", 7);
        const pool = newPool(undefined, undefined, { circuitBreaker: { threshold: 2, cooldownMs: 10_000 } });
        pool.register("flaky", dying.options);
        await failure(() => call(pool, "flaky", "x"));
        pool.register("flaky", spawnOptions("echo"));
        await call(pool, "flaky", "y");
        // 真把槽关掉（register 只换启动参数，不会关掉连着的进程）
        await pool.closeAll();
        pool.register("flaky", dying.options);
        const only = await failure(() => call(pool, "flaky", "z"));
        expect(only.kind).toBe("exited");
        expect(pool.listSlots()[0].breakerOpenUntil).toBeUndefined();
    });

    it("需登录：prompt 的 -32000 变成带自救指引的 auth-required 错误（列出登录方式与 acp_login）", async () => {
        const dir = mkdtempSync(join(tmpdir(), "acp-auth-"));
        tempDirs.push(dir);
        const pool = newPool();
        pool.register("auth", { ...spawnOptions("auth"), env: { ACP_FAKE_AUTH_MARKER: join(dir, "auth.json") } });
        const error = await failure(() => call(pool, "auth", "x"));
        expect(error.kind).toBe("auth-required");
        expect(error.message).toContain("acp_login（alias: auth）");
        expect(error.message).toContain("terminal-login（Log in from the terminal）");
        expect(pool.listSlots()[0].authMethods.map((method) => method.id)).toEqual(["terminal-login", "oauth-personal", "gemini-api-key"]);
    });

    it("单轮时限：到点取消并以 note 说明被截断的原因", async () => {
        const pool = newPool(undefined, undefined, { promptTimeoutMs: 300 });
        pool.register("slow", { ...spawnOptions("slow"), env: { ACP_FAKE_SLOW_MS: "2500" } });
        const outcome = await call(pool, "slow", "x");
        expect(outcome.cancelled).toBe(true);
        expect(outcome.note).toMatch(/达到单轮时限/);
        // 超时不重启 agent（没卡死，只是慢）：槽还是 ready
        expect(pool.listSlots()[0].state).toBe("ready");
    });

    it("消息聚合回归：v1 无 messageId 交替 text→thought→text 不丢尾部，v2 交错 m-a→m-b→m-a 终稿不丢 A2", async () => {
        const pool = newPool();
        pool.register("unkeyed", { ...spawnOptions("unkeyed-interleave", "v1"), protocol: "v1" });
        const ev1: AcpPromptEvent[] = [];
        const out1 = await call(pool, "unkeyed", "hi", { onEvent: (e) => ev1.push(e) });
        expect(out1.text).toBe("第一段第二段");
        const msgs1 = ev1.filter((e): e is Extract<AcpPromptEvent, { kind: "assistant_message" }> => e.kind === "assistant_message");
        expect(msgs1.flatMap((m) => m.blocks)).toEqual([
            { type: "text", text: "第一段" },
            { type: "thinking", text: "思考中" },
            { type: "text", text: "第二段" },
        ]);

        pool.register("multi", spawnOptions("multi", "v2"));
        const ev2: AcpPromptEvent[] = [];
        const out2 = await call(pool, "multi", "hi", { onEvent: (e) => ev2.push(e) });
        expect(out2.text).toBe("A1A2B1");
        const emittedText = ev2
            .filter((e): e is Extract<AcpPromptEvent, { kind: "assistant_message" }> => e.kind === "assistant_message")
            .flatMap((m) => m.blocks.map((b) => b.text))
            .join("");
        expect(emittedText).toContain("A1");
        expect(emittedText).toContain("B1");
        expect(emittedText).toContain("A2");
    });

    it("compaction_summary_chunk 累积到 compaction_update 且不逐块刷事件；未知 planId 的 plan_removed 被忽略", async () => {
        const pool = newPool();
        pool.register("compact", { ...spawnOptions("compaction-chunks", "v1"), protocol: "v1" });
        const events: AcpPromptEvent[] = [];
        const outcome = await call(pool, "compact", "hi", { onEvent: (e) => events.push(e) });
        expect(outcome.text).toBe("compaction-ok");
        const compactions = events.filter((e): e is Extract<AcpPromptEvent, { kind: "compaction" }> => e.kind === "compaction");
        expect(compactions).toEqual([
            { kind: "compaction", status: "in_progress" },
            { kind: "compaction", status: "completed", summary: "摘要前段+摘要后段" },
        ]);
        expect(events.filter((e) => e.kind === "plan")).toEqual([]);
    });

    it("能力接线：声明了 fs / terminal 的 alias，initialize 里就带上了这两项能力（agent 侧可见）", async () => {
        const dir = mkdtempSync(join(tmpdir(), "acp-caps-"));
        tempDirs.push(dir);
        const pool = newPool(undefined, undefined, { capabilities: (alias) => (alias === "caps" ? { fs: true, terminal: true, allowedDirs: () => [dir] } : undefined) });
        pool.register("caps", { ...spawnOptions("echo"), protocol: "v1" });
        pool.register("plain", { ...spawnOptions("echo"), protocol: "v1" });
        await call(pool, "caps", "x");
        await call(pool, "plain", "x");
        expect((await statsOf(pool, "caps")).clientCapabilities).toMatchObject({ fs: { readTextFile: true, writeTextFile: true }, terminal: true });
        expect((await statsOf(pool, "plain")).clientCapabilities).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    });

    it("fs / terminal 能力端到端：v1 agent 经池子把读文件 / 写文件 / 跑命令交给本端，结果回到文本，终端输出成为事件；根外路径被拒", async () => {
        const root = mkdtempSync(join(tmpdir(), "acp-caps-e2e-"));
        const outside = mkdtempSync(join(tmpdir(), "acp-caps-outside-"));
        tempDirs.push(root, outside);
        const readFile = join(root, "hello.txt");
        const writeFile = join(root, "written.txt");
        const outsideFile = join(outside, "secret.txt");
        writeFileSync(readFile, "hello through the pool\n");
        writeFileSync(outsideFile, "should not be readable\n");
        const capsAgent = join(here, "fake-acp-caps-agent.mjs");
        const pool = newPool(undefined, undefined, { capabilities: (alias) => (alias === "caps" ? { fs: true, terminal: true, allowedDirs: () => [] } : undefined) });
        // 允许目录由池子按会话 cwd 维护：这里的会话 cwd = root，所以 root 内可读写、outside 不可
        pool.register("caps", {
            command: process.execPath,
            args: [capsAgent],
            protocol: "v1",
            env: { ACP_CAPS_READ: readFile, ACP_CAPS_WRITE: writeFile, ACP_CAPS_OUTSIDE: outsideFile, ACP_CAPS_CWD: root },
        });
        const events: AcpPromptEvent[] = [];
        const outcome = await call(pool, "caps", "run", { cwd: root, onEvent: (event) => events.push(event) });
        expect(outcome.stopReason).toBe("end_turn");
        expect(outcome.text).toContain("read=hello through the pool");
        expect(outcome.text).toContain("write=ok");
        expect(readFileSync(writeFile, "utf8")).toBe("written:hello through the pool\n");
        expect(outcome.text).toContain("exit=7/null");
        expect(outcome.text).toContain("release=ok");
        // 终端输出经事件流到调用方（工具层会写进轨迹）
        expect(events.filter((event) => event.kind === "terminal").map((event) => (event as { data: string }).data).join("")).toContain("terminal-ok");
        // 能力声明确实只在 v1 生效；根外路径由本端的路径校验拒绝（-32602），不是 agent 自己拒绝的
        const outsideOutcome = await call(pool, "caps", "outside", { cwd: root });
        expect(outsideOutcome.text).toContain("outside-error=-32602");
    }, 20000);

    it("健壮性：onEvent 回调抛错不死锁 drive()；预中止 abortSignal 短路不拉子进程", async () => {
        const pool = newPool();
        pool.register("echo", spawnOptions("echo"));
        const outcome = await call(pool, "echo", "回调异常测试", {
            onEvent: () => {
                throw new Error("observer exploded");
            },
        });
        expect(outcome.stopReason).toBe("end_turn");
        expect(outcome.text).toContain("回调异常测试");

        const { options: dying, countFile } = countingAgent("echo", 1);
        pool.register("never-start", dying);
        const aborted = new AbortController();
        aborted.abort();
        const cancelled = await call(pool, "never-start", "不会跑", { abortSignal: aborted.signal });
        expect(cancelled.cancelled).toBe(true);
        expect(existsSync(countFile)).toBe(false);
    }, 20000);

    it("主动后台清扫与空槽回收：无后续调用时定时器自动回收过期会话与闲置子进程，且不写 lastError", async () => {
        const pool = newPool(120, undefined, { sweepIntervalMs: 40 });
        pool.register("idle", spawnOptions("echo"));
        await call(pool, "idle", "一次性任务");
        expect(pool.listSlots()[0].state).toBe("ready");
        expect(pool.listSlots()[0].sessions).toBe(1);
        // 不再发任何调用，等待后台清扫自动关闭过期会话并回收空槽子进程
        await until(() => pool.listSlots()[0].state === "disconnected", 3000);
        expect(pool.listSlots()[0].sessions).toBe(0);
        expect(pool.listSlots()[0].lastError).toBeUndefined();
    }, 20000);

    it("updateConfig / testConnection / resetBreaker / restartSlot：支持热调超时、穿透熔断测连通与手动重启槽", async () => {
        const pool = newPool(5000, undefined, { circuitBreaker: { threshold: 1, cooldownMs: 60_000 }, sweepIntervalMs: 50 });
        const counting = countingAgent("echo");
        // 先故意登记坏命令触发熔断
        pool.register("svc", { command: join(here, "does-not-exist-acp-bin"), args: [] });
        await expect(call(pool, "svc", "x")).rejects.toThrow();
        expect(pool.listSlots()[0].breakerOpenUntil).toBeGreaterThan(Date.now());
        // 换回正常启动参数后，testConnection 应自动重置熔断并握手成功
        pool.register("svc", counting.options);
        const info = await pool.testConnection("svc");
        expect(info.protocol).toBe("v2");
        expect(info.agentInfo.name).toBe("fake-agent");
        expect(pool.listSlots()[0].state).toBe("ready");
        expect(pool.listSlots()[0].breakerOpenUntil).toBeUndefined();
        expect(startCount(counting.countFile)).toBe(1);
        // restartSlot 关闭当前进程，下次调用重新拉起
        await pool.restartSlot("svc");
        expect(pool.listSlots()[0].state).toBe("disconnected");
        await call(pool, "svc", "重启后调用");
        expect(startCount(counting.countFile)).toBe(2);
        // updateConfig 动态收紧闲置阈值，后台清扫随即按新阈值回收
        pool.updateConfig({ idleTimeoutMs: 100 });
        await until(() => pool.listSlots()[0].state === "disconnected", 3000);
    }, 20000);
});
