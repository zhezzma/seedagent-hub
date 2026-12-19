import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const readFileSyncSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
            readFileSyncSpy(...args);
            return actual.readFileSync(...args);
        },
    };
});

const readFileAsyncSpy = vi.hoisted(() => vi.fn());
const statAsyncSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...actual,
        readFile: (...args: Parameters<typeof actual.readFile>) => {
            readFileAsyncSpy(...args);
            return actual.readFile(...args);
        },
        stat: (...args: Parameters<typeof actual.stat>) => {
            statAsyncSpy(...args);
            return actual.stat(...args);
        },
    };
});

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "ctx-builder-test-"));
});

const resolveAsset = (url: string): string | undefined => {
    if (!url.startsWith("/assets/")) return undefined;
    return join(tempRoot, url.slice("/assets/".length));
};

// 压缩层 mock：透传为默认；compressContextImages 用例内按需覆写
vi.mock("@/extensions/image-gen/image-compress.js", () => ({
    compressForUpstream: vi.fn(async (image: { data: string; mimeType: string }) => image),
    getAgentImageCompressionConfig: vi.fn(() => undefined),
}));

import { appendInputImages, buildContextMessages, compressContextImages, type ChatMessage } from "@/extensions/image-gen/context-builder.js";
import { compressForUpstream } from "@/extensions/image-gen/image-compress.js";
import { initImageGenTestContext } from "./setup-ctx.js";

function makeUrlImageBranch(url: string, mimeType = "image/png") {
    return [
        {
            kind: "pi.user",
            model: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "之前上传的图片" },
                        { type: "image", url, mimeType },
                    ],
                    timestamp: Date.now(),
                },
            ],
        },
        {
            kind: "pi.user",
            model: [{ role: "user", content: "把这个图改一下", timestamp: Date.now() }],
        },
    ];
}

describe("context-builder url image blocks", () => {
    beforeEach(() => {
        initImageGenTestContext({
            dataRoot: tempRoot,
            media: {
                statImageAsync: async (url: string) => {
                    const p = resolveAsset(url);
                    if (!p) return null;
                    try {
                        const s = await stat(p);
                        return { size: s.size, absPath: p };
                    } catch {
                        return null;
                    }
                },
                readImageToBase64Async: async (url: string) => {
                    const p = resolveAsset(url);
                    if (!p) return undefined;
                    try {
                        return (await readFile(p)).toString("base64");
                    } catch {
                        return undefined;
                    }
                },
            },
        });
    });

    afterEach(() => {
        readFileSyncSpy.mockClear();
        readFileAsyncSpy.mockClear();
        statAsyncSpy.mockClear();
        const imagesDir = join(tempRoot, "images");
        if (existsSync(imagesDir)) rmSync(imagesDir, { recursive: true, force: true });
    });

    it("url image 块被识别并读回 base64 转 data URI", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "test-sid");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        const url = "/assets/images/session/test-sid/test.png";
        const branch = makeUrlImageBranch(url);

        const messages = await buildContextMessages(branch, 1);
        const allParts = messages.flatMap((m: any) =>
            Array.isArray(m.content) ? m.content : [],
        );
        const imageParts = allParts.filter((p: any) => p.type === "image_url");
        expect(imageParts.length).toBeGreaterThan(0);
        expect(imageParts[0].image_url.url).toMatch(/^data:image\/png;base64,/);
    });

    it("硬切：无 url 的历史 base64 image 块不再进入改图上下文", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const branch = [
            {
                kind: "pi.user",
                model: [
                    {
                        role: "user",
                        content: [
                            { type: "image", data: pngBase64, mimeType: "image/png" },
                        ],
                        timestamp: Date.now(),
                    },
                ],
            },
            {
                kind: "pi.user",
                model: [{ role: "user", content: "改一下", timestamp: Date.now() }],
            },
        ];

        const messages = await buildContextMessages(branch, 1);
        expect(messages).toEqual([]);
    });

    it("延迟异步读盘：出窗历史 url 图不触发读盘，仅存活窗口内 url 图走异步 readFile 且不触发 readFileSync", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-lazy");
        mkdirSync(dir, { recursive: true });
        const outOfWindowTextImg = join(dir, "old-with-text.png");
        const outOfWindowPureImg = join(dir, "old-pure-img.png");
        const inWindowImg = join(dir, "recent.png");
        writeFileSync(outOfWindowTextImg, Buffer.from(pngBase64, "base64"));
        writeFileSync(outOfWindowPureImg, Buffer.from(pngBase64, "base64"));
        writeFileSync(inWindowImg, Buffer.from(pngBase64, "base64"));

        const branch = [
            // 第 1 轮（出窗）：文字 + url 图
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "text", text: "第一轮带图" },
                        { type: "image", url: "/assets/images/session/sid-lazy/old-with-text.png", mimeType: "image/png" },
                    ],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "收到第一轮" }] },
            // 第 2 轮（出窗）：无文本纯 url 图
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "image", url: "/assets/images/session/sid-lazy/old-pure-img.png", mimeType: "image/png" },
                    ],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "收到第二轮" }] },
            // 第 3 轮（存活窗口内，contextTurns=1）：文字 + url 图
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "text", text: "最新一轮" },
                        { type: "image", url: "/assets/images/session/sid-lazy/recent.png", mimeType: "image/png" },
                    ],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "收到最新一轮" }] },
            // 触发消息（纯文本，尾部剥离）
            { kind: "pi.user", model: [{ role: "user", content: "把它改成蓝色" }] },
        ];

        readFileSyncSpy.mockClear();
        readFileAsyncSpy.mockClear();
        statAsyncSpy.mockClear();
        const messages = await buildContextMessages(branch, 1);

        // 全程零同步读盘；仅异步读了存活窗口内的 recent.png，出窗两张历史图均未触发读盘，
        // 且尾向倒扫早停保证出窗的纯图消息（old-pure-img.png）连 stat 也不触发
        expect(readFileSyncSpy).not.toHaveBeenCalled();
        const readPaths = readFileAsyncSpy.mock.calls.map(([p]) => String(p));
        expect(readPaths).toEqual([inWindowImg]);
        expect(readPaths).not.toContain(outOfWindowTextImg);
        expect(readPaths).not.toContain(outOfWindowPureImg);
        const statPaths = statAsyncSpy.mock.calls.map(([p]) => String(p));
        expect(statPaths).not.toContain(outOfWindowPureImg);

        // 存活窗口返回完整内容（recent.png 转 data URI）
        expect(messages).toHaveLength(2);
        const imageParts = (messages[0].content as any[]).filter((p) => p.type === "image_url");
        expect(imageParts).toHaveLength(1);
        expect(imageParts[0].image_url.url).toBe(`data:image/png;base64,${pngBase64}`);
    });

    it("已删纯 url 图 user 消息不计入 contextTurns（轮次计数与改前等价）且不触发读盘", async () => {
        const branch = [
            { kind: "pi.user", model: [{ role: "user", content: "保留的第一轮" }] },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "回复一" }] },
            // 纯 url 图且文件已删：不计入有效轮次，contextTurns=1 仍应回溯到“保留的第一轮”
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [{ type: "image", url: "/assets/images/session/sid-deleted/gone.png", mimeType: "image/png" }],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "回复二" }] },
            { kind: "pi.user", model: [{ role: "user", content: "触发消息" }] },
        ];

        readFileSyncSpy.mockClear();
        readFileAsyncSpy.mockClear();
        const messages = await buildContextMessages(branch, 1);

        expect(readFileSyncSpy).not.toHaveBeenCalled();
        expect(readFileAsyncSpy).not.toHaveBeenCalled();
        expect(messages).toEqual([
            { role: "user", content: "保留的第一轮" },
            { role: "assistant", content: "回复一" },
            { role: "assistant", content: "回复二" },
        ]);
    });

    it("边界等价：0 < countedTurns < normalizedTurns 时丢弃首条有效 user 之前的 assistant 与 custom 消息", async () => {
        const branch = [
            { kind: "pi.assistant", model: [{ role: "assistant", content: "开场白（首条 user 之前）" }] },
            { kind: "seed.note", data: "前置自定义条目（首条 user 之前）" },
            { kind: "pi.user", model: [{ role: "user", content: "唯一一轮真实用户对话" }] },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "对应回复" }] },
            { kind: "seed.note", data: "后续自定义条目" },
            { kind: "pi.user", model: [{ role: "user", content: "触发消息" }] },
        ];

        // normalizedTurns=3 大于实际有效用户轮次 countedTurns=1
        const messages = await buildContextMessages(branch, 3);
        expect(messages).toEqual([
            { role: "user", content: "唯一一轮真实用户对话" },
            { role: "assistant", content: "对应回复" },
            { role: "user", content: "[seed.note]\n后续自定义条目" },
        ]);
    });

    it("边界等价：countedTurns === 0（仅有 assistant/custom）时仍保留剩余内容", async () => {
        const branch = [
            { kind: "pi.assistant", model: [{ role: "assistant", content: "系统播报" }] },
            { kind: "seed.note", data: "上下文提示" },
            { kind: "pi.user", model: [{ role: "user", content: "触发消息" }] },
        ];

        const messages = await buildContextMessages(branch, 2);
        expect(messages).toEqual([
            { role: "assistant", content: "系统播报" },
            { role: "user", content: "[seed.note]\n上下文提示" },
        ]);
    });

    describe("appendInputImages", () => {
        it("追加为尾部纯图片 user 消息（data URI）", () => {
            const messages: any[] = [{ role: "assistant", content: "上一轮。" }];
            appendInputImages(messages, [
                { data: "aGVsbG8=", mimeType: "image/png" },
                { data: "d29ybGQ=", mimeType: "image/jpeg" },
            ]);

            expect(messages).toHaveLength(2);
            expect(messages[1].role).toBe("user");
            expect(messages[1].content).toEqual([
                { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,d29ybGQ=" } },
            ]);
        });

        it("空 images 数组不改动上下文", () => {
            const messages: any[] = [{ role: "assistant", content: "上一轮。" }];
            appendInputImages(messages, []);
            expect(messages).toHaveLength(1);
        });

        it("追加后的尾消息可被 mergePromptIntoTrailingImageMessage 合并（prompt + 图片同一条）", async () => {
            const { mergePromptIntoTrailingImageMessage } = await import("@/extensions/image-gen/context-builder.js");
            const context: any[] = [];
            appendInputImages(context, [{ data: "aGVsbG8=", mimeType: "image/png" }]);
            const merged = mergePromptIntoTrailingImageMessage(context, "改成油画风格");

            expect(merged).toHaveLength(1);
            expect(merged[0].role).toBe("user");
            expect(merged[0].content).toEqual([
                { type: "text", text: "改成油画风格" },
                { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
            ]);
        });
    });

    describe("compressContextImages", () => {
        afterEach(() => {
            vi.mocked(compressForUpstream).mockClear();
        });

        const dataUri = (mime: string, data: string) => `data:${mime};base64,${data}`;

        it("替换 data URI 的 data/mimeType；文本与其他消息不动，返回新数组", async () => {
            vi.mocked(compressForUpstream).mockImplementationOnce(async (image: any) => ({
                data: "smalljpeg",
                mimeType: "image/jpeg",
            }));
            const messages: ChatMessage[] = [
                { role: "user", content: "纯文本不动" },
                {
                    role: "user",
                    content: [
                        { type: "text", text: "看这张图" },
                        { type: "image_url", image_url: { url: dataUri("image/png", "bigpng") } },
                    ],
                },
            ];

            const out = await compressContextImages(messages);
            expect(compressForUpstream).toHaveBeenCalledWith({ data: "bigpng", mimeType: "image/png" });
            expect(out).not.toBe(messages);
            expect(out[0]).toBe(messages[0]);
            expect(out[1].content).toEqual([
                { type: "text", text: "看这张图" },
                { type: "image_url", image_url: { url: dataUri("image/jpeg", "smalljpeg") } },
            ]);
            // 原消息不被就地修改
            expect((messages[1].content as any[])[1].image_url.url).toBe(dataUri("image/png", "bigpng"));
        });

        it("透传（未变更）时原样返回同一数组引用（零复制）", async () => {
            const messages: ChatMessage[] = [
                { role: "user", content: [{ type: "image_url", image_url: { url: dataUri("image/png", "ok") } }] },
            ];
            const out = await compressContextImages(messages);
            expect(out).toBe(messages);
        });

        it("非 data URI 的 image_url（http 地址）不动，不调压缩", async () => {
            const messages: ChatMessage[] = [
                { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
            ];
            const out = await compressContextImages(messages);
            expect(out).toBe(messages);
            expect(compressForUpstream).not.toHaveBeenCalled();
        });
    });
});
