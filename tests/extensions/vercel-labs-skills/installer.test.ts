// tests/extensions/vercel-labs-skills/installer.test.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import {
    fetchSkillsLatestVersion,
    installSkillsCli,
    readSkillsCliInstallStatus,
} from "@/extensions/vercel-labs-skills/installer.js";

const BASE = "https://registry.test";
const SKILLS_VERSION = "1.7.2";

function jsonResponse(body: unknown) {
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

interface PackageStub {
    versions: string[];
    latest?: string;
    deps?: Record<string, Record<string, string>>;
    integrity?: Record<string, string>;
}

async function buildPkgTgz(name: string): Promise<Buffer> {
    const entries: Record<string, string> = {
        "package/package.json": JSON.stringify({ name, version: "0.0.0-fake" }),
    };
    if (name === "skills") {
        entries["package/bin/cli.mjs"] = "// fake cli";
        entries["package/dist/cli.mjs"] = "// fake dist";
    }
    return makeTgzBuffer(entries);
}

function fakeFetch(
    stubs: Record<string, PackageStub>,
    opts: { rootOverride?: { version?: string }; corruptTarball?: boolean } = {},
) {
    const calls: string[] = [];
    const impl = (async (url: string) => {
        calls.push(url);
        const withoutBase = url.slice(BASE.length + 1);
        const segments = withoutBase.split("/");
        const rawSeg0 = decodeURIComponent(segments[0]!);
        const name = rawSeg0.includes("/")
            ? rawSeg0
            : rawSeg0.startsWith("@")
                ? `${rawSeg0}/${decodeURIComponent(segments[1] ?? "")}`
                : rawSeg0;
        const version = rawSeg0.includes("/") || !rawSeg0.startsWith("@") ? segments[1] : segments[2];
        const stub = stubs[name];
        if (!stub) {
            if (opts.corruptTarball) return tgzResponse(CORRUPT_TGZ_BUFFER);
            const file = url.split("/").pop()!.replace(/\.tgz$/, "");
            const [pkgName] = file.split(/-(?=\d)/);
            const resolvedName = pkgName === "fs-minipass" ? "@isaacs/fs-minipass" : pkgName;
            return tgzResponse(await buildPkgTgz(resolvedName));
        }
        if (!version) {
            const rootLatest =
                name === "skills" && opts.rootOverride?.version
                    ? opts.rootOverride.version
                    : (stub.latest ?? stub.versions[stub.versions.length - 1]);
            return jsonResponse({
                "dist-tags": { latest: rootLatest },
                versions: Object.fromEntries(stub.versions.map((v) => [v, {}])),
            });
        }
        return jsonResponse({
            dist: {
                tarball: `${BASE}/${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`,
                ...(stub.integrity?.[version] ? { integrity: stub.integrity[version] } : {}),
            },
            ...(stub.deps?.[version] ? { dependencies: stub.deps[version] } : {}),
        });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

function defaultStubs(): Record<string, PackageStub> {
    return {
        skills: { versions: [SKILLS_VERSION], latest: SKILLS_VERSION, deps: { [SKILLS_VERSION]: { tar: "^7.5.20", yaml: "^2.8.3" } } },
        tar: {
            versions: ["7.0.1", "7.5.20", "7.6.1", "8.0.0"],
            latest: "8.0.0",
            deps: {
                "7.6.1": { chownr: "^3.0.0", yallist: "^5.0.0", minipass: "^7.1.2", minizlib: "^3.1.0", "@isaacs/fs-minipass": "^4.0.0" },
            },
        },
        yaml: { versions: ["2.8.1", "2.8.3"], latest: "2.8.3" },
        chownr: { versions: ["3.0.0", "3.1.0"], latest: "3.1.0" },
        yallist: { versions: ["5.0.0"], latest: "5.0.0" },
        minipass: { versions: ["7.1.2"], latest: "7.1.2" },
        minizlib: { versions: ["3.0.0", "3.1.0"], latest: "3.1.0" },
        "@isaacs/fs-minipass": { versions: ["4.0.0", "4.0.1"], latest: "4.0.1" },
    };
}

describe("installSkillsCli", () => {
    it("SRI 下发且匹配时正常安装", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "skills-cli-test-"));
        const stubs = defaultStubs();
        // Match the exact gzip tarball produced for "tar"
        const tarBuf = await buildPkgTgz("tar");
        const matching = `sha512-${createHash("sha512").update(tarBuf).digest("base64")}`;
        stubs.tar = { ...stubs.tar, integrity: { "7.6.1": matching } };
        const baseFetch = fakeFetch(stubs).impl;
        const impl = (async (url: string, init?: RequestInit) => {
            if (url === `${BASE}/tar-7.6.1.tgz`) return tgzResponse(tarBuf);
            return baseFetch(url, init);
        }) as unknown as typeof fetch;
        await expect(installSkillsCli({ fetchImpl: impl, installDir, registryBase: BASE })).resolves.toBeTruthy();
    });

    it("SRI 不匹配中止安装且旧载荷原样保留", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "skills-cli-test-"));
        mkdirSync(join(installDir, "node_modules", "skills"), { recursive: true });
        writeFileSync(join(installDir, "node_modules", "skills", "package.json"), JSON.stringify({ name: "skills", version: "0.9.0" }), "utf8");
        const stubs = defaultStubs();
        stubs.tar = { ...stubs.tar, integrity: { "7.6.1": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" } };
        const { impl } = fakeFetch(stubs);
        await expect(installSkillsCli({ fetchImpl: impl, installDir, registryBase: BASE })).rejects.toThrow(/SRI|校验/);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "skills", "package.json"), "utf8")).version).toBe("0.9.0");
    });

    it("解压失败（半残风险）→ 原子顶替保住旧载荷且 staging 清扫", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "skills-cli-test-"));
        mkdirSync(join(installDir, "node_modules", "skills"), { recursive: true });
        writeFileSync(join(installDir, "node_modules", "skills", "package.json"), JSON.stringify({ name: "skills", version: "0.9.0" }), "utf8");
        const { impl } = fakeFetch(defaultStubs(), { corruptTarball: true });
        await expect(installSkillsCli({ fetchImpl: impl, installDir, registryBase: BASE })).rejects.toThrow(/tar 解压失败/);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "skills", "package.json"), "utf8")).version).toBe("0.9.0");
        expect(readdirSync(installDir).some((e) => e.startsWith(".staging-"))).toBe(false);
    });

    it("SKILLS_CLI_INSTALL_DIR 环境变量覆盖安装位", async () => {
        const envDir = mkdtempSync(join(tmpdir(), "skills-cli-env-"));
        process.env.SKILLS_CLI_INSTALL_DIR = envDir;
        try {
            const { impl } = fakeFetch(defaultStubs());
            const result = await installSkillsCli({ fetchImpl: impl, registryBase: BASE });
            expect(result.installDir).toBe(envDir);
            expect(existsSync(join(envDir, "node_modules", "skills", "package.json"))).toBe(true);
        } finally {
            delete process.env.SKILLS_CLI_INSTALL_DIR;
        }
    });

    it("deps.version 覆盖根包版本（不查 dist-tags）", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "skills-cli-test-"));
        const stubs = defaultStubs();
        stubs.skills.versions = ["1.0.0", SKILLS_VERSION];
        const { impl, calls } = fakeFetch(stubs);
        const result = await installSkillsCli({ fetchImpl: impl, installDir, registryBase: BASE, version: "1.0.0" });
        expect(result.version).toBe("1.0.0");
        expect(calls).toContain(`${BASE}/skills/1.0.0`);
    });
});

describe("readSkillsCliInstallStatus", () => {
    it("已安装返回版本", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "skills-cli-test-"));
        const { impl } = fakeFetch(defaultStubs());
        await installSkillsCli({ fetchImpl: impl, installDir, registryBase: BASE });
        expect(readSkillsCliInstallStatus(installDir)).toEqual({ installed: true, version: "0.0.0-fake" });
    });
    it("空目录 / package.json 损坏 → 未安装", () => {
        const empty = mkdtempSync(join(tmpdir(), "skills-cli-empty-"));
        expect(readSkillsCliInstallStatus(empty)).toEqual({ installed: false });
        const corrupt = mkdtempSync(join(tmpdir(), "skills-cli-corrupt-"));
        mkdirSync(join(corrupt, "node_modules", "skills"), { recursive: true });
        writeFileSync(join(corrupt, "node_modules", "skills", "package.json"), "{not json", "utf8");
        expect(readSkillsCliInstallStatus(corrupt)).toEqual({ installed: false });
    });
});

describe("fetchSkillsLatestVersion", () => {
    it("解析 dist-tags.latest；缺失时抛错", async () => {
        const { impl } = fakeFetch(defaultStubs());
        await expect(fetchSkillsLatestVersion(impl, BASE)).resolves.toBe(SKILLS_VERSION);
        const badFetch = (async () => jsonResponse({ versions: {} })) as unknown as typeof fetch;
        await expect(fetchSkillsLatestVersion(badFetch, BASE)).rejects.toThrow();
    });
});

afterEach(() => {
    delete process.env.SKILLS_CLI_INSTALL_DIR;
});
