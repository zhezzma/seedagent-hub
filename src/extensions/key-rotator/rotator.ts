import type { AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai";
import type { ExtensionLogger } from "@seedagent/sdk";
import {
    getProviderConfig,
    KeyRotatorConfig,
    type AutoDisableConfig,
    type KeyRotatorConfigShape,
    type ProviderRotationConfig,
} from "./config.js";
/** 按 recover 策略计算解冻时间点（ms）。until-midnight = 本地时区的明天 0 点。 */
export function computeRecoverAt(policy: AutoDisableConfig, now: number): number {
    if (policy.recover === "until-midnight") {
        const midnight = new Date(now);
        midnight.setDate(midnight.getDate() + 1);
        midnight.setHours(0, 0, 0, 0);
        return midnight.getTime();
    }
    return now + Math.max(0, policy.fixedMinutes) * 60_000;
}

/** 同一 provider 的连续 read 间隔小于该窗口时复用同一 key：直连路径的
 *  resolveModel（checkAuth）与 streamSimple（实际请求）会对同一请求读两次凭据，
 *  若各自推进轮询序号，偶数 key 下 round-robin 会坍缩为恒选同一 key。
 *  已知取舍：窗口内同 provider 的并发 read 也命中同一 key，高并发下退化为
 *  「按时间片切 key」而非按请求分布；不滑动窗口意味着超过窗口的多读请求
 *  前后会拿到不同 key。按请求精确关联需 AsyncLocalStorage，复杂度不成比例。 */
const PICK_REUSE_WINDOW_MS = 100;

/** 错误归因窗口：message_end 的错误距 pick 超过该窗口时无法确定属于哪个 key
 *  （并发请求可能已推进轮询），放弃禁用比误禁健康 key 更安全。窗口取 10s：
 *  429 是即时拒绝，加上上游 retry backoff 通常仍在秒级内回到错误事件。 */
const ERROR_ATTRIBUTION_WINDOW_MS = 10_000;

/** 本扩展的注册 id（routes.ts extensionId 同值）：disabledExtensions 匹配键。 */
const EXTENSION_ID = "key-rotator";

/**
 * 读取全局扩展禁用开关（扩展管理页 disable 的唯一进程级生效面）。
 * 防御式读取：resources/disabledExtensions 缺失、非数组（手改 application.json）
 * 或配置层异常时一律按未禁用处理——配置层故障绝不能炸掉凭据读取热路径；
 * 条目经 normalizeExtensionId 归一化（与 WebUI 写入/session 侧过滤同一规则）。
 */
let configuredIsDisabled: (() => boolean) | undefined;
let configuredLog: Pick<ExtensionLogger, "info" | "warn"> | undefined;

export function configureKeyRotatorCallbacks(opts: {
    isDisabled?: () => boolean;
    log?: Pick<ExtensionLogger, "info" | "warn">;
}): void {
    configuredIsDisabled = opts.isDisabled;
    configuredLog = opts.log;
    disabledCache = null;
}

let disabledCache: { at: number; value: boolean } | null = null;
const DISABLED_CACHE_TTL_MS = 1_000;

function isExtensionDisabled(): boolean {
    if (!configuredIsDisabled) return false;
    const now = Date.now();
    if (disabledCache && now - disabledCache.at < DISABLED_CACHE_TTL_MS) {
        return disabledCache.value;
    }
    try {
        const value = Boolean(configuredIsDisabled());
        disabledCache = { at: now, value };
        return value;
    } catch {
        // 异常不缓存失败值：下一次调用仍尝试读取，配置层恢复后立即回到正常判定。
        return false;
    }
}

/** 配置文件损坏/不可读时的 fail-closed 错误构造（禁止静默回退 auth.json 主 key）。 */
function createCorruptedConfigError(providerId: string): Error {
    return new Error(
        `[key-rotator] 配置文件损坏或无法读取，拒绝回退到主 key（provider "${providerId}"），请修复 key-rotator.json 后重试`,
    );
}

/**
 * key 轮询策略核心：为 provider 挑选本轮请求使用的 key。
 *
 * - round-robin 按 provider 独立计数器轮转；random 用注入的 rng 挑选；
 * - disabled 且已到 recoverAt 的 key 惰性解冻（写回配置文件）；
 * - 未配置或池为空（keys.length === 0）时返回 undefined，由装饰器透传底层
 *   credential store（该 provider 未托管给轮询池）；
 * - 池非空但全部 key 均禁用时直接抛出明确错误（含 providerId 与最近恢复时间），
 *   绝不静默回退到 auth.json / models.json 的原始主 key；
 * - reportProviderError 是 session 扩展错误监听的上报入口：错误文本命中该
 *   provider 的 matchText 时禁用最近一次轮询选中的 key。
 */
function readConfigForProvider(config: KeyRotatorConfig, providerId: string): KeyRotatorConfigShape {
    try { return config.get(); }
    catch { throw createCorruptedConfigError(providerId); }
}

export class KeyRotator {
    private readonly counters = new Map<string, number>();
    private readonly lastPick = new Map<string, { key: string; at: number }>();

    constructor(
        private readonly config: KeyRotatorConfig,
        private readonly rng: () => number = Math.random,
        private readonly log?: Pick<ExtensionLogger, "info" | "warn">,
    ) {}

    /** 返回本轮请求应使用的 key；undefined 仅表示未配置或轮询池为空（透传原凭证）。
     *  当轮询池非空但全部 key 均处于禁用/冷却状态时，直接抛出明确错误，绝不回退主 key。
     *  可选接收调用方已读取的 shape 以复用单次 statSync（热路径降 4 次 stat → 1 次）。 */
    pickKey(providerId: string, now: number = Date.now(), preloadedShape?: KeyRotatorConfigShape): string | undefined {
        const shape = preloadedShape ?? readConfigForProvider(this.config, providerId);
        // fail-closed：配置文件损坏/不可读时直接抛错，绝不返回 undefined 静默回退 auth.json 主 key
        if (this.config.isCorrupted?.()) {
            throw createCorruptedConfigError(providerId);
        }
        const providerConfig = getProviderConfig(shape.providers, providerId);
        if (!providerConfig || providerConfig.keys.length === 0) {
            return undefined;
        }

        this.thawExpiredKeys(providerId, shape, providerConfig, now);

        const available = providerConfig.keys.filter((entry) => !entry.disabled);
        if (available.length === 0) {
            this.lastPick.delete(providerId);
            let earliestRecoverAt: number | null = null;
            for (const entry of providerConfig.keys) {
                if (entry.recoverAt !== null && Number.isFinite(entry.recoverAt)) {
                    if (earliestRecoverAt === null || entry.recoverAt < earliestRecoverAt) {
                        earliestRecoverAt = entry.recoverAt;
                    }
                }
            }
            const recoverDate = earliestRecoverAt !== null ? new Date(earliestRecoverAt) : null;
            const recoverHint = recoverDate && !Number.isNaN(recoverDate.getTime())
                ? `，最近恢复时间：${recoverDate.toISOString()}`
                : "，无自动恢复时间，请手工解禁";
            throw new Error(
                `[key-rotator] provider "${providerId}" 轮询池中全部 ${providerConfig.keys.length} 个 API Key 均已冷却/禁用${recoverHint}`,
            );
        }

        // 复用窗口：同一请求的多次凭据读（checkAuth → 实际调用）应拿到同一 key。
        // 上次选中的 key 若仍在窗口内且未禁用，直接复用，不推进轮询序号。
        const recent = this.lastPick.get(providerId);
        if (recent && now - recent.at < PICK_REUSE_WINDOW_MS) {
            const reused = available.find((entry) => entry.key === recent.key);
            if (reused) return reused.key;
        }

        // rng 是注入契约，返回值可能越界（如 1.0/负数/NaN），钳制防数组越界。
        // 必须单次采样：若校验与索引各调一次 rng，序列型 rng 语义被破坏、
        // 且第二样本为 NaN 时穿透钳制导致 available[NaN] 崩溃。
        // 仅 random 策略消耗 rng：round-robin 下的采样毫无意义，还会破坏注入契约。
        let picked: (typeof available)[number];
        if (providerConfig.strategy === "random") {
            const sample = this.rng();
            const randomIndex = Math.min(
                available.length - 1,
                Math.max(0, Number.isFinite(sample) ? Math.floor(sample * available.length) : 0),
            );
            picked = available[randomIndex];
        } else {
            picked = available[this.nextCounter(providerId, available.length)];
        }
        this.lastPick.set(providerId, { key: picked.key, at: now });
        return picked.key;
    }

    /**
     * 上报一次 provider 错误。命中自动禁用条件时禁用最近轮询的 key 并持久化，
     * 返回是否发生了禁用。
     */
    reportProviderError(providerId: string, errorText: string, now: number = Date.now()): boolean {
        // 保存 shape 引用：mutation 后必须持久化同一对象；若重新 get()，外部写入
        // 触发 mtime 重读时会拿到不含本次 mutation 的新对象，禁用静默丢失。
        const shape = this.config.get();
        const providerConfig = getProviderConfig(shape.providers, providerId);
        const policy = providerConfig?.autoDisable;
        if (!policy || !policy.matchText) return false;
        if (!errorText || !errorText.includes(policy.matchText)) return false;
        // 扩展已禁用时不再归属新禁用：禁用前的残留 lastPick 不应继续生效。
        if (isExtensionDisabled()) return false;

        // 归因窗口语义与 10s 取值前提见 ERROR_ATTRIBUTION_WINDOW_MS 处注释。
        const pick = this.lastPick.get(providerId);
        if (!pick || now - pick.at > ERROR_ATTRIBUTION_WINDOW_MS) return false;
        const entry = providerConfig.keys.find((candidate) => candidate.key === pick.key);
        if (!entry || entry.disabled) return false;

        entry.disabled = true;
        entry.recoverAt = computeRecoverAt(policy, now);
        this.saveQuietly(shape, `disable key of ${providerId}`);
        (this.log?.warn ?? configuredLog?.warn ?? console.warn)(
            `[key-rotator] disabled key #${providerConfig.keys.indexOf(entry)} of ${providerId} ` +
                `(matched "${policy.matchText}"); recovers at ${new Date(entry.recoverAt).toISOString()}`,
        );
        return true;
    }

    private nextCounter(providerId: string, length: number): number {
        const next = this.counters.get(providerId) ?? 0;
        this.counters.set(providerId, (next + 1) % length);
        return next % length;
    }

    private thawExpiredKeys(
        providerId: string,
        shape: KeyRotatorConfigShape,
        providerConfig: ProviderRotationConfig,
        now: number,
    ): void {
        let changed = false;
        for (const entry of providerConfig.keys) {
            if (entry.disabled && entry.recoverAt !== null && now >= entry.recoverAt) {
                entry.disabled = false;
                entry.recoverAt = null;
                changed = true;
                (this.log?.info ?? configuredLog?.info ?? console.info)(`[key-rotator] key of ${providerId} recovered and re-entered rotation`);
            }
        }
        if (changed) {
            // 写失败只告警：解冻已生效于内存态，不炸 credential read 请求链路；
            // 注意解冻后 disabled 已为 false，若本次持久化失败且后续无其他写入事件，
            // 磁盘态会保持禁用直到重启（可接受降级，不吹「自动重试」）。
            // 与 reportProviderError 同一不变量：save 必须用 mutation 所在的同一引用，
            // 重新 get() 在跨进程外部写入的微秒窗口下会拿到不含解冻的盘态。
            this.saveQuietly(shape, `persist thaw of ${providerId}`);
        }
    }

    private saveQuietly(shape: KeyRotatorConfigShape, action: string): void {
        try {
            this.config.save(shape);
        } catch (error) {
            (this.log?.warn ?? configuredLog?.warn ?? console.warn)(`[key-rotator] failed to persist config (${action}): ${error}`);
        }
    }
}

/**
 * CredentialStore 装饰器（凭证层轮换的核心接线，routes.ts 注册）：在 credential
 * read 时轮换——返回的 key 与发起中的请求一一对应，无「下一请求生效」的
 * off-by-one（区别于会话配置补丁/别名切换机制）。配置了轮询 keys 的 provider
 * 返回轮询 key（形如 `{ type: "api_key", key }`，与 RuntimeCredentials 的
 * override 结构一致）；未配置或轮询池为空时原样透传底层 store；池非空但全部
 * key 禁用时 pickKey 直接抛错，绝不回退原始主 key。list/modify/delete 一律透传，
 * WebUI 凭据管理与 OAuth 刷新不受影响。
 */
export function credentialStoreWithRotation(
    base: CredentialStore,
    rotator: KeyRotator,
    config: KeyRotatorConfig,
): CredentialStore {
    return {
        async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
            // 扩展管理页 disable 的唯一生效面：session 工厂由 disabledExtensions 挡住，
            // 而 wrapper 注册（进程级、init 时捕获）不可逆，这里惰性查全局开关热停轮询。
            // 仅认全局 resources.disabledExtensions（agent 级在进程层不可知）。
            if (isExtensionDisabled()) {
                return base.read(providerId, options);
            }
            // 已中止的请求不该推进轮询状态（lastPick/计数器），语义与 InMemoryCredentialStore 对齐
            options?.signal?.throwIfAborted();
            // 必须走自有属性守卫：providers["toString"] 等原型成员名会命中 Object.prototype 函数。
            const shape = readConfigForProvider(config, providerId);
            // fail-closed：配置文件损坏/不可读时直接抛错，绝不透传底层 store 回退主 key
            if (config.isCorrupted?.()) {
                throw createCorruptedConfigError(providerId);
            }
            const providerConfig = getProviderConfig(shape.providers, providerId);
            if (!providerConfig || providerConfig.keys.length === 0) {
                return base.read(providerId, options);
            }
            // 先读底层凭据再轮换：
            // 1. OAuth 型 provider 携带 access/refresh 刷新语义，不该被 key 轮换覆盖，
            //    提前透传避免误推进轮询计数器/写解冻落盘或被全禁 api_key 池阻断；
            // 2. api_key 型命中轮换后需保留 base credential 的 env 声明（RuntimeCredentials 依赖）。
            const baseCredential = await base.read(providerId, options);
            if (baseCredential?.type === "oauth") {
                return baseCredential;
            }
            // 跨 await 返回后复检中止信号并由 pickKey 内部经 config.get()（mtime 缓存）拿最新快照，
            // 避免复用跨 await 的陈旧 shape（误选已禁用 key 或用旧快照覆盖磁盘新配置）。
            options?.signal?.throwIfAborted();
            const key = rotator.pickKey(providerId, Date.now());
            if (key === undefined) {
                return baseCredential;
            }
            return { type: "api_key", key, ...(baseCredential?.env ? { env: baseCredential.env } : {}) };
        },
        list: (options) => base.list(options),
        modify: (providerId, fn, options) => base.modify(providerId, fn, options),
        delete: (providerId, options) => base.delete(providerId, options),
    };
}
