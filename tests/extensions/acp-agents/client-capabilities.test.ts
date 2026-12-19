/**
 * client-capabilities 测试：两层。
 *
 * 单元层：register(app 桩) 捕获 7 个处理器后直接调用（不经过 SDK 的参数校验与错误转换），
 * 断言处理器返回的 SDK 应答形状与抛出的错误 code / message；子进程一律注入 spawnImpl
 * （起一个 Node 子进程按脚本行事），信号 / 退出行为确定、不依赖本机装了什么。
 * 错误形状两条路都测：SDK 的 RequestError 类拿不到（桩里没有）时退回 `Error + code`；
 * 拿得到时抛的是 SDK 的类（经真实 SDK 转发时 code 才能过线）。
 *
 * 端到端层：真实 SDK 的 client() + stdio NDJSON + 子进程里的假 agent（fake-acp-caps-agent.mjs，
 * 官方 SDK agent()）。initialize 带 clientCapabilities {fs, terminal}，假 agent 在 session/prompt
 * 里反向请求 fs/read_text_file、fs/write_text_file、terminal/create → output → wait_for_exit → output → release，
 * 把结果拼成文本回给 client；再测越界路径时假 agent 拿到的错误码。
 *
 * 隔离纪律：每个用例独立临时目录与实例，afterEach dispose / 关连接 / 杀子进程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
    resolveAcpSdk,
    setAcpSdkForTests,
    type AcpActiveSession,
    type AcpClientApp,
    type AcpClientConnection,
} from "@/extensions/acp-agents/acp-sdk-runtime.js";
import { createClientCapabilities, type ClientCapabilities, type TerminalEvent } from "@/extensions/acp-agents/client-capabilities.js";
import { resolveWinBatchSpawn } from "@/shared/win-process.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

setAcpContext({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, paths: { logsDir: tmpdir(), vendorDir: (s = "") => join(tmpdir(), s) }, config: { get: () => ({}), host: () => ({}) } } as any);

const here = dirname(fileURLToPath(import.meta.url));
const agentScript = join(here, "fake-acp-caps-agent.mjs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询等待条件成立（子进程事件是异步到的）。 */
async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error("等待条件超时");
        await sleep(10);
    }
}

/** 取错误对象（ rejects 的结果），便于逐字段断言。 */
const errorOf = (promise: Promise<unknown>): Promise<Error & { code?: number; data?: unknown }> =>
    promise.then(
        () => {
            throw new Error("期望拒绝，却成功返回");
        },
        (error: unknown) => error as Error & { code?: number },
    );

// ─── 单元层 ────────────────────────────────────────────────────────────────

type Handler = (context: unknown) => unknown;

/** AcpClientApp 桩：记下每个方法注册的处理器，call() 直接调用。 */
function stubApp() {
    const handlers = new Map<string, Handler>();
    const app = {
        onRequest(method: string, handler: Handler) {
            handlers.set(method, handler);
            return app;
        },
    } as unknown as AcpClientApp;
    const call = (method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
        const handler = handlers.get(method);
        if (!handler) throw new Error(`未注册的处理器：${method}`);
        return Promise.resolve(handler({ method, params, requestId: "r-1", signal }));
    };
    return { app, handlers, call };
}

/** 没有 RequestError 的 SDK 桩：处理器退回 `Error + code` 的形状。 */
const sdkStubWithoutRequestError = {
    client: () => {
        throw new Error("stub");
    },
    ndJsonStream: () => {
        throw new Error("stub");
    },
};

/** 与 SDK 的 RequestError 同形状的假类：用来断言「SDK 类可用时抛的是它」。 */
class FakeRequestError extends Error {
    constructor(
        readonly code: number,
        message: string,
        readonly data?: unknown,
    ) {
        super(message);
        this.name = "RequestError";
    }
}

interface SpawnCall {
    command: string;
    args: readonly string[];
    options: SpawnOptions | undefined;
}

/**
 * 注入用的 spawn：忽略真实命令，一律用当前 Node 起 `-e <script>`（stdio 全管道，cwd / env 透传）。
 * 脚本行为由测试给定：大量输出后退出、长睡直到被杀……信号与退出码因此确定。
 */
function nodeSpawn(script: string, calls: SpawnCall[]): typeof spawn {
    return ((command: string, args?: readonly string[], options?: SpawnOptions) => {
        calls.push({ command, args: args ?? [], options });
        return spawn(process.execPath, ["-e", script], { ...options, windowsVerbatimArguments: false, stdio: "pipe" });
    }) as unknown as typeof spawn;
}
const BIG_OUTPUT_SCRIPT = `process.stdout.write("x".repeat(200000)); process.exitCode = 3;`;
const FOREVER_SCRIPT = `setInterval(() => {}, 1000);`;
const QUICK_OUTPUT_SCRIPT = `process.stdout.write("out-ok\\n"); process.exitCode = 7;`;
const BOTH_STREAMS_SCRIPT = `process.stdout.write("out-line\\n"); process.stderr.write("err-line\\n"); process.exitCode = 0;`;
/** 先一大块，隔 100ms 再一小块：父进程侧一定是两个独立的 data 事件（覆盖「大块后来小块」的丢头部路径）。 */
const BIG_THEN_SMALL_SCRIPT = `process.stdout.write("x".repeat(5000)); setTimeout(() => { process.stdout.write("tail"); process.exitCode = 0; }, 100);`;

const CLIENT_METHODS = [
    "fs/read_text_file",
    "fs/write_text_file",
    "terminal/create",
    "terminal/output",
    "terminal/wait_for_exit",
    "terminal/release",
    "terminal/kill",
];

describe("acp-agents client-capabilities（单元：register 桩 + 直接调用处理器）", () => {
    const instances: ClientCapabilities[] = [];
    const tempDirs: string[] = [];
    let root: string;
    let outside: string;

    const newCaps = (deps: Partial<Parameters<typeof createClientCapabilities>[0]> = {}) => {
        const caps = createClientCapabilities({ allowedDirs: () => [root], ...deps });
        instances.push(caps);
        return caps;
    };
    /** 建好桩并注册，返回 call()。 */
    const mounted = (deps: Partial<Parameters<typeof createClientCapabilities>[0]> = {}) => {
        const stub = stubApp();
        newCaps(deps).register(stub.app);
        return stub;
    };
    const tempDir = (prefix: string) => {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    };

    beforeEach(() => {
        setAcpSdkForTests(sdkStubWithoutRequestError);
        root = tempDir("acp-caps-root-");
        outside = tempDir("acp-caps-outside-");
    });
    afterEach(() => {
        while (instances.length) instances.pop()!.dispose();
        while (tempDirs.length) {
            const dir = tempDirs.pop()!;
            try {
                rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
            } catch {
                // Windows 上刚被 kill 的子进程偶尔延迟释放 cwd 句柄，清理失败不掩盖真实断言
            }
        }
        setAcpSdkForTests(undefined);
    });

    it("register：把 fs/* 与 terminal/* 七个方法都挂到 client app 上", () => {
        const stub = mounted();
        expect([...stub.handlers.keys()].sort()).toEqual([...CLIENT_METHODS].sort());
    });

    // ─── 路径校验 ──────────────────────────────────────────────────────────

    it("越界拒绝：allowedDirs 之外的读 / 写都以 -32602 拒绝，消息带解析后的路径", async () => {
        const stub = mounted();
        const secret = join(outside, "secret.txt");
        writeFileSync(secret, "不能读");
        const read = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: secret }));
        expect(read.code).toBe(-32602);
        expect(read.message).toBe(`路径不在允许的目录内：${secret}`);
        const write = await errorOf(stub.call("fs/write_text_file", { sessionId: "s", path: join(outside, "new.txt"), content: "x" }));
        expect(write.code).toBe(-32602);
        expect(existsSync(join(outside, "new.txt"))).toBe(false);
    });

    it("越界拒绝：用 .. 逃出根目录同样被拒（按 resolve 后比较，不按字符串前缀）", async () => {
        const stub = mounted();
        const escape = `${root}${Array(3).fill("..").join("/")}/etc/passwd`;
        const error = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: escape }));
        expect(error.code).toBe(-32602);
    });

    it("越界拒绝：共享前缀的兄弟目录不算在根内（必须以根 + 分隔符开头）", async () => {
        const stub = mounted();
        const sibling = `${root}-evil`;
        tempDirs.push(sibling);
        mkdirSync(sibling);
        writeFileSync(join(sibling, "f.txt"), "f");
        const error = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: join(sibling, "f.txt") }));
        expect(error.code).toBe(-32602);
    });

    it("越界拒绝：相对路径、非字符串 path 以 -32602 拒绝", async () => {
        const stub = mounted();
        expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: "relative.txt" }))).code).toBe(-32602);
        expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: 42 }))).code).toBe(-32602);
    });

    it("allowedDirs 每次请求时取：目录集合变了，旧目录立刻失效", async () => {
        const stub = stubApp();
        let dirs = [root];
        const dynamic = createClientCapabilities({ allowedDirs: () => dirs });
        instances.push(dynamic);
        dynamic.register(stub.app);
        const file = join(root, "a.txt");
        writeFileSync(file, "a");
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file })).toEqual({ content: "a" });
        dirs = [outside];
        expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: file }))).code).toBe(-32602);
    });

    it("allowedDirs 按 sessionId 隔离，且符号链接逃逸被 -32602 拒绝", async () => {
        const stub = stubApp();
        const caps = createClientCapabilities({
            allowedDirs: (sessionId) => (sessionId === "s-a" ? [root] : sessionId === "s-b" ? [outside] : []),
        });
        instances.push(caps);
        caps.register(stub.app);
        const fileA = join(root, "a.txt");
        const fileB = join(outside, "b.txt");
        writeFileSync(fileA, "A");
        writeFileSync(fileB, "B");
        expect(await stub.call("fs/read_text_file", { sessionId: "s-a", path: fileA })).toEqual({ content: "A" });
        expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s-a", path: fileB }))).code).toBe(-32602);
        expect(await stub.call("fs/read_text_file", { sessionId: "s-b", path: fileB })).toEqual({ content: "B" });
        expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s-b", path: fileA }))).code).toBe(-32602);

        // 符号链接 / 目录联接指向允许目录之外：realpath 拦截
        const linkPath = join(root, "escape-link");
        let linked = false;
        try {
            symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
            linked = true;
        } catch {
            // 无权限建符号链接的环境跳过此子断言
        }
        if (linked) {
            expect((await errorOf(stub.call("fs/read_text_file", { sessionId: "s-a", path: join(linkPath, "b.txt") }))).code).toBe(-32602);
        }
        // 悬空符号链接指向允许目录之外的新文件：fs/write_text_file 也必须被 -32602 拦住（防沙箱逃逸）
        const danglingLink = join(root, "dangling-escape.txt");
        const outsideNewFile = join(outside, "created-via-dangling.txt");
        let danglingCreated = false;
        try {
            symlinkSync(outsideNewFile, danglingLink, "file");
            danglingCreated = true;
        } catch {
            // Windows 无管理员/开发者模式权限无法建文件符号链接时跳过
        }
        if (danglingCreated) {
            expect((await errorOf(stub.call("fs/write_text_file", { sessionId: "s-a", path: danglingLink, content: "pwn" }))).code).toBe(-32602);
            expect(existsSync(outsideNewFile)).toBe(false);
        }
        // 符号链接/联接祖先目录下的相对悬空符号链接：<root>/sub -> <outside>/deep，deep/rel-dangling -> ../escaped-rel.txt
        // 必须按真实父目录 realpath(dirname) 解析，绝不能按词法父目录误判在 root 内
        const outsideDeep = join(outside, "deep");
        mkdirSync(outsideDeep, { recursive: true });
        const subLink = join(root, "sub");
        const relDangling = join(outsideDeep, "rel-dangling.txt");
        const outsideRelTarget = join(outside, "escaped-rel.txt");
        let nestedDanglingCreated = false;
        try {
            symlinkSync(outsideDeep, subLink, process.platform === "win32" ? "junction" : "dir");
            symlinkSync("../escaped-rel.txt", relDangling, "file");
            nestedDanglingCreated = true;
        } catch {
            // 无符号链接权限的环境跳过
        }
        if (nestedDanglingCreated) {
            expect((await errorOf(stub.call("fs/write_text_file", { sessionId: "s-a", path: join(subLink, "rel-dangling.txt"), content: "pwn" }))).code).toBe(-32602);
            expect(existsSync(outsideRelTarget)).toBe(false);
        }
    });

    it("错误形状：SDK 的 RequestError 类可用时抛它的实例（code / message 原样），拿不到时退回 Error + code", async () => {
        const withCtor = stubApp();
        setAcpSdkForTests({ ...sdkStubWithoutRequestError, RequestError: FakeRequestError } as unknown as typeof sdkStubWithoutRequestError);
        const capsWithCtor = createClientCapabilities({ allowedDirs: () => [root] });
        instances.push(capsWithCtor);
        capsWithCtor.register(withCtor.app);
        const error = await errorOf(withCtor.call("fs/read_text_file", { sessionId: "s", path: join(outside, "x") }));
        expect(error).toBeInstanceOf(FakeRequestError);
        expect(error.code).toBe(-32602);

        setAcpSdkForTests(sdkStubWithoutRequestError);
        const fallback = await errorOf(mounted().call("fs/read_text_file", { sessionId: "s", path: join(outside, "x") }));
        expect(fallback).toBeInstanceOf(Error);
        expect(fallback).not.toBeInstanceOf(FakeRequestError);
        expect(fallback.code).toBe(-32602);
    });

    // ─── fs/read_text_file ─────────────────────────────────────────────────

    it("读成功：utf8 内容原样返回 { content }", async () => {
        const stub = mounted();
        const file = join(root, "nested", "hello.txt");
        mkdirSync(dirname(file));
        writeFileSync(file, "héllo\n世界 ✓\n");
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file })).toEqual({ content: "héllo\n世界 ✓\n" });
    });

    it("读成功：line（1 基）/ limit 按行切片", async () => {
        const stub = mounted();
        const file = join(root, "lines.txt");
        writeFileSync(file, "l1\nl2\nl3\nl4\n");
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file, line: 2, limit: 2 })).toEqual({ content: "l2\nl3\n" });
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file, line: 4 })).toEqual({ content: "l4\n" });
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file, limit: 1 })).toEqual({ content: "l1\n" });
        // 协议里 null 与缺省同义
        expect(await stub.call("fs/read_text_file", { sessionId: "s", path: file, line: null, limit: null })).toEqual({ content: "l1\nl2\nl3\nl4\n" });
    });

    it("读失败：文件不存在 → -32603，消息带 IO 原因", async () => {
        const stub = mounted();
        const error = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: join(root, "missing.txt") }));
        expect(error.code).toBe(-32603);
        expect(error.message).toMatch(/ENOENT/);
        expect(error.message).toContain(join(root, "missing.txt"));
    });

    it("读失败：超过 10MB → -32603（按 stat 大小判断，不读进来）", async () => {
        const stub = mounted();
        const big = join(root, "big.bin");
        writeFileSync(big, "");
        truncateSync(big, 10 * 1024 * 1024 + 1);
        const error = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: big }));
        expect(error.code).toBe(-32603);
        expect(error.message).toMatch(/过大/);
    });

    it("读失败：路径是目录 → -32603", async () => {
        const stub = mounted();
        const error = await errorOf(stub.call("fs/read_text_file", { sessionId: "s", path: root }));
        expect(error.code).toBe(-32603);
    });

    // ─── fs/write_text_file ────────────────────────────────────────────────

    it("写成功：新建与覆盖都返回 {}，内容落盘为 utf8", async () => {
        const stub = mounted();
        const file = join(root, "w.txt");
        expect(await stub.call("fs/write_text_file", { sessionId: "s", path: file, content: "第一版" })).toEqual({});
        expect(readFileSync(file, "utf8")).toBe("第一版");
        expect(await stub.call("fs/write_text_file", { sessionId: "s", path: file, content: "第二版 ✓" })).toEqual({});
        expect(readFileSync(file, "utf8")).toBe("第二版 ✓");
    });

    it("写失败：父目录不存在 → -32603，且不自动建目录", async () => {
        const stub = mounted();
        const file = join(root, "no-such-dir", "w.txt");
        const error = await errorOf(stub.call("fs/write_text_file", { sessionId: "s", path: file, content: "x" }));
        expect(error.code).toBe(-32603);
        expect(error.message).toMatch(/父目录不存在/);
        expect(existsSync(dirname(file))).toBe(false);
    });

    it("写失败：content 不是字符串 → -32602", async () => {
        const stub = mounted();
        const error = await errorOf(stub.call("fs/write_text_file", { sessionId: "s", path: join(root, "w.txt"), content: 1 }));
        expect(error.code).toBe(-32602);
    });

    // ─── terminal/* ────────────────────────────────────────────────────────

    it("终端：create → 等退出 → output（输出 + 截断标记 + exitStatus）→ 再 output 只给新增 → release", async () => {
        const events: TerminalEvent[] = [];
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(BIG_OUTPUT_SCRIPT, calls), onTerminalEvent: (e) => events.push(e), maxBufferBytes: 1000 });
        const created = (await stub.call("terminal/create", { sessionId: "s", command: "whatever", args: ["a"], env: [{ name: "CAPS_T", value: "1" }], cwd: root })) as {
            terminalId: string;
        };
        expect(typeof created.terminalId).toBe("string");
        // shell / 参数 / cwd / env / 管道的组装方式（按当前平台检查 shell 与参数转义）
        expect(calls).toHaveLength(1);
        if (process.platform === "win32") {
            // Windows 上非 .exe/.com 的安全裸名命令（如 cmd 内置）不外包引号走 cmd.exe /d /s /v:off /c + quoteWinCmdArg；.exe 则直连（见后续专测）
            expect(calls[0].command).toBe(process.env.ComSpec || "cmd.exe");
            expect(calls[0].args).toEqual(["/d", "/s", "/v:off", "/c", '"whatever ^"a^""']);
        } else {
            expect(calls[0].command).toBe(process.env.SHELL ?? "/bin/sh");
            expect(calls[0].args).toEqual(["-c", "whatever 'a'"]);
        }
        expect(calls[0].options?.cwd).toBe(root);
        expect(calls[0].options?.env).toMatchObject({ CAPS_T: "1", PATH: process.env.PATH });
        expect(calls[0].options?.stdio).toBe("pipe");

        // 等退出 → { exitCode: 3, signal: null }
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: created.terminalId })).toEqual({ exitCode: 3, signal: null });
        const after = (await stub.call("terminal/output", { sessionId: "s", terminalId: created.terminalId })) as {
            output: string;
            truncated: boolean;
            exitStatus: unknown;
        };
        expect(after.exitStatus).toEqual({ exitCode: 3, signal: null });
        expect(after.truncated).toBe(true);
        // 环形缓冲丢头部保尾部：留下的是尾部 ≤ 1000 字节的 x（不断言 stderr 的相对顺序，见下一个用例）
        expect(Buffer.byteLength(after.output, "utf8")).toBeLessThanOrEqual(1000);
        expect(after.output).toMatch(/^x+$/);
        // 已退出后再等：立即返回
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: created.terminalId })).toEqual({ exitCode: 3, signal: null });
        // 非破坏性读取（对齐 ACP v1 规范与 Zed）：再次调 output 仍返回完整环形缓冲与截断标记
        const next = (await stub.call("terminal/output", { sessionId: "s", terminalId: created.terminalId })) as { output: string; truncated: boolean; exitStatus: unknown };
        expect(next).toEqual(after);
        // 事件：输出事件若干 + 一条退出事件
        const outputs = events.filter((e) => e.type === "output");
        expect(outputs.length).toBeGreaterThan(0);
        expect(outputs.every((e) => e.type === "output" && e.terminalId === created.terminalId && typeof e.data === "string")).toBe(true);
        expect(events.filter((e) => e.type === "exit")).toEqual([{ type: "exit", terminalId: created.terminalId, exitCode: 3, signal: null, sessionId: expect.any(String) }]);
        // release 返回 {}，之后这个 id 未知
        expect(await stub.call("terminal/release", { sessionId: "s", terminalId: created.terminalId })).toEqual({});
        expect((await errorOf(stub.call("terminal/output", { sessionId: "s", terminalId: created.terminalId }))).code).toBe(-32602);
    }, 10000);

    it("终端：create 缺省用 allowedDirs 的第一个当 cwd；请求里的 cwd 优先；cwd 不存在 / 非绝对 → -32602", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, calls) });
        const a = (await stub.call("terminal/create", { sessionId: "s", command: "x" })) as { terminalId: string };
        expect(calls[0].options?.cwd).toBe(root);
        const other = tempDir("acp-caps-other-");
        const b = (await stub.call("terminal/create", { sessionId: "s", command: "x", cwd: other })) as { terminalId: string };
        expect(calls[1].options?.cwd).toBe(other);
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s", command: "x", cwd: join(root, "nope") }))).code).toBe(-32602);
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s", command: "x", cwd: "relative" }))).code).toBe(-32602);
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s", command: "" }))).code).toBe(-32602);
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s" }))).code).toBe(-32602);
        expect(calls).toHaveLength(2);
        await Promise.all([a, b].map((t) => stub.call("terminal/release", { sessionId: "s", terminalId: t.terminalId })));
    });

    it("终端：output 的 exitStatus 运行中为 null，退出后为 { exitCode, signal }", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(FOREVER_SCRIPT, calls) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        const running = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string; truncated: boolean; exitStatus: unknown };
        expect(running).toEqual({ output: "", truncated: false, exitStatus: null });
        await stub.call("terminal/kill", { sessionId: "s", terminalId });
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: null, signal: "SIGTERM" });
        const exited = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { exitStatus: unknown };
        expect(exited.exitStatus).toEqual({ exitCode: null, signal: "SIGTERM" });
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：stdout 与 stderr 都进同一输出缓冲（到达顺序以实际为准）", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(BOTH_STREAMS_SCRIPT, calls) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x" })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: 0, signal: null });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string; truncated: boolean };
        expect(out.truncated).toBe(false);
        expect(out.output).toContain("out-line\n");
        expect(out.output).toContain("err-line\n");
        expect(out.output).toHaveLength("out-line\nerr-line\n".length);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：outputByteLimit 收窄该终端的缓冲上限（不超过 maxBufferBytes）", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(BIG_THEN_SMALL_SCRIPT, calls), maxBufferBytes: 50_000 });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x", outputByteLimit: 300 })) as { terminalId: string };
        await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string; truncated: boolean };
        expect(out.truncated).toBe(true);
        expect(Buffer.byteLength(out.output, "utf8")).toBe(300);
        // 「大块之后来一个小块」只修掉头块的零头（4 字节），不会把大块整个挤掉：296 个 x + tail
        expect(out.output).toMatch(/^x{296}tail$/);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：小数 outputByteLimit 向下取整且不会在丢头部循环里死循环", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, calls), maxBufferBytes: 50_000 });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x", outputByteLimit: 3.7 })) as { terminalId: string };
        await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string; truncated: boolean };
        expect(out.truncated).toBe(true);
        expect(Buffer.byteLength(out.output, "utf8")).toBeLessThanOrEqual(3);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：多字节字符跨块 / 跨截断边界不产生乱码", async () => {
        const calls: SpawnCall[] = [];
        // 每块 3 字节的「✓」：上限 10 字节 → 截断边界落在字符中间也要对齐
        const script = `process.stdout.write(Buffer.from(Array(20).fill("✓").join(""), "utf8"));`;
        const stub = mounted({ spawnImpl: nodeSpawn(script, calls), maxBufferBytes: 10 });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x" })) as { terminalId: string };
        await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string; truncated: boolean };
        expect(out.truncated).toBe(true);
        expect(out.output).toMatch(/^✓+$/);
        expect(Buffer.byteLength(out.output, "utf8")).toBeLessThanOrEqual(10);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：真实 shell（缺省 spawn）跑命令 / exit 7，输出与退出码经 output / wait_for_exit 回到调用方", async () => {
        const stub = mounted();
        const command = process.platform === "win32" ? `"${process.execPath}" -e "process.stdout.write('shell-ok\\n'); process.exit(7)"` : "printf 'shell-ok\\n'; exit 7";
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: 7, signal: null });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string };
        expect(out.output).toBe("shell-ok\n");
        expect(await stub.call("terminal/release", { sessionId: "s", terminalId })).toEqual({});
    }, 10000);

    it.skipIf(process.platform !== "win32")("终端（Windows）：带 args 时直接 spawn 保留空格 / 反斜杠 / %PATH% 原义", async () => {
        const stub = mounted();
        const { terminalId } = (await stub.call("terminal/create", {
            sessionId: "s",
            command: process.execPath,
            args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "a b", "c\\d\\", "%PATH%"],
        })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: 0, signal: null });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string };
        expect(JSON.parse(out.output)).toEqual(["a b", "c\\d\\", "%PATH%"]);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it.skipIf(process.platform !== "win32")("终端（Windows）：cmd 内置命令 echo 带 args 正常执行，且 .cmd shim 参数含引号/元字符/% 绝不发生命令注入", async () => {
        const stub = mounted();
        // 1. 内置命令 echo 带 args：不给 echo 加引号，退出码必须为 0
        const echoTerm = (await stub.call("terminal/create", { sessionId: "s", command: "echo", args: ["hello"] })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: echoTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const echoOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: echoTerm.terminalId })) as { output: string };
        expect(echoOut.output).toContain("hello");
        await stub.call("terminal/release", { sessionId: "s", terminalId: echoTerm.terminalId });

        // 2. 真实 .cmd shim 传入危险参数（含 \" + & / | / \%PATH% / !PATH!）：零注入且完整无损往返
        const jsFile = join(root, "dump-args.js");
        const cmdFile = join(root, "dump-args.cmd");
        writeFileSync(jsFile, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
        writeFileSync(cmdFile, `@ECHO off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
        const nastyArgs = ['a" & echo INJECTED_BY_CMD & "b', 'a" | echo PIPE_INJ', "foo\\%PATH%", "bang!PATH!", "trail\\"];
        const shimTerm = (await stub.call("terminal/create", { sessionId: "s", command: cmdFile, args: nastyArgs })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: shimTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const shimOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: shimTerm.terminalId })) as { output: string };
        expect(shimOut.output).not.toContain("INJECTED_BY_CMD\r\n");
        expect(JSON.parse(shimOut.output)).toEqual(nastyArgs);
        await stub.call("terminal/release", { sessionId: "s", terminalId: shimTerm.terminalId });
    }, 10000);

    it.skipIf(process.platform !== "win32")("终端（Windows）：cwd 下的裸 .cmd 与相对路径无后缀 .cmd 均按批处理双层转义（防 BatBadBut 注入）", async () => {
        const stub = mounted();
        const jsFile = join(root, "dump-args.js");
        writeFileSync(jsFile, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
        // (a) cwd 下裸命令 local-shim.cmd（不在 PATH 中），且 cwd 下有 echo.cmd 不应劫持内置 echo
        writeFileSync(join(root, "local-shim.cmd"), `@ECHO off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
        writeFileSync(join(root, "echo.cmd"), "@ECHO off\r\necho HIJACKED_ECHO\r\n");
        // (b) cwd 子目录下无后缀相对路径 ./bin/rel-shim 与 .\bin\rel-shim（cwd !== process.cwd()）
        const binDir = join(root, "bin");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "rel-shim.cmd"), `@ECHO off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);

        const nastyArgs = ['a" & echo INJECTED_BY_CMD & "b', 'a" | echo PIPE_INJ', "trail\\"];

        // 1. cwd 下裸命令 local-shim：必须识别为 isBatch=true，零注入且参数无损
        const bareTerm = (await stub.call("terminal/create", { sessionId: "s", command: "local-shim", args: nastyArgs, cwd: root })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: bareTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const bareOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: bareTerm.terminalId })) as { output: string };
        expect(bareOut.output).not.toContain("INJECTED_BY_CMD\r\n");
        expect(JSON.parse(bareOut.output)).toEqual(nastyArgs);
        await stub.call("terminal/release", { sessionId: "s", terminalId: bareTerm.terminalId });

        // 2. 相对路径 ./bin/rel-shim 与 .\bin\rel-shim（cwd !== process.cwd()）：必须相对 cwd 解析为 .cmd
        for (const relCmd of ["./bin/rel-shim", ".\\bin\\rel-shim"]) {
            const relTerm = (await stub.call("terminal/create", { sessionId: "s", command: relCmd, args: nastyArgs, cwd: root })) as { terminalId: string };
            expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: relTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
            const relOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: relTerm.terminalId })) as { output: string };
            expect(relOut.output).not.toContain("INJECTED_BY_CMD\r\n");
            expect(JSON.parse(relOut.output)).toEqual(nastyArgs);
            await stub.call("terminal/release", { sessionId: "s", terminalId: relTerm.terminalId });
        }

        // 3. cwd 存在 echo.cmd 时，裸内置命令 echo 仍走 cmd.exe 内置 echo，不被 cwd\echo.cmd 劫持
        const echoTerm = (await stub.call("terminal/create", { sessionId: "s", command: "echo", args: ["hello-builtin"], cwd: root })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: echoTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const echoOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: echoTerm.terminalId })) as { output: string };
        expect(echoOut.output).toContain("hello-builtin");
        expect(echoOut.output).not.toContain("HIJACKED_ECHO");
        await stub.call("terminal/release", { sessionId: "s", terminalId: echoTerm.terminalId });

        // 4. resolveWinBatchSpawn 默认不从工作区 cwd 劫持裸命令（PATH 未命中时抛 ENOENT）；显式 searchCwd: true 时识别 cwd 下的裸 .cmd；相对路径始终识别
        expect(() => resolveWinBatchSpawn("local-shim", nastyArgs, "win32", "", root)).toThrow(/ENOENT/);
        const resolvedBare = resolveWinBatchSpawn("local-shim", nastyArgs, "win32", "", root, undefined, { searchCwd: true });
        expect(resolvedBare.isBatch).toBe(true);
        expect(resolvedBare.windowsVerbatimArguments).toBe(true);
        const resolvedRel = resolveWinBatchSpawn("./bin/rel-shim", nastyArgs, "win32", "", root);
        expect(resolvedRel.isBatch).toBe(true);
        expect(resolvedRel.windowsVerbatimArguments).toBe(true);

        // 5. 尾随空格/点（C1）："local-shim.cmd " / "local-shim.cmd." 仍按批处理双层转义，防 BatBadBut 命令注入
        for (const sneaky of [join(root, "local-shim.cmd "), join(root, "local-shim.cmd.")]) {
            const sneakyTerm = (await stub.call("terminal/create", { sessionId: "s", command: sneaky, args: nastyArgs, cwd: root })) as { terminalId: string };
            expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: sneakyTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
            const sneakyOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: sneakyTerm.terminalId })) as { output: string };
            expect(sneakyOut.output).not.toContain("INJECTED_BY_CMD\r\n");
            expect(JSON.parse(sneakyOut.output)).toEqual(nastyArgs);
            await stub.call("terminal/release", { sessionId: "s", terminalId: sneakyTerm.terminalId });
        }

        // 6. M39：shell 风格 command（含空白子命令/参数）且同时带 args 时，与 POSIX 同口径拼接，且首命令为 .cmd 时仍走双层转义零注入
        const shellBatchTerm = (await stub.call("terminal/create", {
            sessionId: "s",
            command: "local-shim subcmd",
            args: nastyArgs,
            cwd: root,
        })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: shellBatchTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const shellBatchOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: shellBatchTerm.terminalId })) as { output: string };
        expect(shellBatchOut.output).not.toContain("INJECTED_BY_CMD\r\n");
        expect(JSON.parse(shellBatchOut.output)).toEqual(["subcmd", ...nastyArgs]);
        await stub.call("terminal/release", { sessionId: "s", terminalId: shellBatchTerm.terminalId });

        const shellNodeTerm = (await stub.call("terminal/create", {
            sessionId: "s",
            command: `"${process.execPath}" "${jsFile}" pre-arg`,
            args: ["a b", "%PATH%"],
            cwd: root,
        })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId: shellNodeTerm.terminalId })).toEqual({ exitCode: 0, signal: null });
        const shellNodeOut = (await stub.call("terminal/output", { sessionId: "s", terminalId: shellNodeTerm.terminalId })) as { output: string };
        expect(JSON.parse(shellNodeOut.output)).toEqual(["pre-arg", "a b", "%PATH%"]);
        await stub.call("terminal/release", { sessionId: "s", terminalId: shellNodeTerm.terminalId });
    }, 15000);

    it.skipIf(process.platform !== "win32")("M44：Windows 8.3 短路径与长路径双向兼容，且仍拦截沙箱外 8.3 路径与符号链接逃逸", async () => {
        const longRoot = tempDir("acp-caps-longdirectoryname-");
        const longOutside = tempDir("acp-caps-longoutside-");
        const toShort = (dir: string) =>
            execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${dir}") do @echo %~sI`], {
                encoding: "utf8",
                windowsVerbatimArguments: true,
            } as unknown as { encoding: "utf8" }).trim();
        const shortRoot = toShort(longRoot);
        const shortOutside = toShort(longOutside);
        // 卷未开启 8.3 短文件名生成时跳过
        if (shortRoot.toLowerCase() === longRoot.toLowerCase() || !/~\d+/.test(shortRoot)) return;

        writeFileSync(join(longRoot, "note.txt"), "short-path-ok");
        writeFileSync(join(longOutside, "secret.txt"), "secret");

        // 1. allowedDirs 为长路径，请求使用 8.3 短路径读/写
        const stubLong = stubApp();
        newCaps({ allowedDirs: () => [longRoot] }).register(stubLong.app);
        expect(await stubLong.call("fs/read_text_file", { sessionId: "s", path: join(shortRoot, "note.txt") })).toEqual({
            content: "short-path-ok",
        });
        expect(
            await stubLong.call("fs/write_text_file", { sessionId: "s", path: join(shortRoot, "new.txt"), content: "written-via-short" }),
        ).toEqual({});
        expect(readFileSync(join(longRoot, "new.txt"), "utf8")).toBe("written-via-short");
        // 沙箱外 8.3 短路径仍被 -32602 拒绝
        expect((await errorOf(stubLong.call("fs/read_text_file", { sessionId: "s", path: join(shortOutside, "secret.txt") }))).code).toBe(
            -32602,
        );
        // 8.3 短路径下的 junction 逃逸仍被 -32602 拒绝
        const escapeJunction = join(longRoot, "escape-junc");
        let junctionCreated = false;
        try {
            symlinkSync(longOutside, escapeJunction, "junction");
            junctionCreated = true;
        } catch {
            /* ignore */
        }
        if (junctionCreated) {
            expect(
                (await errorOf(stubLong.call("fs/read_text_file", { sessionId: "s", path: join(shortRoot, "escape-junc", "secret.txt") }))).code,
            ).toBe(-32602);
        }

        // 2. allowedDirs 为 8.3 短路径，请求使用长路径读
        const stubShort = stubApp();
        newCaps({ allowedDirs: () => [shortRoot] }).register(stubShort.app);
        expect(await stubShort.call("fs/read_text_file", { sessionId: "s", path: join(longRoot, "note.txt") })).toEqual({
            content: "short-path-ok",
        });
    });

    it("终端：注入 spawnImpl 时，升级强杀分支直接发 SIGKILL 而不触发宿主 taskkill", async () => {
        vi.useFakeTimers();
        try {
            const signals: string[] = [];
            const fakeChild = Object.assign(new Readable({ read() {} }), {
                pid: 999_999,
                stdout: new Readable({ read() {} }),
                stderr: new Readable({ read() {} }),
                stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
                kill(sig: string) {
                    signals.push(sig);
                    return true;
                },
            }) as unknown as ChildProcess;
            const stub = mounted({ spawnImpl: (() => fakeChild) as unknown as typeof spawn });
            const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
            await stub.call("terminal/kill", { sessionId: "s", terminalId });
            expect(signals).toEqual(["SIGTERM"]);
            vi.advanceTimersByTime(5000);
            expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
            fakeChild.emit("exit", null, "SIGKILL");
            fakeChild.emit("close", null, "SIGKILL");
        } finally {
            vi.useRealTimers();
        }
    });

    it.skipIf(process.platform === "win32")("终端：args 经 POSIX 转义后接在 command 后，含空格 / 单引号 / 分号的参数在真实 shell 里仍是单个参数", async () => {
        const stub = mounted();
        // command + args 拼成一行：printf '%s\n' 'a b' 'it'\''s' 'x;y' '' → 每个参数一行（空参数也给一行）
        const { terminalId } = (await stub.call("terminal/create", {
            sessionId: "s",
            command: "printf '%s\\n'",
            args: ["a b", "it's", "x;y", ""],
        })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: 0, signal: null });
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string };
        expect(out.output).toBe("a b\nit's\nx;y\n\n");
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("终端：kill 对运行中的进程发 SIGTERM 并返回 {}；wait_for_exit 随后以 { exitCode: null, signal: 'SIGTERM' } 结束；exit 事件带信号", async () => {
        const events: TerminalEvent[] = [];
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(FOREVER_SCRIPT, calls), onTerminalEvent: (e) => events.push(e) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        expect(await stub.call("terminal/kill", { sessionId: "s", terminalId })).toEqual({});
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: null, signal: "SIGTERM" });
        await until(() => events.some((e) => e.type === "exit"));
        expect(events.find((e) => e.type === "exit")).toEqual({ type: "exit", terminalId, exitCode: null, signal: "SIGTERM", sessionId: expect.any(String) });
        // 已退出的终端再 kill / release 都无害
        expect(await stub.call("terminal/kill", { sessionId: "s", terminalId })).toEqual({});
        expect(await stub.call("terminal/release", { sessionId: "s", terminalId })).toEqual({});
    }, 10000);

    it("终端：release 杀掉还在跑的进程并返回 {}；之后该 id 未知", async () => {
        const events: TerminalEvent[] = [];
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(FOREVER_SCRIPT, calls), onTerminalEvent: (e) => events.push(e) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        expect(await stub.call("terminal/release", { sessionId: "s", terminalId })).toEqual({});
        await until(() => events.some((e) => e.type === "exit"));
        expect(events.find((e) => e.type === "exit")).toEqual({ type: "exit", terminalId, exitCode: null, signal: "SIGTERM", sessionId: expect.any(String) });
        expect((await errorOf(stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId }))).code).toBe(-32602);
        expect((await errorOf(stub.call("terminal/release", { sessionId: "s", terminalId }))).code).toBe(-32602);
    }, 10000);

    it("终端：未知 terminalId → -32602「未知的终端」（output / wait_for_exit / release / kill）", async () => {
        const stub = mounted();
        for (const method of ["terminal/output", "terminal/wait_for_exit", "terminal/release", "terminal/kill"]) {
            const error = await errorOf(stub.call(method, { sessionId: "s", terminalId: "nope" }));
            expect(error.code, method).toBe(-32602);
            expect(error.message, method).toBe("未知的终端");
        }
    });

    it("wait_for_exit 被 signal 中止：以 -32800 拒绝，进程不受影响；已中止的 signal 立即拒绝", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(FOREVER_SCRIPT, calls) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        const controller = new AbortController();
        const pending = errorOf(stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId }, controller.signal));
        setTimeout(() => controller.abort(), 30);
        const error = await pending;
        expect(error.code).toBe(-32800);
        // 中止只影响这次等待：终端还在跑
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as { exitStatus: unknown };
        expect(out.exitStatus).toBeNull();
        // 已中止的 signal：不等待，直接拒绝
        const aborted = AbortSignal.abort();
        expect((await errorOf(stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId }, aborted))).code).toBe(-32800);
        // 仍可正常等待（换一个未中止的请求）；release 杀掉进程后，在途的等待以信号退出结束
        const waiting = stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        expect(await stub.call("terminal/release", { sessionId: "s", terminalId })).toEqual({});
        expect(await waiting).toEqual({ exitCode: null, signal: "SIGTERM" });
    }, 10000);

    it("wait_for_exit：多个并发等待者在退出时都收到同一退出状态", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(`setTimeout(() => { process.exitCode = 5; }, 100);`, calls) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x" })) as { terminalId: string };
        const waits = await Promise.all([
            stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId }),
            stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId }),
        ]);
        expect(waits).toEqual([
            { exitCode: 5, signal: null },
            { exitCode: 5, signal: null },
        ]);
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("dispose：杀掉全部终端且不再对外发 exit 事件，之后的引用一律未知；子进程确实退出", async () => {
        const events: TerminalEvent[] = [];
        const spawned: ChildProcess[] = [];
        let exitedCount = 0;
        const caps = newCaps({
            spawnImpl: ((_command: string, _args?: readonly string[], options?: SpawnOptions) => {
                const child = spawn(process.execPath, ["-e", FOREVER_SCRIPT], { ...options, windowsVerbatimArguments: false, stdio: "pipe" });
                child.once("exit", () => {
                    exitedCount += 1;
                });
                spawned.push(child);
                return child;
            }) as unknown as typeof spawn,
            onTerminalEvent: (e) => events.push(e),
        });
        const stub = stubApp();
        caps.register(stub.app);
        const ids: string[] = [];
        for (let i = 0; i < 2; i++) ids.push(((await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string }).terminalId);
        expect(spawned).toHaveLength(2);
        caps.dispose();
        await until(() => exitedCount === 2);
        // dispose 后不再向外部发 exit 事件（M6(2)）
        expect(events.filter((e) => e.type === "exit")).toEqual([]);
        for (const id of ids) expect((await errorOf(stub.call("terminal/output", { sessionId: "s", terminalId: id }))).code).toBe(-32602);
        caps.dispose(); // 幂等
    }, 10000);

    it("安全与竞态回归（H6/M6/L9）：dispose 后拒绝 createTerminal、跨 sessionId 禁止操作他人终端、重复 kill 不重置升级定时、settle 后不发 output、非数组 args/env 回 -32602", async () => {
        // 1. 跨 sessionId 隔离（H6）
        const calls: SpawnCall[] = [];
        const stub = mounted({ spawnImpl: nodeSpawn(FOREVER_SCRIPT, calls) });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s-owner", command: "sleep" })) as { terminalId: string };
        for (const method of ["terminal/output", "terminal/wait_for_exit", "terminal/kill", "terminal/release"]) {
            expect((await errorOf(stub.call(method, { sessionId: "s-other", terminalId }))).code, method).toBe(-32602);
        }
        await stub.call("terminal/release", { sessionId: "s-owner", terminalId });

        // 2. 非数组 args / env → -32602（M6(3)）
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s", command: "x", args: "not-array" }))).code).toBe(-32602);
        expect((await errorOf(stub.call("terminal/create", { sessionId: "s", command: "x", env: { FOO: "1" } }))).code).toBe(-32602);

        // 3. dispose() 与 createTerminal 竞态（H6）：已 dispose 拒绝创建且不拉子进程
        const afterDisposeCalls: SpawnCall[] = [];
        const caps = newCaps({ spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, afterDisposeCalls) });
        const stub2 = stubApp();
        caps.register(stub2.app);
        caps.dispose();
        expect((await errorOf(stub2.call("terminal/create", { sessionId: "s", command: "x", cwd: root }))).code).toBe(-32800);
        expect(afterDisposeCalls).toHaveLength(0);

        // 4. 重复 kill() 不重置升级定时器 & settle 后不再发 output（M6(1)/(2)）
        vi.useFakeTimers();
        try {
            const signals: string[] = [];
            const termEvents: TerminalEvent[] = [];
            const fakeStdout = new Readable({ read() {} });
            const fakeChild = Object.assign(new Readable({ read() {} }), {
                pid: 888_888,
                stdout: fakeStdout,
                stderr: new Readable({ read() {} }),
                stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
                kill(sig: string) {
                    signals.push(sig);
                    return true;
                },
            }) as unknown as ChildProcess;
            const stub3 = mounted({ spawnImpl: (() => fakeChild) as unknown as typeof spawn, onTerminalEvent: (e) => termEvents.push(e) });
            const created = (await stub3.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
            await stub3.call("terminal/kill", { sessionId: "s", terminalId: created.terminalId });
            vi.advanceTimersByTime(3000);
            // 3s 后再次 kill 不得把 5s 升级定时重置回 5s
            await stub3.call("terminal/kill", { sessionId: "s", terminalId: created.terminalId });
            vi.advanceTimersByTime(2000);
            expect(signals).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);
            fakeChild.emit("exit", 0, null);
            vi.advanceTimersByTime(1000); // 宽限期满触发 settle
            const beforeLate = termEvents.filter((e) => e.type === "output").length;
            fakeStdout.push(Buffer.from("late-after-settle"));
            expect(termEvents.filter((e) => e.type === "output").length).toBe(beforeLate);
        } finally {
            vi.useRealTimers();
        }

        // 5. Windows \\?\ 扩展路径前缀规范化（L9）
        if (process.platform === "win32") {
            const f = join(root, "extended.txt");
            writeFileSync(f, "win-extended-ok");
            expect(await stub.call("fs/read_text_file", { sessionId: "s", path: `\\\\?\\${f}` })).toEqual({ content: "win-extended-ok" });
        }
    });

    it("onTerminalEvent 抛异常不影响缓冲与退出交付", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({
            spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, calls),
            onTerminalEvent: () => {
                throw new Error("轨迹写坏了");
            },
        });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "x" })) as { terminalId: string };
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: 7, signal: null });
        expect(((await stub.call("terminal/output", { sessionId: "s", terminalId })) as { output: string }).output).toBe("out-ok\n");
        await stub.call("terminal/release", { sessionId: "s", terminalId });
    }, 10000);

    it("P-20(扩) 终端配额：超总条目上限时优先淘汰最老已 settled 终端；活跃终端达上限时返回 JSON-RPC 错误拒绝创建；dispose 清空", async () => {
        // 1. 总条目上限淘汰最老已 settled 终端（maxActiveTerminals=2, maxTotalTerminals=3）
        const quickCalls: SpawnCall[] = [];
        const capsEvict = newCaps({
            spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, quickCalls),
            maxActiveTerminals: 2,
            maxTotalTerminals: 3,
        });
        const stubEvict = stubApp();
        capsEvict.register(stubEvict.app);

        const createdIds: string[] = [];
        for (let i = 0; i < 3; i += 1) {
            const { terminalId } = (await stubEvict.call("terminal/create", { sessionId: "s", command: "quick" })) as { terminalId: string };
            await stubEvict.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
            createdIds.push(terminalId);
        }
        // 第 4 个创建触发淘汰最老的已 settled 终端 createdIds[0]，保留 [1]、[2] 与新创建的 [3]
        const fourth = (await stubEvict.call("terminal/create", { sessionId: "s", command: "quick" })) as { terminalId: string };
        await stubEvict.call("terminal/wait_for_exit", { sessionId: "s", terminalId: fourth.terminalId });
        expect((await errorOf(stubEvict.call("terminal/output", { sessionId: "s", terminalId: createdIds[0] }))).code).toBe(-32602);
        expect(await stubEvict.call("terminal/output", { sessionId: "s", terminalId: createdIds[1] })).toMatchObject({ output: "out-ok\n" });
        expect(await stubEvict.call("terminal/output", { sessionId: "s", terminalId: fourth.terminalId })).toMatchObject({ output: "out-ok\n" });

        // 2. 活跃终端达上限（maxActiveTerminals=2）：第 3 个活跃创建直接拒绝且不 spawn 子进程
        const activeCalls: SpawnCall[] = [];
        const capsActive = newCaps({
            spawnImpl: nodeSpawn(FOREVER_SCRIPT, activeCalls),
            maxActiveTerminals: 2,
            maxTotalTerminals: 4,
        });
        const stubActive = stubApp();
        capsActive.register(stubActive.app);

        const t1 = (await stubActive.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        const t2 = (await stubActive.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        expect(activeCalls).toHaveLength(2);
        const rejected = await errorOf(stubActive.call("terminal/create", { sessionId: "s", command: "sleep" }));
        expect(rejected.code).toBe(-32603);
        expect(rejected.message).toContain("活跃终端数量已达上限");
        expect(activeCalls).toHaveLength(2);

        // dispose 清空全部终端
        capsActive.dispose();
        expect((await errorOf(stubActive.call("terminal/output", { sessionId: "s", terminalId: t1.terminalId }))).code).toBe(-32602);
        expect((await errorOf(stubActive.call("terminal/output", { sessionId: "s", terminalId: t2.terminalId }))).code).toBe(-32602);
    }, 10000);

    it("P-20(扩) killAllSync：同步强杀在册活跃终端并清空 Map", async () => {
        const signals: string[] = [];
        const fakeChild = Object.assign(new Readable({ read() {} }), {
            pid: 777_777,
            exitCode: null,
            signalCode: null,
            stdout: new Readable({ read() {} }),
            stderr: new Readable({ read() {} }),
            stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
            kill(sig: string) {
                signals.push(sig);
                return true;
            },
        }) as unknown as ChildProcess;
        const caps = newCaps({ spawnImpl: (() => fakeChild) as unknown as typeof spawn });
        const stub = stubApp();
        caps.register(stub.app);

        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
        caps.killAllSync?.();
        expect(signals).toEqual(["SIGKILL"]);
        expect((await errorOf(stub.call("terminal/output", { sessionId: "s", terminalId }))).code).toBe(-32602);
    });

    it("域 2 #6：终端拉起失败（error）后迟到的 exit 不得覆盖 exitStatus；terminal/create 校验非法 env 条目并返回 -32602", async () => {
        // 1. spawn 失败触发 error 后迟到 exit 事件不得覆盖已落定的 exitStatus
        const fakeChild = Object.assign(new Readable({ read() {} }), {
            pid: undefined,
            stdout: new Readable({ read() {} }),
            stderr: new Readable({ read() {} }),
            stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
            kill() {
                return true;
            },
        }) as unknown as ChildProcess;
        const stub = mounted({ spawnImpl: (() => fakeChild) as unknown as typeof spawn });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "missing-bin" })) as { terminalId: string };
        const waitPromise = stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        fakeChild.emit("error", new Error("spawn missing-bin ENOENT"));
        expect(await waitPromise).toEqual({ exitCode: null, signal: null });
        // 迟到的 exit 事件不得改写 exitStatus
        fakeChild.emit("exit", 127, null);
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as {
            output: string;
            exitStatus: { exitCode: number | null; signal: string | null } | null;
        };
        expect(out.output).toContain("终端启动失败：spawn missing-bin ENOENT");
        expect(out.exitStatus).toEqual({ exitCode: null, signal: null });
        expect(await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId })).toEqual({ exitCode: null, signal: null });

        // 2. terminal/create 校验 env[].name（空串 / 含 '=' / 含 '\0' / 非字符串）及含 '\0' 的 value → -32602 且不拉起子进程
        let spawned = 0;
        const stubGuard = mounted({
            spawnImpl: (() => {
                spawned += 1;
                return fakeChild;
            }) as unknown as typeof spawn,
        });
        const badEnvs: unknown[] = [
            [{ name: "", value: "1" }],
            [{ name: "FOO=BAR", value: "1" }],
            [{ name: "FOO\0BAR", value: "1" }],
            [{ name: "GOOD", value: "bad\0val" }],
            [{ name: 123, value: "1" }],
            [null],
        ];
        for (const env of badEnvs) {
            const err = await errorOf(stubGuard.call("terminal/create", { sessionId: "s", command: "x", env }));
            expect(err.code, JSON.stringify(env)).toBe(-32602);
        }
        expect(spawned).toBe(0);
    });

    it("回归：dispose() 不会破坏已武装的 SIGKILL 升级定时器，忽略 SIGTERM 的子进程仍会被升级强杀", async () => {
        vi.useFakeTimers();
        try {
            const signals: string[] = [];
            const fakeChild = Object.assign(new Readable({ read() {} }), {
                pid: 888_888,
                stdout: new Readable({ read() {} }),
                stderr: new Readable({ read() {} }),
                stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
                kill(sig: string) {
                    signals.push(sig);
                    return true;
                },
            }) as unknown as ChildProcess;
            const stub = stubApp();
            const caps = newCaps({ spawnImpl: (() => fakeChild) as unknown as typeof spawn });
            caps.register(stub.app);
            const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "sleep" })) as { terminalId: string };
            // 先调 kill 武装 killTimer（子进程忽略 SIGTERM），再立刻调 dispose()
            await stub.call("terminal/kill", { sessionId: "s", terminalId });
            expect(signals).toEqual(["SIGTERM"]);
            caps.dispose();
            // 推进超过 KILL_ESCALATE_MS（5000ms），必须收到 SIGKILL 升级强杀
            vi.advanceTimersByTime(5000);
            expect(signals).toContain("SIGKILL");
            fakeChild.emit("exit", null, "SIGKILL");
            fakeChild.emit("close", null, "SIGKILL");
        } finally {
            vi.useRealTimers();
        }
    });

    it("回归：terminal/create 在 env 非法时于配额淘汰之前拒绝，不淘汰已存在的合法已退出终端", async () => {
        const calls: SpawnCall[] = [];
        const stub = mounted({
            spawnImpl: nodeSpawn(QUICK_OUTPUT_SCRIPT, calls),
            maxActiveTerminals: 2,
            maxTotalTerminals: 1,
        });
        const { terminalId } = (await stub.call("terminal/create", { sessionId: "s", command: "ok" })) as { terminalId: string };
        await stub.call("terminal/wait_for_exit", { sessionId: "s", terminalId });
        expect(calls).toHaveLength(1);

        // 总条目数已达上限（1），此时发一个带非法 env 的请求：应返 -32602 且绝不能淘汰已有终端
        const err = await errorOf(
            stub.call("terminal/create", {
                sessionId: "s",
                command: "bad",
                env: [{ name: "BAD=NAME", value: "1" }],
            }),
        );
        expect(err.code).toBe(-32602);
        expect(calls).toHaveLength(1);

        // 原有已退出终端必须仍然完好可读
        const out = (await stub.call("terminal/output", { sessionId: "s", terminalId })) as {
            output: string;
            exitStatus: { exitCode: number | null; signal: string | null } | null;
        };
        expect(out.output).toBe("out-ok\n");
        expect(out.exitStatus).toEqual({ exitCode: 7, signal: null });
    }, 10000);
});

// ─── 端到端层 ──────────────────────────────────────────────────────────────

describe("acp-agents client-capabilities（端到端：真实 SDK + 假 agent 子进程）", () => {
    const children: ChildProcess[] = [];
    const instances: ClientCapabilities[] = [];
    const connections: AcpClientConnection[] = [];
    const sessions: AcpActiveSession[] = [];
    const tempDirs: string[] = [];
    let root: string;
    let outside: string;
    let readFile: string;
    let writeFile: string;
    let outsideFile: string;

    beforeEach(() => {
        // 真实解析链（本机 node_modules 的 SDK）
        setAcpSdkForTests(undefined);
        root = mkdtempSync(join(tmpdir(), "acp-caps-e2e-"));
        outside = mkdtempSync(join(tmpdir(), "acp-caps-e2e-outside-"));
        tempDirs.push(root, outside);
        readFile = join(root, "read-me.txt");
        writeFile = join(root, "written.txt");
        outsideFile = join(outside, "secret.txt");
        writeFileSync(readFile, "hello from caps e2e ✓\n");
        writeFileSync(outsideFile, "outside secret");
    });
    afterEach(() => {
        for (const session of sessions.splice(0)) session.dispose();
        while (instances.length) instances.pop()!.dispose();
        while (connections.length) connections.pop()!.close();
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
        setAcpSdkForTests(undefined);
    });

    /** 起假 agent 子进程 + 真实 SDK client，挂上能力，完成 initialize 与 session/new。 */
    async function connect(extraEnv: Record<string, string> = {}) {
        const sdk = resolveAcpSdk();
        const child = spawn(process.execPath, [agentScript], {
            env: { ...process.env, ACP_CAPS_READ: readFile, ACP_CAPS_WRITE: writeFile, ACP_CAPS_OUTSIDE: outsideFile, ACP_CAPS_CWD: root, ...extraEnv },
            stdio: ["pipe", "pipe", "inherit"],
        });
        children.push(child);
        const app = sdk.client({ name: "caps-e2e-client" });
        const caps = createClientCapabilities({ allowedDirs: () => [root] });
        instances.push(caps);
        caps.register(app);
        const connection = app.connect(
            sdk.ndJsonStream(
                Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
                Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
            ),
        );
        connections.push(connection);
        const init = (await connection.agent.request("initialize", {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        })) as { protocolVersion: number };
        expect(init.protocolVersion).toBe(1);
        const session = await connection.agent.buildSession(root).start();
        sessions.push(session);
        return session;
    }

    /** 发一轮 prompt，收集 agent_message_chunk 文本直到 stop。 */
    async function promptText(session: AcpActiveSession, text: string): Promise<string> {
        const pending = session.prompt(text);
        let collected = "";
        for (;;) {
            const message = await session.nextUpdate();
            if (message.kind === "stop") break;
            if (message.update.sessionUpdate === "agent_message_chunk") {
                const content = message.update.content as { type: string; text?: string } | undefined;
                if (content?.type === "text") collected += content.text ?? "";
            }
        }
        await pending;
        return collected;
    }

    it("假 agent 经真实 SDK 请求 fs/read + fs/write + terminal 全流程，结果文本回到 client", async () => {
        const text = await promptText(await connect(), "run");
        // client 声明的能力到达 agent：fs 两个开关与 terminal 原样（SDK 发送 initialize 时会经 zod 补默认值，
        // 如 auth.terminal:false，所以只断言我们声明的字段，不比整串）
        const declared = JSON.parse(/caps=(\{.*?\}) \| read=/.exec(text)?.[1] ?? "null") as {
            fs?: { readTextFile?: boolean; writeTextFile?: boolean };
            terminal?: boolean;
        };
        expect(declared.fs).toEqual({ readTextFile: true, writeTextFile: true });
        expect(declared.terminal).toBe(true);
        // fs/read_text_file：根内文件的内容
        expect(text).toContain("read=hello from caps e2e ✓");
        // fs/write_text_file：client 返回 {}，文件真的落盘
        expect(text).toContain("write=ok");
        expect(readFileSync(writeFile, "utf8")).toBe("written:hello from caps e2e ✓\n");
        // terminal：create → output → wait_for_exit → output → release
        expect(text).toContain("exit=7/null");
        expect(text).toContain("output=terminal-ok\n");
        expect(text).toContain("truncated=false");
        expect(text).toContain(`exitStatus=${JSON.stringify({ exitCode: 7, signal: null })}`);
        expect(text).toContain("release=ok");
    }, 20000);

    it("越界路径：假 agent 经真实 SDK 拿到的是 -32602（不是被 SDK 折成的 -32603），消息原样", async () => {
        const text = await promptText(await connect(), "outside");
        expect(text).toContain("outside-error=-32602");
        expect(text).toContain(`outside-message=路径不在允许的目录内：${outsideFile}`);
        expect(text).not.toContain("-32603");
        expect(text).not.toContain("UNEXPECTED-OK");
    }, 20000);

    it("未知终端：假 agent 经真实 SDK 拿到 -32602「未知的终端」", async () => {
        const text = await promptText(await connect(), "unknown-terminal");
        expect(text).toContain("unknown-error=-32602");
        expect(text).toContain("unknown-message=未知的终端");
    }, 20000);
});
