import { describe, expect, it } from "vitest";
import {
    applyLiveRuntimePatch,
    emptyTraceHeaderMeta,
    extractInitialTabMeta,
    parseLegacyModelPair,
} from "@/extensions/acp-agents/ui-src/trace-header-meta.js";

describe("trace-header-meta", () => {
    it("parseLegacyModelPair：仅在无显式 thoughtLevel 且括号内为合法思考档位时拆分", () => {
        expect(parseLegacyModelPair("gemini-4-neon (high)", "", false)).toEqual({
            model: "gemini-4-neon",
            thoughtLevel: "high",
        });
        expect(parseLegacyModelPair("claude-opus (16k)", "", false)).toEqual({
            model: "claude-opus",
            thoughtLevel: "16k",
        });

        // 不误拆带括号的模型版本/特性名或空白括号
        for (const raw of [
            "gemini-2.5-pro (preview)",
            "gpt-4o (2024-08-06)",
            "claude-sonnet-4 (1M)",
            "Qwen 3 (32B)",
            "model ( )",
        ]) {
            expect(parseLegacyModelPair(raw, "", false), raw).toEqual({ model: raw, thoughtLevel: "" });
        }

        // 显式携带 thoughtLevel 键（包括空串）时不做旧格式拆分
        expect(parseLegacyModelPair("gemini-4-neon (high)", "", true)).toEqual({
            model: "gemini-4-neon (high)",
            thoughtLevel: "",
        });
    });

    it("extractInitialTabMeta：提取初始元信息并兼容旧版字符串", () => {
        expect(extractInitialTabMeta({ model: "gemini-4-neon (xhigh)", mode: "plan" })).toEqual({
            model: "gemini-4-neon",
            thoughtLevel: "xhigh",
            mode: "plan",
        });
        expect(extractInitialTabMeta({ model: "gemini-4-neon (high)", thoughtLevel: undefined, mode: "default" })).toEqual({
            model: "gemini-4-neon (high)",
            thoughtLevel: "",
            mode: "default",
        });
        expect(extractInitialTabMeta(undefined)).toEqual(emptyTraceHeaderMeta());
    });

    it("applyLiveRuntimePatch：更新/清空字段且绝不解析模型名括号", () => {
        const init = applyLiveRuntimePatch(emptyTraceHeaderMeta(), {
            model: " gemini-2.5-pro (preview) ",
            thoughtLevel: "high",
            mode: "accept-edits",
        });
        expect(init).toEqual({
            touched: true,
            next: {
                model: "gemini-2.5-pro (preview)",
                thoughtLevel: "high",
                mode: "accept-edits",
            },
        });

        // 显式 null 或空串清空对应字段；未出现的字段保留
        const cleared = applyLiveRuntimePatch(init.next, {
            thoughtLevel: null,
            mode: "",
        });
        expect(cleared).toEqual({
            touched: true,
            next: {
                model: "gemini-2.5-pro (preview)",
                thoughtLevel: "",
                mode: "",
            },
        });

        // 无相关键时 touched=false 且原值不变
        const untouched = applyLiveRuntimePatch(cleared.next, { status: "completed", done: true });
        expect(untouched.touched).toBe(false);
        expect(untouched.next).toEqual(cleared.next);
    });
});
