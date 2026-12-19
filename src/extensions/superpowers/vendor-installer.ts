// src/extensions/superpowers/vendor-installer.ts
// superpowers 按需安装器：从 GitHub 解析 obra/superpowers 最新 commit，
// 仅抽取 skills/ 子树（避开仓库根符号链接）到 <DATA_DIR>/vendor/superpowers/content/skills/。
import { join } from "node:path";
import {
    assertSkillsPayloadLayout,
    createGithubVendorInstaller,
    type GithubVendorInstallDeps,
    type GithubVendorInstallResult,
    type GithubVendorInstallStatus,
} from "../../shared/vendor-install.js";

/** 上游仓库（安装时实时解析默认分支最新 commit）。 */
export const SUPERPOWERS_REPO = "obra/superpowers";

export type SuperpowersInstallStatus = GithubVendorInstallStatus;
export type SuperpowersInstallDeps = GithubVendorInstallDeps;
export type SuperpowersInstallResult = GithubVendorInstallResult;

const installer = createGithubVendorInstaller({
    repo: SUPERPOWERS_REPO,
    vendorDir: "superpowers",
    envDirVar: "SUPERPOWERS_INSTALL_DIR",
    label: "superpowers 技能包",
    extracts: [{ subpath: "skills" }],
    validate: (payload) => assertSkillsPayloadLayout(join(payload, "skills"), 2),
});

export const superpowersInstallDir = installer.installDir;
export const superpowersContentDir = installer.contentDir;
export const superpowersSkillsDir = (installDir = superpowersInstallDir()): string =>
    join(superpowersContentDir(installDir), "skills");
export const readSuperpowersInstallStatus = installer.readStatus;
export const fetchSuperpowersLatestCommit = installer.fetchLatestCommit;
export const installSuperpowers = installer.install;
