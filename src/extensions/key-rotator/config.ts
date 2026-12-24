import type { ExtensionContext } from "@seedagent/sdk";

/** 单个 key 的运行时状态。disabled 且未到 recoverAt 的 key 不参与轮询。 */
export interface KeyEntry {
    key: string;
    disabled: boolean;
    /** 恢复时间戳（ms）；null 表示未禁用。到点后由轮询层惰性解冻。 */
    recoverAt: number | null;
}

/** 自动禁用策略（per-provider）：错误文本命中 matchText 时禁用当前 key。 */
export interface AutoDisableConfig {
    /** 错误文本包含此关键词才触发禁用，如 "429"。空串表示关闭自动禁用。 */
    matchText: string;
    /** 解冻类型：fixed=固定时长；until-midnight=禁用到明天本地 0 点。 */
    recover: "fixed" | "until-midnight";
    /** recover=fixed 时的禁用时长（分钟）。 */
    fixedMinutes: number;
}

export interface ProviderRotationConfig {
    /** round-robin=按序轮转；random=随机挑选。 */
    strategy: "round-robin" | "random";
    autoDisable?: AutoDisableConfig;
    /** 轮换池：明文 key 字符串（来自表单录入），key 字符串即凭据本体。 */
    keys: KeyEntry[];
}

export interface KeyRotatorConfigShape {
    providers: Record<string, ProviderRotationConfig>;
}

const EMPTY: KeyRotatorConfigShape = Object.freeze({ providers: Object.freeze({}) });

/** 配置尺寸上限：巨型配置会在每次 mtime 变化后的凭据热路径重新解析，需封顶（防手改/误写 DoS）。 */
export const MAX_PROVIDERS = 1000;
export const MAX_KEYS_PER_PROVIDER = 100;
export const MAX_KEY_LENGTH = 4096;
export const MAX_MATCH_TEXT_LENGTH = 1024;
/** Date 安全表示上限（≈公元 275760 年）：超过它的 recoverAt 只会产生 Invalid Date / 永不解冻。 */
const MAX_RECOVER_AT = 8.64e15;
/** fixedMinutes 的表单默认值（until-midnight 模式下该字段无意义时的回填）。 */
export const DEFAULT_FIXED_MINUTES = 30;
/** fixedMinutes 合理下限：更小的值等于「禁用后立即解冻」的 no-op。 */
export const MIN_FIXED_MINUTES = 1;
/** fixedMinutes 合理上限（366 天）：再大的有限值会让 now+minutes*60000 溢出为 Infinity。 */
export const MAX_FIXED_MINUTES = 527040;
/** 零宽/BOM/C0/C1 控制字符、DEL、软连字符、词连接符：肉眼不可见或不可打印，
 *  混入 key/matchText 后无法辨认，且会导致字面发送鉴权失败、includes 永不命中等静默故障。 */
const INVISIBLE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0080-\u009F\u00AD\u200B-\u200D\u2060\uFEFF]/g;

/** 供写入方（settings-routes.ts）与消毒层共用同一清洗规则，避免写读分叉。 */
export function stripInvisibleChars(text: string): string {
    return text.replace(INVISIBLE_CHARS, "");
}

/**
 * 条目级消毒：手改配置/旧版结构可能产生畸形数据（keys 缺失/非数组、entry.key 非
 * 字符串等）。配置层故障绝不能炸掉 LLM 请求链路（get() 处于 credential read 热路径），
 * 因此非法条目直接丢弃、字段类型修正，只保留合法数据。
 */
function sanitizeProvider(raw: unknown): ProviderRotationConfig | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const entry = raw as Record<string, unknown>;
    if (!Array.isArray(entry.keys)) return undefined;

    // 手改配置可能产生重复 key 条目：find 只能禁用第一个，其余重复项会继续以
    // 坏 key 服务，因此在消毒层直接去重（保留首次出现的状态）。
    const seenKeys = new Set<string>();
    const keys: KeyEntry[] = [];
    for (const candidate of entry.keys) {
        if (keys.length >= MAX_KEYS_PER_PROVIDER) break;
        if (!candidate || typeof candidate !== "object") continue;
        const record = candidate as Record<string, unknown>;
        const key = record.key;
        if (typeof key !== "string") continue;
        const cleanedKey = stripInvisibleChars(key);
        if (cleanedKey.length === 0 || cleanedKey.length > MAX_KEY_LENGTH || seenKeys.has(cleanedKey)) continue;
        seenKeys.add(cleanedKey);
        const disabled = typeof record.disabled === "boolean" ? record.disabled : false;
        // 非有限数（JSON 1e999 → Infinity）与超出 Date 安全范围的值会让
        // now >= recoverAt 永假且 toISOString 抛 RangeError：视为无恢复时间。
        const recoverAtRaw = record.recoverAt;
        const recoverAt =
            typeof recoverAtRaw === "number" && Number.isFinite(recoverAtRaw) && recoverAtRaw <= MAX_RECOVER_AT
                ? recoverAtRaw
                : null;
        keys.push({ key: cleanedKey, disabled, recoverAt });
    }

    const sanitized: ProviderRotationConfig = {
        strategy: entry.strategy === "random" ? "random" : "round-robin",
        keys,
    };

    const policy = sanitizeAutoDisable(entry.autoDisable);
    if (policy) sanitized.autoDisable = policy;
    return sanitized;
}

function sanitizeAutoDisable(raw: unknown): AutoDisableConfig | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const policy = raw as Record<string, unknown>;
    // 不可见字符与 keys 同一清洗规则（零宽字符混入会让 includes() 静默不命中，
    // 自动禁用形同关闭）；trim 后非空才有效：纯空白会命中几乎一切错误文本。
    const matchText = typeof policy.matchText === "string" ? stripInvisibleChars(policy.matchText.trim()) : "";
    if (matchText.length === 0 || matchText.length > MAX_MATCH_TEXT_LENGTH) return undefined;
    if (policy.recover !== "fixed" && policy.recover !== "until-midnight") return undefined;
    // <1（含 -0/0/0.5 等小数）的固定时长等于「禁用后立即解冻」的 no-op；超过 MAX_FIXED_MINUTES
    // 会让 computeRecoverAt 溢出为 Infinity（RangeError + 落盘 null）。都属语义损坏，
    // 直接丢弃整个策略而不是猜测意图。
    if (typeof policy.fixedMinutes !== "number") return undefined;
    if (!Number.isFinite(policy.fixedMinutes) || policy.fixedMinutes < MIN_FIXED_MINUTES || policy.fixedMinutes > MAX_FIXED_MINUTES) {
        return undefined;
    }
    return { matchText, recover: policy.recover, fixedMinutes: policy.fixedMinutes };
}

function sanitizeShape(data: unknown): KeyRotatorConfigShape {
    const providers = (data as Record<string, unknown> | null | undefined)?.providers;
    if (!providers || typeof providers !== "object") return EMPTY;

    const sanitized: Record<string, ProviderRotationConfig> = {};
    let count = 0;
    for (const [id, raw] of Object.entries(providers as Record<string, unknown>)) {
        // JSON 来源的 __proto__ 键经普通赋值会触发原型 setter，provider 静默丢失，直接跳过。
        if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
        if (count >= MAX_PROVIDERS) break;
        const providerConfig = sanitizeProvider(raw);
        if (providerConfig) {
            sanitized[id] = providerConfig;
            count += 1;
        }
    }
    return { providers: sanitized };
}


/** 从 shape 取 provider 配置：必须为自有属性。provider id 来自手改 JSON，与 Object.prototype
 *  成员同名（toString/constructor 等）时普通查找会命中原型函数（truthy），后续属性访问
 *  直接 TypeError。轮询层与设置表单共用同一守卫。 */
export function getProviderConfig(
    providers: Record<string, ProviderRotationConfig>,
    providerId: string,
): ProviderRotationConfig | undefined {
    if (!Object.hasOwn(providers, providerId)) return undefined;
    return providers[providerId];
}

export type KeyRotatorCredentials = Pick<ExtensionContext["host"]["credentials"], "readJson" | "writeJson">;
const CONFIG_PATH = "key-rotator.json";

/** Only the host decides whether credential JSON is plaintext or protected. */
export class KeyRotatorConfig {
    private corrupted = false;

    constructor(
        private readonly credentials: KeyRotatorCredentials,
        private readonly warn: (msg: string) => void = (msg) => console.warn(msg),
    ) {}

    isCorrupted(): boolean {
        return this.corrupted;
    }

    get(): KeyRotatorConfigShape {
        try {
            const parsed = this.credentials.readJson(CONFIG_PATH);
            if (parsed === undefined) {
                this.corrupted = false;
                return EMPTY;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid credential configuration");
            const rawProviders = (parsed as Record<string, unknown>).providers;
            if (rawProviders !== undefined && (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders))) {
                throw new Error("Invalid credential configuration");
            }
            const data = sanitizeShape(parsed);
            this.corrupted = false;
            return data;
        } catch {
            if (!this.corrupted) this.warn("[key-rotator] credential configuration unavailable");
            this.corrupted = true;
            throw new Error("[key-rotator] credential configuration unavailable");
        }
    }

    save(shape: KeyRotatorConfigShape): void {
        // Never overwrite an unreadable or corrupted credential configuration.
        this.get();
        try { this.credentials.writeJson(CONFIG_PATH, shape); } catch { throw new Error("[key-rotator] credential configuration unavailable"); }
    }
}
