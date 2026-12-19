/**
 * permission-gate 会话模式单元测试（Task 1）。
 *
 * 覆盖：applyMode 三档语义 + 单调性红线（模式只在 ask↔allow 间移动，
 * 永不触碰 deny——默认值与规则同理）+ 纯函数不改入参。
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, type AgentPolicy } from "@/extensions/permission-gate/policy.js";
import { PermissionModeDoc, applyMode } from "@/extensions/permission-gate/mode.js";

/** 手工策略：写面默认 deny（显式拒绝默认值）、删面含 deny 规则与 ask 规则。 */
const POLICY_WITH_DENY: AgentPolicy = {
    version: 1,
    surfaces: {
        read: { default: "allow", rules: [{ pattern: "*.env", action: "deny" }] },
        write: { default: "deny", rules: [{ pattern: "src/**", action: "allow" }] },
        delete: {
            default: "allow",
            rules: [
                { pattern: "tmp/*", action: "ask" },
                { pattern: "rm -rf *", action: "deny" },
            ],
        },
        execute: { default: "ask", rules: [] },
    },
};

describe("applyMode", () => {
    it("autonomous 恒等（= v1 基线行为，零回归）", () => {
        expect(applyMode(DEFAULT_POLICY, "autonomous")).toBe(DEFAULT_POLICY);
        expect(applyMode(POLICY_WITH_DENY, "autonomous")).toBe(POLICY_WITH_DENY);
    });

    it("careful：write/delete/execute 默认 allow → ask，read 不动", () => {
        const out = applyMode(DEFAULT_POLICY, "careful");
        expect(out.surfaces.write.default).toBe("ask");
        expect(out.surfaces.delete.default).toBe("ask");
        expect(out.surfaces.execute.default).toBe("ask");
        expect(out.surfaces.read.default).toBe("allow");
    });

    it("careful：显式配置为 deny 的默认值保持 deny（只收紧不放权）", () => {
        const out = applyMode(POLICY_WITH_DENY, "careful");
        expect(out.surfaces.write.default).toBe("deny");
        // 删面默认 allow → ask（收紧），规则原样
        expect(out.surfaces.delete.default).toBe("ask");
    });

    it("careful：规则原样（显式 allow 仍放行、deny 仍拒）", () => {
        const out = applyMode(POLICY_WITH_DENY, "careful");
        expect(out.surfaces.read.rules).toEqual([{ pattern: "*.env", action: "deny" }]);
        expect(out.surfaces.write.rules).toEqual([{ pattern: "src/**", action: "allow" }]);
        expect(out.surfaces.delete.rules).toEqual([
            { pattern: "tmp/*", action: "ask" },
            { pattern: "rm -rf *", action: "deny" },
        ]);
    });

    it("full：四面默认 ask → allow，deny 默认保持", () => {
        const out = applyMode(POLICY_WITH_DENY, "full");
        expect(out.surfaces.execute.default).toBe("allow"); // ask → allow
        expect(out.surfaces.delete.default).toBe("allow"); // allow → allow
        expect(out.surfaces.read.default).toBe("allow");
        expect(out.surfaces.write.default).toBe("deny"); // 显式 deny 不赦免
    });

    it("full：ask 规则视作 allow，deny 规则仍拒（硬底）", () => {
        const out = applyMode(DEFAULT_POLICY, "full");
        // DEFAULT_POLICY 删面预填的 ask 规则（sudo *）变 allow
        for (const rule of out.surfaces.delete.rules) {
            expect(rule.action).toBe("allow");
        }
        const out2 = applyMode(POLICY_WITH_DENY, "full");
        expect(out2.surfaces.delete.rules).toEqual([
            { pattern: "tmp/*", action: "allow" }, // ask → allow
            { pattern: "rm -rf *", action: "deny" }, // deny 保持
        ]);
        expect(out2.surfaces.read.rules).toEqual([{ pattern: "*.env", action: "deny" }]);
    });

    it("纯函数：不改入参（careful/full 双向深比较）", () => {
        const snapshot = JSON.stringify(POLICY_WITH_DENY);
        applyMode(POLICY_WITH_DENY, "careful");
        applyMode(POLICY_WITH_DENY, "full");
        expect(JSON.stringify(POLICY_WITH_DENY)).toBe(snapshot);
        // careful 产出是新对象，非入参别名
        const out = applyMode(POLICY_WITH_DENY, "careful");
        expect(out).not.toBe(POLICY_WITH_DENY);
        expect(out.surfaces.write).not.toBe(POLICY_WITH_DENY.surfaces.write);
    });
});

describe("PermissionModeDoc", () => {
    it("初始值为 autonomous，锚定会话根（fork: initial）", () => {
        expect(PermissionModeDoc.definition.initial()).toEqual({ mode: "autonomous" });
        expect(PermissionModeDoc.definition.kind).toBe("permission-gate.mode");
        expect(PermissionModeDoc.definition.fork).toBe("initial");
        expect(PermissionModeDoc.definition.scope).toBe("conversation");
    });
});
