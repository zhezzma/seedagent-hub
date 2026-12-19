/**
 * 视频存储测试：成片下载落盘（.part → rename、ftyp 魔数校验、大小上限）、
 * 错误可重试分类（VideoSaveError.retryable）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSafeSessionId } from "@seedagent/sdk";

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "video-storage-test-"));
});

const shortWrite = vi.hoisted(() => ({ enabled: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
            const handle = await actual.open(...args);
            if (!shortWrite.enabled) return handle;
            const write = handle.write.bind(handle);
            return Object.assign(handle, {
                write: (buf: Uint8Array) => write(buf.subarray(0, Math.floor(buf.byteLength / 2))),
            });
        },
    };
});

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

import {
    VideoSaveError,
    downloadSessionVideo,
    type VideoStoragePaths,
} from "@/extensions/video-gen/video-storage.js";

const storagePaths: VideoStoragePaths = {
    sessionMediaDir: (sessionId: string, subdir: string) => {
        const { agentId } = parseSafeSessionId(sessionId);
        return join(tempRoot, "agents", agentId, "sessions", sessionId, subdir);
    },
    assetUrl: (absPath: string) => `/assets/${relative(tempRoot, absPath).replace(/\\/g, "/")}`,
};

function sessionVideoDir(sessionId: string): string {
    return storagePaths.sessionMediaDir(sessionId, "video");
}

function mp4Body(totalBytes = 64): Buffer {
    const buf = Buffer.alloc(totalBytes, 0x61);
    buf.writeUInt32BE(totalBytes, 0);
    buf.write("ftyp", 4, "ascii");
    buf.write("isom", 8, "ascii");
    return buf;
}

async function saveErrorOf(promise: Promise<unknown>): Promise<VideoSaveError> {
    try {
        await promise;
    } catch (error) {
        if (error instanceof VideoSaveError) return error;
        throw error;
    }
    throw new Error("预期抛出 VideoSaveError，但调用成功了");
}

describe("video-storage", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        const agentsDir = join(tempRoot, "agents");
        if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true });
    });

    describe("downloadSessionVideo", () => {
        it("成功下载落盘并返回 /assets url，目录无 .part 残留；同 taskId 再下覆盖同名文件", async () => {
            fetchMock.mockResolvedValue(new Response(mp4Body(64), {
                status: 200,
                headers: { "content-length": "64" },
            }));

            const first = await downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1");
            expect(first.url).toBe("/assets/agents/vid-agent/sessions/vid-agent-1/video/video-minimax-t-1.mp4");
            expect(existsSync(first.absPath)).toBe(true);
            expect(first.bytes).toBe(64);
            const dir = sessionVideoDir("vid-agent-1");
            expect(readdirSync(dir).some((f) => f.endsWith(".part"))).toBe(false);

            fetchMock.mockReset();
            fetchMock.mockResolvedValue(new Response(mp4Body(32), {
                status: 200,
                headers: { "content-length": "32" },
            }));
            const again = await downloadSessionVideo(storagePaths, "https://cdn.example/v2.mp4", "vid-agent-1", "minimax", "t-1");
            expect(again.absPath).toBe(first.absPath);
            expect(readFileSync(again.absPath).length).toBe(32);
            expect(readdirSync(dir).filter((f) => f.endsWith(".mp4"))).toHaveLength(1);
        });

        it("HTTP 403 → VideoSaveError retryable=true", async () => {
            fetchMock.mockResolvedValue(new Response("forbidden", { status: 403 }));
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1"));
            expect(error.retryable).toBe(true);
        });

        it("fetch 抛 TypeError（网络抖动）→ retryable=true", async () => {
            fetchMock.mockRejectedValue(new TypeError("fetch failed"));
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1"));
            expect(error.retryable).toBe(true);
        });

        it("流中断（读 body 中途出错）→ retryable=true 且无 .part 残留", async () => {
            const broken = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array(mp4Body(64).subarray(0, 16)));
                    controller.error(new Error("stream broken"));
                },
            });
            fetchMock.mockResolvedValue(new Response(broken, { status: 200 }));
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1"));
            expect(error.retryable).toBe(true);
            const dir = sessionVideoDir("vid-agent-1");
            expect(existsSync(dir) ? readdirSync(dir).some((f) => f.endsWith(".part")) : false).toBe(false);
        });

        it("content-length 超 256MB → retryable=false", async () => {
            fetchMock.mockResolvedValue(new Response("should not be read", {
                status: 200,
                headers: { "content-length": "300000000" },
            }));
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1"));
            expect(error.retryable).toBe(false);
        });

        it("文件头不是 ftyp → retryable=false 且目录无残留文件", async () => {
            fetchMock.mockResolvedValue(new Response(Buffer.from("this is not an mp4 file...padding"), { status: 200 }));
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-agent-1", "minimax", "t-1"));
            expect(error.retryable).toBe(false);
            const dir = sessionVideoDir("vid-agent-1");
            expect(existsSync(dir) ? readdirSync(dir).length : 0).toBe(0);
        });

        it("短写（磁盘满）→ VideoSaveError retryable=true，.part 已删", async () => {
            fetchMock.mockResolvedValue(new Response(mp4Body(64), { status: 200 }));
            shortWrite.enabled = true;
            try {
                const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-short-1", "minimax", "t-short"));
                expect(error.retryable).toBe(true);
                expect(error.message).toMatch(/写入视频文件不完整/);
            } finally {
                shortWrite.enabled = false;
            }
            const dir = sessionVideoDir("vid-short-1");
            expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
        });

        it("taskId 含非白名单字符（a.b）→ retryable=false 且未发起 fetch", async () => {
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-ok-1", "minimax", "a.b"));
            expect(error.retryable).toBe(false);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("同一 taskId、不同渠道 → 各自落盘不互相覆盖", async () => {
            fetchMock.mockImplementation(async () => new Response(mp4Body(64), { status: 200 }));
            const a = await downloadSessionVideo(storagePaths, "https://cdn.example/a.mp4", "vid-dup-1", "minimax", "same-1");
            const b = await downloadSessionVideo(storagePaths, "https://cdn.example/b.mp4", "vid-dup-1", "kling", "same-1");
            expect(a.url).toBe("/assets/agents/vid-dup/sessions/vid-dup-1/video/video-minimax-same-1.mp4");
            expect(b.url).toBe("/assets/agents/vid-dup/sessions/vid-dup-1/video/video-kling-same-1.mp4");
            expect(readdirSync(sessionVideoDir("vid-dup-1")).filter((f) => f.endsWith(".mp4")).sort())
                .toEqual(["video-kling-same-1.mp4", "video-minimax-same-1.mp4"]);
        });

        it.each([["含连字符", "a-b"], ["大写", "MiniMax"], ["空串", ""]])(
            "渠道 id 非 [a-z0-9]+（%s）→ retryable=false 且未发起 fetch",
            async (_label, providerId) => {
                const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "vid-ok-1", providerId, "t-1"));
                expect(error.retryable).toBe(false);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("非法 sessionId（\"../x\"）→ retryable=false 且未发起 fetch", async () => {
            const error = await saveErrorOf(downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "../x", "minimax", "t-1"));
            expect(error.retryable).toBe(false);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("下载请求始终携带超时 AbortSignal 并传导外部中止", async () => {
            const mp4 = Buffer.alloc(16, 0);
            mp4.write("ftyp", 4, "ascii");
            const mockFetch = vi.fn().mockResolvedValueOnce(new Response(mp4, { status: 200 }));
            vi.stubGlobal("fetch", mockFetch);
            try {
                const controller = new AbortController();
                await downloadSessionVideo(storagePaths, "https://cdn.example/v.mp4", "sid-sig-1", "minimax", "t-sig", controller.signal);
                const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
                expect(init.signal).toBeInstanceOf(AbortSignal);
                expect(init.signal?.aborted).toBe(false);
                controller.abort();
                expect(init.signal?.aborted).toBe(true);
            } finally {
                vi.unstubAllGlobals();
            }
        });
    });
});
