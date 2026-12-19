import { describe, expect, it } from "vitest";
import { canonicalizeDeliveryTargets } from "@/extensions/scheduler/delivery-targets.js";

describe("canonicalizeDeliveryTargets 严格校验", () => {
    it("空数组归一为 [{ type: 'none' }]；合法目标去重、合并收件人并深拷贝", () => {
        expect(canonicalizeDeliveryTargets([])).toEqual([{ type: "none" }]);
        expect(canonicalizeDeliveryTargets([{ type: "none" }, { type: "none" }])).toEqual([{ type: "none" }]);
        expect(canonicalizeDeliveryTargets([{ type: "notification" }, { type: "notification" }])).toEqual([
            { type: "notification" },
        ]);

        const rawRecipients = [" a@x.com ", "b@x.com", "a@x.com", "   "];
        const result = canonicalizeDeliveryTargets([
            { type: "notification" },
            { type: "email", to: rawRecipients },
            { type: "email", to: ["b@x.com", "c@x.com"] },
        ]);
        expect(result).toEqual([
            { type: "notification" },
            { type: "email", to: ["a@x.com", "b@x.com", "c@x.com"] },
        ]);

        // 返回值为独立拷贝，外部修改原数组不影响结果
        rawRecipients.push("mutated@x.com");
        expect(result[1]).toEqual({ type: "email", to: ["a@x.com", "b@x.com", "c@x.com"] });
    });

    it("非数组或畸形条目直接 fail-fast 抛错", () => {
        for (const badPayload of [null, undefined, "notification", 42, { type: "notification" }]) {
            expect(() => canonicalizeDeliveryTargets(badPayload)).toThrow(/Invalid delivery targets payload/);
        }

        for (const badEntry of [[null], [undefined], ["notification"], [123], [{}]]) {
            expect(() => canonicalizeDeliveryTargets(badEntry)).toThrow(/Invalid delivery target entry/);
        }
    });

    it("未知类型与 none 混用直接 fail-fast 抛错", () => {
        expect(() => canonicalizeDeliveryTargets([{ type: "sms" }])).toThrow(/Unknown delivery target type/);
        expect(() => canonicalizeDeliveryTargets([{ type: "none" }, { type: "notification" }])).toThrow(/"none" must be exclusive/);
        expect(() => canonicalizeDeliveryTargets([{ type: "notification" }, { type: "none" }])).toThrow(/"none" must be exclusive/);
        expect(() => canonicalizeDeliveryTargets([{ type: "none" }, { type: "email", to: ["a@x.com"] }])).toThrow(/"none" must be exclusive/);
    });

    it("email 收件人缺失、非字符串或全空直接 fail-fast 抛错", () => {
        expect(() => canonicalizeDeliveryTargets([{ type: "email" }])).toThrow(/Invalid delivery target email recipients/);
        expect(() => canonicalizeDeliveryTargets([{ type: "email", to: "a@x.com" }])).toThrow(/Invalid delivery target email recipients/);
        expect(() => canonicalizeDeliveryTargets([{ type: "email", to: [123] }])).toThrow(/Invalid delivery target email recipient/);
        expect(() => canonicalizeDeliveryTargets([{ type: "email", to: [] }])).toThrow(/cannot be empty/);
        expect(() => canonicalizeDeliveryTargets([{ type: "email", to: ["  ", ""] }])).toThrow(/cannot be empty/);
    });
});
