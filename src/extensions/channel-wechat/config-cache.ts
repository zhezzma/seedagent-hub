import { getTypingTicket } from './api.js';
import { getWechatContext } from './ctx.js';

/**
 * getconfig 按用户缓存（对齐上游 2.4.9 WeixinConfigManager）：
 * 成功后 24h 内随机时点刷新；失败按指数退避（2s → 最大 1h），不阻塞 typing 主流程。
 * 空 typing_ticket 不视为成功（上游严格要 ret===0 才入缓存），否则会带着空票缓存满 24h。
 */
const CONFIG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIG_CACHE_INITIAL_RETRY_MS = 2_000;
const CONFIG_CACHE_MAX_RETRY_MS = 60 * 60 * 1000;
const CONFIG_CACHE_MAX_ENTRIES = 128;

interface ConfigCacheEntry {
    typingTicket: string;
    nextFetchAt: number;
    retryDelayMs: number;
}

export function createConfigCache() {
    const cache = new Map<string, ConfigCacheEntry>();
    const setEntry = (userId: string, value: ConfigCacheEntry) => {
        cache.delete(userId);
        cache.set(userId, value);
        if (cache.size > CONFIG_CACHE_MAX_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
        }
    };

    return {
        async getForUser(params: {
            baseUrl: string;
            token?: string;
            userId: string;
            contextToken?: string;
            timeoutMs?: number;
        }): Promise<string | undefined> {
            const now = Date.now();
            const entry = cache.get(params.userId);
            if (entry && now < entry.nextFetchAt) {
                cache.delete(params.userId);
                cache.set(params.userId, entry);
                return entry.typingTicket || undefined;
            }

            try {
                const typingTicket = await getTypingTicket({
                    baseUrl: params.baseUrl,
                    token: params.token,
                    timeoutMs: params.timeoutMs,
                    ilinkUserId: params.userId,
                    contextToken: params.contextToken,
                });
                if (!typingTicket) {
                    throw new Error('getconfig returned empty typing_ticket');
                }
                setEntry(params.userId, {
                    typingTicket,
                    // 刷新时点在 24h 内随机化，避免所有用户同时回源
                    nextFetchAt: now + Math.random() * CONFIG_CACHE_TTL_MS,
                    retryDelayMs: CONFIG_CACHE_INITIAL_RETRY_MS,
                });
                return typingTicket;
            } catch (error) {
                // getConfig 失败不影响消息收发，退避后重试；沿用已有有效票，没有则跳过 typing
                getWechatContext().log.warn(`[channel_wechat] config-cache fetch failed for ${params.userId}: ${error instanceof Error ? error.message : String(error)}`);
            }

            const prevDelay = entry?.retryDelayMs ?? CONFIG_CACHE_INITIAL_RETRY_MS;
            const nextDelay = Math.min(prevDelay * 2, CONFIG_CACHE_MAX_RETRY_MS);
            if (entry) {
                setEntry(params.userId, {
                    typingTicket: entry.typingTicket,
                    nextFetchAt: now + nextDelay,
                    retryDelayMs: nextDelay,
                });
                return entry.typingTicket || undefined;
            }
            setEntry(params.userId, {
                typingTicket: '',
                nextFetchAt: now + CONFIG_CACHE_INITIAL_RETRY_MS,
                retryDelayMs: CONFIG_CACHE_INITIAL_RETRY_MS,
            });
            return undefined;
        },
    };
}
