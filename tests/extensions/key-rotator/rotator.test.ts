import { fixtureCredentials } from "./credential-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

// 与其余 key-rotator 测试一致 mock logger：避免真实 winston 初始化
// 把 saveQuietly 的失败告警打进测试 stdout（测试里确有预期失败分支）。
vi.mock("@/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { state } = vi.hoisted(() => ({
    state: {
        files: new Map<string, { content: string; mtime: number }>(),
        // configManager.get() 的可控返回：disabledRaw 透传给包装器的禁用检查；
        // getThrows 模拟配置层异常（应按未禁用处理）；configGets 计数供 TTL
        // 缓存用例断言「缓存命中期内不重查、超期重查」。
        configRaw: { resources: undefined as unknown },
        configGetThrows: false,
        configGets: 0,
    },
}));

// 文件级默认重置：任何用例都不会继承前序用例的禁用态/异常态
beforeEach(() => {
    state.configRaw = { resources: undefined };
    state.configGetThrows = false;
    state.configGets = 0;
    syncRotatorCallbacks();
});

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

import { KeyRotatorConfig, type KeyRotatorConfigShape } from "@/extensions/key-rotator/config.js";
import {
    computeRecoverAt,
    configureKeyRotatorCallbacks,
    credentialStoreWithRotation,
    KeyRotator,
} from "@/extensions/key-rotator/rotator.js";

function syncRotatorCallbacks() {
    configureKeyRotatorCallbacks({
        isDisabled: () => {
            if (state.configGetThrows) throw new Error("config not ready");
            state.configGets += 1;
            const list = (state.configRaw as { resources?: { disabledExtensions?: unknown } })?.resources?.disabledExtensions;
            if (!Array.isArray(list)) return false;
            return list.some((id) => typeof id === "string" && id.toLowerCase() === "key-rotator");
        },
        log: { info: vi.fn(), warn: vi.fn() },
    });
}

const FILE = `/tmp/key-rotator-rotator-test-${process.pid}/config.json`;

// 假时钟（取远大于真实时刻的基准，单调递增）：isExtensionDisabled 的 TTL 缓存
// 以 Date.now 差值判新鲜度，多个 fake-timer 用例必须共享同一单调时钟，
// 否则后一个用例的时钟倒退会让前序缓存水远「未过期」。
let fakeClock = 4_000_000_000_000;

function writeConfig(shape: KeyRotatorConfigShape): KeyRotatorConfig {
    const config = new KeyRotatorConfig(fixtureCredentials(FILE));
    config.save(shape);
    return config;
}

function shapeWith(keys: Array<{ key: string; disabled?: boolean; recoverAt?: number | null }>, extra: Partial<KeyRotatorConfigShape["providers"]["p"]> = {}) {
    return {
        providers: {
            p: {
                strategy: "round-robin" as const,
                keys: keys.map((k) => ({ key: k.key, disabled: k.disabled ?? false, recoverAt: k.recoverAt ?? null })),
                ...extra,
            },
        },
    };
}

describe("computeRecoverAt", () => {
    const now = new Date(2026, 8, 12, 23, 0, 0).getTime(); // 本地 2026-09-12 23:00

    it("fixed adds fixedMinutes to now", () => {
        expect(computeRecoverAt({ matchText: "429", recover: "fixed", fixedMinutes: 30 }, now)).toBe(now + 30 * 60_000);
    });

    it("until-midnight lands on local midnight of the next day", () => {
        expect(computeRecoverAt({ matchText: "429", recover: "until-midnight", fixedMinutes: 30 }, now)).toBe(
            new Date(2026, 8, 13, 0, 0, 0).getTime(),
        );
    });

    it("until-midnight from just after midnight also rolls to the next day", () => {
        const earlyMorning = new Date(2026, 8, 12, 0, 30, 0).getTime();
        expect(computeRecoverAt({ matchText: "429", recover: "until-midnight", fixedMinutes: 30 }, earlyMorning)).toBe(
            new Date(2026, 8, 13, 0, 0, 0).getTime(),
        );
    });
});

describe("KeyRotator.pickKey", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("returns undefined for an unconfigured provider", () => {
        const rotator = new KeyRotator(writeConfig({ providers: {} }));
        expect(rotator.pickKey("unknown", 1000)).toBeUndefined();
    });

    it("rotates round-robin over available keys", () => {
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }])));
        expect(rotator.pickKey("p", 1000)).toBe("k1");
        expect(rotator.pickKey("p", 1200)).toBe("k2");
        expect(rotator.pickKey("p", 1400)).toBe("k1");
    });

    it("keeps per-provider counters independent", () => {
        const config = writeConfig({
            providers: {
                p1: { strategy: "round-robin", keys: [{ key: "a1" }, { key: "a2" }] },
                p2: { strategy: "round-robin", keys: [{ key: "b1" }, { key: "b2" }] },
            },
        });
        const rotator = new KeyRotator(config);
        expect(rotator.pickKey("p1", 1000)).toBe("a1");
        expect(rotator.pickKey("p2", 1000)).toBe("b1");
        expect(rotator.pickKey("p1", 1200)).toBe("a2");
        expect(rotator.pickKey("p2", 1200)).toBe("b2");
    });

    it("picks via injected rng in random mode", () => {
        const config = writeConfig({
            providers: { p: { strategy: "random", keys: [{ key: "k1" }, { key: "k2" }, { key: "k3" }] } },
        });
        const rotator = new KeyRotator(config, () => 0.99);
        expect(rotator.pickKey("p", 1000)).toBe("k3");
    });

    it("skips disabled keys", () => {
        const rotator = new KeyRotator(writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt: 5000 },
            { key: "k2" },
        ])));
        expect(rotator.pickKey("p", 1000)).toBe("k2");
        expect(rotator.pickKey("p", 1000)).toBe("k2");
    });

    it("lazily thaws a disabled key once recoverAt is reached and persists the thaw", () => {
        const config = writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt: 7000 },
            { key: "k2", disabled: true, recoverAt: 9000 },
        ]));
        const rotator = new KeyRotator(config);

        // 全部禁用中（k1/k2 都未到解冻点）→ 直接报错并带上 providerId 与最近 recoverAt（不回退主 key）
        expect(() => rotator.pickKey("p", 6000)).toThrow(
            /provider "p".*冷却\/禁用.*1970-01-01T00:00:07\.000Z/,
        );

        // k1 解冻后重新入池
        expect(rotator.pickKey("p", 9000)).toBe("k1");

        // 解冻已持久化到配置文件
        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0]).toEqual({ key: "k1", disabled: false, recoverAt: null });
    });

    it("throws clear manual-unblock error when all keys are manually disabled (recoverAt: null)", () => {
        const config = writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt: null },
        ]));
        const rotator = new KeyRotator(config);

        expect(() => rotator.pickKey("p", 6000)).toThrow(/provider "p".*冷却\/禁用.*手工解禁/);
    });

    it("F-23：key-rotator.json 损坏时 pickKey()（含 preloadedShape 路径）直接抛错不返回 undefined；ENOENT 与空配置仍正常透传", async () => {
        // 1. ENOENT（文件不存在）→ 返回 undefined 正常透传
        const missingConfig = new KeyRotatorConfig(fixtureCredentials(FILE));
        const missingRotator = new KeyRotator(missingConfig);
        expect(missingRotator.pickKey("p", 1000)).toBeUndefined();

        // 2. 合法空配置 { providers: {} } → 返回 undefined 正常透传
        const emptyConfig = writeConfig({ providers: {} });
        const emptyRotator = new KeyRotator(emptyConfig);
        expect(emptyRotator.pickKey("p", 1000)).toBeUndefined();

        // 3. 文件 JSON 损坏 → pickKey() 直接抛错，绝不返回 undefined 回退主 key
        state.files.set(FILE, { content: "{ broken json", mtime: 500 });
        const corruptConfig = new KeyRotatorConfig(fixtureCredentials(FILE));
        const corruptRotator = new KeyRotator(corruptConfig);
        expect(() => corruptRotator.pickKey("p", 1000)).toThrow(/配置文件损坏或无法读取.*provider "p"/);

        // 4. preloadedShape 路径（调用方先 get() 再传 shape）同样抛错
        expect(() => corruptConfig.get()).toThrow(/credential configuration unavailable/);
        const preloaded = {providers:{}};
        expect(() => corruptRotator.pickKey("p", 1000, preloaded)).toThrow(/配置文件损坏或无法读取.*provider "p"/);

        // 5. credentialStoreWithRotation 装饰器路径：损坏时直接 reject，绝不调用 base.read() 回退主 key
        const baseCalls: string[] = [];
        const base: CredentialStore = {
            read: async (id: string) => {
                baseCalls.push(id);
                return { type: "api_key", key: "master-key" } as Credential;
            },
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        const wrapped = credentialStoreWithRotation(base, corruptRotator, new KeyRotatorConfig(fixtureCredentials(FILE)));
        await expect(wrapped.read("p")).rejects.toThrow(/配置文件损坏或无法读取.*provider "p"/);
        expect(baseCalls).toEqual([]);

        // 6. ENOENT 场景经装饰器正常透传主 key
        state.files.clear();
        const wrappedMissing = credentialStoreWithRotation(base, new KeyRotator(new KeyRotatorConfig(fixtureCredentials(FILE))), new KeyRotatorConfig(fixtureCredentials(FILE)));
        await expect(wrappedMissing.read("p")).resolves.toEqual({ type: "api_key", key: "master-key" });
        expect(baseCalls).toEqual(["p"]);
    });
});

describe("KeyRotator.reportProviderError", () => {
    const NOW = new Date(2026, 8, 12, 22, 0, 0).getTime();

    beforeEach(() => {
        state.files.clear();
    });

    function rotatedOnce(extra: Partial<Parameters<typeof shapeWith>[1]> = {}) {
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "until-midnight", fixedMinutes: 30 },
            ...extra,
        }));
        const rotator = new KeyRotator(config);
        rotator.pickKey("p", NOW); // lastRotated = k1
        return { config, rotator };
    }

    it("disables the last rotated key when error text matches and persists recoverAt", () => {
        const { rotator } = rotatedOnce();

        expect(rotator.reportProviderError("p", '429: {"code":"INFERENCE_CAP_ERROR"} Daily free limit reached', NOW)).toBe(true);

        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].disabled).toBe(true);
        expect(persisted.providers.p.keys[0].recoverAt).toBe(new Date(2026, 8, 13, 0, 0, 0).getTime());
    });

    it("uses the fixed duration when recover is fixed", () => {
        const { rotator } = rotatedOnce({
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        });

        rotator.reportProviderError("p", "Error 429", NOW);

        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].recoverAt).toBe(NOW + 10 * 60_000);
    });

    it("ignores errors that do not contain the match text", () => {
        const { rotator } = rotatedOnce();

        expect(rotator.reportProviderError("p", "Error 401: unauthorized", NOW)).toBe(false);

        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].disabled).toBe(false);
    });

    it("throws on pickKey and does not double-disable when all keys are already disabled", () => {
        const recoverAt = NOW + 999_999;
        const config = writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt },
        ], {
            autoDisable: { matchText: "429", recover: "until-midnight", fixedMinutes: 30 },
        }));
        const rotator = new KeyRotator(config);
        expect(() => rotator.pickKey("p", NOW)).toThrow(new Date(recoverAt).toISOString());

        expect(rotator.reportProviderError("p", "Error 429", NOW)).toBe(false);
    });

    it("ignores errors when autoDisable is missing or matchText is empty", () => {
        const noPolicy = writeConfig(shapeWith([{ key: "k1" }]));
        const rotatorA = new KeyRotator(noPolicy);
        rotatorA.pickKey("p", NOW);
        expect(rotatorA.reportProviderError("p", "429", NOW)).toBe(false);

        const emptyMatch = writeConfig(shapeWith([{ key: "k1" }], {
            autoDisable: { matchText: "", recover: "fixed", fixedMinutes: 5 },
        }));
        const rotatorB = new KeyRotator(emptyMatch);
        rotatorB.pickKey("p", NOW);
        expect(rotatorB.reportProviderError("p", "429", NOW)).toBe(false);
    });

    it("does not double-disable an already disabled key (keeps original recoverAt)", () => {
        const { rotator } = rotatedOnce();
        rotator.reportProviderError("p", "429", NOW);
        const firstRecoverAt = JSON.parse(state.files.get(FILE)!.content).providers.p.keys[0].recoverAt;

        expect(rotator.reportProviderError("p", "429", NOW + 60_000)).toBe(false);

        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].recoverAt).toBe(firstRecoverAt);
    });
});

describe("credentialStoreWithRotation", () => {
    beforeEach(() => {
        state.files.clear();
    });

    const oauthCredential: Credential = { type: "oauth", access: "tok" } as unknown as Credential;

    function baseStore(readImpl: (providerId: string) => Credential | undefined) {
        const calls: string[] = [];
        const store: CredentialStore = {
            read: async (providerId: string) => {
                calls.push(`read:${providerId}`);
                return readImpl(providerId);
            },
            list: async () => {
                calls.push("list");
                return [];
            },
            modify: async (providerId: string) => {
                calls.push(`modify:${providerId}`);
                return undefined;
            },
            delete: async (providerId: string) => {
                calls.push(`delete:${providerId}`);
            },
        };
        return { store, calls };
    }

    it("passes through to the base store for unconfigured providers (including oauth)", async () => {
        const { store, calls } = baseStore(() => oauthCredential);
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("other-provider")).resolves.toBe(oauthCredential);
        expect(calls).toEqual(["read:other-provider"]);
    });

    it("merges the rotated key with the base credential's env declaration", async () => {
        // 轮换命中后返回裸 { type:"api_key", key } 会丢掉 base 的 env 声明，
        // RuntimeCredentials 的 env 注入依赖它，必须合并保留。
        const withEnv: Credential = { type: "api_key", key: "original", env: { BASE_URL: "https://x" } } as Credential;
        const { store, calls } = baseStore(() => withEnv);
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1", env: { BASE_URL: "https://x" } });
        expect(calls).toEqual(["read:p"]);
    });

    it("omits env when the base credential has none (no fabricated env key)", async () => {
        const { store } = baseStore(() => ({ type: "api_key", key: "original" }) as Credential);
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
    });

    it("passes an oauth base credential through untouched (key rotation must not override oauth)", async () => {
        const { store, calls } = baseStore(() => oauthCredential);
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        // OAuth credential 携带刷新语义，整体透传，不轮换不覆盖。
        await expect(wrapped.read("p")).resolves.toBe(oauthCredential);
        expect(calls).toEqual(["read:p"]);
    });

    it("throws an explicit error without falling back to the base store when all keys are disabled (F24c)", async () => {
        const original: Credential = { type: "api_key", key: "original-key" } as Credential;
        const { store } = baseStore((providerId) => (providerId === "p" ? original : undefined));
        const recoverAt = Date.now() + 600_000;
        const rotator = new KeyRotator(writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt: recoverAt + 120_000 },
            { key: "k2", disabled: true, recoverAt },
        ])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        // 全部 key 禁用时直接抛错，绝不静默回退返回原始主 key（先读 base 仅用于判别 OAuth）
        await expect(wrapped.read("p")).rejects.toThrow(
            new RegExp(`provider "p".*冷却/禁用.*${new Date(recoverAt).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        );
    });

    it("B8-03: OAuth base credential returns before pickKey without advancing rotation or being blocked by all-disabled pool", async () => {
        const recoverAt = Date.now() + 600_000;
        const allDisabledConfig = writeConfig(shapeWith([
            { key: "k1", disabled: true, recoverAt },
        ]));
        const rotatorAllDisabled = new KeyRotator(allDisabledConfig);
        const pickSpyDisabled = vi.spyOn(rotatorAllDisabled, "pickKey");
        const { store: oauthStore, calls } = baseStore(() => oauthCredential);
        const wrappedDisabled = credentialStoreWithRotation(oauthStore, rotatorAllDisabled, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrappedDisabled.read("p")).resolves.toBe(oauthCredential);
        expect(pickSpyDisabled).not.toHaveBeenCalled();
        expect(calls).toEqual(["read:p"]);

        // 正常轮询池下读取 OAuth 凭据也不推进计数器/不触碰 pickKey
        const activeConfig = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }]));
        const rotatorActive = new KeyRotator(activeConfig);
        const pickSpyActive = vi.spyOn(rotatorActive, "pickKey");
        const wrappedActive = credentialStoreWithRotation(oauthStore, rotatorActive, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrappedActive.read("p")).resolves.toBe(oauthCredential);
        expect(pickSpyActive).not.toHaveBeenCalled();
        // 后续真实 api_key 轮换仍从 k1 开始（未被 OAuth 读取误推到 k2）
        expect(rotatorActive.pickKey("p", Date.now())).toBe("k1");
    });

    it("passes through to the base store when providerConfig has an empty key pool (keys: [])", async () => {
        const original: Credential = { type: "api_key", key: "original-key" } as Credential;
        const { store, calls } = baseStore((providerId) => (providerId === "p" ? original : undefined));
        const rotator = new KeyRotator(writeConfig(shapeWith([])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toBe(original);
        expect(calls).toEqual(["read:p"]);
    });

    it("delegates list/modify/delete to the base store", async () => {
        const { store, calls } = baseStore(() => undefined);
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }])));
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await wrapped.list();
        await wrapped.modify("p", async () => undefined);
        await wrapped.delete("p");

        expect(calls).toEqual(["list", "modify:p", "delete:p"]);
    });

    it("rechecks the host credential service before and after asynchronous base read", async () => {
        const fs = await import("node:fs");
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }]));
        const rotator = new KeyRotator(config);
        const { store } = baseStore(() => ({ type: "api_key", key: "orig" } as Credential));
        const wrapped = credentialStoreWithRotation(store, rotator, config);

        vi.mocked(fs.existsSync).mockClear();
        vi.mocked(fs.readFileSync).mockClear();
        vi.mocked(fs.statSync).mockClear();

        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(vi.mocked(fs.existsSync)).not.toHaveBeenCalled();
        expect(vi.mocked(fs.readFileSync)).toHaveBeenCalledTimes(2);
        expect(vi.mocked(fs.statSync)).not.toHaveBeenCalled();
    });

    it("reloads fresh config after await base.read() instead of reusing stale pre-await shape", async () => {
        const config = writeConfig(shapeWith([
            { key: "k1", disabled: false, recoverAt: null },
            { key: "k2", disabled: false, recoverAt: null },
        ]));
        const rotator = new KeyRotator(config);
        const base: CredentialStore = {
            read: async () => {
                // 在 await base.read 窗口内磁盘配置更新：禁用 k1 并推高 mtime
                const updated = shapeWith([
                    { key: "k1", disabled: true, recoverAt: Date.now() + 600_000 },
                    { key: "k2", disabled: false, recoverAt: null },
                ]);
                state.files.set(FILE, { content: JSON.stringify(updated), mtime: Date.now() + 10_000 });
                return { type: "api_key", key: "orig" } as Credential;
            },
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        const wrapped = credentialStoreWithRotation(base, rotator, config);

        // 不应误选已被禁用的 k1，必须选最新快照中的 k2
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k2" });
    });

    it("re-checks options.signal after await base.read() and skips pickKey if aborted mid-flight", async () => {
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }]));
        const rotator = new KeyRotator(config);
        const pickSpy = vi.spyOn(rotator, "pickKey");
        const controller = new AbortController();
        const base: CredentialStore = {
            read: async () => {
                controller.abort(new Error("aborted during base.read"));
                return { type: "api_key", key: "orig" } as Credential;
            },
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        const wrapped = credentialStoreWithRotation(base, rotator, config);

        await expect(wrapped.read("p", { signal: controller.signal })).rejects.toThrow(/aborted during base\.read/);
        expect(pickSpy).not.toHaveBeenCalled();
    });
});

describe("KeyRotator persistence robustness", () => {
    beforeEach(() => {
        state.files.clear();
    });

    interface FakeConfig {
        get: () => KeyRotatorConfigShape;
        save: (shape: KeyRotatorConfigShape) => void;
    }

    function fakeConfig(shape: KeyRotatorConfigShape) {
        const calls: Array<{ savedWith: KeyRotatorConfigShape; threw?: boolean }> = [];
        const config: FakeConfig = {
            get: () => shape,
            save: (saved) => {
                calls.push({ savedWith: saved });
            },
        };
        return { config: config as unknown as KeyRotatorConfig, calls };
    }

    it("saves the same mutated shape reference it read (mutation cannot be dropped)", () => {
        // 钉住「save(read 时拿到的同一引用)」不变量：get 前两次返回同一对象 A，
        // 之后的每次 get 返回全新对象 B。若实现退化成 save(this.config.get())，
        // 落盘的是不含 mutation 的 B，断言立即变红。
        const shapeA = shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        });
        let gets = 0;
        const calls: Array<{ savedWith: KeyRotatorConfigShape }> = [];
        const config = {
            get: () => {
                gets += 1;
                return gets <= 2 ? shapeA : shapeWith([{ key: "k1" }, { key: "k2" }], {
                    autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
                });
            },
            save: (saved: KeyRotatorConfigShape) => {
                calls.push({ savedWith: saved });
            },
        } as unknown as KeyRotatorConfig;
        const rotator = new KeyRotator(config);

        rotator.pickKey("p", 1000); // get#1 → A

        expect(rotator.reportProviderError("p", "Error 429", 1000)).toBe(true); // get#2 → A，mutation A，save(A)

        expect(calls).toHaveLength(1);
        expect(calls[0]!.savedWith).toBe(shapeA);
        expect(calls[0]!.savedWith.providers.p!.keys[0]!.disabled).toBe(true);
    });

    it("thaw persistence failure does not break the request path (key still served, error swallowed)", () => {
        state.files.set(FILE, { content: JSON.stringify(shapeWith([
            { key: "k1", disabled: true, recoverAt: 5000 },
        ])), mtime: 1 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        const rotator = new KeyRotator(config);

        // 真实 config：写盘会成功，这里换成抛错 config 验证容错
        const exploding: FakeConfig = {
            get: () => config.get(),
            save: () => {
                throw new Error("EACCES: disk full");
            },
        };
        const resilient = new KeyRotator(exploding as unknown as KeyRotatorConfig);

        expect(resilient.pickKey("p", 6000)).toBe("k1");
    });
});

describe("KeyRotator rng clamping", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("clamps out-of-range rng results instead of indexing out of bounds", () => {
        const config = writeConfig({
            providers: { p: { strategy: "random", keys: [{ key: "k1" }, { key: "k2" }] } },
        });

        expect(new KeyRotator(config, () => 1.0).pickKey("p", 1000)).toBe("k2");
        expect(new KeyRotator(config, () => 5).pickKey("p", 1000)).toBe("k2");
        expect(new KeyRotator(config, () => -0.5).pickKey("p", 1000)).toBe("k1");
        expect(new KeyRotator(config, () => Number.NaN).pickKey("p", 1000)).toBe("k1");
    });
});

describe("credentialStoreWithRotation options forwarding", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("forwards AuthOperationOptions to the base store on both paths", async () => {
        const received: Array<unknown> = [];
        const base: CredentialStore = {
            read: async (providerId: string, options?: unknown) => {
                received.push([providerId, options]);
                return undefined;
            },
            list: async () => [],
            modify: async () => undefined,
            delete: async () => undefined,
        };
        const signal = { aborted: false };
        const config = writeConfig(shapeWith([{ key: "k1", disabled: false, recoverAt: null }]));
        const rotator = new KeyRotator(config);
        const wrapped = credentialStoreWithRotation(base, rotator, config);

        await wrapped.read("p", signal as never);
        await wrapped.read("unconfigured", signal as never);

        expect(received).toEqual([
            ["p", signal],
            ["unconfigured", signal],
        ]);
    });
});

describe("KeyRotator rng sampling contract", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("samples the injected rng exactly once per pick and uses that single sample", () => {
        const config = writeConfig({
            providers: { p: { strategy: "random", keys: [{ key: "k1" }, { key: "k2" }, { key: "k3" }] } },
        });
        // 序列 rng：验证单次采样——若实现采样两次，首次 0.9 会被有限性检查消耗、
        // 索引误用 0.1 → 返回 k1 而非 floor(0.9*3)=2 → k3
        const draws = [0.9, 0.1];
        const rotator = new KeyRotator(config, () => draws.shift() ?? 0);
        expect(rotator.pickKey("p", 1000)).toBe("k3");
        expect(draws).toHaveLength(1); // 仅消耗一个样本（若双采样则两样本都被消耗且返回 k1）
    });

    it("stays safe when the single sampled rng value is NaN or ±Infinity", () => {
        const config = writeConfig({
            providers: { p: { strategy: "random", keys: [{ key: "k1" }, { key: "k2" }] } },
        });

        expect(new KeyRotator(config, () => Number.NaN).pickKey("p", 1000)).toBe("k1");
        expect(new KeyRotator(config, () => Number.POSITIVE_INFINITY).pickKey("p", 1000)).toBe("k1");
    });
});

describe("prototype-member provider ids", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("treats Object.prototype member names as unconfigured instead of crashing on prototype lookups", () => {
        const rotator = new KeyRotator(writeConfig({ providers: {} }));
        // shape.providers["toString"] 命中原型函数（truthy）时旧实现抛 TypeError
        expect(() => rotator.pickKey("toString", 1000)).not.toThrow();
        expect(rotator.pickKey("toString", 1000)).toBeUndefined();
        expect(rotator.pickKey("constructor", 1000)).toBeUndefined();
        expect(rotator.pickKey("hasOwnProperty", 1000)).toBeUndefined();
    });

    it("wrapper read stays safe for prototype-member provider ids", async () => {
        const base: CredentialStore = {
            read: async () => ({ type: "api_key", key: "orig" } as Credential),
            list: async () => [],
            modify: async () => undefined,
            delete: async () => undefined,
        };
        const config = writeConfig(shapeWith([{ key: "k1" }]));
        const wrapped = credentialStoreWithRotation(base, new KeyRotator(config), config);

        await expect(wrapped.read("toString")).resolves.toEqual({ type: "api_key", key: "orig" });
    });
});

describe("round-robin fairness under multi-read requests", () => {
    beforeEach(() => {
        state.files.clear();
    });

    it("reuses the picked key within the rapid re-read window so checkAuth+stream share one key", () => {
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }]));
        const rotator = new KeyRotator(config);

        // 同一请求：checkAuth 与实际调用间隔极短 → 复用同一 key
        expect(rotator.pickKey("p", 1000)).toBe("k1");
        expect(rotator.pickKey("p", 1040)).toBe("k1");
        // 新请求（窗口外）→ 轮换
        expect(rotator.pickKey("p", 1200)).toBe("k2");
        expect(rotator.pickKey("p", 1240)).toBe("k2");
    });

    it("does not reuse a key that got disabled inside the reuse window", () => {
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        }));
        const rotator = new KeyRotator(config);

        expect(rotator.pickKey("p", 1000)).toBe("k1");
        expect(rotator.reportProviderError("p", "Error 429", 1010)).toBe(true); // k1 禁用
        // 复用窗口内但 k1 已禁用 → 不得复用，立即换 k2
        expect(rotator.pickKey("p", 1020)).toBe("k2");
    });

    it("serves both keys fairly when every request performs two reads", () => {
        const config = writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }]));
        const rotator = new KeyRotator(config);

        // 模拟直连路径：每请求 2 次 read（checkAuth + streamSimple），请求间隔 200ms
        const served: Array<string | undefined> = [];
        for (let base = 1000; base < 2000; base += 200) {
            served.push(rotator.pickKey("p", base), rotator.pickKey("p", base + 10));
        }
        expect(served).toEqual(["k1", "k1", "k2", "k2", "k1", "k1", "k2", "k2", "k1", "k1"]);
    });
});

describe("error attribution window (round 4)", () => {
    // pick 与错误上报通常间隔数秒（429 即时拒绝 + 上游 retry backoff），窗口应覆盖；
    // 超窗的晚到错误无法确定属于哪个 key（并发请求可能已推进轮询），
    // 放弃禁用比误禁健康 key 更安全——误禁会级联到整组回退。
    const NOW = 1_000_000;

    beforeEach(() => {
        state.files.clear();
    });

    function fresh() {
        return new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        })));
    }

    it("disables the picked key when the error arrives within the attribution window", () => {
        const rotator = fresh();
        rotator.pickKey("p", NOW); // lastPick = k1

        expect(rotator.reportProviderError("p", "Error 429", NOW + 5_000)).toBe(true);
        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].disabled).toBe(true);
    });

    it("abandons attribution when the error arrives after the attribution window", () => {
        const rotator = fresh();
        rotator.pickKey("p", NOW); // lastPick = k1，但 11s 后 lastPick 可能已被并发请求改写

        expect(rotator.reportProviderError("p", "Error 429", NOW + 11_000)).toBe(false);
        const persisted = JSON.parse(state.files.get(FILE)!.content);
        expect(persisted.providers.p.keys[0].disabled).toBe(false);
    });
});

describe("rng sampling contract in round-robin mode", () => {
    it("does not consume rng for round-robin providers", () => {
        let draws = 0;
        const rotator = new KeyRotator(
            writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }])),
            () => {
                draws += 1;
                return 0;
            },
        );

        rotator.pickKey("p", 1000);
        rotator.pickKey("p", 5000); // 超出复用窗口，走轮转

        expect(draws).toBe(0);
    });
});

describe("error attribution boundary & abort handling", () => {
    const NOW = 2_000_000;

    beforeEach(() => {
        state.files.clear();
    });

    function fresh() {
        return new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        })));
    }

    it("still attributes an error arriving exactly at the attribution window", () => {
        const rotator = fresh();
        rotator.pickKey("p", NOW);

        // 恰好等于窗口：> 为严格大于，边界值仍可归因（防有人改成 >= 静默收紧）
        expect(rotator.reportProviderError("p", "Error 429", NOW + 10_000)).toBe(true);
    });

    it("passes through and skips rotation state when the request signal is already aborted", async () => {
        const original: Credential = { type: "api_key", key: "original" } as Credential;
        const base: CredentialStore = {
            read: async () => original,
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        const rotator = fresh();
        const wrapped = credentialStoreWithRotation(base, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));
        const controller = new AbortController();
        controller.abort();

        // 已中止的请求不该推进轮询状态（lastPick/计数器）：signal 中止传播，
        // 语义与 pi-ai InMemoryCredentialStore.read 的 throwIfAborted 对齐
        await expect(wrapped.read("p", { signal: controller.signal })).rejects.toThrow();
        expect(rotator.reportProviderError("p", "Error 429", NOW + 1_000)).toBe(false);
    });
});

describe("disabledExtensions hot-passthrough", () => {
    // isExtensionDisabled 有 1s TTL 缓存（模块级、跨用例存活）：用 fake timers
    // 推进共享时钟，保证每个用例都从缓存过期态开始（否则前序用例的禁用缓存
    // 在真实时钟的毫秒级间隔内泄漏到后续用例）。
    beforeEach(() => {
        state.files.clear();
        state.configRaw = { resources: undefined };
        state.configGetThrows = false;
        vi.useFakeTimers();
        fakeClock += 10_000;
        vi.setSystemTime(fakeClock);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    function fresh() {
        return new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        })));
    }

    function baseSpy() {
        const calls: string[] = [];
        const store: CredentialStore = {
            read: async (providerId: string) => {
                calls.push(`read:${providerId}`);
                return { type: "api_key", key: "original" } as Credential;
            },
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        return { store, calls };
    }

    it("passes through without advancing rotation when the extension is disabled (case-insensitive)", async () => {
        state.configRaw = { resources: { disabledExtensions: ["KEY-Rotator"] } };
        const rotator = fresh();
        const { store, calls } = baseSpy();
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toMatchObject({ key: "original" });
        expect(calls).toEqual(["read:p"]);
    });

    it("treats a non-array disabledExtensions hand-edit as not-disabled instead of throwing", async () => {
        // 手改 application.json 写成非数组时 ?? [] 不生效，includes 抛 TypeError
        // 会把全部凭据读取炸掉（上游包装成 ModelsError("auth")）。
        state.configRaw = { resources: { disabledExtensions: 5 } };
        const rotator = fresh();
        const { store, calls } = baseSpy();
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        // 命中轮换后为 env 合并读一次底层 store（返回无 env 的 api_key → 不附 env）
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(calls).toEqual(["read:p"]);
    });

    it("treats a configManager failure as not-disabled instead of throwing", async () => {
        state.configGetThrows = true;
        const rotator = fresh();
        const { store, calls } = baseSpy();
        const wrapped = credentialStoreWithRotation(store, rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(calls).toEqual(["read:p"]);
    });

    it("skips error attribution while the extension is disabled", () => {
        state.configRaw = { resources: { disabledExtensions: ["key-rotator"] } };
        const rotator = fresh();
        rotator.pickKey("p", Date.now()); // 禁用前的残留 lastPick

        expect(rotator.reportProviderError("p", "Error 429", Date.now() + 1_000)).toBe(false);
    });
});

describe("disabledExtensions TTL cache", () => {
    beforeEach(() => {
        state.files.clear();
        state.configRaw = { resources: undefined };
        state.configGetThrows = false;
        vi.useFakeTimers();
        fakeClock += 10_000;
        vi.setSystemTime(fakeClock);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    function fresh() {
        return new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }], {
            autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 10 },
        })));
    }

    function baseSpy() {
        const store: CredentialStore = {
            read: async () => ({ type: "api_key", key: "original" } as Credential),
            list: async () => [],
            modify: async () => undefined,
            delete: async () => {},
        };
        return store;
    }

    it("reuses the cached value inside the TTL window (config change is not re-read)", async () => {
        const rotator = fresh();
        const wrapped = credentialStoreWithRotation(baseSpy(), rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        // 首读：查一次 configManager（缓存 miss）
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(state.configGets).toBe(1);

        // 缓存命中期内改为禁用：不重查 config，热路径继续轮换
        state.configRaw = { resources: { disabledExtensions: ["key-rotator"] } };
        vi.setSystemTime(fakeClock + 500);
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k2" });
        expect(state.configGets).toBe(1);
    });

    it("re-reads config after the TTL expires (hot-disable lands within at most 1s)", async () => {
        const rotator = fresh();
        const wrapped = credentialStoreWithRotation(baseSpy(), rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(state.configGets).toBe(1);

        state.configRaw = { resources: { disabledExtensions: ["key-rotator"] } };
        vi.setSystemTime(fakeClock + 1_000); // 恰好到达 TTL：严格小于才命中缓存
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "original" });
        expect(state.configGets).toBe(2);
    });

    it("does not cache a configManager failure (next call retries the read)", async () => {
        const rotator = fresh();
        const wrapped = credentialStoreWithRotation(baseSpy(), rotator, new KeyRotatorConfig(fixtureCredentials(FILE)));

        state.configGetThrows = true;
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "k1" });
        expect(state.configGets).toBe(0);

        // 配置层恢复后（未推进时钟，仍在潜在 TTL 内）：异常未被缓存，立即回到正常判定
        state.configGetThrows = false;
        state.configRaw = { resources: { disabledExtensions: ["key-rotator"] } };
        await expect(wrapped.read("p")).resolves.toEqual({ type: "api_key", key: "original" });
        expect(state.configGets).toBe(1);
    });
});

describe("thaw persistence reference invariant (round 9)", () => {
    it("persists the thaw via the same mutated reference instead of re-reading config", () => {
        // 与 reportProviderError 的引用不变量同构：跨进程外部写入落在
        // mutation 与 save 的 get() 之间时，重新 get() 会拿到不含解冻的盘态，
        // 解冻静默丢失。save 必须使用 mutation 所在的同一引用。
        const shapeA = shapeWith([{ key: "k1", disabled: true, recoverAt: 5000 }]);
        let gets = 0;
        const calls: Array<{ savedWith: KeyRotatorConfigShape }> = [];
        const config = {
            get: () => {
                gets += 1;
                return gets <= 2 ? shapeA : shapeWith([{ key: "k1", disabled: true, recoverAt: 5000 }]);
            },
            save: (saved: KeyRotatorConfigShape) => calls.push({ savedWith: saved }),
        } as unknown as KeyRotatorConfig;
        const rotator = new KeyRotator(config);

        // pick#1（get#1→A）：全部禁用且未到点 → 抛错（不回退）
        expect(() => rotator.pickKey("p", 1000)).toThrow(/provider "p"/);
        // pick#2（get#2→A）：k1 到点解冻（mutation A）→ save(A)
        expect(rotator.pickKey("p", 6000)).toBe("k1");

        expect(calls).toHaveLength(1);
        expect(calls[0]!.savedWith).toBe(shapeA);
        expect(calls[0]!.savedWith.providers.p!.keys[0]!.disabled).toBe(false);
    });
});

describe("reuse window boundary (round 9)", () => {
    it("rotates when the second read arrives exactly at the reuse window edge", () => {
        const rotator = new KeyRotator(writeConfig(shapeWith([{ key: "k1" }, { key: "k2" }])));

        // 恰好 100ms：复用条件是严格小于，边界值不复活旧 key（防 > 被改成 >= 静默收紧）
        expect(rotator.pickKey("p", 1000)).toBe("k1");
        expect(rotator.pickKey("p", 1100)).toBe("k2");
    });
});
