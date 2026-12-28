import { describe, expect, it } from "vitest";
import { buildRuleText, renderPermissionPanel, RESULT_ALLOWED_ONCE, RESULT_ALLOWED_SESSION, RESULT_DENIED, RESULT_STALE } from "@/extensions/permission-gate/render.js";

describe("permission display payload", () => {
    it("preserves subject, surfaces, ask messages and root session without transporting raw rules", () => {
        const panel = renderPermissionPanel({
            tool: "bash", subject: "sudo rm -rf build/",
            asks: [
                { surface: "delete", ruleText: "sudo * → 询问", matchedRule: { pattern:"sudo *",action:"ask" } },
                { surface: "execute", ruleText:"默认策略 → 询问" },
            ],
        }, "req-1", "agent-42");
        expect(panel).toMatchObject({
            requestId:"req-1",sessionId:"agent-42",tool:"bash",subject:"sudo rm -rf build/",
            rules:["sudo * → 询问","默认策略 → 询问"],sessionAllowDescription:"相同的规则或文件/命令不再询问",
        });
        expect(panel.surfaces).toHaveLength(2);
        expect(panel).not.toHaveProperty("asks");
    });
    it("describes rule-scoped and exact-target session permission separately", () => {
        const scoped = renderPermissionPanel({ tool:"bash", subject:"synthetic",asks:[{surface:"delete",ruleText:"rule",matchedRule:{pattern:"fixture",action:"ask"}}]},"req","agent-42");
        const exact = renderPermissionPanel({ tool:"write",subject:"fixture.txt",asks:[{surface:"write",ruleText:"default"}]},"req","agent-42");
        expect(scoped.sessionAllowDescription).toBe("命中相同规则时不再询问");
        expect(exact.sessionAllowDescription).toBe("完全相同的文件/命令不再询问，其他仍会询问");
    });
    it("describes the opaque scopes without embedding decisions", () => {
        const panel = renderPermissionPanel({tool:"terminal",subject:"terminal input",asks:[{surface:"execute",ruleText:"default"}],opaque:"terminal-shell"},"req","agent-42");
        expect(panel.sessionAllowDescription).toContain("本会话");
        expect(panel.sessionAllowDescription).toContain("拒绝规则仍生效");
        expect(panel).not.toHaveProperty("decision");
    });
    it("preserves result messages and rule labels", () => {
        expect(RESULT_ALLOWED_ONCE).toContain("仅这一次");
        expect(RESULT_ALLOWED_SESSION).toContain("本会话");
        expect(RESULT_DENIED).toContain("已拒绝");
        expect(RESULT_STALE).toContain("失效");
        const rule={pattern:"fixture",action:"ask" as const};
        expect(buildRuleText(rule,"deny")).toBe("fixture → 询问");
        expect(buildRuleText(undefined,"ask")).toBe("默认策略 → 询问");
        expect(buildRuleText(undefined,"deny")).toBe("默认策略 → 拒绝");
        expect(buildRuleText(undefined,"allow")).toBe("默认策略 → 允许");
    });
});