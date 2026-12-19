// tests/extensions/rea/vendor-installer.test.ts
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import {
    fetchReaLatestCommit,
    installReaSkills,
    reaContentDir,
    reaSkillsDir,
    readReaSkillInstallStatus,
} from "@/extensions/rea/vendor-installer.js";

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
        [`rea-${FAKE_COMMIT}/.agents/skills/reverse-engineer-anything/SKILL.md`]:
            "---\nname: reverse-engineer-anything\n---\n\nfixture body\n",
        [`rea-${FAKE_COMMIT}/.agents/skills/reverse-engineer-anything/references/evidence-workflows.md`]:
            "fixture ref\n",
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

describe("fetchReaLatestCommit", () => {
    it("解析默认分支最新 commit sha", async () => {
        const { impl, calls } = fakeFetch();
        const sha = await fetchReaLatestCommit(impl);
        expect(sha).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com/repos/morluto/rea/commits");
    });

    it("API 失败 → 抛错", async () => {
        await expect(fetchReaLatestCommit(fakeFetch({ status: 403 }).impl)).rejects.toThrow(/HTTP 403/);
    });

    it("响应缺少有效 sha → 抛错", async () => {
        await expect(fetchReaLatestCommit(fakeFetch({ apiSha: null }).impl)).rejects.toThrow(/缺少有效 sha/);
    });
});

describe("installReaSkills", () => {
    it("下载 tarball + 抽 .agents/skills 子树（strip=3）+ status 落盘（根 SKILL.md 随包，安装器不管）", async () => {
        const installDir = makeTemp("rea-skill-install-");
        const { impl, calls } = fakeFetch();
        const result = await installReaSkills({ fetchImpl: impl, installDir, commit: FAKE_COMMIT });
        expect(result.commit).toBe(FAKE_COMMIT);

        const skillsDir = reaSkillsDir(installDir);
        expect(existsSync(join(skillsDir, "reverse-engineer-anything", "SKILL.md"))).toBe(true);
        expect(existsSync(join(skillsDir, "reverse-engineer-anything", "references", "evidence-workflows.md"))).toBe(true);
        expect(readReaSkillInstallStatus(installDir)).toEqual({ installed: true, commit: FAKE_COMMIT });
        expect(calls.some((url) => url.includes(`codeload.github.com/morluto/rea/tar.gz/${FAKE_COMMIT}`))).toBe(true);
        expect(existsSync(reaContentDir(installDir))).toBe(true);
    });

    it("tar 失败 → 抛错且不留半成品", async () => {
        const installDir = makeTemp("rea-skill-install-");
        await expect(
            installReaSkills({ fetchImpl: fakeFetch({ corruptTarball: true }).impl, installDir, commit: FAKE_COMMIT }),
        ).rejects.toThrow(/tar 解压失败/);
        expect(readReaSkillInstallStatus(installDir).installed).toBe(false);
    });

    it("未安装 → status installed:false（不抛）", () => {
        expect(readReaSkillInstallStatus(makeTemp("rea-skill-empty-"))).toEqual({ installed: false });
    });
});
