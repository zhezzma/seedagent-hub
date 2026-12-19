// tests/extensions/open-code-review/installer.test.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import { installOcr, readOcrInstallStatus } from "@/extensions/open-code-review/installer.js";

const LAUNCHER = "@alibaba-group/open-code-review";
const PLATFORM = `@alibaba-group/ocr-${process.platform}-${process.arch}`;

function jsonResponse(body: unknown) {
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

let validTgzBuf!: Buffer;
let validIntegrity!: string;
const corruptIntegrity = `sha512-${createHash("sha512").update(CORRUPT_TGZ_BUFFER).digest("base64")}`;

beforeAll(async () => {
    validTgzBuf = await makeTgzBuffer({
        "package/package.json": JSON.stringify({ name: "fake-ocr", version: "1.12.3" }),
        "package/bin/ocr.js": "// fake launcher",
    });
    validIntegrity = `sha512-${createHash("sha512").update(validTgzBuf).digest("base64")}`;
});

function fakeFetch(
    opts: {
        platformMetaFails?: boolean;
        badIntegrity?: boolean;
        missingLauncherIntegrity?: boolean;
        missingPlatformIntegrity?: boolean;
        corruptTarball?: boolean;
    } = {},
) {
    const calls: string[] = [];
    const tgzBuf = opts.corruptTarball ? CORRUPT_TGZ_BUFFER : validTgzBuf;
    const baseIntegrity = opts.corruptTarball ? corruptIntegrity : validIntegrity;
    const launcherIntegrity = opts.missingLauncherIntegrity
        ? undefined
        : opts.badIntegrity
          ? "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="
          : baseIntegrity;
    const platformIntegrity = opts.missingPlatformIntegrity ? undefined : baseIntegrity;
    const impl = (async (url: string) => {
        calls.push(url);
        const decodedUrl = decodeURIComponent(url);
        if (decodedUrl === `https://registry.test/${LAUNCHER}`) {
            return jsonResponse({ "dist-tags": { latest: "1.12.3" } });
        }
        if (decodedUrl === `https://registry.test/${LAUNCHER}/1.12.3`) {
            return jsonResponse({
                dist: {
                    tarball: "https://registry.test/launcher.tgz",
                    ...(launcherIntegrity ? { integrity: launcherIntegrity } : {}),
                },
                optionalDependencies: { [PLATFORM]: "1.12.3" },
            });
        }
        if (decodedUrl === `https://registry.test/${PLATFORM}`) {
            if (opts.platformMetaFails) return { ok: false, status: 500 } as unknown as Response;
            return jsonResponse({ "dist-tags": { latest: "1.12.3" }, versions: {} });
        }
        if (decodedUrl === `https://registry.test/${PLATFORM}/1.12.3`) {
            if (opts.platformMetaFails) return { ok: false, status: 500 } as unknown as Response;
            return jsonResponse({
                dist: {
                    tarball: "https://registry.test/platform.tgz",
                    ...(platformIntegrity ? { integrity: platformIntegrity } : {}),
                },
            });
        }
        return tgzResponse(tgzBuf);
    }) as unknown as typeof fetch;
    return { impl, calls };
}

describe("installOcr", () => {
    it("下载 launcher + 平台包到数据目录，标准 node_modules 布局 + staging 清理", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "ocr-install-dir-"));
        const { impl, calls } = fakeFetch();
        const result = await installOcr({
            fetchImpl: impl,
            installDir,
            registryBase: "https://registry.test",
        });

        expect(result.version).toBe("1.12.3");
        expect(existsSync(join(installDir, "node_modules", "@alibaba-group", "open-code-review", "bin", "ocr.js"))).toBe(true);
        expect(existsSync(join(installDir, "node_modules", "@alibaba-group", PLATFORM.split("/")[1], "bin", "ocr.js"))).toBe(true);
        expect(readOcrInstallStatus(installDir)).toEqual({ installed: true, version: "1.12.3" });
        expect(calls.filter((u) => u.endsWith(".tgz")).length).toBe(2);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("SRI 校验失败 → 抛错且不落盘解压", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "ocr-install-bad-"));
        await expect(
            installOcr({
                fetchImpl: fakeFetch({ badIntegrity: true }).impl,
                installDir,
                registryBase: "https://registry.test",
            }),
        ).rejects.toThrow(/SRI/);
        expect(existsSync(join(installDir, "node_modules"))).toBe(false);
    });

    it("解压失败 → 抛错且旧安装原样保留（原子顶替）", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "ocr-install-fail-"));
        const oldMarker = join(installDir, "node_modules", "@alibaba-group", "open-code-review", "bin", "ocr.js");
        mkdirSync(join(installDir, "node_modules", "@alibaba-group", "open-code-review", "bin"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installOcr({
                fetchImpl: fakeFetch({ corruptTarball: true }).impl,
                installDir,
                registryBase: "https://registry.test",
            }),
        ).rejects.toThrow(/tar 解压失败/);
        expect(existsSync(oldMarker)).toBe(true);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("launcher 元数据查询失败 → 抛错（不再静默 degrade）", async () => {
        const impl = (async () => ({ ok: false, status: 404 }) as unknown as Response) as unknown as typeof fetch;
        await expect(
            installOcr({ fetchImpl: impl, installDir: mkdtempSync(join(tmpdir(), "ocr-x-")) }),
        ).rejects.toThrow(/元数据.*失败/);
    });

    it("平台包元数据不可用 → 直接抛错中止（禁止绕过 SRI 拼 .tgz 兜底）", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "ocr-install-dir2-"));
        const { impl, calls } = fakeFetch({ platformMetaFails: true });
        await expect(
            installOcr({
                fetchImpl: impl,
                installDir,
                registryBase: "https://registry.test",
            }),
        ).rejects.toThrow(/元数据.*失败/);
        expect(calls.some((u) => u.endsWith(".tgz"))).toBe(false);
        expect(existsSync(join(installDir, "node_modules"))).toBe(false);
    });

    it("launcher 或平台包元数据缺少 dist.integrity → 拒绝安装", async () => {
        const dir1 = mkdtempSync(join(tmpdir(), "ocr-no-sri-1-"));
        await expect(
            installOcr({
                fetchImpl: fakeFetch({ missingLauncherIntegrity: true }).impl,
                installDir: dir1,
                registryBase: "https://registry.test",
            }),
        ).rejects.toThrow(/dist\.integrity/);

        const dir2 = mkdtempSync(join(tmpdir(), "ocr-no-sri-2-"));
        await expect(
            installOcr({
                fetchImpl: fakeFetch({ missingPlatformIntegrity: true }).impl,
                installDir: dir2,
                registryBase: "https://registry.test",
            }),
        ).rejects.toThrow(/dist\.integrity/);
    });
});

describe("readOcrInstallStatus", () => {
    it("未安装 → installed:false", () => {
        expect(readOcrInstallStatus(mkdtempSync(join(tmpdir(), "ocr-empty-")))).toEqual({ installed: false });
    });

    it("已安装但 package.json 损坏 → installed:false（不抛）", () => {
        const dir = mkdtempSync(join(tmpdir(), "ocr-broken-"));
        const pkgDir = join(dir, "node_modules", "@alibaba-group", "open-code-review");
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), "{not json", "utf8");
        expect(readOcrInstallStatus(dir)).toEqual({ installed: false });
    });
});
