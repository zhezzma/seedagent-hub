// src/extensions/mattpocock-skills/vendor-installer.ts
// mattpocock-skills 按需安装器：从 GitHub 解析 mattpocock/skills 最新 commit，
// 抽取 skills/<category>/<name>/SKILL.md 子树（minSegments=3）到 <DATA_DIR>/vendor/mattpocock-skills/content/。
import { join } from "node:path";
import {
    assertSkillsPayloadLayout,
    createGithubVendorInstaller,
    type GithubVendorInstallDeps,
    type GithubVendorInstallResult,
    type GithubVendorInstallStatus,
} from "../../shared/vendor-install.js";

/** 上游仓库（安装时实时解析默认分支最新 commit）。 */
export const MATTPOCOCK_SKILLS_REPO = "mattpocock/skills";

export type MattpocockSkillsInstallStatus = GithubVendorInstallStatus;
export type MattpocockSkillsInstallDeps = GithubVendorInstallDeps;
export type MattpocockSkillsInstallResult = GithubVendorInstallResult;

// 刻意不提供 envDirVar：package.json pi.skills 的 <vendor> 只解析 paths.vendorRoot，测试经 deps.installDir 注入。
const installer = createGithubVendorInstaller({
    repo: MATTPOCOCK_SKILLS_REPO,
    vendorDir: "mattpocock-skills",
    label: "mattpocock 技能包",
    extracts: [{ subpath: "skills" }],
    validate: (payload) => assertSkillsPayloadLayout(join(payload, "skills"), 3),
});

export const mattpocockSkillsInstallDir = installer.installDir;
export const mattpocockSkillsContentDir = installer.contentDir;
export const mattpocockSkillsDir = (installDir = mattpocockSkillsInstallDir()): string =>
    join(mattpocockSkillsContentDir(installDir), "skills");
export const readMattpocockSkillsInstallStatus = installer.readStatus;
export const fetchMattpocockSkillsLatestCommit = installer.fetchLatestCommit;
export const installMattpocockSkills = installer.install;
