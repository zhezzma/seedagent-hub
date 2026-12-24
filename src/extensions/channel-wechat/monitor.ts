import { randomUUID } from 'node:crypto';
import type { ExtensionCommandResult, ResourceInvocation } from '@seedagent/sdk';
import { assertWechatCredentialsReady, getWechatContext } from './ctx.js';
import { getUpdates } from './api.js';
import { parseChannelWechatCommand } from './commands.js';
import {
    assertInboundMediaIsImage,
    buildChannelWechatSessionKey,
    buildQuotePrefix,
    buildWechatAgentId,
    saveInboundMediaAsPromptImages,
    type WechatPromptImage,
} from './message-map.js';
import { buildDeliveredImageReplyText, createMarkdownImageStreamFilter, extractGeneratedImageUrlsFromMessages, getCurrentTurnMessages, resolveSessionImageForDelivery } from './image-reply.js';
import { createStreamBuffer } from './stream-buffer.js';
import type { ChannelWechatStore } from './store.js';
import type { ChannelWechatLoginAccount } from './types.js';
import { wechatOriginOf, type WechatOriginState } from './origin-doc.js';

type UserCommandDispatch =
    | { kind: 'command'; result: ExtensionCommandResult }
    | { kind: 'resource'; invocation: ResourceInvocation }
    | { kind: 'none' };

async function dispatchUserCommand(sessionId: string, agentId: string, input: string): Promise<UserCommandDispatch> {
    const ctx = getWechatContext();
    const trimmed = input.trim();
    if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) return { kind: 'none' };
    const result = await ctx.sessions.dispatchCommand(sessionId, trimmed);
    if (result.handled) return { kind: 'command', result };
    if (trimmed.startsWith('/')) {
        const invocation = await ctx.sessions.resolveResourceInvocation(agentId, trimmed);
        if (invocation && typeof invocation === 'object' && (invocation.kind === 'prompt_template' || invocation.kind === 'skill')) {
            return { kind: 'resource', invocation };
        }
    }
    return { kind: 'none' };
}

type QueuedSubmissionOutcome = { status: string; [key: string]: unknown };

type MonitorLiveSession = {
    setName?(name: string): Promise<void>;
    appendMessage?(message: unknown): Promise<void>;
    observe(listener: (event: Record<string, unknown>) => void): () => void;
    snapshot(): Record<string, unknown>;
    waitForIdle(): Promise<void>;
    waitForQueuedSubmission(entryId: string): Promise<QueuedSubmissionOutcome>;
};

interface MonitorRuntime {
    ensureWechatAgent(peerUserId: string): Promise<string>;
    getBoundPeerUserIdForAccount(accountId: string): string | undefined;
    getLoginAccount(accountId: string): ChannelWechatLoginAccount | undefined;
    bindPeerLoginAccount(peerUserId: string, account: ChannelWechatLoginAccount): Promise<void>;
    setPeerCurrentAgent(peerUserId: string, agentId: string): Promise<void>;
    listLoginAccounts(): ChannelWechatLoginAccount[];
    getSessionPausedRemainingMs(accountId: string): number;
    getTransientGetUpdatesBuf(accountId: string): string | undefined;
    markSessionPaused(accountId: string, reason: string): void;
    saveGetUpdatesBuf(accountId: string, cursor: string): Promise<void>;
}

interface ChannelWechatMonitorDeps {
    /** 本 monitor 负责的账号；不传则轮询全部账号（避免多账号时 N 个实例互相重复轮询）。 */
    accountId?: string;
    /** 入站 peer 白名单回调；返回 undefined 表示未配置（保持自动绑定）。 */
    isPeerAllowed?: () => string[] | undefined;
    store: ChannelWechatStore;
    runtime: MonitorRuntime;
    sendText: (input: { loginAccountId: string; peerUserId: string; text: string; contextToken?: string }) => Promise<void>;
    sendTyping: (input: { loginAccountId: string; peerUserId: string; contextToken?: string; status?: 1 | 2 }) => Promise<void>;
    // Generic media naming is intentional for future expansion, but the current
    // bridge only accepts image files on this outbound path.
    sendMedia: (input: { loginAccountId: string; peerUserId: string; filePath: string; contextToken?: string }) => Promise<void>;
    // Current inbound handling only maps image payloads into prompt parts.
    downloadInboundMedia: (message: any) => Promise<{ buffer: Buffer; mimeType: string; contextToken?: string }>;
    listAllowedAgents: () => Array<{ id: string; name: string }>;
}

function formatAgentList(agents: Array<{ id: string; name: string }>, currentAgentId?: string): string {
    return agents.map((agent) => `${agent.id} ${agent.name}${agent.id === currentAgentId ? ' (current)' : ''}`).join('\n');
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}


/** 可被 abort 信号提前唤醒的 sleep（abort 时静默 resolve，不产生错误噪音）。 */
function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(finish, ms);
        const onAbort = () => finish();
        function finish() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * 有界等待会话回到 idle（durable 原生 `conversation.waitForIdle`）。
 * waitForIdle 在「不产生 run_end 的收尾」（手动压缩、会话 close、faulted 任务）下可能长期
 * 不 settle——调用方（enqueueBySessionKey 会话串行队列）会被永久卡死，因此必须加上界：
 * 超时后照常 resolve（调用方走 getMessages 对账回发，至多发到当前已落盘的部分），仅留痕。
 */
function waitForIdleBounded(session: Pick<MonitorLiveSession, 'waitForIdle'>, signal: AbortSignal, maxWaitMs = IMMEDIATE_FOLLOWUP_IDLE_WAIT_MS): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve();
        };
        const onTimeout = () => {
            getWechatContext().log.warn(`[channel_wechat] waitForIdle timed out after ${maxWaitMs}ms, falling back to getMessages reconcile`);
            finish();
        };
        const onAbort = () => finish();
        const timer = setTimeout(onTimeout, maxWaitMs);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
            finish();
            return;
        }
        // waitForIdle 自身不 reject（durable 等待面），仍兜 catch 防御异常形状下悬挂
        Promise.resolve()
            .then(() => session.waitForIdle())
            .then(finish, (error) => {
                getWechatContext().log.warn(`[channel_wechat] waitForIdle failed (falling back to getMessages reconcile): ${error instanceof Error ? error.message : String(error)}`);
                finish();
            });
    });
}

/** 可向微信投递的生成图（已过会话目录/白名单/大小校验）。 */
interface GeneratedReplyImage {
    url: string;
    filePath: string;
    mimeType: string;
}

/** 文本消息（string 或 text 块数组）的原文提取；非文本形状返回空串。 */
function messageText(message: any): string {
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('');
}

/**
 * 排队命令回发时的本轮消息定位：从末尾向前找到最近一条文本 === 展开后命令文本的 user 消息，截取到
 * 下一条 user 消息为止（不含）。兼容两种场景：
 * - 后面紧接着又排了新回合（末条 user 已是下一轮）——常规 getCurrentTurnMessages 会截到别人的轮；
 * - durable final boundary 把多条排队命令合并进同一轮（[userA, userB, reply]）——紧邻的连续 user
 *   消息属于同一轮，必须一并跨过（只截到下一条 user 会让前一条命令拿到没有回复的 [userA]）；各自都能
 *   截到同一份回复，由调用方按轮次指纹去重。
 * 匹配不到（如 compaction 已重建历史）回落 getCurrentTurnMessages。
 */
function resolveQueuedTurnMessages(messages: any[], expandedText: string): any[] {
    const target = expandedText.trim();
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role !== 'user') continue;
        if (messageText(messages[index]).trim() !== target) continue;
        let end = index + 1;
        // 合并轮：跨过紧邻的连续 user 消息
        while (end < messages.length && messages[end]?.role === 'user') end += 1;
        // 截到本轮回复结束（下一条 user = 下一轮起点，或数组末尾）
        while (end < messages.length && messages[end]?.role !== 'user') end += 1;
        return messages.slice(index, end);
    }
    return getCurrentTurnMessages(messages);
}

/**
 * 轮次指纹（同一轮去重凭据）：本轮末条 user 文本 + 全部 assistant 原文 + 生成图片 URL。
 * - 末条 user（而非全部 user）：合并轮 [userA, userB, reply] 从 A 截是 [A,B,reply]、从 B 截是 [B,reply]，
 *   取末条 user 才能让两个 waiter 得到同一指纹；
 * - 带 user 文本：不同轮次即便回复完全相同（如两句「好的」）也不会被误判同轮。
 */
function buildTurnFingerprint(messages: any[], generatedImages: GeneratedReplyImage[]): string {
    let lastUserText = '';
    for (const message of messages) {
        if (message?.role === 'user') lastUserText = messageText(message);
    }
    return JSON.stringify([
        lastUserText,
        ...messages.filter((message: any) => message?.role === 'assistant').map((message: any) => messageText(message)),
        ...generatedImages.map((image) => image.url),
    ]);
}

/** 排队命令回发等待上界（10 分钟）：覆盖长工具调用轮；超时静默退出仅留痕。 */
const QUEUED_SUBMISSION_WAIT_MS = 10 * 60_000;

/**
 * 有界等待队列条目结算（ActiveSession.waitForQueuedSubmission）：monitor abort 或超时提前收敛，
 * 返回 undefined 表示未拿到结果（abort/超时），调用方静默退出。
 */
function waitForQueuedSubmissionBounded(
    session: Pick<MonitorLiveSession, 'waitForQueuedSubmission'>,
    entryId: string,
    signal: AbortSignal,
    maxWaitMs = QUEUED_SUBMISSION_WAIT_MS,
): Promise<QueuedSubmissionOutcome | undefined> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (outcome?: QueuedSubmissionOutcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(outcome);
        };
        const onTimeout = () => {
            getWechatContext().log.warn(`[channel_wechat] queued submission wait timed out after ${maxWaitMs}ms (entry=${entryId})`);
            finish();
        };
        const onAbort = () => finish();
        const timer = setTimeout(onTimeout, maxWaitMs);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
            finish();
            return;
        }
        Promise.resolve()
            .then(() => session.waitForQueuedSubmission(entryId))
            .then(finish, (error) => {
                getWechatContext().log.warn(`[channel_wechat] waitForQueuedSubmission failed (entry=${entryId}): ${error instanceof Error ? error.message : String(error)}`);
                finish({ status: 'aborted' });
            });
    });
}

const STREAM_MIN_CHARS = 240;
const STREAM_IDLE_MS = 1200;
const STREAM_IDLE_MIN_CHARS = 120;
function resolveStreamAbortWaitMs(idleMs: number, requestedMs = 1000): number {
    return Math.max(requestedMs, idleMs);
}
const STREAM_ABORT_WAIT_MS = resolveStreamAbortWaitMs(STREAM_IDLE_MS);
// resource 命令在 TOCTOU 窗口内被 followUp 即时驱动（queuedRef === null）时的空闲等待上界：
// 该路径不挂 observe、只能靠 waitForIdle 收敛，手动压缩/会话关闭等不产生 run_end 的场景
// 下 waitForIdle 可能长期不 settle——必须有界，否则 enqueueBySessionKey 会话队列永久卡死。
// 取 STREAM_ABORT_WAIT_MS 的 250 倍（5 分钟，覆盖长工具调用轮），超时后走 getMessages 对账回发。
const IMMEDIATE_FOLLOWUP_IDLE_WAIT_MS = STREAM_ABORT_WAIT_MS * 250;
const STREAM_SEND_MAX_ATTEMPTS = 3;
// 移动网络下 200ms 单档过激：改两级退避，降低分片丢失→全文补发→重复消息的概率
const STREAM_SEND_RETRY_DELAYS_MS = [500, 1000];
const STREAM_SAFE_TEXT_SEND_BUDGET = 10;
// “正在输入”保活间隔（对齐上游 createTypingCallbacks keepaliveIntervalMs=5000）
const TYPING_KEEPALIVE_MS = 5000;

function buildChannelWechatSessionName(loginAccountId: string, peerUserId: string): string {
    return `weixin:${loginAccountId}:${peerUserId}`;
}

/**
 * 判定 sessionOps.ensure() 抛错是否明确为「目标会话不存在 / 非法会话 ID 编码」：
 * - `SessionCore.requireConversation`: `Session "<id>" not found in durable storage`
 * - `requireAgentId`: `Session "<id>" not found: invalid session id encoding`
 * - 显式错误码 `SESSION_NOT_FOUND`
 * 仅明确 NotFound 才清空 peer 会话绑定并重建；I/O、锁错误、删除中或元数据写入失败一律保留绑定向上抛出。
 */
function isSessionNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    if ((error as { code?: unknown }).code === 'SESSION_NOT_FOUND') return true;
    const message = error instanceof Error ? error.message : String(error);
    // 使用 [\s\S]* 兼容含换行符的损坏 sessionId 编码报错，避免 `.` 漏匹配导致无法自动重建绑定
    return /^Session "[\s\S]*" not found\b/i.test(message);
}

interface StreamChunkSenderOptions {
    loginAccountId: string;
    peerUserId: string;
    sessionId: string;
    contextToken?: string;
    maxChunks: number;
}

function createStreamChunkSender(deps: Pick<ChannelWechatMonitorDeps, 'sendText'>, options: StreamChunkSenderOptions) {
    const queue: string[] = [];
    let failed = false;
    let sentChunks = 0;
    let deferredTail = '';

    const flush = async () => {
        while (queue.length > 0) {
            const text = queue[0];
            let sent = false;
            let lastError: unknown;
            for (let attempt = 1; attempt <= STREAM_SEND_MAX_ATTEMPTS; attempt += 1) {
                try {
                    await deps.sendText({ loginAccountId: options.loginAccountId, peerUserId: options.peerUserId, text, contextToken: options.contextToken });
                    sent = true;
                    sentChunks += 1;
                    queue.shift();
                    break;
                } catch (error) {
                    lastError = error;
                    if (attempt < STREAM_SEND_MAX_ATTEMPTS) await sleep(STREAM_SEND_RETRY_DELAYS_MS[Math.min(attempt - 1, STREAM_SEND_RETRY_DELAYS_MS.length - 1)]);
                }
            }
            if (!sent) {
                failed = true;
                throw lastError instanceof Error ? lastError : new Error(String(lastError));
            }
        }
    };

    return {
        async enqueue(text: string) {
            if (!text) return;
            if (sentChunks >= options.maxChunks - 1) {
                deferredTail += text;
                return;
            }
            queue.push(text);
            await flush();
        },
        async finish() {
            if (deferredTail) {
                queue.push(deferredTail);
                deferredTail = '';
            }
            await flush();
        },
        hasFailed() {
            return failed;
        },
    };
}

/**
 * 从 provider 错误消息中提取可读文本（errorMessage 常是双层 JSON，如 Vertex 的 404 包装）。
 */
function extractModelErrorMessage(errorMessage: unknown): string {
if (typeof errorMessage !== 'string' || !errorMessage.trim()) return 'unknown error';
let text: string = errorMessage;
for (let depth = 0; depth < 2; depth += 1) {
    try {
        const parsed = JSON.parse(text) as { error?: { message?: unknown } };
        if (typeof parsed?.error?.message === 'string') {
            text = parsed.error.message;
            continue;
        }
        break;
    } catch {
        break;
    }
}
return text.trim();
}

export function createChannelWechatMonitor(deps: ChannelWechatMonitorDeps) {
    const inflightBySessionKey = new Map<string, Promise<void>>();
    /** 排队命令回发的后台串行链（键 = sessionKey）：与 inflightBySessionKey 隔离——等待期间用户发
     *  /stop、/new、/agents 仍走 inflight 队列立即响应，不被堵死。 */
    const queuedDeliveryChains = new Map<string, Promise<void>>();
    /** 已回发轮次指纹（键 = sessionId）：同轮去重——合并轮的多个 waiter 只发一次。 */
    const lastDeliveredTurnFingerprint = new Map<string, string>();
    /** 回发等待的终止信号：stop() 时 abort，唤醒全部在途 waitForQueuedSubmissionBounded。 */
    let deliveryAbortController: AbortController | null = null;
    let stopRequested = false;
    let runLoopPromise: Promise<void> | null = null;
    let currentRunLoopAbort: AbortController | null = null;

    const enqueueBySessionKey = async (sessionKey: string, work: () => Promise<void>) => {
        const previous = inflightBySessionKey.get(sessionKey);
        const next = previous ? previous.catch(() => undefined).then(work) : work();
        inflightBySessionKey.set(sessionKey, next);
        try {
            await next;
        } finally {
            if (inflightBySessionKey.get(sessionKey) === next) inflightBySessionKey.delete(sessionKey);
        }
    };

    /** 挂入后台回发链（不阻塞调用方）：同 sessionKey 串行保证合并轮的第二个 waiter 能看到第一个
     *  写入的指纹；拒绝仅留痕，不产生未处理拒绝。 */
    const enqueueQueuedDelivery = (sessionKey: string, work: () => Promise<void>): void => {
        const previous = queuedDeliveryChains.get(sessionKey);
        const next = previous ? previous.catch(() => undefined).then(work) : work();
        queuedDeliveryChains.set(sessionKey, next);
        void next.catch((error) => {
            getWechatContext().log.warn(`[channel_wechat] queued delivery failed (sessionKey=${sessionKey}): ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => {
            if (queuedDeliveryChains.get(sessionKey) === next) queuedDeliveryChains.delete(sessionKey);
        });
    };

    const ensureDedicatedAgent = async (peerUserId: string): Promise<string> => {
        // 创建/沿用逻辑收敛到 runtime.ensureWechatAgent（带默认值：name/description/disabledExtensions/默认模型）
        return deps.runtime.ensureWechatAgent(peerUserId);
    };

    const getAllowedAgentsForPeer = async (peerUserId: string) => {
        const peerAgentId = await ensureDedicatedAgent(peerUserId);
        const peerAgent = { id: peerAgentId, name: getWechatContext().agents.getDisplayName(peerAgentId) };
        const allowAgents = deps.listAllowedAgents();
        return [peerAgent, ...allowAgents.filter((agent) => agent.id !== peerAgentId)];
    };

    const getBoundAgentId = async (_loginAccountId: string, peerUserId: string): Promise<string | undefined> => {
        return deps.store.getPeerCurrentAgent(peerUserId);
    };

    const ensureLiveSession = async (loginAccountId: string, peerUserId: string, agentId: string) => {
        const ctx = getWechatContext();
        let sessionId = await deps.store.getPeerAgentSession(peerUserId, agentId);
        if (sessionId) {
            let ensuredSession: MonitorLiveSession | undefined;
            try {
                ensuredSession = (await ctx.sessions.ensure(sessionId)) as unknown as MonitorLiveSession;
            } catch (error) {
                if (!isSessionNotFoundError(error)) {
                    ctx.log.warn(
                        `[channel_wechat] ensure session failed (keeping binding): peer=${peerUserId} agent=${agentId} sessionId=${sessionId} error=${error instanceof Error ? error.message : String(error)}`,
                    );
                    throw error;
                }
                ctx.log.warn(
                    `[channel_wechat] bound session not found, recreating: peer=${peerUserId} agent=${agentId} sessionId=${sessionId}`,
                );
                await deps.store.clearPeerAgentSession(peerUserId, agentId);
                sessionId = undefined;
            }
            if (sessionId && ensuredSession) {
                const liveSession = ((ctx.sessions.get(sessionId) as unknown) as MonitorLiveSession | undefined) ?? ensuredSession;
                try {
                    await ensureChannelWechatSessionMetadata({ sessionId, liveSession, loginAccountId, peerUserId, agentId });
                } catch (error) {
                    ctx.log.warn(
                        `[channel_wechat] ensure session metadata failed (keeping binding): peer=${peerUserId} agent=${agentId} sessionId=${sessionId} error=${error instanceof Error ? error.message : String(error)}`,
                    );
                    throw error;
                }
                return { sessionId, liveSession };
            }
        }
        sessionId = await ctx.sessions.new(agentId);
        await deps.store.setPeerAgentSession(peerUserId, agentId, sessionId);
        const ensuredSession = (await ctx.sessions.ensure(sessionId)) as unknown as MonitorLiveSession;
        const liveSession = ((ctx.sessions.get(sessionId) as unknown) as MonitorLiveSession | undefined) ?? ensuredSession;
        await ensureChannelWechatSessionMetadata({ sessionId, liveSession, loginAccountId, peerUserId, agentId });
        return { sessionId, liveSession };
    };

    const ensureChannelWechatSessionMetadata = async ({ sessionId, liveSession, loginAccountId, peerUserId, agentId }: { sessionId: string; liveSession: MonitorLiveSession; loginAccountId: string; peerUserId: string; agentId: string }) => {
        const ctx = getWechatContext();
        let existing: WechatOriginState | undefined;
        try {
            existing = wechatOriginOf(await ctx.sessions.getOrigin(sessionId));
        } catch (error) {
            ctx.log.warn(`[channel_wechat] origin read failed (${sessionId}): ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!existing) {
            const channelOrigin = { channel: 'weixin', loginAccountId, peerUserId, agentId };
            void ctx.sessions.setOrigin(sessionId, 'channel_wechat', { ...channelOrigin }).catch((error: unknown) => {
                ctx.log.warn(`[channel_wechat] SeedMeta.origin.channel_wechat persist failed (${sessionId}): ${error instanceof Error ? error.message : String(error)}`);
            });
        }

        const expectedSessionName = buildChannelWechatSessionName(loginAccountId, peerUserId);
        const info = (await ctx.sessions.info(sessionId)) as { name?: string } | undefined;
        if (!info?.name) {
            if (typeof liveSession.setName === 'function') {
                await liveSession.setName(expectedSessionName);
            } else {
                await ctx.sessions.updateMeta(sessionId, { title: expectedSessionName, titleSet: true });
            }
        }
    };

    const maybePersistExtensionCommandUserMessage = async ({ sessionId: _sessionId, agentId, liveSession, text }: { sessionId: string; agentId: string; liveSession: Pick<MonitorLiveSession, 'appendMessage'>; text: string }) => {
        const trimmed = text.trim();
        if (!trimmed.startsWith('/')) return;
        const cmdName = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase();
        if (!cmdName) return;
        const extCommands = await getWechatContext().agents.getCommands(agentId);
        if (!extCommands.some((c) => c.name === cmdName)) return;
        const userMsg = { role: 'user' as const, content: trimmed, timestamp: Date.now() };
        await liveSession.appendMessage?.(userMsg);
    };

    const maybeHandleChatStyleCommand = async ({ loginAccountId, peerUserId, agentId, text, replyContextToken }: { loginAccountId: string; peerUserId: string; agentId: string; text: string; replyContextToken?: string }): Promise<
        | { handled: true }
        | { handled: false; prefetched?: { sessionId: string; liveSession: MonitorLiveSession; dispatch: Extract<UserCommandDispatch, { kind: 'resource' | 'none' }> } }
    > => {
        const ctx = getWechatContext();
        const trimmed = text.trim();
        if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) return { handled: false };

        const { sessionId, liveSession } = await ensureLiveSession(loginAccountId, peerUserId, agentId);
        const dispatch = await dispatchUserCommand(sessionId, agentId, trimmed);
        if (dispatch.kind === 'command') {
            const result = dispatch.result;
            const data = (result.data && typeof result.data === 'object' ? result.data : undefined) as { sessionId?: string } | undefined;
            const cmd = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
            if (data?.sessionId && ["new", "import", "fork"].includes(cmd)) {
                await deps.store.setPeerAgentSession(peerUserId, agentId, data.sessionId);
                const newSession = (await ctx.sessions.ensure(data.sessionId)) as unknown as MonitorLiveSession;
                const newLiveSession = ((ctx.sessions.get(data.sessionId) as unknown) as MonitorLiveSession | undefined) ?? newSession;
                await ensureChannelWechatSessionMetadata({ sessionId: data.sessionId, liveSession: newLiveSession, loginAccountId, peerUserId, agentId });
            }
            const skipPersist = new Set(["new", "reset", "import", "fork"]);
            if (!skipPersist.has(cmd) && result.message) {
                await ctx.sessions.appendCommandReceipt(sessionId, trimmed, result.message);
            }
            await deps.sendText({ loginAccountId, peerUserId, text: result.error ?? result.message ?? 'Command executed', contextToken: replyContextToken });
            return { handled: true };
        }

        // resource（/prompt模板、/skill:name）不在此处驱动：延后到 promptIntoSession
        // 的流式路径处理（保持既有行为）；非命令回落普通 prompt。
        if (trimmed.startsWith('/')) {
            await maybePersistExtensionCommandUserMessage({ sessionId, agentId, liveSession, text: trimmed });
        }
        return { handled: false, prefetched: { sessionId, liveSession, dispatch } };
    };

    const flushAssistantReplyFromSession = async ({ session, sessionId, loginAccountId, peerUserId, replyContextToken, abortSignal }: { session: Pick<MonitorLiveSession, 'observe' | 'snapshot'>; sessionId: string; loginAccountId: string; peerUserId: string; replyContextToken?: string; abortSignal?: AbortSignal; }): Promise<{ streamedText: string; completed: boolean; sendFailed: boolean }> => {
        const fallbackContextToken = replyContextToken ?? await deps.store.getLastSeenContextToken(peerUserId);
        let streamedText = '';
        const chunkSender = createStreamChunkSender(deps, { loginAccountId, peerUserId, sessionId, contextToken: fallbackContextToken, maxChunks: STREAM_SAFE_TEXT_SEND_BUDGET });
        const markdownImageFilter = createMarkdownImageStreamFilter();
        const buffer = createStreamBuffer({
            minChars: STREAM_MIN_CHARS,
            idleMs: STREAM_IDLE_MS,
            idleMinChars: STREAM_IDLE_MIN_CHARS,
            onFlush: async (text) => {
                const cleaned = markdownImageFilter.push(text);
                if (cleaned) await chunkSender.enqueue(cleaned);
                streamedText += cleaned;
            },
        });

        let unsubscribe: () => void = () => undefined;
        let resolveDone: (() => void) | undefined;
        let eventChain = Promise.resolve();
        // 按消息维度的文本组装状态机：pushed = 当前 assistant 消息已外发文本。
        // 事件源用 pi-durable 原始 AgentEvent（observe tap）而非 SSE 投影：SSE 只保留
        // text_delta/thinking_delta，会丢弃 message_start 首批文本、message_end 末批文本、
        // 以及重试/重放时的 message/block 全量替换 change——只消费 SSE delta 会拼出带洞文本，
        // 收尾前缀对账失败→全文兜底重发（用户看到“不完整+重复”两条消息）。
        const textBlocks = new Map<number, string>();
        let pushed = '';
        const assembled = () => [...textBlocks.keys()].sort((a, b) => a - b).map((index) => textBlocks.get(index) ?? '').join('');
        const seedBlocks = (message: any) => {
            textBlocks.clear();
            const content = message?.content;
            if (typeof content === 'string') {
                if (content) textBlocks.set(0, content);
                return;
            }
            if (!Array.isArray(content)) return;
            for (const [index, part] of content.entries()) {
                if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
                    textBlocks.set(index, part.text);
                }
            }
        };
        // 以权威全文重播种（单块形态）：丢弃当前分块状态，防迟到 delta 复活旧稿
        const reseedBlocks = (text: string) => {
            textBlocks.clear();
            if (text) textBlocks.set(0, text);
        };
        const pushStreamText = (text: string) => {
            if (!text || finalizing || settled) return;
            pushed += text;
            eventChain = eventChain.then(() => buffer.push(text));
        };
        // 当前消息权威文本对齐：是已发文本的前缀延伸则补差量。
        const realign = (text: string) => {
            if (!text.startsWith(pushed)) return;
            pushStreamText(text.slice(pushed.length));
        };
        // 与权威文本不连续（重试换稿/重放）：作废未外发的旧稿余量，基准归零；
        // 已外发部分无法撤回，交由收尾全文兜底。
        const discardStale = () => {
            eventChain = eventChain.then(() => buffer.clear());
            pushed = '';
        };
        let completed = false;
        let settled = false;
        let finalizing = false;
        const done = new Promise<void>((resolve) => { resolveDone = resolve; });

        const settle = () => { if (!settled) { settled = true; resolveDone?.(); } };
        const cleanup = async () => { unsubscribe(); abortSignal?.removeEventListener('abort', handleAbort); };
        const finalize = async () => { await cleanup(); settle(); };
        const finish = () => {
            if (settled || finalizing) return;
            finalizing = true;
            completed = true;
            eventChain = eventChain.then(async () => {
                await buffer.finish();
                const tail = markdownImageFilter.finish();
                if (tail) await chunkSender.enqueue(tail);
                streamedText += tail;
                await chunkSender.finish();
            }).finally(finalize);
        };
        const handleAbort = () => {
            if (settled || finalizing) return;
            finalizing = true;
            eventChain = eventChain.then(() => buffer.cancel(), () => buffer.cancel()).finally(finalize);
        };

        if (abortSignal?.aborted) {
            handleAbort();
            await eventChain;
            return { streamedText, completed, sendFailed: chunkSender.hasFailed() };
        }

        // pi-durable 原始事件（observe tap，与 SSE 投影同源同时序）驱动的
        // assistant 文本组装：text_start/block/message 全量语义按块覆盖，text_delta
        // 追加；每个 assistant message_start 开新消息基准，message_end 以 entry 全文
        // 补齐末批；run_end 为终态信号（对应旧 agent_settled 语义）。
        unsubscribe = session.observe((event: any) => {
            if (event?.type === 'message_start') {
                if (event.message?.role !== 'assistant') return;
                textBlocks.clear();
                pushed = '';
                seedBlocks(event.message);
                realign(assembled());
                return;
            }
            if (event?.type === 'message_update') {
                for (const change of event.changes ?? []) {
                    if (change?.type === 'text_delta' && typeof change.contentIndex === 'number' && typeof change.delta === 'string') {
                        textBlocks.set(change.contentIndex, (textBlocks.get(change.contentIndex) ?? '') + change.delta);
                    } else if ((change?.type === 'text_start' || change?.type === 'block') && typeof change.contentIndex === 'number') {
                        textBlocks.set(change.contentIndex, change?.block?.type === 'text' && typeof change.block.text === 'string' ? change.block.text : '');
                    } else if (change?.type === 'message') {
                        // 整条消息替换（重试/重放）：连续则继续追差量；换稿（非前缀）时
                        // 停发余量——已外发旧稿不可撤回，realign 会把新稿全文压在旧稿
                        // 之上，改由收尾兜底单发全文。
                        if (change.message?.role !== 'assistant') break;
                        const text = rawAssistantText(change.message);
                        reseedBlocks(text);
                        if (text.startsWith(pushed)) {
                            realign(text);
                        } else {
                            discardStale();
                        }
                        break;
                    }
                }
                realign(assembled());
                return;
            }
            if (event?.type === 'message_end') {
                const message = event.entry?.model?.[0];
                if (message?.role === 'assistant') {
                    const text = rawAssistantText(message);
                    if (!text.startsWith(pushed)) {
                        // 流拼文本与最终正文不连续：作废未外发余量，收尾全文兜底；
                        // textBlocks 重播种为最终正文，防同消息迟到 delta 复活旧稿
                        discardStale();
                        reseedBlocks(text);
                    } else {
                        realign(text);
                    }
                }
                return;
            }
            if (event?.type === 'run_end') finish();
        });
        abortSignal?.addEventListener('abort', handleAbort, { once: true });
        if (!settled) await done;
        await eventChain;
        return { streamedText, completed, sendFailed: chunkSender.hasFailed() };
    };

    // 未 trim 的 assistant 文本提取：流式前缀拼配不能改变空白，与最终消息逐字符对齐。
    const rawAssistantText = (message: any): string => {
        const content = message?.content;
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return '';
        return content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('');
    };

    const extractAssistantText = (message: any): string => rawAssistantText(message).trim();

    const resolveGeneratedReplyImages = (urls: string[], sessionId: string): GeneratedReplyImage[] => {
        return urls.map((url) => {
            const resolved = resolveSessionImageForDelivery(url, sessionId);
            if (!resolved) {
                getWechatContext().log.warn(`[channel_wechat] rejected generated image url: ${url}`);
                return null;
            }
            return { url, ...resolved };
        }).filter((value): value is GeneratedReplyImage => value !== null);
    };

    // 从 assistant 回复文本中提取 Markdown 图片 URL。
    const extractMarkdownImages = (messages: any[], sessionId: string): GeneratedReplyImage[] => {
        const urls = messages.flatMap((message: any) =>
            message?.role === 'assistant' ? getWechatContext().host.media.extractMarkdownImageUrls(extractAssistantText(message)) : []
        );
        return resolveGeneratedReplyImages(urls, sessionId);
    };

    // 直接从本轮生图能力工具的 toolResult 恢复图片。该来源与 prompt 返回同步，
    // 作为微信主路径；RPC/Web 的 settled 补发 generated_image 不作为微信投递前提。
    const extractGeneratedToolImages = (messages: any[], sessionId: string, agentId: string): GeneratedReplyImage[] => {
        return resolveGeneratedReplyImages(extractGeneratedImageUrlsFromMessages(messages, { agentId }), sessionId);
    };

    const sendGeneratedMedia = async ({ loginAccountId, peerUserId, generatedImages, replyContextToken }: { loginAccountId: string; peerUserId: string; generatedImages: GeneratedReplyImage[]; replyContextToken?: string }): Promise<Set<string>> => {
        const sentUrls = new Set<string>();
        for (const image of generatedImages) {
            try {
                await deps.sendMedia({ loginAccountId, peerUserId, filePath: image.filePath, contextToken: replyContextToken });
                sentUrls.add(image.url);
            } catch (error) {
                getWechatContext().log.warn(`[channel_wechat] failed to send generated image: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return sentUrls;
    };

    /** 本轮生成图（两个同步来源按路径去重）：本轮 toolResult（LLM 未嵌 Markdown、RPC settled 补发
     *  尚未到达时微信仍能发图）+ assistant Markdown。 */
    const collectGeneratedImages = (newMessages: any[], sessionId: string, agentId: string): GeneratedReplyImage[] => [
        ...extractGeneratedToolImages(newMessages, sessionId, agentId),
        ...extractMarkdownImages(newMessages, sessionId),
    ].filter((image, index, all) => all.findIndex((candidate) => candidate.filePath === image.filePath) === index);

    /** 本轮回复回发（即时驱动与排队命令回发共用）：生成图先走 sendMedia，再按已发图剔除 Markdown 后
     *  发送正文；streamedText 为已流式外发的文本前缀（非流式路径为空串 → 全文单发）。 */
    const deliverTurnReply = async ({ newMessages, generatedImages, streamedText, loginAccountId, peerUserId, replyContextToken }: { newMessages: any[]; generatedImages: GeneratedReplyImage[]; streamedText: string; loginAccountId: string; peerUserId: string; replyContextToken?: string }): Promise<void> => {
        // 排队回发距入站可能已隔很久：入站 token 缺失时用最近一次 seen token（与流式分片同口径）
        const contextToken = replyContextToken ?? await deps.store.getLastSeenContextToken(peerUserId);
        const sentImageUrls = generatedImages.length > 0
            ? await sendGeneratedMedia({ loginAccountId, peerUserId, generatedImages, replyContextToken: contextToken })
            : new Set<string>();
        const assistantText = [...newMessages].reverse().map((message: any) => (message?.role === 'assistant' ? extractAssistantText(message) : '')).find((value) => value.length > 0);
        if (!assistantText) {
            if (sentImageUrls.size > 0) return;
            // 模型调用失败（stopReason=error，如模型 404/限流）：不再静默，给用户可见提示
            const lastAssistant = [...newMessages].reverse().find((message: any) => message?.role === 'assistant') as ({ role: string; stopReason?: string; errorMessage?: string } | undefined);
            const stopReason = lastAssistant?.stopReason;
            const modelErrorMessage = lastAssistant?.errorMessage;
            if (stopReason === 'error') {
                await notifyProcessingFailure({
                    loginAccountId,
                    peerUserId,
                    replyContextToken: contextToken,
                    error: new Error(extractModelErrorMessage(modelErrorMessage)),
                    message: `⚠️ 模型调用失败：${extractModelErrorMessage(modelErrorMessage).slice(0, 200)}`,
                });
                return;
            }
            const failedUrls = generatedImages.map((image) => image.url);
            if (failedUrls.length > 0) {
                await deps.sendText({
                    loginAccountId,
                    peerUserId,
                    text: `图片发送失败：\n${failedUrls.join("\n")}`,
                    contextToken: contextToken,
                });
            }
            return;
        }
        // 只移除已成功通过 sendMedia 发送的图片；失败项保留或追加 URL 作为可见降级。
        const cleanAssistantText = buildDeliveredImageReplyText(
            assistantText,
            generatedImages.map((image) => image.url),
            sentImageUrls,
        );
        if (!cleanAssistantText) {
            return;
        }
        const normalizedStreamedText = streamedText.trim();
        // 多 assistant 消息 run（多轮 tool-call/重试）：流式侧拼接的是全部 assistant 文本，
        // 而单条取的是最后一条；对账候选两者都试，避免拼接流被误判非前缀而全文重发。
        const combinedAssistantText = newMessages
            .filter((message: any) => message?.role === 'assistant')
            .map((message: any) => rawAssistantText(message))
            .filter((value: string) => value.trim().length > 0)
            .join('');
        const cleanCombinedText = combinedAssistantText && combinedAssistantText !== assistantText
            ? buildDeliveredImageReplyText(combinedAssistantText, generatedImages.map((image) => image.url), sentImageUrls)
            : '';
        const candidates = cleanCombinedText ? [cleanAssistantText, cleanCombinedText] : [cleanAssistantText];
        if (!normalizedStreamedText) {
            await deps.sendText({ loginAccountId, peerUserId, text: cleanAssistantText, contextToken: contextToken });
            return;
        }
        if (candidates.some((candidate) => candidate === normalizedStreamedText)) return;
        const prefixCandidate = candidates.find((candidate) => candidate.startsWith(normalizedStreamedText));
        if (prefixCandidate) {
            const remainder = prefixCandidate.slice(normalizedStreamedText.length).trimStart();
            if (remainder) {
                await deps.sendText({ loginAccountId, peerUserId, text: remainder, contextToken: contextToken });
            }
            return;
        }
        await deps.sendText({ loginAccountId, peerUserId, text: cleanAssistantText, contextToken: contextToken });
    };

    /**
     * busy 期排队资源命令的后台回发：等 waitForQueuedSubmission 真实结算后把该轮回复与生成图推回微信。
     * - aborted/closed/超时：静默退出（超时留痕）；
     * - 用户已 /new、/fork、切会话（peer 绑定 ≠ 本会话）：静默退出，不把旧会话结果发错地方；
     * - 同轮指纹去重：合并轮的第二个 waiter 自动跳过，绝不重复发两遍。
     */
    const trackQueuedResourceDelivery = async ({ sessionId, liveSession, entryId, expandedText, loginAccountId, peerUserId, agentId, replyContextToken, signal }: { sessionId: string; liveSession: MonitorLiveSession; entryId: string; expandedText: string; loginAccountId: string; peerUserId: string; agentId: string; replyContextToken?: string; signal: AbortSignal }): Promise<void> => {
        const outcome = await waitForQueuedSubmissionBounded(liveSession, entryId, signal);
        if (!outcome || outcome.status === 'aborted' || outcome.status === 'closed') return;
        if (await deps.store.getPeerAgentSession(peerUserId, agentId) !== sessionId) return;
        const afterMessages = await getWechatContext().sessions.messages(sessionId);
        const newMessages = resolveQueuedTurnMessages(Array.isArray(afterMessages) ? afterMessages : [], expandedText);
        const generatedImages = collectGeneratedImages(newMessages, sessionId, agentId);
        const fingerprint = buildTurnFingerprint(newMessages, generatedImages);
        if (lastDeliveredTurnFingerprint.get(sessionId) === fingerprint) return;
        lastDeliveredTurnFingerprint.set(sessionId, fingerprint);
        await deliverTurnReply({ newMessages, generatedImages, streamedText: '', loginAccountId, peerUserId, replyContextToken });
    };

    const promptIntoSession = async ({ loginAccountId, peerUserId, agentId, text, replyContextToken, inboundMedia, wechatRequestId, prefetched }: { loginAccountId: string; peerUserId: string; agentId: string; text: string; replyContextToken?: string; inboundMedia?: { buffer: Buffer; mimeType: string }; wechatRequestId?: string; prefetched?: { sessionId: string; liveSession: MonitorLiveSession; dispatch: Extract<UserCommandDispatch, { kind: 'resource' | 'none' }> }; }) => {
        const ctx = getWechatContext();
        const { sessionId, liveSession } = prefetched ?? await ensureLiveSession(loginAccountId, peerUserId, agentId);
        const images: WechatPromptImage[] | undefined = inboundMedia
            ? await saveInboundMediaAsPromptImages(sessionId, inboundMedia.buffer, inboundMedia.mimeType)
            : undefined;
        // 命令/资源分发统一入口：此处预期只落到 resource 或 none（命令已由
        // maybeHandleChatStyleCommand 拦截响应，斜杠/感叹号文本复用其 prefetched
        // 结果避免重复 ensureLiveSession + dispatchUserCommand）；resource 走 harness
        // 原生展开驱动，不把命令原文透传给模型；普通文本/未知命令仍走 prompt 原文（不变量）。
        // 流式订阅挂载不变量：observe 只在「busy 判定 → startStream → 驱动调用」三步
        // 同步无 await 的区段内挂载。任何在挂载与驱动之间插入的 await（sendTyping 网络往返、
        // expandResourceText、followUp、sessionOps 内部 lease/hooks）都可能让无关回合的
        // text_delta 被偷听并经 chunkSender 外发；TOCTOU 残余窗口由 prompt 自身的
        // SessionBusyError（whenBusy:"reject" 在 admission 点判定）兜底，此处不赌 snapshot().busy。
        const dispatch = prefetched?.dispatch ?? await dispatchUserCommand(sessionId, agentId, text);
        const streamAbortController = new AbortController();
        let streamPromise: Promise<{ streamedText: string; completed: boolean; sendFailed: boolean }> | null = null;
        // startStream 在闭包内赋值，TS 控制流不跨闭包追踪 let 窄化；统一经 getter 读取当前句柄
        const readStreamPromise = (): Promise<{ streamedText: string; completed: boolean; sendFailed: boolean }> | null => streamPromise;

        const startStream = () => {
            streamPromise = flushAssistantReplyFromSession({
                session: liveSession,
                sessionId,
                loginAccountId,
                peerUserId,
                replyContextToken,
                abortSignal: streamAbortController.signal,
            }).catch(() => ({ streamedText: '', completed: false, sendFailed: true }));
        };

        // typing 只是体验提示：先于一切订阅/驱动发送，失败不阻断整条消息（对齐上游 process-message）
        try {
            await deps.sendTyping({ loginAccountId, peerUserId, contextToken: replyContextToken });
        } catch (error) {
            getWechatContext().log.warn(`[channel_wechat] sendTyping failed (ignored): peer=${peerUserId} error=${error instanceof Error ? error.message : String(error)}`);
        }
        // wasBusy 在 sendTyping 网络往返之后、分发之前采样：采样早于往返会让往返期间
        // 启动的回合被误判为 idle，走同步驱动段后偷听该回合输出再撞 SessionBusyError。
        const wasBusy = liveSession.snapshot().busy;

        try {
            // requestId（P4-2 幂等面）：优先用入站消息的平台身份（与 monitor 轮询
            // 去重 dedupeKey 同源：message_id/seq/create_time_ms）——进程崩溃重放/
            // 平台重投同一消息时 durable admission 去重不双发；不同消息天然不同 id，
            // 不会吞掉用户合法的重复消息。无平台身份的路径（罕见）保持随机兜底。
            const requestId = wechatRequestId ?? randomUUID();
            if (dispatch.kind === 'resource' && wasBusy) {
                const expandedRaw = await ctx.sessions.expandResource(agentId, dispatch.invocation);
                const expanded = typeof expandedRaw === 'string' ? expandedRaw : text;
                const queuedRef = (await ctx.sessions.followUp(sessionId, expanded, { requestId })) as { id?: string } | null;
                if (queuedRef !== null) {
                    try {
                        await deps.sendText({ loginAccountId, peerUserId, text: '⏳ 已加入队列，将在当前回复结束后执行', contextToken: replyContextToken });
                    } catch (error) {
                        ctx.log.warn(`[channel_wechat] queued hint sendText failed (ignored): peer=${peerUserId} error=${error instanceof Error ? error.message : String(error)}`);
                    }
                    const signal = deliveryAbortController?.signal;
                    if (signal && queuedRef.id) {
                        enqueueQueuedDelivery(buildChannelWechatSessionKey(peerUserId, agentId), () => trackQueuedResourceDelivery({
                            sessionId,
                            liveSession,
                            entryId: queuedRef.id!,
                            expandedText: expanded,
                            loginAccountId,
                            peerUserId,
                            agentId,
                            replyContextToken,
                            signal,
                        }));
                    }
                    return;
                }
                await waitForIdleBounded(liveSession, streamAbortController.signal);
            } else {
                if (!liveSession.snapshot().busy) {
                    startStream();
                }
                const drive = dispatch.kind === 'resource'
                    ? (dispatch.invocation.kind === 'prompt_template'
                        ? ctx.sessions.promptFromTemplate(sessionId, dispatch.invocation.name, dispatch.invocation.args, requestId)
                        : ctx.sessions.skill(sessionId, dispatch.invocation.name, dispatch.invocation.additionalInstructions, { requestId }))
                    : ctx.sessions.prompt(sessionId, text, { images, requestId });
                const receipt = await drive;
                if (receipt.submission.status === "unanswered") throw new Error(receipt.submission.reason);
            }
        } catch (error) {
            // 驱动失败时流式订阅可能还在等 run_end，主动 abort 释放监听，避免悬挂
            streamAbortController.abort();
            await readStreamPromise()?.catch(() => undefined);
            throw error;
        }

        // 即时驱动路径（未挂 observe）streamPromise 为 null：streamedText 为空 → 下方对账走全文回发。
        const streamResult = await (async () => {
            const activeStream = readStreamPromise();
            if (!activeStream) {
                return { streamedText: '', completed: false, sendFailed: false };
            }
            let abortWaitTimer: ReturnType<typeof setTimeout> | undefined;
            try {
                return await Promise.race([
                    activeStream,
                    new Promise<{ streamedText: string; completed: boolean; sendFailed: boolean }>((resolve) => {
                        abortWaitTimer = setTimeout(() => {
                            streamAbortController.abort();
                            void activeStream.then(resolve);
                        }, STREAM_ABORT_WAIT_MS);
                    }),
                ]);
            } finally {
                if (abortWaitTimer !== undefined) clearTimeout(abortWaitTimer);
            }
        })();
        const afterMessages = await getWechatContext().sessions.messages(sessionId);
        // 不按 prompt 前后的消息数量做 slice：自动 compaction 会重建并缩短历史数组。
        // 最后一条 user 消息稳定标记当前 prompt 的 turn 起点。
        const newMessages = getCurrentTurnMessages(Array.isArray(afterMessages) ? afterMessages : []);
        const generatedImages = collectGeneratedImages(newMessages, sessionId, agentId);
        // 刷新已回发轮次指纹：排队回发链据此识别「本轮已由即时路径发过」
        lastDeliveredTurnFingerprint.set(sessionId, buildTurnFingerprint(newMessages, generatedImages));
        await deliverTurnReply({
            newMessages,
            generatedImages,
            // 即时驱动路径（未挂 observe）streamedText 为空 → 对账走全文回发
            streamedText: streamResult.streamedText,
            loginAccountId,
            peerUserId,
            replyContextToken,
        });
    };

    const bindPeerIfNeeded = async (loginAccountId: string, peerUserId: string) => {
        const boundPeerUserId = deps.runtime.getBoundPeerUserIdForAccount(loginAccountId);
        if (boundPeerUserId) {
            if (boundPeerUserId !== peerUserId) {
                getWechatContext().log.warn(`[channel_wechat] reject:foreign_peer account=${loginAccountId} boundPeer=${boundPeerUserId} incomingPeer=${peerUserId}`);
                return false;
            }
            return true;
        }
        const account = deps.runtime.getLoginAccount(loginAccountId);
        if (!account) return false;
        const peerAgentId = await ensureDedicatedAgent(peerUserId);
        await deps.runtime.bindPeerLoginAccount(peerUserId, account);
        // store 残留的 agentId 仅在对应 agent 仍存在时沿用；agent 已被删除时用 ensureDedicatedAgent 的结果（含新建短 ID）自愈
        const storedAgentId = await deps.store.getPeerCurrentAgent(peerUserId);
        await deps.runtime.setPeerCurrentAgent(peerUserId, storedAgentId && getWechatContext().agents.has(storedAgentId) ? storedAgentId : peerAgentId);
        return true;
    };

    /**
     * promptIntoSession 的 typing 保活包裹：
     * 生成期间每 5s 重发 typing(1)（否则长回复时“正在输入”中途消失），
     * 结束/异常时发 typing(2) cancel（清除滞留状态，对齐上游 TypingStatus.CANCEL）。
     */
    const promptIntoSessionWithTyping = async (args: Parameters<typeof promptIntoSession>[0]): Promise<void> => {
        const keepaliveTimer = setInterval(() => {
            void deps.sendTyping({ loginAccountId: args.loginAccountId, peerUserId: args.peerUserId, contextToken: args.replyContextToken, status: 1 }).catch((error) => {
                getWechatContext().log.warn(`[channel_wechat] typing keepalive failed (ignored): peer=${args.peerUserId} error=${error instanceof Error ? error.message : String(error)}`);
            });
        }, TYPING_KEEPALIVE_MS);
        try {
            await promptIntoSession(args);
        } finally {
            clearInterval(keepaliveTimer);
            void deps.sendTyping({ loginAccountId: args.loginAccountId, peerUserId: args.peerUserId, contextToken: args.replyContextToken, status: 2 }).catch(() => undefined);
        }
    };

    const handleUnsupportedDirectMessage = async ({ loginAccountId, peerUserId, kind, replyContextToken }: { loginAccountId: string; peerUserId: string; kind: 'voice' | 'unknown' | 'mixed'; replyContextToken?: string; }) => {
        const boundAgentId = await getBoundAgentId(loginAccountId, peerUserId);
        if (!boundAgentId) return;
        const text = kind === 'voice' ? '当前暂不支持语音消息' : '当前暂不支持该消息类型';
        await deps.sendText({ loginAccountId, peerUserId, text, contextToken: replyContextToken });
    };

    // 消息处理失败的用户侧提示（对齐上游 error-notice：fire-and-forget，自身失败仅日志不再上抛）
    const notifyProcessingFailure = async ({ loginAccountId, peerUserId, replyContextToken, error, message }: { loginAccountId: string; peerUserId: string; replyContextToken?: string; error: unknown; message?: string }) => {
        const detail = error instanceof Error ? error.message : String(error);
        getWechatContext().log.error(`[channel_wechat] processing failed: peer=${peerUserId} error=${detail}`);
        try {
            await deps.sendText({ loginAccountId, peerUserId, text: message ?? `⚠️ 消息处理失败：${detail.slice(0, 200)}`, contextToken: replyContextToken });
        } catch (notifyError) {
            getWechatContext().log.warn(`[channel_wechat] error notice send failed: peer=${peerUserId} error=${notifyError instanceof Error ? notifyError.message : String(notifyError)}`);
        }
    };

    const handleDirectText = async ({ loginAccountId, peerUserId, text, replyContextToken, wechatRequestId }: { loginAccountId: string; peerUserId: string; text: string; replyContextToken?: string; wechatRequestId?: string; }) => {
        const command = parseChannelWechatCommand(text);
        const currentAgentId = await getBoundAgentId(loginAccountId, peerUserId);

        if (command.type === 'listAgents') {
            await deps.sendText({ loginAccountId, peerUserId, text: formatAgentList(await getAllowedAgentsForPeer(peerUserId), currentAgentId), contextToken: replyContextToken });
            return;
        }

        if (command.type === 'switchAgent') {
            const allowedAgents = await getAllowedAgentsForPeer(peerUserId);
            const targetAgent = allowedAgents.find((agent) => agent.id === command.agentId);
            if (!targetAgent) {
                await deps.sendText({ loginAccountId, peerUserId, text: `Agent not allowed: ${command.agentId}`, contextToken: replyContextToken });
                return;
            }
            await deps.runtime.setPeerCurrentAgent(peerUserId, command.agentId);
            await deps.sendText({ loginAccountId, peerUserId, text: `Switched to ${command.agentId}`, contextToken: replyContextToken });
            return;
        }

        if (command.type === 'usageError') {
            await deps.sendText({ loginAccountId, peerUserId, text: '用法错误：发送 /agents 查看可用 agent，发送 /agents <id> 进行切换', contextToken: replyContextToken });
            return;
        }

        const agentId = currentAgentId ?? buildWechatAgentId(peerUserId);
        const sessionKey = buildChannelWechatSessionKey(peerUserId, agentId);
        await enqueueBySessionKey(sessionKey, async () => {
            const effectiveAgentId = await getBoundAgentId(loginAccountId, peerUserId) ?? buildWechatAgentId(peerUserId);
            try {
                const commandOutcome = await maybeHandleChatStyleCommand({ loginAccountId, peerUserId, agentId: effectiveAgentId, text, replyContextToken });
                if (commandOutcome.handled) return;
                await promptIntoSessionWithTyping({
                    loginAccountId,
                    peerUserId,
                    agentId: effectiveAgentId,
                    text,
                    replyContextToken,
                    wechatRequestId,
                    prefetched: commandOutcome.prefetched,
                });
            } catch (error) {
                // 消息处理失败时给用户一条可见提示（对齐上游 error-notice；自身失败不再上抛）
                await notifyProcessingFailure({ loginAccountId, peerUserId, replyContextToken, error });
            }
        });
    };

    const handleDirectMedia = async ({ loginAccountId, peerUserId, rawMessage, replyContextToken, wechatRequestId }: { loginAccountId: string; peerUserId: string; rawMessage: any; replyContextToken?: string; wechatRequestId?: string; }) => {
        // context_token 已由 handleRawInboundMessage 入口统一保存
        const agentId = await getBoundAgentId(loginAccountId, peerUserId) ?? buildWechatAgentId(peerUserId);
        const sessionKey = buildChannelWechatSessionKey(peerUserId, agentId);
        await enqueueBySessionKey(sessionKey, async () => {
            const currentAgentId = await getBoundAgentId(loginAccountId, peerUserId) ?? buildWechatAgentId(peerUserId);
            let image: { buffer: Buffer; mimeType: string; contextToken?: string };
            try {
                image = await deps.downloadInboundMedia(rawMessage);
            } catch (error) {
                // 入站媒体下载失败：用户侧可见提示（对齐上游 error-notice），不再静默
                await notifyProcessingFailure({ loginAccountId, peerUserId, replyContextToken, error, message: '图片下载失败，请稍后重试' });
                return;
            }
            try {
                assertInboundMediaIsImage(image.mimeType);
                await promptIntoSessionWithTyping({
                    loginAccountId,
                    peerUserId,
                    agentId: currentAgentId,
                    text: '[image]',
                    replyContextToken: image.contextToken ?? replyContextToken,
                    inboundMedia: { buffer: image.buffer, mimeType: image.mimeType },
                    wechatRequestId,
                });
            } catch (error) {
                if (error instanceof Error && error.message === 'Only image media is currently supported by channel-wechat prompt mapping') {
                    await handleUnsupportedDirectMessage({ loginAccountId, peerUserId, kind: 'unknown', replyContextToken: image.contextToken ?? replyContextToken });
                    return;
                }
                await notifyProcessingFailure({ loginAccountId, peerUserId, replyContextToken: image.contextToken ?? replyContextToken, error });
            }
        });
    };

    const runLoop = async (abortSignal?: AbortSignal) => {
        const timeoutByAccountId: Record<string, number> = {};
        let consecutiveFailures = 0;
        while (!stopRequested) {
            if (getWechatContext().host.isShuttingDown()) {
                await sleepInterruptible(2000, abortSignal);
                continue;
            }
            const allAccounts = deps.runtime.listLoginAccounts();
            if (allAccounts.length === 0) return;
            const accounts = deps.accountId ? allAccounts.filter((account) => account.accountId === deps.accountId) : allAccounts;
            let polledAny = false;
            let minPausedRemainingMs = Number.POSITIVE_INFINITY;
            for (const account of accounts) {
                if (stopRequested) return;
                // token 暂时失效（-14）的账号在暂停期内跳过轮询，到期自动恢复
                const pausedRemainingMs = deps.runtime.getSessionPausedRemainingMs(account.accountId);
                if (pausedRemainingMs > 0) {
                    minPausedRemainingMs = Math.min(minPausedRemainingMs, pausedRemainingMs);
                    continue;
                }
                polledAny = true;
                const timeoutMs = timeoutByAccountId[account.accountId] ?? 35_000;
                try {
                    const boundPeerUserId = deps.runtime.getBoundPeerUserIdForAccount(account.accountId);
                    const cursor = boundPeerUserId
                        ? await deps.store.getGetUpdatesBuf(boundPeerUserId)
                        : deps.runtime.getTransientGetUpdatesBuf(account.accountId);
                    if (getWechatContext().host.isShuttingDown()) break;
                    assertWechatCredentialsReady();
                    const response = await getUpdates({ baseUrl: account.baseUrl, token: account.token, getUpdatesBuf: cursor, timeoutMs, abortSignal });
                    // Do not advance the upstream cursor or acknowledge an unread batch while maintenance holds admission.
                    if (stopRequested) return;
                    if (getWechatContext().host.isShuttingDown()) break;
                    if (response.longpolling_timeout_ms && response.longpolling_timeout_ms > 0) timeoutByAccountId[account.accountId] = response.longpolling_timeout_ms;
                    // 对齐上游 monitor 的三分支：-14 暂停 → 其他业务码计入失败退避 → 正常才处理
                    const isApiError = (response.ret !== undefined && response.ret !== 0) || (response.errcode !== undefined && response.errcode !== 0);
                    if (isApiError) {
                        if (response.errcode === -14 || response.ret === -14) {
                            // 对齐上游 session-guard：-14 是 token 暂时失效而非永久过期，
                            // 暂停一小时后自动重试，不再销毁登录态（否则需要重新扫码）
                            deps.runtime.markSessionPaused(account.accountId, 'token stale (errcode -14), retry after cooldown');
                            continue;
                        }
                        // 错误响应的 msgs/get_updates_buf 一律不消费（上游保守语义），计入连续失败退避
                        consecutiveFailures += 1;
                        getWechatContext().log.warn(`[channel_wechat] getUpdates api error (account=${account.accountId}, ${consecutiveFailures}): ret=${response.ret} errcode=${response.errcode} errmsg=${response.errmsg ?? ''}`);
                        await sleepInterruptible(consecutiveFailures >= 3 ? 30_000 : 2000, abortSignal);
                        if (consecutiveFailures >= 3) consecutiveFailures = 0;
                        continue;
                    }
                    consecutiveFailures = 0;
                    let dispatched!: () => void;
                    let dispatchFailed!: (error: unknown) => void;
                    const dispatchDone = new Promise<void>((resolve, reject) => { dispatched = resolve; dispatchFailed = reject; });
                    void getWechatContext().host.runMaintenanceWork(async () => {
                        const pending: Promise<unknown>[] = [];
                        try {
                            // 上游守卫：空串 buf 不是新游标，写入会导致下一轮从零拉取、全量重放
                            if (response.get_updates_buf && response.get_updates_buf !== cursor) {
                                await deps.runtime.saveGetUpdatesBuf(account.accountId, response.get_updates_buf);
                            }
                            for (const rawMessage of response.msgs ?? []) {
                                if (stopRequested) return;
                                const dedupePeerUserId = deps.runtime.getBoundPeerUserIdForAccount(account.accountId) ?? rawMessage.from_user_id;
                                const dedupeKey = [rawMessage.message_id, rawMessage.seq, rawMessage.from_user_id, rawMessage.create_time_ms].filter((value) => value !== undefined && value !== null).join(':');
                                if (dedupeKey && dedupePeerUserId) {
                                    // 查重+记录合并为单一写链临界区：消除 check/remember 之间的竞态窗口，
                                    // remember 自带 slice(-100) 淘汰，无需额外 prune
                                    if (await deps.store.checkAndRememberProcessedMessage(dedupePeerUserId, dedupeKey)) {
                                        getWechatContext().log.info(`[channel_wechat] dedupe skip: peer=${dedupePeerUserId} key=${dedupeKey}`);
                                        continue;
                                    }
                                }
                                if (stopRequested) return;
                                // 仅当账号已绑定时才走异步 per-peer 队列派发；未绑定状态下仍同步 await，
                                // 防止跨 peer 并发抢绑与游标迁移竞态。
                                if (!deps.runtime.getBoundPeerUserIdForAccount(account.accountId)) {
                                    try {
                                        await handleRawInboundMessage({ loginAccountId: account.accountId, rawMessage });
                                    } catch (error) {
                                        getWechatContext().log.error(`[channel_wechat] inbound dispatch failed account=${account.accountId} peer=${rawMessage?.from_user_id ?? 'unknown'}: ${error instanceof Error ? error.message : String(error)}`);
                                    }
                                    continue;
                                }
                                // 按 peer 串行队列异步派发，避免长耗时 LLM 回合阻塞 getUpdates 长轮询；
                                // 键前缀 inbound: 与内部 weixin:<peer>:<agent> 隔离，杜绝重入死锁。
                                const peerQueueKey = `inbound:${account.accountId}:${rawMessage?.from_user_id ?? 'unknown'}`;
                                pending.push(enqueueBySessionKey(peerQueueKey, async () => {
                                    if (stopRequested) return;
                                    await handleRawInboundMessage({ loginAccountId: account.accountId, rawMessage });
                                }).catch((error) => {
                                    getWechatContext().log.error(`[channel_wechat] inbound dispatch failed account=${account.accountId} peer=${rawMessage?.from_user_id ?? 'unknown'}: ${error instanceof Error ? error.message : String(error)}`);
                                }));
                            }
                        } catch (error) {
                            dispatchFailed(error);
                        } finally {
                            // Future polls may continue, but maintenance cannot interrupt this admitted batch.
                            dispatched();
                            await Promise.allSettled(pending);
                        }
                    }).catch(dispatchFailed);
                    await dispatchDone;
                } catch (error) {
                    if (stopRequested) return;
                    if ((error as {code?: string})?.code === 'credential_maintenance') break;
                    // 对齐上游 monitor：失败必须留痕，连续失败后退避，避免以恒定 2s 频率打故障服务
                    consecutiveFailures += 1;
                    getWechatContext().log.warn(`[channel_wechat] getUpdates failed (account=${account.accountId}, ${consecutiveFailures}): ${error instanceof Error ? error.message : String(error)}`);
                    await sleepInterruptible(consecutiveFailures >= 3 ? 30_000 : 2000, abortSignal);
                    if (consecutiveFailures >= 3) consecutiveFailures = 0;
                }
            }
            // 全部账号都处于 -14 暂停期：睡到最近的暂停到期（封顶 30s），否则 while 会变成无 await 的紧循环
            if (!polledAny && !stopRequested) {
                await sleepInterruptible(Number.isFinite(minPausedRemainingMs) ? Math.min(minPausedRemainingMs, 30_000) : 30_000, abortSignal);
            }
        }
    };

    const handleRawInboundMessage = async ({ loginAccountId, rawMessage }: { loginAccountId: string; rawMessage: any }) => {
        const inboundTypes = Array.isArray(rawMessage?.item_list) ? rawMessage.item_list.map((item: any) => item?.type).join(',') : 'none';
        getWechatContext().log.info(`[channel_wechat] inbound: account=${loginAccountId} from=${rawMessage?.from_user_id} types=${inboundTypes}`);
        if (!rawMessage?.from_user_id || rawMessage?.group_id) return;
        // allowPeers 白名单（可选配置）：必须在 bindPeerIfNeeded 之前拦截，
        // 避免非白名单 peer 抢先绑定未绑定账号并触发专属 agent 创建（DoS）。
        const allowedPeers = deps.isPeerAllowed?.();
        if (allowedPeers && !allowedPeers.includes(rawMessage.from_user_id)) {
            getWechatContext().log.warn(`[channel_wechat] reject:peer_not_allowed account=${loginAccountId} peer=${rawMessage.from_user_id}`);
            return;
        }
        if (!(await bindPeerIfNeeded(loginAccountId, rawMessage.from_user_id))) return;
        // 入站 context_token 统一在此保存（此前仅文本/图片分支保存，voice/unknown 分支漏存）
        if (rawMessage.context_token) await deps.store.setLastSeenContextToken(rawMessage.from_user_id, rawMessage.context_token);
        // 入站消息平台身份（与轮询去重 dedupeKey 同源字段）：作为 durable requestId
        // 线穿到 prompt——崩溃重放/平台重投同一消息 admission 去重不双发
        const wechatRequestId = 'wechat:' + [rawMessage.message_id, rawMessage.seq, rawMessage.create_time_ms].filter((value) => value !== undefined && value !== null).join(':');
        const firstItem = rawMessage.item_list?.[0];
        if (!firstItem) return;
        if (firstItem.type === 1 && firstItem?.text_item?.text) {
            const quotePrefix = buildQuotePrefix(rawMessage);
            await handleDirectText({ loginAccountId, peerUserId: rawMessage.from_user_id, text: `${quotePrefix}${firstItem.text_item.text}`, replyContextToken: rawMessage.context_token, wechatRequestId });
            return;
        }
        if (firstItem.type === 2 && firstItem?.image_item?.media) {
            await handleDirectMedia({ loginAccountId, peerUserId: rawMessage.from_user_id, rawMessage, replyContextToken: rawMessage.context_token, wechatRequestId });
            return;
        }
        if (firstItem.type === 3) {
            // 上游 2.4.x：语音消息可能携带服务端转写文本（voice_item.text），可直接当文本处理
            const voiceText = typeof firstItem?.voice_item?.text === 'string' ? firstItem.voice_item.text.trim() : '';
            if (voiceText) {
                const quotePrefix = buildQuotePrefix(rawMessage);
                await handleDirectText({ loginAccountId, peerUserId: rawMessage.from_user_id, text: `${quotePrefix}${voiceText}`, replyContextToken: rawMessage.context_token, wechatRequestId });
                return;
            }
            await handleUnsupportedDirectMessage({ loginAccountId, peerUserId: rawMessage.from_user_id, kind: 'voice', replyContextToken: rawMessage.context_token });
            return;
        }
        await handleUnsupportedDirectMessage({ loginAccountId, peerUserId: rawMessage.from_user_id, kind: 'unknown', replyContextToken: rawMessage.context_token });
    };

    return {
        start() {
            if (runLoopPromise) return undefined;
            stopRequested = false;
            const runAbortController = new AbortController();
            currentRunLoopAbort = runAbortController;
            // 每次运行独立的回发终止信号（stop 后可重新 start）
            deliveryAbortController = new AbortController();
            runLoopPromise = runLoop(runAbortController.signal).finally(() => {
                runLoopPromise = null;
                currentRunLoopAbort = null;
            });
            return undefined;
        },
        async stop() {
            stopRequested = true;
            // 立即打断在途长轮询，不再等服务端超时（对齐上游 2.4.4）
            currentRunLoopAbort?.abort();
            await runLoopPromise;
            // 等待已派发的在途入站处理收口（排队的后续回调因 stopRequested 立即早退）
            await Promise.allSettled([...inflightBySessionKey.values()]);
            // 排队回发链：abort 唤醒全部在途等待（静默退出），等链收口后清理 Map
            deliveryAbortController?.abort();
            deliveryAbortController = null;
            await Promise.allSettled([...queuedDeliveryChains.values()]);
            queuedDeliveryChains.clear();
            lastDeliveredTurnFingerprint.clear();
        },
    };
}
