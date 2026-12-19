// src/extensions/vercel-labs-skills/installer.ts
// vercel-labs/skills CLI 按需安装器：复用 vendor-install.ts 的通用 npm 闭包安装器
// installNpmClosure（纯 fetch + tar + SRI 校验，刻意不调用 npm CLI），解压到
// <DATA_DIR>/vendor/vercel-labs-skills/node_modules。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    DEFAULT_NPM_REGISTRY,
    fetchNpmLatestVersion,
} from "../../shared/vendor-install.js";
import { installNpmClosure } from "../../shared/npm-closure-install.js";

let configuredInstallDir: (() => string) | undefined;

export function configureSkillsCliInstallDir(getDir: () => string): void {
    configuredInstallDir = getDir;
}

/** skills CLI 的 npm 包名（bin: skills → bin/cli.mjs）。 */
export const SKILLS_CLI_PACKAGE = "skills";

/**
 * CLI 安装位：<DATA_DIR>/vendor/vercel-labs-skills（统一使用 ctx.paths.vendorDir()）。
 */
export function skillsCliInstallDir(): string {
    if (process.env.SKILLS_CLI_INSTALL_DIR) return process.env.SKILLS_CLI_INSTALL_DIR;
    if (!configuredInstallDir) {
        throw new Error("vercel-labs-skills: install directory is not configured");
    }
    return configuredInstallDir();
}

export interface SkillsCliInstallStatus {
    readonly installed: boolean;
    readonly version?: string;
}

/** 探测安装状态：读安装位置内 skills 包的 package.json（损坏 → 未安装）。 */
export function readSkillsCliInstallStatus(installDir = skillsCliInstallDir()): SkillsCliInstallStatus {
    try {
        const pkgPath = join(installDir, "node_modules", SKILLS_CLI_PACKAGE, "package.json");
        if (!existsSync(pkgPath)) return { installed: false };
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        return { installed: true, version: typeof pkg.version === "string" ? pkg.version : undefined };
    } catch {
        return { installed: false };
    }
}

export async function fetchSkillsLatestVersion(
    fetchImpl: typeof fetch = fetch,
    registryBase: string = DEFAULT_NPM_REGISTRY,
): Promise<string> {
    return fetchNpmLatestVersion(fetchImpl, registryBase, SKILLS_CLI_PACKAGE);
}

export interface SkillsCliInstallDeps {
    readonly fetchImpl?: typeof fetch;
    readonly installDir?: string;
    readonly registryBase?: string;
    /** 覆盖根包版本（测试注入；缺省 dist-tags.latest，SKILLS_CLI_PACKAGE_VERSION 亦可在生产覆写）。 */
    readonly version?: string;
}

export interface SkillsCliInstallResult {
    readonly version: string;
    readonly installDir: string;
}

/**
 * 安装（或重装/更新到最新）：复用 installNpmClosure 完成版本解析、BFS 依赖闭包、
 * SRI 校验下载、标准 node_modules 布局解压与原子顶替。
 */
export async function installSkillsCli(deps: SkillsCliInstallDeps = {}): Promise<SkillsCliInstallResult> {
    const result = await installNpmClosure({
        packageName: SKILLS_CLI_PACKAGE,
        installDir: deps.installDir ?? skillsCliInstallDir(),
        version: deps.version ?? process.env.SKILLS_CLI_PACKAGE_VERSION,
        registryBase: deps.registryBase,
        fetchImpl: deps.fetchImpl,
    });
    return { version: result.version, installDir: result.installDir };
}
