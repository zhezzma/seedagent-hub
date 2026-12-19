/**
 * video-gen 渠道注册表测试：注册序、按 id 命中、注册不变量（id 唯一 / 模型名
 * 跨渠道唯一——工具按 model 反查渠道的前提 / 声明的素材规格非空）。
 */

import { describe, expect, it } from "vitest";

import { findVideoProvider, getVideoProviders } from "@/extensions/video-gen/providers/index.js";
import { minimaxProvider } from "@/extensions/video-gen/providers/minimax.js";

describe("video-gen 渠道注册表", () => {
    it("注册表：当前只有 minimax，findVideoProvider 按 id 命中、未知 id 为 undefined", () => {
        expect(getVideoProviders().map((p) => p.id)).toEqual(["minimax"]);
        expect(findVideoProvider("minimax")).toBe(minimaxProvider);
        expect(findVideoProvider("ghost")).toBeUndefined();
    });

    it("不变量：渠道 id 唯一、模型名跨渠道唯一（按 model 反查渠道的前提）", () => {
        const ids = getVideoProviders().map((p) => p.id);
        expect(new Set(ids).size).toBe(ids.length);
        // 渠道 id 进成片文件名 video-<id>-<taskId> 与 requestId：只允许 [a-z0-9]+，不含连字符保证拆分无歧义
        for (const id of ids) expect(id).toMatch(/^[a-z0-9]+$/);
        const models = getVideoProviders().flatMap((p) => [...p.models]);
        expect(new Set(models).size).toBe(models.length);
    });

    it("不变量：materialLimits 声明的类别白名单非空、上限为正（不支持的类别应不声明，而非写空白名单）", () => {
        for (const p of getVideoProviders()) {
            for (const [kind, limit] of Object.entries(p.materialLimits)) {
                // 契约未开 exactOptionalPropertyTypes，{ video: undefined } 能过类型检查：先断言存在，失败给可读信息而非 TypeError
                expect(limit, `${p.id}.${kind}`).toBeDefined();
                expect(limit?.exts.length, `${p.id}.${kind}`).toBeGreaterThan(0);
                expect(limit?.maxBytes, `${p.id}.${kind}`).toBeGreaterThan(0);
            }
        }
    });

    it("minimax 声明 image / video / audio 三类素材", () => {
        expect(Object.keys(minimaxProvider.materialLimits).sort()).toEqual(["audio", "image", "video"]);
    });
});
