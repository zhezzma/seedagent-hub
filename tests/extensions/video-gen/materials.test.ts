/**
 * 素材地址解析测试：/assets/... → data 树、工作区相对路径 → cwd、绝对路径直用；
 * 扩展名白名单 / 存在性 / 大小上限 / 越界拒绝。白名单与上限由调用方传入
 * （渠道参数化，用 MiniMax 的 MINIMAX_MATERIAL_LIMITS 作基准）。paths.root mock
 * 到 tmp 目录，logger mock（导入链 image-assets → session-data-cleanup → logger
 * 构造器会 mkdir paths.logsDir，照 image-gen view-image.test.ts 的写法）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// vi.mock 工厂被提升到文件最顶部，不能用尚未初始化的顶层变量。
// vi.hoisted 同步在提升阶段执行，保证 tempRoot 在 mock 工厂引用时已就绪。
const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "video-materials-test-"));
});

vi.mock("@/config/paths.js", () => ({
    paths: { root: tempRoot },
}));

vi.mock("@/utils/logger.js", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { resolveMaterial, type VideoMaterialMedia } from "@/extensions/video-gen/materials.js";
import { MINIMAX_MATERIAL_LIMITS } from "@/extensions/video-gen/providers/minimax.js";
import { resolve, sep } from "node:path";

const media: VideoMaterialMedia = {
    isUnreachableWindowsDrivePath: (p: string) => process.platform !== "win32" && /^[A-Za-z]:\\/.test(p),
    resolveImageUrlToPath: (url: string) => {
        const rel = url.replace(/^\/assets\//, "");
        const target = resolve(tempRoot, rel);
        if (target !== tempRoot && !target.startsWith(tempRoot + sep)) {
            throw new Error(`Path traversal rejected: ${url}`);
        }
        return target;
    },
};

/** 工作区 cwd（每次用例重建；相对路径按它解析） */
let cwd = "";

describe("video-gen materials", () => {
    beforeEach(() => {
        cwd = join(tempRoot, "workspace");
        mkdirSync(join(cwd, "clips"), { recursive: true });
    });

    afterEach(() => {
        for (const dir of ["extension-data", "workspace", "outside"]) {
            const p = join(tempRoot, dir);
            if (p.startsWith(tempRoot)) rmSync(p, { recursive: true, force: true });
        }
    });

    it("/assets/extension-data/video-gen/session/... 解析到 data 目录下文件（用户把之前生成的成片再当参考视频）", () => {
        const dataFile = join(tempRoot, "extension-data", "video-gen", "session", "sid", "video-a.mp4");
        mkdirSync(join(tempRoot, "extension-data", "video-gen", "session", "sid"), { recursive: true });
        writeFileSync(dataFile, "0123456789");

        const resolved = resolveMaterial(media, "/assets/extension-data/video-gen/session/sid/video-a.mp4", "video", cwd, MINIMAX_MATERIAL_LIMITS);
        expect(resolved.absPath).toBe(dataFile);
        expect(resolved.filename).toBe("video-a.mp4");
        expect(resolved.bytes).toBe(10);
    });

    it("工作区相对路径按 cwd 解析（客户端 @相对路径 语义）", () => {
        const file = join(cwd, "clips", "a.mp4");
        writeFileSync(file, "abc");

        const resolved = resolveMaterial(media, "clips/a.mp4", "video", cwd, MINIMAX_MATERIAL_LIMITS);
        expect(resolved.absPath).toBe(file);
        expect(resolved.filename).toBe("a.mp4");
    });

    it("绝对路径可用（与 view_image 同一信任模型；data 树外不设限）", () => {
        const outside = join(tempRoot, "outside", "ref.png");
        mkdirSync(join(tempRoot, "outside"), { recursive: true });
        writeFileSync(outside, "png");

        const resolved = resolveMaterial(media, outside, "image", cwd, MINIMAX_MATERIAL_LIMITS);
        expect(resolved.absPath).toBe(outside);
    });

    it("扩展名不在白名单报错（错误带原地址）", () => {
        const file = join(cwd, "clips", "a.avi");
        writeFileSync(file, "x");
        expect(() => resolveMaterial(media, file, "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow(/a\.avi/);
        // gif 不在图片白名单（MiniMax 视频生成素材不支持）
        expect(() => resolveMaterial(media, "clips/x.gif", "image", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow();
    });

    it("文件不存在报错（错误带原地址）", () => {
        expect(() => resolveMaterial(media, "/assets/extension-data/video-gen/session/sid/missing.mp4", "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow(/missing\.mp4/);
        expect(() => resolveMaterial(media, "clips/nope.mp4", "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow(/nope\.mp4/);
    });

    it("超过单文件上限报错（15MB+1 的 wav）", () => {
        const file = join(cwd, "clips", "big.wav");
        writeFileSync(file, "");
        truncateSync(file, MINIMAX_MATERIAL_LIMITS.audio.maxBytes + 1);
        expect(() => resolveMaterial(media, file, "audio", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow(/上限|过大|超过/);
    });

    it("/assets/../x.mp4 越界报错（resolveSafe 拒绝）", () => {
        expect(() => resolveMaterial(media, "/assets/../x.mp4", "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow();
    });

    it("空串报错", () => {
        expect(() => resolveMaterial(media, "", "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow();
        expect(() => resolveMaterial(media, "   ", "video", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow();
    });

    it("非 Windows 宿主传 Windows 盘符路径报明确错误", () => {
        if (process.platform === "win32") return;
        expect(() => resolveMaterial(media, "D:\\pics\\img.png", "image", cwd, MINIMAX_MATERIAL_LIMITS)).toThrow(/Windows/);
    });

    it("白名单与上限来自调用方传入的 limits（渠道参数化）", () => {
        const limits = { image: { exts: ["gif"], maxBytes: 10 } };
        writeFileSync(join(cwd, "a.gif"), "gif");          // 3 字节 ≤ 10
        expect(resolveMaterial(media, "a.gif", "image", cwd, limits).bytes).toBe(3);
        writeFileSync(join(cwd, "b.png"), "png");
        expect(() => resolveMaterial(media, "b.png", "image", cwd, limits)).toThrow(/仅支持 gif/);
    });

    it("limits 未声明的素材类别 = 该渠道不支持：报「不支持音频素材」（不抛 TypeError）", () => {
        const limits = { image: { exts: ["png"], maxBytes: 10 } };
        writeFileSync(join(cwd, "c.mp3"), "mp3");
        expect(() => resolveMaterial(media, "c.mp3", "audio", cwd, limits)).toThrow("当前视频提供商不支持音频素材（c.mp3）。");
    });
});
