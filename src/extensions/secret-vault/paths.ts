// src/extensions/secret-vault/paths.ts
//
// credentials 目录的路径知识归本扩展自有（凭据的目录布局是 secret-vault 的
// 实现细节，不再挂到全局 Paths 上）。由 activate(ctx) 用 ctx.paths.dataDir 注入。
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";

let configuredCredentialsDir: string | undefined;
type Credentials = ExtensionContext["host"]["credentials"];
let configuredCredentials: Credentials | undefined;

export function configureCredentialsDir(dataDir: string, credentials: Credentials): string {
    configuredCredentialsDir = join(dataDir, "credentials");
    configuredCredentials = credentials;
    return configuredCredentialsDir;
}

/** credentials 目录：<DATA_DIR>/extension-data/secret-vault/credentials */
export function credentialsDir(): string {
    if (!configuredCredentialsDir) {
        throw new Error("[secret-vault] credentialsDir not configured — activate(ctx) must run first");
    }
    return configuredCredentialsDir;
}

export function credentialsStore(): Credentials {
    if (!configuredCredentials) throw new Error("[secret-vault] credential service not configured");
    return configuredCredentials;
}

export function credentialRelativePath(dir: string): string {
    return `credentials/${dir}/credential.json`;
}
