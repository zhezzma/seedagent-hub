import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PERMISSION_BLOCK_KIND, PERMISSION_BLOCK_ENTRY } from "@/extensions/permission-gate/render.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activate, extension } from "@/extensions/permission-gate/index.js";
import { cleanupPermissionSession, handlePermissionSubmit, permissionStatus } from "@/extensions/permission-gate/pending.js";
import { PermissionPolicy, SessionApprovals } from "@/extensions/permission-gate/policy.js";
import { PermissionModeDoc } from "@/extensions/permission-gate/mode.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const opsState = {
    posted: [] as Array<{ agentId: string; conversationId: number; kind: string; data: any }>,
    approvals: [] as string[],
    identity: { agentId: "test-agent" } as { agentId: string } | undefined,
    identityError: false,
    postCustomEntryError: false,
};
let bundleDir = "";
let available = true;
let disabled = false;
let dispose = () => {};

function setup() {
    bundleDir = mkdtempSync(join(tmpdir(), "permission-gate-view-"));
    mkdirSync(join(bundleDir, "ui"));
    writeFileSync(join(bundleDir, PERMISSION_BLOCK_ENTRY), "// fake built bundle for view availability checks");
    const ctx = createMockExtensionContext({
        id: "permission-gate",
        overrides: {
            onDispose: (fn: () => void) => { dispose = fn; return () => {}; },
            paths: { extDir: bundleDir },
            agents: {
                isExtensionDisabled: () => disabled,
                getExtensionCatalogGlobal: () => available ? [{
                    id: "permission-gate", views: [{ slot: "message-block", mode: "bundle", entry: PERMISSION_BLOCK_ENTRY,
                        match: { customTypes: [PERMISSION_BLOCK_KIND] } }],
                }] : [],
            },
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), agent: vi.fn(), task: vi.fn() },
            sessions: {
                postCustomEntry: vi.fn(async (agentId: string, conversationId: number, kind: string, data: string) => {
                    if (opsState.postCustomEntryError) throw new Error("engine gone");
                    opsState.posted.push({ agentId, conversationId, kind, data });
                }),
                withAgentDocs: vi.fn(async (_agentId: string, job: (h: unknown) => Promise<unknown>) =>
                    job({ commit: (fn: (tx: unknown) => Promise<void>) => Promise.resolve(fn({ doc: async () => ({ approvals: [...opsState.approvals] }) })) })),
                readMeta: vi.fn(async () => ({})),
                resolveSessionScopeId: vi.fn(async (_api: unknown, cid: unknown) => cid),
                readAgentId: vi.fn(async () => {
                    if (opsState.identityError) throw new Error("identity gone");
                    return opsState.identity?.agentId;
                }),
            },
        },
    });
    return activate(ctx);
}

interface ApiOverrides {
    policy?: unknown;
    policyError?: boolean;
    approvals?: string[];
    identity?: { agentId: string };
    identityError?: boolean;
    mode?: "careful" | "autonomous" | "full";
    modeError?: boolean;
}

function fakeApi(o: ApiOverrides = {}) {
    return {
        conversationId: 42,
        snapshot: vi.fn(async (token: unknown, idOrContext: unknown) => {
            const isConversation = typeof idOrContext === "number";
            if (token === PermissionPolicy) {
                if (o.policyError) throw new Error("doc boom");
                return o.policy;
            }
            if (token === SessionApprovals && isConversation) return { approvals: o.approvals ?? [] };
            if (token === PermissionModeDoc && isConversation) {
                if (o.modeError) throw new Error("mode doc boom");
                return o.mode === undefined ? undefined : { mode: o.mode };
            }
            throw new Error(`unexpected snapshot: ${String((token as { kind?: string }).kind)} conversation=${isConversation}`);
        }),
    };
}

type HookCall = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
const toolCall = (name: string, args: Record<string, unknown>): HookCall => ({ type: "toolCall", id: "t1", name, arguments: args });

async function fireBeforeTool(call: HookCall, o?: ApiOverrides, ctx: Record<string, unknown> = {}): Promise<unknown> {
    if (o && "identity" in o) opsState.identity = o.identity;
    if (o && "identityError" in o) opsState.identityError = Boolean(o.identityError);
    const registration = extension.hooks!.find(h => h.task === "pi.tool");
    const handler = (registration!.handlers as { beforeTool?: (c: unknown, a: unknown, ctx: unknown) => Promise<unknown> }).beforeTool;
    return handler!(call, fakeApi(o), ctx);
}

async function flushMicrotasks(rounds = 40): Promise<void> {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function submitFirstPanel(decision: "allow-once" | "allow-session" | "deny" | "cancel", note?: string): Promise<void> {
    const { requestId, sessionId } = opsState.posted[0]!.data;
    expect(permissionStatus(sessionId, requestId).pending).toBe(true);
    await handlePermissionSubmit(sessionId, requestId, decision, note);
}
beforeEach(() => {
    opsState.posted.length = 0;
    opsState.approvals = [];
    opsState.identity = { agentId: "test-agent" };
    opsState.identityError = false;
    opsState.postCustomEntryError = false;
    available = true; disabled = false;
    setup();
});

afterEach(() => {
    cleanupPermissionSession("test-agent-42");
    dispose(); rmSync(bundleDir, { recursive: true, force: true });
});

describe("直通面", () => {
    it("非门禁工具直通", async () => {
        expect(await fireBeforeTool(toolCall("tasklist", { command: "rm -rf /" }))).toBeUndefined();
        expect(opsState.posted).toHaveLength(0);
    });

    it("畸形参数直通", async () => {
        expect(await fireBeforeTool(toolCall("bash", { command: 123 }))).toBeUndefined();
        expect(await fireBeforeTool(toolCall("read", {}))).toBeUndefined();
        expect(opsState.posted).toHaveLength(0);
    });

    it("默认策略下安全命令直通（零面板）", async () => {
        expect(await fireBeforeTool(toolCall("bash", { command: "ls -la && cat readme.md" }))).toBeUndefined();
        expect(opsState.posted).toHaveLength(0);
    });
});

describe("ask：面板渲染与提交", () => {
    it("sudo rm -rf build/ → permission-gate:request 面板；allow-once → 放行", async () => {
        const pending = fireBeforeTool(toolCall("bash", { command: "sudo rm -rf build/" }));
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        const post = opsState.posted[0]!;
        expect(post).toMatchObject({ agentId: "test-agent", conversationId: 42, kind: PERMISSION_BLOCK_KIND });
        expect(post.data.subject).toBe("sudo rm -rf build/");
        expect(post.data.rules).toContain("sudo * → 询问");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();
    });

    it("deny 提交 → block 含用户拒绝；附言版本含附言", async () => {
        const pending = fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }));
        await flushMicrotasks();
        await submitFirstPanel("deny", "先别删");
        expect(await pending).toEqual({ block: "用户拒绝执行该操作，附言：先别删" });

        opsState.posted.length = 0;
        const pending2 = fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }));
        await flushMicrotasks();
        await submitFirstPanel("deny");
        expect(await pending2).toEqual({ block: "用户拒绝执行该操作。" });
    });

    it("allow-session → 批准后同命令直通不弹面板", async () => {
        opsState.approvals = [];
        const pending = fireBeforeTool(toolCall("bash", { command: "sudo apt install x" }));
        await flushMicrotasks();
        await submitFirstPanel("allow-session");
        expect(await pending).toBeUndefined();

        opsState.posted.length = 0;
        expect(await fireBeforeTool(toolCall("bash", { command: "sudo apt install x" }), { approvals: ["delete:sudo *"] })).toBeUndefined();
        expect(opsState.posted).toHaveLength(0);
    });

    it("ask 挂起中 abortSignal 触发 → block；已 aborted 立即返回 block", async () => {
        const ac = new AbortController();
        const pending = fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }), undefined, { abortSignal: ac.signal });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        ac.abort();
        expect(await pending).toEqual({ block: "会话已中止，操作未执行。" });

        const preAborted = new AbortController();
        preAborted.abort();
        const immediate = await fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }), undefined, { abortSignal: preAborted.signal });
        expect(immediate).toEqual({ block: "会话已中止，操作未执行。" });
        expect(opsState.posted).toHaveLength(1);
    });
});

describe("deny / fail-closed / 护栏", () => {
    it("delete 面默认 deny → block 含「权限门禁已拒绝」，零面板", async () => {
        const policy = {
            version: 1,
            surfaces: {
                read: { default: "allow", rules: [] },
                write: { default: "allow", rules: [] },
                delete: { default: "deny", rules: [] },
                execute: { default: "allow", rules: [] },
            },
        };
        const result = await fireBeforeTool(toolCall("bash", { command: "rm x" }), { policy });
        expect(result).toEqual({ block: expect.stringContaining("权限门禁已拒绝") });
        expect(opsState.posted).toHaveLength(0);
    });

    it("policy snapshot 抛错 → block（fail-closed）", async () => {
        const result = await fireBeforeTool(toolCall("bash", { command: "rm -rf x" }), { policyError: true });
        expect(result).toEqual({ block: "权限检查失败：策略文档读取失败。" });
    });

    it("PermissionModeDoc snapshot reject → fail-closed 拦截；undefined 默认 autonomous", async () => {
        const rejected = await fireBeforeTool(toolCall("write", { path: "src/a.ts", content: "x" }), { modeError: true });
        expect(rejected).toEqual({ block: "权限检查失败：会话模式读取失败。" });
        expect(opsState.posted).toHaveLength(0);

        const missing = await fireBeforeTool(toolCall("write", { path: "src/a.ts", content: "x" }), { mode: undefined });
        expect(missing).toBeUndefined();
    });

    it("会话身份铸不出 / 抛错 → block", async () => {
        expect(await fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }), { identity: undefined }))
            .toEqual({ block: "权限检查失败：会话身份不可得。" });
        expect(await fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }), { identityError: true }))
            .toEqual({ block: "权限检查失败：会话身份不可得。" });
        expect(opsState.posted).toHaveLength(0);
    });

    it("postCustomEntry 抛错 → block（渲染失败按拒绝）", async () => {
        opsState.postCustomEntryError = true;
        const result = await fireBeforeTool(toolCall("bash", { command: "sudo rm -rf x" }));
        expect(result).toEqual({ block: "权限审批面板发布失败，操作未执行。" });
    });
});

describe("写/读面裁决与会话模式叠加", () => {
    it("write 面 ask：write 工具命中 *.env 规则 → 面板；默认放行", async () => {
        const policy = {
            version: 1,
            surfaces: {
                read: { default: "allow", rules: [] },
                write: { default: "allow", rules: [{ pattern: "*.env", action: "ask" }] },
                delete: { default: "allow", rules: [] },
                execute: { default: "allow", rules: [] },
            },
        };
        const pending = fireBeforeTool(toolCall("write", { path: "app/.env" }), { policy });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("app/.env");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();

        opsState.posted.length = 0;
        expect(await fireBeforeTool(toolCall("write", { path: "src/a.ts" }), { policy })).toBeUndefined();
    });

    it("careful → ask 面板；full → 抑制默认 ask 规则", async () => {
        const pending = fireBeforeTool(toolCall("write", { path: "src/a.ts", content: "x" }), { mode: "careful" });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();

        opsState.posted.length = 0;
        expect(await fireBeforeTool(toolCall("bash", { command: "sudo x" }), { mode: "full" })).toBeUndefined();
        expect(opsState.posted).toHaveLength(0);
    });
});

describe("terminal permission hook integration", () => {
    it("opens the existing permission panel for a raw fragment without leaking its value", async () => {
        const pending = fireBeforeTool(toolCall("terminal_send", { id: "test", data: "synthetic-private-password" }),
            { approvals: ["delete:sudo *"] });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("terminal_send");
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("任意终端 shell 能力");
        expect(JSON.stringify(opsState.posted[0]!.data)).not.toContain("synthetic-private-password");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();
    });
    it("hard denies unrestricted terminal input even in full mode or with capability approval", async () => {
        const result = await fireBeforeTool(toolCall("terminal_send", { id: "test", data: "x" }), {
            mode: "full", approvals: ["opaque:terminal-shell:delete"],
            policy: { surfaces: { delete: { default: "allow", rules: [{ pattern: "private-target/*", action: "deny" }] } } },
        });
        expect(result).toMatchObject({ block: expect.stringContaining("private-target/*") });
        expect(opsState.posted).toHaveLength(0);
    });
});
describe("Agent communication permission hook integration", () => {
    it("requests capability approval in the existing panel without including message text", async () => {
        const pending = fireBeforeTool(toolCall("agent_send", { targetAgentId: "other-agent", message: "synthetic-private-credential" }), {
            approvals: ["opaque:terminal-shell:delete", "delete:sudo *"],
        });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("other-agent");
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("跨智能体委派能力");
        expect(JSON.stringify(opsState.posted[0]!.data)).not.toContain("synthetic-private-credential");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();
    });
    it("blocks delegated tool execution when the caller denies a path even in full mode", async () => {
        const result = await fireBeforeTool(toolCall("agent_send", { targetAgentId: "other-agent", message: "x" }), {
            mode: "full", approvals: ["opaque:agent-delegate:read"],
            policy: { surfaces: { read: { default: "allow", rules: [{ pattern: "private-target/*", action: "deny" }] } } },
        });
        expect(result).toMatchObject({ block: expect.stringContaining("private-target/*") });
        expect(opsState.posted).toHaveLength(0);
    });
});
describe("Agent history permission hook integration", () => {
    it("uses the existing permission panel without revealing the query or mistaking gate approval for target grant", async () => {
        const pending = fireBeforeTool(toolCall("agent_history_search", { targetAgentId: "other-agent", query: "synthetic-private-query" }), {
            approvals: ["opaque:agent-result:read"], policy: { surfaces: { read: { default: "ask", rules: [] } } },
        });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("other-agent");
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("各目标授权和拒绝规则仍生效");
        expect(JSON.stringify(opsState.posted[0]!.data)).not.toContain("synthetic-private-query");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();
    });
});
describe("capability document read permission hook", () => {
    it("asks for actual document access without exposing path, but does not gate metadata", async () => {
        const policy = { surfaces: { read: { default: "ask", rules: [] } } };
        expect(await fireBeforeTool(toolCall("capability_list", {}), { policy })).toBeUndefined();
        expect(await fireBeforeTool(toolCall("capability_read", {kind:"tool",id:"read"}), { policy })).toBeUndefined();
        const pending = fireBeforeTool(toolCall("capability_read", {kind:"skill",id:"../synthetic-private-path"}), { policy });
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        expect(JSON.stringify(opsState.posted[0]!.data)).toContain("capability_read skill");
        expect(JSON.stringify(opsState.posted[0]!.data)).not.toContain("synthetic-private-path");
        await submitFirstPanel("allow-once");
        expect(await pending).toBeUndefined();
    });
});
describe("message block availability", () => {
    it("does not publish or suspend when the view is absent", async () => {
        available = false;
        const outcome = await fireBeforeTool(toolCall("bash", { command: "sudo true" }));
        expect(outcome).toMatchObject({ block: expect.stringContaining("不可用") });
        expect(opsState.posted).toHaveLength(0);
    });
    it("rejects a pending request when the view becomes unavailable", async () => {
        vi.useFakeTimers();
        try {
            const pending = fireBeforeTool(toolCall("bash", { command: "sudo true" }));
            await flushMicrotasks();
            expect(opsState.posted).toHaveLength(1);
            disabled = true;
            await vi.advanceTimersByTimeAsync(1000);
            expect(await pending).toMatchObject({ block: expect.any(String) });
        } finally { vi.useRealTimers(); }
    });
    it("cancels pending approval on extension disposal", async () => {
        const pending = fireBeforeTool(toolCall("bash", { command: "sudo true" }));
        await flushMicrotasks();
        expect(opsState.posted).toHaveLength(1);
        dispose();
        expect(await pending).toMatchObject({ block: expect.any(String) });
    });
});