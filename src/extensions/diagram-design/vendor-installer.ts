// src/extensions/diagram-design/vendor-installer.ts
// diagram-design 按需安装器：从 GitHub 解析 cathrynlavery/diagram-design 最新 commit，
// 分别抽取 skills/ 与 prompts/ 子树到 <DATA_DIR>/vendor/diagram-design/content/。
import { join } from "node:path";
import {
    assertSkillsPayloadLayout,
    createGithubVendorInstaller,
    type GithubVendorInstallDeps,
    type GithubVendorInstallResult,
    type GithubVendorInstallStatus,
} from "../../shared/vendor-install.js";

/** 上游仓库（安装时实时解析默认分支最新 commit）。 */
export const DIAGRAM_DESIGN_REPO = "cathrynlavery/diagram-design";

export type DiagramDesignInstallStatus = GithubVendorInstallStatus;
export type DiagramDesignInstallDeps = GithubVendorInstallDeps;
export type DiagramDesignInstallResult = GithubVendorInstallResult;

const installer = createGithubVendorInstaller({
    repo: DIAGRAM_DESIGN_REPO,
    vendorDir: "diagram-design",
    envDirVar: "DIAGRAM_DESIGN_INSTALL_DIR",
    label: "diagram-design 技能包",
    extracts: [{ subpath: "skills" }, { subpath: "prompts" }],
    validate: (payload) => assertSkillsPayloadLayout(join(payload, "skills"), 2),
});

export const diagramDesignInstallDir = installer.installDir;
export const diagramDesignContentDir = installer.contentDir;
export const diagramDesignSkillsDir = (installDir = diagramDesignInstallDir()): string =>
    join(diagramDesignContentDir(installDir), "skills");
export const diagramDesignPromptsDir = (installDir = diagramDesignInstallDir()): string =>
    join(diagramDesignContentDir(installDir), "prompts");
export const readDiagramDesignInstallStatus = installer.readStatus;
export const fetchDiagramDesignLatestCommit = installer.fetchLatestCommit;
export const installDiagramDesign = installer.install;
