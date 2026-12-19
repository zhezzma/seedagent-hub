// src/extensions/acp-agents/installers/adapter-installer.ts
// ACP agent adapter 受管安装器：npm 型预设（claude / codex）装进 vendor 下的受管目录，
// agy 走官方安装脚本（仅 posix，装到用户目录，受管位只留一个标记）。
//
// 受管位 <acpAgentsInstallDir()>/adapters/<id>：每个 adapter 一个独立 npm 前缀，互不牵连
// （ACP SDK 已随扩展打包，此处仅管理外部 agent CLI）。
//
// 安装只在用户点了设置卡按钮 / 主 agent 明确调用时发生——不静默往环境里装第三方 CLI。
// 版本策略沿用 ocr / rea 先例：永远装 dist-tags.latest，不钉版本。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAcpContext } from "../ctx.js";
import { findExecutable, type AcpAgentPreset, type AcpInstallSource } from "../presets.js";
import {
    DEFAULT_INSTALL_TIMEOUT_MS,
    DEFAULT_NPM_REGISTRY,
    OUTPUT_TAIL_CHARS,
    backupLiveModules,
    buildNpmInstallSpec,
    cleanupStaleBackups,
    describeError,
    fetchNpmDistTagLatest,
    isWinCommandNotFound,
    listBackupDirs,
    recoverOrphanBackup,
    restoreModulesBackup,
    runProcessWithTimeout,
    type ProcessRunSpec,
    type RestoreBackupFsOps,
} from "../../../shared/npm-spawn.js";

/** 安装超时：adapter 包可能带平台二进制（codex）下载慢，统一 10 分钟。 */
export const ADAPTER_INSTALL_TIMEOUT_MS = DEFAULT_INSTALL_TIMEOUT_MS;

/** `<bin> --version` 版本探测超时：尽力而为，不让一个不认 --version 的 CLI 拖住安装流程。 */
const VERSION_PROBE_TIMEOUT_MS = 15_000;

/** npm registry（可注入以便测试）。 */
export const DEFAULT_REGISTRY = DEFAULT_NPM_REGISTRY;

/** script 型的受管标记文件名（安装脚本成功后写在受管位）。 */
const INSTALL_MARKER_FILE = "installed.json";

const LOG_TAG = "adapter-installer";
const NPM_ENOENT_HINT = "npm 不在 PATH：请确认 Node / npm 已安装且在服务的 PATH 中";

function isNonEmptyFile(filePath: string): boolean {
    try {
        const st = statSync(filePath);
        return st.isFile() && st.size > 0;
    } catch {
        return false;
    }
}

export class AdapterInstallError extends Error {
    constructor(
        message: string,
        /** npm 的 stderr 尾部 / 安装脚本的 stdout+stderr 尾部；超时也带上已收集到的部分。 */
        readonly stderrTail?: string,
    ) {
        super(message);
        this.name = "AdapterInstallError";
    }
}

const inFlightAdapters = new Set<string>();
function getInFlightAdapters(): Set<string> {
    return inFlightAdapters;
}

/** 指定 preset 是否正有受管安装进行中（HTTP 路由与设置表单共用互斥口径）。 */
export function isAdapterInstalling(id: string): boolean {
    return getInFlightAdapters().has(id);
}

/** 受管安装位：<DATA_DIR>/vendor/acp-agents（支持 ACP_AGENTS_INSTALL_DIR 覆盖）。 */
export function acpAgentsInstallDir(): string {
    return process.env.ACP_AGENTS_INSTALL_DIR?.trim() || getAcpContext().paths.vendorDir();
}

/** 受管安装位：<ACP_AGENTS_INSTALL_DIR ?? vendorRoot/acp-agents>/adapters/<id>。 */
export function adapterInstallDir(id: string): string {
    return join(acpAgentsInstallDir(), "adapters", id);
}

// ─── 状态探测 ───────────────────────────────────────────────────────────

export interface AdapterStatus {
    /** 受管位或 PATH 上任一处探测到即 true。 */
    installed: boolean;
    /** true = 由本安装器装（npm 型在受管位；script 型有成功标记），设置卡据此决定能否「更新」。 */
    managed: boolean;
    /** 仅受管安装能拿到（npm 型读 package.json；script 型取安装时探到的值）；PATH 探测不做版本探测。 */
    version?: string;
    /** 可执行文件绝对路径。 */
    path?: string;
}

type NpmSource = Extract<AcpInstallSource, { kind: "npm" }>;
type ScriptSource = Extract<AcpInstallSource, { kind: "script" }>;

/** npm 型受管布局里的 bin：Windows 下优先选 npm 生成的 .cmd shim，回退无后缀路径（兼容 POSIX 与仅写裸文件的桩布局）。 */
function managedBinPathInModules(modulesDir: string, bin: string): string {
    const base = join(modulesDir, ".bin", bin);
    if (process.platform === "win32") {
        const cmd = `${base}.cmd`;
        if (existsSync(cmd)) return cmd;
    }
    return base;
}

function managedBinPath(installDir: string, bin: string): string {
    return managedBinPathInModules(join(installDir, "node_modules"), bin);
}

function readPackageVersion(pkgDir: string): string | undefined {
    try {
        const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version?: unknown };
        return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : undefined;
    } catch {
        return undefined;
    }
}

function readManagedNpmFromModules(modulesDir: string, source: NpmSource): { version: string; binPath: string } | undefined {
    const binPath = managedBinPathInModules(modulesDir, source.bin);
    if (!isNonEmptyFile(binPath)) return undefined;
    const version = readPackageVersion(join(modulesDir, source.package));
    return version ? { version, binPath } : undefined;
}

/** npm 型受管位是否完整：package.json 带 version 且 .bin/<bin> 在；任一缺失视为没受管安装（半残不当成可用）。 */
function readManagedNpm(installDir: string, source: NpmSource): { version: string; binPath: string } | undefined {
    return readManagedNpmFromModules(join(installDir, "node_modules"), source);
}

/** 将备份目录恢复到 live `node_modules`（共享回滚实现）。 */
export function restoreAdapterModulesBackup(
    installDir: string,
    liveModules: string,
    backupModules: string,
    fsOps?: RestoreBackupFsOps,
): boolean {
    return restoreModulesBackup(installDir, liveModules, backupModules, LOG_TAG, fsOps);
}

function recoverOrphanAdapterBackup(installDir: string, source: NpmSource): boolean {
    return recoverOrphanBackup(installDir, (dir) => readManagedNpmFromModules(dir, source) !== undefined, LOG_TAG);
}

/** script 型的受管标记：装成功后写 { installedAt, path, version? }。 */
interface InstallMarker {
    readonly installedAt: string;
    readonly path: string;
    readonly version?: string;
}

function markerPath(installDir: string): string {
    return join(installDir, INSTALL_MARKER_FILE);
}

function readInstallMarker(installDir: string): InstallMarker | undefined {
    try {
        const raw = JSON.parse(readFileSync(markerPath(installDir), "utf8")) as Partial<InstallMarker>;
        if (typeof raw.path !== "string" || raw.path === "") return undefined;
        return {
            installedAt: typeof raw.installedAt === "string" ? raw.installedAt : "",
            path: raw.path,
            version: typeof raw.version === "string" && raw.version !== "" ? raw.version : undefined,
        };
    } catch {
        return undefined;
    }
}

/**
 * 探测安装状态：受管位优先，其次 PATH（findExecutable 含 ~/.local/bin 等兜底目录），都没有 → 未安装。
 * npm 型受管 = package.json 版本 + .bin/<bin>；script 型受管 = installed.json 标记且标记指向的文件还在。
 */
export function readAdapterStatus(preset: AcpAgentPreset, deps: { installDir?: string; findExecutable?: typeof findExecutable } = {}): AdapterStatus {
    const installDir = deps.installDir ?? adapterInstallDir(preset.id);
    const source = preset.source;
    if (source.kind === "npm") {
        let managed = readManagedNpm(installDir, source);
        if (!managed) {
            if (isAdapterInstalling(preset.id)) {
                // 升级进行中旧 node_modules 已被移至 .bak-*：只读回看备份，避免刷新面板/API 闪回「未安装」且不泄露 .bak-* 路径
                for (const bak of listBackupDirs(installDir)) {
                    const backed = readManagedNpmFromModules(bak, source);
                    if (backed) return { installed: true, managed: true, version: backed.version };
                }
            } else if (recoverOrphanAdapterBackup(installDir, source)) {
                managed = readManagedNpm(installDir, source);
            }
        }
        if (managed) return { installed: true, managed: true, version: managed.version, path: managed.binPath };
    } else {
        // 标记指向的文件可能已被用户删掉 / 换了安装方式（brew、winget）：标记失效就不冒充已安装，落到 PATH 探测
        const marker = readInstallMarker(installDir);
        let markerFileExists = false;
        if (marker) {
            try {
                markerFileExists = statSync(marker.path).isFile();
            } catch {
                markerFileExists = false;
            }
        }
        if (marker && markerFileExists) {
            return { installed: true, managed: true, version: marker.version, path: marker.path };
        }
    }
    const onPath = (deps.findExecutable ?? findExecutable)(preset.command);
    return onPath ? { installed: true, managed: false, path: onPath } : { installed: false, managed: false };
}

// ─── 安装 ───────────────────────────────────────────────────────────────

export interface InstallAdapterDeps {
    /** spawn 注入（测试）；缺省 node:child_process.spawn。 */
    spawnImpl?: typeof spawn;
    /** 安装位注入（测试）；缺省 adapterInstallDir(preset.id)。 */
    installDir?: string;
    /** registry 基址注入（测试）；缺省 DEFAULT_REGISTRY。 */
    registryBase?: string;
    /** 安装后的自检注入：对最终 binPath 调一次，抛错 = 安装失败。 */
    verify?: (binPath: string) => Promise<void>;
}

function describeExit(code: number | null): string {
    return code === null ? "（被信号终止）" : String(code);
}

function ensureInstallDir(installDir: string): void {
    try {
        mkdirSync(installDir, { recursive: true });
    } catch (error) {
        throw new AdapterInstallError(`无法创建安装位 ${installDir}：${describeError(error)}`);
    }
}

async function runToExit(spec: ProcessRunSpec, spawnImpl: typeof spawn, isWin32: boolean): Promise<{ code: number | null; tail: string }> {
    const res = await runProcessWithTimeout(spec, spawnImpl, isWin32, ADAPTER_INSTALL_TIMEOUT_MS);
    if (!res.ok) {
        if (res.kind === "timeout") {
            throw new AdapterInstallError(
                `${spec.label}超时（${Math.round(ADAPTER_INSTALL_TIMEOUT_MS / 60_000)} 分钟），已终止`,
                res.tail || undefined,
            );
        }
        const hint = res.enoent && spec.enoentHint ? `——${spec.enoentHint}` : "";
        throw new AdapterInstallError(`${spec.label}启动失败：${res.message}${hint}`);
    }
    return { code: res.code, tail: res.tail };
}

/**
 * npm adapter 缺省自检：不额外起子进程（避免不认 --version 的 ACP server 挂在 stdio 上），
 * 但经 statSync 解析符号链接并核对最终可执行入口是常规非空文件，拦截悬空软链/空文件/目录。
 */
async function defaultVerifyNpmBin(binPath: string): Promise<void> {
    let st;
    try {
        st = statSync(binPath);
    } catch {
        throw new Error("目标文件不可访问或为悬空符号链接");
    }
    if (!st.isFile()) throw new Error("目标不是常规文件");
    if (st.size <= 0) throw new Error("目标文件为空（0 字节）");
}

/** 自检：注入了才跑。 */
async function runVerify(preset: AcpAgentPreset, verify: InstallAdapterDeps["verify"], binPath: string): Promise<void> {
    if (!verify) return;
    try {
        await verify(binPath);
    } catch (error) {
        throw new AdapterInstallError(`${preset.displayName} 安装后自检失败（${binPath}）：${describeError(error)}`);
    }
}

async function installNpmAdapter(
    preset: AcpAgentPreset,
    source: NpmSource,
    installDir: string,
    deps: InstallAdapterDeps,
    spawnImpl: typeof spawn,
    isWin32: boolean,
): Promise<{ version: string; installDir: string; binPath: string }> {
    // 升级已有受管安装时先尽力 O(1) 备份旧 node_modules，失败/超时/自检失败时回滚防写坏
    const liveModules = join(installDir, "node_modules");
    recoverOrphanAdapterBackup(installDir, source);
    const backupModules = backupLiveModules(installDir, liveModules);
    try {
        const registryBase = deps.registryBase ?? DEFAULT_REGISTRY;
        const label = `${preset.displayName} 安装`;
        const built = buildNpmInstallSpec({
            installDir,
            packageSpec: `${source.package}@latest`,
            registryBase,
            label,
            enoentHint: NPM_ENOENT_HINT,
            isWin32,
        });
        if (!built.ok) {
            const hint = built.enoent ? `——${NPM_ENOENT_HINT}` : "";
            throw new AdapterInstallError(`${label}启动失败：${built.message}${hint}`);
        }
        const { code, tail } = await runToExit(built.spec, spawnImpl, isWin32);
        if (code !== 0) {
            const hint = isWinCommandNotFound(isWin32, code, tail) ? `——${NPM_ENOENT_HINT}` : "";
            throw new AdapterInstallError(`npm install ${source.package} 退出码 ${describeExit(code)}${hint}`, tail || undefined);
        }

        // 安装后回读落盘版本（@latest 与 registry 元数据可能不同步）；包目录 / version / bin 任一缺失都算装坏了
        const pkgDir = join(installDir, "node_modules", source.package);
        const version = readPackageVersion(pkgDir);
        if (!version) {
            throw new AdapterInstallError(`npm install 退出码 0 但安装位缺少 ${source.package} 包或 package.json 没有 version（布局漂移？）：${pkgDir}`);
        }
        const binPath = managedBinPath(installDir, source.bin);
        if (!existsSync(binPath)) {
            throw new AdapterInstallError(`安装位找不到可执行文件 ${source.bin}：${binPath}（包的 bin 字段变了？）`);
        }
        // 缺省不跑 `--version` 硬自检（不认该参数的 CLI 会以 ACP server 挂在 stdio 上），改做无进程开销的落盘文件校验；
        // 真实自检（--version / 握手）可由调用方注入 deps.verify 覆盖。
        await runVerify(preset, deps.verify ?? defaultVerifyNpmBin, binPath);
        cleanupStaleBackups(installDir);
        return { version, installDir, binPath };
    } catch (error) {
        if (backupModules && existsSync(backupModules)) {
            restoreAdapterModulesBackup(installDir, liveModules, backupModules);
        }
        throw error;
    }
}

/** 从 `--version` 输出里取版本：优先首个 semver 形态的 token（兼容「agy 1.2.3」/「codex-acp 0.1.0」），否则首个非空行。 */
function extractVersion(output: string): string | undefined {
    const semver = output.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0];
    if (semver) return semver;
    const line = output
        .split(/\r?\n/)
        .map((part) => part.trim())
        .find(Boolean);
    // 一整屏 banner 不是版本号
    return line && line.length <= 100 ? line : undefined;
}

/** `<bin> --version` 尽力探测版本：任何失败（起不来 / 超时 / 无输出）都是 "unknown"，不影响安装结果。 */
async function probeVersion(binPath: string, spawnImpl: typeof spawn): Promise<string> {
    return new Promise<string>((resolve) => {
        let child: ChildProcess;
        try {
            child = spawnImpl(binPath, ["--version"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        } catch {
            resolve("unknown");
            return;
        }
        let output = "";
        const feed = (chunk: Buffer) => {
            output = `${output}${chunk}`.slice(-OUTPUT_TAIL_CHARS);
        };
        child.stdout?.on("error", () => {});
        child.stderr?.on("error", () => {});
        child.stdout?.on("data", feed);
        child.stderr?.on("data", feed);
        let childExited = false;
        child.once("exit", () => {
            childExited = true;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: string) => {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            resolve(value);
        };
        timer = setTimeout(() => {
            if (!childExited && child.exitCode == null && child.signalCode == null) {
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* 尽力而为 */
                }
            }
            finish("unknown");
        }, VERSION_PROBE_TIMEOUT_MS);
        child.on("error", () => finish("unknown"));
        // 非零退出（如 CLI 不认 --version 而打 stderr 报错）不能把错误信息当成版本号写入 installed.json
        child.on("close", (code) => finish(code === 0 ? (extractVersion(output) ?? "unknown") : "unknown"));
    });
}

async function installScriptAdapter(
    preset: AcpAgentPreset,
    source: ScriptSource,
    installDir: string,
    deps: InstallAdapterDeps,
    spawnImpl: typeof spawn,
    isWin32: boolean,
): Promise<{ version: string; installDir: string; binPath: string }> {
    if (isWin32) {
        // 官方脚本是 `curl | bash` 形态，没有 cmd 对应物；优先展示预设的 Windows 手动命令（如 winget）
        throw new AdapterInstallError(`官方安装脚本只支持 macOS/Linux，请手动安装：${source.winHint ?? preset.install}`);
    }
    ensureInstallDir(installDir);
    // stdin 关掉：脚本若想交互（确认 / 要 sudo）会读到 EOF 而不是永远挂着；detached 让超时可杀整棵 curl|bash 进程组
    const spec: ProcessRunSpec = {
        command: "sh",
        args: ["-c", source.posix],
        opts: { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true },
        label: `${preset.displayName} 安装脚本`,
    };
    const { code, tail } = await runToExit(spec, spawnImpl, isWin32);
    if (code !== 0) {
        throw new AdapterInstallError(`安装脚本退出码 ${describeExit(code)}`, tail || undefined);
    }
    // 脚本把 bin 装到用户目录（~/.local/bin 等）而非受管位：用 PATH 探测确认真的装上了
    const binPath = findExecutable(source.verifyBin);
    if (!binPath) {
        throw new AdapterInstallError(
            `脚本执行成功但 PATH 上找不到 ${source.verifyBin}（安装器可能装到了别的目录；确认位置后可重启服务刷新 PATH）`,
            tail || undefined,
        );
    }
    await runVerify(preset, deps.verify, binPath);
    const version = await probeVersion(binPath, spawnImpl);
    const marker: InstallMarker = { installedAt: new Date().toISOString(), path: binPath, version };
    writeFileSync(markerPath(installDir), `${JSON.stringify(marker, null, 2)}\n`);
    return { version, installDir, binPath };
}

/**
 * 安装 / 更新一个预设的 adapter。npm 型：`npm install --prefix <受管位> <package>@latest --registry …`，
 * 装完回读版本、核对 bin、自检；script 型（仅 posix）：`sh -c <官方脚本>`，装完 PATH 上必须能找到 verifyBin。
 * 失败一律以 AdapterInstallError 抛出（带输出尾部），成功返回 { version, installDir, binPath }。
 */
export async function installAdapter(
    preset: AcpAgentPreset,
    deps: InstallAdapterDeps = {},
): Promise<{ version: string; installDir: string; binPath: string }> {
    // 调用时读 platform 而非模块级常量：win32 分支才能在 POSIX 上用 platform 桩测
    const isWin32 = process.platform === "win32";
    const spawnImpl = deps.spawnImpl ?? spawn;
    const installDir = deps.installDir ?? adapterInstallDir(preset.id);
    const source = preset.source;
    const inFlight = getInFlightAdapters();
    if (inFlight.has(preset.id)) {
        throw new AdapterInstallError(`${preset.displayName} 安装正在进行中，请稍候`);
    }
    inFlight.add(preset.id);
    try {
        if (source.kind === "npm") {
            ensureInstallDir(installDir);
            return await installNpmAdapter(preset, source, installDir, deps, spawnImpl, isWin32);
        }
        return await installScriptAdapter(preset, source, installDir, deps, spawnImpl, isWin32);
    } finally {
        inFlight.delete(preset.id);
    }
}

// ─── 最新版查询 ─────────────────────────────────────────────────────────

/**
 * 查 npm registry 的 dist-tags.latest（设置卡「检查更新」用）。
 * 「检查更新」是锦上添花：离线 / registry 故障 / 元数据异常一律返回 undefined，不让设置卡报错。
 */
export async function fetchAdapterLatest(packageName: string, registryBase?: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
    const res = await fetchNpmDistTagLatest(packageName, registryBase, fetchImpl);
    return res.ok ? res.version : undefined;
}
