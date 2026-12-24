import { fixtureCredentials } from "./credential-fixture.js";
/**
 * secret-vault 扩展契约测试（durable 形态，Task 9 复活适配）。
 *
 * 钉住的布线（四道防线的 durable 装配面）：
 * - 防线 0：install 首次装载 credentials（模块级 vault 单例，进程内单发）；
 * - 防线 1：registry.systemPrompt.section("secret-vault") 注入 vault 说明块；
 * - 防线 4：GenerationTask.beforeRequest —— 消息文本块脱敏；
 * - 防线 2：beforeTool read credential.json 拦截（block）；
 *   bash 占位符注入/凭证保护/未知密钥 → wrapTool 装饰器（prepareBashCommand 纯函数）；
 * - 防线 3：ToolTask.afterTool —— 工具输出 text 块脱敏；
 * - /secrets 命令 → secrets-status 展示卡（不含真实值）；
 * - dispose 退订全部钩子/section。
 */
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 门禁放行：本文件钉 /secrets 命令与生命周期行为，agent 视图门禁语义由 extension-gating.test.ts 直测
vi.mock("@/agent/extension/extension-gating.js", () => ({
    isExtensionContributionDisabled: async () => false,
    isExtensionGloballyDisabled: () => false,
    extensionVisibility: async () => () => true,
    firstVisible: (items: ReadonlyArray<{ owner?: string }>, isVisible: (owner: string | undefined) => boolean) =>
        items.find((item) => isVisible(item.owner)),
}));
import {
    createRegistry,
    GenerationTask,
    ToolTask,
    type Registry,
} from "@earendil-works/pi-durable";
import { SecretVault } from "@/extensions/secret-vault/vault.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

// 原生分隔符的临时目录（不依赖 import，可在 vi.hoisted 内构造）：
// isCredentialFile 的 startsWith 判定依赖盘符与分隔符与 mocked paths 一致。
const fixtureDir = vi.hoisted(() => {
    const base = process.env.TEMP || process.env.TMP || "/tmp";
    const sep = base.includes("\\") ? "\\" : "/";
    return `${base}${sep}secret-vault-ext-${process.pid}`;
});

vi.mock("@/config/paths.js", () => ({
    paths: {
        root: fixtureDir,
        extensionDataDir: (id: string) => join(fixtureDir, "extension-data", id),
    },
}));

const credRoot = join(fixtureDir, "extension-data", "secret-vault", "credentials");

vi.mock("@/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const state = vi.hoisted(() => ({
    appended: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/agent/agent-host.js", () => ({
    // 瘦身后提交回调经 sessionOps.ensure 取会话；agentHost 动态 import 结果不再使用，空对象占位
    agentHost: {},
}));
vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        ensure: vi.fn(async (sessionId: string) => ({
            id: sessionId,
            postCustomMessage: async (kind: string, data: unknown) => {
                state.appended.push({ kind, content: data });
            },
        })),
    },
}));


/** 每个用例独立模块宇宙：模块级 vault 单例随 resetModules 重建，装载互不串台。 */
let attachedMod: typeof import("@/extensions/secret-vault/index.js") | undefined;
let attachedActivation: ReturnType<typeof import("@/extensions/secret-vault/index.js").activate> | undefined;

function activateVault(mod: typeof import("@/extensions/secret-vault/index.js")) {
    attachedMod = mod;
    attachedActivation = mod.activate(createMockExtensionContext({
        id: "secret-vault",
        dataRoot: fixtureDir,
        overrides: {
        host: { credentials: fixtureCredentials(join(fixtureDir, "extension-data", "secret-vault", "credentials")) },
            paths: {
                dataDir: join(fixtureDir, "extension-data", "secret-vault"),
            },
            sessions: {
                ensure: vi.fn(async (sessionId: string) => ({
                    id: sessionId,
                    postCustomMessage: async (kind: string, data: unknown) => {
                        state.appended.push({ kind, content: data });
                    },
                })),
            },
        },
    }));
    return attachedActivation;
}

async function loadExtension(): Promise<{ install(registry: Registry): void; ensureLoaded(): Promise<void> }> {
    const mod = await import("@/extensions/secret-vault/index.js");
    activateVault(mod);
    return { install: (registry) => registry.install(mod.extension), ensureLoaded: () => mod.ensureCredentialsLoaded() };
}

async function attach() {
    const mod = await import("@/extensions/secret-vault/index.js");
    activateVault(mod);
    mod.resetCredentialsLoadForTest(); // vault 单例跨测试隔离：每轮全新装载
    const registry = createRegistry();
    registry.install(mod.extension);
    // 防线 0 装载改为显式触发（1.0.0 const 形态下惰性幂等装载）
    await mod.ensureCredentialsLoaded();
    return { registry, dispose: () => registry.uninstall(mod.extension) };
}

/** durable ToolCall 形状（type/id/name/arguments）。 */
function toolCall(name: string, args: Record<string, unknown>) {
    return { type: "toolCall", id: "t1", name, arguments: args } as never;
}

function firstHandler(registry: Registry, task: "pi.tool" | "pi.generation", key: "beforeTool" | "afterTool" | "beforeRequest") {
    const registration = ((attachedMod?.extension.hooks) ?? []).find((h) => h.task === task);
    expect(registration).toBeDefined();
    const handler = (registration!.handlers as Record<string, unknown>)[key];
    expect(handler).toBeDefined();
    return handler!;
}

async function fireBeforeTool(registry: Registry, name: string, args: Record<string, unknown>) {
    return firstHandler(registry, "pi.tool", "beforeTool")(toolCall(name, args), { conversationId: 1 } as never, {} as never);
}

async function fireAfterTool(registry: Registry, result: Record<string, unknown>) {
    return firstHandler(registry, "pi.tool", "afterTool")(toolCall("bash", { command: "ls" }), result as never, {} as never);
}

async function fireBeforeRequest(registry: Registry, messages: unknown[]) {
    const registration = ((attachedMod?.extension.hooks) ?? []).find((h) => h.task === "pi.generation");
    expect(registration).toBeDefined();
    const handler = (registration!.handlers as Record<string, unknown>).beforeRequest;
    expect(handler).toBeDefined();
    return handler!({ messages } as never, { conversationId: 1 } as never, {} as never);
}

/** 防线 1 的 section render（PromptInput 桩——本扩展 render 不消费 input）。 */
async function renderSection(registry: Registry): Promise<string | undefined> {
    const section = registry.snapshot().sections().map(({ section }) => section).find((s) => s.key === "secret-vault");
    expect(section).toBeDefined();
    return (await section!.render({} as never, {} as never)) as string | undefined;
}

/** 写入一个 github 服务：credential.json + manifest.json（一个密钥 + 一个参数）。 */
function writeGithubService() {
    const dir = join(credRoot, "github");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "credential.json"), JSON.stringify({ token: "ghp_real_secret_value" }), "utf8");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
        name: "GitHub",
        description: "GitHub API 服务",
        secrets: {
            GITHUB_TOKEN: { field: "token", description: "GitHub API token" },
        },
        params: {
            API_SCOPE: { value: "repo", description: "默认 scope" },
        },
    }), "utf8");
}

/** 向指定 vault 装载 fixture 凭据（prepareBashCommand 纯函数测试用）。 */
async function loadCreds(v: import("@/extensions/secret-vault/vault.js").SecretVault): Promise<void> {
    const { loadCredentials } = await import("@/extensions/secret-vault/loader.js");
    await loadCredentials(v, credRoot, fixtureCredentials(credRoot));
}

beforeEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
    mkdirSync(fixtureDir, { recursive: true });
    state.appended.length = 0;
});

afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
});

describe("secret-vault paths（B29-B2 硬切路径）", () => {
    it("credentialsDir() 指向 <DATA_DIR>/extension-data/secret-vault/credentials", async () => {
        const mod = await import("@/extensions/secret-vault/index.js");
        activateVault(mod);
        const { credentialsDir } = await import("@/extensions/secret-vault/paths.js");
        expect(credentialsDir()).toBe(credRoot);
    });
});

describe("secret-vault beforeTool（防线 2：read 保护）", () => {
    it("read 命中 credentials 目录下的 credential.json → block", async () => {
        writeGithubService();
        const h = await attach();

        const result = await fireBeforeTool(h.registry, "read", { path: join(credRoot, "github", "credential.json") });
        expect(result).toEqual({ block: expect.stringContaining("禁止直接读取 credential.json") });
    });

    it("read 普通路径 / 非 read 工具 / 兄弟前缀目录 / 同后缀非同名文件 → 放行", async () => {
        writeGithubService();
        const h = await attach();

        expect(await fireBeforeTool(h.registry, "read", { path: "/tmp/ok.txt" })).toBeUndefined();
        expect(await fireBeforeTool(h.registry, "write", { path: join(credRoot, "github", "credential.json"), content: "x" })).toBeUndefined();
        // 目录边界缺失回归：credentials-evil 与 credentials 前缀相同但不属于 credentials 目录
        expect(await fireBeforeTool(h.registry, "read", { path: join(fixtureDir, "extension-data", "secret-vault", "credentials-evil", "github", "credential.json") })).toBeUndefined();
        // 文件名边界回归：仅以 credential.json 结尾但非 basename === "credential.json"
        expect(await fireBeforeTool(h.registry, "read", { path: join(credRoot, "github", "my-credential.json") })).toBeUndefined();
    });

    it("bash 不再由 beforeTool 处理 → 恒放行（注入/保护已移至 wrapTool 装饰器）", async () => {
        writeGithubService();
        const h = await attach();

        // 占位符命令：beforeTool 不注入，返回 undefined——占位符留在 args/slot
        expect(await fireBeforeTool(h.registry, "bash", { command: "echo {{secret:GITHUB_TOKEN}}" })).toBeUndefined();
        // credential.json 引用：beforeTool 不拦截（wrapper 内拦）
        expect(await fireBeforeTool(h.registry, "bash", { command: `cat ${join(credRoot, "github", "credential.json")}` })).toBeUndefined();
        // 未知密钥：beforeTool 不拦截（wrapper 内拦）
        expect(await fireBeforeTool(h.registry, "bash", { command: "echo {{secret:NOPE}}" })).toBeUndefined();
        // 无占位符：放行
        expect(await fireBeforeTool(h.registry, "bash", { command: "ls -la" })).toBeUndefined();
    });
});

describe("secret-vault prepareBashCommand（防线 2：bash 预处理纯函数）", () => {
    it("凭证文件引用（正反斜杠混写）→ block", async () => {
        writeGithubService();
        await attach();
        const { prepareBashCommand } = await import("@/extensions/secret-vault/index.js");
        const v = new SecretVault();
        await loadCreds(v);

        const forward = join(credRoot, "github", "credential.json").replace(/\\/g, "/");
        const backward = forward.replace(/\//g, "\\");
        expect(prepareBashCommand(`cat ${forward}`, v).kind).toBe("block");
        expect(prepareBashCommand(`type ${backward}`, v).kind).toBe("block");
    });

    it("占位符注入：{{secret:GITHUB_TOKEN}} → exec + 真实值", async () => {
        writeGithubService();
        await attach();
        const { prepareBashCommand } = await import("@/extensions/secret-vault/index.js");
        const v = new SecretVault();
        await loadCreds(v);

        const d = prepareBashCommand("echo {{secret:GITHUB_TOKEN}}", v);
        expect(d.kind).toBe("exec");
        expect((d as { command: string }).command).toBe("echo ghp_real_secret_value");
    });

    it("未知密钥 → unknown + 可用清单", async () => {
        writeGithubService();
        await attach();
        const { prepareBashCommand } = await import("@/extensions/secret-vault/index.js");
        const v = new SecretVault();
        await loadCreds(v);

        const d = prepareBashCommand("echo {{secret:NOPE}}", v);
        expect(d.kind).toBe("unknown");
        expect((d as { message: string }).message).toContain("未知密钥: NOPE");
        expect((d as { message: string }).message).toContain("可用密钥: GITHUB_TOKEN");
    });

    it("无占位符 → exec 原样", async () => {
        writeGithubService();
        await attach();
        const { prepareBashCommand } = await import("@/extensions/secret-vault/index.js");
        const v = new SecretVault();
        await loadCreds(v);

        const d = prepareBashCommand("ls -la", v);
        expect(d).toEqual({ kind: "exec", command: "ls -la" });
    });
});

describe("secret-vault afterTool（防线 3）", () => {
    it("工具输出 text 块含真实密钥值 → 替换为 [REDACTED:NAME]；无命中 → undefined", async () => {
        writeGithubService();
        const h = await attach();

        const redacted = await fireAfterTool(h.registry, {
            output: [
                { type: "text", text: "token is ghp_real_secret_value ok" },
                { type: "text", text: "clean line" },
            ],
            isError: false,
        });
        expect(redacted).toMatchObject({
            output: [
                { type: "text", text: "token is [REDACTED:GITHUB_TOKEN] ok" },
                { type: "text", text: "clean line" },
            ],
        });

        expect(await fireAfterTool(h.registry, {
            output: [{ type: "text", text: "nothing secret" }],
            isError: false,
        })).toBeUndefined();
    });

    it("冷态（未调 section / ensureCredentialsLoaded）直接走 afterTool → 自动装载并脱敏密钥（崩溃恢复 ToolTask 回归）", async () => {
        writeGithubService();
        const mod = await import("@/extensions/secret-vault/index.js");
        attachedMod = mod;
        mod.resetCredentialsLoadForTest();
        const registry = createRegistry();
        registry.install(mod.extension);

        // 不调 section 渲染、不预载：模拟崩溃重启直接恢复 ToolTask.afterTool
        const redacted = await fireAfterTool(registry, {
            output: [{ type: "text", text: "leaked=ghp_real_secret_value" }],
            isError: false,
        });
        expect(redacted).toMatchObject({
            output: [{ type: "text", text: "leaked=[REDACTED:GITHUB_TOKEN]" }],
        });
        registry.uninstall(mod.extension);
    });

    it("热态 afterTool 零重复扫盘（loadedFingerprint 已就绪时不重调 ensureCredentialsLoaded）", async () => {
        writeGithubService();
        const h = await attach(); // 已装载，进入热态

        // 在盘上覆写新密钥并把 mtime 推到未来：若 afterTool 触发了扫盘，新值会被装载并脱敏
        const credPath = join(credRoot, "github", "credential.json");
        writeFileSync(credPath, JSON.stringify({ token: "ghp_hot_path_new_secret" }), "utf8");
        const future = new Date(Date.now() + 5000);
        utimesSync(credPath, future, future);

        const redacted = await fireAfterTool(h.registry, {
            output: [{ type: "text", text: "old=ghp_real_secret_value new=ghp_hot_path_new_secret" }],
            isError: false,
        });
        // 热路径零扫盘：旧值被脱敏、新值未被热重扫
        expect(redacted).toMatchObject({
            output: [{ type: "text", text: "old=[REDACTED:GITHUB_TOKEN] new=ghp_hot_path_new_secret" }],
        });
    });
});

describe("secret-vault systemPrompt section + beforeRequest（防线 1+4）", () => {
    it("注入 vault 说明块（服务/密钥名/参数，不含真实值）+ 消息脱敏", async () => {
        writeGithubService();
        const h = await attach();

        const systemBlock = await renderSection(h.registry);
        const request = (await fireBeforeRequest(h.registry, [
            { role: "user", content: [{ type: "text", text: "leaked ghp_real_secret_value here" }] },
            { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ])) as { messages: Array<{ content: Array<{ type: string; text: string }> }> };

        expect(systemBlock).toContain("## 🔐 Secret Vault");
        expect(systemBlock).toContain("`GITHUB_TOKEN`");
        expect(systemBlock).toContain("`API_SCOPE` = `repo`");
        expect(systemBlock).not.toContain("ghp_real_secret_value");
        expect(systemBlock).toContain("{{secret:SECRET_NAME}}");
        expect(request.messages[0].content[0].text).toBe("leaked [REDACTED:GITHUB_TOKEN] here");
    });

    it("无已加载服务 → 不注入说明块；消息无命中也不改", async () => {
        // credentials 目录为空（无服务）
        const h = await attach();

        expect(await renderSection(h.registry)).toBeUndefined();
        expect(await fireBeforeRequest(h.registry, [{ role: "user", content: [{ type: "text", text: "plain" }] }])).toBeUndefined();
    });

    it("首渲染不预载也注入（冷启动装载竞态回归：render await 装载完成）", async () => {
        writeGithubService();
        const mod = await import("@/extensions/secret-vault/index.js");
        mod.resetCredentialsLoadForTest(); // 清装载记忆：模拟进程冷启动后的第一次渲染
        const registry = createRegistry();
        registry.install(mod.extension);
        // 不预载（不 await ensureCredentialsLoaded）——render 自身必须等装载完成
        const block = await renderSection(registry);
        expect(block).toContain("## 🔐 Secret Vault");
        expect(block).toContain("`GITHUB_TOKEN`");
    });

    it("冷态（未调 section / ensureCredentialsLoaded）直接走 beforeRequest → 自动装载并脱敏明文密钥（B8-06 崩溃恢复回归）", async () => {
        writeGithubService();
        const mod = await import("@/extensions/secret-vault/index.js");
        attachedMod = mod;
        mod.resetCredentialsLoadForTest();
        const registry = createRegistry();
        registry.install(mod.extension);

        // 不调 section 渲染、不预载：模拟崩溃重启直接进入 GenerationTask.beforeRequest
        const request = (await fireBeforeRequest(registry, [
            { role: "user", content: [{ type: "text", text: "leaked ghp_real_secret_value here" }] },
        ])) as { messages: Array<{ content: Array<{ type: string; text: string }> }> } | undefined;

        expect(request).toBeDefined();
        expect(request!.messages[0].content[0].text).toBe("leaked [REDACTED:GITHUB_TOKEN] here");
        registry.uninstall(mod.extension);
    });

    it("字符串 content 的消息不脱敏（与旧 context_with_system 守卫一致）", async () => {
        writeGithubService();
        const h = await attach();

        const result = await fireBeforeRequest(h.registry, [{ role: "user", content: "ghp_real_secret_value" }]);
        // 字符串 content 不在脱敏范围（旧守卫只处理数组 content 块）
        expect(result).toBeUndefined();
    });
});

describe("secret-vault /secrets 命令", () => {
    it("列出可用密钥名与描述，不含真实值", async () => {
        writeGithubService();
        await attach();

        const entry = attachedActivation!.commands!.find((c) => c.name === "secrets");
        expect(entry).toBeDefined();
        const result = await entry!.handler("session-vault", "");
        expect(result.handled).toBe(true);

        expect(state.appended).toHaveLength(1);
        expect(state.appended[0]).toMatchObject({ kind: "secrets-status" });
        const content = String(state.appended[0].content);
        expect(content).toContain("GITHUB_TOKEN");
        expect(content).toContain("GitHub API token");
        expect(content).not.toContain("ghp_real_secret_value");
    });

    it("空 vault → 「无已加载的密钥」占位", async () => {
        await attach();

        await attachedActivation!.commands!.find((c) => c.name === "secrets")!.handler("session-vault", "");
        expect(String(state.appended[0].content)).toContain("无已加载的密钥");
    });

    it("冷却窗口内 /secrets 穿透冷却强制重扫：磁盘刚新增的密钥立即可见", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(7_000_000);
            writeGithubService();
            await attach();

            // 冷却窗口内（<1000ms）新增服务：常规 ensure 复用已装载态，/secrets 必须穿透
            const dir = join(credRoot, "stripe");
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "credential.json"), JSON.stringify({ key: "sk_live_fresh_value" }), "utf8");
            writeFileSync(join(dir, "manifest.json"), JSON.stringify({
                name: "Stripe", description: "支付服务",
                secrets: { STRIPE_KEY: { field: "key", description: "支付密钥" } },
            }), "utf8");
            vi.setSystemTime(7_000_400);
            await attachedMod!.ensureCredentialsLoaded();
            // 证明冷却生效：常规 ensure 在窗口内复用已装载态，新密钥对脱敏链不可见
            expect(await attachedActivation!.contributions!.textRedactor!("leak sk_live_fresh_value")).toBe("leak sk_live_fresh_value");

            await attachedActivation!.commands!.find((c) => c.name === "secrets")!.handler("session-vault", "");
            const content = String(state.appended[0].content);
            expect(content).toContain("STRIPE_KEY");
            expect(content).toContain("GITHUB_TOKEN");
            expect(content).not.toContain("sk_live_fresh_value");
        } finally {
            vi.useRealTimers();
        }
    });

    it("冷态直接调用 /secrets → 自动装载并列出可用密钥名", async () => {
        writeGithubService();
        const mod = await import("@/extensions/secret-vault/index.js");
        const act = activateVault(mod);
        mod.resetCredentialsLoadForTest();

        await act.commands!.find((c) => c.name === "secrets")!.handler("session-vault", "");
        expect(state.appended).toHaveLength(1);
        const content = String(state.appended[0].content);
        expect(content).toContain("GITHUB_TOKEN");
        expect(content).not.toContain("ghp_real_secret_value");
    });
});

describe("secret-vault teardown", () => {
    it("dispose 退订全部钩子与 section（ToolTask / GenerationTask / secret-vault）", async () => {
        writeGithubService();
        const h = await attach();
        h.dispose();

        expect(h.registry.snapshot().installed().some((e) => e.name === "secret-vault")).toBe(false);
    });
});

describe("secret-vault 热装载（mtime 指纹懒重载）", () => {
    it("首次装载后新增服务目录，冷却过后再次 ensure 即生效（免重启）；冷却期内复用已装载态", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1_000_000);
            const h = await attach(); // 空目录：无服务
            expect(await renderSection(h.registry)).toBeUndefined();

            writeGithubService();
            // 冷却期内（<1000ms）：不重扫盘，仍返回空
            vi.setSystemTime(1_000_500);
            await attachedMod!.ensureCredentialsLoaded();
            expect(await renderSection(h.registry)).toBeUndefined();

            // 冷却过后（>=1000ms）：重新扫描并热装载新服务
            vi.setSystemTime(1_001_100);
            await attachedMod!.ensureCredentialsLoaded();
            const block = await renderSection(h.registry);
            expect(block).toContain("`GITHUB_TOKEN`");
        } finally {
            vi.useRealTimers();
        }
    });

    it("墙钟回拨（Date.now() < lastFingerprintScanAt）立即打破冷却重新扫描，不永久卡死热装载", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(5_000_000);
            const h = await attach(); // 空目录完成首次扫描，lastFingerprintScanAt = 5_000_000
            expect(await renderSection(h.registry)).toBeUndefined();

            writeGithubService();
            // 模拟 NTP 墙钟回拨 60s：elapsed < 0，必须绕过冷却立即重扫
            vi.setSystemTime(4_940_000);
            await attachedMod!.ensureCredentialsLoaded();
            const block = await renderSection(h.registry);
            expect(block).toContain("`GITHUB_TOKEN`");
        } finally {
            vi.useRealTimers();
        }
    });

    it("修改 credential.json 值后，冷却过后再次 ensure 脱敏使用新值", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(2_000_000);
            writeGithubService();
            const h = await attach();

            writeFileSync(
                join(credRoot, "github", "credential.json"),
                JSON.stringify({ token: "ghp_rotated_value" }),
                "utf8",
            );
            // ext4 mtime 粒度 ~4ms/jiffy：紧邻写可能拿到相同 mtimeMs 导致指纹不变。
            // 显式顶到未来时间，钉住「变更被检测」这一真实行为（生产写入与下次触发间隔远超 jiffy）。
            const stamp = new Date(Date.now() + 5000);
            utimesSync(join(credRoot, "github", "credential.json"), stamp, stamp);
            vi.setSystemTime(2_001_500);
            await attachedMod!.ensureCredentialsLoaded();

            const result = await fireBeforeRequest(h.registry, [
                { role: "user", content: [{ type: "text", text: "tok ghp_rotated_value end" }] },
            ]) as { messages: Array<{ content: Array<{ type: string; text: string }> }> };
            expect(result.messages[0].content[0].text).toBe("tok [REDACTED:GITHUB_TOKEN] end");
        } finally {
            vi.useRealTimers();
        }
    });

    it("指纹未变（同 jiffy 覆写）→ 不重扫，旧值保持（粗粒度时钟局限契约）", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(3_000_000);
            writeGithubService();
            // 归一化到固定毫秒值：stat.mtimeMs 带亚毫秒浮点精度，new Date() 会截断到毫秒，
            // 只有装载前后都用同一个显式值才能保证指纹字节级一致（全平台确定性）。
            const credPath = join(credRoot, "github", "credential.json");
            const fixedPast = new Date(Date.now() - 60000);
            utimesSync(credPath, fixedPast, fixedPast);
            const h = await attach();

            // 模拟粗粒度时钟漏检：覆写后把 mtime 顶回装载时值，指纹必然不变。
            // 钉住两层语义：未变指纹零重扫（幂等）+ 已知局限（需再次变更 mtime 才自愈）。
            writeFileSync(credPath, JSON.stringify({ token: "ghp_same_jiffy_value" }), "utf8");
            utimesSync(credPath, fixedPast, fixedPast);
            vi.setSystemTime(3_001_500);
            await attachedMod!.ensureCredentialsLoaded();

            // 旧值仍在脱敏表，新值未被装载（若被重扫，redact 会把新值脱成 [REDACTED:...]）
            const result = await fireBeforeRequest(h.registry, [
                { role: "user", content: [{ type: "text", text: "old ghp_real_secret_value new ghp_same_jiffy_value" }] },
            ]) as { messages: Array<{ content: Array<{ type: string; text: string }> }> } | undefined;
            expect(result).toBeDefined();
            expect(result!.messages[0].content[0].text).toBe("old [REDACTED:GITHUB_TOKEN] new ghp_same_jiffy_value");
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("secret-vault 跨扩展脱敏登记（sharedTextRedactors）", () => {
    it("attach() 后 redact 密钥真实值 → 替换（stdin/通道出口消费方拿到的文本不含真实值）", async () => {
        writeGithubService();
        await attach();

        const redacted = await attachedActivation!.contributions!.textRedactor!("token=ghp_real_secret_value");
        expect(redacted).not.toContain("ghp_real_secret_value");
        expect(redacted).toContain("[REDACTED:GITHUB_TOKEN]");
    });

    it("beforeTool 不触发多余扫盘（read 路径拦截纯决策；后续 render/redact 仍热装载生效）", async () => {
        writeGithubService();
        const mod = await import("@/extensions/secret-vault/index.js");
        const act = activateVault(mod);
        mod.resetCredentialsLoadForTest();
        const registry = createRegistry();
        registry.install(mod.extension);

        // 冷态下 beforeTool 仍拦截 credential.json，普通调用放行且不触发后台扫盘
        const loaderMod = await import("@/extensions/secret-vault/loader.js");
        const loadSpy = vi.spyOn(loaderMod, "loadCredentials");
        try {
            expect(await fireBeforeTool(registry, "read", { path: "/tmp/ok.txt" })).toBeUndefined();
            expect(await fireBeforeTool(registry, "read", {
                path: join(credRoot, "github", "credential.json"),
            })).toEqual({ block: expect.stringContaining("禁止直接读取 credential.json") });

            // 稍微让出事件循环：beforeTool 是纯路径判定，不应触发后台扫盘/装载
            await new Promise((r) => setTimeout(r, 20));
            expect(loadSpy).not.toHaveBeenCalled();

            // 而真正需要 vault 的并发 textRedactor 仍会热装载并全部脱敏
            const redact = act.contributions!.textRedactor!;
            const batch = await Promise.all([
                redact("a=ghp_real_secret_value"),
                redact("b=ghp_real_secret_value"),
                redact("clean"),
            ]);
            expect(loadSpy).toHaveBeenCalledTimes(1);
            expect(batch).toEqual(["a=[REDACTED:GITHUB_TOKEN]", "b=[REDACTED:GITHUB_TOKEN]", "clean"]);
        } finally {
            loadSpy.mockRestore();
            registry.uninstall(mod.extension);
        }
    });
});
