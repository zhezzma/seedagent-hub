// src/extensions/secret-vault/store.ts
//
// 凭据目录（<DATA_DIR>/extension-data/secret-vault/credentials/<dir>/）的增删改查与校验层。
// 每次写入（create / update / delete）成功后主动调用 invalidateCredentialsCache()，
// 归零扫描冷却与指纹缓存，确保保存即刻生效（方案 B）。
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { isRecord } from "../../shared/record.js";
import { invalidateCredentialsCache, type Manifest, type ManifestParam, type ManifestSecret } from "./loader.js";
import { credentialsDir } from "./paths.js";

export interface VaultSecretItem {
    /** 占位符名称（如 GITHUB_TOKEN，匹配 /^[A-Z0-9_]+$/） */
    name: string;
    /** credential.json 中的字段名（默认同 name.toLowerCase()） */
    field: string;
    /** 密钥真实值 */
    value: string;
    /** 密钥用途描述 */
    description: string;
}

export interface VaultParamItem {
    /** 公开参数名 */
    name: string;
    /** 参数值 */
    value: string;
    /** 参数用途描述 */
    description: string;
}

export interface VaultServiceRecord {
    /** 服务目录名（唯一标识，如 github） */
    dir: string;
    /** 展示名称（如 GitHub） */
    name: string;
    /** 服务描述 */
    description: string;
    /** 属于该服务的密钥列表 */
    secrets: VaultSecretItem[];
    /** 属于该服务的公开参数列表 */
    params: VaultParamItem[];
}

export interface VaultServiceWriteInput {
    dir?: string;
    name: string;
    description: string;
    secrets: VaultSecretItem[];
    params: VaultParamItem[];
}

export type StoreResult<T> =
    | { ok: true; value: T }
    | { ok: false; status: 400 | 404 | 409; message: string };

const CREATE_DIR_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET_NAME_RE = /^[A-Z0-9_]+$/;
const WINDOWS_RESERVED_NAMES = new Set([
    "con", "prn", "aux", "nul",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_SERVICE_NAME_LEN = 120;
const MAX_DESC_LEN = 500;
const MAX_KEY_NAME_LEN = 128;
const MAX_SECRET_VALUE_LEN = 64 * 1024;
const MAX_PARAM_VALUE_LEN = 4096;
const MAX_ITEMS_PER_SERVICE = 100;

function isInsideDir(baseDir: string, candidate: string): boolean {
    const rel = relative(baseDir, candidate);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 校验新建时的服务目录标识（严格小写 slug，跨平台安全）。 */
export function validateCreateDir(raw: unknown): { ok: true; dir: string } | { ok: false; message: string } {
    if (typeof raw !== "string") {
        return { ok: false, message: "账号标识（dir）必填" };
    }
    const dir = raw.trim();
    if (!CREATE_DIR_RE.test(dir)) {
        return { ok: false, message: "账号标识仅允许小写字母、数字、连字符(-)与下划线(_)，且需以字母或数字开头（最长 64 位）" };
    }
    if (WINDOWS_RESERVED_NAMES.has(dir.toLowerCase())) {
        return { ok: false, message: `账号标识不能使用系统保留名 "${dir}"` };
    }
    return { ok: true, dir };
}

/** 校验已有目录路径段（兼容手工建好的旧目录，严格阻断空白填充、控制字符、路径穿越与非法分隔符）。 */
export function validateExistingDirSegment(raw: string): string | null {
    if (!raw || raw !== raw.trim()) return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    if (raw === "." || raw === "..") return null;
    if (raw.includes("/") || raw.includes("\\") || raw.includes(":")) return null;
    if (raw.endsWith(".") || raw.endsWith(" ")) return null;
    if (raw.length > 128) return null;
    const root = resolve(credentialsDir());
    const target = resolve(root, raw);
    if (!isInsideDir(root, target)) return null;
    if (relative(root, target).includes(sep) || relative(root, target).includes("/")) return null;
    return raw;
}

/**
 * 校验目标目录为 credentialsDir 下真实存在的有效凭据服务目录：
 * 1. 精确大小写匹配目录项（消除 Windows/macOS 大小写不敏感文件系统上的别名碰撞）；
 * 2. 非符号链接目录且 realpath 严格落在 credentialsDir 内；
 * 3. 目录内必须包含非符号链接普通文件 manifest.json（防止 PUT/DELETE 误覆盖或递归删除非凭据子目录）。
 */
function resolveVerifiedServiceDir(dir: string): string | null {
    const root = resolve(credentialsDir());
    const target = resolve(root, dir);
    if (!isInsideDir(root, target)) return null;
    try {
        const entries = readdirSync(root, { withFileTypes: true });
        if (!entries.some((e) => e.isDirectory() && e.name === dir)) {
            return null;
        }
        const st = lstatSync(target);
        if (!st.isDirectory()) return null;
        const realRoot = realpathSync(root);
        const realTarget = realpathSync(target);
        if (!isInsideDir(realRoot, realTarget)) return null;

        const manifestPath = join(target, "manifest.json");
        const manifestStat = lstatSync(manifestPath);
        if (!manifestStat.isFile()) return null;
        const realManifest = realpathSync(manifestPath);
        if (!isInsideDir(realTarget, realManifest)) return null;
        return target;
    } catch {
        return null;
    }
}

/** 读取单个服务目录的 manifest.json 与 credential.json。 */
function readServiceDir(root: string, entry: string): VaultServiceRecord | null {
    const serviceDir = resolve(root, entry);
    if (!isInsideDir(root, serviceDir)) return null;
    let manifest: Manifest;
    try {
        const raw = readFileSync(join(serviceDir, "manifest.json"), "utf-8");
        const parsed = JSON.parse(raw) as unknown;
        if (!isRecord(parsed) || typeof parsed.name !== "string" || !parsed.name.trim()) {
            return null;
        }
        manifest = parsed as unknown as Manifest;
    } catch {
        return null;
    }

    let credential: Record<string, unknown> = {};
    try {
        const rawCred = readFileSync(join(serviceDir, "credential.json"), "utf-8");
        const parsedCred = JSON.parse(rawCred) as unknown;
        if (isRecord(parsedCred)) {
            credential = parsedCred;
        }
    } catch {
        // 缺少或无法解析 credential.json 时允许展示并在 UI 中补全保存
    }

    const secrets: VaultSecretItem[] = [];
    if (isRecord(manifest.secrets)) {
        for (const [secretName, rawDef] of Object.entries(manifest.secrets)) {
            if (!isRecord(rawDef)) continue;
            const field = typeof rawDef.field === "string" && rawDef.field.trim()
                ? rawDef.field.trim()
                : secretName.toLowerCase();
            const rawVal = Object.prototype.hasOwnProperty.call(credential, field)
                ? credential[field]
                : undefined;
            secrets.push({
                name: secretName,
                field,
                value: typeof rawVal === "string" ? rawVal : "",
                description: typeof rawDef.description === "string" ? rawDef.description : "",
            });
        }
    }

    const params: VaultParamItem[] = [];
    if (isRecord(manifest.params)) {
        for (const [paramName, rawParam] of Object.entries(manifest.params)) {
            if (!isRecord(rawParam)) continue;
            params.push({
                name: paramName,
                value: typeof rawParam.value === "string" ? rawParam.value : "",
                description: typeof rawParam.description === "string" ? rawParam.description : "",
            });
        }
    }

    return {
        dir: entry,
        name: manifest.name,
        description: typeof manifest.description === "string" ? manifest.description : "",
        secrets,
        params,
    };
}

/** 列出所有已注册凭据服务（按名称排序）。 */
export function listVaultServices(): VaultServiceRecord[] {
    const root = resolve(credentialsDir());
    let dirents;
    try {
        dirents = readdirSync(root, { withFileTypes: true });
    } catch {
        return [];
    }
    const records: VaultServiceRecord[] = [];
    for (const d of dirents) {
        if (!d.isDirectory()) continue;
        const record = readServiceDir(root, d.name);
        if (record) records.push(record);
    }
    return records.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}

/** 读取单个凭据服务详情（非法 dir 返回 400，不存在/非凭据目录返回 404）。 */
export function getVaultService(rawDir: string): StoreResult<VaultServiceRecord> {
    const dir = validateExistingDirSegment(rawDir);
    if (!dir) return { ok: false, status: 400, message: "非法的账号标识" };
    if (!resolveVerifiedServiceDir(dir)) {
        return { ok: false, status: 404, message: `未找到账号 "${dir}"` };
    }
    const record = readServiceDir(resolve(credentialsDir()), dir);
    if (!record) {
        return { ok: false, status: 404, message: `未找到账号 "${dir}"` };
    }
    return { ok: true, value: record };
}

/** 校验增改载荷并归一化结构。 */
export function validateServicePayload(
    raw: unknown,
    options: { requireDir: boolean; excludeDirForDupCheck?: string },
): StoreResult<VaultServiceWriteInput & { dir: string }> {
    if (!isRecord(raw)) {
        return { ok: false, status: 400, message: "请求体必须是 JSON 对象" };
    }

    let dir = options.excludeDirForDupCheck ?? "";
    if (options.requireDir) {
        const dirCheck = validateCreateDir(raw.dir);
        if (!dirCheck.ok) return { ok: false, status: 400, message: dirCheck.message };
        dir = dirCheck.dir;
    }

    if (typeof raw.name !== "string" || !raw.name.trim()) {
        return { ok: false, status: 400, message: "账号名称必填" };
    }
    const name = raw.name.trim();
    if (name.length > MAX_SERVICE_NAME_LEN) {
        return { ok: false, status: 400, message: `账号名称不能超过 ${MAX_SERVICE_NAME_LEN} 个字符` };
    }

    const rawDesc = raw.description ?? "";
    if (typeof rawDesc !== "string") {
        return { ok: false, status: 400, message: "描述必须是字符串" };
    }
    const description = rawDesc.trim();
    if (description.length > MAX_DESC_LEN) {
        return { ok: false, status: 400, message: `描述不能超过 ${MAX_DESC_LEN} 个字符` };
    }

    const rawSecrets = raw.secrets ?? [];
    if (!Array.isArray(rawSecrets)) {
        return { ok: false, status: 400, message: "secrets 必须是数组" };
    }
    if (rawSecrets.length > MAX_ITEMS_PER_SERVICE) {
        return { ok: false, status: 400, message: `单个账号最多配置 ${MAX_ITEMS_PER_SERVICE} 个密钥` };
    }

    const secrets: VaultSecretItem[] = [];
    const seenSecretNames = new Set<string>();
    const seenFields = new Set<string>();
    for (let i = 0; i < rawSecrets.length; i++) {
        const item = rawSecrets[i];
        if (!isRecord(item)) {
            return { ok: false, status: 400, message: `第 ${i + 1} 条密钥格式无效` };
        }
        const secretName = typeof item.name === "string" ? item.name.trim() : "";
        if (!secretName || !SECRET_NAME_RE.test(secretName) || secretName.length > MAX_KEY_NAME_LEN) {
            return {
                ok: false,
                status: 400,
                message: `密钥名 "${secretName || "(空)"}" 无效：仅允许大写字母、数字和下划线（如 GITHUB_TOKEN）`,
            };
        }
        if (FORBIDDEN_KEYS.has(secretName)) {
            return { ok: false, status: 400, message: `密钥名不能使用保留关键字 "${secretName}"` };
        }
        if (seenSecretNames.has(secretName)) {
            return { ok: false, status: 400, message: `同一账号下存在重复密钥名 "${secretName}"` };
        }
        seenSecretNames.add(secretName);

        const rawField = typeof item.field === "string" ? item.field.trim() : "";
        const field = rawField || secretName.toLowerCase();
        if (field.length > MAX_KEY_NAME_LEN || FORBIDDEN_KEYS.has(field)) {
            return { ok: false, status: 400, message: `密钥 "${secretName}" 的存储字段名无效` };
        }
        if (seenFields.has(field)) {
            return { ok: false, status: 400, message: `存储字段名 "${field}" 在当前账号内重复` };
        }
        seenFields.add(field);

        if (typeof item.value !== "string" || !item.value.trim()) {
            return { ok: false, status: 400, message: `密钥 "${secretName}" 的值不能为空` };
        }
        const value = item.value.trim();
        if (value.length > MAX_SECRET_VALUE_LEN) {
            return { ok: false, status: 400, message: `密钥 "${secretName}" 的值过长` };
        }

        const secretDesc = item.description ?? "";
        if (typeof secretDesc !== "string") {
            return { ok: false, status: 400, message: `密钥 "${secretName}" 的描述必须是字符串` };
        }
        if (secretDesc.trim().length > MAX_DESC_LEN) {
            return { ok: false, status: 400, message: `密钥 "${secretName}" 的描述过长` };
        }

        secrets.push({
            name: secretName,
            field,
            value,
            description: secretDesc.trim(),
        });
    }

    const rawParams = raw.params ?? [];
    if (!Array.isArray(rawParams)) {
        return { ok: false, status: 400, message: "params 必须是数组" };
    }
    if (rawParams.length > MAX_ITEMS_PER_SERVICE) {
        return { ok: false, status: 400, message: `单个账号最多配置 ${MAX_ITEMS_PER_SERVICE} 个公开参数` };
    }

    const params: VaultParamItem[] = [];
    const seenParamNames = new Set<string>();
    for (let i = 0; i < rawParams.length; i++) {
        const item = rawParams[i];
        if (!isRecord(item)) {
            return { ok: false, status: 400, message: `第 ${i + 1} 条参数格式无效` };
        }
        const paramName = typeof item.name === "string" ? item.name.trim() : "";
        if (!paramName || paramName.length > MAX_KEY_NAME_LEN || FORBIDDEN_KEYS.has(paramName)) {
            return { ok: false, status: 400, message: `第 ${i + 1} 条公开参数名无效` };
        }
        if (seenParamNames.has(paramName)) {
            return { ok: false, status: 400, message: `同一账号下存在重复参数名 "${paramName}"` };
        }
        seenParamNames.add(paramName);

        if (typeof item.value !== "string" || !item.value.trim()) {
            return { ok: false, status: 400, message: `参数 "${paramName}" 的值不能为空` };
        }
        const value = item.value.trim();
        if (value.length > MAX_PARAM_VALUE_LEN) {
            return { ok: false, status: 400, message: `参数 "${paramName}" 的值过长` };
        }

        const paramDesc = item.description ?? "";
        if (typeof paramDesc !== "string") {
            return { ok: false, status: 400, message: `参数 "${paramName}" 的描述必须是字符串` };
        }
        if (paramDesc.trim().length > MAX_DESC_LEN) {
            return { ok: false, status: 400, message: `参数 "${paramName}" 的描述过长` };
        }

        params.push({
            name: paramName,
            value,
            description: paramDesc.trim(),
        });
    }

    // 跨服务密钥名去重：SecretVault.findSecret 按全局占位符名查找，同名会静默遮蔽
    const existingServices = listVaultServices();
    for (const svc of existingServices) {
        if (options.excludeDirForDupCheck && svc.dir === options.excludeDirForDupCheck) continue;
        for (const existingSecret of svc.secrets) {
            if (seenSecretNames.has(existingSecret.name)) {
                return {
                    ok: false,
                    status: 400,
                    message: `密钥名 "${existingSecret.name}" 已在账号 "${svc.name}" (${svc.dir}) 中使用，请使用全局唯一名称`,
                };
            }
        }
    }

    return {
        ok: true,
        value: { dir, name, description, secrets, params },
    };
}

/** 原子写入服务的 credential.json 与 manifest.json，并立即失效热装载缓存。 */
function persistServiceFiles(serviceDir: string, record: VaultServiceRecord): void {
    const manifestSecrets = Object.create(null) as Record<string, ManifestSecret>;
    const credentialObj = Object.create(null) as Record<string, string>;
    for (const s of record.secrets) {
        manifestSecrets[s.name] = { field: s.field, description: s.description };
        credentialObj[s.field] = s.value;
    }

    const manifestObj: Manifest = {
        name: record.name,
        description: record.description,
        secrets: manifestSecrets,
    };
    if (record.params.length > 0) {
        const manifestParams = Object.create(null) as Record<string, ManifestParam>;
        for (const p of record.params) {
            manifestParams[p.name] = { value: p.value, description: p.description };
        }
        manifestObj.params = manifestParams;
    }

    // 先写 credential.json（含真实密钥，0o600 权限），再写 manifest.json
    writeFileAtomicSync(
        join(serviceDir, "credential.json"),
        `${JSON.stringify(credentialObj, null, 2)}\n`,
        { dirMode: 0o700, mode: 0o600, windowsRetry: {} },
    );
    writeFileAtomicSync(
        join(serviceDir, "manifest.json"),
        `${JSON.stringify(manifestObj, null, 2)}\n`,
        { dirMode: 0o700, mode: 0o644, windowsRetry: {} },
    );

    // 方案 B：写后立即归零冷却时间戳与指纹缓存，确保保存即生效
    invalidateCredentialsCache(credentialsDir());
}

/** 检查 credentialsDir 下是否已有同名目录（含大小写不敏感碰撞，防 Windows/macOS 覆盖）。 */
function hasDirConflict(root: string, dir: string): boolean {
    if (existsSync(join(root, dir))) return true;
    try {
        const lower = dir.toLowerCase();
        return readdirSync(root).some((entry) => entry.toLowerCase() === lower);
    } catch {
        return false;
    }
}

/** 新建凭据账号/服务。 */
export function createVaultService(raw: unknown): StoreResult<VaultServiceRecord> {
    const validated = validateServicePayload(raw, { requireDir: true });
    if (!validated.ok) return validated;

    const root = resolve(credentialsDir());
    if (hasDirConflict(root, validated.value.dir)) {
        return { ok: false, status: 409, message: `账号标识 "${validated.value.dir}" 已存在` };
    }

    const record: VaultServiceRecord = {
        dir: validated.value.dir,
        name: validated.value.name,
        description: validated.value.description,
        secrets: validated.value.secrets,
        params: validated.value.params,
    };
    const targetDir = join(root, record.dir);
    try {
        persistServiceFiles(targetDir, record);
    } catch (error) {
        // 清理新建中途失败留下的孤儿目录，避免后续重试被 409 锁死
        try {
            rmSync(targetDir, { recursive: true, force: true });
        } catch {
            // ignore cleanup error
        }
        throw error;
    }
    return { ok: true, value: record };
}

/** 更新已有凭据账号/服务。 */
export function updateVaultService(rawDir: string, raw: unknown): StoreResult<VaultServiceRecord> {
    const dir = validateExistingDirSegment(rawDir);
    if (!dir) return { ok: false, status: 400, message: "非法的账号标识" };

    const verifiedDir = resolveVerifiedServiceDir(dir);
    if (!verifiedDir) {
        return { ok: false, status: 404, message: `未找到账号 "${dir}"` };
    }

    const validated = validateServicePayload(raw, { requireDir: false, excludeDirForDupCheck: dir });
    if (!validated.ok) return validated;

    const record: VaultServiceRecord = {
        dir,
        name: validated.value.name,
        description: validated.value.description,
        secrets: validated.value.secrets,
        params: validated.value.params,
    };
    persistServiceFiles(verifiedDir, record);
    return { ok: true, value: record };
}

/** 删除凭据账号/服务目录，并立即失效热装载缓存。 */
export function deleteVaultService(rawDir: string): StoreResult<{ deleted: string }> {
    const dir = validateExistingDirSegment(rawDir);
    if (!dir) return { ok: false, status: 400, message: "非法的账号标识" };

    const verifiedDir = resolveVerifiedServiceDir(dir);
    if (!verifiedDir) {
        return { ok: false, status: 404, message: `未找到账号 "${dir}"` };
    }

    rmSync(verifiedDir, { recursive: true, force: true });
    // 方案 B：删后立即归零冷却时间戳与指纹缓存，已删密钥立即退出内存表
    invalidateCredentialsCache(credentialsDir());
    return { ok: true, value: { deleted: dir } };
}
