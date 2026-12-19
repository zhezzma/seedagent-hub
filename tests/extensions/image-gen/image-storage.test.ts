import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { saveSessionImage, filePathToUrl } from "@/extensions/image-gen/image-storage.js";
import { initImageGenTestContext } from "./setup-ctx.js";

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
let tempRoot = "";

describe("image-storage", () => {
    beforeEach(() => {
        const ctx = initImageGenTestContext({
            media: { maxImageBytes: IMAGE_MAX_BYTES },
        });
        tempRoot = ctx.paths.executionCwd();
        ctx.paths.sessionMediaDir = (sid: string, kind = "image") => {
            const agentId = sid.includes("-") ? sid.slice(0, sid.lastIndexOf("-")) : sid;
            return join(tempRoot, "agents", agentId, "sessions", sid, kind);
        };
        ctx.paths.assetUrl = (filePath: string) => {
            const rel = filePath.slice(tempRoot.length).replace(/\\/g, "/");
            return `/assets${rel.startsWith("/") ? rel : `/${rel}`}`;
        };
    });

    afterEach(() => {
        if (tempRoot && existsSync(tempRoot)) {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    describe("saveSessionImage", () => {
        it("存盘并返回 absPath 和 /assets url", async () => {
            // 1x1 png
            const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
            const result = await saveSessionImage(pngBase64, "image/png", "sid-1");

            expect(existsSync(result.absPath)).toBe(true);
            expect(result.url).toMatch(/^\/assets\/agents\/sid\/sessions\/sid-1\/image\/image-.*\.png$/);
            expect(result.absPath).toContain(join("agents", "sid", "sessions", "sid-1", "image"));
        });

        it("超过 maxImageBytes 拒绝落盘（b64_json 路径与 URL 下载同闸）", async () => {
            const hugeBase64 = Buffer.alloc(IMAGE_MAX_BYTES + 1).toString("base64");
            await expect(saveSessionImage(hugeBase64, "image/png", "sid-save-huge-1")).rejects.toThrow(/图片过大/);
            const dir = join(tempRoot, "agents", "sid-save-huge", "sessions", "sid-save-huge-1", "image");
            if (existsSync(dir)) {
                expect(readdirSync(dir).filter((n) => n.endsWith(".png"))).toHaveLength(0);
            }
        });

        it("根据 mimeType 选择扩展名", async () => {
            const jpegBase64 = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==";
            const result = await saveSessionImage(jpegBase64, "image/jpeg", "sid-jpg-1");
            expect(result.url).toMatch(/\.jpg$/);
        });
    });

    describe("filePathToUrl", () => {
        it("磁盘路径转 /assets url", () => {
            const abs = join(tempRoot, "agents", "x", "sessions", "x-1", "image", "img.png");
            const url = filePathToUrl(abs);
            expect(url).toBe("/assets/agents/x/sessions/x-1/image/img.png");
        });
    });
});
