import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    compressImageForUpstream,
    configureJudgeImageUpstream,
    UPSTREAM_IMAGE_LIMITS,
} from "@/extensions/judge/image-upstream.js";

const INPUT = { data: "aGVsbG8=", mimeType: "image/png" };

describe("compressImageForUpstream", () => {
    const prepare = vi.fn();

    beforeEach(() => {
        prepare.mockReset();
        configureJudgeImageUpstream({
            getImagesProcessor: async () => ({ prepare }),
            warn: vi.fn(),
        });
    });

    it("缺省档 2000/2000/4.5MB 透传 prepare；base64 解码为独立 Uint8Array", async () => {
        prepare.mockResolvedValueOnce({
            data: "Y29tcHJlc3NlZA==",
            mimeType: "image/jpeg",
        });
        const result = await compressImageForUpstream(INPUT);
        expect(result).toEqual({ data: "Y29tcHJlc3NlZA==", mimeType: "image/jpeg" });
        const [bytes, mimeType, limits] = prepare.mock.calls[0];
        expect(bytes).toEqual(new Uint8Array(Buffer.from("aGVsbG8=", "base64")));
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(bytes.byteOffset).toBe(0);
        expect(mimeType).toBe("image/png");
        expect(limits).toEqual({ maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 });
        expect(UPSTREAM_IMAGE_LIMITS.maxWidth).toBe(2000);
        expect(UPSTREAM_IMAGE_LIMITS.maxBytes).toBe(4.5 * 1024 * 1024);
    });

    it("prepare 返回 undefined（解码失败）时原样回退", async () => {
        prepare.mockResolvedValueOnce(undefined);
        const result = await compressImageForUpstream(INPUT);
        expect(result).toEqual(INPUT);
    });

    it("prepare 抛错时原样回退（不劣化，不阻断 judge 主流程）", async () => {
        prepare.mockRejectedValueOnce(new Error("worker 起不来"));
        const result = await compressImageForUpstream(INPUT);
        expect(result).toEqual(INPUT);
    });

    it("自定义 limits 透传到 prepare", async () => {
        prepare.mockResolvedValueOnce({ data: "x", mimeType: "image/webp" });
        await compressImageForUpstream(INPUT, { maxWidth: 640, maxHeight: 480, maxBytes: 512 * 1024 });
        expect(prepare.mock.calls[0][2]).toEqual({ maxWidth: 640, maxHeight: 480, maxBytes: 512 * 1024 });
    });

    it("支持 Uint8Array 原始字节入参（跳过 base64 双重编解码），失败回退自动转 base64", async () => {
        const rawBytes = new Uint8Array(Buffer.from("aGVsbG8=", "base64"));
        prepare.mockResolvedValueOnce({ data: "Y29tcHJlc3NlZA==", mimeType: "image/jpeg" });
        const ok = await compressImageForUpstream({ data: rawBytes, mimeType: "image/png" });
        expect(ok).toEqual({ data: "Y29tcHJlc3NlZA==", mimeType: "image/jpeg" });
        expect(prepare.mock.calls[0][0]).toEqual(rawBytes);

        prepare.mockResolvedValueOnce(undefined);
        const fallback = await compressImageForUpstream({ data: rawBytes, mimeType: "image/png" });
        expect(fallback).toEqual({ data: "aGVsbG8=", mimeType: "image/png" });
    });
});
