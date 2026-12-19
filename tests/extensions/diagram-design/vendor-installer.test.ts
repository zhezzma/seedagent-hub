// tests/extensions/diagram-design/vendor-installer.test.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import {
    diagramDesignContentDir,
    diagramDesignPromptsDir,
    diagramDesignSkillsDir,
    fetchDiagramDesignLatestCommit,
    installDiagramDesign,
    readDiagramDesignInstallStatus,
} from "@/extensions/diagram-design/vendor-installer.js";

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
        [`diagram-design-${FAKE_COMMIT}/skills/diagram-design/SKILL.md`]:
            "---\nname: diagram-design\ndescription: fixture\n---\n\nfixture body\n",
        [`diagram-design-${FAKE_COMMIT}/skills/diagram-design/references/type-flowchart.md`]:
            "# flowchart fixture\n",
        [`diagram-design-${FAKE_COMMIT}/prompts/export-diagram.md`]:
            "---\ndescription: export fixture\n---\n\n$ARGUMENTS\n",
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

describe("fetchDiagramDesignLatestCommit", () => {
    it("解析默认分支最新 commit sha", async () => {
        const { impl, calls } = fakeFetch();
        const sha = await fetchDiagramDesignLatestCommit(impl);
        expect(sha).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com/repos/cathrynlavery/diagram-design/commits");
    });

    it("API 失败 → 抛错", async () => {
        await expect(fetchDiagramDesignLatestCommit(fakeFetch({ status: 403 }).impl)).rejects.toThrow(/HTTP 403/);
    });

    it("响应缺少有效 sha → 抛错", async () => {
        await expect(fetchDiagramDesignLatestCommit(fakeFetch({ apiSha: null }).impl)).rejects.toThrow(/缺少有效 sha/);
    });
});

describe("installDiagramDesign", () => {
    it("下载 tarball + 两次解压（skills 与 prompts 子树）+ status 落盘，staging 清理", async () => {
        const installDir = makeTemp("dd-install-");
        const { impl, calls } = fakeFetch();
        const result = await installDiagramDesign({
            fetchImpl: impl,
            installDir,
            commit: FAKE_COMMIT,
        });

        expect(result.commit).toBe(FAKE_COMMIT);
        expect(existsSync(join(diagramDesignSkillsDir(installDir), "diagram-design", "SKILL.md"))).toBe(true);
        expect(existsSync(join(diagramDesignSkillsDir(installDir), "diagram-design", "references", "type-flowchart.md"))).toBe(true);
        expect(existsSync(join(diagramDesignPromptsDir(installDir), "export-diagram.md"))).toBe(true);
        expect(readDiagramDesignInstallStatus(installDir)).toEqual({ installed: true, commit: FAKE_COMMIT });
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
        expect(calls.some((u) => u.includes(`codeload.github.com/cathrynlavery/diagram-design/tar.gz/${FAKE_COMMIT}`))).toBe(true);
    });

    it("未注入 commit 时先走 GitHub API 解析最新", async () => {
        const installDir = makeTemp("dd-latest-");
        const { impl, calls } = fakeFetch();
        const result = await installDiagramDesign({ fetchImpl: impl, installDir });
        expect(result.commit).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com");
    });

    it("解压失败 → 抛错且旧安装原样保留（原子顶替）", async () => {
        const installDir = makeTemp("dd-fail-");
        const oldMarker = join(diagramDesignSkillsDir(installDir), "old", "SKILL.md");
        mkdirSync(join(diagramDesignSkillsDir(installDir), "old"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installDiagramDesign({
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
            installDiagramDesign({
                fetchImpl: fakeFetch({ status: 502 }).impl,
                installDir: makeTemp("dd-http-"),
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/下载失败/);
    });
});

describe("readDiagramDesignInstallStatus", () => {
    it("未安装 → installed:false", () => {
        expect(readDiagramDesignInstallStatus(makeTemp("dd-empty-"))).toEqual({ installed: false });
    });

    it("已安装但 status.json 损坏 → installed:false（不抛）", () => {
        const dir = makeTemp("dd-broken-");
        mkdirSync(diagramDesignContentDir(dir), { recursive: true });
        writeFileSync(join(diagramDesignContentDir(dir), "status.json"), "{not json", "utf8");
        expect(readDiagramDesignInstallStatus(dir)).toEqual({ installed: false });
    });
});
