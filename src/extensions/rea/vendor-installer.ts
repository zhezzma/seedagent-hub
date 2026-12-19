// src/extensions/rea/vendor-installer.ts
// rea workflow 技能按需安装器：从 GitHub 解析 morluto/rea 最新 commit，
// 抽取 .agents/skills/reverse-engineer-anything（strip=3）到 <DATA_DIR>/vendor/rea/content/skills/。
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
    createGithubVendorInstaller,
    type GithubVendorInstallDeps,
    type GithubVendorInstallResult,
    type GithubVendorInstallStatus,
} from "../../shared/vendor-install.js";

/** 上游仓库（安装时实时解析默认分支最新 commit）。 */
export const REA_REPO = "morluto/rea";

export type ReaSkillInstallStatus = GithubVendorInstallStatus;
export type ReaSkillInstallDeps = GithubVendorInstallDeps;
export type ReaSkillInstallResult = GithubVendorInstallResult;

const installer = createGithubVendorInstaller({
    repo: REA_REPO,
    vendorDir: "rea",
    envDirVar: "REA_INSTALL_DIR",
    label: "rea 技能包",
    extracts: [{ subpath: ".agents/skills/reverse-engineer-anything", stripComponents: 3, destSubdir: "skills" }],
    validate: (payload, commit) => {
        if (!existsSync(join(payload, "skills", "reverse-engineer-anything", "SKILL.md"))) {
            throw new Error(
                `技能子树缺失：上游 ${REA_REPO}@${commit} 未包含 .agents/skills/reverse-engineer-anything/SKILL.md（上游布局变更？）`,
            );
        }
    },
});

export const reaSkillInstallDir = installer.installDir;
export const reaContentDir = installer.contentDir;
export const reaSkillsDir = (installDir = reaSkillInstallDir()): string => join(reaContentDir(installDir), "skills");
export const readReaSkillInstallStatus = installer.readStatus;
export const fetchReaLatestCommit = installer.fetchLatestCommit;
export const installReaSkills = installer.install;
