import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 回归测试：pi-durable 迁移后 assistant 文本事件形状变化导致的微信重复消息。
// - 首批文本随 message_start partial 落位、末批随 message_end entry 落位（不走 text_delta）
// - 重试/重放时 message_update 携带 {type:'message'} 整条替换（SSE 投影丢弃该 change）
// - 多轮 tool-call 产生多条 assistant 消息（流式拼接 = 全部消息，收尾对账只取最后一条）
// 只消费 SSE text_delta 的旧实现会拼出带洞文本 → 前缀对账失败 → 全文兜底重发（重复消息）。

const {
    getUpdatesMock,
    sendTextMock,
    promptMock,
    getMessagesMock,
    newSessionMock,
    observerRef,
} = vi.hoisted(() => ({
    getUpdatesMock: vi.fn(),
    sendTextMock: vi.fn(async () => undefined),
    promptMock: vi.fn(),
    getMessagesMock: vi.fn(),
    newSessionMock: vi.fn(async () => ({ id: 's1' })),
    observerRef: { current: null as null | ((event: any) => void) },
}));

vi.mock('@/extensions/channel-wechat/api.js', () => ({ getUpdates: getUpdatesMock }));
vi.mock('@/extensions/channel-wechat/commands.js', () => ({ parseChannelWechatCommand: vi.fn(() => ({ type: 'chat' })) }));
vi.mock('@/extensions/channel-wechat/message-map.js', () => ({
    buildChannelWechatSessionKey: vi.fn((peer: string, agent: string) => `${peer}:${agent}`),
    assertInboundMediaIsImage: vi.fn(),
    saveInboundMediaAsPromptImages: vi.fn(async () => []),
    buildQuotePrefix: vi.fn(() => ''),
    buildWechatAgentId: vi.fn(() => 'wx-a'),
}));

import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';
import { createChannelWechatMonitor } from '@/extensions/channel-wechat/monitor.js';
import { createStreamBuffer } from '@/extensions/channel-wechat/stream-buffer.js';

const extractMarkdownImageUrls = vi.fn(() => [] as string[]);
const resolveImageUrlToPath = vi.fn((u: string) => u);
const sessionImageDir = vi.fn((sid: string) => `/tmp/session/${sid}`);
const expandResourceText = vi.fn(async () => '模板 x');
const resolveResourceInvocation = vi.fn(async () => null as any);
const ResourceLayer = {
    instance: {
        getCommands: vi.fn(async () => []),
        getPromptTemplates: vi.fn(async () => []),
        getSkills: vi.fn(async () => []),
    },
};

const sessionOps = {
    newSession: newSessionMock,
    ensure: vi.fn(async () => liveSession),
    getSession: vi.fn(() => liveSession),
    prompt: promptMock,
    promptFromTemplate: vi.fn(),
    skill: vi.fn(),
    followUp: vi.fn(async () => ({ id: 'fu-entry', queueRev: 2 })),
    getMessages: getMessagesMock,
    appendCommandReceipt: vi.fn(),
    getSessionInfo: vi.fn(async () => ({ name: 'n' })),
    withSessionDocs: vi.fn(async () => undefined),
};

const assertReadyMock = vi.fn();
const isShuttingDownMock = vi.fn(() => false);
let activeMaintenanceWork = 0;
async function runMaintenanceWorkMock(job: () => unknown) {
    if (isShuttingDownMock()) throw Object.assign(Error('maintenance'), {code:'credential_maintenance'});
    activeMaintenanceWork++;
    try { return await job(); } finally { activeMaintenanceWork--; }
}
setWechatContext({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), agent: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, _kind: string) => sessionImageDir(sid),
    },
    agents: {
        has: vi.fn(() => false),
        getDisplayName: (id: string) => (id === 'wx-a' ? 'A' : id),
        getCommands: ResourceLayer.instance.getCommands,
        getSkills: ResourceLayer.instance.getSkills,
    },
    sessions: {
        new: async (agentId: string) => (await newSessionMock(agentId)).id,
        ensure: (...args: unknown[]) => sessionOps.ensure(...args),
        get: (...args: unknown[]) => sessionOps.getSession(...args),
        prompt: async (...args: unknown[]) => {
            await sessionOps.prompt(...args);
            return { sessionId: String(args[0]), submission: { type: 'input', status: 'done', id: 1, conversationId: 1, entry: 2, answer: 3 } };
        },
        promptFromTemplate: async (...args: unknown[]) => {
            await sessionOps.promptFromTemplate(...args);
            return { sessionId: String(args[0]), submission: { type: 'input', status: 'done', id: 1, conversationId: 1, entry: 2, answer: 3 } };
        },
        skill: async (...args: unknown[]) => {
            await sessionOps.skill(...args);
            return { sessionId: String(args[0]), submission: { type: 'input', status: 'done', id: 1, conversationId: 1, entry: 2, answer: 3 } };
        },
        followUp: (...args: unknown[]) => sessionOps.followUp(...args),
        messages: (...args: unknown[]) => sessionOps.getMessages(...args),
        appendCommandReceipt: (...args: unknown[]) => sessionOps.appendCommandReceipt(...args),
        info: (...args: unknown[]) => sessionOps.getSessionInfo(...args),
        getOrigin: vi.fn(async () => ({})),
        setOrigin: vi.fn(async () => undefined),
        updateMeta: vi.fn(async () => undefined),
        withSessionDocs: (...args: unknown[]) => sessionOps.withSessionDocs(...args),
        dispatchCommand: vi.fn(async () => ({ handled: false })),
        resolveResourceInvocation: (...args: unknown[]) => resolveResourceInvocation(...args),
        expandResource: (...args: unknown[]) => expandResourceText(...args),
        SessionBusyError: class SessionBusyError extends Error {
            constructor(msg = 'session is busy') {
                super(msg);
                this.name = 'SessionBusyError';
            }
        },
    },
    host: {
        credentials: { assertReady: assertReadyMock },
        isShuttingDown: isShuttingDownMock,
        runMaintenanceWork: runMaintenanceWorkMock,
        media: {
            extractMarkdownImageUrls: (...args: unknown[]) => extractMarkdownImageUrls(...args),
            resolveImageUrlToPath: (...args: unknown[]) => resolveImageUrlToPath(...args),
            maxImageBytes: 32 * 1024 * 1024,
            imageMimeFromPath: (p: string) => (p.endsWith('.png') ? 'image/png' : undefined),
        },
        contracts: {
            toolsForCapability: () => [],
        },
    },
} as any);

const FULL = '你好！有什么需要我帮忙的吗？写代码、查资料、整理文件，或者别的什么，直接说就行。';
const HEAD = '你好！有什么需';
const MID = '要我帮忙的吗？写代码、查资料、整理文件，或者别的什么，';

const liveSession = {
    observe(listener: (event: any) => void) {
        observerRef.current = listener;
        return () => { observerRef.current = null; };
    },
    setName: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    appendMessage: vi.fn(async () => undefined),
    snapshot: vi.fn(() => ({ busy: false })),
    waitForIdle: vi.fn(async () => undefined),
    waitForQueuedSubmission: vi.fn(() => new Promise(() => undefined)),
    sessionDocId: 'doc1',
};

function buildMonitor(overrides: Record<string, unknown> = {}) {
    return createChannelWechatMonitor({
        accountId: 'a1',
        store: {
            getPeerCurrentAgent: vi.fn(async () => 'wx-a'),
            getPeerAgentSession: vi.fn(async () => undefined),
            setPeerAgentSession: vi.fn(async () => undefined),
            clearPeerAgentSession: vi.fn(async () => undefined),
            getGetUpdatesBuf: vi.fn(async () => 'c0'),
            saveGetUpdatesBuf: vi.fn(async () => undefined),
            checkAndRememberProcessedMessage: vi.fn(async () => false),
            setLastSeenContextToken: vi.fn(async () => undefined),
            getLastSeenContextToken: vi.fn(async () => undefined),
        } as any,
        runtime: {
            getBoundPeerUserIdForAccount: vi.fn(() => 'p1'),
            getLoginAccount: vi.fn(() => ({ accountId: 'a1', token: 't', baseUrl: 'u' })),
            bindPeerLoginAccount: vi.fn(async () => undefined),
            setPeerCurrentAgent: vi.fn(async () => undefined),
            ensureWechatAgent: vi.fn(async () => 'wx-a'),
            listLoginAccounts: vi.fn(() => [{ accountId: 'a1', token: 't', baseUrl: 'u' }]),
            saveGetUpdatesBuf: vi.fn(async () => undefined),
            getSessionPausedRemainingMs: vi.fn(() => 0),
            markSessionPaused: vi.fn(),
            getTransientGetUpdatesBuf: vi.fn(() => undefined),
        } as any,
        sendText: sendTextMock,
        sendTyping: vi.fn(async () => undefined),
        sendMedia: vi.fn(async () => undefined),
        downloadInboundMedia: vi.fn(),
        listAllowedAgents: vi.fn(() => []),
        ...overrides,
    });
}

const rawMessage = {
    from_user_id: 'p1',
    context_token: 'ctx1',
    message_id: 'm1',
    seq: 1,
    create_time_ms: 1,
    item_list: [{ type: 1, text_item: { text: '你好呀' } }],
};

function setupInbound() {
    getUpdatesMock.mockImplementationOnce(async () => ({
        ret: 0,
        msgs: [rawMessage],
        get_updates_buf: 'c1',
    }));
    getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
        _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
}

const sentTexts = () => sendTextMock.mock.calls.map((call: any[]) => call[0].text);

describe('channel-wechat monitor pi-durable 流式组装', () => {
    let monitor: ReturnType<typeof buildMonitor>;

    it('does not consume a long poll response that arrives during maintenance', async () => {
        let complete!: (value: unknown) => void;
        getUpdatesMock.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        const saveCursor = vi.fn(async () => undefined);
        const store = {getGetUpdatesBuf: vi.fn(async () => 'c0'), checkAndRememberProcessedMessage: vi.fn(async () => false)};
        const runtime = {listLoginAccounts:()=>[{accountId:'a1',token:'t',baseUrl:'u'}],getBoundPeerUserIdForAccount:()=> 'p1',getSessionPausedRemainingMs:()=>0,saveGetUpdatesBuf:saveCursor};
        monitor = buildMonitor({store,runtime});
        try {
            monitor.start();
            await vi.waitFor(() => expect(complete).toBeDefined());
            isShuttingDownMock.mockReturnValue(true);
            complete({ret:0,msgs:[rawMessage],get_updates_buf:'next'});
            await new Promise(resolve => setTimeout(resolve, 30));
            expect(saveCursor).not.toHaveBeenCalled();
            expect(store.checkAndRememberProcessedMessage).not.toHaveBeenCalled();
            expect(getUpdatesMock).toHaveBeenCalledTimes(1);
            await monitor.stop();
        } finally { isShuttingDownMock.mockReturnValue(false); }
    });
    it('does not poll with hydrated credentials once the key becomes unavailable, and can stop', async () => {
        assertReadyMock.mockImplementation(() => { throw Error('synthetic key missing'); });
        monitor = buildMonitor();
        try {
            monitor.start();
            await vi.waitFor(() => expect(assertReadyMock).toHaveBeenCalled());
            expect(getUpdatesMock).not.toHaveBeenCalled();
            await expect(monitor.stop()).resolves.toBeUndefined();
        } finally { assertReadyMock.mockReset(); }
    });

    beforeEach(() => {
        vi.clearAllMocks();
        observerRef.current = null;
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '你好呀' },
            { role: 'assistant', content: [{ type: 'text', text: FULL }] },
        ]);
    });

    afterEach(async () => {
        await monitor?.stop?.().catch(() => undefined);
    });

    it('首批在 message_start、末批在 message_end：只发一条完整消息', async () => {
        promptMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: HEAD }] } });
            emit({ type: 'message_update', changes: [{ type: 'text_delta', contentIndex: 0, delta: MID }] });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: FULL }] }] } });
            emit({ type: 'run_end' });
        });
        monitor = buildMonitor();
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts().length).toBeGreaterThan(0), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(sentextsSafe()).toEqual([FULL]);
    });

    it('重试整条替换（换稿）：作废旧稿余量，只发新稿全文一条', async () => {
        const NEW = '重新生成的完整回复。逻辑完全正确，无可指摘。';
        promptMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '旧稿开头' }] } });
            emit({ type: 'message_update', changes: [{ type: 'text_delta', contentIndex: 0, delta: '旧稿中段' }] });
            emit({ type: 'message_update', changes: [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: NEW }] } }] });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: NEW }] }] } });
            emit({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '你好呀' },
            { role: 'assistant', content: [{ type: 'text', text: NEW }] },
        ]);
        monitor = buildMonitor();
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts().length).toBeGreaterThan(0), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(sentextsSafe()).toEqual([NEW]);
    });

    it('多 assistant 消息 run：流式拼接全文对账成功，不触发全文重发', async () => {
        const A = '先查一下资料。';
        const B = '这是最终答案：一切正常。';
        promptMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: A }] } });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: A }] }] } });
            emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
            emit({ type: 'message_update', changes: [{ type: 'text_delta', contentIndex: 0, delta: B }] });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: B }] }] } });
            emit({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '你好呀' },
            { role: 'assistant', content: [{ type: 'text', text: A }] },
            { role: 'assistant', content: [{ type: 'text', text: B }] },
        ]);
        monitor = buildMonitor();
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts().length).toBeGreaterThan(0), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(sentextsSafe()).toEqual([`${A}${B}`]);
    });
});

function sentextsSafe() {
    return sentTexts();
}

const resourceMsg = {
    ...rawMessage,
    message_id: 'rm1',
    seq: 2,
    create_time_ms: 2,
    item_list: [{ type: 1, text_item: { text: '/handoff x' } }],
};

function setupResourceInbound() {
    getUpdatesMock.mockImplementationOnce(async () => ({
        ret: 0,
        msgs: [resourceMsg],
        get_updates_buf: 'c2',
    }));
    getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
        _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
}

describe('channel-wechat monitor 资源命令 busy 入队提示', () => {
    let monitor: ReturnType<typeof buildMonitor>;

    beforeEach(() => {
        vi.clearAllMocks();
        observerRef.current = null;
    });

    afterEach(async () => {
        await monitor?.stop?.().catch(() => undefined);
    });

    it('busy 期资源命令入队 → 不提前 observe、不偷发上一轮文本，入队即刻只发排队提示（上一轮未结束前不读不发的消息）', async () => {
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        // 排队条目在测试窗口内始终未结算（上一轮仍在进行）：后台回发链静默等待
        const waitForQueuedSubmission = vi.fn(() => new Promise(() => undefined));
        const busySession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: true }), waitForQueuedSubmission } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(busySession);
        vi.mocked(sessionOps.getSession).mockReturnValue(busySession);
        vi.mocked(resolveResourceInvocation).mockResolvedValue({ kind: 'prompt_template', name: 'handoff', args: ['x'] });
        vi.mocked(ResourceLayer.instance.getPromptTemplates).mockResolvedValue([
            { name: 'handoff', description: '交接模板', content: '模板 $@' },
        ]);
        const fuMock = vi.mocked(sessionOps.followUp);
        // followUp 期间模拟上一轮正在流式输出：若 monitor 提前挂载了 observe，会偷听并重复外发上一轮文本
        fuMock.mockImplementation(async () => {
            observerRef.current?.({
                type: 'message_start',
                message: { role: 'assistant', content: [{ type: 'text', text: '上一轮正在输出的流式文本'.repeat(20) }] },
            });
            observerRef.current?.({ type: 'run_end' });
            return { id: '42', queueRev: 2 };
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '上一轮问题' },
            { role: 'assistant', content: [{ type: 'text', text: '上一轮旧回复' }] },
        ]);

        monitor = buildMonitor();
        setupResourceInbound();
        monitor.start();

        await vi.waitFor(() => expect(fuMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts()).toContain('⏳ 已加入队列，将在当前回复结束后执行'), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 150));

        // 绝不提前挂载 observe，绝不偷发上一轮流式输出，也不落入 getMessages 兜底重发旧回复
        expect(observeSpy).not.toHaveBeenCalled();
        expect(sentTexts()).toEqual(['⏳ 已加入队列，将在当前回复结束后执行']);
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(observerRef.current).toBeNull();
        // 排队条目已在后台回发链上按真实 entryId 追踪（结算前不读消息、不外发）
        expect(waitForQueuedSubmission).toHaveBeenCalledWith('42');
        // 复用 maybeHandleChatStyleCommand 阶段已解析的 session 与 dispatch，不重复解析资源命令
        expect(resolveResourceInvocation).toHaveBeenCalledTimes(1);
    });

    it('TOCTOU 竞态：snapshot().busy=true 但 followUp 返回 null（已即时驱动新一轮）→ 不挂 observe、不读 busy，经 waitForIdle + getMessages 回发新回复不吞消息', async () => {
        let isBusy = true;
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const NEW_REPLY = '竞态转 idle 后立即执行的新回复';
        let finishRun!: () => void;
        const runFinished = new Promise<void>((resolve) => { finishRun = resolve; });
        const waitForIdleMock = vi.fn(async () => {
            // 新一轮仍在跑：waitForIdle 挂起直到新轮结束（期间 observe 绝不能被挂载）
            await runFinished;
        });
        const racingSession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: isBusy }), waitForIdle: waitForIdleMock } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(racingSession);
        vi.mocked(sessionOps.getSession).mockReturnValue(racingSession);
        vi.mocked(resolveResourceInvocation).mockResolvedValue({ kind: 'prompt_template', name: 'handoff', args: ['x'] });
        const fuMock = vi.mocked(sessionOps.followUp);
        fuMock.mockImplementation(async () => {
            // followUp 调用期间未挂载 observe（不偷听上一轮）
            expect(observeSpy).not.toHaveBeenCalled();
            return null;
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '模板 x' },
            { role: 'assistant', content: [{ type: 'text', text: NEW_REPLY }] },
        ]);

        monitor = buildMonitor();
        setupResourceInbound();
        monitor.start();

        await vi.waitFor(() => expect(waitForIdleMock).toHaveBeenCalledTimes(1));
        // 新轮仍在跑：尚未对账、未外发、未挂 observe、不发排队提示
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(observeSpy).not.toHaveBeenCalled();
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(sentTexts()).toEqual([]);

        // 新轮结束 → waitForIdle settle → getMessages 对账全文回发恰好一次
        finishRun();
        await vi.waitFor(() => expect(sentTexts()).toContain(NEW_REPLY), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(observeSpy).not.toHaveBeenCalled();
        expect(getMessagesMock).toHaveBeenCalledTimes(1);
        expect(sentTexts()).toEqual([NEW_REPLY]);
        expect(sentTexts()).not.toContain('⏳ 已加入队列，将在当前回复结束后执行');
        expect(observerRef.current).toBeNull();
    });

    it('TOCTOU 竞态：waitForIdle 长期不 settle（无 run_end 的收尾）→ 等待有上界，超时后仍经 getMessages 回发，会话队列不永久卡死', async () => {
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const NEW_REPLY = '超时兜底回发的新回复';
        // waitForIdle 永不 settle：模拟手动压缩/会话关闭等不产生 run_end 的收尾
        const waitForIdleMock = vi.fn(() => new Promise<void>(() => undefined));
        const racingSession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: true }), waitForIdle: waitForIdleMock } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(racingSession);
        vi.mocked(sessionOps.getSession).mockReturnValue(racingSession);
        vi.mocked(resolveResourceInvocation).mockResolvedValue({ kind: 'prompt_template', name: 'handoff', args: ['x'] });
        vi.mocked(sessionOps.followUp).mockResolvedValue(null);
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '模板 x' },
            { role: 'assistant', content: [{ type: 'text', text: NEW_REPLY }] },
        ]);

        // 仅伪造 setTimeout/clearTimeout（上界计时器）；setInterval 保持真实供下方手动轮询
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pollUntil = async (predicate: () => boolean) => {
            for (let i = 0; i < 400 && !predicate(); i += 1) {
                await new Promise<void>((resolve) => {
                    const timer = setInterval(() => { clearInterval(timer); resolve(); }, 5);
                });
            }
            expect(predicate()).toBe(true);
        };
        try {
            monitor = buildMonitor();
            setupResourceInbound();
            monitor.start();

            await pollUntil(() => waitForIdleMock.mock.calls.length === 1);
            // 普通时间流逝（远小于上界）不提前对账
            await vi.advanceTimersByTimeAsync(60_000);
            await Promise.resolve();
            expect(getMessagesMock).not.toHaveBeenCalled();

            // 推进至上界（5 分钟）→ 等待收敛 → getMessages 回发
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            await pollUntil(() => sentTexts().includes(NEW_REPLY));

            expect(observeSpy).not.toHaveBeenCalled();
            expect(sentTexts()).toEqual([NEW_REPLY]);
            expect(sentTexts()).not.toContain('⏳ 已加入队列，将在当前回复结束后执行');
        } finally {
            vi.useRealTimers();
        }
    });

    it('TOCTOU 竞态：followUp 返回 null 且新轮已结束（snapshot().busy=false）→ 经 getMessages 兜底回发新回复不吞消息', async () => {
        let isBusy = true;
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const racingSession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: isBusy }) } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(racingSession);
        vi.mocked(sessionOps.getSession).mockReturnValue(racingSession);
        vi.mocked(resolveResourceInvocation).mockResolvedValue({ kind: 'prompt_template', name: 'handoff', args: ['x'] });
        const fuMock = vi.mocked(sessionOps.followUp);
        const NEW_REPLY = '快速完成的新回复（兜底回发）';
        fuMock.mockImplementation(async () => {
            // followUp 结束时新轮已经完成，busy 已回落为 false
            isBusy = false;
            return null;
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '模板 x' },
            { role: 'assistant', content: [{ type: 'text', text: NEW_REPLY }] },
        ]);

        monitor = buildMonitor();
        setupResourceInbound();
        monitor.start();

        await vi.waitFor(() => expect(fuMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts()).toContain(NEW_REPLY), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(observeSpy).not.toHaveBeenCalled();
        expect(sentTexts()).toEqual([NEW_REPLY]);
        expect(sentTexts()).not.toContain('⏳ 已加入队列，将在当前回复结束后执行');
    });

    it('idle 期资源命令 → 不发排队提示（直接驱动，回复可见）且不重复调用 ensure/dispatch', async () => {
        const idleSession = { ...liveSession, snapshot: () => ({ busy: false }) } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(idleSession);
        vi.mocked(sessionOps.getSession).mockReturnValue(idleSession);
        vi.mocked(resolveResourceInvocation).mockResolvedValue({ kind: 'prompt_template', name: 'handoff', args: ['x'] });
        const tplMock = vi.mocked(sessionOps.promptFromTemplate);
        tplMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] } });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: '回复' }] }] } });
            emit({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '/handoff x' },
            { role: 'assistant', content: [{ type: 'text', text: '回复' }] },
        ]);

        monitor = buildMonitor();
        setupResourceInbound();
        monitor.start();

        await vi.waitFor(() => expect(tplMock).toHaveBeenCalled());
        await vi.waitFor(() => expect(sentTexts()).toContain('回复'), { timeout: 3000 });
        expect(sentTexts()).not.toContain('⏳ 已加入队列，将在当前回复结束后执行');
        expect(resolveResourceInvocation).toHaveBeenCalledTimes(1);
    });

    it('busy 期普通文本：sendTyping 网络往返期间不挂 observe、不偷发无关回合的流式文本，prompt 抛 SessionBusyError 仅发失败提示', async () => {
        let isBusy = false;
        const UNRELATED = '无关回合正在输出的流式文本，绝不能被偷听外发。'.repeat(10);
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const busySession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: isBusy }) } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(busySession);
        vi.mocked(sessionOps.getSession).mockReturnValue(busySession);
        const typingMock = vi.fn(async () => {
            // typing 网络往返期间会话被另一路（如队列排水/其他客户端）启动了新回合并开始流式输出
            isBusy = true;
            await new Promise((resolve) => setTimeout(resolve, 20));
            observerRef.current?.({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: UNRELATED }] } });
            observerRef.current?.({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: UNRELATED }] }] } });
            observerRef.current?.({ type: 'run_end' });
        });
        // durable admission（whenBusy:"reject"）兜底：TOCTOU 残余由 prompt 自身抛错
        const busyError = new Error('session is busy');
        busyError.name = 'SessionBusyError';
        promptMock.mockRejectedValue(busyError);
        getMessagesMock.mockResolvedValue([]);

        monitor = buildMonitor({ sendTyping: typingMock });
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(sendTextMock).toHaveBeenCalled(), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 100));

        // typing 之后才采样 wasBusy → busy → 不挂 observe；无关回合文本一条都不外发
        expect(typingMock.mock.invocationCallOrder[0]).toBeLessThan(promptMock.mock.invocationCallOrder[0]);
        expect(observeSpy).not.toHaveBeenCalled();
        expect(observerRef.current).toBeNull();
        expect(sentTexts().some((text) => text.includes('无关回合'))).toBe(false);
        expect(sentTexts()).toEqual(['⚠️ 消息处理失败：session is busy']);
    });

    it('idle 期普通文本：sendTyping 之后同步段挂 observe 并立即驱动，流式回复正常外发', async () => {
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const idleSession = { ...liveSession, observe: observeSpy } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(idleSession);
        vi.mocked(sessionOps.getSession).mockReturnValue(idleSession);
        const typingMock = vi.fn(async () => undefined);
        promptMock.mockImplementation(async () => {
            // 驱动调用进入时 observe 必须已挂载（同步段内无 await 间隙，message_start 不丢）
            expect(observeSpy).toHaveBeenCalledTimes(1);
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: FULL }] } });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: FULL }] }] } });
            emit({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '你好呀' },
            { role: 'assistant', content: [{ type: 'text', text: FULL }] },
        ]);

        monitor = buildMonitor({ sendTyping: typingMock });
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(sentTexts().length).toBeGreaterThan(0), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(typingMock.mock.invocationCallOrder[0]).toBeLessThan(promptMock.mock.invocationCallOrder[0]);
        expect(observeSpy).toHaveBeenCalledTimes(1);
        expect(sentTexts()).toEqual([FULL]);
    });
});

describe('channel-wechat monitor 白名单前置、非阻塞轮询与 stream-buffer 解耦', () => {
    let monitor: ReturnType<typeof createChannelWechatMonitor> | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        observerRef.current = null;
    });

    afterEach(async () => {
        await monitor?.stop?.().catch(() => undefined);
    });

    it('allowPeers 在 bindPeerIfNeeded 之前拦截非白名单 peer（不创建 agent、不绑定账号）', async () => {
        const ensureWechatAgent = vi.fn(async () => 'wx-bad');
        const bindPeerLoginAccount = vi.fn(async () => undefined);
        monitor = createChannelWechatMonitor({
            accountId: 'a1',
            isPeerAllowed: () => ['allowed@im.wechat'],
            store: {
                getPeerCurrentAgent: vi.fn(async () => undefined),
                getPeerAgentSession: vi.fn(async () => undefined),
                setPeerAgentSession: vi.fn(async () => undefined),
                clearPeerAgentSession: vi.fn(async () => undefined),
                getGetUpdatesBuf: vi.fn(async () => 'c0'),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                checkAndRememberProcessedMessage: vi.fn(async () => false),
                setLastSeenContextToken: vi.fn(async () => undefined),
                getLastSeenContextToken: vi.fn(async () => undefined),
            } as any,
            runtime: {
                getBoundPeerUserIdForAccount: vi.fn(() => undefined),
                getLoginAccount: vi.fn(() => ({ accountId: 'a1', token: 't', baseUrl: 'u' })),
                bindPeerLoginAccount,
                setPeerCurrentAgent: vi.fn(async () => undefined),
                ensureWechatAgent,
                listLoginAccounts: vi.fn(() => [{ accountId: 'a1', token: 't', baseUrl: 'u' }]),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                getSessionPausedRemainingMs: vi.fn(() => 0),
                markSessionPaused: vi.fn(),
                getTransientGetUpdatesBuf: vi.fn(() => undefined),
            } as any,
            sendText: sendTextMock,
            sendTyping: vi.fn(async () => undefined),
            sendMedia: vi.fn(async () => undefined),
            downloadInboundMedia: vi.fn(),
            listAllowedAgents: vi.fn(() => []),
        });

        getUpdatesMock.mockImplementationOnce(async () => ({
            ret: 0,
            msgs: [{ ...rawMessage, from_user_id: 'intruder@im.wechat' }],
            get_updates_buf: 'c1',
        }));
        getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
            _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }));

        monitor.start();
        await vi.waitFor(() => expect(getUpdatesMock).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(ensureWechatAgent).not.toHaveBeenCalled();
        expect(bindPeerLoginAccount).not.toHaveBeenCalled();
        expect(promptMock).not.toHaveBeenCalled();
    });

    it('getUpdates 长轮询不被慢消息处理阻塞，立即进入下一轮拉取', async () => {
        let releasePrompt!: () => void;
        const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
        promptMock.mockImplementation(async () => {
            await promptGate;
            observerRef.current?.({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([]);

        monitor = buildMonitor();
        setupInbound();
        monitor.start();

        // prompt 仍在挂起中，但 getUpdates 已非阻塞发起第二次长轮询
        await vi.waitFor(() => expect(promptMock).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(getUpdatesMock).toHaveBeenCalledTimes(2));

        releasePrompt();
    });

    it('createStreamBuffer：onFlush 失败不毒化 flushChain，idleTimer 失败不触发 UnhandledRejection', async () => {
        let calls = 0;
        const flushed: string[] = [];
        const sb = createStreamBuffer({
            minChars: 10,
            idleMs: 20,
            idleMinChars: 2,
            onFlush: async (text) => {
                calls += 1;
                if (calls <= 2) throw new Error(`send fail #${calls}`);
                flushed.push(text);
            },
        });

        // 1) idleTimer 触发失败：不抛 UnhandledRejection，不毒化后续 push/finish
        await sb.push('你好。');
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(calls).toBe(1);

        // 2) push 触发失败：错误传给调用方，但不毒化 flushChain（硬断句落于 minChars 之内触发立即流式 flush）
        await expect(sb.push('这是一段句子。还有更多字符')).rejects.toThrow('send fail #2');

        // 3) 后续 push + finish 正常恢复发送
        await sb.push('恢复成功！');
        await sb.finish();
        expect(flushed).toEqual(['还有更多字符恢复成功！']);

        // 4) cancel 在历史错误后仍能干净 resolve
        await expect(sb.cancel()).resolves.toBeUndefined();
    });

    it('未绑定账号串行处理入站消息：防止跨 peer 并发抢绑', async () => {
        let boundPeer: string | undefined;
        let releaseBind!: () => void;
        const bindGate = new Promise<void>((resolve) => { releaseBind = resolve; });
        const bindCalls: string[] = [];
        const promptedPeers: string[] = [];

        const bindPeerLoginAccount = vi.fn(async (peerUserId: string) => {
            bindCalls.push(peerUserId);
            await bindGate;
            boundPeer = peerUserId;
        });

        promptMock.mockImplementation(async (_sid: string, text: string) => {
            promptedPeers.push(text);
            observerRef.current?.({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([]);

        monitor = createChannelWechatMonitor({
            accountId: 'a1',
            store: {
                getPeerCurrentAgent: vi.fn(async () => 'wx-a'),
                getPeerAgentSession: vi.fn(async () => undefined),
                setPeerAgentSession: vi.fn(async () => undefined),
                clearPeerAgentSession: vi.fn(async () => undefined),
                getGetUpdatesBuf: vi.fn(async () => 'c0'),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                checkAndRememberProcessedMessage: vi.fn(async () => false),
                setLastSeenContextToken: vi.fn(async () => undefined),
                getLastSeenContextToken: vi.fn(async () => undefined),
            } as any,
            runtime: {
                getBoundPeerUserIdForAccount: vi.fn(() => boundPeer),
                getLoginAccount: vi.fn(() => ({ accountId: 'a1', token: 't', baseUrl: 'u' })),
                bindPeerLoginAccount,
                setPeerCurrentAgent: vi.fn(async () => undefined),
                ensureWechatAgent: vi.fn(async () => 'wx-a'),
                listLoginAccounts: vi.fn(() => [{ accountId: 'a1', token: 't', baseUrl: 'u' }]),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                getSessionPausedRemainingMs: vi.fn(() => 0),
                markSessionPaused: vi.fn(),
                getTransientGetUpdatesBuf: vi.fn(() => undefined),
            } as any,
            sendText: sendTextMock,
            sendTyping: vi.fn(async () => undefined),
            sendMedia: vi.fn(async () => undefined),
            downloadInboundMedia: vi.fn(),
            listAllowedAgents: vi.fn(() => []),
        });

        getUpdatesMock.mockImplementationOnce(async () => ({
            ret: 0,
            msgs: [
                { ...rawMessage, from_user_id: 'peer-a', message_id: 'ma', seq: 1, item_list: [{ type: 1, text_item: { text: 'from-a' } }] },
                { ...rawMessage, from_user_id: 'peer-b', message_id: 'mb', seq: 2, item_list: [{ type: 1, text_item: { text: 'from-b' } }] },
            ],
            get_updates_buf: 'c1',
        }));
        getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
            _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }));

        monitor.start();
        await vi.waitFor(() => expect(bindCalls).toEqual(['peer-a']));
        expect(activeMaintenanceWork).toBe(1);
        // peer-a 仍在 bindPeerLoginAccount 期间，peer-b 必须等待，绝不并发抢绑
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(bindCalls).toEqual(['peer-a']);
        expect(getUpdatesMock).toHaveBeenCalledTimes(1);

        releaseBind();
        await vi.waitFor(() => expect(getUpdatesMock).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(promptedPeers).toEqual(['from-a']));
        await vi.waitFor(() => expect(activeMaintenanceWork).toBe(0));
        // peer-b 在 peer-a 绑定完成后作为 foreign peer 被拒，不再绑定也不触发 prompt
        expect(bindCalls).toEqual(['peer-a']);
        expect(promptedPeers).toEqual(['from-a']);
    });

    it('holds maintenance admission while accepted bound handlers settle, without blocking further polling', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => {release=resolve;});
        const texts:string[] = [];
        promptMock.mockImplementation(async (_sid:string,text:string) => {
            texts.push(text);
            if (text === 'first') await gate;
            observerRef.current?.({type:'run_end'});
        });
        getMessagesMock.mockResolvedValue([]);
        monitor = buildMonitor();
        getUpdatesMock.mockImplementationOnce(async()=>({ret:0,msgs:[
            {...rawMessage,message_id:'a',seq:1,item_list:[{type:1,text_item:{text:'first'}}]},
            {...rawMessage,message_id:'b',seq:2,item_list:[{type:1,text_item:{text:'second'}}]}
        ],get_updates_buf:'c1'}));
        getUpdatesMock.mockImplementation(input=>new Promise((_resolve,reject)=>input?.abortSignal?.addEventListener('abort',()=>reject(Error('aborted')),{once:true})));
        monitor.start();
        try {
            await vi.waitFor(()=>expect(texts).toEqual(['first']));
            await vi.waitFor(()=>expect(getUpdatesMock).toHaveBeenCalledTimes(2));
            expect(activeMaintenanceWork).toBe(1);
            release();
            await vi.waitFor(()=>expect(texts).toEqual(['first','second']));
            await vi.waitFor(()=>expect(activeMaintenanceWork).toBe(0));
        } finally { release(); await monitor.stop(); }
    });

    it('stop() 排空在途 inbound 队列并跳过已排队但未执行的回调', async () => {
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
        const promptedTexts: string[] = [];

        promptMock.mockImplementation(async (_sid: string, text: string) => {
            promptedTexts.push(text);
            if (text === 'msg-1') await firstGate;
            observerRef.current?.({ type: 'run_end' });
        });
        getMessagesMock.mockResolvedValue([]);

        monitor = buildMonitor();
        getUpdatesMock.mockImplementationOnce(async () => ({
            ret: 0,
            msgs: [
                { ...rawMessage, message_id: 'm1', seq: 1, item_list: [{ type: 1, text_item: { text: 'msg-1' } }] },
                { ...rawMessage, message_id: 'm2', seq: 2, item_list: [{ type: 1, text_item: { text: 'msg-2' } }] },
            ],
            get_updates_buf: 'c1',
        }));
        getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
            _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }));

        monitor.start();
        await vi.waitFor(() => expect(promptedTexts).toEqual(['msg-1']));
        await vi.waitFor(() => expect(getUpdatesMock).toHaveBeenCalledTimes(2));

        let stopped = false;
        const stopPromise = monitor.stop().then(() => { stopped = true; });
        await new Promise((resolve) => setTimeout(resolve, 40));
        // 在途 msg-1 尚未完成，stop() 尚未返回
        expect(stopped).toBe(false);

        // 放行 msg-1 → msg-1 收口 → 排队的 msg-2 命中 stopRequested 早退 → stop() 干净返回
        releaseFirst();
        await stopPromise;
        expect(stopped).toBe(true);
        expect(promptedTexts).toEqual(['msg-1']);
    });
});

describe('channel-wechat monitor ensureLiveSession 绑定保护（F-05）', () => {
    let monitor: ReturnType<typeof createChannelWechatMonitor> | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        observerRef.current = null;
        vi.mocked(sessionOps.ensure).mockResolvedValue(liveSession as any);
        vi.mocked(sessionOps.getSession).mockReturnValue(liveSession as any);
        vi.mocked(sessionOps.getSessionInfo).mockResolvedValue({ name: 'n' } as any);
        liveSession.setName.mockResolvedValue(undefined);
        newSessionMock.mockResolvedValue({ id: 'wx-a-99' });
        getMessagesMock.mockResolvedValue([
            { role: 'user', content: '你好呀' },
            { role: 'assistant', content: [{ type: 'text', text: '恢复成功' }] },
        ]);
    });

    afterEach(async () => {
        await monitor?.stop?.().catch(() => undefined);
    });

    function buildBoundMonitor() {
        const clearPeerAgentSession = vi.fn(async () => undefined);
        const setPeerAgentSession = vi.fn(async () => undefined);
        const m = createChannelWechatMonitor({
            accountId: 'a1',
            store: {
                getPeerCurrentAgent: vi.fn(async () => 'wx-a'),
                getPeerAgentSession: vi.fn(async () => 'wx-a-1'),
                setPeerAgentSession,
                clearPeerAgentSession,
                getGetUpdatesBuf: vi.fn(async () => 'c0'),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                checkAndRememberProcessedMessage: vi.fn(async () => false),
                setLastSeenContextToken: vi.fn(async () => undefined),
                getLastSeenContextToken: vi.fn(async () => undefined),
            } as any,
            runtime: {
                getBoundPeerUserIdForAccount: vi.fn(() => 'p1'),
                getLoginAccount: vi.fn(() => ({ accountId: 'a1', token: 't', baseUrl: 'u' })),
                bindPeerLoginAccount: vi.fn(async () => undefined),
                setPeerCurrentAgent: vi.fn(async () => undefined),
                ensureWechatAgent: vi.fn(async () => 'wx-a'),
                listLoginAccounts: vi.fn(() => [{ accountId: 'a1', token: 't', baseUrl: 'u' }]),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                getSessionPausedRemainingMs: vi.fn(() => 0),
                markSessionPaused: vi.fn(),
                getTransientGetUpdatesBuf: vi.fn(() => undefined),
            } as any,
            sendText: sendTextMock,
            sendTyping: vi.fn(async () => undefined),
            sendMedia: vi.fn(async () => undefined),
            downloadInboundMedia: vi.fn(),
            listAllowedAgents: vi.fn(() => []),
        });
        return { monitor: m, clearPeerAgentSession, setPeerAgentSession };
    }

    it('sessionOps.ensure 抛出明确 NotFound 时才清空旧绑定并新建会话', async () => {
        vi.mocked(sessionOps.ensure)
            .mockRejectedValueOnce(new Error('Session "wx-a-1" not found in durable storage'))
            .mockResolvedValue(liveSession as any);
        promptMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '恢复成功' }] } });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: '恢复成功' }] }] } });
            emit({ type: 'run_end' });
        });

        const built = buildBoundMonitor();
        monitor = built.monitor;
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalledWith('wx-a-99', '你好呀', { images: undefined, requestId: expect.any(String) }));
        expect(built.clearPeerAgentSession).toHaveBeenCalledWith('p1', 'wx-a');
        expect(newSessionMock).toHaveBeenCalledWith('wx-a');
        expect(built.setPeerAgentSession).toHaveBeenCalledWith('p1', 'wx-a', 'wx-a-99');
    });

    it('回归：损坏的含换行符 sessionId 抛 NotFound 时仍命中 isSessionNotFoundError 并清空重建会话', async () => {
        vi.mocked(sessionOps.ensure)
            .mockRejectedValueOnce(new Error('Session "wx-a-1\nline2" not found: invalid session id encoding'))
            .mockResolvedValue(liveSession as any);
        promptMock.mockImplementation(async () => {
            const emit = observerRef.current!;
            emit({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '多行ID恢复成功' }] } });
            emit({ type: 'message_end', entry: { model: [{ role: 'assistant', content: [{ type: 'text', text: '多行ID恢复成功' }] }] } });
            emit({ type: 'run_end' });
        });

        const built = buildBoundMonitor();
        monitor = built.monitor;
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(promptMock).toHaveBeenCalledWith('wx-a-99', '你好呀', { images: undefined, requestId: expect.any(String) }));
        expect(built.clearPeerAgentSession).toHaveBeenCalledWith('p1', 'wx-a');
        expect(newSessionMock).toHaveBeenCalledWith('wx-a');
        expect(built.setPeerAgentSession).toHaveBeenCalledWith('p1', 'wx-a', 'wx-a-99');
    });

    it('sessionOps.ensure 抛出一般 I/O 或锁错误时保留绑定不清空、不新建会话', async () => {
        vi.mocked(sessionOps.ensure).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

        const built = buildBoundMonitor();
        monitor = built.monitor;
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(sendTextMock).toHaveBeenCalled(), { timeout: 3000 });
        expect(built.clearPeerAgentSession).not.toHaveBeenCalled();
        expect(newSessionMock).not.toHaveBeenCalled();
        expect(built.setPeerAgentSession).not.toHaveBeenCalled();
        expect(promptMock).not.toHaveBeenCalled();
        expect(sentTexts()[0]).toContain('SQLITE_BUSY');
    });

    it('ensureChannelWechatSessionMetadata（如 setName）失败时保留绑定不清空、不新建会话', async () => {
        vi.mocked(sessionOps.getSessionInfo).mockResolvedValueOnce({ name: '' } as any);
        liveSession.setName.mockRejectedValueOnce(new Error('metadata write failed'));

        const built = buildBoundMonitor();
        monitor = built.monitor;
        setupInbound();
        monitor.start();

        await vi.waitFor(() => expect(sendTextMock).toHaveBeenCalled(), { timeout: 3000 });
        expect(built.clearPeerAgentSession).not.toHaveBeenCalled();
        expect(newSessionMock).not.toHaveBeenCalled();
        expect(built.setPeerAgentSession).not.toHaveBeenCalled();
        expect(promptMock).not.toHaveBeenCalled();
        expect(sentTexts()[0]).toContain('metadata write failed');
    });
});

describe('channel-wechat monitor busy 期排队资源命令的后台回发闭环（waitForQueuedSubmission）', () => {
    const HINT = '⏳ 已加入队列，将在当前回复结束后执行';
    let monitor: ReturnType<typeof createChannelWechatMonitor> | undefined;
    let finishWait: (outcome: { status: string }) => void;
    const waitForQueuedSubmission = vi.fn(() => new Promise<{ status: string }>((resolve) => { finishWait = resolve; }));
    const sendMediaMock = vi.fn(async () => undefined);

    function resourceMessage(text: string, seq: number) {
        return { ...rawMessage, message_id: `rm-${seq}`, seq, create_time_ms: seq, item_list: [{ type: 1, text_item: { text } }] };
    }

    /** 入站若干条资源命令（逐条长轮询返回）。 */
    function setupResourceInboundBatch(messages: any[]) {
        messages.forEach((message, index) => {
            getUpdatesMock.mockImplementationOnce(async () => ({ ret: 0, msgs: [message], get_updates_buf: `c${index + 2}` }));
        });
        getUpdatesMock.mockImplementation((_input: any) => new Promise((_resolve, reject) => {
            _input?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }));
    }

    /** busy 会话：不挂 observe；waitForQueuedSubmission 由各用例驱动结算。 */
    function buildQueuedMonitor({ boundSessionId, getMessages }: { boundSessionId: () => string; getMessages: () => any[] }) {
        const observeSpy = vi.fn((listener: (event: any) => void) => liveSession.observe(listener));
        const busySession = { ...liveSession, observe: observeSpy, snapshot: () => ({ busy: true }), waitForQueuedSubmission } as any;
        vi.mocked(sessionOps.ensure).mockResolvedValue(busySession);
        vi.mocked(sessionOps.getSession).mockReturnValue(busySession);
        getMessagesMock.mockImplementation(async () => getMessages());
        const m = createChannelWechatMonitor({
            accountId: 'a1',
            store: {
                getPeerCurrentAgent: vi.fn(async () => 'wx-a'),
                getPeerAgentSession: vi.fn(async () => boundSessionId()),
                setPeerAgentSession: vi.fn(async () => undefined),
                clearPeerAgentSession: vi.fn(async () => undefined),
                getGetUpdatesBuf: vi.fn(async () => 'c0'),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                checkAndRememberProcessedMessage: vi.fn(async () => false),
                setLastSeenContextToken: vi.fn(async () => undefined),
                getLastSeenContextToken: vi.fn(async () => undefined),
            } as any,
            runtime: {
                getBoundPeerUserIdForAccount: vi.fn(() => 'p1'),
                getLoginAccount: vi.fn(() => ({ accountId: 'a1', token: 't', baseUrl: 'u' })),
                bindPeerLoginAccount: vi.fn(async () => undefined),
                setPeerCurrentAgent: vi.fn(async () => undefined),
                ensureWechatAgent: vi.fn(async () => 'wx-a'),
                listLoginAccounts: vi.fn(() => [{ accountId: 'a1', token: 't', baseUrl: 'u' }]),
                saveGetUpdatesBuf: vi.fn(async () => undefined),
                getSessionPausedRemainingMs: vi.fn(() => 0),
                markSessionPaused: vi.fn(),
                getTransientGetUpdatesBuf: vi.fn(() => undefined),
            } as any,
            sendText: sendTextMock,
            sendTyping: vi.fn(async () => undefined),
            sendMedia: sendMediaMock,
            downloadInboundMedia: vi.fn(),
            listAllowedAgents: vi.fn(() => []),
        });
        return { monitor: m, observeSpy };
    }

    const settle = async (ms = 80) => { await new Promise((resolve) => setTimeout(resolve, ms)); };

    beforeEach(() => {
        vi.clearAllMocks();
        observerRef.current = null;
        waitForQueuedSubmission.mockImplementation(() => new Promise<{ status: string }>((resolve) => { finishWait = resolve; }));
        vi.mocked(sessionOps.followUp).mockResolvedValue({ id: 'fu-1', queueRev: 2 });
        // /skill:<name> → resource(skill)；展开文本按技能名区分，供回发时定位各自的 user 消息
        vi.mocked(resolveResourceInvocation).mockImplementation(async (_agentId: string, text: string) =>
            (text.trim().startsWith('/skill:') ? { kind: 'skill', name: text.trim().slice(7) } as any : null));
        vi.mocked(expandResourceText).mockImplementation(async (_agentId: string, input: unknown) => {
            if (typeof input === 'string' && input.trim().startsWith('/skill:')) {
                return `<skill>${input.trim().slice(7)}</skill> 按技能执行`;
            }
            const inv = input as { kind?: string; name?: string } | null;
            return inv?.kind === 'skill' ? `<skill>${inv.name}</skill> 按技能执行` : '模板 x';
        });
    });

    afterEach(async () => {
        await monitor?.stop?.().catch(() => undefined);
    });

    it('① 入队即发排队提示；waitForQueuedSubmission 结算 done 后自动把回复与生成图发回微信', async () => {
        const imgDir = mkdtempSync(join(tmpdir(), 'wx-queued-img-'));
        const imgPath = join(imgDir, 'a.png');
        writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        // 图片 URL 走 /assets 形态（正文剔除已发图 Markdown 的正则只认该前缀），落盘路径映射到临时目录
        const imgUrl = '/assets/s1/a.png';
        vi.mocked(sessionImageDir).mockReturnValue(imgDir);
        vi.mocked(resolveImageUrlToPath).mockImplementation((url: string) => join(imgDir, url.slice(url.lastIndexOf('/') + 1)));
        vi.mocked(extractMarkdownImageUrls).mockReturnValue([imgUrl]);
        const built = buildQueuedMonitor({ boundSessionId: () => 's1', getMessages: () => [
            { role: 'user', content: '<skill>review</skill> 按技能执行' },
            { role: 'assistant', content: [{ type: 'text', text: `审查完成，见图：![图](${imgUrl})` }] },
        ] });
        monitor = built.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 2)]);
        monitor.start();

        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-1'), { timeout: 3000 });
        await vi.waitFor(() => expect(sentTexts()).toContain(HINT), { timeout: 3000 });
        // 结算前：不读消息、不外发、不挂 observe
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(sendMediaMock).not.toHaveBeenCalled();
        expect(built.observeSpy).not.toHaveBeenCalled();

        finishWait({ status: 'done' });
        await vi.waitFor(() => expect(sendMediaMock).toHaveBeenCalledWith(expect.objectContaining({ loginAccountId: 'a1', peerUserId: 'p1', filePath: imgPath, contextToken: 'ctx1' })), { timeout: 3000 });
        await vi.waitFor(() => expect(sentTexts()).toContain('审查完成，见图：'), { timeout: 3000 });
        // 已发图的 Markdown 从正文剔除；全程只有「排队提示 + 回复」两条文本
        expect(sentTexts()).toEqual([HINT, '审查完成，见图：']);
        expect(built.observeSpy).not.toHaveBeenCalled();
        rmSync(imgDir, { recursive: true, force: true });
    });

    it('② waitForQueuedSubmission 返 aborted（如 /stop）或用户已切会话 → 静默退出，不误发', async () => {
        const bound = { sessionId: 's1' };
        const built = buildQueuedMonitor({ boundSessionId: () => bound.sessionId, getMessages: () => [
            { role: 'user', content: '<skill>review</skill> 按技能执行' },
            { role: 'assistant', content: [{ type: 'text', text: '不该发出的回复' }] },
        ] });
        monitor = built.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 2)]);
        monitor.start();
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-1'), { timeout: 3000 });
        await vi.waitFor(() => expect(sentTexts()).toContain(HINT), { timeout: 3000 });

        finishWait({ status: 'aborted' });
        await settle();
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(sentTexts()).toEqual([HINT]);

        // 入队时绑定在本会话；结算前用户已 /new、/fork 切走（peer 绑定 ≠ 本会话）→ 不把旧会话结果发错地方
        monitor = undefined;
        await built.monitor.stop();
        bound.sessionId = 's1';
        const switched = buildQueuedMonitor({ boundSessionId: () => bound.sessionId, getMessages: () => [
            { role: 'user', content: '<skill>review</skill> 按技能执行' },
            { role: 'assistant', content: [{ type: 'text', text: '旧会话的回复' }] },
        ] });
        monitor = switched.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 3)]);
        monitor.start();
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledTimes(2), { timeout: 3000 });
        bound.sessionId = 's-other';
        finishWait({ status: 'done' });
        await settle();
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(sentTexts().filter((text) => text !== HINT)).toEqual([]);
    });

    it('③ 两条排队命令被 final boundary 合并同一轮 → 只回发一次，绝不重复发两遍', async () => {
        vi.mocked(sessionOps.followUp)
            .mockResolvedValueOnce({ id: 'fu-1', queueRev: 2 })
            .mockResolvedValueOnce({ id: 'fu-2', queueRev: 3 });
        const built = buildQueuedMonitor({ boundSessionId: () => 's1', getMessages: () => [
            { role: 'user', content: '<skill>review</skill> 按技能执行' },
            { role: 'user', content: '<skill>lint</skill> 按技能执行' },
            { role: 'assistant', content: [{ type: 'text', text: '合并轮的统一回复' }] },
        ] });
        monitor = built.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 2), resourceMessage('/skill:lint', 3)]);
        monitor.start();
        await vi.waitFor(() => expect(sentTexts().filter((text) => text === HINT)).toHaveLength(2), { timeout: 3000 });
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-1'), { timeout: 3000 });

        // 同一 run 结束：第一个 waiter 结算 → 回发；后台链串行，第二个 waiter 随后对已结算条目立即
        // 结算，看到同轮指纹自动跳过——绝不重复发两遍
        finishWait({ status: 'done' });
        await vi.waitFor(() => expect(sentTexts()).toContain('合并轮的统一回复'), { timeout: 3000 });
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-2'), { timeout: 3000 });
        finishWait({ status: 'done' });
        await settle(120);
        expect(waitForQueuedSubmission).toHaveBeenCalledTimes(2);
        expect(sentTexts().filter((text) => text === '合并轮的统一回复')).toHaveLength(1);
        expect(sentTexts()).toEqual([HINT, HINT, '合并轮的统一回复']);
    });

    it('④ 后一条排队命令紧接着启动：前一条仍能准确截取自己那一轮回复（不截到下一轮、不漏发）', async () => {
        vi.mocked(sessionOps.followUp)
            .mockResolvedValueOnce({ id: 'fu-1', queueRev: 2 })
            .mockResolvedValueOnce({ id: 'fu-2', queueRev: 3 });
        // 第一条结算时，第二条已启动（末条 user 已是下一轮）；第二条结算后才有 reply B
        const state = { replyB: false };
        const built = buildQueuedMonitor({ boundSessionId: () => 's1', getMessages: () => [
            { role: 'user', content: '<skill>review</skill> 按技能执行' },
            { role: 'assistant', content: [{ type: 'text', text: 'reply A' }] },
            { role: 'user', content: '<skill>lint</skill> 按技能执行' },
            ...(state.replyB ? [{ role: 'assistant', content: [{ type: 'text', text: 'reply B' }] }] : []),
        ] });
        monitor = built.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 2), resourceMessage('/skill:lint', 3)]);
        monitor.start();
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-1'), { timeout: 3000 });

        finishWait({ status: 'done' });
        await vi.waitFor(() => expect(sentTexts()).toContain('reply A'), { timeout: 3000 });
        // 常规 getCurrentTurnMessages 会截到 [user lint]（无回复 → 静默）；按展开文本定位才拿到 reply A
        expect(sentTexts()).toEqual([HINT, HINT, 'reply A']);

        // 第二条随后启动并结束（此时消息末尾是 reply B）
        state.replyB = true;
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-2'), { timeout: 3000 });
        finishWait({ status: 'done' });
        await vi.waitFor(() => expect(sentTexts()).toContain('reply B'), { timeout: 3000 });
        expect(sentTexts()).toEqual([HINT, HINT, 'reply A', 'reply B']);
    });

    it('stop() 中止在途回发等待并清理链：不产生未处理拒绝，stop 干净返回', async () => {
        const built = buildQueuedMonitor({ boundSessionId: () => 's1', getMessages: () => [] });
        monitor = built.monitor;
        setupResourceInboundBatch([resourceMessage('/skill:review', 2)]);
        monitor.start();
        await vi.waitFor(() => expect(waitForQueuedSubmission).toHaveBeenCalledWith('fu-1'), { timeout: 3000 });
        await monitor.stop();
        monitor = undefined;
        // 等待已被 abort 唤醒并静默退出：迟到的结算绝不读消息、绝不外发
        finishWait({ status: 'done' });
        await settle(50);
        expect(getMessagesMock).not.toHaveBeenCalled();
        expect(sentTexts()).toEqual([HINT]);
    });
});
