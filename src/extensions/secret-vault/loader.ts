// src/extensions/secret-vault/loader.ts
import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { SecretVault, SecretEntry, ParamEntry } from "./vault.js";
import type { ExtensionContext } from "@seedagent/sdk";
import { credentialRelativePath } from "./paths.js";

// ── manifest.json 类型定义 ──────────────────────────────────────────
export interface ManifestSecret {
    /** credential.json 中对应的字段名 */
    field: string;
    /** 密钥用途描述，注入到 system prompt 中 */
    description: string;
}

export interface ManifestParam {
    /** 参数值 */
    value: string;
    /** 参数用途描述 */
    description: string;
}

export interface Manifest {
    /** 服务名称，展示用 */
    name: string;
    /** 服务整体描述 */
    description: string;
    /**
     * 密钥映射表：
     *   key   = 占位符名称，如 "GITHUB_TOKEN"
     *   value = { field: credential.json 中的字段, description }
     */
    secrets: Record<string, ManifestSecret>;
    /**
     * 公开参数，直接存放在 manifest.json 中。
     * 不需要保护、不脱敏，LLM 可直接读取。
     */
    params?: Record<string, ManifestParam>;
}

// ── 进程内 mtime 缓存，跨 reload 保留 ─────────────────────────────
interface CacheEntry {
    mtime: number;
    parsed: unknown;
}
const fileCache = new Map<string, CacheEntry>();

// 写操作推进代次，装载方在下次读取或并发装载期间检测失效。
let invalidationEpoch = 0;

export function readInvalidationEpoch(): number {
    return invalidationEpoch;
}

export function invalidateCredentialsCache(targetDir: string): void {
    invalidationEpoch++;
    clearLoaderFileCache(targetDir);
}

/**
 * 清除 loader 的 mtime 解析缓存（默认清全部，或仅清指定 credentialsDir 下的条目）。
 * 供凭据写接口（增删改）与测试调用，避免同 jiffy 内改写文件被旧 mtime 缓存吞掉。
 */
export function clearLoaderFileCache(targetDir?: string): void {
    if (!targetDir) {
        fileCache.clear();
        return;
    }
    const normalizedDir = resolve(targetDir);
    const dirPrefix = normalizedDir.endsWith(sep) ? normalizedDir : `${normalizedDir}${sep}`;
    for (const cachedPath of fileCache.keys()) {
        if (cachedPath === normalizedDir || cachedPath.startsWith(dirPrefix)) {
            fileCache.delete(cachedPath);
        }
    }
}

/**
 * 读取 JSON 文件，命中 mtime 缓存时直接返回上次解析结果。
 * reload 时若文件未变化，零 I/O 开销。
 */
async function readJsonCached<T>(path: string): Promise<T | null> {
    const cacheKey = resolve(path);
    try {
        const s = await stat(cacheKey);
        const cached = fileCache.get(cacheKey);
        if (cached && cached.mtime === s.mtimeMs) {
            return cached.parsed as T;
        }
        const raw = await readFile(cacheKey, "utf-8");
        const parsed = JSON.parse(raw) as T;
        fileCache.set(cacheKey, { mtime: s.mtimeMs, parsed });
        return parsed;
    } catch {
        return null;
    }
}

/**
 * 扫描 credentialsDir，按以下约定加载密钥：
 *
 * credentialsDir/
 * ├── github/
 * │   ├── credential.json   ← 实际数据
 * │   └── manifest.json     ← 描述文件（定义哪些字段是密钥）
 * ├── cloudflare/
 * │   ├── credential.json
 * │   └── manifest.json
 * └── ...
 *
 * 只有 manifest.json 的 secrets 字段中明确列出的字段才会被保护。
 */
/** 剔除 fileCache 中归属当前 credentialsDir 但本次扫描未见到的旧路径条目，防已删服务明文凭据滞留内存。 */
function pruneFileCache(credentialsDir: string, seenPaths: ReadonlySet<string>): void {
    const normalizedDir = resolve(credentialsDir);
    const dirPrefix = normalizedDir.endsWith(sep) ? normalizedDir : `${normalizedDir}${sep}`;
    for (const cachedPath of fileCache.keys()) {
        if (cachedPath.startsWith(dirPrefix) && !seenPaths.has(cachedPath)) {
            fileCache.delete(cachedPath);
        }
    }
}

export async function loadCredentials(
    vault: SecretVault,
    credentialsDir: string,
    credentials: ExtensionContext["host"]["credentials"],
    warn: (message: string) => void = (message) => console.warn(message),
): Promise<void> {
    const resolvedDir = resolve(credentialsDir);
    const seenPaths = new Set<string>();
    let entries: string[];
    try {
        entries = (await readdir(resolvedDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("[secret-vault] Credentials directory unavailable");
        pruneFileCache(resolvedDir, seenPaths);
        warn(`[secret-vault] credentials dir not found: ${credentialsDir}`);
        return;
    }

    // 并发读取所有服务目录
    await Promise.all(
        entries.map(async (entry) => {
            const serviceDir = resolve(resolvedDir, entry);
            const manifestPath = resolve(serviceDir, "manifest.json");
            // Cache plain manifest metadata only; host protects credential values.
            const manifest = await readJsonCached<Manifest>(manifestPath);
            if (!manifest) return;
            seenPaths.add(manifestPath);
            const credential = credentials.readJson<Record<string, unknown>>(credentialRelativePath(entry));
            if (credential === undefined) return;
            if (!credential || typeof credential !== "object" || Array.isArray(credential)) {
                throw new Error("[secret-vault] Credential data is invalid");
            }

            const secrets: SecretEntry[] = [];
            for (const [secretName, def] of Object.entries(manifest.secrets)) {
                const value = credential[def.field];
                if (typeof value === "string" && value.trim()) {
                    secrets.push({ name: secretName, value: value.trim(), description: def.description });
                } else {
                    warn(
                        `[secret-vault] ${entry}: field "${def.field}" missing or empty for secret "${secretName}"`
                    );
                }
            }

            // 构建公开参数列表
            const params: ParamEntry[] = [];
            if (manifest.params) {
                for (const [paramName, param] of Object.entries(manifest.params)) {
                    if (paramName && param.value) {
                        params.push({ name: paramName, value: param.value, description: param.description });
                    }
                }
            }

            // 注册服务（含密钥和参数）
            vault.addService({
                name: manifest.name,
                description: manifest.description,
                dir: entry,
                secrets,
                params,
            });
        })
    );

    pruneFileCache(resolvedDir, seenPaths);
}
