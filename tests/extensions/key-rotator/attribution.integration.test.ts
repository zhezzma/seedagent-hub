import { fixtureCredentials } from "./credential-fixture.js";
/**
 * key-rotator 错误归因集成链路测试（凭证层轮换：wrapper read + lastPick 归因）。
 *
 * 链路（无 Harness，纯进程内组件级集成）：假 credential store（返回 models.json
 * 原始 key）→ credentialStoreWithRotation 装饰器 → wrapper.read 轮换推进
 * lastPick → reportProviderError 归因禁用。
 *
 * 断言：
 * - 429 错误文本命中时，被禁用的是最近一次 pick 的 key（read 返回值与禁用
 *   目标一致——凭证层轮换与请求一一对应，无 off-by-one）；
 * - 错误距 pick 超过 10s 归因窗口时不误禁（宁可放过不误禁健康 key）；
 * - 全部禁用后 wrapper read 直接抛出明确错误（含 providerId 与最近恢复时间），绝不回退原始凭据。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

const { state } = vi.hoisted(() => ({
    state: {
        files: new Map<string, { content: string; mtime: number }>(),
    },
}));

vi.mock("node:fs", () => ({
    mkdirSync: vi.fn(),
    existsSync: vi.fn((path: string) => state.files.has(path)),
    readFileSync: vi.fn((path: string) => {
        const entry = state.files.get(path);
        if (!entry) throw new Error(`ENOENT: ${path}`);
        return entry.content;
    }),
    statSync: vi.fn((path: string) => {
        const entry = state.files.get(path);
        if (!entry) throw new Error(`ENOENT: ${path}`);
        return { mtimeMs: entry.mtime, mode: 0o100600 };
    }),
    writeFileSync: vi.fn((path: string, content: string) => {
        state.files.set(path, { content, mtime: Date.now() });
    }),
    unlinkSync: vi.fn((path: string) => {
        state.files.delete(path);
    }),
    renameSync: vi.fn((from: string, to: string) => {
        const entry = state.files.get(from);
        if (!entry) throw new Error(`ENOENT: ${from}`);
        state.files.set(to, entry);
        state.files.delete(from);
    }),
}));

import { KeyRotatorConfig } from "@/extensions/key-rotator/config.js";
import { credentialStoreWithRotation, KeyRotator } from "@/extensions/key-rotator/rotator.js";

const FILE = `/tmp/key-rotator-attribution-it-${process.pid}/config.json`;

const ORIGINAL: Credential = { type: "api_key", key: "original-models-json-key" } as Credential;

/** 假 credential store：read 返回 models.json 原始 key（回退态的实际落点）。 */
function fakeBaseStore() {
    const reads: string[] = [];
    const store: CredentialStore = {
        read: async (providerId: string) => {
            reads.push(providerId);
            return providerId === "mock" ? ORIGINAL : undefined;
        },
        list: async () => [],
        modify: async () => undefined,
        delete: async () => {},
    };
    return { store, reads };
}

function writeRotationConfig(keys: Array<{ key: string; disabled?: boolean; recoverAt?: number | null }>) {
    const config = new KeyRotatorConfig(fixtureCredentials(FILE));
    config.save({
        providers: {
            mock: {
                strategy: "round-robin",
                autoDisable: { matchText: "insufficient_quota", recover: "fixed", fixedMinutes: 30 },
                keys: keys.map((k) => ({ key: k.key, disabled: k.disabled ?? false, recoverAt: k.recoverAt ?? null })),
            },
        },
    });
    return config;
}

function readPersistedKeys(): Array<{ key: string; disabled: boolean }> {
    return (JSON.parse(state.files.get(FILE)!.content) as {
        providers: { mock: { keys: Array<{ key: string; disabled: boolean }> } };
    }).providers.mock.keys;
}

beforeEach(() => {
    state.files.clear();
    // pickKey/归因窗口消费 Date.now（wrapper.read 内部无注入面）：假时钟控制
    // read 间隔（复用窗口）与错误到达时间（归因窗口）的边界。
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("wrapper read 轮换 + lastPick 归因（凭证层，无 off-by-one）", () => {
    it("429 命中时禁用的是最近一次 read 返回的 key，另一个 key 保留", async () => {
        const config = writeRotationConfig([{ key: "mock-a" }, { key: "mock-b" }]);
        const rotator = new KeyRotator(config);
        const { store, reads } = fakeBaseStore();
        const wrapped = credentialStoreWithRotation(store, rotator, config);

        // 请求 1：read 拿到 mock-a（wrapper 内 pickKey，lastPick = mock-a）
        await expect(wrapped.read("mock")).resolves.toEqual({ type: "api_key", key: "mock-a" });
        // 请求 2（复用窗口外 200ms）：轮换到 mock-b
        vi.setSystemTime(1_000_200);
        await expect(wrapped.read("mock")).resolves.toEqual({ type: "api_key", key: "mock-b" });

        // 请求 2 失败上报（凭证层轮换：read 返回值即请求实际使用的 key）
        expect(rotator.reportProviderError("mock", "Error 429 insufficient_quota: quota exceeded")).toBe(true);

        const keys = readPersistedKeys();
        expect(keys.find((k) => k.key === "mock-b")?.disabled).toBe(true);
        expect(keys.find((k) => k.key === "mock-a")?.disabled).toBe(false);
        expect(reads).toEqual(["mock", "mock"]); // 命中轮换的 read 现在会读一次底层 store（env 合并/OAuth 透传）

        // 后续 read 只剩 mock-a 可选
        await expect(wrapped.read("mock")).resolves.toEqual({ type: "api_key", key: "mock-a" });
    });

    it("错误距 pick 超过 10s 归因窗口时不误禁（并发可能已推进轮询）", async () => {
        const config = writeRotationConfig([{ key: "mock-a" }, { key: "mock-b" }]);
        const rotator = new KeyRotator(config);
        const { store } = fakeBaseStore();
        const wrapped = credentialStoreWithRotation(store, rotator, config);

        const now = 1_000_000;
        await expect(wrapped.read("mock")).resolves.toEqual({ type: "api_key", key: "mock-a" });

        // 超窗（>10s）的晚到错误：无法确定归属，放弃禁用
        vi.setSystemTime(now + 11_000);
        expect(rotator.reportProviderError("mock", "Error 429 insufficient_quota")).toBe(false);
        expect(readPersistedKeys().every((k) => !k.disabled)).toBe(true);
    });

    it("全部 key 禁用后 read 直接报错且绝不回退原始凭据（F24c）", async () => {
        const recoverAt = 1_000_000 + 30 * 60_000;
        const config = writeRotationConfig([
            { key: "mock-a", disabled: true, recoverAt },
        ]);
        const rotator = new KeyRotator(config);
        const { store, reads } = fakeBaseStore();
        const wrapped = credentialStoreWithRotation(store, rotator, config);

        await expect(wrapped.read("mock")).rejects.toThrow(
            new RegExp(`provider "mock".*冷却/禁用.*${new Date(recoverAt).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        );
        // 先读底层凭据用于判别 OAuth；api_key 池全禁后仍抛错，绝不回退返回原始凭据
        expect(reads).toEqual(["mock"]);
        expect(rotator.reportProviderError("mock", "Error 429 insufficient_quota")).toBe(false);
    });
});
