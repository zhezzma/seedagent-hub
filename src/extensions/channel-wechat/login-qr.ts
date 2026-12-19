import { ChannelWechatError, type ChannelWechatLoginSessionState } from './types.js';

export type ActiveLogin = {
    sessionKey: string;
    qrcode: string;
    qrcodeUrl: string;
    startedAt: number;
};

export function createPendingLoginManager() {
    const activeBySessionKey = new Map<string, ActiveLogin>();
    const stateBySessionKey = new Map<string, ChannelWechatLoginSessionState & { settledAt?: number }>();
    const settlePromiseBySessionKey = new Map<string, Promise<void>>();
    const waitersBySessionKey = new Map<string, Set<(result: ChannelWechatLoginSessionState | undefined) => void>>();

    const notifyWaiters = (sessionKey: string, result: ChannelWechatLoginSessionState | undefined) => {
        const waiters = waitersBySessionKey.get(sessionKey);
        if (!waiters || waiters.size === 0) return;
        waitersBySessionKey.delete(sessionKey);
        for (const notify of waiters) {
            notify(result);
        }
    };

    // 登录 settle 上限 480s，超时后条目必然已是终态或孤儿；TTL 取 30 分钟,
    // 每次发起登录时清理过期条目，防止状态表无界增长（每次 startLogin 都会留下一条终态记录）
    const STATE_TTL_MS = 30 * 60 * 1000;
    const purgeExpiredStates = () => {
        const now = Date.now();
        for (const [key, login] of activeBySessionKey) {
            if (now - login.startedAt > STATE_TTL_MS) activeBySessionKey.delete(key);
        }
        for (const [key, state] of stateBySessionKey) {
            if (state.status === 'pending') {
                if (now - state.startedAt > STATE_TTL_MS) {
                    stateBySessionKey.delete(key);
                    notifyWaiters(key, undefined);
                }
            } else if (typeof state.settledAt === 'number' && now - state.settledAt > STATE_TTL_MS) {
                stateBySessionKey.delete(key);
                notifyWaiters(key, undefined);
            }
        }
    };

    const setTerminalState = (sessionKey: string, state: ChannelWechatLoginSessionState & { settledAt: number }) => {
        stateBySessionKey.set(sessionKey, state);
        notifyWaiters(sessionKey, state);
    };

    return {
        async start(factory: () => Promise<ActiveLogin>): Promise<ActiveLogin> {
            purgeExpiredStates();
            const active = await factory();
            activeBySessionKey.set(active.sessionKey, active);
            stateBySessionKey.set(active.sessionKey, {
                status: 'pending',
                connected: false,
                authExpired: false,
                sessionKey: active.sessionKey,
                startedAt: active.startedAt,
                qrcodeUrl: active.qrcodeUrl,
            });
            return active;
        },
        settle(sessionKey: string, factory: (login: ActiveLogin) => Promise<void>): Promise<void> {
            const existingPromise = settlePromiseBySessionKey.get(sessionKey);
            if (existingPromise) {
                return existingPromise;
            }

            const active = activeBySessionKey.get(sessionKey);
            if (!active) {
                throw new ChannelWechatError(409, 'No active login session');
            }

            const promise = factory(active).finally(() => {
                activeBySessionKey.delete(sessionKey);
                settlePromiseBySessionKey.delete(sessionKey);
            });
            settlePromiseBySessionKey.set(sessionKey, promise);
            return promise;
        },
        markConnected(sessionKey: string, accountId: string): void {
            setTerminalState(sessionKey, {
                status: 'connected',
                connected: true,
                authExpired: false,
                sessionKey,
                accountId,
                settledAt: Date.now(),
            });
        },
        markExpired(sessionKey: string, error: string): void {
            setTerminalState(sessionKey, {
                status: 'expired',
                connected: false,
                authExpired: true,
                sessionKey,
                error,
                settledAt: Date.now(),
            });
        },
        markFailed(sessionKey: string, error: string): void {
            setTerminalState(sessionKey, {
                status: 'failed',
                connected: false,
                authExpired: false,
                sessionKey,
                error,
                settledAt: Date.now(),
            });
        },
        async wait(sessionKey: string, timeoutMs: number): Promise<ChannelWechatLoginSessionState> {
            // 事件驱动等待登录终态（connected/expired/failed），到达 timeoutMs 后返回当前
            // 已知状态（仍为 pending 即返回 pending，不抛错，与前端轮询契约对齐）；
            // sessionKey 不存在或条目被 TTL 清理时立即抛 409，零轮询。
            const current = stateBySessionKey.get(sessionKey);
            if (!current) {
                throw new ChannelWechatError(409, 'No active login session');
            }
            if (current.status !== 'pending' || timeoutMs <= 0) {
                return current;
            }

            return new Promise<ChannelWechatLoginSessionState>((resolve, reject) => {
                let settled = false;
                const cleanup = () => {
                    clearTimeout(timer);
                    const set = waitersBySessionKey.get(sessionKey);
                    if (set) {
                        set.delete(onNotify);
                        if (set.size === 0) waitersBySessionKey.delete(sessionKey);
                    }
                };
                const onNotify = (next: ChannelWechatLoginSessionState | undefined) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (!next) {
                        reject(new ChannelWechatError(409, 'No active login session'));
                    } else {
                        resolve(next);
                    }
                };
                const timer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    const latest = stateBySessionKey.get(sessionKey);
                    if (!latest) {
                        reject(new ChannelWechatError(409, 'No active login session'));
                    } else {
                        resolve(latest);
                    }
                }, timeoutMs);

                let waiters = waitersBySessionKey.get(sessionKey);
                if (!waiters) {
                    waiters = new Set();
                    waitersBySessionKey.set(sessionKey, waiters);
                }
                waiters.add(onNotify);
            });
        },
    };
}
