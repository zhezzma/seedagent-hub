// src/extensions/hallmark/vendor-installer.ts
// hallmark 按需安装器：从 GitHub 解析 Nutlope/hallmark 最新 commit，
// 仅抽取 skills/ 子树到 <DATA_DIR>/vendor/hallmark/content/skills/。
import { join } from "node:path";
import {
    assertSkillsPayloadLayout,
    createGithubVendorInstaller,
    type GithubVendorInstallDeps,
    type GithubVendorInstallResult,
    type GithubVendorInstallStatus,
} from "../../shared/vendor-install.js";

/** 上游仓库（安装时实时解析默认分支最新 commit）。 */
export const HALLMARK_REPO = "Nutlope/hallmark";

export type HallmarkInstallStatus = GithubVendorInstallStatus;
export type HallmarkInstallDeps = GithubVendorInstallDeps;
export type HallmarkInstallResult = GithubVendorInstallResult;

const installer = createGithubVendorInstaller({
    repo: HALLMARK_REPO,
    vendorDir: "hallmark",
    envDirVar: "HALLMARK_INSTALL_DIR",
    label: "hallmark 技能包",
    extracts: [{ subpath: "skills" }],
    validate: (payload) => assertSkillsPayloadLayout(join(payload, "skills"), 2),
});

export const hallmarkInstallDir = installer.installDir;
export const hallmarkContentDir = installer.contentDir;
export const hallmarkSkillsDir = (installDir = hallmarkInstallDir()): string =>
    join(hallmarkContentDir(installDir), "skills");
export const readHallmarkInstallStatus = installer.readStatus;
export const fetchHallmarkLatestCommit = installer.fetchLatestCommit;
export const installHallmark = installer.install;
