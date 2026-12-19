import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "wechat-delivery-image-test-"));
});

import { decodeSessionId } from "@seedagent/sdk";
import { setWechatContext } from "@/extensions/channel-wechat/ctx.js";
import { resolveSessionImageForDelivery } from "@/extensions/channel-wechat/image-reply.js";

const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
};

function sessionImageDir(sessionId: string): string {
    const parsed = decodeSessionId(sessionId);
    const agentId = parsed?.agentId ?? sessionId;
    return join(tempRoot, "agents", agentId, "sessions", sessionId, "image");
}

setWechatContext({
    paths: {
        sessionMediaDir: (sid: string, _kind: string) => sessionImageDir(sid),
    },
    host: {
        media: {
            maxImageBytes: IMAGE_MAX_BYTES,
            imageMimeFromPath: (p: string) => {
                const lower = p.toLowerCase();
                for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
                    if (lower.endsWith(ext)) return mime;
                }
                return undefined;
            },
            resolveImageUrlToPath: (u: string) =>
                u.startsWith("/assets/") ? join(tempRoot, u.slice("/assets/".length)) : u,
        },
    },
} as any);

describe("resolveSessionImageForDelivery", () => {
    afterEach(() => {
        const agentsDir = join(tempRoot, "agents");
        if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true });
    });

    it("只接受当前 session 目录内的白名单图片", () => {
        const dir = sessionImageDir("sid-safe-1");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "image.png");
        writeFileSync(file, "png");

        expect(resolveSessionImageForDelivery(
            "/assets/agents/sid-safe/sessions/sid-safe-1/image/image.png",
            "sid-safe-1",
        )).toEqual({ filePath: file, mimeType: "image/png" });
    });

    it("拒绝非图片和其他 session 的文件", () => {
        const ownDir = sessionImageDir("sid-own-1");
        const otherDir = sessionImageDir("sid-other-1");
        mkdirSync(ownDir, { recursive: true });
        mkdirSync(otherDir, { recursive: true });
        writeFileSync(join(ownDir, "secret.json"), "secret");
        writeFileSync(join(otherDir, "image.png"), "png");

        expect(resolveSessionImageForDelivery(
            "/assets/agents/sid-own/sessions/sid-own-1/image/secret.json",
            "sid-own-1",
        )).toBeNull();
        expect(resolveSessionImageForDelivery(
            "/assets/agents/sid-other/sessions/sid-other-1/image/image.png",
            "sid-own-1",
        )).toBeNull();
    });

    it("5MB 图（原 FILE_MAX_BYTES 闸）可外发，超过 IMAGE_MAX_BYTES 才拒绝", () => {
        const dir = sessionImageDir("sid-large-1");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "large.png");
        writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1));
        expect(resolveSessionImageForDelivery(
            "/assets/agents/sid-large/sessions/sid-large-1/image/large.png",
            "sid-large-1",
        )).not.toBeNull();

        const huge = join(dir, "huge.png");
        writeFileSync(huge, Buffer.alloc(IMAGE_MAX_BYTES + 1));
        expect(resolveSessionImageForDelivery(
            "/assets/agents/sid-large/sessions/sid-large-1/image/huge.png",
            "sid-large-1",
        )).toBeNull();
    });

    it("绝对路径指向 session 目录之外仍被拒绝（外发安全不受放宽影响）", () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const outsideDir = join(tmpdir(), `wechat-delivery-outside-${randomUUID().slice(0, 8)}`);
        mkdirSync(outsideDir, { recursive: true });
        const abs = join(outsideDir, "outside.png");
        writeFileSync(abs, Buffer.from(pngBase64, "base64"));
        try {
            expect(resolveSessionImageForDelivery(abs, "sid-safe-1")).toBeNull();
        } finally {
            rmSync(outsideDir, { recursive: true, force: true });
        }
    });
});
