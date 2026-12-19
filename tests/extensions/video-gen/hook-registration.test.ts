/**
 * video-gen 会话清理钩子的注册面语义测试（接线钉，对位 audio-gen 同名测试）：
 *
 * 磁盘数据（data/videos/session/<id>/）的清理只注册在 session.purge（物理清除）。
 * video-gen 没有 pending 补发表，因此根本不应注册 delete 钩子——软删会话可从
 * 回收站恢复，恢复会话视频必须仍在；若回归把 cleanupSessionVideos 挂到 delete
 * （软删即删盘），本测试红。video-storage 自身逻辑有独立单测（video-storage.test.ts），
 * 这里 mock 成 vi.fn 断言注册面接线（哪个钩子调哪个 handler）。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
    state: {
        // 模块级注册捕获（钩子在模块装载时执行一次）
        registeredDeleteHooks: [] as Array<{ id: string; handler: (payload: { sessionId: string }) => void | Promise<void> }>,
        registeredPurgeHooks: [] as Array<{ id: string; handler: (payload: { sessionId: string }) => void | Promise<void> }>,
    },
}));

vi.mock("@/config/config.js", () => ({
    configManager: {
        getExtensionConfig: () => ({}),
        updateExtensionConfig: vi.fn(),
    },
}));
vi.mock("@/agent/contracts/host-hooks.js", () => ({
    registerSessionDeleteHook: vi.fn((id: string, handler: never) => {
        state.registeredDeleteHooks.push({ id, handler });
    }),
    registerSessionPurgeHook: vi.fn((id: string, handler: never) => {
        state.registeredPurgeHooks.push({ id, handler });
    }),
}));
vi.mock("@/utils/logger.js", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
// sessionOps：video-task.ts 快照线/停止入口的依赖；mock 掉以隔离钩子注册面
vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        emitExtensionEvent: vi.fn(),
        withDockedBranchDocs: vi.fn(),
    },
}));
vi.mock("@/extensions/video-gen/video-storage.js", () => ({
    downloadSessionVideo: vi.fn(),
    VideoSaveError: class extends Error {},
}));
// seed-docs（身份文档链）真实执行，但其底层读 paths/logsDir：mock 到 OS tmp
vi.mock("@/config/paths.js", () => ({
    paths: {
        root: "/tmp/video-gen-hook-test-root",
        logsDir: join(tmpdir(), "seedagent-videogen-hook-test-logs"),
        agentsRoot: join(tmpdir(), "seedagent-videogen-hook-test-agents"),
        agentDir: (id: string) => `/tmp/agents/${id}`,
        agentWorkspaceDir: (id: string) => `/tmp/agents/${id}/workspace`,
        projectToolsDir: "/tmp/project-tools",
    },
}));

import "@/extensions/video-gen/index.js";

const payload = { sessionId: "vid-agent-7" };

describe("video-gen 会话清理钩子注册面（接线钉）", () => {
    it("不再重复注册 delete/purge 钩子（sessions/<sid>/video 由核心 session-attachments 统一清理）", () => {
        expect(state.registeredDeleteHooks).toEqual([]);
        expect(state.registeredPurgeHooks).toEqual([]);
    });
});
