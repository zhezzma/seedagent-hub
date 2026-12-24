import { credentialsStore } from "@/extensions/secret-vault/paths.js";
import { fixtureCredentials } from "./credential-fixture.js";
/**
 * 回归测试：secret-vault bash wrapper（wrapTool 装饰器）。
 *
 * 架构保证：占位符 {{secret:NAME}} 留在 args/slot/checkpoint/事件流；
 * 真实值只在 wrapper execute 内部注入，流式输出经 api.output 包装逐块脱敏。
 *
 * 覆盖：
 * 1. prepareBashCommand 纯函数：注入 / 凭证保护 / 未知密钥 / 透传；
 * 2. wrapper execute：流式输出脱敏（mock inner bash + mock api）；
 * 3. wrapper execute：structuredOutput.output 兜底全量脱敏；
 * 4. wrapper execute：block / unknown 返回 isError 结果；
 * 5. beforeTool 不注入 bash（占位符留在 args）。
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixtureDir = join(process.env.TEMP || process.env.TMP || tmpdir(), `sv-bash-wrapper-${process.pid}`);
const credDir = join(fixtureDir, "extension-data", "secret-vault", "credentials");
const SECRET_VALUE = "sk-wrapper-real-secret-value-9f8e7d6c";

vi.mock("@/config/paths.js", () => ({
    paths: {
        root: fixtureDir,
        extensionDataDir: (id: string) => join(fixtureDir, "extension-data", id),
        logsDir: join(fixtureDir, "logs"),
        extensionsDir: join(fixtureDir, "extensions"),
        agentDir: (agentId: string) => join(fixtureDir, "agents", agentId),
        agentExtensionsDir: (agentId: string) => join(fixtureDir, "agents", agentId, "extensions"),
        skillsDir: join(fixtureDir, "skills"),
        agentWorkspaceDir: (agentId: string) => join(fixtureDir, "agents", agentId, "workspace"),
        agentConfigFile: (agentId: string) => join(fixtureDir, "agents", agentId, "agent.json"),
    },
}));

vi.mock("@/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), agent: vi.fn(), task: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/agent/agent-host.js", () => ({ agentHost: {} }));
vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: { ensure: vi.fn(async (id: string) => ({ id, postCustomMessage: vi.fn() })) },
}));

const secretVault = await import("@/extensions/secret-vault/index.js");
const { SecretVault } = await import("@/extensions/secret-vault/vault.js");
const { loadCredentials } = await import("@/extensions/secret-vault/loader.js");
const { createMockExtensionContext } = await import("../../helpers/mock-ctx.js");

const activation = secretVault.activate(createMockExtensionContext({
    id: "secret-vault",
    dataRoot: fixtureDir,
    overrides: {
        host: { credentials: fixtureCredentials(join(fixtureDir, "extension-data", "secret-vault", "credentials")) },
        paths: {
            dataDir: join(fixtureDir, "extension-data", "secret-vault"),
        },
    },
}));
const redactText = activation.contributions!.textRedactor!;

/** 构造已装载 fixture 凭据的 vault。 */
async function loadedVault(): Promise<SecretVault> {
    const v = new SecretVault();
    await loadCredentials(v, credDir, fixtureCredentials(credDir));
    return v;
}

/** 从扩展的 wraps 中提取 bash 装饰器（wrapTool(createBashTool(), decorator)）。 */
function bashDecorator() {
    const wraps = (secretVault.extension as unknown as { wraps?: Array<{ tool: string; wrap: (t: unknown) => unknown }> }).wraps;
    expect(wraps).toBeDefined();
    const bashWrap = wraps!.find((w) => w.tool === "bash");
    expect(bashWrap).toBeDefined();
    return bashWrap!.wrap;
}

/** mock 内层 bash：记录注入后的 command，调 api.output 模拟流式输出，返回结果。 */
function mockInnerBash(streamChunks: string[], finalText: string) {
    return {
        name: "bash",
        execute: async (args: { command: string }, api: { output: (chunk: string) => void }) => {
            for (const chunk of streamChunks) api.output(chunk);
            return {
                output: [{ type: "text", text: finalText }],
                structuredOutput: { output: finalText, truncated: false, exitCode: 0 },
            };
        },
    };
}

/** mock ToolExecutionApi：收集 output 调用。 */
function mockApi() {
    const outputs: string[] = [];
    return {
        api: {
            taskId: "t1",
            conversationId: 1,
            callId: "c1",
            registry: {},
            agent: vi.fn(),
            models: {},
            env: undefined,
            output: (chunk: string | Uint8Array) => { outputs.push(typeof chunk === "string" ? chunk : ""); },
            outputWindow: { limit: 100000, pace: 1000 },
            retainedOutput: () => ({ text: outputs.join(""), truncated: false }),
            diagnostic: vi.fn(),
        },
        outputs,
    };
}

describe("prepareBashCommand（纯函数）", () => {
    beforeAll(() => {
        mkdirSync(join(credDir, "repro"), { recursive: true });
        writeFileSync(join(credDir, "repro", "credential.json"), JSON.stringify({ api_key: SECRET_VALUE }));
        writeFileSync(join(credDir, "repro", "manifest.json"), JSON.stringify({
            name: "repro", description: "复现服务",
            secrets: { REPRO_KEY: { field: "api_key", description: "复现密钥" } },
        }));
    });
    afterAll(() => { rmSync(fixtureDir, { recursive: true, force: true }); });

    it("占位符注入 → exec + 真实值", async () => {
        const v = await loadedVault();
        const d = secretVault.prepareBashCommand(`echo {{secret:REPRO_KEY}}`, v);
        expect(d.kind).toBe("exec");
        expect((d as { command: string }).command).toBe(`echo ${SECRET_VALUE}`);
    });

    it("无占位符 → exec 原样透传", async () => {
        const v = await loadedVault();
        const d = secretVault.prepareBashCommand("ls -la", v);
        expect(d).toEqual({ kind: "exec", command: "ls -la" });
    });

    it("未知密钥 → unknown + 可用清单", async () => {
        const v = await loadedVault();
        const d = secretVault.prepareBashCommand("echo {{secret:NOPE}}", v);
        expect(d.kind).toBe("unknown");
        expect((d as { message: string }).message).toContain("未知密钥: NOPE");
        expect((d as { message: string }).message).toContain("可用密钥: REPRO_KEY");
    });

    it("凭证文件引用 → block", async () => {
        const v = await loadedVault();
        const credPath = join(credDir, "repro", "credential.json").replace(/\\/g, "/");
        const d = secretVault.prepareBashCommand(`cat ${credPath}`, v);
        expect(d.kind).toBe("block");
        expect((d as { reason: string }).reason).toContain("禁止直接读取");
    });
});

describe("bash wrapper execute（流式输出脱敏）", () => {
    beforeAll(() => {
        mkdirSync(join(credDir, "repro"), { recursive: true });
        writeFileSync(join(credDir, "repro", "credential.json"), JSON.stringify({ api_key: SECRET_VALUE }));
        writeFileSync(join(credDir, "repro", "manifest.json"), JSON.stringify({
            name: "repro", description: "复现服务",
            secrets: { REPRO_KEY: { field: "api_key", description: "复现密钥" } },
        }));
    });
    afterAll(() => { rmSync(fixtureDir, { recursive: true, force: true }); });

    it("流式输出中的真实密钥 → api.output 收到 [REDACTED]，不含真实值", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        const inner = mockInnerBash([`token = ${SECRET_VALUE}\n`], `token = ${SECRET_VALUE}`);
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<unknown> };
        const { api, outputs } = mockApi();

        await wrapped.execute({ command: `echo {{secret:REPRO_KEY}}` }, api, {});

        expect(outputs.join("")).toContain("[REDACTED:REPRO_KEY]");
        expect(outputs.join("")).not.toContain(SECRET_VALUE);
    });

    it("structuredOutput.output 兜底全量脱敏（跨块边界密钥）", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        // 密钥拆成两块：块边界截断使逐块 redact 漏过，structuredOutput 兜底
        const half = SECRET_VALUE.length / 2;
        const chunk1 = SECRET_VALUE.slice(0, half);
        const chunk2 = SECRET_VALUE.slice(half);
        const inner = mockInnerBash([chunk1, chunk2], chunk1 + chunk2);
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<{ structuredOutput: { output: string } }> };
        const { api } = mockApi();

        const result = await wrapped.execute({ command: `echo {{secret:REPRO_KEY}}` }, api, {});
        expect(result.structuredOutput.output).toContain("[REDACTED:REPRO_KEY]");
        expect(result.structuredOutput.output).not.toContain(SECRET_VALUE);
    });

    it("凭证文件引用 → isError 结果", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        const inner = mockInnerBash([], "");
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<{ isError: boolean; output: Array<{ text: string }> }> };
        const { api } = mockApi();

        const credPath = join(credDir, "repro", "credential.json").replace(/\\/g, "/");
        const result = await wrapped.execute({ command: `cat ${credPath}` }, api, {});
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("禁止直接读取");
    });

    it("未知密钥 → isError 结果 + 可用清单", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        const inner = mockInnerBash([], "");
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<{ isError: boolean; output: Array<{ text: string }> }> };
        const { api } = mockApi();

        const result = await wrapped.execute({ command: "echo {{secret:NOPE}}" }, api, {});
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("未知密钥: NOPE");
    });

    it("base 返回 ToolPark → 原样直通（对象身份保留，BASE_PARKS 契约）", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        // wrapper 契约：base 的 park 必须按对象身份原样返回，否则上游
        // parkError 判 invalid_park 终止调用。（1.6.1 tagged 平铺形态；旧 1.6.0
        // 嵌套 { sleep: {...} } 已废）注意：park 没有 structuredOutput，守卫失配时
        // 也会经 fallthrough 原样返回——本用例单独检不出死守卫，由下一用例钉
        const park = { kind: "sleep", checkpoint: null, until: Date.now() + 60 };
        const inner = {
            name: "bash",
            execute: async () => park,
        };
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<unknown> };
        const { api, outputs } = mockApi();

        const result = await wrapped.execute({ command: `echo {{secret:REPRO_KEY}}` }, api, {});

        expect(result).toBe(park);
        // park 轮无输出产生（真实 park 的输出在唤醒轮）
        expect(outputs).toHaveLength(0);
    });

    it("park 直通必须由守卫命中（非 fallthrough）：带 structuredOutput 形状的 park 身份仍保留", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        // 判别式若退回 1.6.0 的 "sleep" in / "wait" in，tagged park 不命中守卫 →
        // 落到 structuredOutput 脱敏分支 → 返回新对象，身份即破（上游 invalid_park）。
        // 用一个带可脱敏 structuredOutput 的 park 把「守卫命中」与「fallthrough」分开
        const park = { kind: "sleep", until: Date.now() + 60, structuredOutput: { output: `leak ${SECRET_VALUE}` } };
        const inner = {
            name: "bash",
            execute: async () => park,
        };
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<unknown> };
        const { api } = mockApi();

        const result = await wrapped.execute({ command: `echo {{secret:REPRO_KEY}}` }, api, {});

        expect(result).toBe(park);
    });

    it("无占位符命令 → 原样执行（输出仍脱敏）", async () => {
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded();
        const decorate = bashDecorator();
        const inner = mockInnerBash(["clean output\n"], "clean output");
        const wrapped = decorate(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<unknown> };
        const { api, outputs } = mockApi();

        await wrapped.execute({ command: "ls -la" }, api, {});
        expect(outputs.join("")).toBe("clean output\n");
    });
});

describe("未知占位符穿透冷却强制重扫", () => {
    const NEW_VALUE = "sk-new-service-value-1a2b3c4d";
    beforeEach(() => {
        // 上一 describe 的 afterAll 已删整个 fixture 目录：重建 repro 服务，保证 REPRO_KEY 在首次装载时已知；
        // newsvc 必须在「首次装载之后」才出现，否则首次装载即含新密钥，冷却证明失效
        rmSync(join(credDir, "newsvc"), { recursive: true, force: true });
        mkdirSync(join(credDir, "repro"), { recursive: true });
        writeFileSync(join(credDir, "repro", "credential.json"), JSON.stringify({ api_key: SECRET_VALUE }));
        writeFileSync(join(credDir, "repro", "manifest.json"), JSON.stringify({
            name: "repro", description: "复现服务",
            secrets: { REPRO_KEY: { field: "api_key", description: "复现密钥" } },
        }));
        secretVault.resetCredentialsLoadForTest();
    });
    afterAll(() => { rmSync(join(credDir, "newsvc"), { recursive: true, force: true }); });
    /** 在冷却窗口内往磁盘新增一个服务（新目录 → 指纹必然变化）。 */
    function addNewService() {
        mkdirSync(join(credDir, "newsvc"), { recursive: true });
        writeFileSync(join(credDir, "newsvc", "credential.json"), JSON.stringify({ token: NEW_VALUE }));
        writeFileSync(join(credDir, "newsvc", "manifest.json"), JSON.stringify({
            name: "newsvc", description: "新服务",
            secrets: { NEW_KEY: { field: "token", description: "新密钥" } },
        }));
    }
    function wrappedBash(finalText = "") {
        const inner = mockInnerBash([], finalText);
        return bashDecorator()(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<{ isError?: boolean; output: Array<{ text: string }> }> };
    }

    it("冷却窗口内新增密钥 → 执行 {{secret:NEW_KEY}} 自动穿透重扫成功注入（常规热路径仍享冷却）", async () => {
        await secretVault.ensureCredentialsLoaded();
        addNewService();

        // 证明冷却生效：非 force 的 ensure 在窗口内复用已装载态，新密钥对脱敏链不可见
        await secretVault.ensureCredentialsLoaded();
        expect(await redactText(`leak ${NEW_VALUE}`)).toBe(`leak ${NEW_VALUE}`);

        // shell 命中未知占位符 → 强制重扫 → 注入真实值执行
        const inner = { name: "bash", execute: vi.fn(async () => ({ output: [{ type: "text", text: "ok" }] })) };
        const wrapped = bashDecorator()(inner) as { execute: (args: unknown, api: unknown, ctx: unknown) => Promise<unknown> };
        const { api } = mockApi();
        const result = await wrapped.execute({ command: "echo {{secret:NEW_KEY}}" }, api, {}) as { isError?: boolean };
        expect(result.isError).not.toBe(true);
        expect(inner.execute).toHaveBeenCalledTimes(1);
        expect((inner.execute.mock.calls[0] as unknown as [{ command: string }])[0].command).toBe(`echo ${NEW_VALUE}`);
        // 重扫后脱敏链也认得新值
        expect(await redactText(`leak ${NEW_VALUE}`)).toBe("leak [REDACTED:NEW_KEY]");
    });

    it("冷却窗口内未知密钥穿透重扫一次后仍不存在 → 正常拦截报错（且重扫确已生效：清单含新密钥）", async () => {
        await secretVault.ensureCredentialsLoaded();
        addNewService();

        const { api } = mockApi();
        const result = await wrappedBash().execute({ command: "echo {{secret:NOPE}}" }, api, {});
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("未知密钥: NOPE");
        expect(result.output[0].text).toContain("NEW_KEY");
    });

    it("已知占位符注入前仍强制验证宿主凭据保护状态", async () => {
        await secretVault.ensureCredentialsLoaded();
        addNewService();

        // 常规命令：冷却内不重扫，脱敏链仍不认新值（force 仅由未知占位符触发）
        expect(await redactText(`leak ${NEW_VALUE}`)).toBe(`leak ${NEW_VALUE}`);
        const { api } = mockApi();
        await wrappedBash().execute({ command: "echo {{secret:REPRO_KEY}}" }, api, {});
        expect(await redactText(`leak ${NEW_VALUE}`)).toBe("leak [REDACTED:NEW_KEY]");
    });
});

describe("protected credentials unavailable", () => {
    it("cannot use cached secrets after a host read failure even with unchanged mtime", async () => {
        mkdirSync(join(credDir,"repro"),{recursive:true});
        writeFileSync(join(credDir,"repro","credential.json"),JSON.stringify({api_key:SECRET_VALUE}));
        writeFileSync(join(credDir,"repro","manifest.json"),JSON.stringify({name:"repro",description:"fixture",secrets:{REPRO_KEY:{field:"api_key",description:"fixture"}}}));
        secretVault.resetCredentialsLoadForTest();
        await secretVault.ensureCredentialsLoaded({force:true});
        const spy=vi.spyOn(credentialsStore(),"readJson").mockImplementation(()=>{throw new Error("simulated host key unavailable");});
        try {
            const execute=vi.fn(async()=>({output:[{type:"text",text:"must not execute"}]}));
            const wrapped=bashDecorator()({name:"bash",execute}) as {execute:(args:unknown,api:unknown,ctx:unknown)=>Promise<unknown>};
            const {api}=mockApi();
            await expect(wrapped.execute({command:"echo {{secret:REPRO_KEY}}"},api,{})).rejects.toThrow(/credential storage unavailable/);
            expect(execute).not.toHaveBeenCalled();
            expect(await redactText(SECRET_VALUE)).toBe("[REDACTED:REPRO_KEY]");
        } finally { spy.mockRestore(); }
    });
});
