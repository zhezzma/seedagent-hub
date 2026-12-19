// src/extensions/secret-vault/paths.ts
//
// credentials 目录的路径知识归本扩展自有（凭据的目录布局是 secret-vault 的
// 实现细节，不再挂到全局 Paths 上）。由 activate(ctx) 用 ctx.paths.dataDir 注入。
import { join } from "node:path";

let configuredCredentialsDir: string | undefined;

export function configureCredentialsDir(dataDir: string): string {
    configuredCredentialsDir = join(dataDir, "credentials");
    return configuredCredentialsDir;
}

/** credentials 目录：<DATA_DIR>/extension-data/secret-vault/credentials */
export function credentialsDir(): string {
    if (!configuredCredentialsDir) {
        throw new Error("[secret-vault] credentialsDir not configured — activate(ctx) must run first");
    }
    return configuredCredentialsDir;
}
