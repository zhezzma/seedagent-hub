import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionLogger } from "@seedagent/sdk";
import { KeyRotatorConfig, type KeyRotatorCredentials } from "./config.js";
import { configureKeyRotatorCallbacks, KeyRotator } from "./rotator.js";

let configuredConfigFile: string | undefined;
let configuredCredentials: KeyRotatorCredentials | undefined;
let configuredLog: Pick<ExtensionLogger, "info" | "warn"> | undefined;
let runtimeInstance: KeyRotatorRuntime | undefined;

export function configureKeyRotatorRuntime(opts: {
    configFile: string;
    credentials: KeyRotatorCredentials;
    log?: Pick<ExtensionLogger, "info" | "warn">;
    isDisabled?: () => boolean;
}): void {
    configuredConfigFile = opts.configFile;
    configuredCredentials = opts.credentials;
    configuredLog = opts.log;
    configureKeyRotatorCallbacks({ isDisabled: opts.isDisabled, log: opts.log });
    // Re-create runtime if config path changes (e.g. hot reload or tests)
    runtimeInstance = undefined;
}

/** key-rotator 配置文件：<DATA_DIR>/extension-data/key-rotator/key-rotator.json，扩展自管理。 */
export function keyRotatorConfigFile(): string {
    if (!configuredConfigFile) {
        throw new Error("[key-rotator] runtime configFile not configured");
    }
    return configuredConfigFile;
}

/** 残留临时文件的清扫时限：save() 的 write→rename 之间被 SIGKILL 时唯一名
 *  临时文件（含明文 key，0600）会永久残留并无限累积，超时的视为死残留。 */
const STALE_TEMP_FILE_MS = 3600_000;

/**
 * 清扫历史崩溃残留的临时文件。仅在首次初始化时执行一次；活跃写入的临时文件
 * 寿命是同 tick 内几行同步代码，超时时限内的误删风险为零。
 */
function sweepStaleTempFiles(): void {
    try {
        const dir = dirname(keyRotatorConfigFile());
        if (!existsSync(dir)) return;
        const cutoff = Date.now() - STALE_TEMP_FILE_MS;
        for (const name of readdirSync(dir)) {
            if (!name.startsWith(".key-rotator.") || !name.endsWith(".tmp")) continue;
            const full = join(dir, name);
            try {
                if (statSync(full).mtimeMs < cutoff) {
                    unlinkSync(full);
                    (configuredLog?.info ?? console.info)(`[key-rotator] swept stale temp file ${name}`);
                }
            } catch {
                // 单个文件清扫失败（竞态删除/权限）不影响其余
            }
        }
    } catch (error) {
        (configuredLog?.warn ?? console.warn)(`[key-rotator] failed to sweep stale temp files: ${error}`);
    }
}

interface KeyRotatorRuntime {
    config: KeyRotatorConfig;
    rotator: KeyRotator;
}

/**
 * 模块级单例：session 扩展钩子（错误上报）与 credential wrapper、设置表单
 * 共享同一份 config/rotator 实例。
 */
export function getKeyRotatorRuntime(): KeyRotatorRuntime {
    if (!runtimeInstance) {
        sweepStaleTempFiles();
        const warn = (msg: string) => (configuredLog?.warn ?? console.warn)(msg);
        if (!configuredCredentials) throw new Error("[key-rotator] credential service not configured");
        const config = new KeyRotatorConfig(configuredCredentials, warn);
        runtimeInstance = { config, rotator: new KeyRotator(config, Math.random, configuredLog) };
    }
    return runtimeInstance;
}
