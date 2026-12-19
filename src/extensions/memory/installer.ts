/**
 * installer.ts — @tencentdb-agent-memory/memory-tencentdb 按需安装器与运行时加载器。
 *
 * 设计与 acp-agents/open-code-review 同范式：
 * - 不进宿主根 package.json，桌面单文件打包（scripts/build-desktop.mjs）零原生依赖负担；
 * - 由设置面板「安装 / 更新依赖」经 npm install --prefix 装到 <DATA_DIR>/vendor/memory；
 * - 保留 optionalDependencies（sqlite-vec 与 @node-rs/jieba 均通过 optionalDependencies 分发平台原生二进制），
 *   仅传 --ignore-scripts 跳过上游面向 OpenClaw 的 postinstall 补丁脚本；
 * - 复用 `../../shared/npm-spawn.js` 的跨平台 npm spawn、超时杀树、孤儿备份自愈与
 *   Windows `EPERM/EBUSY` rename-aside 让路防变砖回滚；
 * - 运行时经 jiti/static 动态装载上游宿主无关的核心模块（TdaiCore / parseConfig / StorageAdapter / SessionFilter）。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    DEFAULT_INSTALL_TIMEOUT_MS,
    DEFAULT_NPM_REGISTRY,
    backupLiveModules,
    buildNpmInstallArgs as buildSharedNpmInstallArgs,
    buildNpmInstallSpec,
    buildNpmSpawnSpec,
    cleanupStaleBackups,
    fetchNpmDistTagLatest,
    isWinCommandNotFound,
    recoverOrphanBackup as recoverSharedOrphanBackup,
    restoreModulesBackup,
    runProcessWithTimeout,
    type NpmSpawnSpec,
} from "../../shared/npm-spawn.js";
import { getMemoryContext } from "./ctx.js";
import type { LoadedTdaiModules } from "./tdai-types.js";

export { DEFAULT_NPM_REGISTRY, buildNpmSpawnSpec, type NpmSpawnSpec };

/** 上游开源记忆包名（TencentDB Agent Memory，MIT 协议）。 */
export const TDAI_PACKAGE = "@tencentdb-agent-memory/memory-tencentdb";

const LOG_TAG = "memory";
const NPM_ENOENT_HINT = "未找到 npm 命令，请确认 Node.js 与 npm 已安装并位于服务 PATH 中";

/** 必需的内部源码入口（用于完整性健康校验）。 */
const REQUIRED_RELATIVE_ENTRIES = [
    "package.json",
    "src/core/tdai-core.ts",
    "src/config.ts",
    "src/core/storage/adapter.ts",
    "src/utils/session-filter.ts",
] as const;

let inFlightInstall = false;
let testTdaiModules: LoadedTdaiModules | undefined;

/** 仅测试使用：注入 mock TdaiCore 模块，跳过真实 vendor 加载。传 undefined 清除。 */
export function setTdaiModulesForTests(modules: LoadedTdaiModules | undefined): void {
    testTdaiModules = modules;
}

/** vendor 安装根目录：<DATA_DIR>/vendor/memory（可用 MEMORY_VENDOR_INSTALL_DIR 覆盖）。 */
export function memoryVendorInstallDir(): string {
    return process.env.MEMORY_VENDOR_INSTALL_DIR?.trim() || getMemoryContext().paths.vendorDir();
}

/** 安装位内的目标包根目录。 */
export function tdaiPackageDir(installDir = memoryVendorInstallDir()): string {
    return join(installDir, "node_modules", TDAI_PACKAGE);
}

export interface TdaiInstallStatus {
    readonly installed: boolean;
    readonly version?: string;
    readonly healthy?: boolean;
}

/** 依赖级健康校验：声明依赖的 package.json 相对 node_modules 根的路径。
 *  2026-12-16 事故：tcvdb-text 目录在（dist/、data/ 完好）但 package.json 被定点删除，
 *  旧版只校验自家 5 个文件 → healthy=true，引擎加载才炸，且 jiti 解析器把
 *  「该包无 package.json」缓存进进程级缓存——文件恢复后同进程内仍按 CJS 解析
 *  ESM-only exports，永久 ERR_PACKAGE_PATH_NOT_EXPORTED（只能重启进程）。
 *  健康检查必须覆盖依赖面：坏装在此拦下 → resolveInstalledTdaiPackageDir
 *  返回 undefined → loadTdaiModules 不碰 jiti、不中毒，UI 如实提示重装。 */
function declaredDependenciesPresent(modulesDir: string, parsed: { dependencies?: unknown }): boolean {
    const deps = parsed.dependencies;
    if (deps === undefined || deps === null) return true; // 无声明不判坏（防御空包）
    if (typeof deps !== "object" || Array.isArray(deps)) return false; // 声明非法 → 判坏
    return Object.keys(deps as Record<string, unknown>).every((dep) =>
        existsSync(join(modulesDir, ...dep.split("/"), "package.json")),
    );
}

function readStatusFromModulesDir(modulesDir: string): TdaiInstallStatus {
    const pkgDir = join(modulesDir, TDAI_PACKAGE);
    if (!existsSync(pkgDir)) {
        return { installed: false };
    }
    const pkgPath = join(pkgDir, "package.json");
    if (!existsSync(pkgPath)) {
        return { installed: true, version: undefined, healthy: false };
    }
    try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown; dependencies?: unknown };
        const version = typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : undefined;
        const selfOk = REQUIRED_RELATIVE_ENTRIES.every((rel) => existsSync(join(pkgDir, rel)));
        const healthy = selfOk && declaredDependenciesPresent(modulesDir, parsed);
        return { installed: true, version, healthy };
    } catch {
        return { installed: true, version: undefined, healthy: false };
    }
}

function isHealthyTdaiModulesDir(modulesDir: string): boolean {
    const status = readStatusFromModulesDir(modulesDir);
    return status.installed && Boolean(status.healthy);
}

/** 探测安装状态与完整性（损坏或缺少核心源码文件则 healthy=false）。 */
export function readTdaiInstallStatus(installDir = memoryVendorInstallDir()): TdaiInstallStatus {
    return readStatusFromModulesDir(join(installDir, "node_modules"));
}

/** 查询 npm registry 最新 dist-tags.latest 版本号。 */
export async function fetchTdaiLatestVersion(
    fetchImpl: typeof fetch = fetch,
    registryBase: string = DEFAULT_NPM_REGISTRY,
): Promise<string> {
    const result = await fetchNpmDistTagLatest(TDAI_PACKAGE, registryBase, fetchImpl);
    if (!result.ok) {
        throw new Error(result.reason);
    }
    return result.version;
}

/**
 * 孤儿备份自愈：若上次升级在重命名备份后被进程强杀（live node_modules 缺失或损坏），
 * 在清理旧备份前优先把最新的健康备份恢复回 live node_modules，防止误删唯一完好副本。
 */
export function recoverOrphanBackup(installDir: string): boolean {
    const recovered = recoverSharedOrphanBackup(installDir, isHealthyTdaiModulesDir, LOG_TAG);
    if (recovered) {
        getMemoryContext().log.info(`[memory] 已从孤儿备份恢复依赖目录: ${installDir}`);
    }
    return recovered;
}

/** 构造 npm install 参数清单（保留 optionalDependencies 以安装 sqlite-vec / jieba 原生二进制）。 */
export function buildNpmInstallArgs(params: {
    installDir: string;
    packageSpec: string;
    registryBase: string;
}): string[] {
    return buildSharedNpmInstallArgs({ ...params, extraArgs: ["--ignore-scripts"] });
}

export interface TdaiInstallDeps {
    readonly installDir?: string;
    readonly registryBase?: string;
    readonly version?: string;
    readonly timeoutMs?: number;
    readonly spawnImpl?: typeof spawn;
    readonly fetchImpl?: typeof fetch;
}

export interface TdaiInstallResult {
    readonly version: string;
    readonly installDir: string;
}

/** 安装或升级 @tencentdb-agent-memory/memory-tencentdb 到 vendor 目录（含孤儿自愈与备份回滚）。 */
export async function installTdaiEngine(deps: TdaiInstallDeps = {}): Promise<TdaiInstallResult> {
    if (inFlightInstall) {
        throw new Error("记忆引擎依赖正在安装中，请勿重复触发");
    }

    const installDir = deps.installDir ?? memoryVendorInstallDir();
    const registryBase = deps.registryBase ?? DEFAULT_NPM_REGISTRY;
    const version = deps.version?.trim() || "latest";
    const packageSpec = `${TDAI_PACKAGE}@${version}`;
    const spawnImpl = deps.spawnImpl ?? spawn;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    const isWin32 = process.platform === "win32";

    inFlightInstall = true;
    const liveModules = join(installDir, "node_modules");
    let backupModules: string | undefined;

    try {
        mkdirSync(installDir, { recursive: true });
        // 先自愈恢复上次异常中断留下的孤儿健康备份，再清理其余过期备份
        recoverOrphanBackup(installDir);
        cleanupStaleBackups(installDir);

        // 若已存在 node_modules，先重命名备份以便失败无缝回滚
        backupModules = backupLiveModules(installDir, liveModules);

        const built = buildNpmInstallSpec({
            installDir,
            packageSpec,
            registryBase,
            extraArgs: ["--ignore-scripts"],
            label: "npm install",
            enoentHint: NPM_ENOENT_HINT,
            isWin32,
        });
        if (!built.ok) {
            throw new Error(built.enoent ? NPM_ENOENT_HINT : built.message);
        }

        const run = await runProcessWithTimeout(built.spec, spawnImpl, isWin32, timeoutMs);
        if (!run.ok) {
            if (run.kind === "spawn-error") {
                throw new Error(run.enoent ? NPM_ENOENT_HINT : run.message);
            }
            const tail = run.tail.trim();
            throw new Error(`npm install 超时（${Math.round(timeoutMs / 1000)}s）${tail ? `：${tail}` : ""}`);
        }
        if (run.code !== 0) {
            if (isWinCommandNotFound(isWin32, run.code, run.tail)) {
                throw new Error(NPM_ENOENT_HINT);
            }
            const tail = run.tail.trim();
            throw new Error(`npm install 退出码 ${run.code}${tail ? `：${tail}` : ""}`);
        }

        const status = readTdaiInstallStatus(installDir);
        if (!status.installed || !status.healthy || !status.version) {
            throw new Error(`安装完成但目录校验未通过（缺少核心源码文件）：${tdaiPackageDir(installDir)}`);
        }

        if (backupModules) {
            cleanupStaleBackups(installDir);
        }

        // 安装/升级成功后清除缓存的 jiti 模块装载器，便于下一次调用加载新版本
        cachedLoaderMap().delete(resolve(installDir));

        return { version: status.version, installDir };
    } catch (error) {
        if (backupModules && existsSync(backupModules)) {
            restoreModulesBackup(installDir, liveModules, backupModules, LOG_TAG);
        }
        throw error;
    } finally {
        inFlightInstall = false;
    }
}

// ─── 运行时动态装载（经 ctx.host.createVendorTsLoader 装载 vendor 包核心模块） ───────

const loadedModulesByDir = new Map<string, Promise<LoadedTdaiModules>>();
function cachedLoaderMap(): Map<string, Promise<LoadedTdaiModules>> {
    return loadedModulesByDir;
}

/**
 * 解析已安装的包根目录（单一来源：仅限 vendor 位 `<DATA_DIR>/vendor/memory/node_modules`）。
 * 未安装或损坏返回 undefined（fail-closed，绝不回落宿主 node_modules）。
 */
export function resolveInstalledTdaiPackageDir(
    installDir = memoryVendorInstallDir(),
): string | undefined {
    const vendorStatus = readTdaiInstallStatus(installDir);
    if (!vendorStatus.installed) {
        return undefined;
    }
    if (vendorStatus.healthy) {
        return tdaiPackageDir(installDir);
    }
    getMemoryContext().log.warn(`[memory] vendor 位 ${TDAI_PACKAGE} 安装损坏（fail-closed）`);
    return undefined;
}

/**
 * 动态装载 TencentDB Agent Memory 的核心模块（TdaiCore / parseConfig / StorageAdapter / SessionFilter）。
 * 未安装时返回 undefined（调用方自动 fail-open 降级为纯白盒 Markdown 模式）。
 */
export async function loadTdaiModules(installDir = memoryVendorInstallDir()): Promise<LoadedTdaiModules | undefined> {
    if (testTdaiModules) return testTdaiModules;

    const pkgDir = resolveInstalledTdaiPackageDir(installDir);
    if (!pkgDir) return undefined;

    const cacheKey = resolve(installDir);
    const cache = cachedLoaderMap();
    let pending = cache.get(cacheKey);
    if (!pending) {
        pending = (async () => {
            const loader = await getMemoryContext().host.createVendorTsLoader(join(pkgDir, "package.json"));

            // 串行 import：上游模块间互有依赖（tdai-core -> config/adapter/session-filter）
            const coreMod = (await loader.import(join(pkgDir, "src/core/tdai-core.ts"))) as Record<string, unknown>;
            const configMod = (await loader.import(join(pkgDir, "src/config.ts"))) as Record<string, unknown>;
            const adapterMod = (await loader.import(join(pkgDir, "src/core/storage/adapter.ts"))) as Record<string, unknown>;
            const filterMod = (await loader.import(join(pkgDir, "src/utils/session-filter.ts"))) as Record<string, unknown>;

            if (
                typeof coreMod.TdaiCore !== "function" ||
                typeof configMod.parseConfig !== "function" ||
                typeof adapterMod.StorageAdapter !== "function" ||
                typeof filterMod.SessionFilter !== "function"
            ) {
                throw new Error(`上游 ${TDAI_PACKAGE} 核心导出不完整，请尝试更新依赖`);
            }

            return {
                TdaiCore: coreMod.TdaiCore as LoadedTdaiModules["TdaiCore"],
                parseConfig: configMod.parseConfig as LoadedTdaiModules["parseConfig"],
                StorageAdapter: adapterMod.StorageAdapter as LoadedTdaiModules["StorageAdapter"],
                SessionFilter: filterMod.SessionFilter as LoadedTdaiModules["SessionFilter"],
            };
        })().catch((err) => {
            cache.delete(cacheKey);
            throw err;
        });
        cache.set(cacheKey, pending);
    }

    return pending;
}
