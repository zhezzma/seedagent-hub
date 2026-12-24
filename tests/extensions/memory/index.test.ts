/**
 * index.test.ts — 唯一记忆扩展（src/extensions/memory）的冻结快照、工具、生命周期与引擎对接测试。
 */
import { initMemoryTestContext } from "./setup-ctx.js";
const _memInfo = vi.fn();
const _memCtx = initMemoryTestContext({
    log: { info: _memInfo, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), agent: vi.fn(), task: vi.fn() },
    sessions: {
        readAgentId: async (read: { snapshot?: (token: unknown) => Promise<unknown> }) => {
            const id = await read?.snapshot?.(SeedAgentIdentity) as { agentId?: string } | undefined;
            return id?.agentId;
        },
        resolveSessionScopeId: async (read: { snapshot?: (token: unknown) => Promise<unknown> }, cid: unknown) => {
            const meta = await read?.snapshot?.(SeedMeta) as { ownerSessionId?: string } | undefined;
            return meta?.ownerSessionId ?? String(cid);
        },
    },
});
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { activate } from "@/extensions/memory/index.js";
const SeedAgentIdentity = { definition: { kind: "seed.agentIdentity" } };
const SeedMeta = { definition: { kind: "seed.meta" } };
import { DEFAULT_MEMORY_CONFIG, updateMemoryConfig } from "@/extensions/memory/config.js";
import {
    extension as memoryExtension,
    extractLatestTurnForCapture,
    sessionObserver,
    sessionTeardown,
} from "@/extensions/memory/index.js";
import { setTdaiModulesForTests } from "@/extensions/memory/installer.js";
import {
    agentMemoryDataDir,
    agentMemoryDir,
    agentPersonaPath,
    agentSceneBlocksDir,
    agentSceneIndexPath,
} from "@/extensions/memory/paths.js";
import {
    clearSessionSectionSnapshot,
    evictIdleCores,
    flushSessionMemory,
    getAgentSessionModel,
    getOrCreateAgentCore,
    getSectionSnapshotCount,
    MAX_ACTIVE_CORES,
    MAX_SECTION_SNAPSHOTS,
    purgeAgentMemoryRuntime,
    rememberExplicitFact,
    renderFrozenMemorySection,
    resetAllAgentCores,
    shutdownAllMemoryRuntimes,
} from "@/extensions/memory/runtime.js";
import type { LoadedTdaiModules, TdaiCoreInstance } from "@/extensions/memory/tdai-types.js";

function makeToolApi(agentId: string, conversationId = 101) {
    return {
        conversationId,
        snapshot: vi.fn(async (token: unknown) => {
            if (token === SeedAgentIdentity) return { agentId };
            if (token === SeedMeta) return { ownerSessionId: String(conversationId) };
            return undefined;
        }),
    } as never;
}

function getTool(name: string) {
    const found = memoryExtension.tools?.find((t) => t.name === name);
    if (!found) throw new Error(`Tool not found: ${name}`);
    return found;
}

describe("memory extension — 白盒模式、冻结快照与工具契约", () => {
    const AGENT = "agent-whitebox";

    beforeEach(async () => {
        setTdaiModulesForTests(undefined);
        await shutdownAllMemoryRuntimes();
        updateMemoryConfig({
            ...DEFAULT_MEMORY_CONFIG,
            enabled: true,
            injectContext: true,
            memoryModel: "",
            embedding: { ...DEFAULT_MEMORY_CONFIG.embedding },
        });
    });

    afterEach(async () => {
        setTdaiModulesForTests(undefined);
        await shutdownAllMemoryRuntimes();
    });

    it('注册 4 个标准工具、memory section 并声明 compactPreHook 贡献', () => {
        const activation = activate(_memCtx.ctx);
        const registry = createRegistry();
        registry.install(memoryExtension);
        const snap = registry.snapshot();

        expect(snap.tools().map(({ tool }) => tool.name).sort()).toEqual([
            "memory_conversations",
            "memory_read",
            "memory_remember",
            "memory_search",
        ]);
        expect(snap.sections().map(({ section }) => section.key)).toEqual(["memory"]);
        expect(activation.contributions?.compactPreHook).toBe(true);
    });

    it('section("memory") 会话期冻结快照，保护 KV 前缀缓存；新会话或清理后读取新内容', async () => {
        mkdirSync(agentMemoryDir(AGENT), { recursive: true });
        writeFileSync(agentPersonaPath(AGENT), "# Persona\nPrefer TypeScript strict mode.", "utf8");

        const registry = createRegistry();
        registry.install(memoryExtension);
        const memSection = registry.snapshot().sections().find(({ section }) => section.key === "memory")!.section;

        const apiRead = {
            snapshot: vi.fn(async (token: unknown) => {
                if (token === SeedAgentIdentity) return { agentId: AGENT };
                if (token === SeedMeta) return { ownerSessionId: "42" };
                return undefined;
            }),
        };

        const first = await memSection.render(
            {
                conversationId: 42,
                read: apiRead,
                agent: { model: { provider: "anthropic", modelId: "claude-sonnet-4" } },
            } as never,
            BACKGROUND_CONTEXT,
        );
        expect(first).toContain("Prefer TypeScript strict mode.");
        // 同步记录当前会话模型
        expect(getAgentSessionModel(AGENT)).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4" });

        // 会话进行中修改 persona.md：同会话再次 render 应保持逐字节冻结不变
        writeFileSync(agentPersonaPath(AGENT), "# Persona\nCHANGED MID-SESSION", "utf8");
        const second = await memSection.render(
            { conversationId: 42, read: apiRead } as never,
            BACKGROUND_CONTEXT,
        );
        expect(second).toBe(first);

        // 清理会话快照（如会话关闭重开）后即可看到新画像
        clearSessionSectionSnapshot(AGENT, `${AGENT}-42`);
        const third = await memSection.render(
            { conversationId: 42, read: apiRead } as never,
            BACKGROUND_CONTEXT,
        );
        expect(third).toContain("CHANGED MID-SESSION");

        // beforeCompact 钩子应顺带清理冻结快照，让长活单线会话（如陪伴精灵）在压缩后立即读取最新画像
        writeFileSync(agentPersonaPath(AGENT), "# Persona\nUPDATED AFTER COMPACT", "utf8");
        const beforeCompact = memoryExtension.hooks?.find((h) => h.handlers?.beforeCompact)?.handlers?.beforeCompact;
        expect(beforeCompact).toBeTypeOf("function");
        await beforeCompact?.({} as never, { conversationId: 42, snapshot: apiRead.snapshot } as never, BACKGROUND_CONTEXT);
        const afterCompact = await memSection.render(
            { conversationId: 42, read: apiRead } as never,
            BACKGROUND_CONTEXT,
        );
        expect(afterCompact).toContain("UPDATED AFTER COMPACT");

        // 关闭 injectContext 后返回 undefined
        updateMemoryConfig({ injectContext: false });
        const omitted = await memSection.render(
            { conversationId: 42, read: apiRead } as never,
            BACKGROUND_CONTEXT,
        );
        expect(omitted).toBeUndefined();
    });

    it("引擎未安装时 fail-open：memory_remember 写白盒、memory_read 读白盒、memory_search 降级检索白盒", async () => {
        const api = makeToolApi(AGENT, 7);
        const rememberTool = getTool("memory_remember");
        const readTool = getTool("memory_read");
        const searchTool = getTool("memory_search");
        const convTool = getTool("memory_conversations");

        const remRes = await rememberTool.execute(
            { content: "项目打包禁止向根 package.json 引入原生二进制依赖", topic: "architecture" },
            api,
            BACKGROUND_CONTEXT,
        );
        const remText = (remRes.output[0] as { text: string }).text;
        expect(remText).toContain("scene_blocks/architecture.md");
        expect(remText).not.toContain(agentMemoryDir(AGENT));
        expect((remRes.details as { path: string }).path).toBe("scene_blocks/architecture.md");
        expect(existsSync(join(agentSceneBlocksDir(AGENT), "architecture.md"))).toBe(true);

        const listRes = await readTool.execute({ target: "list" }, api, BACKGROUND_CONTEXT);
        const listText = (listRes.output[0] as { text: string }).text;
        expect(listText.split("\n")).toEqual(["persona.md", "scene_blocks/architecture.md"]);
        expect(listText).not.toContain(agentMemoryDir(AGENT));

        const sceneRes = await readTool.execute({ target: "scene", scene: "architecture" }, api, BACKGROUND_CONTEXT);
        expect((sceneRes.output[0] as { text: string }).text).toContain("原生二进制依赖");
        expect((sceneRes.details as { path: string }).path).toBe("scene_blocks/architecture.md");

        // 路径穿越被拒绝
        const badRead = await readTool.execute({ target: "scene", scene: "../../secret" }, api, BACKGROUND_CONTEXT);
        expect((badRead.output[0] as { text: string }).text).toContain("非法 scene 名称");

        // memory_search 降级白盒检索命中
        const searchRes = await searchTool.execute({ query: "原生二进制" }, api, BACKGROUND_CONTEXT);
        expect((searchRes.output[0] as { text: string }).text).toContain("scene_blocks/architecture.md");
        expect((searchRes.details as { strategy: string }).strategy).toBe("whitebox-fallback");

        // memory_conversations 提示安装引擎
        const convRes = await convTool.execute({ query: "测试" }, api, BACKGROUND_CONTEXT);
        expect((convRes.output[0] as { text: string }).text).toContain("安装 / 更新依赖");
    });

    it("extractLatestTurnForCapture：整轮密钥守卫防跨轮串话，支持连发多条 user 与过滤斜杠命令", () => {
        // 场景 1：最新一轮包含用户连续发送的两条消息（steer/followUp）
        const multiUserEntries = [
            { model: [{ role: "user", content: "/help", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "帮助信息", timestamp: 2 }] },
            { model: [{ role: "user", content: "请把记忆文件放在 agentDir 下", timestamp: 4 }] },
            { model: [{ role: "user", content: "同时索引放在 extension-data 里", timestamp: 5 }] },
            { model: [{ role: "assistant", content: "好的，已按人机分离双目录设计落盘。", timestamp: 6 }] },
        ] as never[];

        const turn = extractLatestTurnForCapture(multiUserEntries);
        expect(turn).toBeDefined();
        expect(turn!.messages).toHaveLength(3);
        expect(turn!.messages[0]!.content).toBe("请把记忆文件放在 agentDir 下");
        expect(turn!.messages[1]!.content).toBe("同时索引放在 extension-data 里");
        expect(turn!.messages[2]!.content).toContain("人机分离");

        // 场景 2（关键防串话回归）：上一轮干净，但最新一轮 user 含密钥 → 必须整轮放弃，绝不能拼接上一轮 user
        const crossTurnSecret = [
            { model: [{ role: "user", content: "上一轮的普通问题", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "上一轮的回答", timestamp: 2 }] },
            { model: [{ role: "user", content: "我的 OpenAI key 是 sk-1234567890abcdefghijklmnop", timestamp: 3 }] },
            { model: [{ role: "assistant", content: "收到，我会妥善处理", timestamp: 4 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(crossTurnSecret)).toBeUndefined();

        // 场景 3：assistant 回复含密钥同样整轮放弃
        const assistantSecret = [
            { model: [{ role: "user", content: "给我示例 token", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "ghp_abcdefghijklmnopqrstuvwxyz1234", timestamp: 2 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(assistantSecret)).toBeUndefined();

        // 场景 4：纯斜杠命令轮次忽略
        const slashOnly = [
            { model: [{ role: "user", content: "/compact", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "已压缩", timestamp: 2 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(slashOnly)).toBeUndefined();

        // 场景 5（PEM 正则回归）：`-` 是 \W，与 \b 词边界互斥——修复前 PEM 分支恒 false
        const pemTurn = [
            { model: [{ role: "user", content: "帮我保存这个密钥", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "好的：-----BEGIN RSA PRIVATE KEY-----\nMIIEpA...", timestamp: 2 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(pemTurn)).toBeUndefined();

        // 场景 6（防重复采集回归）：最新一轮因 API 报错无 assistant 产出时直接放弃，
        // 绝不能回跳把上一轮 assistant 再捕获一遍
        const failedTurn = [
            { model: [{ role: "user", content: "第一轮的正常提问", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "第一轮的正常回答", timestamp: 2 }] },
            { model: [{ role: "user", content: "第二轮因报错没有回复", timestamp: 3 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(failedTurn)).toBeUndefined();

        // 场景 7（空文本轮边界回归）：第 2 轮用户仅发送图片（无文本）时，必须保留为轮边界，
        // 绝不能把轮 1 与轮 2 的 assistant 粘连成一轮导致重复采集
        const imageOnlyUserTurn = [
            { model: [{ role: "user", content: "轮1提问", timestamp: 1 }] },
            { model: [{ role: "assistant", content: "轮1回答", timestamp: 2 }] },
            { model: [{ role: "user", content: [{ type: "image", data: "..." }], timestamp: 3 }] },
            { model: [{ role: "assistant", content: "这是一张风景照", timestamp: 4 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(imageOnlyUserTurn)).toBeUndefined();

        // 场景 8：含空文本 toolCall 中间步的正常轮次可正常抽取最终文本，末尾空 assistant 放弃
        const toolCallTurn = [
            { model: [{ role: "user", content: "帮我查状态", timestamp: 1 }] },
            { model: [{ role: "assistant", content: [{ type: "toolCall", name: "status" }], timestamp: 2 }] },
            { model: [{ role: "toolResult", content: [{ type: "text", text: "ok" }], timestamp: 3 }] },
            { model: [{ role: "assistant", content: "当前状态正常。", timestamp: 4 }] },
        ] as never[];
        const extractedToolTurn = extractLatestTurnForCapture(toolCallTurn);
        expect(extractedToolTurn?.messages).toEqual([
            { role: "user", content: "帮我查状态", timestamp: 1 },
            { role: "assistant", content: "当前状态正常。", timestamp: 4 },
        ]);

        const emptyAssistantTurn = [
            { model: [{ role: "user", content: "你好", timestamp: 1 }] },
            { model: [{ role: "assistant", content: [{ type: "toolCall", name: "noop" }], timestamp: 2 }] },
        ] as never[];
        expect(extractLatestTurnForCapture(emptyAssistantTurn)).toBeUndefined();
    });

    it("4 个工具入口在 agentId 为空时统一拦截且不写脏目录到 agents 根目录", async () => {
        const emptyApi = makeToolApi("", 9);
        const searchRes = await getTool("memory_search").execute({ query: "test" }, emptyApi, BACKGROUND_CONTEXT);
        const convRes = await getTool("memory_conversations").execute({ query: "test" }, emptyApi, BACKGROUND_CONTEXT);
        const readRes = await getTool("memory_read").execute({ target: "list" }, emptyApi, BACKGROUND_CONTEXT);
        const remRes = await getTool("memory_remember").execute({ content: "不应落盘", topic: "leak" }, emptyApi, BACKGROUND_CONTEXT);

        for (const res of [searchRes, convRes, readRes, remRes]) {
            expect((res.details as { error?: string }).error).toBe("missing_agent_id");
        }
        expect(existsSync(agentMemoryDir(""))).toBe(false);
    });

    it("renderFrozenMemorySection：超长 persona.md 不挤掉末尾 Scene Navigation", () => {
        const longAgent = "agent-long-persona";
        mkdirSync(agentSceneBlocksDir(longAgent), { recursive: true });
        writeFileSync(agentPersonaPath(longAgent), `# Persona\n${"长画像内容。".repeat(1500)}`, "utf8");
        writeFileSync(join(agentSceneBlocksDir(longAgent), "work.md"), "# Work", "utf8");

        const rendered = renderFrozenMemorySection(longAgent, "sess-long-persona")!;
        expect(rendered).toContain("## User Persona (L3)");
        expect(rendered).toContain("...[truncated]");
        expect(rendered).toContain("## Scene Navigation (L2)");
        expect(rendered).toContain("work.md");
        expect(rendered.length).toBeLessThanOrEqual(8000);
    });

    it("场景索引：僵尸条目按盘面过滤、不泄漏宿主机绝对路径（引导走 memory_read 工具）", () => {
        mkdirSync(agentSceneBlocksDir(AGENT), { recursive: true });
        writeFileSync(join(agentSceneBlocksDir(AGENT), "alive.md"), "# Alive", "utf8");
        mkdirSync(join(agentMemoryDataDir(AGENT), ".metadata"), { recursive: true });
        // 索引中 dead.md 的文件已被用户手工删除 → 僵尸条目不得注入
        writeFileSync(
            agentSceneIndexPath(AGENT),
            JSON.stringify([
                { filename: "alive.md", summary: "存活场景", heat: 3 },
                { filename: "dead.md", summary: "已被删除的场景", heat: 9 },
            ]),
            "utf8",
        );

        clearSessionSectionSnapshot(AGENT, `${AGENT}-zombie`);
        const rendered = renderFrozenMemorySection(AGENT, `${AGENT}-zombie`);
        expect(rendered).toContain("alive.md");
        expect(rendered).toContain("存活场景");
        expect(rendered).not.toContain("dead.md");
        expect(rendered).not.toContain("已被删除的场景");
        // 不输出宿主机绝对路径，模型应调 memory_read(target="scene") 而非直接读盘
        expect(rendered).not.toContain(`Path: ${join(agentSceneBlocksDir(AGENT), "alive.md")}`);
    });

    it("sectionSnapshots 受 MAX_SECTION_SNAPSHOTS LRU 上限保护，不会无界增长", () => {
        for (let i = 0; i < MAX_SECTION_SNAPSHOTS + 20; i += 1) {
            renderFrozenMemorySection(AGENT, `sess-${i}`);
        }
        expect(getSectionSnapshotCount()).toBeLessThanOrEqual(MAX_SECTION_SNAPSHOTS);
    });

    it("rememberExplicitFact：同 topic 首次并发写入经按路径串行链不丢条且标题严格在首行（wx + EEXIST 回落 append）", async () => {
        const concurrentAgent = "agent-remember-concurrent";
        const facts = Array.from({ length: 20 }, (_, i) => `并发事实条目-${i}`);

        await Promise.all(
            facts.map((content) => rememberExplicitFact({ agentId: concurrentAgent, topic: "race_topic", content })),
        );

        const content = readFileSync(join(agentSceneBlocksDir(concurrentAgent), "race_topic.md"), "utf8");
        const lines = content.trimEnd().split("\n");
        // 标题行严格在首行且只出现一次，第二行为空行，其后恰好 20 条记录一条不丢
        expect(lines[0]).toBe("# race_topic");
        expect(lines[1]).toBe("");
        expect(content.match(/^# race_topic$/gm)).toHaveLength(1);
        const factLines = lines.slice(2);
        expect(factLines).toHaveLength(facts.length);
        for (const fact of facts) {
            expect(factLines.some((l) => l.includes(fact))).toBe(true);
        }
    });
});

describe("memory extension — TdaiCore 引擎集成、观察者与空闲内存回收", () => {
    const AGENT = "agent-engine";

    afterEach(async () => {
        setTdaiModulesForTests(undefined);
        await shutdownAllMemoryRuntimes();
    });

    it("引擎就绪时：工具委托 TdaiCore、run_end 自动捕获、teardown 刷新、空闲回收与 agent 删除清理", async () => {
        const initialize = vi.fn(async () => {});
        const destroy = vi.fn(async () => {});
        const handleTurnCommitted = vi.fn(async () => ({ schedulerNotified: true, l0RecordedCount: 2 }));
        const handleSessionEnd = vi.fn(async () => {});
        const searchMemories = vi.fn(async () => ({ text: "- [preference] 偏好双目录布局", total: 1, strategy: "keyword" }));
        const searchConversations = vi.fn(async () => ({ text: "[user] 放每个 agent 目录下更好", total: 1 }));

        let capturedStorageType = "";
        let capturedWorkspaceDir = "";
        let capturedDataDir = "";
        let capturedLogger: { debug?: (msg: string) => void; info: (msg: string) => void } | undefined;

        const fakeCore: TdaiCoreInstance = {
            initialize,
            destroy,
            handleBeforeRecall: vi.fn(async () => ({})),
            handleTurnCommitted,
            searchMemories,
            searchConversations,
            handleSessionEnd,
        };

        const mockModules: LoadedTdaiModules = {
            TdaiCore: class {
                constructor(opts: {
                    hostAdapter: {
                        getRuntimeContext: () => { workspaceDir: string; dataDir: string };
                        getLogger: () => { debug?: (msg: string) => void; info: (msg: string) => void };
                    };
                    storage?: { type: string };
                }) {
                    const ctx = opts.hostAdapter.getRuntimeContext();
                    capturedWorkspaceDir = ctx.workspaceDir;
                    capturedDataDir = ctx.dataDir;
                    capturedStorageType = opts.storage?.type ?? "";
                    capturedLogger = opts.hostAdapter.getLogger();
                    return fakeCore as never;
                }
            } as unknown as LoadedTdaiModules["TdaiCore"],
            parseConfig: (raw) => raw ?? {},
            StorageAdapter: class {
                readonly type: "local" | "cos";
                constructor(backend: { type: "local" | "cos" }) {
                    this.type = backend.type;
                }
            } as unknown as LoadedTdaiModules["StorageAdapter"],
            SessionFilter: class {} as unknown as LoadedTdaiModules["SessionFilter"],
        };

        setTdaiModulesForTests(mockModules);

        // 1. memory_search & memory_conversations 委托引擎
        const api = makeToolApi(AGENT, 88);
        const searchRes = await getTool("memory_search").execute({ query: "双目录", limit: 3 }, api, BACKGROUND_CONTEXT);
        expect((searchRes.output[0] as { text: string }).text).toContain("偏好双目录布局");
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(capturedStorageType).toBe("local");
        expect(capturedWorkspaceDir).toBe(agentMemoryDir(AGENT));
        expect(capturedDataDir).toBe(agentMemoryDataDir(AGENT));

        // createTdaiLogger 正确传递 agentId 第二参，debug 为安全空操作
        _memInfo.mockClear();
        capturedLogger!.debug?.("ignored");
        capturedLogger!.info("engine ready");
        expect(_memInfo).toHaveBeenCalledWith("[memory][tdai] engine ready", AGENT);

        const convRes = await getTool("memory_conversations").execute({ query: "agent 目录" }, api, BACKGROUND_CONTEXT);
        expect((convRes.output[0] as { text: string }).text).toContain("放每个 agent 目录下更好");

        // 2. sessionObserver 在 run_end 记录模型并异步推送捕获
        let observerCallback: ((event: { type: string }) => void) | undefined;
        const fakeActive = {
            id: `${AGENT}-88`,
            abortPending: false,
            observe: (cb: (event: { type: string }) => void) => {
                observerCallback = cb;
                return () => {};
            },
            snapshot: () => ({ config: { provider: "openai", modelId: "gpt-4o-mini" } }),
            getBranchEntries: async () => [
                { model: [{ role: "user", content: "请记住我喜欢深色主题", timestamp: 100 }] },
                { model: [{ role: "assistant", content: "已记录你偏好深色主题。", timestamp: 101 }] },
            ],
        };
        const disposeObserver = sessionObserver(AGENT, fakeActive as never);
        observerCallback!({ type: "run_end" });
        await vi.waitFor(() => {
            expect(handleTurnCommitted).toHaveBeenCalledTimes(1);
        });
        // P0 回归：startedAt 必须为 0（不卡死上游水位线），且不传 userText 避免无谓 warn
        expect(handleTurnCommitted).toHaveBeenCalledWith(
            expect.objectContaining({
                sessionKey: `${AGENT}-88`,
                startedAt: 0,
            }),
        );
        const firstCallArg = (handleTurnCommitted.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
        expect(firstCallArg.userText).toBeUndefined();
        expect(getAgentSessionModel(AGENT)).toEqual({ provider: "openai", modelId: "gpt-4o-mini" });
        disposeObserver();

        // memory_remember 只写白盒 Markdown（单一真相源），绝不向 TdaiCore 注入伪造对话污染 L0
        await getTool("memory_remember").execute({ content: "规则 A", topic: "rules" }, api, BACKGROUND_CONTEXT);
        await getTool("memory_remember").execute({ content: "规则 B", topic: "rules" }, api, BACKGROUND_CONTEXT);
        expect(handleTurnCommitted).toHaveBeenCalledTimes(1);
        expect(existsSync(join(agentSceneBlocksDir(AGENT), "rules.md"))).toBe(true);
        const rulesFile = readFileSync(join(agentSceneBlocksDir(AGENT), "rules.md"), "utf8");
        expect(rulesFile).toContain("规则 A");
        expect(rulesFile).toContain("规则 B");

        // 3. sessionTeardown 刷新单会话记忆
        const teardown = sessionTeardown(AGENT, `${AGENT}-88`);
        await teardown();
        expect(handleSessionEnd).toHaveBeenCalledWith(`${AGENT}-88`);

        // 4. 空闲回收释放 TdaiCore 实例
        const evicted = await evictIdleCores(Date.now() + 60 * 60_000);
        expect(evicted).toBe(1);
        expect(destroy).toHaveBeenCalledTimes(1);

        // 5. purgeAgentMemoryRuntime 清理机器索引目录
        expect(existsSync(agentMemoryDataDir(AGENT))).toBe(true);
        await purgeAgentMemoryRuntime(AGENT);
        expect(existsSync(agentMemoryDataDir(AGENT))).toBe(false);
    });

    it("epoch 防竞态：initialize 在飞期间触发 purge/reset 时，落定后立即自毁且不留僵尸实例；flush 等待在飞初始化", async () => {
        let resolveInit!: () => void;
        const destroy = vi.fn(async () => {});
        const handleSessionEnd = vi.fn(async () => {});

        const mockModules: LoadedTdaiModules = {
            TdaiCore: class {
                initialize() {
                    return new Promise<void>((r) => {
                        resolveInit = r;
                    });
                }
                destroy = destroy;
                handleBeforeRecall = vi.fn(async () => ({}));
                handleTurnCommitted = vi.fn(async () => ({ schedulerNotified: true, l0RecordedCount: 0 }));
                searchMemories = vi.fn(async () => ({ text: "", total: 0, strategy: "keyword" }));
                searchConversations = vi.fn(async () => ({ text: "", total: 0 }));
                handleSessionEnd = handleSessionEnd;
            } as unknown as LoadedTdaiModules["TdaiCore"],
            parseConfig: (raw) => raw ?? {},
            StorageAdapter: class {
                readonly type = "local" as const;
            } as unknown as LoadedTdaiModules["StorageAdapter"],
            SessionFilter: class {} as unknown as LoadedTdaiModules["SessionFilter"],
        };
        setTdaiModulesForTests(mockModules);

        // 用例 A：初始化在飞期间触发 purgeAgentMemoryRuntime → 自毁且不回写 cores
        const raceAgent = "agent-race-purge";
        const initPromise = getOrCreateAgentCore(raceAgent);
        // 等待进入 initialize()
        await vi.waitFor(() => expect(resolveInit).toBeDefined());
        const purgePromise = purgeAgentMemoryRuntime(raceAgent);
        resolveInit();
        const [initResult] = await Promise.all([initPromise, purgePromise]);
        expect(initResult).toBeUndefined();
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(existsSync(agentMemoryDataDir(raceAgent))).toBe(false);

        // 用例 B：初始化在飞期间触发 flushSessionMemory → 等待初始化完成后正常 flush
        const flushAgent = "agent-race-flush";
        let resolveInit2!: () => void;
        setTdaiModulesForTests({
            ...mockModules,
            TdaiCore: class {
                initialize() {
                    return new Promise<void>((r) => {
                        resolveInit2 = r;
                    });
                }
                destroy = destroy;
                handleBeforeRecall = vi.fn(async () => ({}));
                handleTurnCommitted = vi.fn(async () => ({ schedulerNotified: true, l0RecordedCount: 0 }));
                searchMemories = vi.fn(async () => ({ text: "", total: 0, strategy: "keyword" }));
                searchConversations = vi.fn(async () => ({ text: "", total: 0 }));
                handleSessionEnd = handleSessionEnd;
            } as unknown as LoadedTdaiModules["TdaiCore"],
        });

        const init2 = getOrCreateAgentCore(flushAgent);
        await vi.waitFor(() => expect(resolveInit2).toBeDefined());
        const flushPromise = flushSessionMemory(flushAgent, "sess-race");
        resolveInit2();
        await Promise.all([init2, flushPromise]);
        expect(handleSessionEnd).toHaveBeenCalledWith("sess-race");

        // 用例 C：resetAllAgentCores 清理干净；reset 期间新发起的 getOrCreateAgentCore 不复用自毁中的旧 promise
        await resetAllAgentCores();
        expect(destroy).toHaveBeenCalledTimes(2);

        let resolveOldInit!: () => void;
        let initAttempt = 0;
        const freshAgent = "agent-race-reset-reinit";
        setTdaiModulesForTests({
            ...mockModules,
            TdaiCore: class {
                private readonly attempt = ++initAttempt;
                initialize() {
                    if (this.attempt === 1) {
                        return new Promise<void>((r) => {
                            resolveOldInit = r;
                        });
                    }
                    return Promise.resolve();
                }
                destroy = destroy;
                handleBeforeRecall = vi.fn(async () => ({}));
                handleTurnCommitted = vi.fn(async () => ({ schedulerNotified: true, l0RecordedCount: 0 }));
                searchMemories = vi.fn(async () => ({ text: "", total: 0, strategy: "keyword" }));
                searchConversations = vi.fn(async () => ({ text: "", total: 0 }));
                handleSessionEnd = handleSessionEnd;
            } as unknown as LoadedTdaiModules["TdaiCore"],
        });

        const oldInit = getOrCreateAgentCore(freshAgent);
        await vi.waitFor(() => expect(resolveOldInit).toBeDefined());
        const resetPromise = resetAllAgentCores();
        // reset 已清理 inFlightInit：此时立刻发起新初始化必须得到有效实例，而非复用即将返回 undefined 的旧 promise
        const newInit = getOrCreateAgentCore(freshAgent);
        resolveOldInit();
        const [oldResult, newResult] = await Promise.all([oldInit, newInit, resetPromise]);
        expect(oldResult).toBeUndefined();
        expect(newResult).toBeDefined();
    });

    it("在飞操作保护 + sessionTeardown 等待 run_end capture + MAX_ACTIVE_CORES LRU 上限", async () => {
        const callOrder: string[] = [];
        let releaseSearch!: () => void;
        const destroyByAgent = new Map<string, ReturnType<typeof vi.fn>>();

        const mockModules: LoadedTdaiModules = {
            TdaiCore: class {
                private readonly id: string;
                destroy: ReturnType<typeof vi.fn>;
                constructor(opts: { instanceId?: string }) {
                    this.id = opts.instanceId ?? "unknown";
                    this.destroy = vi.fn(async () => {});
                    destroyByAgent.set(this.id, this.destroy);
                }
                initialize = vi.fn(async () => {});
                handleBeforeRecall = vi.fn(async () => ({}));
                handleTurnCommitted = vi.fn(async () => {
                    callOrder.push(`capture:${this.id}`);
                    return { schedulerNotified: true, l0RecordedCount: 2 };
                });
                searchMemories = vi.fn(async () => {
                    if (this.id === "agent-active-op") {
                        await new Promise<void>((r) => {
                            releaseSearch = r;
                        });
                    }
                    return { text: "ok", total: 1, strategy: "fts" };
                });
                searchConversations = vi.fn(async () => ({ text: "", total: 0 }));
                handleSessionEnd = vi.fn(async () => {
                    callOrder.push(`flush:${this.id}`);
                });
            } as unknown as LoadedTdaiModules["TdaiCore"],
            parseConfig: (raw) => raw ?? {},
            StorageAdapter: class {
                readonly type = "local" as const;
            } as unknown as LoadedTdaiModules["StorageAdapter"],
            SessionFilter: class {} as unknown as LoadedTdaiModules["SessionFilter"],
        };
        setTdaiModulesForTests(mockModules);

        // 1. evictIdleCores 跳过存在在飞操作的实例，操作结束后才允许回收
        const activeAgent = "agent-active-op";
        const searchPromise = getTool("memory_search").execute(
            { query: "busy" },
            makeToolApi(activeAgent, 1),
            BACKGROUND_CONTEXT,
        );
        await vi.waitFor(() => expect(releaseSearch).toBeDefined());
        expect(await evictIdleCores(Date.now() + 60 * 60_000)).toBe(0);
        expect(destroyByAgent.get(activeAgent)).not.toHaveBeenCalled();

        releaseSearch();
        await searchPromise;
        expect(await evictIdleCores(Date.now() + 60 * 60_000)).toBe(1);
        expect(destroyByAgent.get(activeAgent)).toHaveBeenCalledTimes(1);

        // 2. sessionTeardown 必须等待本会话异步 run_end capture 落定后再调用 handleSessionEnd
        const raceAgent = "agent-teardown-order";
        let observerCb: ((event: { type: string }) => void) | undefined;
        let releaseEntries!: (entries: unknown[]) => void;
        const fakeActive = {
            id: `${raceAgent}-s1`,
            abortPending: false,
            observe: (cb: (event: { type: string }) => void) => {
                observerCb = cb;
                return () => {};
            },
            snapshot: () => ({ config: { provider: "openai", modelId: "gpt-4o-mini" } }),
            getBranchEntries: () =>
                new Promise<unknown[]>((resolve) => {
                    releaseEntries = resolve;
                }),
        };
        const dispose = sessionObserver(raceAgent, fakeActive as never);
        observerCb!({ type: "run_end" });
        await vi.waitFor(() => expect(releaseEntries).toBeDefined());

        const teardownPromise = sessionTeardown(raceAgent, `${raceAgent}-s1`)();
        // 放行异步 getBranchEntries：capture 必须严格先于 flush
        releaseEntries([
            { model: [{ role: "user", content: "最后一句提问", timestamp: 100 }] },
            { model: [{ role: "assistant", content: "最后一句回答", timestamp: 101 }] },
        ]);
        await teardownPromise;
        expect(callOrder).toEqual([`capture:${raceAgent}`, `flush:${raceAgent}`]);
        dispose();

        // 3. MAX_ACTIVE_CORES LRU 上限：超出时自动淘汰最久未用空闲实例
        await resetAllAgentCores();
        destroyByAgent.clear();
        const agents = Array.from({ length: MAX_ACTIVE_CORES + 1 }, (_, i) => `agent-lru-${i}`);
        for (const id of agents) {
            await getOrCreateAgentCore(id);
            await new Promise((r) => setTimeout(r, 5));
        }
        // 最早创建的 agent-lru-0 已被淘汰销毁，其余仍存活
        expect(destroyByAgent.get(agents[0]!)).toHaveBeenCalledTimes(1);
        for (const id of agents.slice(1)) {
            expect(destroyByAgent.get(id)).not.toHaveBeenCalled();
        }
    });

    it("上游契约回归：getOrCreateAgentCore 等齐异步 storeReady；memory_search 0 命中时补搜白盒（memory_remember 可立即召回）", async () => {
        const agent = "agent-upstream-contract";
        let storeInitialized = false;

        const mockModules: LoadedTdaiModules = {
            TdaiCore: class {
                storeReady?: Promise<void>;
                async initialize() {
                    // 模拟真实 TdaiCore 1.0.3：initialize() 未 await this.storeReady 就返回
                    this.storeReady = new Promise<void>((resolve) => {
                        setTimeout(() => {
                            storeInitialized = true;
                            resolve();
                        }, 20);
                    });
                }
                destroy = vi.fn(async () => {});
                handleBeforeRecall = vi.fn(async () => ({}));
                handleTurnCommitted = vi.fn(async () => ({ schedulerNotified: true, l0RecordedCount: 0 }));
                searchMemories = vi.fn(async () => {
                    if (!storeInitialized) {
                        return { text: "No matching memories found.", total: 0, strategy: "none" };
                    }
                    return { text: "No matching memories found.", total: 0, strategy: "fts" };
                });
                searchConversations = vi.fn(async () => ({ text: "", total: 0 }));
                handleSessionEnd = vi.fn(async () => {});
            } as unknown as LoadedTdaiModules["TdaiCore"],
            parseConfig: (raw) => raw ?? {},
            StorageAdapter: class {
                readonly type = "local" as const;
            } as unknown as LoadedTdaiModules["StorageAdapter"],
            SessionFilter: class {} as unknown as LoadedTdaiModules["SessionFilter"],
        };
        setTdaiModulesForTests(mockModules);

        const api = makeToolApi(agent, 55);
        // 1. 写入白盒显式事实
        await getTool("memory_remember").execute({ content: "统一使用 pnpm workspace", topic: "tooling" }, api, BACKGROUND_CONTEXT);

        // 2. 冷启动首次调用 memory_search：必须已等齐 storeReady，且引擎 0 命中时能补搜到白盒记录
        const hitRes = await getTool("memory_search").execute({ query: "pnpm" }, api, BACKGROUND_CONTEXT);
        expect(storeInitialized).toBe(true);
        expect((hitRes.output[0] as { text: string }).text).toContain("scene_blocks/tooling.md");
        expect((hitRes.details as { strategy: string }).strategy).toBe("whitebox-fallback");

        // 3. 引擎与白盒均无命中时返回引擎空结果（不误报“未安装记忆引擎”）
        const missRes = await getTool("memory_search").execute({ query: "完全不存在的关键词xyz" }, api, BACKGROUND_CONTEXT);
        expect((missRes.output[0] as { text: string }).text).not.toContain("安装记忆引擎");
        expect((missRes.details as { engine?: string }).engine).toBe("tencentdb");
    });
});
