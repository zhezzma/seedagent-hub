/**
 * permission-gate policy 单元测试（Task 1）。
 *
 * 覆盖：DEFAULT_POLICY 预填钉住、glob 匹配语义（不锚定/大小写/斜杠归一）、
 * 主体归一化、批准键推导、消毒容错。
 */
import { describe, expect, it } from "vitest";
import {
    ACTION_LABELS,
    DEFAULT_POLICY,
    SURFACES,
    SURFACE_LABELS,
    approvalKeyFor,
    isPermissionAction,
    normalizeSubject,
    ruleMatches,
    sanitizePolicy,
    type AgentPolicy,
    type PermissionRule,
} from "@/extensions/permission-gate/policy.js";

describe("DEFAULT_POLICY", () => {
    it("版本为 1，四面齐全", () => {
        expect(DEFAULT_POLICY.version).toBe(1);
        expect(Object.keys(DEFAULT_POLICY.surfaces).sort()).toEqual(["delete", "execute", "read", "write"]);
    });

    it("读/写/执行面默认放行、无规则", () => {
        for (const surface of ["read", "write", "execute"] as const) {
            expect(DEFAULT_POLICY.surfaces[surface]).toEqual({ default: "allow", rules: [] });
        }
    });

    it("删面仅预填 sudo 一条（2026-10-20 拍板：递归删等不再默认拦截，可在面板自配）", () => {
        expect(DEFAULT_POLICY.surfaces.delete.default).toBe("allow");
        expect(DEFAULT_POLICY.surfaces.delete.rules).toEqual([{ pattern: "sudo *", action: "ask" }] satisfies PermissionRule[]);
    });
});

describe("ruleMatches", () => {
    it("rm -rf * 匹配直接与带前缀的递归删除命令（不锚定）", () => {
        const rule: PermissionRule = { pattern: "rm -rf *", action: "ask" };
        expect(ruleMatches(rule, "rm -rf build/")).toBe(true);
        expect(ruleMatches(rule, "sudo rm -rf /tmp/x")).toBe(true);
        expect(ruleMatches(rule, "cd build && rm -rf .")).toBe(true);
        expect(ruleMatches(rule, "rm build/")).toBe(false);
        expect(ruleMatches(rule, "rm -i file")).toBe(false);
    });

    it("sudo * 匹配任意带参数的 sudo 命令（需 sudo + 空格 + 参数）", () => {
        expect(ruleMatches({ pattern: "sudo *", action: "ask" }, "sudo apt install x")).toBe(true);
        expect(ruleMatches({ pattern: "sudo *", action: "ask" }, "echo sudo rm x")).toBe(true); // 不锚定：包含即命中
        expect(ruleMatches({ pattern: "sudo *", action: "ask" }, "echo sudo")).toBe(false); // 无参不命中
        expect(ruleMatches({ pattern: "sudo *", action: "ask" }, "ls -la")).toBe(false);
    });

    it("路径模式跨分隔符与大小写（Windows 归一）", () => {
        const rule: PermissionRule = { pattern: "*.env", action: "ask" };
        expect(ruleMatches(rule, "app/.env")).toBe(true);
        expect(ruleMatches(rule, "D:\\Work\\.env")).toBe(true);
        expect(ruleMatches({ pattern: "D:\\Work\\*", action: "ask" }, "d:/work/a.ts")).toBe(true);
        expect(ruleMatches({ pattern: "secrets/*", action: "deny" }, "secrets/key.pem")).toBe(true);
    });

    it("大小写不敏感（模式与主体两侧）", () => {
        expect(ruleMatches({ pattern: "RM -RF *", action: "ask" }, "rm -rf x")).toBe(true);
        expect(ruleMatches({ pattern: "rm -rf *", action: "ask" }, "RM -RF X")).toBe(true);
    });

    it("regex 特殊字符按字面匹配不炸（. 是字面字符，仅 * 通配）", () => {
        expect(ruleMatches({ pattern: "a.b*c(d)", action: "ask" }, "xa.bybc(d)")).toBe(true);
        expect(ruleMatches({ pattern: "a.b*c(d)", action: "ask" }, "aXbXcXdX")).toBe(false);
        expect(ruleMatches({ pattern: "*", action: "deny" }, "anything")).toBe(true);
        expect(ruleMatches({ pattern: "", action: "deny" }, "anything")).toBe(true); // 空模式 = 含含匹配一切
    });

    it("* 可跨一切字符；无参命令不命中（需尾随空格）", () => {
        expect(ruleMatches({ pattern: "rm -r *", action: "ask" }, "rm -r build")).toBe(true);
        expect(ruleMatches({ pattern: "rm -r *", action: "ask" }, "rm -r")).toBe(false);
        expect(ruleMatches({ pattern: "rm -rf *", action: "ask" }, "rm -rf build")).toBe(true);
        expect(ruleMatches({ pattern: "rm -r *", action: "ask" }, "rm -rf build")).toBe(false); // -rf 是 rm -rf * 的职责
    });

    it("ReDoS 回归：50KB 字符串配 *a*a*a*a*a*a*a*b 在 <50ms 内返回 false", () => {
        const subject = "a".repeat(50_000);
        const rule: PermissionRule = { pattern: "*a*a*a*a*a*a*a*b", action: "deny" };
        const started = performance.now();
        const matched = ruleMatches(rule, subject);
        const elapsed = performance.now() - started;
        expect(matched).toBe(false);
        expect(elapsed).toBeLessThan(50);
    });
});

describe("normalizeSubject / approvalKeyFor", () => {
    it("归一化：小写 + 反斜杠转斜杠 + 去尾斜杠", () => {
        expect(normalizeSubject("D:\\Work\\A\\")).toBe("d:/work/a");
        expect(normalizeSubject("readme.MD")).toBe("readme.md");
        expect(normalizeSubject("a//b")).toBe("a//b"); // 只去尾斜杠，不折叠重复
    });

    it("批准键：命中规则用规则 pattern 小写；走默认用归一化主体", () => {
        expect(approvalKeyFor("delete", { pattern: "rm -RF *", action: "ask" }, "rm -rf x")).toBe("delete:rm -rf *");
        expect(approvalKeyFor("read", undefined, "D:\\A.TS\\")).toBe("read:d:/a.ts");
        expect(approvalKeyFor("execute", undefined, "NPM Install")).toBe("execute:npm install");
    });
});

describe("sanitizePolicy", () => {
    it("垃圾输入回退 DEFAULT_POLICY 深拷贝", () => {
        for (const garbage of [null, undefined, 42, "x", [], true]) {
            expect(sanitizePolicy(garbage)).toEqual(DEFAULT_POLICY);
        }
        const copy = sanitizePolicy(null);
        expect(copy).not.toBe(DEFAULT_POLICY);
        expect(copy.surfaces).not.toBe(DEFAULT_POLICY.surfaces);
    });

    it("非法或缺失 default 保守回退 ask（防 fail-open）、非法规则行被丢弃、截断 100 条", () => {
        const rules = Array.from({ length: 105 }, (_, i) => ({ pattern: `p${i} *`, action: "ask" as const }));
        const raw = {
            version: 1,
            surfaces: {
                read: { default: "maybe", rules: [{ pattern: "ok *", action: "deny" }, { pattern: "", action: "ask" }, { pattern: "bad *", action: "yolo" }, { pattern: 3, action: "ask" }] },
                write: { default: "ask" },
                delete: { default: "deny", rules },
                execute: {},
            },
            extra: "unknown-field",
        };
        const out = sanitizePolicy(raw);
        expect(out.surfaces.read.default).toBe("ask");
        expect(out.surfaces.read.rules).toEqual([{ pattern: "ok *", action: "deny" }]);
        expect(out.surfaces.write.default).toBe("ask");
        expect(out.surfaces.delete.default).toBe("deny");
        expect(out.surfaces.delete.rules).toHaveLength(100);
        expect(out.surfaces.delete.rules[99]).toEqual({ pattern: "p99 *", action: "ask" });
        expect(out.surfaces.execute.default).toBe("ask");
        expect(out).not.toHaveProperty("extra");
    });

    it("损坏对象缺 surfaces 或缺 delete 面时以 DEFAULT_POLICY 为基线，保留 sudo * 预填规则（F-01）", () => {
        expect(sanitizePolicy({})).toEqual(DEFAULT_POLICY);
        const partial = sanitizePolicy({ version: 1, surfaces: { read: { default: "deny", rules: [] } } });
        expect(partial.surfaces.read.default).toBe("deny");
        expect(partial.surfaces.delete).toEqual(DEFAULT_POLICY.surfaces.delete);
        expect(partial.surfaces.delete.rules).toEqual([{ pattern: "sudo *", action: "ask" }]);
    });

    it("合法策略原样保留（含预填规则）", () => {
        const policy: AgentPolicy = {
            version: 1,
            surfaces: {
                read: { default: "deny", rules: [{ pattern: "*.pem", action: "allow" }] },
                write: { default: "ask", rules: [] },
                delete: { default: "allow", rules: DEFAULT_POLICY.surfaces.delete.rules.map(r => ({ ...r })) },
                execute: { default: "allow", rules: [] },
            },
        };
        expect(sanitizePolicy(policy)).toEqual(policy);
    });
});

describe("标签与守卫", () => {
    it("四面/三态标签齐全且序固定", () => {
        expect(SURFACES).toEqual(["read", "write", "delete", "execute"]);
        expect(SURFACE_LABELS).toEqual({ read: "读", write: "写", delete: "删", execute: "执行" });
        expect(ACTION_LABELS).toEqual({ allow: "允许", ask: "询问", deny: "拒绝" });
    });

    it("类型守卫", () => {
        for (const a of ["allow", "ask", "deny"]) expect(isPermissionAction(a)).toBe(true);
        expect(isPermissionAction("yolo")).toBe(false);
    });
});
