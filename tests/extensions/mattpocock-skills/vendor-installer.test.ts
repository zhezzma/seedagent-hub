// tests/extensions/mattpocock-skills/vendor-installer.test.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

import {
    fetchMattpocockSkillsLatestCommit,
    installMattpocockSkills,
    mattpocockSkillsContentDir,
    mattpocockSkillsDir,
    readMattpocockSkillsInstallStatus,
} from "@/extensions/mattpocock-skills/vendor-installer.js";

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
let okTgzBuf!: Buffer;
let shallowTgzBuf!: Buffer;
let emptyTgzBuf!: Buffer;

beforeAll(async () => {
    okTgzBuf = await makeTgzBuffer({
        [`skills-${FAKE_COMMIT}/skills/engineering/tdd/SKILL.md`]:
            "---\nname: tdd\ndescription: fixture\n---\n\nfixture body\n",
        [`skills-${FAKE_COMMIT}/skills/productivity/grilling/SKILL.md`]:
            "---\nname: grilling\ndescription: fixture\n---\n",
    });
    shallowTgzBuf = await makeTgzBuffer({
        [`skills-${FAKE_COMMIT}/skills/engineering/SKILL.md`]:
            "---\nname: engineering\ndescription: fixture\n---\n",
        [`skills-${FAKE_COMMIT}/skills/engineering/tdd/SKILL.md`]:
            "---\nname: tdd\ndescription: fixture\n---\n",
    });
    emptyTgzBuf = await makeTgzBuffer({
        [`skills-${FAKE_COMMIT}/skills/README.md`]: "# moved\n",
    });
});

function fakeFetch(opts: { status?: number; apiSha?: string | null; layout?: "ok" | "shallow" | "empty" | "corrupt" } = {}) {
    const calls: string[] = [];
    const buf =
        opts.layout === "corrupt"
            ? CORRUPT_TGZ_BUFFER
            : opts.layout === "shallow"
              ? shallowTgzBuf
              : opts.layout === "empty"
                ? emptyTgzBuf
                : okTgzBuf;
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
        return tgzResponse(buf);
    }) as unknown as typeof fetch;
    return { impl, calls };
}

describe("fetchMattpocockSkillsLatestCommit", () => {
    it("解析默认分支最新 commit sha", async () => {
        const { impl, calls } = fakeFetch();
        const sha = await fetchMattpocockSkillsLatestCommit(impl);
        expect(sha).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com/repos/mattpocock/skills/commits");
    });

    it("API 失败 → 抛错", async () => {
        await expect(fetchMattpocockSkillsLatestCommit(fakeFetch({ status: 403 }).impl)).rejects.toThrow(/HTTP 403/);
    });

    it("响应缺少有效 sha → 抛错", async () => {
        await expect(fetchMattpocockSkillsLatestCommit(fakeFetch({ apiSha: null }).impl)).rejects.toThrow(/缺少有效 sha/);
    });
});

describe("installMattpocockSkills", () => {
    it("下载 tarball + 抽 skills 子树（含分类目录）+ status 落盘，staging 清理", async () => {
        const installDir = makeTemp("mps-install-");
        const { impl, calls } = fakeFetch();
        const result = await installMattpocockSkills({
            fetchImpl: impl,
            installDir,
            commit: FAKE_COMMIT,
        });

        expect(result.commit).toBe(FAKE_COMMIT);
        expect(existsSync(join(mattpocockSkillsDir(installDir), "engineering", "tdd", "SKILL.md"))).toBe(true);
        expect(existsSync(join(mattpocockSkillsDir(installDir), "productivity", "grilling", "SKILL.md"))).toBe(true);
        expect(readMattpocockSkillsInstallStatus(installDir)).toEqual({ installed: true, commit: FAKE_COMMIT });
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
        expect(calls.some((u) => u.includes(`codeload.github.com/mattpocock/skills/tar.gz/${FAKE_COMMIT}`))).toBe(true);
    });

    it("未注入 commit 时先走 GitHub API 解析最新", async () => {
        const installDir = makeTemp("mps-latest-");
        const { impl, calls } = fakeFetch();
        const result = await installMattpocockSkills({ fetchImpl: impl, installDir });
        expect(result.commit).toBe(FAKE_COMMIT);
        expect(calls[0]).toContain("api.github.com");
    });

    it("解压失败 → 抛错且旧安装原样保留（原子顶替）", async () => {
        const installDir = makeTemp("mps-fail-");
        const oldMarker = join(mattpocockSkillsDir(installDir), "engineering", "old", "SKILL.md");
        mkdirSync(join(mattpocockSkillsDir(installDir), "engineering", "old"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installMattpocockSkills({
                fetchImpl: fakeFetch({ layout: "corrupt" }).impl,
                installDir,
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/tar 解压失败/);
        expect(existsSync(oldMarker)).toBe(true);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("下载失败（HTTP 非 200）→ 抛错", async () => {
        await expect(
            installMattpocockSkills({
                fetchImpl: fakeFetch({ status: 502 }).impl,
                installDir: makeTemp("mps-http-"),
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/下载失败/);
    });

    it("上游目录漂移：分类层被塞 SKILL.md（浅位塌缩源）→ 安装中止，旧载荷保留", async () => {
        const installDir = makeTemp("mps-shallow-");
        const oldMarker = join(mattpocockSkillsDir(installDir), "engineering", "old", "SKILL.md");
        mkdirSync(join(mattpocockSkillsDir(installDir), "engineering", "old"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installMattpocockSkills({
                fetchImpl: fakeFetch({ layout: "shallow" }).impl,
                installDir,
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/命中即止/);
        expect(existsSync(oldMarker)).toBe(true);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("上游目录漂移：skills/ 被清空（0 个 SKILL.md）→ 安装中止，旧载荷保留", async () => {
        const installDir = makeTemp("mps-empty-payload-");
        const oldMarker = join(mattpocockSkillsDir(installDir), "engineering", "old", "SKILL.md");
        mkdirSync(join(mattpocockSkillsDir(installDir), "engineering", "old"), { recursive: true });
        writeFileSync(oldMarker, "// old", "utf8");

        await expect(
            installMattpocockSkills({
                fetchImpl: fakeFetch({ layout: "empty" }).impl,
                installDir,
                commit: FAKE_COMMIT,
            }),
        ).rejects.toThrow(/未发现任何 SKILL\.md/);
        expect(existsSync(oldMarker)).toBe(true);
    });
});

describe("readMattpocockSkillsInstallStatus", () => {
    it("未安装 → installed:false", () => {
        expect(readMattpocockSkillsInstallStatus(makeTemp("mps-empty-"))).toEqual({ installed: false });
    });

    it("已安装但 status.json 损坏 → installed:false（不抛）", () => {
        const dir = makeTemp("mps-broken-");
        mkdirSync(mattpocockSkillsContentDir(dir), { recursive: true });
        writeFileSync(join(mattpocockSkillsContentDir(dir), "status.json"), "{not json", "utf8");
        expect(readMattpocockSkillsInstallStatus(dir)).toEqual({ installed: false });
    });

    it("已安装但 status.json 无有效 commit → installed:true + commit:undefined", () => {
        const dir = makeTemp("mps-nocommit-");
        mkdirSync(mattpocockSkillsContentDir(dir), { recursive: true });
        writeFileSync(
            join(mattpocockSkillsContentDir(dir), "status.json"),
            JSON.stringify({ installedAt: "2026-11-04T00:00:00.000Z" }),
            "utf8",
        );
        expect(readMattpocockSkillsInstallStatus(dir)).toEqual({ installed: true, commit: undefined });
    });
});
