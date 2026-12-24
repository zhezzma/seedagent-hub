import { fixtureCredentials } from "./credential-fixture.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, mockWarn } = vi.hoisted(() => ({
    state: {
        files: new Map<string, { content: string; mtime: number }>(),
        writes: [] as Array<{ path: string; content: string; mode?: number }>,
        statMode: 0o100600,
        readCount: 0,
    },
    mockWarn: vi.fn(),
}));

vi.mock("node:fs", () => ({
    mkdirSync: vi.fn(),
    existsSync: vi.fn((path: string) => state.files.has(path)),
    readFileSync: vi.fn((path: string) => {
        state.readCount += 1;
        const entry = state.files.get(path);
        if (!entry) throw new Error(`ENOENT: ${path}`);
        return entry.content;
    }),
    statSync: vi.fn((path: string) => {
        const entry = state.files.get(path);
        if (!entry) throw new Error(`ENOENT: ${path}`);
        return { mtimeMs: entry.mtime, mode: state.statMode };
    }),
    writeFileSync: vi.fn((path: string, content: string, options?: { mode?: number }) => {
        state.writes.push({ path, content, mode: options?.mode });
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

const FILE = "/tmp/key-rotator-test/config.json";

describe("key-rotator config", () => {
    beforeEach(() => {
        state.files.clear();
        state.writes.length = 0;
        state.readCount = 0;
        state.statMode = 0o100600;
    });

    it("uses only host credential JSON and will not save after a host decrypt failure",()=>{
        const shape={providers:{p:{strategy:"round-robin" as const,keys:[{key:"synthetic-key",disabled:false,recoverAt:null}]}}};
        const readJson=vi.fn(<T,>(relative:string):T|undefined=>{expect(relative).toBe("key-rotator.json");return shape as T;});
        const writeJson=vi.fn();
        const config=new KeyRotatorConfig({readJson,writeJson},mockWarn);
        expect(config.get()).toEqual(shape);
        config.save(shape);
        expect(writeJson).toHaveBeenCalledExactlyOnceWith("key-rotator.json",shape);
        readJson.mockImplementation(()=>{throw new Error("simulated host decrypt error");});
        expect(()=>config.get()).toThrow(/credential configuration unavailable/);
        expect(()=>config.save(shape)).toThrow(/credential configuration unavailable/);
        expect(writeJson).toHaveBeenCalledTimes(1);
        expect(state.readCount).toBe(0);
    });
    it("returns empty providers for a missing config file", () => {
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        expect(config.get()).toEqual({ providers: {} });
    });

    it("parses an existing config file", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    "glm-coding": {
                        strategy: "round-robin",
                        autoDisable: { matchText: "429", recover: "until-midnight", fixedMinutes: 30 },
                        keys: [{ key: "k1", disabled: false, recoverAt: null }],
                    },
                },
            }),
            mtime: 100,
        });

        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        const shape = config.get();
        expect(shape.providers["glm-coding"]?.keys).toEqual([{ key: "k1", disabled: false, recoverAt: null }]);
        expect(shape.providers["glm-coding"]?.autoDisable).toEqual({
            matchText: "429",
            recover: "until-midnight",
            fixedMinutes: 30,
        });
    });

    it("uses host credentials on every get() without a plaintext cache", () => {
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));

        config.get();
        config.get();
        config.get();

        expect(state.readCount).toBe(3);
    });

    it("re-reads when the file mtime changes (external edits picked up)", () => {
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        config.get();

        state.files.set(FILE, {
            content: JSON.stringify({ providers: { p1: { strategy: "random", keys: [] } } }),
            mtime: 200,
        });
        expect(config.get().providers.p1?.strategy).toBe("random");
        expect(state.readCount).toBe(2);
    });

    it("save() delegates atomically to the host and re-reads current values", async () => {
        const fs = await import("node:fs");
        vi.mocked(fs.mkdirSync).mockClear();
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        const before = state.readCount;

        const shape = { providers: { p1: { strategy: "round-robin" as const, keys: [{ key: "k", disabled: false, recoverAt: null }] } } };
        config.save(shape);

        expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith("/tmp/key-rotator-test", { recursive: true });
        expect(state.writes).toHaveLength(1);
        expect(config.get()).toEqual(shape);
        expect(state.readCount).toBe(before + 2);
        // 磁盘内容也确实是新配置
        expect(JSON.parse(state.files.get(FILE)!.content)).toEqual(shape);
    });

    it("rejects corrupt credential data, logs safe warning and flags isCorrupted()", () => {
        mockWarn.mockClear();
        state.files.set(FILE, { content: "{ not valid json", mtime: 100 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE), mockWarn);

        expect(() => config.get()).toThrow(/credential configuration unavailable/);
        expect(config.isCorrupted()).toBe(true);
        expect(mockWarn).toHaveBeenCalledTimes(1);

        // 文件修复后（即便同 mtime）恢复正常且 isCorrupted() 复位
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        expect(config.get()).toEqual({ providers: {} });
        expect(config.isCorrupted()).toBe(false);
    });

    it("host reports missing file (undefined), not corrupted", async () => {
        const fs = await import("node:fs");
        vi.mocked(fs.existsSync).mockClear();
        vi.mocked(fs.statSync).mockClear();

        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        expect(config.get()).toEqual({ providers: {} });
        expect(config.isCorrupted()).toBe(false);
        expect(vi.mocked(fs.existsSync)).not.toHaveBeenCalled();
        expect(vi.mocked(fs.statSync)).not.toHaveBeenCalled();
    });
});

describe("key-rotator config shape sanitization", () => {
    beforeEach(() => {
        state.files.clear();
        state.writes.length = 0;
        state.readCount = 0;
        state.statMode = 0o100600;
    });

    it("drops provider entries whose keys is missing or not an array", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    broken1: { strategy: "random" },
                    broken2: { keys: "k1,k2" },
                    broken3: "garbage",
                    good: { strategy: "round-robin", keys: [{ key: "k1", disabled: false, recoverAt: null }] },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(Object.keys(shape.providers)).toEqual(["good"]);
    });

    it("drops key entries with non-string or empty key and fixes wrong field types", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "chaos",
                        autoDisable: { matchText: 42, recover: "forever", fixedMinutes: -5 },
                        keys: [
                            { key: "ok", disabled: "yes", recoverAt: "soon" },
                            { disabled: true, recoverAt: null },
                            { key: "" },
                            { key: 42 },
                        ],
                    },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(shape.providers.p).toEqual({
            strategy: "round-robin", // 非法枚举回落
            keys: [{ key: "ok", disabled: false, recoverAt: null }], // 非法 entry 丢弃、类型修正
        });
        expect(shape.providers.p.autoDisable).toBeUndefined(); // 畸形策略整体丢弃
    });

    it("returns a frozen empty shape when the file is missing", () => {
        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(Object.isFrozen(shape)).toBe(true);
    });

    it("returns empty providers when statSync fails after existsSync (real TOCTOU branch)", async () => {
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        // 模拟真实 TOCTOU：existsSync 通过后、statSync 执行时文件被外部删除。
        // 只重写一次 statSync 让它抛 ENOENT，命中实现中外层 try 的防护分支。
        const { statSync } = await import("node:fs");
        vi.mocked(statSync).mockImplementationOnce(() => {
            throw new Error("ENOENT: file vanished");
        });
        expect(config.get()).toEqual({ providers: {} });
    });
});

describe("key-rotator config persistence hardening", () => {
    beforeEach(() => {
        state.files.clear();
        state.writes.length = 0;
        state.readCount = 0;
        state.statMode = 0o100600;
    });

    it("writes the config with an explicit 0600 mode when the file does not exist yet", () => {
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        config.save({ providers: { p: { strategy: "round-robin", keys: [{ key: "k1", disabled: false, recoverAt: null }] } } });

        expect(state.writes).toHaveLength(1);
        expect(state.writes[0]!.mode).toBe(0o600);
    });

    it("keeps the existing file mode when replacing it atomically", () => {
        state.statMode = 0o100640;
        state.files.set(FILE, { content: JSON.stringify({ providers: {} }), mtime: 100 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        config.save({ providers: {} });

        expect(state.writes[0]!.mode).toBe(0o640);
    });

    it("dedupes duplicate key entries so a rotated-out duplicate cannot keep serving", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        keys: [
                            { key: "dup", disabled: false, recoverAt: null },
                            { key: "dup", disabled: true, recoverAt: 123 },
                            { key: "other", disabled: false, recoverAt: null },
                        ],
                    },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(shape.providers.p!.keys).toEqual([
            { key: "dup", disabled: false, recoverAt: null },
            { key: "other", disabled: false, recoverAt: null },
        ]);
    });

    it("drops non-finite recoverAt values instead of freezing a key forever", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        keys: [{ key: "k1", disabled: true, recoverAt: JSON.parse("1e999") }],
                    },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        // Infinity 恢复时间无意义：清为 null（转入手动禁用语义），保留用户显式的 disabled 意图
        expect(shape.providers.p!.keys).toEqual([{ key: "k1", disabled: true, recoverAt: null }]);
    });

    it("drops autoDisable whose matchText is blank-only or whose fixedMinutes is negative", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p1: { strategy: "round-robin", autoDisable: { matchText: "   ", recover: "fixed", fixedMinutes: 10 }, keys: [{ key: "k1" }] },
                    p2: { strategy: "round-robin", autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: -5 }, keys: [{ key: "k1" }] },
                    p3: { strategy: "round-robin", autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: JSON.parse("1e999") }, keys: [{ key: "k1" }] },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(shape.providers.p1!.autoDisable).toBeUndefined();
        expect(shape.providers.p2!.autoDisable).toBeUndefined();
        expect(shape.providers.p3!.autoDisable).toBeUndefined();
    });

    it("skips dangerous provider ids from JSON payloads", () => {
        const raw = `{"providers":{"__proto__":{"keys":[{"key":"x"}]},"real":{"keys":[{"key":"k1"}]}}}`;
        state.files.set(FILE, { content: raw, mtime: 100 });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(Object.keys(shape.providers)).toEqual(["real"]);
        // 原型未被污染：跳过危险键后 providers 仍是普通对象
        expect(Object.getPrototypeOf(shape.providers)).toBe(Object.prototype);
    });
});

describe("key-rotator config numeric & size hardening", () => {
    beforeEach(() => {
        state.files.clear();
        state.writes.length = 0;
        state.readCount = 0;
        state.statMode = 0o100600;
    });

    it("treats recoverAt beyond the Date-safe range as corrupted (manual-disable semantics, no Invalid Date)", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: { strategy: "round-robin", keys: [{ key: "k1", disabled: true, recoverAt: 1e308 }] },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(shape.providers.p!.keys).toEqual([{ key: "k1", disabled: true, recoverAt: null }]);
    });

    it("drops autoDisable whose fixedMinutes exceeds the sane bound (computeRecoverAt overflow guard)", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: { strategy: "round-robin", autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 1e308 }, keys: [{ key: "k1" }] },
                },
            }),
            mtime: 100,
        });

        expect(new KeyRotatorConfig(fixtureCredentials(FILE)).get().providers.p!.autoDisable).toBeUndefined();
    });

    it("rejects zero or negative fixedMinutes (including -0) as a no-op policy", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p1: { strategy: "round-robin", autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 0 }, keys: [{ key: "k1" }] },
                    p2: { strategy: "round-robin", autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: -0 }, keys: [{ key: "k1" }] },
                },
            }),
            mtime: 100,
        });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        expect(shape.providers.p1!.autoDisable).toBeUndefined();
        expect(shape.providers.p2!.autoDisable).toBeUndefined();
    });

    it("strips zero-width and BOM characters from key strings", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: { strategy: "round-robin", keys: [{ key: "\u200Bsecret\uFEFF", disabled: false, recoverAt: null }] },
                },
            }),
            mtime: 100,
        });

        expect(new KeyRotatorConfig(fixtureCredentials(FILE)).get().providers.p!.keys).toEqual([
            { key: "secret", disabled: false, recoverAt: null },
        ]);
    });

    it("caps provider and key counts plus string lengths to bound hot-path parsing cost", () => {
        const providers: Record<string, unknown> = {};
        for (let i = 0; i < 1200; i++) {
            providers[`p${i}`] = {
                strategy: "round-robin",
                keys: [{ key: `k${i}`.padEnd(4200, "x"), disabled: false, recoverAt: null }], // 超长：应被丢弃
            };
        }
        state.files.set(FILE, { content: JSON.stringify({ providers }), mtime: 100 });

        const shape = new KeyRotatorConfig(fixtureCredentials(FILE)).get();
        const ids = Object.keys(shape.providers);
        expect(ids.length).toBeLessThanOrEqual(1000);
        // 所有 key 均超长 → entry 全部被拒
        expect(shape.providers[ids[0]!]!.keys).toEqual([]);

        // 合法长度保留
        providers.p0 = { strategy: "round-robin", keys: [{ key: "k".padEnd(4000, "x"), disabled: false, recoverAt: null }] };
        state.files.set(FILE, { content: JSON.stringify({ providers }), mtime: 200 });
        expect(new KeyRotatorConfig(fixtureCredentials(FILE)).get().providers.p0!.keys).toHaveLength(1);
    });
});

describe("config cache hardening (parse-failure / fixedMinutes bound)", () => {
    it("does not pin a parse-failure snapshot to the mtime cache", () => {
        // 读到半截文件（外部 in-place 写入的中间态）→ 解析失败；随后写完整内容
        // 但 mtime 落在同一时间戳粒度内：EMPTY 缓存不得遮蔽已修复的文件。
        state.files.set(FILE, { content: "{ broken", mtime: 500 });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        expect(() => config.get()).toThrow(/credential configuration unavailable/);

        state.files.set(FILE, {
            content: JSON.stringify({
                providers: { p: { strategy: "round-robin", keys: [{ key: "k1", disabled: false, recoverAt: null }] } },
            }),
            mtime: 500,
        });
        expect(config.get().providers.p?.keys).toHaveLength(1);
    });

    it("drops autoDisable policies with sub-minute fixedMinutes (no-op disable)", () => {
        // 1e-9 分钟 = 即禁即解：reportProviderError 返回 true 但 key 立即重新服役，
        // 自动禁用退化为自欺 no-op，与消毒层「语义损坏直接丢弃」的既有决策一致。
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 1e-9 },
                        keys: [{ key: "k1", disabled: false, recoverAt: null }],
                    },
                },
            }),
            mtime: 600,
        });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        expect(config.get().providers.p?.autoDisable).toBeUndefined();
    });
});

describe("config write/read parity", () => {
    it("accepts fixedMinutes exactly at the lower bound of 1", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        autoDisable: { matchText: "429", recover: "fixed", fixedMinutes: 1 },
                        keys: [{ key: "k1", disabled: false, recoverAt: null }],
                    },
                },
            }),
            mtime: 700,
        });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        expect(config.get().providers.p?.autoDisable).toEqual({ matchText: "429", recover: "fixed", fixedMinutes: 1 });
    });

    it("strips invisible characters from matchText during sanitization", () => {
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        autoDisable: { matchText: "429\u200C", recover: "fixed", fixedMinutes: 5 },
                        keys: [{ key: "k1", disabled: false, recoverAt: null }],
                    },
                },
            }),
            mtime: 800,
        });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        // 零宽字符混入会让 includes() 静默不命中，自动禁用形同关闭：消毒层必须清洗
        expect(config.get().providers.p?.autoDisable?.matchText).toBe("429");
    });

    it("falls back to 0600 when statting the existing file fails mid-save (TOCTOU)", async () => {
        const fs = await import("node:fs");
        state.files.set(FILE, { content: "{}", mtime: 900 });
        // existsSync 命中后、statSync 前文件被删：mode 解析失败应回落 0600，
        // 不阻断写入本身（自动禁用/解冻的持久化不能因竞态静默丢失）。
        vi.mocked(fs.statSync).mockImplementationOnce(() => {
            throw new Error("ENOENT: gone");
        });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));

        config.save({ providers: {} });

        expect(state.files.has(FILE)).toBe(true);
        vi.mocked(fs.statSync).mockRestore();
    });
});

describe("invisible character coverage (C0 control chars)", () => {
    it("strips C0 control characters (e.g. NUL) from keys and matchText", () => {
        // NUL 等控制字符不在 \s 也不在旧清洗集：静默存入后 key 字面发给 provider
        // 鉴权必败、matchText includes 永不命中——均是无报错的静默故障。
        state.files.set(FILE, {
            content: JSON.stringify({
                providers: {
                    p: {
                        strategy: "round-robin",
                        autoDisable: { matchText: "429\u0000", recover: "fixed", fixedMinutes: 5 },
                        keys: [{ key: "abc\u0000def", disabled: false, recoverAt: null }],
                    },
                },
            }),
            mtime: 1100,
        });
        const config = new KeyRotatorConfig(fixtureCredentials(FILE));
        const shape = config.get();
        expect(shape.providers.p?.keys[0]?.key).toBe("abcdef");
        expect(shape.providers.p?.autoDisable?.matchText).toBe("429");
    });
});
