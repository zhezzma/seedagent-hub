import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import {
    familiarProfilePath,
    readFamiliarConfig,
    writeFamiliarConfig,
} from "@/extensions/familiar/config.js";
import {
    activate,
    createFamiliarSessionObserver,
    extension as familiarExtension,
} from "@/extensions/familiar/index.js";
import {
    activitiesFilePath,
    applyAppendStep,
    applyCreateActivity,
    mutateActivitiesState,
    readActivitiesStateSync,
} from "@/extensions/familiar/activity-store.js";
import {
    extractLatestFamiliarEpisode,
    familiarEpisodesPath,
    familiarMemoryDir,
    familiarPersonaPath,
    readMemoryOverview,
    recordFamiliarEpisode,
    searchFamiliarMemory,
} from "@/extensions/familiar/memory-store.js";
import { readFamiliarDocument,writeFamiliarDocument } from "@/extensions/familiar/document-store.js";
import { filesLedgerPath, readFileLedgerSync, publishFamiliarFile } from "@/extensions/familiar/file-store.js";
import * as familiarSessionModule from "@/extensions/familiar/session-manager.js";
import {
    buildFamiliarRuntimeInstruction,
    ensureFamiliarSession,
    injectFamiliarContextIntoMessages,
    rebindFamiliarAgent,
} from "@/extensions/familiar/session-manager.js";
import { createFamiliarRoutes } from "@/extensions/familiar/server-routes.js";
import { setFamiliarContext } from "@/extensions/familiar/ctx.js";
import * as familiarConfigModule from "@/extensions/familiar/config.js";
import { applyFamiliarWakeAction, readFamiliarWakePlans, FAMILIAR_WAKE_PREFIX } from "@/extensions/familiar/wake.js";
import { createFamiliarEventSource, listFamiliarEvents } from "@/extensions/familiar/event-inbox.js";
import { recoverFamiliarRetirement } from "@/extensions/familiar/session-manager.js";
import { getExistingFamiliarRoute } from "@/extensions/familiar/ui-src/state-merge.js";

interface HarnessState {
    ctx: ExtensionContext;
    root: string;
    dataDir: string;
    sessions: Map<string, { agentId: string; deleted?: boolean; origin: Record<string, unknown>; meta: Record<string, unknown> }>;
    aborted: string[];
    deleted: string[];
    events: Array<{ sessionId?: string; event: string; data: unknown }>;
    nextSeq: number;
}

function createTestHarness(): HarnessState {
    const root = mkdtempSync(join(tmpdir(), "familiar-ext-test-"));
    const dataDir = join(root, "extension-data", "familiar");
    mkdirSync(dataDir, { recursive: true });

    let extConfig: Record<string, unknown> = {};
    const agentsMap = new Map<string, Record<string, unknown>>([
        ["main", { id: "main", name: "万能助手" }],
        ["coder", { id: "coder", name: "代码专家" }],
        ["internal-host", { id: "internal-host", name: "内部宿主", internal: true }],
    ]);

    const sessions = new Map<
        string,
        { agentId: string; deleted?: boolean; origin: Record<string, unknown>; meta: Record<string, unknown> }
    >();
    const aborted: string[] = [];
    const deleted: string[] = [];
    const events: Array<{ sessionId?: string; event: string; data: unknown }> = [];
    const state: HarnessState = {
        ctx: null as unknown as ExtensionContext,
        root,
        dataDir,
        sessions,
        aborted,
        deleted,
        events,
        nextSeq: 1,
    };

    const ctx = {
        id: "familiar",
        onDispose: () => () => {},
        log: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
        },
        config: {
            get: () => ({ ...extConfig }),
            update: (fn: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                extConfig = { ...fn({ ...extConfig }) };
                return { ...extConfig };
            },
            host: () => ({ serverPort: 3000, disabledExtensions: [] }),
            onChange: () => () => {},
        },
        paths: {
            rootDir: root,
            extDir: join(root, "ext"),
            dataDir,
            logsDir: join(root, "logs"),
            vendorDir: () => join(root, "vendor"),
            agentDir: (agentId: string) => join(root, "agents", agentId),
            agentWorkspaceDir: (agentId: string) => join(root, "agents", agentId, "workspace"),
            resolveWorkspaceDir: (cfg: Record<string, unknown>) => join(root, "workspace", String(cfg.id ?? "default")),
            resolveExecutionCwd: () => root,
            sessionMediaDir: (sid: string) => join(root, "media", sid),
            assetUrl: (p: string) => `/assets/${encodeURIComponent(p)}`,
        },
        agents: {
            has: (agentId: string) => agentsMap.has(agentId),
            load: (agentId: string) => {
                const found = agentsMap.get(agentId);
                if (!found) throw new Error(`Agent not found: ${agentId}`);
                return { ...found };
            },
            list: () => [...agentsMap.keys()],
            save: (agentId: string, cfg: Record<string, unknown>) => {
                agentsMap.set(agentId, { ...cfg });
            },
            getDisplayName: (agentId: string) => String(agentsMap.get(agentId)?.name ?? agentId),
            isExtensionDisabled: () => false,
            getSkills: async () => [{ name: "s1", description: "d", filePath: "/s1", content: "" }],
            getTools: async () => [{ name: "bash" }, { name: "read" }],
        },
        sessions: {
            new: async (agentId: string) => {
                const seq = state.nextSeq++;
                const sid = encodeSessionId(agentId, seq);
                sessions.set(sid, { agentId, origin: {}, meta: {} });
                return sid;
            },
            exists: async (sid: string) => sessions.has(sid),
            reset: vi.fn(async (_sid: string) => undefined),
            info: async (sid: string) => {
                const s = sessions.get(sid);
                return s ? { id: sid, agentId: s.agentId, deleted: Boolean(s.deleted), origin: s.origin, name: s.meta.title, ...s.meta } : undefined;
            },
            getOrigin: async (sid: string) => sessions.get(sid)?.origin,
            setOrigin: async (sid: string, key: string, val: unknown) => {
                const s = sessions.get(sid);
                if (s) s.origin[key] = val;
            },
            updateMeta: async (sid: string, patch: Record<string, unknown>) => {
                const s = sessions.get(sid);
                if (s) Object.assign(s.meta, patch);
            },
            abort: async (sid: string) => {
                aborted.push(sid);
            },
            delete: async (sid: string) => {
                deleted.push(sid);
                const s = sessions.get(sid);
                if (s) s.deleted = true;
                return true;
            },
            branchEntries: async () => [],
            readAgentId: async (api: { __agentId?: string }) => api.__agentId,
            resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
            readMeta: async (api: { __agentId?: string }, convId: number) => ({ origin: sessions.get(encodeSessionId(api.__agentId ?? '', convId))?.origin }),
            trackRunEndWork: vi.fn(),
        },
        events: {
            emit: (sessionId: string, event: string, data: unknown) => {
                events.push({ sessionId, event, data });
            },
            broadcast: (input: { sessionId?: string; event: string; data: unknown }) => {
                events.push({ sessionId: input.sessionId, event: input.event, data: input.data });
            },
        },
    } as unknown as ExtensionContext;

    state.ctx = ctx;
    return state;
}

describe("familiar extension — 独立存储、隐藏原生会话与换绑隔离", () => {
    let h: HarnessState;

    beforeEach(() => {
        h = createTestHarness();
        activate(h.ctx);
    });

    afterEach(() => {
        setFamiliarContext(undefined);
    });
    it("repairs only the existing bound identity on startup without rewriting its profile", async () => {
        const first = await ensureFamiliarSession({ agentId: "main", name: "XiaoSong" }, h.ctx);
        const bound = h.sessions.get(first.sessionId)!;
        bound.meta.title = "Previous chat title";
        bound.meta.titleSet = false;
        const ordinary = await h.ctx.sessions.new("main");
        const ordinaryMeta = h.sessions.get(ordinary)!.meta;
        ordinaryMeta.title = "Ordinary chat";
        const before = readFileSync(familiarProfilePath(h.ctx), "utf8");
        const update = vi.spyOn(h.ctx.sessions, "updateMeta");
        const server = activate(h.ctx).server!;
        try {
            await server.onStart?.();
            expect(update).toHaveBeenCalledExactlyOnceWith(first.sessionId, { title: "XiaoSong", titleSet: true });
            expect(bound.meta).toMatchObject({ title: "XiaoSong", titleSet: true });
            expect(ordinaryMeta.title).toBe("Ordinary chat");
            expect(readFileSync(familiarProfilePath(h.ctx), "utf8")).toBe(before);
            await server.onStop?.();
            await server.onStart?.();
            expect(update).toHaveBeenCalledTimes(1);
            expect(readFileSync(familiarProfilePath(h.ctx), "utf8")).toBe(before);
        } finally { await server.onStop?.(); update.mockRestore(); }
    });

    it("clears the bound chat through the native reset without replacing the hidden root", async () => {
        const first = await ensureFamiliarSession({ agentId: "main", name: "Dot" }, h.ctx);
        const broadcast = vi.spyOn(h.ctx.events, "broadcast");
        const result = await familiarSessionModule.clearFamiliarSessionHistory(h.ctx);
        expect(result.sessionId).toBe(first.sessionId);
        expect(readFamiliarConfig(h.ctx).sessionId).toBe(first.sessionId);
        expect(h.ctx.sessions.reset).toHaveBeenCalledExactlyOnceWith(first.sessionId);
        expect(h.sessions.size).toBe(1);
        expect(h.deleted).not.toContain(first.sessionId);
        expect(h.aborted).not.toContain(first.sessionId);
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ sessionId: first.sessionId, refreshMessages: "always" }));
    });

    it("only resolves registered file references for the current familiar session, without altering activities", async () => {
        const { sessionId } = await ensureFamiliarSession({ agentId: "main", name: "Dot" }, h.ctx);
        const workspace = h.ctx.paths.resolveWorkspaceDir(h.ctx.agents.load("main"));
        mkdirSync(join(workspace, "familiar"), { recursive: true });
        // The bound workspace differs from the agent default data directory.
        mkdirSync(h.ctx.paths.agentWorkspaceDir("main"), { recursive: true });
        writeFileSync(join(h.ctx.paths.agentWorkspaceDir("main"), "note.md"), "wrong root");
        writeFileSync(join(workspace, "note.md"), "note");
        writeFileSync(join(workspace, "unregistered.md"), "not registered");
        const absolute = join(h.root, "artifact.txt");
        writeFileSync(absolute, "artifact");
        await publishFamiliarFile({ path: absolute, label: "Artifact", description: "test" }, h.ctx);
        await mutateActivitiesState(cur => {
            const { nextState, activity } = applyCreateActivity(cur, { title: "References", files: ["familiar", "note.md", "missing.md", "../../artifact.txt"] });
            return { nextState, result: activity, changed: true };
        }, h.ctx);
        const before = readActivitiesStateSync(h.ctx);
        const app = createFamiliarRoutes();
        const read = async (path: string, sid = sessionId) => {
            const result = await app.request(`/files/resolve?path=${encodeURIComponent(path)}&sessionId=${encodeURIComponent(sid)}`);
            expect(result.status).toBe(200);
            return (await result.json()).payload;
        };
        expect(await read("familiar")).toEqual({ kind: "directory" });
        expect(await read("note.md")).toEqual({ kind: "file", path: realpathSync(join(workspace, "note.md")) });
        expect(await read(absolute)).toEqual({ kind: "file", path: realpathSync(absolute) });
        expect(await read("missing.md")).toEqual({ kind: "unavailable" });
        expect(await read("unregistered.md")).toEqual({ kind: "unavailable" });
        expect(await read("../../artifact.txt")).toEqual({ kind: "unavailable" });
        expect(await read("note.md", "old-session")).toEqual({ kind: "unavailable" });
        expect(readActivitiesStateSync(h.ctx)).toEqual(before);
    });

    it("注册 familiar_activity 与 familiar_memory 工具及 beforeRequest 钩子", () => {
        const reg = createRegistry();
        reg.install(familiarExtension);
        const snap = reg.snapshot();
        expect(snap.tools().map(({ tool }) => tool.name).sort()).toEqual([
            "familiar_activity",
            "familiar_memory",
            "familiar_wake",
        ]);
    });

    it("不再通过工具拦截替其他扩展决定执行模式", () => {
        expect(familiarExtension.hooks!.some(h => h.task === "pi.tool")).toBe(false);
    });

    it("独立存储于 extension-data/familiar：换绑智能体会清空旧聊天会话，但独立记忆、活动进度与文件账本完整保留", async () => {
        // 1. 首次唤醒绑定到 main
        const first = await ensureFamiliarSession({ agentId: "main", name: "小鸮", instructions: "验收后再汇报" }, h.ctx);
        expect(first.created).toBe(true);
        expect(first.config.boundAgentId).toBe("main");
        expect(h.sessions.get(first.sessionId)?.origin?.familiar).toMatchObject({ mode: "companion", agentId: "main" });

        // 2. 写入独立活动、独立记忆、独立文件账本
        await mutateActivitiesState((cur) => {
            const { nextState, activity } = applyCreateActivity(cur, {
                title: "评审 Spaces 架构",
                summary: "正在做第二轮验收",
                status: "needs_attention",
                attentionReason: "等待主人确认最终接口",
                files: ["src/extensions/spaces/index.ts"],
            });
            return { nextState, result: activity, changed: true };
        }, h.ctx);
        writeFamiliarDocument("user", "# 画像\n偏好先自测再交付", readFamiliarDocument("user",h.ctx).revision,h.ctx);
        writeFileSync(join(familiarMemoryDir(h.ctx),"scene_blocks","workflow.md"),"# workflow\n\n- 项目采用 TypeScript 严格模式");
        await recordFamiliarEpisode(
            {
                agentId: "main",
                sessionId: first.sessionId,
                user: "记住不要把半成品发给我",
                assistant: "明白，先让独立子代理截图验收通过再汇报。",
            },
            h.ctx,
        );
        const artifactPath = join(h.root, "review.md");
        writeFileSync(artifactPath, "# Review");
        await publishFamiliarFile({ path: artifactPath, label: "Spaces 评审", description: "架构评审报告" }, h.ctx);

        // 确认全部文件落在 extension-data/familiar 下（含 profile.json），而非 agents/main 或宿主 application.json
        expect(existsSync(familiarProfilePath(h.ctx))).toBe(true);
        expect(existsSync(activitiesFilePath(h.ctx))).toBe(true);
        expect(existsSync(familiarPersonaPath(h.ctx))).toBe(true);
        expect(existsSync(familiarEpisodesPath(h.ctx))).toBe(true);
        expect(existsSync(filesLedgerPath(h.ctx))).toBe(true);
        expect(familiarMemoryDir(h.ctx)).toContain(join("extension-data", "familiar", "memory"));
        expect(existsSync(join(h.root, "agents", "main", "memory"))).toBe(false);
        expect(h.ctx.config.get()).toEqual({});

        // 验证自定义头像直接落盘为 extension-data/familiar/avatar.png，读取时无损还原 dataURL
        const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
        writeFamiliarConfig({ avatarId: "custom", customAvatar: tinyPng }, h.ctx);
        expect(existsSync(join(h.dataDir, "avatar.png"))).toBe(true);
        const profileOnDisk = JSON.parse(readFileSync(familiarProfilePath(h.ctx), "utf-8")) as { customAvatarFile?: string };
        expect(profileOnDisk.customAvatarFile).toBe("avatar.png");
        const profileBytes = readFileSync(familiarProfilePath(h.ctx));
        const avatarBytes = readFileSync(join(h.dataDir, "avatar.png"));
        expect(readFamiliarConfig(h.ctx).customAvatar).toBe(tinyPng);
        expect(readFileSync(familiarProfilePath(h.ctx))).toEqual(profileBytes);
        expect(readFileSync(join(h.dataDir, "avatar.png"))).toEqual(avatarBytes);

        // 3. 换绑到 coder：旧隐藏会话被中止并删除，开启全新会话
        const rebound = await rebindFamiliarAgent("coder", undefined, h.ctx);
        expect(rebound.oldSessionId).toBe(first.sessionId);
        expect(rebound.sessionId).not.toBe(first.sessionId);
        expect(rebound.config.boundAgentId).toBe("coder");
        expect(h.aborted).toContain(first.sessionId);
        expect(h.deleted).toContain(first.sessionId);

        // 4. 换绑后：独立活动、独立记忆（画像/场景块/对话流水）与文件账本全部保留！
        const acts = readActivitiesStateSync(h.ctx).activities;
        expect(acts).toHaveLength(1);
        expect(acts[0]!.title).toBe("评审 Spaces 架构");

        const memOverview = readMemoryOverview(h.ctx);
        expect(memOverview.hasPersona).toBe(true);
        expect(memOverview.sceneCount).toBe(1);
        expect(memOverview.episodeCount).toBe(1);

        const hits = await searchFamiliarMemory("半成品", 5, h.ctx);
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]!.source).toBe("episode");

        expect(readFileLedgerSync(h.ctx).some((f) => f.path === artifactPath)).toBe(true);

        // 5. 新会话的运行时上下文自动带入独立记忆、自定义准则与未完成活动面板，而普通会话零注入
        const promptForFamiliar = await buildFamiliarRuntimeInstruction(rebound.sessionId, h.ctx);
        expect(promptForFamiliar).toContain("小鸮");
        expect(promptForFamiliar).toContain("验收后再汇报");
        expect(promptForFamiliar).toContain("评审 Spaces 架构");
        expect(promptForFamiliar).toContain("偏好先自测再交付");
        expect(promptForFamiliar).toContain("workflow.md");
        expect(promptForFamiliar).not.toContain("mode=background");

        const promptForRegular = await buildFamiliarRuntimeInstruction(encodeSessionId("coder", 999), h.ctx);
        expect(promptForRegular).toBeUndefined();

        const injected = injectFamiliarContextIntoMessages(
            [{ role: "user", content: "现在什么进度", timestamp: 1 } as never],
            promptForFamiliar!,
        );
        expect(injected).toHaveLength(1);
        expect(String(injected![0]!.content)).toContain("<familiar_runtime_context>");
    });

    it("工具面严格隔离普通会话，且在陪伴精灵会话中完整支持活动与独立记忆读写检索", async () => {
        const ensured = await ensureFamiliarSession({ agentId: "main", name: "Dot" }, h.ctx);
        const convId = Number(ensured.sessionId.split("-").pop());

        const actTool = familiarExtension.tools!.find((t) => t.name === "familiar_activity")!;
        const memTool = familiarExtension.tools!.find((t) => t.name === "familiar_memory")!;

        // 普通会话调用被拒绝
        const regularApi = { conversationId: 999, __agentId: "main" } as never;
        const deniedAct = await actTool.execute({ action: "list" }, regularApi, BACKGROUND_CONTEXT);
        expect((deniedAct.details as { error?: string }).error).toBe("not_familiar_session");
        const deniedMem = await memTool.execute({ action: "overview" }, regularApi, BACKGROUND_CONTEXT);
        expect((deniedMem.details as { error?: string }).error).toBe("not_familiar_session");

        // 陪伴精灵会话正常执行
        const famApi = { conversationId: convId, __agentId: "main" } as never;
        writeFamiliarDocument("memory","Curated manual fact",readFamiliarDocument("memory",h.ctx).revision,h.ctx);
        writeFamiliarConfig({memorySyncEnabled:false},h.ctx);
        const curated=await memTool.execute({action:"read_document",document:"memory"},famApi,BACKGROUND_CONTEXT);
        expect(JSON.stringify(curated.output)).toContain("Curated manual fact");
        for (const id of ["identity","soul","user","memory"] as const) {
            const prefix=id==="identity"?"Name: Dot\n":"";
            const text=prefix+"界".repeat(8000-prefix.length)+"😀TAIL";
            writeFamiliarDocument(id,text,readFamiliarDocument(id,h.ctx).revision,h.ctx);
            const first=await memTool.execute({action:"read_document",document:id},famApi,BACKGROUND_CONTEXT);
            expect(first.details).toMatchObject({ok:true,id,nextOffset:8000,total:8005});
            expect(JSON.stringify(first.output)).not.toContain("TAIL");
            const second=await memTool.execute({action:"read_document",document:id,offset:8000,limit:1},famApi,BACKGROUND_CONTEXT);
            expect(JSON.stringify(second.output)).toContain("😀");
            expect(second.details).toMatchObject({ok:true,nextOffset:8001});
            const third=await memTool.execute({action:"read_document",document:id,offset:8001,limit:4},famApi,BACKGROUND_CONTEXT);
            expect(JSON.stringify(third.output)).toContain("TAIL");
            expect(third.details).toMatchObject({ok:true,nextOffset:null});
        }
        expect((await memTool.execute({action:"read_document",document:"../profile.json"},famApi,BACKGROUND_CONTEXT)).details).toMatchObject({ok:false});
        expect((await memTool.execute({action:"read_document",document:"soul",limit:8001},famApi,BACKGROUND_CONTEXT)).details).toMatchObject({ok:false});
        writeFamiliarDocument("memory","api_key: a123456789\nVisible fact",readFamiliarDocument("memory",h.ctx).revision,h.ctx);
        const secret=await memTool.execute({action:"read_document",document:"memory",offset:20},famApi,BACKGROUND_CONTEXT);
        expect(secret.details).toMatchObject({ok:false});
        expect(JSON.stringify(secret.output)).not.toContain("Visible fact");
        writeFamiliarDocument("memory","Curated manual fact",readFamiliarDocument("memory",h.ctx).revision,h.ctx);

        writeFamiliarDocument("identity","Name: Dot\n",readFamiliarDocument("identity",h.ctx).revision,h.ctx);
        writeFamiliarDocument("soul","",readFamiliarDocument("soul",h.ctx).revision,h.ctx);
        writeFamiliarDocument("user","",readFamiliarDocument("user",h.ctx).revision,h.ctx);
        const autoDenied=await memTool.execute({action:"list_records"},famApi,BACKGROUND_CONTEXT);
        expect(autoDenied.details).toMatchObject({error:"memory_disabled"});
        const ordinaryDenied=await memTool.execute({action:"read_document",document:"memory"},regularApi,BACKGROUND_CONTEXT);
        expect(ordinaryDenied.details).toMatchObject({error:"not_familiar_session"});
        writeFamiliarConfig({memorySyncEnabled:true},h.ctx);

        const created = await actTool.execute(
            {
                action: "create",
                title: "修复地图拼接",
                summary: "正在第一轮自测",
                files: ["Assets/Maps/Forest.png"],
            },
            famApi,
            BACKGROUND_CONTEXT,
        );
        const actId = (created.details as { id: string }).id;
        expect(readFileLedgerSync(h.ctx)).toEqual([]);
        const artifact = join(h.root, "forest.html");
        writeFileSync(artifact, "<html></html>");
        const deniedDir = await actTool.execute({ action: "publish_file", file_path: h.root, file_label: "目录", file_description: "不是成果" }, famApi, BACKGROUND_CONTEXT);
        expect((deniedDir.details as { ok: boolean }).ok).toBe(false);
        const published = await actTool.execute({ action: "publish_file", id: actId, file_path: artifact, file_label: "森林试玩", file_description: "可玩的森林白盒" }, famApi, BACKGROUND_CONTEXT);
        expect((published.details as { ok: boolean }).ok).toBe(true);
        expect(readFileLedgerSync(h.ctx)).toMatchObject([{ path: artifact, label: "森林试玩", description: "可玩的森林白盒", activityId: actId }]);
        expect(actId).toBe("act_1");

        await actTool.execute(
            {
                action: "append_step",
                id: actId,
                step_title: "第一次独立验收打回",
                step_detail: "补齐木桥支撑与铁门美术",
                status: "in_progress",
            },
            famApi,
            BACKGROUND_CONTEXT,
        );

        const got = await actTool.execute({ action: "get", id: actId }, famApi, BACKGROUND_CONTEXT);
        expect((got.output[0] as { text: string }).text).toContain("第一次独立验收打回");

        await memTool.execute({ action: "upsert_record", kind: "preference", topic: "art_rules", key: "camera", content: "纯正交侧视角无透视灭点" }, famApi, BACKGROUND_CONTEXT);
        const searchRes = await memTool.execute({ action: "search", query: "正交侧视角" }, famApi, BACKGROUND_CONTEXT);
        expect((searchRes.output[0] as { text: string }).text).toContain("art_rules");
    });

    it("captures two answered durable runs even when the previous capture reads after its queued successor completed", async () => {
        const models = createModels();
        const faux = fauxProvider();
        models.setProvider(faux.provider);
        let firstStarted!: () => void;
        let finishFirst!: () => void;
        const started = new Promise<void>(resolve => { firstStarted = resolve; });
        const finish = new Promise<void>(resolve => { finishFirst = resolve; });
        faux.setResponses([
            async () => { firstStarted(); await finish; return fauxAssistantMessage([fauxText("第一轮回复")]); },
            () => fauxAssistantMessage([fauxText("第二轮回复")]),
            () => fauxAssistantMessage([fauxText("唤醒回复")]),
            () => fauxAssistantMessage([fauxText("子代理回执后的回复")]),
            () => fauxAssistantMessage([fauxText("未完成回复")], { stopReason: "aborted" }),
        ]);
        const registry = createRegistry();
        registry.install(familiarExtension);
        const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
        let releaseCapture!: () => void;
        const captureGate = new Promise<void>(resolve => { releaseCapture = resolve; });
        try {
            const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
            const sid = encodeSessionId("main", root.id);
            h.sessions.set(sid, { agentId: "main", origin: { familiar: { mode: "companion", agentId: "main" } }, meta: {} });
            writeFamiliarConfig({ boundAgentId: "main", sessionId: sid, memorySyncEnabled: true }, h.ctx);
            vi.spyOn(h.ctx.sessions, "readAgentId").mockResolvedValue("main");
            vi.spyOn(h.ctx.sessions, "readMeta").mockResolvedValue({ origin: h.sessions.get(sid)!.origin } as never);
            const origin = vi.spyOn(h.ctx.sessions, "getOrigin");
            origin.mockImplementationOnce(async () => { await captureGate; return h.sessions.get(sid)?.origin; });
            harness.resume();
            const first = await root.submit({ type: "input", content: "第一轮问题\n\n<familiar_runtime_context>\n内部注入\n</familiar_runtime_context>", whenBusy: "reject" }, BACKGROUND_CONTEXT);
            await started;
            const next = await root.submit({ type: "input", content: "第二轮问题", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
            finishFirst();
            expect((await first.wait(BACKGROUND_CONTEXT)).status).toBe("done");
            expect((await next.wait(BACKGROUND_CONTEXT)).status).toBe("done");
            await vi.waitFor(() => expect(origin).toHaveBeenCalledTimes(2));
            // The first hook is intentionally blocked until both entries of the successor are committed.
            releaseCapture();
            await vi.waitFor(() => expect(readMemoryOverview(h.ctx).episodeCount).toBe(2));
            expect(readMemoryOverview(h.ctx).recentEpisodes.map(e => [e.user, e.assistant])).toEqual(expect.arrayContaining([
                ["第一轮问题", "第一轮回复"], ["第二轮问题", "第二轮回复"],
            ]));
            const wake = await root.submit({ type: "input", content: `${FAMILIAR_WAKE_PREFIX} test`, entry: {kind:"seed.message",data:{role:"user",content:"scheduled",meta:{seedScheduled:{extensionId:"familiar",kind:"schedule"}}}}, whenBusy: "reject" }, BACKGROUND_CONTEXT);
            await wake.wait(BACKGROUND_CONTEXT);
            await vi.waitFor(() => expect(origin).toHaveBeenCalledTimes(3));
            const synthetic = await root.submit({ type: "input", content: "子代理伪用户", entry: { kind: "subagent-result" }, whenBusy: "reject" }, BACKGROUND_CONTEXT);
            await synthetic.wait(BACKGROUND_CONTEXT);
            await vi.waitFor(() => expect(origin).toHaveBeenCalledTimes(4));
            const aborted = await root.submit({ type: "input", content: "未完成问题", whenBusy: "reject" }, BACKGROUND_CONTEXT);
            expect((await aborted.wait(BACKGROUND_CONTEXT)).status).toBe("unanswered");
            const tracker = vi.mocked(h.ctx.sessions.trackRunEndWork);
            await Promise.all(tracker.mock.calls.map(([, work]) => work));
            expect(readMemoryOverview(h.ctx).episodeCount).toBe(2);
            expect(readFileLedgerSync(h.ctx)).toEqual([]);
        } finally {
            finishFirst();
            releaseCapture();
            await harness.close(BACKGROUND_CONTEXT);
        }
        expect(extractLatestFamiliarEpisode([
            { kind: "pi.user", model: [{ role: "user", content: "我的密钥 sk-1234567890abcdefghijklmnop", timestamp: 1 }] },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "好的", timestamp: 2 }] },
        ] as never[])).toBeUndefined();
    });
    it("curated document endpoints enforce exact ids, CAS and identity projection; auto memory is read-only", async () => {
        const app = new Hono();
        app.route("/api/extensions/familiar", createFamiliarRoutes());
        const path="/api/extensions/familiar";
        await ensureFamiliarSession({agentId:"main",name:"Dot"},h.ctx);
        const identity=await app.request(path+"/documents/identity");
        expect(identity.status).toBe(200);
        const {payload:doc}=await identity.json() as {payload:{content:string;revision:string}};
        const save=(content:string,revision:string)=>app.request(path+"/documents/identity",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({content,revision})});
        expect((await save("Name: Changed\nIdentity body",doc.revision)).status).toBe(200);
        expect(readFamiliarConfig(h.ctx).name).toBe("Changed");
        expect(h.sessions.get(readFamiliarConfig(h.ctx).sessionId)?.meta.title).toBe("Changed");
        expect((await save("Name: Stale",doc.revision)).status).toBe(409);
        expect((await app.request(path+"/documents/IDENTITY.md")).status).toBe(404);
        expect((await app.request(path+"/memory/records",{method:"POST",body:"{}"})).status).toBe(404);
        expect((await app.request(path+"/memory/doc",{method:"PUT",body:"{}"})).status).toBe(404);
        expect((await app.request(path+"/memory/records/id",{method:"DELETE"})).status).toBe(404);
        expect((await app.request(path+"/memory/scene/notes.md",{method:"DELETE"})).status).toBe(404);
        expect((await app.request(path+"/profile",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"Ignored",instructions:"Ignored"})})).status).toBe(200);
        expect(readFamiliarConfig(h.ctx).name).toBe("Changed");
        const updateMeta = vi.spyOn(h.ctx.sessions,"updateMeta");
        try {
            const settings = await app.request(path+"/settings",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({avatarId:"sprout",memorySyncEnabled:false})});
            expect(settings.status).toBe(200);
            expect(readFamiliarConfig(h.ctx)).toMatchObject({avatarId:"sprout",memorySyncEnabled:false,name:"Changed"});
            expect(updateMeta).not.toHaveBeenCalled();
        } finally { updateMeta.mockRestore(); }
        await ensureFamiliarSession({agentId:"main",name:"Ignored"},h.ctx);
        expect(readFamiliarConfig(h.ctx).name).toBe("Changed");
    });

    it("does not inject retired context when a rebind occurs after request assembly", async () => {
        const current = await ensureFamiliarSession({agentId:"main"},h.ctx);
        const conversationId=Number(current.sessionId.split("-").pop());
        const handler=familiarExtension.hooks!.find(reg=>reg.task==="pi.generation")!.handlers.beforeRequest!;
        const request={messages:[{role:"user",content:"question"}]};
        const fire=()=>handler(request as never,{conversationId,__agentId:"main"} as never,BACKGROUND_CONTEXT);
        expect(JSON.stringify(await fire())).toContain("familiar_runtime_context");
        expect(JSON.stringify(request)).not.toContain("familiar_runtime_context");
        let entered!:()=>void, release!:()=>void;
        const start=new Promise<void>(resolve=>{entered=resolve;});
        const gate=new Promise<void>(resolve=>{release=resolve;});
        const real=familiarSessionModule.buildFamiliarRuntimeInstruction;
        const spy=vi.spyOn(familiarSessionModule,"buildFamiliarRuntimeInstruction").mockImplementationOnce(async (...args)=>{
            const instruction=await real(...args);
            entered();
            await gate;
            return instruction;
        });
        try {
            const pending=fire();
            await start;
            writeFamiliarConfig({boundAgentId:"coder",sessionId:encodeSessionId("coder",999)},h.ctx);
            release();
            expect(await pending).toBeUndefined();
            expect(JSON.stringify(request)).not.toContain("familiar_runtime_context");
        } finally { release();spy.mockRestore(); }
    });

    it("REST 路由：PUT /settings 换绑必须显式 confirmRebind:true；支持 /memory/search 与活动 CRUD", async () => {
        const app = new Hono();
        app.route("/api/extensions/familiar", createFamiliarRoutes());

        // 1. 首次通过 /ensure 绑定 main
        const ensureRes = await app.request("/api/extensions/familiar/ensure", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agentId: "main", name: "Dot" }),
        });
        expect(ensureRes.status).toBe(200);

        // 2. 不带 confirmRebind 试图换绑到 coder → 必须拒绝（400）
        const rejectRes = await app.request("/api/extensions/familiar/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ boundAgentId: "coder", name: "Dot" }),
        });
        expect(rejectRes.status).toBe(400);

        // 3. 带 confirmRebind: true 换绑成功
        const okRes = await app.request("/api/extensions/familiar/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ boundAgentId: "coder", name: "Dot", confirmRebind: true }),
        });
        expect(okRes.status).toBe(200);
        const okJson = ((await okRes.json()) as { payload: { rebound: boolean; config: { boundAgentId: string } } }).payload;
        expect(okJson.rebound).toBe(true);
        expect(okJson.config.boundAgentId).toBe("coder");

        // 4. 独立记忆写入与搜索接口
        const remRes = await app.request("/api/extensions/familiar/memory/remember", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ topic: "prefs", content: "喜欢像素风猫头鹰图标" }),
        });
        expect(remRes.status).toBe(404);
        writeFileSync(join(familiarMemoryDir(h.ctx),"scene_blocks","prefs.md"),"# prefs\n\n- 喜欢复古猫头鹰图标");

        const searchRes = await app.request("/api/extensions/familiar/memory/search?q=%E7%8C%AB%E5%A4%B4%E9%B9%B0");
        expect(searchRes.status).toBe(200);
        const searchJson = ((await searchRes.json()) as { payload: { hits: Array<{ label: string }> } }).payload;
        expect(searchJson.hits.some((x) => x.label === "scene_blocks/prefs.md")).toBe(true);

        // 5. 活动创建与追加节点（纯函数与 REST 双验证）
        const createActRes = await app.request("/api/extensions/familiar/activities", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: "测试活动", summary: "初始摘要" }),
        });
        expect(createActRes.status).toBe(200);
        const createdAct = ((await createActRes.json()) as { payload: { activity: { id: string } } }).payload;
        const stepRes = await app.request(`/api/extensions/familiar/activities/${createdAct.activity.id}/steps`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: "完成验收", status: "completed" }),
        });
        expect(stepRes.status).toBe(200);

        // 纯 reducer 额外断言
        const s1 = applyCreateActivity({ activities: [], nextSeq: 1, rev: 0 }, { title: "A" });
        const s2 = applyAppendStep(s1.nextState, { id: s1.activity.id, stepTitle: "B", status: "completed" });
        expect(s2.activity?.status).toBe("completed");
        expect(s2.activity?.steps).toHaveLength(2);
    });

    it("manifest 与前端 UI 契约守护：仅使用 sidebar-page（无 sidebar-section）、隐藏会话声明、换绑提示与确认", () => {
        const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
        const pkg = JSON.parse(
            readFileSync(join(repoRoot, "src", "extensions", "familiar", "package.json"), "utf-8"),
        ) as {
            pi: {
                id: string;
                sessionOrigins: Record<string, { hiddenFromListings?: boolean; bindOwner?: boolean }>;
                views: Array<{ slot: string; id: string; hideHeaderBorder?: boolean; overlayHeader?: boolean }>;
            };
        };

        expect(pkg.pi.id).toBe("familiar");
        expect(pkg.pi.sessionOrigins.familiar?.hiddenFromListings).toBe(true);
        // 严禁设置 bindOwner: true（陪伴精灵使用原生隐藏会话，无 SessionDriver；设 bindOwner 会触发 503 missingDriver）
        expect(pkg.pi.sessionOrigins.familiar?.bindOwner).not.toBe(true);

        const slots = pkg.pi.views.map((v) => v.slot);
        expect(slots).toContain("sidebar-page");
        expect(slots).not.toContain("sidebar-section");
        expect(slots).toContain("extension-settings");
        expect(slots).not.toContain("workspace-tab");
        expect(slots).toContain("chat-header-center");
        expect(slots).toContain("chat-mobile-top");
        expect(pkg.pi.views.filter(v => v.hideHeaderBorder === true).map(v => v.slot)).toEqual(["chat-mobile-top"]);
        expect(pkg.pi.views.filter(v => v.overlayHeader === true).map(v => v.slot)).toEqual(["chat-mobile-top"]);
        expect(slots).not.toContain("chat-header-action");

        const settingsSrc = readFileSync(
            join(repoRoot, "src", "extensions", "familiar", "ui-src", "FamiliarSettingsPanel.vue"),
            "utf-8",
        );
        expect(settingsSrc).toContain("换绑会清空聊天记录");
        expect(settingsSrc).toContain("confirmRebind: true");
        expect(settingsSrc).toContain("ctx.ui.confirm");
    });

    it("does not read or migrate legacy application.json configuration on activation or read", () => {
        const legacyHarness = createTestHarness();
        const oldConfig = {
            boundAgentId: "main", sessionId: "main-52187", name: "Legacy name",
            avatarId: "sprout", instructions: "Legacy instructions", memorySyncEnabled: false,
        };
        legacyHarness.ctx.config.update(() => oldConfig);
        const get = vi.spyOn(legacyHarness.ctx.config, "get");
        const update = vi.spyOn(legacyHarness.ctx.config, "update");
        activate(legacyHarness.ctx);
        expect(readFamiliarConfig(legacyHarness.ctx)).toMatchObject({
            boundAgentId: "", sessionId: "", name: "Dot", avatarId: "owl",
            instructions: "", memorySyncEnabled: true,
        });
        expect(get).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(existsSync(familiarProfilePath(legacyHarness.ctx))).toBe(false);
        expect(legacyHarness.ctx.config.get()).toEqual(oldConfig);
    });
    it("does not read or rewrite legacy inline avatar data", () => {
        writeFamiliarConfig({}, h.ctx);
        const path = familiarProfilePath(h.ctx);
        const inline = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
        const old = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), avatarId: "custom", customAvatar: inline });
        writeFileSync(path, old);
        expect(readFamiliarConfig(h.ctx).customAvatar).toBeUndefined();
        expect(readFileSync(path, "utf8")).toBe(old);
        expect(existsSync(join(h.dataDir, "avatar.png"))).toBe(false);
    });
    it("ensure cannot bypass a change of host Agent or relabel an ordinary native session", async () => {
        const first = await ensureFamiliarSession({ agentId: "main" }, h.ctx);
        await expect(ensureFamiliarSession({ agentId: "coder" }, h.ctx)).rejects.toThrow(/换绑/);
        expect(readFamiliarConfig(h.ctx).sessionId).toBe(first.sessionId);
        const ordinary = encodeSessionId("main", 999);
        h.sessions.set(ordinary, { agentId: "main", origin: {}, meta: { title: "Ordinary" } });
        writeFamiliarConfig({ sessionId: ordinary }, h.ctx);
        const repaired = await ensureFamiliarSession(undefined, h.ctx);
        expect(repaired.sessionId).not.toBe(ordinary);
        expect(h.sessions.get(ordinary)?.origin).toEqual({});
        expect(h.sessions.get(ordinary)?.meta.title).toBe("Ordinary");
        writeFamiliarConfig({ sessionId: ordinary }, h.ctx);
        await rebindFamiliarAgent("coder", undefined, h.ctx);
        expect(h.aborted).not.toContain(ordinary);
        expect(h.deleted).not.toContain(ordinary);
    });

    it("failed replacement keeps existing familiar conversation intact", async () => {
        const first = await ensureFamiliarSession({ agentId: "main" }, h.ctx);
        const create = vi.spyOn(h.ctx.sessions, "new").mockRejectedValueOnce(new Error("cannot provision"));
        try {
            await expect(rebindFamiliarAgent("coder", undefined, h.ctx)).rejects.toThrow("cannot provision");
            expect(readFamiliarConfig(h.ctx).sessionId).toBe(first.sessionId);
            expect(h.deleted).not.toContain(first.sessionId);
            expect(h.aborted).not.toContain(first.sessionId);
        } finally { create.mockRestore(); }
    });

    it("profile commit failure preserves old chat, plans and authorization", async () => {
        const first = await ensureFamiliarSession({ agentId: "main" }, h.ctx);
        const source = createFamiliarEventSource(h.ctx, { title: "Relay", kind: "message", policy: "record" });
        const [plan] = applyFamiliarWakeAction({ action: "create", title: "Later", prompt: "Review", runAt: new Date(Date.now() + 60_000).toISOString() }, h.ctx);
        const write = vi.spyOn(familiarConfigModule, "writeFamiliarConfig").mockImplementationOnce(() => { throw new Error("profile commit failed"); });
        try {
            await expect(rebindFamiliarAgent("coder", undefined, h.ctx)).rejects.toThrow("profile commit failed");
            expect(readFamiliarConfig(h.ctx).sessionId).toBe(first.sessionId);
            expect(readFamiliarConfig(h.ctx).pendingRetirement).toBeUndefined();
            expect(h.deleted).not.toContain(first.sessionId);
            expect(h.aborted).not.toContain(first.sessionId);
            expect(readFamiliarWakePlans(h.ctx).find(p => p.id === plan!.id)?.status).toBe("active");
            expect(listFamiliarEvents(h.ctx).sources.find(s => s.id === source.id)?.enabled).toBe(true);
        } finally { write.mockRestore(); }
    });

    it("retirement failure after profile commit preserves old chat and durable retry marker", async () => {
        const first = await ensureFamiliarSession({ agentId: "main" }, h.ctx);
        const [plan] = applyFamiliarWakeAction({ action: "create", title: "Old plan", prompt: "Review", runAt: new Date(Date.now() + 60_000).toISOString() }, h.ctx);
        const source = createFamiliarEventSource(h.ctx, { title: "Relay", kind: "message", policy: "record" });
        const cancel = vi.fn().mockImplementationOnce(async () => {
            expect(h.aborted).toContain(first.sessionId);
            throw new Error("cancel failed");
        }).mockResolvedValue(undefined);
        Object.defineProperty(h.ctx.sessions, "withSessionDocs", { value: cancel, configurable: true });
        await expect(rebindFamiliarAgent("coder", undefined, h.ctx)).rejects.toThrow(/cancel failed/);
        const config = readFamiliarConfig(h.ctx);
        expect(config.boundAgentId).toBe("coder");
        expect(config.sessionId).not.toBe(first.sessionId);
        expect(config.pendingRetirement).toEqual({ agentId: "main", sessionId: first.sessionId });
        const pendingState = await familiarSessionModule.buildFamiliarStatePayload(undefined, h.ctx);
        expect(pendingState.sessionExists).toBe(true);
        expect(getExistingFamiliarRoute(pendingState)).toBeUndefined();
        expect(h.deleted).not.toContain(first.sessionId);
        expect(h.aborted).toContain(first.sessionId);
        expect(readFamiliarWakePlans(h.ctx).find(p => p.id === plan!.id)?.status).toBe("paused");
        expect(listFamiliarEvents(h.ctx).sources.find(s => s.id === source.id)?.enabled).toBe(false);
        await recoverFamiliarRetirement(h.ctx);
        expect(h.deleted).toContain(first.sessionId);
        expect(readFamiliarConfig(h.ctx).pendingRetirement).toBeUndefined();
        expect(readFamiliarConfig(h.ctx).sessionId).toBe(config.sessionId);
        const settledState = await familiarSessionModule.buildFamiliarStatePayload(undefined, h.ctx);
        expect(getExistingFamiliarRoute(settledState)).toBe(`/chat/${encodeURIComponent(config.sessionId)}`);
        expect(getExistingFamiliarRoute({ ...settledState, sessionExists: false })).toBeUndefined();
    });

    it("supports optional memoryModel config with backward compatibility, validation, clearing, and settings modelGroups", async () => {
        const app = new Hono();
        app.route("/api/extensions/familiar", createFamiliarRoutes());
        const path = "/api/extensions/familiar";
        await ensureFamiliarSession({ agentId: "main", name: "Dot" }, h.ctx);

        // 向后兼容：旧 profile.json 无 memoryModel 字段 → 视为跟随会话模型 (undefined)
        expect(readFamiliarConfig(h.ctx).memoryModel).toBeUndefined();

        // 挂载授权 chat 模型目录，验证 GET /settings 返回按提供商排序的 modelGroups
        (h.ctx as unknown as { models: Record<string, unknown> }).models = {
            ensureBuilt: vi.fn(async () => {}),
            listAuthorizedCatalog: vi.fn(async (opts?: { type?: string }) => {
                expect(opts).toEqual({ type: "chat" });
                return [
                    { provider: "zeta", models: [{ id: "z-1", name: "Zeta One" }] },
                    { provider: "alpha", models: [{ id: "a-mini", name: "Alpha Mini" }] },
                ];
            }),
        };

        const getRes = await app.request(path + "/settings");
        expect(getRes.status).toBe(200);
        const getPayload = (await getRes.json()).payload as {
            config: { memoryModel?: { provider: string; modelId: string } };
            modelGroups: Array<{ provider: string; models: Array<{ id: string; name: string }> }>;
        };
        expect(getPayload.config.memoryModel).toBeUndefined();
        expect(getPayload.modelGroups).toEqual([
            { provider: "alpha", models: [{ id: "a-mini", name: "Alpha Mini" }] },
            { provider: "zeta", models: [{ id: "z-1", name: "Zeta One" }] },
        ]);

        // PUT /settings 保存固定模型，且 GET /state 返回的 config 带上该字段
        const putRes = await app.request(path + "/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ memoryModel: { provider: "alpha", modelId: "a-mini" } }),
        });
        expect(putRes.status).toBe(200);
        const putPayload = (await putRes.json()).payload as {
            config: { memoryModel?: { provider: string; modelId: string } };
            modelGroups: unknown[];
        };
        expect(putPayload.config.memoryModel).toEqual({ provider: "alpha", modelId: "a-mini" });
        expect(putPayload.modelGroups).toHaveLength(2);
        expect(readFamiliarConfig(h.ctx).memoryModel).toEqual({ provider: "alpha", modelId: "a-mini" });

        const stateRes = await app.request(path + "/state");
        expect(stateRes.status).toBe(200);
        const state = (await stateRes.json()).payload;
        expect(state.config.memoryModel).toEqual({ provider: "alpha", modelId: "a-mini" });
        expect(state.capabilities).toEqual({
            agentId: "main", agentName: h.ctx.agents.getDisplayName("main"),
            workspaceDir: h.ctx.paths.resolveWorkspaceDir(h.ctx.agents.load("main")),
            skillsCount: 1, toolsCount: 2,
        });

        // 非法值被拒绝（控制字符 / 缺字段 / provider 含斜杠 / 超长）
        for (const bad of [
            { provider: "bad\nprov", modelId: "m1" },
            { provider: "bad/prov", modelId: "m1" },
            { provider: "alpha", modelId: "" },
            { provider: "a".repeat(65), modelId: "m1" },
            "no-slash",
            123,
        ]) {
            const badRes = await app.request(path + "/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ memoryModel: bad }),
            });
            expect(badRes.status).toBe(400);
        }
        // 非法请求未破坏原有配置
        expect(readFamiliarConfig(h.ctx).memoryModel).toEqual({ provider: "alpha", modelId: "a-mini" });

        // 传 null / 空串清除固定模型 → 恢复跟随会话模型
        const clearRes = await app.request(path + "/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ memoryModel: null }),
        });
        expect(clearRes.status).toBe(200);
        expect((await clearRes.json()).payload.config.memoryModel).toBeUndefined();
        expect(readFamiliarConfig(h.ctx).memoryModel).toBeUndefined();

        // 直接写配置亦支持设置与清除
        writeFamiliarConfig({ memoryModel: { provider: "zeta", modelId: "z-1" } }, h.ctx);
        expect(readFamiliarConfig(h.ctx).memoryModel).toEqual({ provider: "zeta", modelId: "z-1" });
        writeFamiliarConfig({ memoryModel: undefined }, h.ctx);
        expect(readFamiliarConfig(h.ctx).memoryModel).toBeUndefined();
    });

});

describe("familiar native interaction mode and memory", () => {
    let h: HarnessState;

    beforeEach(() => {
        h = createTestHarness();
        activate(h.ctx);
    });
    afterEach(() => {
        setFamiliarContext(undefined);
    });

    it("declares messaging as the origin's default without providing a private receiver or flush task", () => {
        const manifest = JSON.parse(readFileSync(new URL("../../../src/extensions/familiar/package.json", import.meta.url), "utf8"));
        const origin = manifest.pi.sessionOrigins.familiar;
        expect(origin.defaultInteractionMode).toBe("messaging");
        expect(origin.capabilities).not.toHaveProperty("messaging");
        expect((familiarExtension.tasks ?? []).map(task => task.definition.name)).toEqual(["seed.familiar.wake"]);
        expect(activate(h.ctx).contributions).not.toHaveProperty("messaging");
    });
    it("queries memory with the whole trailing user batch, not only the last message", async () => {
        const ensured = await ensureFamiliarSession({ agentId: "main", name: "Dot" }, h.ctx);
        const convId = Number(ensured.sessionId.split("-").pop());
        const handler = familiarExtension.hooks!.find(reg => reg.task === "pi.generation")!.handlers.beforeRequest!;
        const spy = vi.spyOn(familiarSessionModule, "buildFamiliarRuntimeInstruction");
        try {
            await handler({
                messages: [
                    { role: "system", content: "sys" },
                    { role: "user", content: "第一句" },
                    { role: "user", content: "第二句" },
                    { role: "assistant", content: "旧回复" },
                    { role: "user", content: "第三句" },
                    { role: "user", content: "第四句" },
                ],
            } as never, { conversationId: convId, __agentId: "main" } as never, BACKGROUND_CONTEXT);
            expect(spy).toHaveBeenCalledWith(ensured.sessionId, h.ctx, "第三句\n第四句");
        } finally { spy.mockRestore(); }
    });
});
