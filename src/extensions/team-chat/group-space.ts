/**
 * 群空间（group-space）：**群 = hub agent 库内的一条会话**（共享库形态，
 * 2026-11-18 主人裁决：核心代码不被扩展影响，AgentConfig 无 kind——全部收束
 * 到扩展内；这也是方案最初共识「群聊=一个会话」的回归）。
 *
 * 架构：
 * - 扩展惰性 ensure 一个固定 hub agent（team-chat-hub，目录标记文件防撞名）；
 * - 建群 = hub 库 newSession 壳会话 + TeamGroupDoc 初始化（群名唯一权威
 *   =SeedMeta.title，doc 无 name 字段）；
 * - 群列表 = 通用活跃会话列表（/api/sessions 已含群行：sessionCategory:
 *   "group" 由下方 origin provider 声明；listSessions 天然排除 task-owned
 *   子会话与软删会话）；
 * - 解散 = 纯软删（对齐普通会话生命周期）：abort 在飞 + 壳会话软删进回收站；
 *   成员子会话（inline 与 agent 引用统一挂 hub 库长活锚/任务树）随死树
 *   连坐删，不散落其他 agent 库；
 * - 群壳会话声明分类 category:"group"（origin provider：纯镜像判定）：群行
 *   回归通用列表（列表统一后不再隐藏），pin/archive/restore 等生命
 *   周期操作全部可用（归档群进归档桶）；
 * - 群的 SQLite 与「bot 是谁」无关：成员只是 doc 里的引用/内联定义，hub 库
 *   是全部群的唯一宿主（单库故障半径与共享并行的取舍记录在方案备选 ADR）。
 */
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

import { decodeSessionId, encodeSessionId } from "@seedagent/sdk";
import { getTeamChatContext } from "./ctx.js";
import { HUB_AGENT_ID } from "./group-constants.js";
import { TeamGroupDoc, normalizeGroupDoc, type TeamGroupState } from "./group-doc.js";
import { notifyGroupStream } from "./stream-hub.js";
import type { GroupExecutionMode, GroupMemberDoc, GroupMemberInput } from "./types.js";

// hub agent 固定 id（两仓契约：客户端归桶判定同款常量）——单一事实源在 ./group-constants.ts
export { HUB_AGENT_ID };

const CTX: Context = BACKGROUND_CONTEXT;

const deletingGroupSessions = new Set<string>();
const abortInFlight = new Map<string, Promise<void>>();

/** 按逆序（队尾 waiting → 队首 running）中止群聊所有在飞回合任务并通知流通道收尾，避免先杀队首唤醒后续排队项。 */
async function abortQueueReverseAndCloseStream(sessionId: string): Promise<void> {
    const existing = abortInFlight.get(sessionId);
    if (existing) return existing;
    const promise = (async () => {
        const state = await readGroupDoc(sessionId);
        if (!state || state.queue.length === 0) return;
        const taskIds = state.queue.map((item) => item.taskId);
        await getTeamChatContext().sessions.withAgentDocs(HUB_AGENT_ID, async (harness) => {
            for (let i = taskIds.length - 1; i >= 0; i -= 1) {
                try {
                    await harness.abortTask(Number(taskIds[i]) as TaskId, CTX);
                } catch (err) {
                    getTeamChatContext().log.warn(`[team-chat] abortQueueReverse: abort task ${taskIds[i]} failed: ${err}`, sessionId);
                }
            }
        });
        notifyGroupStream(sessionId, { kind: "state", data: { busy: false, queueLength: 0, queue: [] } });
        notifyGroupStream(sessionId, { kind: "done" });
    })();
    abortInFlight.set(sessionId, promise);
    try {
        await promise;
    } finally {
        if (abortInFlight.get(sessionId) === promise) {
            abortInFlight.delete(sessionId);
        }
    }
}

export async function handleGroupSessionDelete(sessionId: string, agentId: string): Promise<void> {
    if (agentId !== HUB_AGENT_ID) return;
    if (deletingGroupSessions.has(sessionId)) return;
    try {
        await abortQueueReverseAndCloseStream(sessionId);
    } catch { /* best effort */ }
}

/** hub 目录标记文件（扩展私有，agent 目录内不进任何核心类型面）：
 *  区分「扩展管理的 hub」与用户偶然自建的同名 agent。 */
function hubMarkerPath(): string {
    return join(getTeamChatContext().paths.agentDir(HUB_AGENT_ID), "team-chat-hub.json");
}

/** hub agent 的中性人格（覆写模板）：壳会话不跑 LLM，成员人格在 instructions 末位。 */
const NEUTRAL_SYSTEM_MD = `# Team Chat Hub

本 agent 是 team-chat 扩展的群聊宿主（hub）：其会话是群聊壳（消息总线），仅承载
群消息记录与回合任务，不执行任何指令。成员人格由 team-chat 扩展按成员定义注入
各子会话。
`;

const NEUTRAL_AGENTS_MD = `# AGENTS

此 agent 由 team-chat 扩展管理（群聊 hub）。请勿手动编辑或在其中直接对话。
`;

/** 惰性确保 hub agent 存在且受扩展管理。
 *  - 不存在 → agentHost.create + 标记文件 + 中性模板；
 *  - 存在且有标记 → 复用；
 *  - 存在但无标记 → 视为上次创建中断（create 与写标记间的崩溃窗口），补标记
 *    并覆写中性模板复用——用户真自建同名 agent 的概率与覆写代价记录在案。 */
/** hub 工作区：保持私有（无绑定，回落 agents/team-chat-hub/workspace）。
 *  此前版本会跟随其他 agent 最早的绝对路径项目绑定（启发式「主工作区」近似），
 *  实际把成员 agent 的工程目录（如 Unity 项目）端给群 # 补全——纯误导，已按
 *  主人裁决移除；群聊需要文件时用右栏文件 tab / 成员各自工作区。 */
export async function ensureHubAgent(): Promise<string> {
    const ctx = getTeamChatContext();
    const hubDir = ctx.paths.agentDir(HUB_AGENT_ID);
    const systemMdPath = join(hubDir, "SYSTEM.md");
    const agentsMdPath = join(hubDir, "AGENTS.md");
    if (ctx.agents.has(HUB_AGENT_ID)) {
        if (!existsSync(hubMarkerPath())) {
            ctx.log.warn(`[team-chat] hub agent exists without marker; reclaiming (interrupted init?)`, HUB_AGENT_ID);
            writeFileSync(hubMarkerPath(), JSON.stringify({ managedBy: "team-chat", createdAt: Date.now() }, null, 2), "utf-8");
            writeFileSync(systemMdPath, NEUTRAL_SYSTEM_MD, "utf-8");
            writeFileSync(agentsMdPath, NEUTRAL_AGENTS_MD, "utf-8");
        }
        // 确保 hub agent 标记为 internal（不暴露在智能体管理列表中）
        const existingCfg = ctx.agents.load(HUB_AGENT_ID);
        if (!existingCfg.internal || existingCfg.managedBy !== "team-chat") {
            existingCfg.internal = true;
            existingCfg.managedBy = "team-chat";
            ctx.agents.save(HUB_AGENT_ID, existingCfg);
        }
        return HUB_AGENT_ID;
    }
    await ctx.agents.create(HUB_AGENT_ID, { name: "群聊服务" });
    const cfg = ctx.agents.load(HUB_AGENT_ID);
    cfg.internal = true;
    cfg.managedBy = "team-chat";
    ctx.agents.save(HUB_AGENT_ID, cfg);
    writeFileSync(hubMarkerPath(), JSON.stringify({ managedBy: "team-chat", createdAt: Date.now() }, null, 2), "utf-8");
    writeFileSync(systemMdPath, NEUTRAL_SYSTEM_MD, "utf-8");
    writeFileSync(agentsMdPath, NEUTRAL_AGENTS_MD, "utf-8");
    return HUB_AGENT_ID;
}

export interface CreateGroupResult {
    /** 壳会话 sessionId（群寻址键：客户端行 id、消息宿主、回合任务 owner）。 */
    shellSessionId: string;
}

/** 建群：hub 库 newSession 壳会话 + doc 初始化（成员归一化 members[0]=群主无特权）。
 *  默认应答=群主（members[0]）：无 @ 的人消息直接由群主接（群主可 @ 其他成员安排
 *  干活——接力链自动驱动）；主人显式传 defaultResponder 时从其指定。 */
export async function createGroupSpace(input: {
    name: string;
    icon?: string;
    members: GroupMemberInput[];
    bulletin?: string;
    defaultResponder?: TeamGroupState["defaultResponder"];
    executionMode?: GroupExecutionMode;
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
}): Promise<CreateGroupResult> {
    const ctx = getTeamChatContext();
    await ensureHubAgent();
    const sessionId = await ctx.sessions.new(HUB_AGENT_ID);
    const decoded = decodeSessionId(sessionId);
    if (!decoded) throw new Error("[team-chat] shell session id decode failed");

    const members = normalizeMembers(input.members);
    const defProvider = input.defaultProvider?.trim() || undefined;
    const defModel = input.defaultModel?.trim() || undefined;
    const defThinking = input.defaultThinkingLevel?.trim() || undefined;
    await ctx.sessions.withAgentDocs(HUB_AGENT_ID, async (harness) => {
        await harness.commit(async (tx) => {
            const state = await tx.doc(TeamGroupDoc, decoded.conversationId as ConversationId);
            state.members = members;
            state.bulletin = input.bulletin ?? "";
            if (input.icon) {
                state.icon = input.icon;
            }
            state.defaultResponder = input.defaultResponder
                ?? { kind: "member", memberKey: members[0]!.key };
            state.executionMode = input.executionMode === "parallel" ? "parallel" : "sequential";
            if (defProvider && defModel) {
                state.defaultProvider = defProvider;
                state.defaultModel = defModel;
            }
            if (defThinking) {
                state.defaultThinkingLevel = defThinking;
            }
            await ctx.sessions.patchMeta(tx, decoded.conversationId as ConversationId, {
                title: input.name.trim(),
                titleSet: true,
                origin: { "team-chat": { kind: "group" } },
            });
        }, CTX);
    });
    return { shellSessionId: sessionId };
}

/** 解散：停 queue 在飞 → 壳会话软删。成员子会话（inline 与 agent 引用统一）
 *  全挂 hub 库长活锚/任务树：软删不碰 task-owned 子会话（不可见孤儿），
 *  清空回收站 purge 时随壳死树连坐删——数据生命周期与群完全同构，不散落
 *  其他 agent 库（不污染成员 agent 前台列表、不膨胀）。 */
export async function destroyGroupSpace(shellSessionId: string): Promise<void> {
    deletingGroupSessions.add(shellSessionId);
    try {
        try {
            await abortQueueReverseAndCloseStream(shellSessionId);
        } catch (err) {
            getTeamChatContext().log.warn(`[team-chat] dissolve: stop in-flight failed (continuing): ${err}`, shellSessionId);
        }
        // 壳会话软删（对齐普通会话：群行进回收站，可恢复；物理清除=清空回收站时
        // 的 purge，成员子树随死树连坐删）
        await getTeamChatContext().sessions.deleteMany([shellSessionId]);
    } finally {
        deletingGroupSessions.delete(shellSessionId);
    }
}

/** 读群 doc（归一化防御；无 doc 返回 undefined）。 */
export async function readGroupDoc(shellSessionId: string): Promise<TeamGroupState | undefined> {
    const state = await getTeamChatContext().sessions.withSessionDocs(shellSessionId, async (harness, conversationId) => {
        const snapshot = await harness.snapshot(TeamGroupDoc, conversationId, CTX);
        return snapshot as TeamGroupState | undefined;
    });
    return state === undefined ? undefined : normalizeGroupDoc(state);
}

/** 读群 doc + 群名（GET 详情用）：doc 与 SeedMeta.title 同一事务快照——分两次
 *  开 withSessionDocs 会非同刻（改名与详情并发时名与 doc 漂移）且多付一次锁。
 *  无 doc 返回 undefined（与 readGroupDoc 同语义）。 */
export async function readGroupDetail(
    shellSessionId: string,
): Promise<{ state: TeamGroupState; title: string | undefined } | undefined> {
    const ctx = getTeamChatContext();
    return ctx.sessions.withSessionDocs(shellSessionId, async (harness, conversationId) => {
        const snapshot = await harness.snapshot(TeamGroupDoc, conversationId, CTX);
        if (snapshot === undefined) return undefined;
        const meta = await ctx.sessions.readMeta(harness, conversationId, CTX);
        return { state: normalizeGroupDoc(snapshot as TeamGroupState), title: meta?.title as string | undefined };
    });
}

/** 成员归一化：key 唯一（inline=in-<sha8(name)>、agent=ag-<agentId>；重名加序号）。
 *  PATCH 变更成员后重跑同款归一（保 key 稳定：同名同源重归一不换 key）。 */
export function normalizeMembers(members: readonly GroupMemberInput[]): GroupMemberDoc[] {
    const usedKeys = new Set<string>();
    const out: GroupMemberDoc[] = [];
    let seq = 0;
    for (const m of members) {
        // key 来源：调用方显式传入（编辑成员场景：沿用原 key 保持续会话连续）优先；
        // 否则按身份重算（agent=ag-<agentId>；inline=in-<name 哈希>）。均参与
        // usedKeys 去重（同名/重传同 key 时追加 -1/-2 序号）
        const computed = m.source.type === "agent"
            ? `ag-${m.source.agentId}`
            : `in-${createHash("sha256").update(m.name.trim()).digest("hex").slice(0, 8)}`;
        let key = m.key?.trim() || computed;
        while (usedKeys.has(key)) {
            seq += 1;
            key = `${key}-${seq}`;
        }
        usedKeys.add(key);
        // persistent 归一为严格 boolean：调用方（curl/脚本）缺省字段时 undefined 会写入
        // doc，chord 严格 JSON（copy）直接拒收——“Value contains a non-JSON undefined”
        const description = typeof m.description === "string" ? m.description.trim() : "";
        const entry: GroupMemberDoc = {
            key,
            name: m.name.trim(),
            ...(description ? { description } : {}),
            source: m.source,
            persistent: m.persistent === true,
        };
        out.push(entry);
    }
    return out;
}

/** 壳会话 conversation id（number 形态，GroupTurnTask 创建用）。 */
export function shellConversationIdOf(shellSessionId: string): number | undefined {
    const decoded = decodeSessionId(shellSessionId);
    return decoded ? Number(decoded.conversationId) : undefined;
}

/** 会话 id 基础校验（decodeSessionId 在 withSessionDocs 内兜底；路由层提前给 404）。
 *  放在 group-space（而非任一路由模块）：server-routes 与 task-history-routes
 *  同口径复用，避免两路由模块互相 import 形成环。 */
export function invalidSessionId(sessionId: string): boolean {
    return !/^[A-Za-z0-9_-]+-\d+$/.test(sessionId);
}

/** encodeSessionId 透传（turn-task 广播/提取用，收束 hub 常量）。 */
export { encodeSessionId };
