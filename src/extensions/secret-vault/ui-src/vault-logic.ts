export interface VaultSecretItem {
    name: string;
    field: string;
    value: string;
    description: string;
}

export interface VaultParamItem {
    name: string;
    value: string;
    description: string;
}

export interface VaultServiceRecord {
    dir: string;
    name: string;
    description: string;
    secrets: VaultSecretItem[];
    params: VaultParamItem[];
}

export interface SecretRowDraft {
    uid: string;
    name: string;
    field: string;
    /** 保留已有密钥的原始 field；新建行随 name 自动派生。 */
    customField: boolean;
    value: string;
    description: string;
}

export interface ParamRowDraft {
    uid: string;
    name: string;
    value: string;
    description: string;
}

export interface ServiceFormDraft {
    dir: string;
    name: string;
    description: string;
    secrets: SecretRowDraft[];
    params: ParamRowDraft[];
}

let uidSeq = 1;
export function nextRowUid(): string {
    return `row_${uidSeq++}`;
}

export function createEmptySecretRow(): SecretRowDraft {
    return {
        uid: nextRowUid(),
        name: "",
        field: "",
        customField: false,
        value: "",
        description: "",
    };
}

export function createEmptyParamRow(): ParamRowDraft {
    return {
        uid: nextRowUid(),
        name: "",
        value: "",
        description: "",
    };
}

export function createEmptyDraft(): ServiceFormDraft {
    return {
        dir: "",
        name: "",
        description: "",
        secrets: [createEmptySecretRow()],
        params: [],
    };
}

export function draftFromRecord(record: VaultServiceRecord): ServiceFormDraft {
    return {
        dir: record.dir,
        name: record.name,
        description: record.description,
        secrets: record.secrets.map((s) => ({
            uid: nextRowUid(),
            name: s.name,
            field: s.field,
            customField: s.field !== s.name.toLowerCase(),
            value: s.value,
            description: s.description,
        })),
        params: record.params.map((p) => ({
            uid: nextRowUid(),
            name: p.name,
            value: p.value,
            description: p.description,
        })),
    };
}

/** 将用户输入的账号名称转换为合法的目录 slug（仅小写字母/数字/-/_）。 */
export function slugifyServiceDir(name: string): string {
    return name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^[-_]+|[-_]+$/g, "")
        .slice(0, 64);
}

/** 将密钥名输入格式化为占位符风格（大写字母/数字/下划线）。 */
export function normalizeSecretNameInput(raw: string): string {
    return raw.toUpperCase().replace(/[\s-]+/g, "_");
}

/** 生成用于脏状态对比的规范化快照（忽略临时 uid）。 */
export function serializeDraftForDirtyCheck(draft: ServiceFormDraft): string {
    return JSON.stringify({
        dir: draft.dir.trim(),
        name: draft.name.trim(),
        description: draft.description.trim(),
        secrets: draft.secrets.map((s) => ({
            name: s.name.trim(),
            field: (s.customField ? s.field : s.name.toLowerCase()).trim(),
            value: s.value.trim(),
            description: s.description.trim(),
        })),
        params: draft.params.map((p) => ({
            name: p.name.trim(),
            value: p.value.trim(),
            description: p.description.trim(),
        })),
    });
}

export function draftToPayload(draft: ServiceFormDraft, includeDir: boolean): Record<string, unknown> {
    // 收集已显式保留的 customField，派生 field 若与之冲突则自动加数字后缀消歧，避免后端 400 无 UI 入口可解
    const usedFields = new Set<string>();
    for (const s of draft.secrets) {
        if (s.customField && s.field.trim()) {
            usedFields.add(s.field.trim());
        }
    }
    const secrets: VaultSecretItem[] = draft.secrets.map((s) => {
        const name = s.name.trim();
        let field: string;
        if (s.customField && s.field.trim()) {
            field = s.field.trim();
        } else {
            const base = name.toLowerCase();
            field = base;
            let suffix = 2;
            while (usedFields.has(field)) {
                field = `${base}_${suffix++}`;
            }
            usedFields.add(field);
        }
        return {
            name,
            field,
            value: s.value.trim(),
            description: s.description.trim(),
        };
    });
    const params: VaultParamItem[] = draft.params.map((p) => ({
        name: p.name.trim(),
        value: p.value.trim(),
        description: p.description.trim(),
    }));
    return {
        ...(includeDir ? { dir: draft.dir.trim() } : {}),
        name: draft.name.trim(),
        description: draft.description.trim(),
        secrets,
        params,
    };
}

const CREATE_DIR_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET_NAME_RE = /^[A-Z0-9_]+$/;

export function validateDraftClient(
    draft: ServiceFormDraft,
    isCreate: boolean,
    tr: (zh: string, en: string) => string,
): string | null {
    if (!draft.name.trim()) {
        return tr("请填写账号名称", "Account name is required");
    }
    if (isCreate) {
        const dir = draft.dir.trim();
        if (!dir) {
            return tr("请填写账号目录标识（如 github）", "Account ID (dir) is required");
        }
        if (!CREATE_DIR_RE.test(dir)) {
            return tr(
                "目录标识仅允许小写字母、数字、连字符(-)与下划线(_)，且需以字母或数字开头",
                "Account ID may only contain lowercase letters, digits, '-' or '_', starting with a letter or digit",
            );
        }
    }
    const seenSecrets = new Set<string>();
    for (const s of draft.secrets) {
        const name = s.name.trim();
        if (!name || !SECRET_NAME_RE.test(name)) {
            return tr(
                `密钥名 "${name || "(空)"}" 无效：仅允许大写字母、数字和下划线（如 GITHUB_TOKEN）`,
                `Invalid secret name "${name || "(empty)"}": use uppercase letters, digits and underscores only`,
            );
        }
        if (seenSecrets.has(name)) {
            return tr(`密钥名 "${name}" 重复`, `Duplicate secret name "${name}"`);
        }
        seenSecrets.add(name);
        if (!s.value.trim()) {
            return tr(`请填写密钥 "${name}" 的值`, `Value is required for secret "${name}"`);
        }
    }
    const seenParams = new Set<string>();
    for (const p of draft.params) {
        const name = p.name.trim();
        if (!name) {
            return tr("公开参数名不能为空", "Parameter name cannot be empty");
        }
        if (seenParams.has(name)) {
            return tr(`公开参数名 "${name}" 重复`, `Duplicate parameter name "${name}"`);
        }
        seenParams.add(name);
        if (!p.value.trim()) {
            return tr(`请填写参数 "${name}" 的值`, `Value is required for parameter "${name}"`);
        }
    }
    return null;
}
