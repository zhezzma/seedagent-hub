// tests/agent/extension/vendor-install.test.ts
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    configureVendorInstall,
    createGithubVendorInstaller,
    fetchNpmLatestVersion,
    isBlockedVendorIp,
    sweepStaging,
} from "@/shared/vendor-install.js";
import {
    resolveNpmClosure,
    satisfiesSemver,
} from "@/shared/npm-closure-install.js";

const tmpDirs: string[] = [];
afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const FAKE_COMMIT = "1a2b3c4d5e6f7890a1b2c3d4e5f6a7b8c9d0e1f2";

describe("isBlockedVendorIp TUN Fake-IP handling", () => {
    it("blocks 198.18.0.0/15 as raw literal but permits it for DNS-resolved hostnames", () => {
        expect(isBlockedVendorIp("198.18.0.85")).toBe(true);
        expect(isBlockedVendorIp("198.18.0.85", { allowTunFakeIp: true })).toBe(false);
        expect(isBlockedVendorIp("127.0.0.1", { allowTunFakeIp: true })).toBe(true);
        expect(isBlockedVendorIp("192.168.1.1", { allowTunFakeIp: true })).toBe(true);
    });
});

describe("createGithubVendorInstaller", () => {
    it("fetchLatestCommit 统一携带 Accept 与 User-Agent 请求头", async () => {
        const seenHeaders: Array<Record<string, string>> = [];
        const fetchImpl = (async (_url: string, init?: RequestInit) => {
            seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
            return { ok: true, status: 200, json: async () => [{ sha: FAKE_COMMIT }] } as unknown as Response;
        }) as unknown as typeof fetch;

        const installer = createGithubVendorInstaller({
            repo: "owner/demo",
            vendorDir: "demo",
            label: "demo 技能包",
            extracts: [{ subpath: "skills" }],
        });

        expect(await installer.fetchLatestCommit(fetchImpl)).toBe(FAKE_COMMIT);
        expect(seenHeaders[0]).toEqual({
            Accept: "application/vnd.github+json",
            "User-Agent": "seedagent-demo-extension",
        });
    });

    it("isInstalled 回调与 status.json 取交集判定安装态", () => {
        const installDir = makeTemp("gh-vendor-is-installed-");
        const installer = createGithubVendorInstaller({
            repo: "owner/demo",
            vendorDir: "demo",
            label: "demo 技能包",
            extracts: [{ subpath: "skills" }],
            isInstalled: (cDir) => existsSync(join(cDir, "sentinel")),
        });
        const cDir = installer.contentDir(installDir);
        mkdirSync(cDir, { recursive: true });
        writeFileSync(join(cDir, "status.json"), JSON.stringify({ commit: FAKE_COMMIT }), "utf8");

        expect(installer.readStatus(installDir)).toEqual({ installed: false });
        writeFileSync(join(cDir, "sentinel"), "ok", "utf8");
        expect(installer.readStatus(installDir)).toEqual({ installed: true, commit: FAKE_COMMIT });
    });

    it("envDirVar 在设置时覆盖默认安装目录", () => {
        const envKey = "SEEDAGENT_TEST_VENDOR_DIR_6A";
        const customDir = makeTemp("gh-vendor-env-");
        const installer = createGithubVendorInstaller({
            repo: "owner/demo",
            vendorDir: "demo",
            envDirVar: envKey,
            label: "demo 技能包",
            extracts: [{ subpath: "skills" }],
        });
        try {
            process.env[envKey] = customDir;
            expect(installer.installDir()).toBe(customDir);
        } finally {
            delete process.env[envKey];
        }
    });
});

function makeRegistryFetch(packuments: Record<string, Record<string, { dependencies?: Record<string, string> }>>): typeof fetch {
    return (async (url: string) => {
        const name = url.replace(/^https:\/\/registry\.test\//, "");
        const versions = packuments[name];
        if (!versions) return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
        const shaped: Record<string, unknown> = {};
        for (const [ver, meta] of Object.entries(versions)) {
            shaped[ver] = {
                dependencies: meta.dependencies ?? {},
                dist: { tarball: `https://registry.test/${name}/-/${name}-${ver}.tgz` },
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ versions: shaped }),
        } as unknown as Response;
    }) as unknown as typeof fetch;
}

describe("satisfiesSemver 与 range 正则一致性", () => {
    it("caret / tilde / gte 统一支持 v 前缀", () => {
        expect(satisfiesSemver("1.4.0", "^v1.2.3")).toBe(true);
        expect(satisfiesSemver("2.0.0", "^v1.2.3")).toBe(false);
        expect(satisfiesSemver("1.2.9", "~v1.2.3")).toBe(true);
        expect(satisfiesSemver("1.3.0", "~v1.2.3")).toBe(false);
        expect(satisfiesSemver("1.5.0", ">=v1.2.3")).toBe(true);
        expect(satisfiesSemver("1.2.2", ">=v1.2.3")).toBe(false);
    });

    it("resolveNpmClosure 拒绝 semver.validRange 无法解析的非法 range", async () => {
        for (const badRange of ["not-a-range", "1.2.3.4", "invalid@@version", "^1.2.3.4"]) {
            const fetchImpl = makeRegistryFetch({
                root: { "1.0.0": { dependencies: { leaf: badRange } } },
                leaf: { "1.0.0": {} },
            });
            await expect(
                resolveNpmClosure(fetchImpl, "https://registry.test", "root", "1.0.0"),
            ).rejects.toThrow("不支持的 range 语法");
        }
    });
});

describe("resolveNpmClosure 菱形依赖求交集", () => {
    it("相容菱形依赖：对多个父依赖 range 求交集选出最高稳定版而非误报冲突", async () => {
        const fetchImpl = makeRegistryFetch({
            root: { "1.0.0": { dependencies: { a: "^1.0.0", b: "^1.0.0" } } },
            a: { "1.0.0": { dependencies: { shared: "^1.0.0" } } },
            b: { "1.0.0": { dependencies: { shared: "~1.2.0" } } },
            shared: {
                "1.0.0": {},
                "1.2.0": {},
                "1.2.4": {},
                "1.2.5-beta.1": {},
                "1.5.0": {},
            },
        });

        const closure = await resolveNpmClosure(fetchImpl, "https://registry.test", "root", "1.0.0");
        expect(closure.get("root")?.version).toBe("1.0.0");
        expect(closure.get("a")?.version).toBe("1.0.0");
        expect(closure.get("b")?.version).toBe("1.0.0");
        // 同时满足 ^1.0.0 与 ~1.2.0 的最高稳定版为 1.2.4（跳过 prerelease 1.2.5-beta.1，也不误选 1.5.0 冲突）
        expect(closure.get("shared")?.version).toBe("1.2.4");
    });

    it("相容菱形依赖支持带 v 前缀的 ^v / ~v 语法", async () => {
        const fetchImpl = makeRegistryFetch({
            root: { "1.0.0": { dependencies: { a: "^v1.0.0", b: "~v1.0.0" } } },
            a: { "1.0.2": { dependencies: { leaf: ">=v2.0.0" } } },
            b: { "1.0.1": { dependencies: { leaf: "~v2.1.0" } } },
            leaf: { "2.0.0": {}, "2.1.3": {}, "2.3.0": {} },
        });
        const closure = await resolveNpmClosure(fetchImpl, "https://registry.test", "root", "1.0.0");
        expect(closure.get("leaf")?.version).toBe("2.1.3");
    });

    it("不相容菱形依赖（交集为空）明确报版本冲突", async () => {
        const fetchImpl = makeRegistryFetch({
            root: { "1.0.0": { dependencies: { a: "^1.0.0", b: "^1.0.0" } } },
            a: { "1.0.0": { dependencies: { shared: "^1.0.0" } } },
            b: { "1.0.0": { dependencies: { shared: "^2.0.0" } } },
            shared: { "1.5.0": {}, "2.1.0": {} },
        });
        await expect(
            resolveNpmClosure(fetchImpl, "https://registry.test", "root", "1.0.0"),
        ).rejects.toThrow("依赖版本冲突");
    });

    it("fetchNpmPackument 携带带权重回退的 Accept 头以兼容严格内容协商的私有 registry", async () => {
        const seenHeaders: Array<Record<string, string>> = [];
        const fetchImpl = (async (_url: string, init?: RequestInit) => {
            seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
            return {
                ok: true,
                status: 200,
                json: async () => ({ "dist-tags": { latest: "1.2.3" } }),
            } as unknown as Response;
        }) as unknown as typeof fetch;

        expect(await fetchNpmLatestVersion(fetchImpl, "https://registry.test", "demo")).toBe("1.2.3");
        expect(seenHeaders[0]?.Accept).toBe("application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*");
    });
});

describe("sweepStaging 残留清扫", () => {
    it("同时清扫 .staging-* 与 .backup-* 残留，保留正常载荷与其他隐藏条目", () => {
        const dir = makeTemp("vendor-sweep-");
        mkdirSync(join(dir, ".staging-100-1"), { recursive: true });
        writeFileSync(join(dir, ".staging-100-1", "partial.tgz"), "x");
        mkdirSync(join(dir, ".backup-100-2"), { recursive: true });
        writeFileSync(join(dir, ".backup-100-2", "old.txt"), "old");
        writeFileSync(join(dir, ".backup-file"), "stale");
        mkdirSync(join(dir, "content"), { recursive: true });
        writeFileSync(join(dir, ".keep"), "ok");

        sweepStaging(dir);

        expect(existsSync(join(dir, ".staging-100-1"))).toBe(false);
        expect(existsSync(join(dir, ".backup-100-2"))).toBe(false);
        expect(existsSync(join(dir, ".backup-file"))).toBe(false);
        expect(existsSync(join(dir, "content"))).toBe(true);
        expect(existsSync(join(dir, ".keep"))).toBe(true);
    });

    it("目标目录不存在时静默返回不抛错", () => {
        expect(() => sweepStaging(join(makeTemp("vendor-sweep-none-"), "missing"))).not.toThrow();
    });

    it("单条残留 rmSync 失败（如 Windows 文件占用 EBUSY）记 warn 告警且不中断其余残留清扫与后续安装", () => {
        const dir = makeTemp("vendor-sweep-ebusy-");
        const lockedBackup = join(dir, ".backup-100-locked");
        const cleanStaging = join(dir, ".staging-100-ok");
        mkdirSync(lockedBackup, { recursive: true });
        mkdirSync(cleanStaging, { recursive: true });

        const warnSpy = vi.fn();
        configureVendorInstall({ warn: warnSpy });
        try {
            const flakyRm: typeof rmSync = ((target, options) => {
                if (String(target) === lockedBackup) {
                    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
                }
                return rmSync(target, options);
            }) as typeof rmSync;

            expect(() => sweepStaging(dir, flakyRm)).not.toThrow();
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(String(warnSpy.mock.calls[0]?.[0])).toContain(lockedBackup);
            // 被锁目录保留，其余可删残留照常清理干净
            expect(existsSync(lockedBackup)).toBe(true);
            expect(existsSync(cleanStaging)).toBe(false);
        } finally {
            configureVendorInstall({ warn: (msg) => console.warn(msg) });
        }
    });
});
