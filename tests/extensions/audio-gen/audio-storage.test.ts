/**
 * audio-gen 音频存储测试：session 目录路径 / 存盘与 /assets url 映射 / 级联
 * 清理 / 路径注入防护。paths mock 到临时目录（同 image-storage 测试惯例）。
 */

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { decodeSessionId, isSafeSessionId } from "@seedagent/sdk";
import { saveSessionAudio, type AudioStoragePaths } from "@/extensions/audio-gen/audio-storage.js";

const tempRoot = mkdtempSync(join(tmpdir(), "audio-storage-test-"));

function sessionAudioDir(sessionId: string): string {
    const parsed = isSafeSessionId(sessionId) ? decodeSessionId(sessionId) : undefined;
    if (!parsed) throw new Error(`Invalid session id for audio dir: ${JSON.stringify(sessionId)}`);
    return join(tempRoot, "agents", parsed.agentId, "sessions", sessionId, "audio");
}

function audioFilePathToUrl(absPath: string): string {
    return `/assets/${relative(tempRoot, absPath).replace(/\\/g, "/")}`;
}

const mockPaths: AudioStoragePaths = {
    sessionMediaDir: (sessionId: string, kind: string) => join(sessionAudioDir(sessionId), "..", kind),
    assetUrl: audioFilePathToUrl,
};

describe("audio-storage", () => {
    afterEach(() => {
        // 清理每次测试创建的 session 目录（agents 下的主 session 桩一并清，防跨测污染）
        const agentsDir = join(tempRoot, "agents");
        if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true });
    });

    describe("sessionAudioDir", () => {
        it("返回 paths.agentSessionsDir(agentId)/<sessionId>/audio", () => {
            expect(sessionAudioDir("test-sid-123")).toBe(join(tempRoot, "agents", "test-sid", "sessions", "test-sid-123", "audio"));
        });

        it("路径注入防护：非法 sessionId 拒绝拼接", () => {
            for (const bad of ["../evil", "a/b", "..", "", ".hidden", "尾-", "no-num"]) {
                expect(() => sessionAudioDir(bad)).toThrow(/Invalid session id/);
            }
        });
    });

    describe("saveSessionAudio", () => {
        it("异步存盘并返回 absPath 和 /assets url，文件内容一致", async () => {
            const data = Buffer.from("fake-mp3-bytes");
            const promise = saveSessionAudio(mockPaths, data, "mp3", "sid-1");
            expect(promise).toBeInstanceOf(Promise);
            const result = await promise;

            expect(existsSync(result.absPath)).toBe(true);
            expect(result.url).toMatch(/^\/assets\/agents\/sid\/sessions\/sid-1\/audio\/sound-[^/]+\.mp3$/);
            expect(result.absPath).toContain(join("agents", "sid", "sessions", "sid-1", "audio"));
            expect(readFileSync(result.absPath).toString()).toBe("fake-mp3-bytes");
        });

        it("扩展名白名单：非法扩展名拒绝（防拼进文件名）", async () => {
            await expect(saveSessionAudio(mockPaths, Buffer.from("x"), "mp3.exe", "sid-1")).rejects.toThrow(/Invalid audio extension/);
            await expect(saveSessionAudio(mockPaths, Buffer.from("x"), "MP3", "sid-1")).rejects.toThrow(/Invalid audio extension/);
            await expect(saveSessionAudio(mockPaths, Buffer.from("x"), "", "sid-1")).rejects.toThrow(/Invalid audio extension/);
        });

        it("非法 sessionId 拒绝存盘", async () => {
            await expect(saveSessionAudio(mockPaths, Buffer.from("x"), "mp3", "../evil")).rejects.toThrow(/Invalid session id/);
        });
    });

    describe("audioFilePathToUrl", () => {
        it("磁盘路径转 /assets url（跨平台分隔符归一）", () => {
            const abs = join(tempRoot, "agents", "x", "sessions", "x-1", "audio", "sound-1.mp3");
            expect(audioFilePathToUrl(abs)).toBe("/assets/agents/x/sessions/x-1/audio/sound-1.mp3");
        });
    });
});
