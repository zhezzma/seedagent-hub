/**
 * familiar 扩展独立持久化配置（落盘于 <DATA_DIR>/extension-data/familiar/profile.json）。
 *
 * 所有陪伴精灵身份信息（名称、头像预设/自定义头像文件、行为说明、绑定 Agent、活跃隐藏会话 ID、记忆开关）
 * 全部独立存储在扩展专属数据目录，不再写入宿主全局 application.json。
 * 若检测到旧版写入在 application.json（ctx.config）的配置，读取或激活时自动一次性迁移并清理。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { parseModelRef } from "../../shared/model-ref.js";
import { getFamiliarContext } from "./ctx.js";
import { DEFAULT_IDENTITY, identityName, initializeFamiliarDocuments, readFamiliarDocument, replaceIdentityName, writeFamiliarDocument } from "./document-store.js";
import {
    AVATAR_PRESET_IDS,
    FAMILIAR_CUSTOM_AVATAR_MAX_CHARS,
    FAMILIAR_INSTRUCTIONS_MAX_CHARS,
    FAMILIAR_NAME_MAX_CHARS,
    type FamiliarAvatarId,
    type FamiliarConfig,
    type FamiliarMemoryModelConfig,
} from "./types.js";

const AVATAR_PRESET_SET = new Set<string>(AVATAR_PRESET_IDS);

export const DEFAULT_FAMILIAR_NAME = "Dot";
export const DEFAULT_FAMILIAR_AVATAR: FamiliarAvatarId = "owl";

export const DEFAULT_FAMILIAR_CONFIG: FamiliarConfig = {
    boundAgentId: "",
    sessionId: "",
    name: DEFAULT_FAMILIAR_NAME,
    avatarId: DEFAULT_FAMILIAR_AVATAR,
    instructions: "",
    memorySyncEnabled: true,
    updatedAt: 0,
};

interface StoredProfileFile {
    boundAgentId: string;
    sessionId: string;
    pendingRetirement?: FamiliarConfig["pendingRetirement"];
    documentsVersion?: 1;
    name?: string;
    avatarId: FamiliarAvatarId;
    /** 若上传了自定义头像，实际图片文件存放在 extension-data/familiar/avatar.<ext> */
    customAvatarFile?: string;
    customAvatarMime?: string;
    /** 兼容非 base64 dataURL 的兜底字段 */
    customAvatar?: string;
    instructions?: string;
    memorySyncEnabled: boolean;
    memoryModel?: FamiliarMemoryModelConfig;
    updatedAt: number;
}

const MEMORY_MODEL_PROVIDER_MAX_CHARS = 64;
const MEMORY_MODEL_ID_MAX_CHARS = 160;
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;

export function normalizeMemoryModel(raw: unknown): FamiliarMemoryModelConfig | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    let provider: unknown;
    let modelId: unknown;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        const parsed = parseModelRef(trimmed);
        if (!parsed) {
            throw new Error("Invalid memoryModel: expected 'provider/modelId'");
        }
        provider = parsed.provider;
        modelId = parsed.model;
    } else if (typeof raw === "object" && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        provider = obj.provider;
        modelId = obj.modelId;
        if (
            (provider === undefined || provider === null || provider === "")
            && (modelId === undefined || modelId === null || modelId === "")
        ) {
            return undefined;
        }
    } else {
        throw new Error("Invalid memoryModel: expected { provider, modelId } or 'provider/modelId'");
    }
    if (typeof provider !== "string" || typeof modelId !== "string") {
        throw new Error("Invalid memoryModel: provider and modelId must be strings");
    }
    const cleanProvider = provider.trim();
    const cleanModelId = modelId.trim();
    if (
        !cleanProvider
        || !cleanModelId
        || cleanProvider.length > MEMORY_MODEL_PROVIDER_MAX_CHARS
        || cleanModelId.length > MEMORY_MODEL_ID_MAX_CHARS
        || cleanProvider.includes("/")
        || CONTROL_OR_SPACE_RE.test(cleanProvider)
        || CONTROL_OR_SPACE_RE.test(cleanModelId)
    ) {
        throw new Error("Invalid memoryModel: provider and modelId must be safe non-empty identifiers");
    }
    return { provider: cleanProvider, modelId: cleanModelId };
}

/**
 * 解析自动记忆（记录整理 / 场景整理）的目标模型：
 * 1. 配置了固定 memoryModel 时优先解析；解析失败或抛错则记 warn 并回退到会话模型；
 * 2. 未配置或回退后使用会话模型；
 * 3. 若允许默认回退（如手动触发且当前进程尚无会话模型记录），最终回退到宿主默认模型。
 */
export async function resolveFamiliarMemoryModel(
    ctx: ExtensionContext,
    configured: FamiliarMemoryModelConfig | undefined,
    sessionModel: FamiliarMemoryModelConfig | undefined,
    opts?: { allowDefaultFallback?: boolean; caller?: string },
): Promise<unknown> {
    if (!ctx.models?.resolveModel) return undefined;
    const tag = opts?.caller ? `[familiar][${opts.caller}]` : "[familiar]";
    if (configured?.provider && configured.modelId) {
        try {
            const fixed = await ctx.models.resolveModel({
                provider: configured.provider,
                model: configured.modelId,
            });
            if (fixed) return fixed;
        } catch (err) {
            ctx.log?.warn?.(
                `${tag} configured memoryModel ${configured.provider}/${configured.modelId} resolution failed (${err instanceof Error ? err.message : String(err)}); falling back to session model`,
            );
            // fall through to session model
            if (sessionModel?.provider && sessionModel.modelId) {
                try {
                    const fallback = await ctx.models.resolveModel({
                        provider: sessionModel.provider,
                        model: sessionModel.modelId,
                    });
                    if (fallback) return fallback;
                } catch {
                    // fall through to optional default
                }
            }
            if (opts?.allowDefaultFallback) {
                try {
                    return await ctx.models.resolveModel({});
                } catch {
                    return undefined;
                }
            }
            return undefined;
        }
        ctx.log?.warn?.(
            `${tag} configured memoryModel ${configured.provider}/${configured.modelId} unavailable; falling back to session model`,
        );
    }
    if (sessionModel?.provider && sessionModel.modelId) {
        try {
            const resolved = await ctx.models.resolveModel({
                provider: sessionModel.provider,
                model: sessionModel.modelId,
            });
            if (resolved) return resolved;
        } catch {
            // fall through to optional default
        }
    }
    if (opts?.allowDefaultFallback) {
        try {
            return await ctx.models.resolveModel({});
        } catch {
            return undefined;
        }
    }
    return undefined;
}

const MIME_TO_EXT: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
};

const EXT_TO_MIME: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
};

export function familiarProfilePath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "profile.json");
}

export function normalizeAvatarId(raw: unknown): FamiliarAvatarId {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed === "custom" || AVATAR_PRESET_SET.has(trimmed)) {
            return trimmed as FamiliarAvatarId;
        }
    }
    return DEFAULT_FAMILIAR_AVATAR;
}

export function sanitizeCustomAvatar(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > FAMILIAR_CUSTOM_AVATAR_MAX_CHARS) return undefined;
    return parseBase64ImageDataUrl(trimmed) ? trimmed : undefined;
}

export function normalizeFamiliarName(raw: unknown): string {
    if (typeof raw !== "string") return DEFAULT_FAMILIAR_NAME;
    const trimmed = raw.trim();
    if (!trimmed) return DEFAULT_FAMILIAR_NAME;
    return trimmed.slice(0, FAMILIAR_NAME_MAX_CHARS);
}

export function normalizeFamiliarInstructions(raw: unknown): string {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return trimmed.slice(0, FAMILIAR_INSTRUCTIONS_MAX_CHARS);
}

export function normalizeFamiliarConfig(raw: Record<string, unknown> | undefined): FamiliarConfig {
    const obj = raw && typeof raw === "object" ? raw : {};
    const boundAgentId = typeof obj.boundAgentId === "string" ? obj.boundAgentId.trim() : "";
    const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
    const retiring = obj.pendingRetirement as FamiliarConfig["pendingRetirement"] | undefined;
    if (retiring !== undefined && (!retiring || typeof retiring.sessionId !== "string" || typeof retiring.agentId !== "string" || !retiring.agentId)) {
        throw new Error("Invalid familiar pending retirement");
    }
    const name = normalizeFamiliarName(obj.name);
    const customAvatar = sanitizeCustomAvatar(obj.customAvatar);
    let avatarId = normalizeAvatarId(obj.avatarId);
    if (avatarId === "custom" && !customAvatar) {
        avatarId = DEFAULT_FAMILIAR_AVATAR;
    }
    const instructions = normalizeFamiliarInstructions(obj.instructions);
    const memorySyncEnabled = obj.memorySyncEnabled !== false;
    const memoryModel = normalizeMemoryModel(obj.memoryModel);
    const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;

    return {
        boundAgentId,
        sessionId,
        ...(retiring ? { pendingRetirement: { sessionId: retiring.sessionId, agentId: retiring.agentId } } : {}),
        name,
        avatarId,
        ...(customAvatar ? { customAvatar } : {}),
        instructions,
        memorySyncEnabled,
        ...(memoryModel ? { memoryModel } : {}),
        updatedAt,
    };
}

/** 确保存储骨架目录与初始数据文件在 <DATA_DIR>/extension-data/familiar/ 下就绪。 */
export function ensureFamiliarStorageLayout(ctx: ExtensionContext = getFamiliarContext()): void {
    const dir = ctx.paths.dataDir;
    mkdirSync(join(dir, "memory", "scene_blocks"), { recursive: true });

    const actFile = join(dir, "activities.json");
    if (!existsSync(actFile)) {
        writeFileAtomicSync(
            actFile,
            JSON.stringify({ activities: [], nextSeq: 1, rev: 0 }, null, 2) + "\n",
            { windowsRetry: {} },
        );
    }

    const filesLedger = join(dir, "files.json");
    if (!existsSync(filesLedger)) {
        writeFileAtomicSync(
            filesLedger,
            JSON.stringify({ files: [] }, null, 2) + "\n",
            { windowsRetry: {} },
        );
    }
}

function parseBase64ImageDataUrl(dataUrl: string): { mime: string; ext: string; bytes: Buffer } | undefined {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!match) return undefined;
    const mime = match[1]!.toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (!ext) return undefined;
    try {
        const bytes = Buffer.from(match[2]!.replace(/\s+/g, ""), "base64");
        const encoded = match[2]!.replace(/\s+/g, "");
        if (!bytes.length || bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return undefined;
        const valid = ext === "png" ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) :
            ext === "jpg" ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff :
            ext === "gif" ? /^GIF8[79]a/.test(bytes.subarray(0, 6).toString("ascii")) :
            ext === "webp" ? bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" :
            ext === "svg" ? /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString("utf8")) : false;
        return valid ? { mime, ext, bytes } : undefined;
    } catch {
        return undefined;
    }
}

function removeCustomAvatarFiles(ctx: ExtensionContext, keepFilename?: string): void {
    const dir = ctx.paths.dataDir;
    if (!existsSync(dir)) return;
    try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
            if (!ent.isFile()) continue;
            if (!/^avatar\.[a-z0-9]+$/i.test(ent.name)) continue;
            if (keepFilename && ent.name === keepFilename) continue;
            try {
                rmSync(join(dir, ent.name), { force: true });
            } catch {
                // ignore
            }
        }
    } catch {
        // ignore
    }
}

function readCustomAvatarFromDisk(stored: Partial<StoredProfileFile>, ctx: ExtensionContext): string | undefined {
    if (typeof stored.customAvatarFile === "string" && stored.customAvatarFile.trim()) {
        const safeName = basename(stored.customAvatarFile.trim());
        if (safeName !== stored.customAvatarFile.trim() || !/^avatar\.(png|jpe?g|webp|gif|svg)$/i.test(safeName)) return undefined;
        const filePath = join(ctx.paths.dataDir, safeName);
        if (existsSync(filePath)) {
            try {
                if (statSync(filePath).size > FAMILIAR_CUSTOM_AVATAR_MAX_CHARS * 0.75) return undefined;
                const bytes = readFileSync(filePath);
                const ext = safeName.split(".").pop()?.toLowerCase() ?? "png";
                const mime = EXT_TO_MIME[ext];
                if (!mime || (stored.customAvatarMime && MIME_TO_EXT[stored.customAvatarMime] !== MIME_TO_EXT[mime])) return undefined;
                return sanitizeCustomAvatar(`data:${mime};base64,${bytes.toString("base64")}`);
            } catch {
                // fall through
            }
        }
    }
    return sanitizeCustomAvatar(stored.customAvatar);
}

function writeProfileToDisk(cfg: FamiliarConfig, ctx: ExtensionContext): void {
    ensureFamiliarStorageLayout(ctx);

    const record: StoredProfileFile = {
        boundAgentId: cfg.boundAgentId,
        sessionId: cfg.sessionId,
        ...(cfg.pendingRetirement ? { pendingRetirement: cfg.pendingRetirement } : {}),
        documentsVersion: 1,
        avatarId: cfg.avatarId,
        memorySyncEnabled: cfg.memorySyncEnabled,
        ...(cfg.memoryModel ? { memoryModel: cfg.memoryModel } : {}),
        updatedAt: cfg.updatedAt,
    };

    if (cfg.customAvatar) {
        const parsed = parseBase64ImageDataUrl(cfg.customAvatar);
        if (parsed) {
            const filename = `avatar.${parsed.ext}`;
            writeFileAtomicSync(join(ctx.paths.dataDir, filename), parsed.bytes, { windowsRetry: {} });

            record.customAvatarFile = filename;
            record.customAvatarMime = parsed.mime;
        }
    }

    writeFileAtomicSync(
        familiarProfilePath(ctx),
        JSON.stringify(record, null, 2) + "\n",
        { windowsRetry: {} },
    );
    removeCustomAvatarFiles(ctx, record.customAvatarFile);
}

function hasLegacyConfigData(raw: Record<string, unknown> | undefined): boolean {
    if (!raw || typeof raw !== "object") return false;
    return Boolean(
        (typeof raw.boundAgentId === "string" && raw.boundAgentId.trim())
        || (typeof raw.sessionId === "string" && raw.sessionId.trim())
        || (typeof raw.name === "string" && raw.name.trim())
        || (typeof raw.avatarId === "string" && raw.avatarId.trim())
        || (typeof raw.customAvatar === "string" && raw.customAvatar.trim())
        || (typeof raw.instructions === "string" && raw.instructions.trim()),
    );
}

/**
 * 若 extension-data/familiar/profile.json 尚不存在，但旧版 application.json（ctx.config）存在陪伴精灵配置，
 * 自动迁移到扩展专属目录并清空旧键。
 */
export function migrateLegacyFamiliarConfigIfNeeded(ctx: ExtensionContext = getFamiliarContext()): FamiliarConfig | undefined {
    const p = familiarProfilePath(ctx);
    if (existsSync(p)) return undefined;
    let legacy: Record<string, unknown> | undefined;
    try {
        legacy = ctx.config.get<Record<string, unknown>>();
    } catch {
        return undefined;
    }
    if (!hasLegacyConfigData(legacy)) return undefined;
    const normalized = normalizeFamiliarConfig(legacy);
    initializeFamiliarDocuments(normalized, ctx);
    writeProfileToDisk(normalized, ctx);
    try {
        ctx.config.update(() => ({}));
    } catch {
        // best effort cleanup
    }
    return normalized;
}

export function readFamiliarConfig(ctx: ExtensionContext = getFamiliarContext()): FamiliarConfig {
    const p = familiarProfilePath(ctx);
    if (!existsSync(p)) {
        const migrated = migrateLegacyFamiliarConfigIfNeeded(ctx);
        if (migrated) return readFamiliarConfig(ctx);
        initializeFamiliarDocuments(DEFAULT_FAMILIAR_CONFIG, ctx);
        return { ...DEFAULT_FAMILIAR_CONFIG, name: identityName(readFamiliarDocument("identity",ctx).content), instructions: readFamiliarDocument("soul",ctx).content };
    }
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Partial<StoredProfileFile>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        typeof raw.boundAgentId !== "string" || typeof raw.sessionId !== "string" ||
        typeof raw.avatarId !== "string" ||
        (raw.documentsVersion !== undefined && raw.documentsVersion !== 1) ||
        (raw.documentsVersion !== 1 && (typeof raw.name !== "string" || typeof raw.instructions !== "string")) ||
        typeof raw.memorySyncEnabled !== "boolean" ||
        !Number.isFinite(raw.updatedAt)) {
        throw new Error("Invalid familiar profile storage; existing data was not overwritten");
    }
    if (raw.documentsVersion !== 1) {
        initializeFamiliarDocuments({ name: raw.name!, instructions: raw.instructions! }, ctx);
        // The four durable documents are complete before removing legacy fields. Keep all other profile fields intact.
        const { name: _name, instructions: _instructions, ...rest } = raw;
        writeFileAtomicSync(p, JSON.stringify({ ...rest, documentsVersion: 1 }, null, 2) + "\n", { windowsRetry: {} });
    }
    const customAvatar = readCustomAvatarFromDisk(raw, ctx);
    return normalizeFamiliarConfig({
        ...raw,
        name: identityName(readFamiliarDocument("identity",ctx).content),
        instructions: readFamiliarDocument("soul",ctx).content,
        ...(customAvatar ? { customAvatar } : { customAvatar: undefined }),
    });
}

export function writeFamiliarConfig(
    patch: Partial<FamiliarConfig>,
    ctx: ExtensionContext = getFamiliarContext(),
): FamiliarConfig {
    const current = readFamiliarConfig(ctx);
    if (patch.name !== undefined && patch.name !== current.name) replaceIdentityName(normalizeFamiliarName(patch.name),ctx);
    if (patch.instructions !== undefined && patch.instructions !== current.instructions) {
        const document = readFamiliarDocument("soul",ctx);
        writeFamiliarDocument("soul",normalizeFamiliarInstructions(patch.instructions),document.revision,ctx);
    }
    const merged: Record<string, unknown> = {
        ...current,
        ...patch,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
    };
    if ("customAvatar" in patch && !patch.customAvatar) {
        delete merged.customAvatar;
    }
    if ("memoryModel" in patch && !patch.memoryModel) {
        delete merged.memoryModel;
    }
    const next = normalizeFamiliarConfig(merged);
    writeProfileToDisk(next, ctx);
    return next;
}

export function canSetInitialFamiliarName(ctx: ExtensionContext = getFamiliarContext()): boolean {
    const config = readFamiliarConfig(ctx);
    return !existsSync(familiarProfilePath(ctx)) && !config.boundAgentId && readFamiliarDocument("identity",ctx).content === DEFAULT_IDENTITY;
}
