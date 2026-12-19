// tests/extensions/hallmark/vendor-installer.test.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import {
    fetchHallmarkLatestCommit,
    hallmarkContentDir,
    hallmarkSkillsDir,
    installHallmark,
    readHallmarkInstallStatus,
} from "@/extensions/hallmark/vendor-installer.js";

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
let validTgzBuf!: Buffer;

beforeAll(async () => {
    validTgzBuf = await makeTgzBuffer({
        [`hallmark-${FAKE_COMMIT}/skills/hallmark/SKILL.md`]:
            "---\nname: hallmark\ndescription: fixture\n---\n\nfixture body\n",
        [`hallmark-${FAKE_COMMIT}/skills/hallmark/references/themes/atelier.md`]:
            "# theme fixture\n",
        [`hallmark-${FAKE_COMMIT}/skills/hallmark/scripts/sloplint.mjs`]:
            "// fixture\n",
        // Outside skills/ subtree — should be ignored even if present
        [`hallmark-${FAKE_COMMIT}/prompts/ignored.md`]: "ignored\n",
    });
});

function fakeFetch(opts: { status?: number; apiSha?: string | null; corruptTarball?: boolean } = {}) {
    const calls: string[] = [];
    const impl = (async (url: string) => {
        calls.push(url);
        if (url.includes("api.github.com")) {
            if (opts.status && opts.status !== 200) return { ok: false, status: opts.status } as unknown as Response;
            const sha = opts.apiSha === undefined ? FAKE_COMMIT : opts.apiSha;
            return {
                ok: true,
                status: 200,
                json: async () => (sha === null ? [] : [{ sha }]),
            } as unknown as Response;
        }
        if (opts.status && opts.status !== 200) return { ok: false, status: opts.status } as unknown as Response;
        return tgzResponse(opts.corruptTarball ? CORRUPT_TGZ_BUFFER : validTgzBuf);
    }) as unknown as typeof fetch;
    return { impl, calls };
}

describe("fetchHallmarkLatestCommit", () => {
    it("解析默认分支最新 commit sha", async () => {
        const { impl, calls } = fakeFetch();
        const sha = await fetchHallmarkLatestCommit(impl);
        expect(sha).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com/repos/Nutlope/hallmark/commits");
    });

    it("API 失败 → 抛错", async () => {
        await expect(fetchHallmarkLatestCommit(fakeFetch({ status: 403 }).impl)).rejects.toThrow(/HTTP 403/);
    });

    it("响应缺少有效 sha → 抛错", async () => {
        await expect(fetchHallmarkLatestCommit(fakeFetch({ apiSha: null }).impl)).rejects.toThrow(/缺少有效 sha/);
    });
});

describe("installHallmark", () => {
    it("下载 tarball + 单次解压（仅 skills 子树）+ status 落盘，staging 清理", async () => {
        const installDir = makeTemp("hm-install-");
        const { impl, calls } = fakeFetch();
        const result = await installHallmark({
            fetchImpl: impl,
            installDir,
            commit: FAKE_COMMIT,
        });

        expect(result.commit).toBe(FAKE_COMMIT);
        expect(existsSync(join(hallmarkSkillsDir(installDir), "hallmark", "SKILL.md"))).toBe(true);
        expect(existsSync(join(hallmarkSkillsDir(installDir), "hallmark", "references", "themes", "atelier.md"))).toBe(true);
        expect(existsSync(join(hallmarkSkillsDir(installDir), "hallmark", "scripts", "sloplint.mjs"))).toBe(true);
        expect(existsSync(join(hallmarkContentDir(installDir), "prompts", "ignored.md"))).toBe(false);
        expect(readHallmarkInstallStatus(installDir)).toEqual({ installed: true, commit: FAKE_COMMIT });
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
        expect(calls.some((u) => u.includes(`codeload.github.com/Nutlope/hallmark/tar.gz/${FAKE_COMMIT}`))).toBe(true);
    });

    it("未注入 commit 时先走 GitHub API 解析最新", async () => {
        const installDir = makeTemp("hm-latest-");
        const { impl, calls } = fakeFetch();
        const result = await installHallmark({ fetchImpl: impl, installDir });
        expect(result.commit).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com");
    });

    it("解压失败 → 抛错且旧安装原样保留（原子顶替）", async () => {
        const installDir = makeTemp("hm-fail-");
        const oldMarker = join(hallmarkSkillsDir(installDir), "old", "SKILL.md");
        mkdirSync(join(hallmarkSkillsDir(installDir), "old"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installHallmark({
                fetchImpl: fakeFetch({ corruptTarball: true }).impl,
                installDir,
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/tar 解压失败/);
        expect(existsSync(oldMarker)).toBe(true);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("下载失败（HTTP 非 200）→ 抛错", async () => {
        await expect(
            installHallmark({
                fetchImpl: fakeFetch({ status: 502 }).impl,
                installDir: makeTemp("hm-http-"),
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/下载失败/);
    });
});

describe("readHallmarkInstallStatus", () => {
    it("未安装 → installed:false", () => {
        expect(readHallmarkInstallStatus(makeTemp("hm-empty-"))).toEqual({ installed: false });
    });

    it("已安装但 status.json 损坏 → installed:false（不抛）", () => {
        const dir = makeTemp("hm-broken-");
        mkdirSync(hallmarkContentDir(dir), { recursive: true });
        writeFileSync(join(hallmarkContentDir(dir), "status.json"), "{not json", "utf8");
        expect(readHallmarkInstallStatus(dir)).toEqual({ installed: false });
    });
});
