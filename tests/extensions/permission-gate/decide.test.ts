/**
 * permission-gate 裁决管线单元测试（Task 3）。
 *
 * 三态（deny > ask > allow）+ last-match-wins + 会话批准升级 + 最严者胜。
 */
import { describe, expect, it } from "vitest";
import { classifyToolCall, consultedEntries } from "@/extensions/permission-gate/classify.js";
import { DEFAULT_POLICY, type AgentPolicy } from "@/extensions/permission-gate/policy.js";
import { decide, evaluateSurface, type ConsultedEntry } from "@/extensions/permission-gate/decide.js";
import { applyMode } from "@/extensions/permission-gate/mode.js";

const policy = (patch: Partial<AgentPolicy["surfaces"]>): AgentPolicy => ({
    version: 1,
    surfaces: {
        read: { default: "allow", rules: [] },
        write: { default: "allow", rules: [] },
        delete: { default: "allow", rules: [] },
        execute: { default: "allow", rules: [] },
        ...patch,
    },
});

describe("evaluateSurface", () => {
    it("空规则 → default", () => {
        expect(evaluateSurface({ default: "deny", rules: [] }, "x")).toEqual({ action: "deny" });
        expect(evaluateSurface({ default: "ask", rules: [] }, "x")).toEqual({ action: "ask" });
    });

    it("last-match-wins：后命中者覆盖先命中者", () => {
        const rules = [
            { pattern: "*.log", action: "ask" as const },
            { pattern: "keep.log", action: "allow" as const },
        ];
        expect(evaluateSurface({ default: "deny", rules }, "keep.log")).toEqual({
            action: "allow",
            matchedRule: { pattern: "keep.log", action: "allow" },
        });
        expect(evaluateSurface({ default: "deny", rules }, "app.log")).toEqual({
            action: "ask",
            matchedRule: { pattern: "*.log", action: "ask" },
        });
        const reversed = [...rules].reverse();
        expect(evaluateSurface({ default: "deny", rules: reversed }, "keep.log")).toEqual({
            action: "ask",
            matchedRule: { pattern: "*.log", action: "ask" },
        });
    });
});

describe("decide", () => {
    it("三态矩阵：单面 default 即聚合值", () => {
        const entry = (surface: ConsultedEntry["surface"]): ConsultedEntry[] => [{ surface, subject: "x" }];
        expect(decide(policy({ read: { default: "allow", rules: [] } }), new Set(), entry("read")).action).toBe("allow");
        expect(decide(policy({ read: { default: "ask", rules: [] } }), new Set(), entry("read")).action).toBe("ask");
        expect(decide(policy({ read: { default: "deny", rules: [] } }), new Set(), entry("read")).action).toBe("deny");
    });

    it("最严者胜：ask > allow、deny > ask", () => {
        const entries: ConsultedEntry[] = [
            { surface: "read", subject: "a" },
            { surface: "write", subject: "b" },
        ];
        const p1 = policy({ read: { default: "allow", rules: [] }, write: { default: "ask", rules: [] } });
        expect(decide(p1, new Set(), entries).action).toBe("ask");
        const p2 = policy({ read: { default: "ask", rules: [] }, write: { default: "deny", rules: [] } });
        expect(decide(p2, new Set(), entries).action).toBe("deny");
    });

    it("verdicts/askVerdicts/denyVerdicts 分组正确", () => {
        const entries: ConsultedEntry[] = [
            { surface: "read", subject: "a" },
            { surface: "write", subject: "b" },
            { surface: "delete", subject: "c" },
        ];
        const p = policy({
            read: { default: "allow", rules: [] },
            write: { default: "ask", rules: [{ pattern: "b", action: "ask" }] },
            delete: { default: "deny", rules: [] },
        });
        const d = decide(p, new Set(), entries);
        expect(d.action).toBe("deny");
        expect(d.verdicts).toHaveLength(3);
        expect(d.askVerdicts.map(v => v.surface)).toEqual(["write"]);
        expect(d.askVerdicts[0]!.matchedRule?.pattern).toBe("b");
        expect(d.askVerdicts[0]!.approvalKey).toBe("write:b");
        expect(d.denyVerdicts.map(v => v.surface)).toEqual(["delete"]);
        expect(d.denyVerdicts[0]!.approvalKey).toBe("delete:c");
    });

    it("会话批准：走默认 → subject 键；命中规则 → 规则键", () => {
        const entries: ConsultedEntry[] = [{ surface: "read", subject: "D:\\A.TS" }];
        const p = policy({ read: { default: "ask", rules: [] } });
        const upgraded = decide(p, new Set(["read:d:/a.ts"]), entries);
        expect(upgraded.action).toBe("allow");
        expect(upgraded.verdicts[0]!.approvedBySession).toBe(true);

        const rp = policy({ read: { default: "allow", rules: [{ pattern: "*.ts", action: "ask" }] } });
        const byRule = decide(rp, new Set(["read:*.ts"]), entries);
        expect(byRule.action).toBe("allow");
        expect(byRule.verdicts[0]!.approvedBySession).toBe(true);
        // 规则命中时 subject 键不算数
        const bySubject = decide(rp, new Set(["read:d:/a.ts"]), entries);
        expect(bySubject.action).toBe("ask");
        expect(bySubject.verdicts[0]!.approvedBySession).toBeUndefined();
    });

    it("deny 优先于批准：批准只升 ask，不赦免 deny", () => {
        const entries: ConsultedEntry[] = [{ surface: "delete", subject: "rm x" }];
        const p = policy({
            delete: { default: "allow", rules: [{ pattern: "rm *", action: "deny" }] },
        });
        const d = decide(p, new Set(["delete:rm *"]), entries);
        expect(d.action).toBe("deny");
        expect(d.denyVerdicts).toHaveLength(1);
        expect(d.denyVerdicts[0]!.approvedBySession).toBeUndefined();
    });

    it("默认策略 + sudo rm -rf x → ask，最后命中预填规则 sudo *", () => {
        const cls = classifyToolCall("bash", { command: "sudo rm -rf x" })!;
        const d = decide(DEFAULT_POLICY, new Set(), consultedEntries(cls));
        expect(d.action).toBe("ask");
        expect(d.askVerdicts).toHaveLength(1);
        expect(d.askVerdicts[0]!.surface).toBe("delete");
        expect(d.askVerdicts[0]!.matchedRule?.pattern).toBe("sudo *");
        expect(d.askVerdicts[0]!.approvalKey).toBe("delete:sudo *");
    });

    it("默认策略 + PowerShell Remove-Item -Recurse → allow（递删不再默认拦截，可在面板自配）", () => {
        const cls = classifyToolCall("powershell", { command: "Remove-Item -Recurse -Force build/" })!;
        const d = decide(DEFAULT_POLICY, new Set(), consultedEntries(cls));
        expect(d.action).toBe("allow");
    });

    it("空 consulted → allow（防御）", () => {
        expect(decide(DEFAULT_POLICY, new Set(), []).action).toBe("allow");
    });

    it("同面多 entry 取最严代表（防御未来调用方）", () => {
        const entries: ConsultedEntry[] = [
            { surface: "read", subject: "safe" },
            { surface: "read", subject: "secret" },
        ];
        const p = policy({ read: { default: "allow", rules: [{ pattern: "secret", action: "deny" }] } });
        const d = decide(p, new Set(), entries);
        expect(d.verdicts).toHaveLength(1);
        expect(d.verdicts[0]!.action).toBe("deny");
        expect(d.verdicts[0]!.approvalKey).toBe("read:secret"); // 严者代表
    });
});

describe("opaque terminal permissions", () => {
    const check = (name: string, p: AgentPolicy, approvals = new Set<string>()) => {
        const c = classifyToolCall(name, { id: "test", data: "partial-input" })!;
        return decide(p, approvals, consultedEntries(c), c.opaque);
    };
    it("does not bypass a restrictive rule or default when input is split or unparseable", () => {
        for (const surface of ["read", "write", "delete", "execute"] as const) {
            const p = policy({ [surface]: { default: "allow", rules: [{ pattern: "private-target/*", action: "deny" }] } });
            expect(check("terminal_open", p).action).toBe("deny");
            expect(check("terminal_send", applyMode(p, "full"), new Set([`opaque:terminal-shell:${surface}`])).action).toBe("deny");
        }
        expect(check("terminal_open", policy({ execute: { default: "deny", rules: [] } })).action).toBe("deny");
    });
    it("uses explicit capability approval distinct from ordinary command/path and output approval", () => {
        const shell = check("terminal_open", DEFAULT_POLICY, new Set(["delete:sudo *"]));
        expect(shell.action).toBe("ask");
        expect(shell.askVerdicts.map(v => v.approvalKey)).toEqual(["opaque:terminal-shell:delete"]);
        expect(check("terminal_send", DEFAULT_POLICY, new Set(["opaque:terminal-shell:delete"])).action).toBe("allow");
        const p = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "ask" }] } });
        expect(check("terminal_read", p, new Set(["opaque:terminal-shell:read"])).action).toBe("ask");
        expect(check("terminal_send", p, new Set(["opaque:terminal-output:read"])).action).toBe("ask");
        expect(check("terminal_read", p, new Set(["opaque:terminal-output:read"])).action).toBe("allow");
        expect(check("terminal_send", applyMode(DEFAULT_POLICY, "full")).action).toBe("allow");
    });
    it("read-only and lifecycle actions consult only their actual surfaces", () => {
        const p = policy({ write: { default: "deny", rules: [] }, delete: { default: "deny", rules: [] } });
        expect(check("terminal_list", p).action).toBe("allow");
        expect(check("terminal_read", p).action).toBe("allow");
        expect(check("terminal_resize", p).action).toBe("allow");
        expect(check("terminal_stop", p).action).toBe("allow");
        expect(check("terminal_delete", p).action).toBe("deny");
        expect(check("terminal_send", p).action).toBe("deny");
    });
});
describe("opaque Agent delegation permissions", () => {
    const check = (name: string, p: AgentPolicy, approvals = new Set<string>()) => {
        const c = classifyToolCall(name, { targetAgentId: "agent-two", message: "synthetic-task" })!;
        return decide(p, approvals, consultedEntries(c), c.opaque);
    };
    it("hard denies every restricted effect even with full mode and prior capability grants", () => {
        for (const surface of ["read", "write", "delete", "execute"] as const) {
            const p = policy({ [surface]: { default: "allow", rules: [{ pattern: "private-target/*", action: "deny" }] } });
            expect(check("agent_send", p).action).toBe("deny");
            expect(check("agent_send", applyMode(p, "full"), new Set([`opaque:agent-delegate:${surface}`])).action).toBe("deny");
        }
        expect(check("agent_send", policy({ write: { default: "deny", rules: [] } })).action).toBe("deny");
    });
    it("does not reuse terminal or ordinary command approvals for Agent delegation or result", () => {
        const d = check("agent_send", DEFAULT_POLICY, new Set(["opaque:terminal-shell:delete", "delete:sudo *"]));
        expect(d.action).toBe("ask");
        expect(d.askVerdicts.map(v => v.approvalKey)).toEqual(["opaque:agent-delegate:delete"]);
        expect(check("agent_send", DEFAULT_POLICY, new Set(["opaque:agent-delegate:delete"])).action).toBe("allow");
        expect(check("terminal_send", DEFAULT_POLICY, new Set(["opaque:agent-delegate:delete"])).action).toBe("ask");
        const p = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "ask" }] } });
        expect(check("agent_result", p, new Set(["opaque:agent-delegate:read", "opaque:terminal-output:read"])).action).toBe("ask");
        expect(check("agent_send", p, new Set(["opaque:agent-result:read"])).action).toBe("ask");
        expect(check("agent_result", p, new Set(["opaque:agent-result:read"])).action).toBe("allow");
        expect(check("agent_send", applyMode(DEFAULT_POLICY, "full")).action).toBe("allow");
    });
    it("read-only Agent operations cannot mutate; result refuses specifically denied arbitrary read provenance", () => {
        const p = policy({ write: { default: "deny", rules: [] }, delete: { default: "deny", rules: [] }, execute: { default: "deny", rules: [] } });
        expect(check("agent_list", p).action).toBe("allow");
        expect(check("agent_result", p).action).toBe("allow");
        expect(check("agent_send", p).action).toBe("deny");
        const restricted = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "deny" }] } });
        expect(check("agent_result", restricted).action).toBe("deny");
        expect(check("agent_list", restricted).action).toBe("allow");
    });
});
describe("opaque Agent history gate", () => {
    const check = (name: string, p: AgentPolicy, approvals = new Set<string>()) => {
        const c = classifyToolCall(name, { targetAgentId: "agent-two", query: "x" })!;
        return decide(p, approvals, consultedEntries(c), c.opaque);
    };
    it("history search/read do not reuse other read approval namespaces", () => {
        const p = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "ask" }] } });
        const existing = new Set(["opaque:agent-result:read", "opaque:agent-delegate:read", "opaque:terminal-output:read", "read:private/*"]);
        for (const name of ["agent_history_search", "agent_history_read"]) {
            const decision = check(name, p, existing);
            expect(decision.action).toBe("ask");
            expect(decision.askVerdicts.map(v => v.approvalKey)).toEqual(["opaque:agent-history:read"]);
            expect(check(name, p, new Set(["opaque:agent-history:read"])).action).toBe("allow");
        }
        expect(check("agent_result", p, new Set(["opaque:agent-history:read"])).action).toBe("ask");
    });
    it("explicit read deny blocks both history tools regardless of full mode, but other surfaces are not consulted", () => {
        const blocked = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "deny" }] } });
        const readOnly = policy({ write: { default: "deny", rules: [] }, delete: { default: "deny", rules: [] }, execute: { default: "deny", rules: [] } });
        for (const name of ["agent_history_search", "agent_history_read"]) {
            expect(check(name, applyMode(blocked, "full"), new Set(["opaque:agent-history:read"])).action).toBe("deny");
            expect(check(name, readOnly).action).toBe("allow");
        }
    });
});
describe("opaque capability documents", () => {
    it("consults only read, does not reuse other reads and preserves actual read denies in full mode", () => {
        const check = (name: string, args: Record<string, unknown>, p: AgentPolicy, approvals = new Set<string>()) => {
            const c = classifyToolCall(name, args)!;
            return decide(p, approvals, consultedEntries(c), c.opaque);
        };
        const ask = policy({ read: { default: "allow", rules: [{ pattern: "private/*", action: "ask" }] } });
        const previous = new Set(["opaque:agent-history:read", "opaque:agent-result:read", "opaque:terminal-output:read", "read:private/*"]);
        const blocked = policy({read:{default:"allow",rules:[{pattern:"private/*",action:"deny"}]}});
        for (const kind of ["extension", "skill"]) {
            const d = check("capability_read", { kind, id: "fixture" }, ask, previous);
            expect(d.action).toBe("ask");
            expect(d.askVerdicts.map(v=>v.approvalKey)).toEqual(["opaque:capability-docs:read"]);
            expect(check("capability_read", { kind, id: "fixture" }, ask, new Set(["opaque:capability-docs:read"])).action).toBe("allow");
            expect(check("capability_read", { kind, id: "fixture" }, applyMode(blocked,"full"), new Set(["opaque:capability-docs:read"])).action).toBe("deny");
        }
        expect(check("agent_history_read", { targetAgentId:"other" }, ask, new Set(["opaque:capability-docs:read"])).action).toBe("ask");
    });
});