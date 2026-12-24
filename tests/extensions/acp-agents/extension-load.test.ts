/**
 * 扩展装载端到端：走真实 extension-loader 的生产函数链——resolveExtensionEntries
 * （读 package.json 的 pi.extensions）→ loadExtensionModule（原生 import，失败落
 * jiti）→ readExtensionExport——断言「agent 实际拿到的工具表」，再真实执行工具打到
 * fake agent，断言「模型实际收到的工具结果」。
 *
 * 不走 discoverExtensionsInDir(src/extensions)：它会收全部 37 个扩展（含起服务器/
 * 定时器的），既慢又与被测对象无关。生产对每个扩展子目录调的就是
 * resolveExtensionEntries，此处等价地只对 acp-agents 调用。
 *
 * 工具表在模块装载时按配置构建一次，故每个用例重置模块表取一份新实例，让
 * getExtensionConfig 的 mock 先于装载生效（隔离本机 application.json）。
 *
 * 数据目录隔离：工具层会给每次委托写轨迹侧车（DATA_DIR/subagents/…），所以 paths.root
 * 经 vi.mock 指到临时目录（照 trace-writer.test 的做法），绝不碰真实 DATA_DIR。
 * 除委托工具外，这里还覆盖 acp_status / acp_fanout / acp_login 与别名组工具，
 * 以及「模型实际收到的 details」的子代理形状与轨迹推送。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Extension, ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

/** 数据目录：root 指到 vi.hoisted 的状态，beforeEach 换成临时目录；其余路径成员按「root 下的子路径」兜底。 */
const { dataState, pathRefreshState } = vi.hoisted(() => ({
    dataState: { root: "/nonexistent-seedagent-acp-load-test" },
    pathRefreshState: { impl: (async () => false) as () => Promise<boolean> },
}));
vi.mock("@/extensions/acp-agents/shell-env.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/acp-agents/shell-env.js")>();
    return {
        ...actual,
        refreshSystemPath: () => pathRefreshState.impl(),
    };
});

const here = dirname(fileURLToPath(import.meta.url));
const agentScript = join(here, "fake-acp-agent.mjs");
const extensionDir = join(here, "..", "..", "..", "src", "extensions", "acp-agents");

/**
 * 最小 api 桩。ToolExecutionApi 自身就是 DocumentReader（snapshot 是顶层方法，
 * 没有 api.read）；encodeSessionIdFromConversationId 会快照两种文档。
 */
const fakeApi = (conversationId: string, output: (text: string) => void = () => {}) => ({
    conversationId,
    output,
    // details：工具执行期间的运行态 details（子代理形状）；这里只记录最后一次
    details: async () => {},
    // 按文档 kind 精确应答：归属章（seed.meta）→ 根会话 id；身份文档（seed.agentIdentity）→ agentId
    snapshot: async (doc: { kind: string }) =>
        doc.kind === "seed.meta" ? { ownerSessionId: 7 } : doc.kind === "seed.agentIdentity" ? { agentId: "owner-agent" } : undefined,
}) as never;

/** 生成配置：每个 alias 指向 fake agent 的 echo 模式。 */
const configWith = (agents: Record<string, Record<string, unknown>>) => ({
    agents: Object.fromEntries(
        Object.entries(agents).map(([alias, extra]) => [alias, { command: process.execPath, args: [agentScript, "echo"], cwd: here, ...extra }]),
    ),
});

/** 工具结果里的内容块：execute 的返回是与 ToolPark 的宽联合，这里断言后收窄成「带 output 的结果」。 */
const textParts = (raw: unknown) => {
    const output = (raw as { output?: Array<{ type: string; text?: string }> }).output;
    expect(output, "应返回带 output 的工具结果（而非 park）").toBeDefined();
    return output!;
};

let pathBackup: string | undefined;
let localAppDataBackup: string | undefined;
let userProfileBackup: string | undefined;
let homeBackup: string | undefined;
let pathDir: string;
/** 内置预设按 PATH 与兜底目录探测：每个用例都隔离 PATH / LOCALAPPDATA / USERPROFILE / HOME，结果不随「这台机器装了什么」变。 */
beforeEach(() => {
    pathBackup = process.env.PATH;
    localAppDataBackup = process.env.LOCALAPPDATA;
    userProfileBackup = process.env.USERPROFILE;
    homeBackup = process.env.HOME;
    pathDir = mkdtempSync(join(tmpdir(), "acp-load-path-"));
    process.env.PATH = pathDir;
    process.env.LOCALAPPDATA = pathDir;
    process.env.USERPROFILE = pathDir;
    process.env.HOME = pathDir;
    dataState.root = mkdtempSync(join(tmpdir(), "acp-load-data-"));
    pathRefreshState.impl = async () => false;
});

/** 在桩住的 PATH 目录里放一个可执行包装脚本：名字是命令名，转交 fake agent 的指定模式。 */
function putFakeBin(name: string, mode = "echo"): void {
    const file = join(pathDir, name);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${agentScript}" ${mode} "$@"\n`);
    chmodSync(file, 0o755);
}

const disposeCallbacks: Array<() => void> = [];

function buildAcpMockCtx(
    getConfig: () => unknown,
    opts: {
        onChange?: (cb: () => void) => () => void;
        onEmit?: (sid: string, event: string, payload: unknown) => void;
    } = {},
) {
    const base = createMockExtensionContext({ id: "acp-agents" });
    return {
        ...base,
        onDispose: vi.fn((cb: () => void) => { disposeCallbacks.push(cb); }),
        paths: {
            ...base.paths,
            dataDir: join(dataState.root, "extension-data", "acp-agents"),
            vendorDir: (sub = "") => join(dataState.root, "vendor", sub),
            logsDir: join(dataState.root, "logs"),
            rootDir: dataState.root,
        },
        config: {
            get: getConfig,
            update: vi.fn(async () => {}),
            host: () => ({}),
            onChange: opts.onChange ?? (() => () => {}),
        },
        events: {
            emit: vi.fn((sid: string, event: string, payload: unknown) => {
                opts.onEmit?.(sid, event, payload);
            }),
            broadcast: vi.fn(),
        },
        sessions: {
            ...base.sessions,
            readAgentId: vi.fn(async () => "owner-agent"),
            resolveSessionScopeId: vi.fn(async (_api: unknown, convId: string) => convId),
            sweepOrphanDirs: vi.fn(async () => {}),
        },
        host: {
            ...base.host,
            media: {
                imageMimeFromPath: (p: string) => {
                    const ext = p.toLowerCase().split(".").pop() ?? "";
                    const map: Record<string, string> = {
                        png: "image/png",
                        jpg: "image/jpeg",
                        jpeg: "image/jpeg",
                        gif: "image/gif",
                        webp: "image/webp",
                        bmp: "image/bmp",
                        ico: "image/x-icon",
                    };
                    return map[ext];
                },
            },
        },
    } as any;
}

/**
 * 通过 v16 activate(ctx) 装载 acp-agents，返回 { extension, mod }。
 */
async function loadModule(
    config: unknown,
    opts: {
        getConfig?: () => unknown;
        onChange?: (cb: () => void) => () => void;
        onEmit?: (sid: string, event: string, payload: unknown) => void;
    } = {},
): Promise<{ extension: Extension; mod: any }> {
    const mod = await import("@/extensions/acp-agents/index.js");
    const activation = mod.activate(buildAcpMockCtx(opts.getConfig ?? (() => config), opts));
    const extension = activation.extension as Extension;
    expect(extension, "activate 应返回 extension").toBeDefined();
    return { extension, mod };
}

async function loadViaLoader(config: unknown): Promise<Extension> {
    vi.resetModules();
    return (await loadModule(config)).extension;
}

describe("acp-agents 扩展装载（真实 extension-loader）", () => {
    afterEach(() => {
        while (disposeCallbacks.length) disposeCallbacks.pop()!();
        vi.restoreAllMocks();
        vi.resetModules();
        if (pathBackup !== undefined) process.env.PATH = pathBackup;
        if (localAppDataBackup !== undefined) process.env.LOCALAPPDATA = localAppDataBackup;
        else delete process.env.LOCALAPPDATA;
        if (userProfileBackup !== undefined) process.env.USERPROFILE = userProfileBackup;
        else delete process.env.USERPROFILE;
        if (homeBackup !== undefined) process.env.HOME = homeBackup;
        else delete process.env.HOME;
        rmSync(pathDir, { recursive: true, force: true });
        rmSync(dataState.root, { recursive: true, force: true });
    });

    /** 固定的三个工具（与 agent 清单无关）。 */
    const FIXED_TOOLS = ["acp_status", "acp_fanout", "acp_login"];
    /** 最小 api 桩 + 记录 details 的版本（断言子代理形状用）。 */
    const apiRecordingDetails = (conversationId: string, output: (text: string) => void = () => {}) => {
        const details: unknown[] = [];
        const api = { ...(fakeApi(conversationId, output) as object), details: async (value: unknown) => { details.push(value); } };
        return { api: api as never, details };
    };

    it("目录发现 + 装载：每个启用 alias 一个 acp_<alias> 工具，disabled 的不进表，均直接暴露（非 deferred）", async () => {
        const extension = await loadViaLoader(configWith({ zeta: {}, "my-claude": {}, agy: {}, broken: { disabled: true } }));
        expect(extension.name).toBe("acp-agents");
        // 按 alias 字母序（与配置书写顺序无关）：工具表稳定
        const names = extension.tools!.map((tool) => tool.name);
        expect(names.filter((name) => !FIXED_TOOLS.includes(name))).toEqual(["acp_agy", "acp_my_claude", "acp_zeta"]);
        expect(names.slice(-3)).toEqual(FIXED_TOOLS);
        // 别名里的非法字符被替换而非丢弃，描述里保留原别名供模型识别
        const claude = extension.tools!.find((tool) => tool.name === "acp_my_claude")!;
        expect(claude.description).toContain("「my-claude」");
        // 非 deferred：与 subagent 同等直达模型工具表，避免被迫经 codemode 间接调用而丢失顶层卡片与轨迹抽屉
        for (const tool of extension.tools!) expect((tool as ToolRegistration).deferred).not.toBe(true);
    }, 20000);

    it("未配置 agents、内置预设也都没装：扩展可装载且工具表为空（不报错）", async () => {
        const extension = await loadViaLoader({});
        expect(extension.tools!.map((tool) => tool.name)).toEqual(FIXED_TOOLS);
    }, 20000);

    it("缺 cwd（配置与参数都没给）：返回 isError 的可读提示，不拉起子进程", async () => {
        const cfg = configWith({ nocwd: {} });
        delete (cfg.agents.nocwd as { cwd?: string }).cwd;
        const extension = await loadViaLoader(cfg);
        const tool = extension.tools![0] as ToolRegistration;
        const raw = await tool.execute({ prompt: "x" }, fakeApi("c"), { abortSignal: new AbortController().signal } as never);
        expect(raw.isError).toBe(true);
        expect(textParts(raw)[0].text).toMatch(/未配置 cwd/);
    }, 20000);

    it("配置防御：空白 alias / 空白 group 名 / 空白 command 被拦截，非数组 args 安全回退并过滤非字符串项", async () => {
        const { setAcpContext } = await import("@/extensions/acp-agents/ctx.js");
        setAcpContext(buildAcpMockCtx(() => ({})));
        const { resolveAgents, resolveGroups } = await import("@/extensions/acp-agents/config.js");
        const logs: Array<[string, string]> = [];
        const log = (level: "info" | "warn", line: string) => logs.push([level, line]);
        const raw = {
            agents: {
                "   ": { command: "echo" },
                blankCmd: { command: "   " },
                badArgs: { command: "echo", args: "--stdio" },
                mixedArgs: { command: "echo", args: ["--ok", 123, null, "--two"] },
            },
            groups: {
                "   ": { agents: ["mixedArgs"] },
            },
        } as unknown as Parameters<typeof resolveAgents>[0];
        const resolved = resolveAgents(raw, { findExecutable: () => undefined, log });
        expect(resolved.agents.map((a) => a.alias)).toEqual(["badArgs", "mixedArgs"]);
        expect(resolved.agents.find((a) => a.alias === "badArgs")!.config.args).toEqual([]);
        expect(resolved.agents.find((a) => a.alias === "mixedArgs")!.config.args).toEqual(["--ok", "--two"]);
        expect(resolved.skipped.find((s) => s.alias === "   ")).toMatchObject({ reason: "invalid" });
        expect(resolved.skipped.find((s) => s.alias === "blankCmd")).toMatchObject({ reason: "invalid" });
        expect(resolveGroups(raw, resolved, log)).toEqual([]);
    });

    it("热更新清空 cwd 后不回落到启动期旧 agent.cwd", async () => {
        vi.resetModules();
        let currentCfg: Record<string, unknown> = configWith({ dynamic: {} });
        const listeners: Array<() => void> = [];
        const { extension: ext } = await loadModule(currentCfg, {
            getConfig: () => currentCfg,
            onChange: (cb) => {
                listeners.push(cb);
                return () => {};
            },
        });
        const tool = ext.tools!.find((item) => item.name === "acp_dynamic") as ToolRegistration;

        // 热更新移除 cwd
        currentCfg = { agents: { dynamic: { command: process.execPath, args: [agentScript, "echo"] } } };
        for (const cb of listeners) cb();

        const raw = await tool.execute({ prompt: "x" }, fakeApi("c"), { abortSignal: new AbortController().signal } as never);
        expect(raw.isError).toBe(true);
        expect(textParts(raw)[0].text).toMatch(/未配置 cwd/);
    }, 20000);

    it("TraceRun.finish() 在中止或出错时给未结束的 inFlightTools 补写终态 toolResult，不留永久转圈工具卡", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt");
        promptSpy.mockImplementationOnce(async (_alias, opts) => {
            opts.onEvent?.({ kind: "tool_call", toolCallId: "tc-dangling-abort", title: "扫描目录", status: "in_progress" });
            return { text: "", cancelled: true, stopReason: "cancelled", sessionId: "s-aborted", cwd: opts.cwd, turn: 1 };
        });
        promptSpy.mockImplementationOnce(async (_alias, opts) => {
            opts.onEvent?.({ kind: "tool_call", toolCallId: "tc-dangling-err", title: "执行构建", status: "in_progress" });
            throw new Error("agent crashed");
        });
        const { extension } = await loadModule(configWith({ stub: {} }));
        const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;

        const aborted = await tool.execute({ prompt: "会中止" }, fakeApi("conv-dangling-1"), { abortSignal: new AbortController().signal } as never);
        const abortedSubId = (aborted.details as unknown as { results: Array<{ subagentSessionId: string }> }).results[0].subagentSessionId;
        const errored = await tool.execute({ prompt: "会出错" }, fakeApi("conv-dangling-2"), { abortSignal: new AbortController().signal } as never);
        const erroredSubId = (errored.details as unknown as { results: Array<{ subagentSessionId: string }> }).results[0].subagentSessionId;

        const ownerDir = join(dataState.root, "extension-data", "acp-agents", "traces");
        const readTrace = (subId: string) => {
            for (const subDir of readdirSync(ownerDir)) {
                const file = readdirSync(join(ownerDir, subDir)).find((name) => name.endsWith(`_${subId}.jsonl`));
                if (file) return readFileSync(join(ownerDir, subDir, file), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
            }
            throw new Error(`sidecar not found for ${subId}`);
        };
        const abortResults = readTrace(abortedSubId).filter((r) => r.message?.role === "toolResult").map((r) => r.message);
        expect(abortResults).toContainEqual(
            expect.objectContaining({ toolCallId: "tc-dangling-abort", toolName: "扫描目录", isError: false, content: [{ type: "text", text: "已中止" }] }),
        );
        const errResults = readTrace(erroredSubId).filter((r) => r.message?.role === "toolResult").map((r) => r.message);
        expect(errResults).toContainEqual(
            expect.objectContaining({ toolCallId: "tc-dangling-err", toolName: "执行构建", isError: true, content: [{ type: "text", text: "错误：agent crashed" }] }),
        );
    }, 20000);

    it("acp_login 响应 context.abortSignal（预中止直接短路；执行期间中止立即取消），且 preset 自定义别名在 acp_status 命中预设安装态", async () => {
        vi.resetModules();
        const { AcpLoginSessions } = await import("@/extensions/acp-agents/auth.js");
        let cancelCalledWith: string | undefined;
        let resolveStart!: (val: { status: "failed"; message: string }) => void;
        vi.spyOn(AcpLoginSessions.prototype, "start").mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveStart = resolve;
                }),
        );
        vi.spyOn(AcpLoginSessions.prototype, "cancel").mockImplementationOnce(async (alias) => {
            cancelCalledWith = alias;
            resolveStart({ status: "failed", message: `agent「${alias}」登录已取消。` });
            return true;
        });
        const { extension: ext } = await loadModule({
            agents: {
                "my-agy": { preset: "agy", command: process.execPath, args: [agentScript, "echo"], cwd: here },
            },
        });
        const login = ext.tools!.find((item) => item.name === "acp_login") as ToolRegistration;
        const status = ext.tools!.find((item) => item.name === "acp_status") as ToolRegistration;

        // 1. 自定义 preset 别名在 acp_status 命中 agy 预设的安装态展示
        const statusText = textParts(await status.execute({}, fakeApi("c"), { abortSignal: new AbortController().signal } as never))[0].text;
        expect(statusText).toContain("别名 my-agy（Antigravity）｜安装：");

        // 2. 已中止的 abortSignal 直接短路返回
        const preAborted = new AbortController();
        preAborted.abort();
        const shortCircuit = await login.execute({ alias: "my-agy" }, fakeApi("c"), { abortSignal: preAborted.signal } as never);
        expect(shortCircuit.isError).toBe(true);
        expect(textParts(shortCircuit)[0].text).toContain("已中止");

        // 3. 登录等待期间触发 abortSignal：调用 loginSessions.cancel 并解除等待
        const liveAbort = new AbortController();
        const pendingLogin = login.execute({ alias: "my-agy" }, fakeApi("c"), { abortSignal: liveAbort.signal } as never);
        await Promise.resolve();
        liveAbort.abort();
        const abortedLogin = await pendingLogin;
        expect(cancelCalledWith).toBe("my-agy");
        expect(abortedLogin.isError).toBe(true);
        expect(textParts(abortedLogin)[0].text).toContain("已取消");
    }, 20000);

    it("I-3: images 路径校验失败（未知 MIME / 目录 / >20MB / 不存在）时明确报错且不静默丢弃；有效图片正常透传", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt").mockResolvedValue({
            text: "ok",
            cancelled: false,
            stopReason: "end_turn",
            sessionId: "s-img",
            cwd: here,
            turn: 1,
        });
        const { extension } = await loadModule(configWith({ stub: {} }));
        const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;
        const context = { abortSignal: new AbortController().signal } as never;

        const imgDir = mkdtempSync(join(tmpdir(), "acp-img-test-"));
        try {
            const unknownMime = join(imgDir, "note.txt");
            writeFileSync(unknownMime, "hello");
            const dirAsPng = join(imgDir, "folder.png");
            mkdirSync(dirAsPng);
            const hugePng = join(imgDir, "huge.png");
            writeFileSync(hugePng, "");
            truncateSync(hugePng, 20 * 1024 * 1024 + 1);
            const missingPng = join(imgDir, "missing.png");
            const validPng = join(imgDir, "ok.png");
            writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

            // 1. 未知 MIME
            const r1 = await tool.execute({ prompt: "看图", images: [unknownMime] }, fakeApi("c1"), context);
            expect(r1.isError).toBe(true);
            expect(textParts(r1)[0].text).toContain(unknownMime);
            expect(textParts(r1)[0].text).toContain("不支持的图片扩展名");

            // 2. 非普通文件（目录）
            const r2 = await tool.execute({ prompt: "看图", images: [dirAsPng] }, fakeApi("c2"), context);
            expect(r2.isError).toBe(true);
            expect(textParts(r2)[0].text).toContain(dirAsPng);
            expect(textParts(r2)[0].text).toContain("不是普通文件");

            // 3. 超过 20MB
            const r3 = await tool.execute({ prompt: "看图", images: [hugePng] }, fakeApi("c3"), context);
            expect(r3.isError).toBe(true);
            expect(textParts(r3)[0].text).toContain(hugePng);
            expect(textParts(r3)[0].text).toContain("20MB");

            // 4. 不可读 / 不存在
            const r4 = await tool.execute({ prompt: "看图", images: [missingPng] }, fakeApi("c4"), context);
            expect(r4.isError).toBe(true);
            expect(textParts(r4)[0].text).toContain(missingPng);

            // 上述失败均不得静默调起 pool.prompt
            expect(promptSpy).not.toHaveBeenCalled();

            // 5. 有效图片正常透传 base64 + mimeType
            const ok = await tool.execute({ prompt: "看图", images: [validPng] }, fakeApi("c5"), context);
            expect(ok.isError).toBe(false);
            expect(promptSpy).toHaveBeenCalledTimes(1);
            expect(promptSpy.mock.calls[0][1].images).toEqual([
                { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), mimeType: "image/png" },
            ]);
        } finally {
            rmSync(imgDir, { recursive: true, force: true });
        }
    }, 20000);

    it("P18: 单图保持 20MB 上限，多张图片总原始字节超过 20MB 时显式拒收且不读盘", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt").mockResolvedValue({
            text: "ok",
            cancelled: false,
            stopReason: "end_turn",
            sessionId: "s-img-p18",
            cwd: here,
            turn: 1,
        });
        const { extension, mod } = await loadModule(configWith({ stub: {} }));
        const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;
        const context = { abortSignal: new AbortController().signal } as never;

        expect(mod.MAX_IMAGE_BYTES).toBe(20 * 1024 * 1024);
        expect(mod.MAX_TOTAL_IMAGE_BYTES).toBe(20 * 1024 * 1024);

        // 1. 精确边界 + 不读盘验证（单张 20MB 内通过；12MB + 8MB = 20MB 通过；12MB + 12MB > 20MB 拒收且零 readFile）
        const sizes = new Map<string, number>([
            ["/fake/exact-20mb.png", 20 * 1024 * 1024],
            ["/fake/part-12mb.png", 12 * 1024 * 1024],
            ["/fake/part-8mb.png", 8 * 1024 * 1024],
            ["/fake/part-12mb-b.png", 12 * 1024 * 1024],
        ]);
        const mockStat = vi.fn(async (p: string) => ({ isFile: () => true, size: sizes.get(p)! }));
        const mockReadFile = vi.fn(async (p: string) => Buffer.from(`img:${p}`));

        // 1a. 单张恰好 20MB → 放行并读盘一次
        const exactSingle = await mod.imageBlocks(["/fake/exact-20mb.png"], { stat: mockStat, readFile: mockReadFile });
        expect(exactSingle.skipped).toEqual([]);
        expect(exactSingle.blocks).toHaveLength(1);
        expect(mockReadFile).toHaveBeenCalledTimes(1);

        // 1b. 两张叠加恰好 20MB（12MB + 8MB）→ 放行并读盘两次
        mockReadFile.mockClear();
        const exactTotal = await mod.imageBlocks(["/fake/part-12mb.png", "/fake/part-8mb.png"], { stat: mockStat, readFile: mockReadFile });
        expect(exactTotal.skipped).toEqual([]);
        expect(exactTotal.blocks).toHaveLength(2);
        expect(mockReadFile).toHaveBeenCalledTimes(2);

        // 1c. 两张单张均 ≤ 20MB（12MB + 12MB），但累计 24MB > 20MB → 显式拒收且完全不读盘
        mockReadFile.mockClear();
        const overTotal = await mod.imageBlocks(["/fake/part-12mb.png", "/fake/part-12mb-b.png"], { stat: mockStat, readFile: mockReadFile });
        expect(overTotal.blocks).toEqual([]);
        expect(overTotal.skipped).toHaveLength(1);
        expect(overTotal.skipped[0].path).toBe("/fake/part-12mb-b.png");
        expect(overTotal.skipped[0].reason).toContain("总大小超过 20MB");
        expect(mockReadFile).not.toHaveBeenCalled();

        // 2. 端到端工具调用：两张 11MB 稀疏文件（单张 ≤ 20MB，叠加 22MB > 20MB）→ 明确报错且不调起 pool.prompt
        const imgDir = mkdtempSync(join(tmpdir(), "acp-img-p18-"));
        try {
            const img1 = join(imgDir, "a.png");
            const img2 = join(imgDir, "b.png");
            writeFileSync(img1, "");
            truncateSync(img1, 11 * 1024 * 1024);
            writeFileSync(img2, "");
            truncateSync(img2, 11 * 1024 * 1024);

            const rejected = await tool.execute({ prompt: "对比两张大图", images: [img1, img2] }, fakeApi("c-p18-over"), context);
            expect(rejected.isError).toBe(true);
            expect(textParts(rejected)[0].text).toContain(img2);
            expect(textParts(rejected)[0].text).toContain("20MB");
            expect(promptSpy).not.toHaveBeenCalled();

            // 小多图叠加在 20MB 内正常透传
            const small1 = join(imgDir, "s1.png");
            const small2 = join(imgDir, "s2.png");
            writeFileSync(small1, Buffer.from([1, 2, 3]));
            writeFileSync(small2, Buffer.from([4, 5, 6]));
            const ok = await tool.execute({ prompt: "对比两张小图", images: [small1, small2] }, fakeApi("c-p18-ok"), context);
            expect(ok.isError).toBe(false);
            expect(promptSpy).toHaveBeenCalledTimes(1);
            expect(promptSpy.mock.calls[0][1].images).toHaveLength(2);
        } finally {
            rmSync(imgDir, { recursive: true, force: true });
        }
    }, 20000);

    it("I-5: race 组显式拒绝 sessionId 续接，且描述与胜出者续接指引指向单个 acp_<alias> 工具", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt").mockResolvedValue({
            text: "胜出结果",
            cancelled: false,
            stopReason: "end_turn",
            sessionId: "s-win-1",
            cwd: here,
            turn: 1,
        });
        const { extension } = await loadModule({
            ...configWith({ alpha: {}, beta: {} }),
            groups: { sprint: { agents: ["alpha", "beta"], strategy: "race" } },
        });
        const raceTool = extension.tools!.find((item) => item.name === "acp_sprint") as ToolRegistration;

        expect(raceTool.description).toContain("不支持传 sessionId 续接");

        const rejected = await raceTool.execute({ prompt: "续接", sessionId: "s-prev" }, fakeApi("c-race-rej"), { abortSignal: new AbortController().signal } as never);
        expect(rejected.isError).toBe(true);
        expect(textParts(rejected)[0].text).toContain("race 策略");
        expect(textParts(rejected)[0].text).toContain("acp_alpha");
        expect(promptSpy).not.toHaveBeenCalled();

        const ok = await raceTool.execute({ prompt: "竞速" }, fakeApi("c-race-ok"), { abortSignal: new AbortController().signal } as never);
        expect(ok.isError).toBe(false);
        expect(textParts(ok)[0].text).toContain("请改用 acp_alpha 并传 sessionId=\"s-win-1\"");
    }, 20000);

    it("I-6: acp_<alias> / acp_<group> / acp_fanout 声明 outputLimits，且 acp_fanout 按成员预算截断长输出而不挤掉其它成员", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        vi.spyOn(AcpSessionPool.prototype, "prompt").mockImplementation(async (alias, opts) => ({
            text: alias === "alpha" ? "A".repeat(45_000) : "beta 的简短回答",
            cancelled: false,
            stopReason: "end_turn",
            sessionId: `s-${alias}`,
            cwd: opts.cwd,
            turn: 1,
        }));
        const { extension } = await loadModule({
            ...configWith({ alpha: {}, beta: {} }),
            groups: { pair: { agents: ["alpha", "beta"], strategy: "failover" } },
        });
        const tools = extension.tools! as ToolRegistration[];
        const alphaTool = tools.find((item) => item.name === "acp_alpha")!;
        const groupTool = tools.find((item) => item.name === "acp_pair")!;
        const fanoutTool = tools.find((item) => item.name === "acp_fanout")!;

        for (const tool of [alphaTool, groupTool, fanoutTool]) {
            expect(tool.outputLimits).toEqual({ maxBytes: 512 * 1024, maxLines: 20_000, retain: "head" });
        }

        const res = await fanoutTool.execute({ prompt: "对比", agents: ["alpha", "beta"] }, fakeApi("c-fanout-trunc"), { abortSignal: new AbortController().signal } as never);
        expect(res.isError).toBe(false);
        const outText = textParts(res)[0].text ?? "";
        expect(outText).toContain("## alpha\n");
        expect(outText).toContain("…（已截断，完整内容见轨迹）");
        expect(outText).toContain("## beta\nbeta 的简短回答");
        expect(outText.length).toBeLessThan(40_000);
    }, 20000);

    it("I-7: TraceRun 不在每个事件/终端分块上同步重写侧车，且终端分块按 terminalId 合并并限制为 64KB 尾部", async () => {
        vi.resetModules();
        const traceWriterMod = await import("@/extensions/acp-agents/trace-writer.js");
        const realCreate = traceWriterMod.createTraceWriter;
        let sidecarWrites = 0;
        vi.spyOn(traceWriterMod, "createTraceWriter").mockImplementation((params) => {
            const writer = realCreate(params);
            const origWrite = writer.writeSidecar.bind(writer);
            return {
                ...writer,
                writeSidecar: () => {
                    sidecarWrites += 1;
                    return origWrite();
                },
            };
        });
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        vi.spyOn(AcpSessionPool.prototype, "prompt").mockImplementationOnce(async (_alias, opts) => {
            // 100 个小分块（同一 terminalId）→ 合并为 1 条消息
            for (let i = 0; i < 100; i += 1) {
                opts.onEvent?.({ kind: "terminal", terminalId: "term-small", data: `line-${i}\n` });
            }
            // 超过 64KB 的大爆发（另一 terminalId）→ 截断头部仅保留尾部 64KB
            opts.onEvent?.({ kind: "terminal", terminalId: "term-big", data: `HEAD_MARKER_${"X".repeat(70_000)}` });
            opts.onEvent?.({ kind: "terminal", terminalId: "term-big", data: "_TAIL_MARKER" });
            opts.onEvent?.({ kind: "assistant_message", messageId: "m1", blocks: [{ type: "text", text: "测试跑完了" }] });
            return { text: "测试跑完了", cancelled: false, stopReason: "end_turn", sessionId: "s-term", cwd: opts.cwd, turn: 1 };
        });
        const { extension } = await loadModule(configWith({ stub: {} }));
        const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;

        const res = await tool.execute({ prompt: "跑测试" }, fakeApi("c-term"), { abortSignal: new AbortController().signal } as never);
        expect(res.isError).toBe(false);
        // 启动 1 次 + finish 1 次 = 2 次（而非 100+ 次 O(N²) 重写）
        expect(sidecarWrites).toBe(2);

        const subId = (res.details as unknown as { results: Array<{ subagentSessionId: string }> }).results[0].subagentSessionId;
        const ownerDir = join(dataState.root, "extension-data", "acp-agents", "traces");
        const subDir = readdirSync(ownerDir)[0];
        const sidecar = readdirSync(join(ownerDir, subDir)).find((name) => name.endsWith(`_${subId}.jsonl`))!;
        const records = readFileSync(join(ownerDir, subDir, sidecar), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
        const assistantTexts = records
            .filter((r) => r.message?.role === "assistant")
            .map((r) => (r.message.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join(""));

        // 1 条 term-small + 1 条 term-big + 1 条最终回复 = 3 条（而非 103 条）
        expect(assistantTexts).toHaveLength(3);
        expect(assistantTexts[0]).toContain("line-0\n");
        expect(assistantTexts[0]).toContain("line-99\n");
        expect(assistantTexts[1]).toContain("…（终端输出过长，已截断头部，仅保留末尾）\n");
        expect(assistantTexts[1]).toContain("_TAIL_MARKER");
        expect(assistantTexts[1]).not.toContain("HEAD_MARKER_");
        expect(assistantTexts[1].length).toBeLessThanOrEqual(64 * 1024 + 64);
        expect(assistantTexts[2]).toBe("测试跑完了");
    }, 20000);

    it("I-7 (timer): 侧车定时器在无新增条目时不触发空闲写盘，有新增事件时才按 2s 周期落盘", async () => {
        vi.useFakeTimers();
        try {
            vi.resetModules();
            const traceWriterMod = await import("@/extensions/acp-agents/trace-writer.js");
            const realCreate = traceWriterMod.createTraceWriter;
            let sidecarWrites = 0;
            vi.spyOn(traceWriterMod, "createTraceWriter").mockImplementation((params) => {
                const writer = realCreate(params);
                const origWrite = writer.writeSidecar.bind(writer);
                return {
                    ...writer,
                    writeSidecar: () => {
                        sidecarWrites += 1;
                        return origWrite();
                    },
                };
            });
            const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
            let emitEvent!: (event: unknown) => void;
            let resolvePrompt!: (val: unknown) => void;
            vi.spyOn(AcpSessionPool.prototype, "prompt").mockImplementationOnce((_alias, opts) => {
                emitEvent = opts.onEvent as (event: unknown) => void;
                return new Promise((resolve) => {
                    resolvePrompt = resolve;
                }) as never;
            });
            const { extension } = await loadModule(configWith({ stub: {} }));
            const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;

            const runPromise = tool.execute({ prompt: "长任务" }, fakeApi("c-timer"), { abortSignal: new AbortController().signal } as never);
            await vi.advanceTimersByTimeAsync(0);
            expect(sidecarWrites).toBe(1); // 仅启动写 1 次

            // 空闲 6 秒（3 次 2s tick）：未脏不写盘
            await vi.advanceTimersByTimeAsync(6000);
            expect(sidecarWrites).toBe(1);

            // 推一条 notice：push() 不直接同步写盘，下一次 2s tick 才落盘
            emitEvent({ kind: "notice", text: "进度提示" });
            expect(sidecarWrites).toBe(1);
            await vi.advanceTimersByTimeAsync(2000);
            expect(sidecarWrites).toBe(2);

            // 再次空闲 4 秒：不再重复写盘
            await vi.advanceTimersByTimeAsync(4000);
            expect(sidecarWrites).toBe(2);

            resolvePrompt({ text: "done", cancelled: false, stopReason: "end_turn", sessionId: "s-t", cwd: here, turn: 1 });
            await runPromise;
            expect(sidecarWrites).toBe(3); // finish 补写最终回复
        } finally {
            vi.useRealTimers();
        }
    }, 20000);

    it("Minor 49: unknown-option 来自默认配置时追加设置页/application.json 提示，显式传参失败时不误报默认配置", async () => {
        vi.resetModules();
        const { AcpPromptError, AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt");
        promptSpy.mockRejectedValueOnce(new AcpPromptError("agent「stub」没有模型「bad-default-model」，可用：gpt-5", "unknown-option", "stub"));
        promptSpy.mockRejectedValueOnce(new AcpPromptError("agent「stub」没有模型「bad-explicit-model」，可用：gpt-5", "unknown-option", "stub"));

        const { extension } = await loadModule(configWith({ stub: { model: "bad-default-model", mode: "auto" } }));
        const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;
        const context = { abortSignal: new AbortController().signal } as never;

        // 1. 省略 model → 失败项来自默认配置，应附带清晰指引
        const fromDefault = await tool.execute({ prompt: "x" }, fakeApi("c-opt-1"), context);
        expect(fromDefault.isError).toBe(true);
        const defaultText = textParts(fromDefault)[0].text;
        expect(defaultText).toContain('model="bad-default-model"');
        expect(defaultText).toContain("ACP Agents");
        expect(defaultText).toContain("扩展设置页");
        expect(defaultText).not.toContain("application.json");

        // 2. 显式传入 model → 失败项来自显式参数，不应误指默认配置里的 mode
        const fromExplicit = await tool.execute({ prompt: "x", model: "bad-explicit-model" }, fakeApi("c-opt-2"), context);
        expect(fromExplicit.isError).toBe(true);
        expect(textParts(fromExplicit)[0].text).not.toContain("默认配置");
    }, 20000);

    it("sameLaunchSpec 键序无关比较 env：热同步仅 env 键序变化不触发 restartSlot，值变更才重启", async () => {
        vi.resetModules();
        let currentCfg: Record<string, unknown> = {
            agents: {
                dyn: { command: process.execPath, args: [agentScript, "echo"], cwd: here, env: { A: "1", B: "2" } },
            },
        };
        const listeners: Array<() => void> = [];
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const restartSpy = vi.spyOn(AcpSessionPool.prototype, "restartSlot").mockResolvedValue();
        const { mod } = await loadModule(currentCfg, {
            getConfig: () => currentCfg,
            onChange: (cb) => {
                listeners.push(cb);
                return () => {};
            },
        });

        expect(
            mod.sameLaunchSpec(
                { command: "cmd", args: ["--a"], env: { A: "1", B: "2" } },
                { command: "cmd", args: ["--a"], env: { B: "2", A: "1" } },
            ),
        ).toBe(true);
        expect(
            mod.sameLaunchSpec(
                { command: "cmd", args: ["--a"], env: { A: "1", B: "2" } },
                { command: "cmd", args: ["--a"], env: { A: "1", B: "3" } },
            ),
        ).toBe(false);

        // 仅调换 env 键序 → 不重启
        currentCfg = {
            agents: {
                dyn: { command: process.execPath, args: [agentScript, "echo"], cwd: here, env: { B: "2", A: "1" } },
            },
        };
        for (const cb of listeners) cb();
        expect(restartSpy).not.toHaveBeenCalled();

        // 改动 env 值 → 触发 restartSlot
        currentCfg = {
            agents: {
                dyn: { command: process.execPath, args: [agentScript, "echo"], cwd: here, env: { B: "9", A: "1" } },
            },
        };
        for (const cb of listeners) cb();
        expect(restartSpy).toHaveBeenCalledWith("dyn");
    }, 20000);

    it("acp_status 展示缓存选项为「最近使用」而非「助手默认」；refreshSystemPath 返回 true 后补登记新发现的预设到运行态", async () => {
        vi.resetModules();
        const lateDir = mkdtempSync(join(tmpdir(), "acp-late-path-"));
        try {
            const lateBin = join(lateDir, process.platform === "win32" ? "agy.cmd" : "agy");
            writeFileSync(lateBin, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n");
            chmodSync(lateBin, 0o755);

            let resolveRefresh!: (changed: boolean) => void;
            pathRefreshState.impl = () =>
                new Promise<boolean>((resolve) => {
                    resolveRefresh = resolve;
                });
            const { extension: ext } = await loadModule(configWith({ stub: {} }));
            const { writeCachedAgentOptions } = await import("@/extensions/acp-agents/options-cache.js");
            writeCachedAgentOptions("stub", {
                models: [{ id: "m1", name: "Model 1" }],
                currentModel: "m1",
                thoughtLevels: [{ id: "high", name: "High" }],
                currentThoughtLevel: "high",
                modes: [{ id: "auto", name: "Auto" }],
                currentModeId: "auto",
            });
            const statusTool = ext.tools!.find((item) => item.name === "acp_status") as ToolRegistration;

            // 刷新前：stub 展示「最近使用」；agy 尚未发现
            const beforeText = textParts(await statusTool.execute({}, fakeApi("c-s1"), { abortSignal: new AbortController().signal } as never))[0].text;
            expect(beforeText).toContain("最近使用 m1");
            expect(beforeText).toContain("最近使用 high");
            expect(beforeText).toContain("最近使用 auto");
            expect(beforeText).not.toContain("助手默认");
            expect(beforeText).not.toContain("别名 agy");

            // 模拟后台 PATH 刷新并入 lateDir 并返回 true → 补登记到 pool 与 acp_status
            process.env.PATH = `${process.env.PATH}${process.platform === "win32" ? ";" : ":"}${lateDir}`;
            resolveRefresh(true);
            await new Promise((r) => setTimeout(r, 20));

            const { getAcpRuntime } = await import("@/extensions/acp-agents/registry-state.js");
            expect(getAcpRuntime()?.poolSync?.()?.has("agy")).toBe(true);
            const afterText = textParts(await statusTool.execute({}, fakeApi("c-s2"), { abortSignal: new AbortController().signal } as never))[0].text;
            expect(afterText).toContain("别名 agy");
            expect(afterText).toContain("PATH 刷新后补登记");
            expect(afterText).toContain("acp_agy 需重启生效");
        } finally {
            rmSync(lateDir, { recursive: true, force: true });
        }
    }, 20000);

    it("race 组边界用例：拒收 sessionId、预中止短路、运行中外部中止全槽标 aborted、全部成员失败聚合报错", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt");
        const { extension } = await loadModule({
            ...configWith({ a: {}, b: {} }),
            groups: {
                rush: { agents: ["a", "b"], strategy: "race" },
            },
        });
        const rush = extension.tools!.find((item) => item.name === "acp_rush") as ToolRegistration;

        // 1. race 不支持传 sessionId 续接
        const withSession = await rush.execute({ prompt: "x", sessionId: "s-1" }, fakeApi("c-race-1"), { abortSignal: new AbortController().signal } as never);
        expect(withSession.isError).toBe(true);
        expect(textParts(withSession)[0].text).toContain("不支持传 sessionId");
        expect(textParts(withSession)[0].text).toContain("acp_a");
        expect(promptSpy).not.toHaveBeenCalled();

        // 2. 预中止短路：调用前 abortSignal 已中止 → 不拉起任何成员
        const preAborted = new AbortController();
        preAborted.abort();
        const shortCircuit = await rush.execute({ prompt: "x" }, fakeApi("c-race-2"), { abortSignal: preAborted.signal } as never);
        expect(shortCircuit.isError).toBe(true);
        expect(textParts(shortCircuit)[0].text).toContain("已被中止");
        expect(promptSpy).not.toHaveBeenCalled();

        // 3. 运行中外部中止：两个成员均挂起等待 abortSignal，中止后所有成员槽位均标 aborted + endedAt
        const liveAbort = new AbortController();
        promptSpy.mockImplementation(
            (_alias, opts) =>
                new Promise((resolve) => {
                    opts.abortSignal.addEventListener(
                        "abort",
                        () => resolve({ text: "", cancelled: true, stopReason: "cancelled", sessionId: "s-c", cwd: opts.cwd, turn: 1 }),
                        { once: true },
                    );
                }),
        );
        const pending = rush.execute({ prompt: "挂起" }, fakeApi("c-race-3"), { abortSignal: liveAbort.signal } as never);
        setTimeout(() => liveAbort.abort(), 30);
        const midAborted = await pending;
        expect(midAborted.isError).toBe(true);
        expect(textParts(midAborted)[0].text).toContain("已被中止");
        const midDetails = midAborted.details as unknown as { results: Array<{ status: string; endedAt?: number }> };
        expect(midDetails.results).toHaveLength(2);
        for (const r of midDetails.results) {
            expect(r.status).toBe("aborted");
            expect(typeof r.endedAt).toBe("number");
        }

        // 4. 全部成员失败：聚合返回错误并附最终快照
        promptSpy.mockReset();
        promptSpy.mockRejectedValue(new Error("boom"));
        const allFailed = await rush.execute({ prompt: "全挂" }, fakeApi("c-race-4"), { abortSignal: new AbortController().signal } as never);
        expect(allFailed.isError).toBe(true);
        expect(textParts(allFailed)[0].text).toContain("全部成员都失败了");
        const failDetails = allFailed.details as unknown as { results: Array<{ status: string }> };
        expect(failDetails.results).toHaveLength(2);
        expect(failDetails.results.every((r) => r.status === "error")).toBe(true);
    }, 20000);

    describe("需要真实 ACP SDK 的端到端执行", () => {
    it.skipIf(process.platform === "win32")("内置预设：PATH 上有 agy（包装到 fake agent）→ 零配置也有 acp_agy，描述带展示名，真能调用", async () => {
        putFakeBin("agy");
        const extension = await loadViaLoader({});
        // 装了 agy、没装 claude-agent-acp / codex-acp：只有 agy 进表（包装脚本会收到预设的 "acp" 参数，原样忽略）
        expect(extension.tools!.map((tool) => tool.name)).toEqual(["acp_agy", ...FIXED_TOOLS]);
        const tool = extension.tools![0] as ToolRegistration;
        expect(tool.description).toContain("「agy」（Antigravity）");
        // 预设不带 cwd：由调用参数给
        const raw = await tool.execute({ prompt: "零配置", cwd: here }, fakeApi("conv-preset"), { abortSignal: new AbortController().signal } as never);
        expect(raw.isError).toBe(false);
        expect(textParts(raw)[0].text).toMatch(/^回复\(echo\)：零配置｜本会话第 1 条/);
    }, 20000);

    it.skipIf(process.platform === "win32")("内置预设被同别名配置覆盖：显式命令 + cwd + disabled 生效；自定义别名用 preset 简写借启动方式", async () => {
        putFakeBin("codex-acp");
        const extension = await loadViaLoader({
            agents: {
                // 覆盖内置 agy：换成 fake agent 的绝对路径（不探测），并给 cwd
                agy: { command: process.execPath, args: [agentScript, "echo"], cwd: here },
                // 关掉内置 codex（装了也不进表）
                codex: { disabled: true },
                // 自定义别名借 codex 的启动方式（照常探测 → 已装）
                "back-end": { preset: "codex", cwd: here },
            },
        });
        expect(extension.tools!.map((tool) => tool.name)).toEqual(["acp_agy", "acp_back_end", ...FIXED_TOOLS]);
        const tool = extension.tools!.find((item) => item.name === "acp_back_end")! as ToolRegistration;
        const raw = await tool.execute({ prompt: "简写" }, fakeApi("conv-shorthand"), { abortSignal: new AbortController().signal } as never);
        expect(textParts(raw)[0].text).toMatch(/^回复\(echo\)：简写｜本会话第 1 条/);
    }, 20000);

    it("工具执行：模型实际收到的结果是 agent 的最终文本（经真实子进程）", async () => {
        const extension = await loadViaLoader(configWith({ echo: {} }));
        const tool = extension.tools![0] as ToolRegistration;
        const progress: string[] = [];
        const api = fakeApi("conv-load-test", (text) => progress.push(text));
        const context = { abortSignal: new AbortController().signal } as never;
        const raw = await tool.execute({ prompt: "统计 TODO" }, api, context);
        expect(raw.isError).toBe(false);
        const parts = textParts(raw);
        expect(parts).toHaveLength(1);
        // 主体是 agent 的最终文本；末尾附会话句柄（模型据此续接或新开）
        expect(parts[0]).toEqual({
            type: "text",
            text: expect.stringMatching(/^回复\(echo\)：统计 TODO｜本会话第 1 条\n\n（agent 会话 s-[a-z0-9]+ · 第 1 轮。下一轮要延续上下文请传 sessionId="s-[a-z0-9]+"；不传则新开会话）$/),
        });
        // tool_call 进度经 api.output 流式可见（进行中 / 完成各一行）
        expect(progress.join("")).toContain("🔧 搜索仓库");
        expect(progress.join("")).toContain("✅ 搜索仓库");
    }, 20000);

    it("子代理式显示：details 是 SubagentDetails 形状（前台 / 完成 / 一条结果），轨迹侧车落盘并推送 ext.subagent_trace", async () => {
        const { api, details } = apiRecordingDetails("conv-details");
        vi.resetModules();
        const emitted: Array<{ event: string; payload: { subId: string; total: number; baseOffset: number; entries: unknown[] } }> = [];
        const { extension } = await loadModule(configWith({ echo: {} }), {
            onEmit: (_sid, event, payload) => { emitted.push({ event, payload: payload as never }); },
        });
        const tool = extension.tools!.find((item) => item.name === "acp_echo") as ToolRegistration;

        const raw = await tool.execute({ prompt: "看细节" }, api, { abortSignal: new AbortController().signal } as never);
        expect(raw.isError).toBe(false);
        // 结果自带的 details 优先（工具返回值里没有 details 时沿用最后一次 api.details 的值——这里直接看记录到的最后一次）
        const last = details.at(-1) as { mode: string; action: string; sessionId: string; results: Array<Record<string, unknown>>; statusText: string };
        expect(last.mode).toBe("foreground");
        expect(last.action).toBe("spawn");
        expect(last.sessionId).toEqual(expect.any(String));
        expect(last.statusText).toMatch(/^✅ .*已完成$/);
        expect(last.results).toHaveLength(1);
        // 任务描述不在结果条目里（与 subagents 同款：类型是 Omit<SingleResult, "messages" | "task">，卡片用工具参数当任务）
        expect(last.results[0]).toMatchObject({ agent: "echo", status: "completed", exitCode: 0, subagentSessionId: expect.stringMatching(/^acp-echo-/) });
        // 结果里的轨迹 id 与推送载荷的 subId 是同一个（抽屉据此定位侧车）
        expect(last.results[0].subagentSessionId).toBe(emitted.at(-1)!.payload.subId);
        // 执行期间状态行会经过「初始化 / 执行工具」等阶段（卡片上看得到 agent 在干什么）
        const lines = details.map((item) => (item as { statusText?: string }).statusText);
        expect(lines.some((line) => line?.includes("正在初始化"))).toBe(true);
        expect(lines.some((line) => line?.includes("正在执行工具: 搜索仓库"))).toBe(true);
        // 轨迹推送：事件名与 subagents 同契约；载荷带 subId 与增量条目，最后一条增量的 total 与条目总数一致；
        // 终态为状态专用推送（done:true，不带 entries——与 subagents 终态推送同语义，客户端 entries 可选）
        expect(emitted.length).toBeGreaterThan(0);
        expect(emitted.every((item) => item.event.includes("acp_trace"))).toBe(true);
        const final = [...emitted].reverse().find((item) => Array.isArray(item.payload.entries))!.payload;
        expect(final.baseOffset + final.entries.length).toBe(final.total);
        expect(emitted.at(-1)!.payload).toMatchObject({ subId: final.subId, done: true, status: "completed" });
        // 侧车：DATA_DIR/subagents/<ownerKey>/<ts>_<subId>.jsonl，每行一条 entry，含用户任务与 agent 的工具调用
        const ownerDir = join(dataState.root, "extension-data", "acp-agents", "traces");
        const subDir = readdirSync(ownerDir)[0];
        const sidecars = readdirSync(join(ownerDir, subDir)).filter((name) => name.endsWith(`${final.subId}.jsonl`));
        expect(sidecars).toHaveLength(1);
        const records = readFileSync(join(ownerDir, subDir, sidecars[0]), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
        expect(records).toHaveLength(final.total);
        // 用户消息的 content 是纯文本（pi-ai 的 UserMessage 允许字符串或内容块数组）
        expect(records[0]).toMatchObject({ kind: "entry", type: "message", message: { role: "user", content: "看细节" } });
        expect(records.some((record) => record.message.role === "assistant" && record.message.content.some((block: { type: string }) => block.type === "toolCall"))).toBe(true);
        // 最终回复只写进轨迹一次（不因 assistant_message + trace.finish 双写重复）
        const finalTextEntries = records.filter(
            (record) => record.message?.role === "assistant" && record.message.content.some((block: { type: string; text?: string }) => block.type === "text" && (block.text ?? "").includes("回复(echo)：看细节")),
        );
        expect(finalTextEntries).toHaveLength(1);
    }, 20000);

    it("rich 更新流：thinking 块 / notice / 计划 / 压缩 / 工具内容与 diff 进轨迹，工具卡成对且不重复写最终回复", async () => {
        const { api, details } = apiRecordingDetails("conv-rich");
        vi.resetModules();
        const { extension } = await loadModule(configWith({ rich: { args: [agentScript, "rich"] } }));
        const tool = extension.tools!.find((item) => item.name === "acp_rich") as ToolRegistration;

        const raw = await tool.execute({ prompt: "干活" }, api, { abortSignal: new AbortController().signal } as never);
        expect(raw.isError).toBe(false);
        // 结果文本只含 agent 的最终回复——思考流不进文本
        const text = textParts(raw).map((part) => part.text ?? "").join("");
        expect(text).toContain("rich:干活");
        expect(text).not.toContain("思考");
        // details 收尾时 model 已通过 setStatus({ model }) 更新为新模型
        const lastDetails = details.at(-1) as { results: Array<{ model?: string }> };
        expect(lastDetails.results[0].model).toBe("new-model");

        // 轨迹侧车：thinking 块、notice 行、计划行、压缩行都在；diff 内容进工具卡结果
        const ownerDir = join(dataState.root, "extension-data", "acp-agents", "traces");
        const subDir = readdirSync(ownerDir)[0];
        const sidecar = readdirSync(join(ownerDir, subDir)).find((name) => name.endsWith(".jsonl"));
        const records = readFileSync(join(ownerDir, subDir, sidecar!), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
        const assistant = records.filter((record) => record.message?.role === "assistant");
        const blocks = assistant.flatMap((record) => record.message.content as Array<{ type: string; text?: string; thinking?: string; id?: string }>);
        // thinking 块（pi-ai 的字段名是 thinking，trace-writer 从 text 映射）
        expect(blocks.some((block) => block.type === "thinking" && (block.thinking ?? "").includes("思考"))).toBe(true);
        // notice / 计划 / 压缩都成为 assistant 文本行
        const joined = blocks.map((block) => block.text ?? "").join("\n");
        expect(joined).toContain("MCP server unavailable");
        expect(joined).toContain("已压缩 3 轮对话");
        // 最终回复只写一次
        expect(blocks.filter((block) => block.type === "text" && block.text === "rich:干活")).toHaveLength(1);
        // 每个 toolResult 都有对应的 toolCall（含直接以 completed 到达的 t-rich）；t-content 部分更新不提前落多个 toolResult；failed 标 isError: true
        const toolCallIds = blocks.filter((block) => block.type === "toolCall").map((block) => block.id);
        const toolResults = records.filter((record) => record.message?.role === "toolResult").map((record) => record.message as { toolCallId: string; isError: boolean; content: Array<{ text: string }> });
        expect(toolCallIds).toEqual(expect.arrayContaining(["t-content", "t-rich", "t-fail"]));
        expect(toolResults.filter((r) => r.toolCallId === "t-content")).toHaveLength(1);
        expect(toolResults.find((r) => r.toolCallId === "t-content")?.content[0].text).toContain("扫描完成：命中 3 处");
        expect(toolResults.find((r) => r.toolCallId === "t-rich")?.content[0].text).toContain("let a = 2;");
        expect(toolResults.find((r) => r.toolCallId === "t-fail")).toMatchObject({ isError: true });
    }, 20000);

    it("轨迹运行配置：model / thoughtLevel / mode 分字段写入 details.results[0] 并随 ext.acp_trace 实时推送", async () => {
        vi.resetModules();
        const { AcpSessionPool } = await import("@/extensions/acp-agents/session-pool.js");
        const promptSpy = vi.spyOn(AcpSessionPool.prototype, "prompt").mockImplementationOnce(async (_alias, input) => {
            input.onEvent?.({ kind: "options", model: "gemini-4-neon", thoughtLevel: "high", mode: "accept-edits" });
            input.onEvent?.({ kind: "assistant_message", messageId: "m1", blocks: [{ type: "text", text: "done" }] });
            return {
                text: "done",
                stopReason: "end_turn",
                cancelled: false,
                sessionId: "s-meta",
                turn: 1,
                cwd: here,
                options: {
                    models: [],
                    currentModel: "gemini-4-neon",
                    thoughtLevels: [],
                    currentThoughtLevel: "high",
                    modes: [],
                    currentModeId: "accept-edits",
                },
            };
        });
        try {
            const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
            const { extension } = await loadModule(configWith({ stub: {} }), {
                onEmit: (_sid, event, payload) => {
                    emitted.push({ event, payload: payload as Record<string, unknown> });
                },
            });
            const { api, details } = apiRecordingDetails("conv-meta");
            const tool = extension.tools!.find((item) => item.name === "acp_stub") as ToolRegistration;
            const raw = await tool.execute({ prompt: "run" }, api, { abortSignal: new AbortController().signal } as never);
            expect(raw.isError).toBe(false);
            const last = details.at(-1) as { results: Array<Record<string, unknown>> };
            expect(last.results[0]).toMatchObject({
                model: "gemini-4-neon",
                thoughtLevel: "high",
                mode: "accept-edits",
            });
            expect(emitted.some((e) => e.payload.model === "gemini-4-neon" && e.payload.thoughtLevel === "high" && e.payload.mode === "accept-edits")).toBe(true);
            expect(emitted.at(-1)?.payload).toMatchObject({
                done: true,
                status: "completed",
                model: "gemini-4-neon",
                thoughtLevel: "high",
                mode: "accept-edits",
            });

            // 2. 运行中清空 thoughtLevel（切换到无思考档模型）：details 移除 thoughtLevel，ext.acp_trace 推送 thoughtLevel: null
            promptSpy.mockImplementationOnce(async (_alias, input) => {
                input.onEvent?.({ kind: "options", model: "gemini-4-neon", thoughtLevel: "high", mode: "accept-edits" });
                input.onEvent?.({ kind: "options", model: "gemini-flash", thoughtLevel: undefined, mode: "default" });
                input.onEvent?.({ kind: "assistant_message", messageId: "m2", blocks: [{ type: "text", text: "switched" }] });
                return {
                    text: "switched",
                    stopReason: "end_turn",
                    cancelled: false,
                    sessionId: "s-clear",
                    turn: 1,
                    cwd: here,
                    options: {
                        models: [],
                        currentModel: "gemini-flash",
                        thoughtLevels: [],
                        modes: [],
                        currentModeId: "default",
                    },
                };
            });
            emitted.length = 0;
            const clearApi = apiRecordingDetails("conv-clear");
            const clearRes = await tool.execute({ prompt: "switch" }, clearApi.api, { abortSignal: new AbortController().signal } as never);
            expect(clearRes.isError).toBe(false);
            const clearLast = clearApi.details.at(-1) as { results: Array<Record<string, unknown>> };
            expect(clearLast.results[0].model).toBe("gemini-flash");
            expect(clearLast.results[0].mode).toBe("default");
            expect("thoughtLevel" in clearLast.results[0]).toBe(false);
            expect(emitted.some((e) => e.payload.model === "gemini-flash" && e.payload.thoughtLevel === null && e.payload.mode === "default")).toBe(true);
            expect(emitted.at(-1)?.payload).toMatchObject({
                done: true,
                status: "completed",
                model: "gemini-flash",
                thoughtLevel: null,
                mode: "default",
            });

            // 3. 异常路径：报错时保留此前已观测到的 model / thoughtLevel / mode
            promptSpy.mockImplementationOnce(async (_alias, input) => {
                input.onEvent?.({ kind: "options", model: "gemini-4-carbon", thoughtLevel: "medium", mode: "plan" });
                throw new Error("boom");
            });
            const errApi = apiRecordingDetails("conv-err-meta");
            const errRes = await tool.execute({ prompt: "fail" }, errApi.api, { abortSignal: new AbortController().signal } as never);
            expect(errRes.isError).toBe(true);
            const errLast = errApi.details.at(-1) as { results: Array<Record<string, unknown>> };
            expect(errLast.results[0]).toMatchObject({
                status: "error",
                model: "gemini-4-carbon",
                thoughtLevel: "medium",
                mode: "plan",
            });
        } finally {
            promptSpy.mockRestore();
        }
    }, 20000);

    it("别名组：failover 组前一个成员连不上时换下一个（输出里有换人提示），race 组取首个成功者", async () => {
        const missing = join(pathDir, "no-such-agent");
        const extension = await loadViaLoader({
            ...configWith({ good: {} }),
            groups: {
                review: { agents: ["ghost", "good"], strategy: "failover" },
                race: { agents: ["ghost", "good"], strategy: "race" },
            },
            agents: { ...configWith({ good: {} }).agents, ghost: { command: missing, cwd: here } },
        });
        const context = { abortSignal: new AbortController().signal } as never;
        const out: string[] = [];
        const review = extension.tools!.find((item) => item.name === "acp_review") as ToolRegistration;
        const raw = await review.execute({ prompt: "评审" }, fakeApi("conv-group", (text) => out.push(text)), context);
        expect(raw.isError).toBe(false);
        expect(textParts(raw)[0].text).toMatch(/^（由 good 应答）\n回复\(echo\)：评审/);
        expect(out.join("")).toContain("换 good");
        const race = extension.tools!.find((item) => item.name === "acp_race") as ToolRegistration;
        const raced = await race.execute({ prompt: "竞速" }, fakeApi("conv-group"), context);
        expect(textParts(raced)[0].text).toMatch(/^（由 good 应答）\n回复\(echo\)：竞速/);
        // 组工具不提供续接到「组里没有该会话的成员」：缺失会话如实报错而不是换人
        const resumed = await review.execute({ prompt: "续接", sessionId: "s-none" }, fakeApi("conv-group"), context);
        expect(resumed.isError).toBe(true);
        expect(textParts(resumed)[0].text).toContain("不存在或已回收");
    }, 20000);

    it("acp_fanout：同一任务发给两个 agent，结果分节并列返回且 details 聚合全部成员；未知别名直接报错", async () => {
        const extension = await loadViaLoader(configWith({ alpha: {}, beta: {} }));
        const fanout = extension.tools!.find((item) => item.name === "acp_fanout") as ToolRegistration;
        const context = { abortSignal: new AbortController().signal } as never;
        const { api, details } = apiRecordingDetails("conv-fanout");
        const raw = await fanout.execute({ prompt: "各写一句", agents: ["alpha", "beta"] }, api, context);
        expect(raw.isError).toBe(false);
        const text = textParts(raw)[0].text;
        expect(text).toMatch(/^## alpha\n回复\(echo\)：各写一句/);
        expect(text).toContain("\n\n## beta\n回复(echo)：各写一句");
        const last = details.at(-1) as { results: Array<{ agent: string }> };
        expect(last.results.map((r) => r.agent)).toEqual(["alpha", "beta"]);
        const bad = await fanout.execute({ prompt: "x", agents: ["nobody"] }, fakeApi("conv-fanout"), context);
        expect(bad.isError).toBe(true);
        expect(textParts(bad)[0].text).toContain("未启用的 agent：nobody");
    }, 20000);

    it("acp_status：列出 agent 的别名、安装与连接状态（ready 后含输入能力），以及别名组", async () => {
        putFakeBin("agy");
        const extension = await loadViaLoader({ ...configWith({ extra: {} }), groups: { pair: { agents: ["extra"] } } });
        const status = extension.tools!.find((item) => item.name === "acp_status") as ToolRegistration;
        const extraTool = extension.tools!.find((item) => item.name === "acp_extra") as ToolRegistration;
        const text = textParts(await status.execute({}, fakeApi("c"), { abortSignal: new AbortController().signal } as never))[0].text;
        expect(text).toContain("别名 agy（Antigravity）｜安装：PATH");
        expect(text).toContain("别名 extra｜命令：");
        expect(text).toContain("连接：disconnected");
        expect(text).toContain("组 pair（failover）：extra");
        // 连接一次后 ready 态应展示 promptCapabilities（输入能力）
        await extraTool.execute({ prompt: "ping" }, fakeApi("c"), { abortSignal: new AbortController().signal } as never);
        const readyText = textParts(await status.execute({}, fakeApi("c"), { abortSignal: new AbortController().signal } as never))[0].text;
        expect(readyText).toContain("输入能力：图片");
    }, 20000);

    it("acp_login：发起终端型登录 → 提示流回工具并要求带 code 再调；交码后成功；随后委托不再要求登录", async () => {
        const marker = join(dataState.root, "auth.json");
        const dir = mkdtempSync(join(tmpdir(), "acp-login-"));
        const extension = await loadViaLoader({ agents: { agy: { command: process.execPath, args: [agentScript, "auth"], env: { ACP_FAKE_AUTH_MARKER: marker, ACP_FAKE_LOGIN_CODE: "42" }, cwd: here } } });
        try {
            const context = { abortSignal: new AbortController().signal } as never;
            const login = extension.tools!.find((item) => item.name === "acp_login") as ToolRegistration;
            const delegate = extension.tools!.find((item) => item.name === "acp_agy") as ToolRegistration;
            // 未登录就委托：得到带 acp_login 指引的错误
            const blocked = await delegate.execute({ prompt: "x" }, fakeApi("c1"), context);
            expect(blocked.isError).toBe(true);
            expect(textParts(blocked)[0].text).toContain("acp_login（alias: agy）");
            // 发起登录：登录进程的提示流到工具输出，结果要求带 code 再调
            const out: string[] = [];
            const started = await login.execute({ alias: "agy" }, fakeApi("c1", (text) => out.push(text)), context);
            expect(textParts(started)[0].text).toContain("带 code 再次调用 acp_login");
            expect(out.join("")).toContain("https://example.test/login");
            const wrong = await login.execute({ alias: "agy", code: "0" }, fakeApi("c1"), context);
            expect(wrong.isError).toBe(true);
            expect(textParts(wrong)[0].text).toContain("代码不对");
            await login.execute({ alias: "agy" }, fakeApi("c1"), context);
            const done = await login.execute({ alias: "agy", code: "42" }, fakeApi("c1"), context);
            expect(done.isError).toBe(false);
            expect(textParts(done)[0].text).toContain("登录成功");
            const ok = await delegate.execute({ prompt: "y" }, fakeApi("c1"), context);
            expect(ok.isError).toBe(false);
            expect(textParts(ok)[0].text).toMatch(/^回复\(auth\)：y/);
            expect(existsSync(marker)).toBe(true);
            // 登出（v2 成功 isError:false；未知 alias 失败 isError:true）
            const outOk = await login.execute({ alias: "agy", logout: true }, fakeApi("c1"), context);
            expect(outOk.isError).toBe(false);
            expect(textParts(outOk)[0].text).toContain("已登出");
            const outFail = await login.execute({ alias: "nobody", logout: true }, fakeApi("c1"), context);
            expect(outFail.isError).toBe(true);
            expect(textParts(outFail)[0].text).toContain("登出失败");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30000);

    it("工具执行：连续调用默认各开新会话；把结果里的 sessionId 传回才续接（模型视角的链路）", async () => {
        const extension = await loadViaLoader(configWith({ echo: {} }));
        const tool = extension.tools![0] as ToolRegistration;
        const context = { abortSignal: new AbortController().signal } as never;
        const textOf = (raw: unknown) => (raw as { output: Array<{ text: string }> }).output[0].text;
        const first = textOf(await tool.execute({ prompt: "先分析" }, fakeApi("conv-a"), context));
        const second = textOf(await tool.execute({ prompt: "无关任务" }, fakeApi("conv-a"), context));
        // 同一 seedagent 会话、没传 sessionId：agent 侧各记第 1 条——上一个任务的历史没带过来
        expect(second).toContain("｜本会话第 1 条");
        const sessionId = /sessionId="([^"]+)"/.exec(first)![1];
        const third = textOf(await tool.execute({ prompt: "照分析去改", sessionId }, fakeApi("conv-a"), context));
        expect(third).toContain("｜本会话第 2 条");
        expect(third).toContain(`sessionId="${sessionId}"`);
    }, 20000);

    it("race 组：快成员胜出立刻返回（不等挂起的慢成员），胜者状态锁定不被败者中止覆盖；特殊字符 alias 侧车路径安全", async () => {
        const extension = await loadViaLoader({
            agents: {
                fast: { command: process.execPath, args: [agentScript, "echo"], cwd: here },
                slow: { command: process.execPath, args: [agentScript, "hang"], cwd: here },
                "my/agent:1": { command: process.execPath, args: [agentScript, "echo"], cwd: here },
            },
            groups: {
                sprint: { agents: ["slow", "fast"], strategy: "race" },
            },
        });
        const sprint = extension.tools!.find((item) => item.name === "acp_sprint") as ToolRegistration;
        const { api, details } = apiRecordingDetails("conv-race");
        const started = Date.now();
        const raced = await sprint.execute({ prompt: "快跑" }, api, { abortSignal: new AbortController().signal } as never);
        expect(Date.now() - started).toBeLessThan(4000);
        expect(raced.isError).toBe(false);
        expect(textParts(raced)[0].text).toMatch(/^（由 fast 应答）\n回复\(echo\)：快跑/);
        // 返回体必须显式带终态 details，且未结束的败者槽位已被标为 aborted + endedAt（不卡在运行态）
        const returnedDetails = raced.details as unknown as { statusText?: string; results: Array<{ agent: string; status: string; endedAt?: number }> };
        expect(returnedDetails.statusText).toContain("fast");
        expect(returnedDetails.statusText).not.toContain("已中止");
        const loser = returnedDetails.results.find((r) => r.agent === "slow");
        expect(loser).toBeDefined();
        expect(loser!.status).toBe("aborted");
        expect(typeof loser!.endedAt).toBe("number");
        const lastDetails = details.at(-1) as { statusText?: string };
        expect(lastDetails.statusText).toContain("fast");
        expect(lastDetails.statusText).not.toContain("已中止");

        // 中止保护（execute 自身清理与侧车落盘边界）：api.details 抛 AbortError 时不覆写侧车为 error 且返回 aborted details；
        // 注：真实 pi-durable 对任务打 durable abort 标记时，ToolTask.abort 会抛弃 execute() 返回值并改以最后已提交的 slot.details + isError:true 结算。
        const abortController = new AbortController();
        const slowTool = extension.tools!.find((item) => item.name === "acp_slow") as ToolRegistration;
        const abortingApi = {
            ...(fakeApi("conv-abort") as object),
            details: async () => {
                if (abortController.signal.aborted) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
            },
        } as unknown as ToolExecutionApi;
        const pendingAbort = slowTool.execute({ prompt: "会中止" }, abortingApi, { abortSignal: abortController.signal } as never);
        setTimeout(() => abortController.abort(), 150);
        const abortedRes = await pendingAbort;
        expect(abortedRes.isError).toBe(false);
        const abortedDetails = abortedRes.details as unknown as { results: Array<{ status: string; endedAt?: number }> };
        expect(abortedDetails.results[0].status).toBe("aborted");
        expect(typeof abortedDetails.results[0].endedAt).toBe("number");

        const custom = extension.tools!.find((item) => item.name === "acp_my_agent_1") as ToolRegistration;
        const customRes = await custom.execute({ prompt: "特殊别名" }, fakeApi("conv-custom"), { abortSignal: new AbortController().signal } as never);
        expect(customRes.isError).toBe(false);
        const ownerDir = join(dataState.root, "extension-data", "acp-agents", "traces");
        const sidecars = readdirSync(ownerDir).flatMap((sub) => readdirSync(join(ownerDir, sub)));
        expect(sidecars.some((name) => name.includes("acp-my_agent_1-") && name.endsWith(".jsonl"))).toBe(true);
    }, 20000);
    });
});
