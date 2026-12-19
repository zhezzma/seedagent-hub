// scheduler ui-src cron-utils 行为基线（对应 e591565^ 删除的 cron-form-validation/
// delivery-targets/delivery-targets-editor-state/cron-execution-target/
// cron-session-select 客户端测试中迁移至 ui-src 的纯函数逻辑）。
import { describe, expect, it } from "vitest";
import {
    buildDeliveryEmission,
    formatSessionCandidateDisplay,
    mergeExecutionTargetCandidates,
    parseEmailRecipients,
    sanitizeDeliveryTargets,
    stringifyEmailRecipients,
    summarizeDeliveryTargets,
    summarizeExecutionTarget,
    validateCronForm,
    validateDeliveryTargets,
    type CronFormState,
    type SessionSearchCandidate,
} from "../../../src/extensions/scheduler/ui-src/cron-utils";

const form = (over: Partial<CronFormState>): CronFormState => ({
    name: "任务",
    description: "",
    executionTarget: { type: "newSession", agentId: "agent-1" },
    enabled: true,
    scheduleKind: "at",
    scheduleAt: "2030-01-01T00:00:00Z",
    cronExpr: "",
    cronTz: "",
    everyAmount: "",
    everyUnit: "minutes",
    payloadText: "hi",
    deliveryTargets: [],
    ...over,
});

describe("收件人解析", () => {
    it("逗号/换行分隔 + 去重去空（大小写保留）", () => {
        expect(parseEmailRecipients("a@x.com, b@y.com\nA@X.COM")).toEqual(["a@x.com", "b@y.com", "A@X.COM"]);
        expect(parseEmailRecipients("a@x.com, a@x.com")).toEqual(["a@x.com"]);
        expect(parseEmailRecipients("  ")).toEqual([]);
        expect(stringifyEmailRecipients(["a@x.com", "", "b@y.com"])).toBe("a@x.com\nb@y.com");
    });
});

describe("投递目标", () => {
    it("sanitize：none/notification 去重，email 合并收件人去重", () => {
        expect(sanitizeDeliveryTargets([
            { type: "none" },
            { type: "none" },
            { type: "notification" },
            { type: "email", to: ["a@x.com", "a@x.com", "b@y.com"] },
        ])).toEqual([
            { type: "none" },
            { type: "notification" },
            { type: "email", to: ["a@x.com", "b@y.com"] },
        ]);
        // 全部无效 → 空
        expect(sanitizeDeliveryTargets([{ type: "email", to: [] }])).toEqual([]);
    });

    it("validate：none 与其他目标互斥、email 至少一人、格式校验", () => {
        expect(validateDeliveryTargets([{ type: "none" }, { type: "notification" }], "en")).toHaveLength(1);
        expect(validateDeliveryTargets([{ type: "email", to: [] }], "en")).toContainEqual(
            "Email delivery requires at least one recipient",
        );
        expect(validateDeliveryTargets([{ type: "email", to: ["bad-email"] }], "en")[0]).toContain("bad-email");
        expect(validateDeliveryTargets([{ type: "notification" }], "zh")).toEqual([]);
    });

    it("summarize：空/无效/组合", () => {
        expect(summarizeDeliveryTargets([], "zh")).toBe("不投递");
        expect(summarizeDeliveryTargets([{ type: "email", to: [] }], "zh")).toBe("投递配置无效");
        expect(summarizeDeliveryTargets([{ type: "notification" }, { type: "email", to: ["a@x.com"] }], "zh"))
            .toBe("系统通知 + 邮件 (a@x.com)");
    });

    it("buildDeliveryEmission：单独 none 归一为空数组", () => {
        const only = buildDeliveryEmission([{ type: "none" }], "en");
        expect(only.modelValue).toEqual([]);
        expect(only.validation.valid).toBe(true);
        const mixed = buildDeliveryEmission([{ type: "none" }, { type: "notification" }], "en");
        expect(mixed.validation.valid).toBe(false);
        expect(mixed.modelValue).toHaveLength(2);
    });
});

describe("validateCronForm", () => {
    it("合法表单零错误", () => {
        expect(validateCronForm(form({}), true, true, "en")).toEqual([]);
    });

    it("名称/Agent/会话 必填分支", () => {
        const errs = validateCronForm(form({ name: " " }), true, true, "en");
        expect(errs).toContainEqual("Name is required");
        expect(validateCronForm(
            form({ executionTarget: { type: "newSession", agentId: "" } }),
            true, true, "en",
        )).toContainEqual("Agent is required");
        expect(validateCronForm(
            form({ executionTarget: { type: "existingSession", sessionId: " " } }),
            true, true, "en",
        )).toContainEqual("Session ID is required");
        expect(validateCronForm(
            form({ executionTarget: { type: "existingSession", sessionId: "abc" } }),
            true, false, "en",
        )).toContainEqual("Session ID is invalid");
    });

    it("三种调度各自的必填分支", () => {
        expect(validateCronForm(form({ scheduleKind: "cron", cronExpr: "" }), true, true, "en"))
            .toContainEqual("Cron expression is required");
        expect(validateCronForm(form({ scheduleKind: "every", everyAmount: "", everyUnit: "" }), true, true, "en"))
            .toContainEqual("Interval details required");
        expect(validateCronForm(form({ scheduleKind: "at", scheduleAt: "" }), true, true, "en"))
            .toContainEqual("Schedule time is required");
    });

    it("投递无效透传错误", () => {
        expect(validateCronForm(form({}), false, true, "en")).toContainEqual("Delivery targets are invalid");
    });
});

describe("执行目标与会话候选", () => {
    it("summarizeExecutionTarget：新建/复用两形态", () => {
        expect(summarizeExecutionTarget({ type: "newSession", agentId: "a1" }, "Coder"))
            .toEqual({ mode: "newSession", primaryText: "Coder" });
        expect(summarizeExecutionTarget({ type: "existingSession", sessionId: "s1", sessionName: "会话" }))
            .toEqual({ mode: "existingSession", primaryText: "会话", fallbackId: "s1" });
    });

    it("formatSessionCandidateDisplay：有名拼 name / id，无名裸 id", () => {
        expect(formatSessionCandidateDisplay({ id: "s1", name: " 会话 " })).toBe("会话 / s1");
        expect(formatSessionCandidateDisplay({ id: "s1" })).toBe("s1");
        expect(formatSessionCandidateDisplay(null)).toBe("");
        expect(formatSessionCandidateDisplay({ id: "" })).toBe("");
    });

    it("mergeExecutionTargetCandidates：按 id 去重合并、task 类目保留、query 前缀排序、limit", () => {
        const cached: SessionSearchCandidate[] = [
            { id: "s1", name: "Old", modified: "2030-01-01T00:00:00Z", agentId: "a1", agentName: "A1" },
            { id: "task-1", sessionCategory: "task", modified: "2030-01-02T00:00:00Z" },
            { id: "s3", name: "zzz", modified: "2030-01-03T00:00:00Z" },
        ];
        const remote: SessionSearchCandidate[] = [
            { id: "s1", name: "New", modified: "2030-01-04T00:00:00Z", agentId: "a2", agentName: "A2" },
        ];
        const merged = mergeExecutionTargetCandidates(cached, remote, "", 10);
        expect(merged).toHaveLength(3);
        // remote 更新 → name/agent 随新 modified
        const s1 = merged.find((c) => c.id === "s1")!;
        expect(s1.name).toBe("New");
        expect(s1.agentId).toBe("a2");
        // task 类目不被 default 覆盖
        const task = merged.find((c) => c.id === "task-1")!;
        expect(task.sessionCategory).toBe("task");
        // 无 query 时按 modified 降序
        expect(merged[0]?.id).toBe("s1");

        // query 过滤 + 4 档排序：id 前缀 > name 前缀 > id 包含 > name 包含
        const q = mergeExecutionTargetCandidates(cached, [], "s", 10);
        expect(q.every((c) => c.id.toLowerCase().includes("s") || (c.name ?? "").toLowerCase().includes("s"))).toBe(true);
        // 构造四档各一：id 前缀(sid1)、name 前缀(xses2/session-two)、id 包含(xsid3)、仅 name 包含(xid4/class)
        const rankFixtures: SessionSearchCandidate[] = [
            { id: "xsid3", name: "other3", modified: "2030-01-05T00:00:00Z" },
            { id: "sid1", name: "other", modified: "2030-01-01T00:00:00Z" },
            { id: "xid4", name: "class", modified: "2030-01-02T00:00:00Z" },
            { id: "xses2", name: "session-two", modified: "2030-01-03T00:00:00Z" },
        ];
        const ranked = mergeExecutionTargetCandidates(rankFixtures, [], "s", 10).map((c) => c.id);
        expect(ranked).toEqual(["sid1", "xses2", "xsid3", "xid4"]);
        expect(mergeExecutionTargetCandidates(cached, [], "zzz", 10).map((c) => c.id)).toEqual(["s3"]);
        // limit 截断
        expect(mergeExecutionTargetCandidates(cached, [], "", 2)).toHaveLength(2);
    });
});
