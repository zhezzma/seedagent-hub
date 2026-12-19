/**
 * deliverables 扩展 — 产出物收集（每轮 AI 回复结束时的文件变更汇报）。
 *
 * 采集模型（与主人共创的设计）：
 * - 候选来源＝只有工具输入（输出文本不作候选，v1.1 移除——grep/vitest
 *   输出列出并行会话改的文件即误报）：
 *   - write/edit 的 path 参数（高置信；write 在 tool_execution_start 时
 *     existsSync 判新建/覆盖——start 事件先于执行落盘）；
 *   - bash/powershell 命令文本中的写语法目标（rm/del/mv/cp/> 重定向等，
 *     低置信；引号区间内的命令词/重定向符是数据不是语法，不抽）；
 *   - 命令全文（含 heredoc 脚本体）的路径提及（mention，最低置信）——
 *     python/node 脚本的写动作在代码里，写语法看不见（gamer-50134 实测：
 *     python3 - <<EOF 改无 git 仓目录的 spec 文档整轮零候选）；收集撒大网、
 *     验证做裁决：cd 线索拼路径/裸名全树定位，仓内 git+mtime 门，区域外
 *     mtime 门+并行让位（详见 readme 采集模型表）；
 * - git 验证 = 最终关卡：run_end 时全仓 git status——候选 ∩ 变化表 → 报出；
 *   低置信候选 git 无变化且不在本轮提交清单 → 丢弃（只是被提到，
 *   没真改；命中本轮 commit 清单算真改过——log 是硬证据）；
 *   变化表中不在候选的文件一律不报——git/mtime 只是验证不是来源（无工具
 *   输入证据不产出；2414 实测教训：曾有的「mtime 撞窗反推脚本产出」把用户
 *   Unity 手改冒领成本轮产出，只读命令的窗口与环境写入无法区分，
 *   见 readme 已知边界）；
 * - commit 检测：AI 中途 git commit 会把变化移出 status——「候选在册但
 *   status 干净」（含高/低置信）补查 git log --since（本轮提交 →
 *   mode=commit；deleted 候选同样过 pre-state 门）。
 *
 * 汇报通道：active.postCustomMessage("deliverables", {files, summary})
 * （notify/question-render 先例；前端 DeliverablesPanel 点击 openDiff/openFile）。
 *
 * 已知边界（readme 详述）：.gitignore 区域只报不打 diff；轮内改回原样不报；
 * 脚本间接产出（拼接文件名/深链写盘/nohup 延迟写盘）不再反向兜底 → 漏报
 * （宁漏勿报：无行为证据不冒领）；rm 未跟踪文件 git 盲区（凭命令成功+文件
 * 消失直报）；子代理会话是独立 conversation，其写盘不在本观察者条目内
 * （不冒领优先，见 readme）。
 *
 * 纯函数（候选抽取/状态归并/仓发现）在 extract.ts，独立可测。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
    definePlugin,
    type ExtensionActivation,
    type ExtensionContext,
    type SessionObserverHandle,
} from "@seedagent/sdk";
import { runGit } from "./git.js";
import { parsePorcelainV1Z } from "./parse-status.js";
import { buildStatusMap, changeOf, discoverRepos, extractShellMentionedPaths, extractShellWriteTargets, isRegularFile, locateByBasenames, mtimeMs, toAbsPath, toFwd, type GitChange, type RepoTarget } from "./extract.js";

const KIND = "deliverables";

// ─── 工具认领登记（并行写入者归因裁决） ─────────────────────────────
// 会话之间独立，但同一工作区内多个会话可并行（独立 fork 的会话身份不同，
// rebindToSession 换 originId；同会话内分支切换是同实例串行——rebind 停旧
// 流，无并行竞争）。提及候选（命令文本提到 + git 脏 + mtime 落自身窗口）
// 面对的是 mtime 环境证据，分不清「我的命令期间改的」和「并行写入者同刻
// 写的」——各会话的工具执行（write/edit/shell 写目标）在 start 时刻登记
// 认领，提及门发现「已被其他会话认领」即让位（直接证据 > mtime 推定，
// 实测：并行会话的 edit 曾被 mtime 撞窗归因冒领）。write/edit 主路
// 不受影响（本会话自己的调用是直接证据）。
// 按会话分槽（槽键 = active.id，含 agentId+originId）：同一文件可被多个
// 会话同时认领（并发各改各的，各报各的）。
// 单槽会被后写者覆盖——B 的失败 edit 认领覆盖 A 的成功认领后，他方检查
// 失效，B 误报 A 的改动（窜）。认领在工具 start 时刻登记（失败调用
// 不入候选但认领保留——「我试过改它」仍是排除他人误领的证据）。
const CLAIM_TTL_MS = 30 * 60_000;
/** 未闭 shell 窗口兜底时效（2 小时）：异常会话丢失 tool_execution_end/run_end 时防止永久毒化同工作区其他会话 */
const MAX_OPEN_WINDOW_MS = 2 * 60 * 60 * 1000;
const toolClaims = new Map<string, Map<string, number>>();

// ── shell 窗口登记（提及候选的歧义让位） ──
// 提及候选的 mtime 门要求 mtime 落在本会话自己的 shell 窗口内——但并行
// 会话的窗口重叠时，mtime 分不清是谁的命令期间改的（实测 main-3816/3774
// 同步测试：3816 曾冒领 3774 的 gen.py/report.txt）。各会话的 bash/
// powershell 执行时段在此登记（start 开窗 / end+run_end+teardown 闭窗）；提及门
// 若 mtime 也落在其他会话的窗口内 → 环境证据无法区分写入者 → 不冒领
//（宁漏勿报）。
const shellWindowClaims = new Map<string, Array<{ start: number; end: number; toolCallId?: string }>>();
function isExpiredShellWindow(w: { start: number; end: number }, now: number, cutoff: number): boolean {
    return w.end === Number.POSITIVE_INFINITY ? now - w.start > MAX_OPEN_WINDOW_MS : w.end < cutoff;
}
function openShellWindow(sessionId: string, start: number = Date.now(), toolCallId?: string): void {
    let windows = shellWindowClaims.get(sessionId);
    if (!windows) {
        windows = [];
        shellWindowClaims.set(sessionId, windows);
    }
    windows.push(
        toolCallId === undefined
            ? { start, end: Number.POSITIVE_INFINITY }
            : { start, end: Number.POSITIVE_INFINITY, toolCallId },
    );
    if (shellWindowClaims.size > 500) {
        const now = Date.now();
        const cutoff = now - CLAIM_TTL_MS;
        for (const [key, list] of shellWindowClaims) {
            const alive = list.filter((w) => !isExpiredShellWindow(w, now, cutoff));
            if (alive.length === 0) shellWindowClaims.delete(key);
            else if (alive.length !== list.length) shellWindowClaims.set(key, alive);
        }
    }
}
function closeShellWindows(sessionId: string, toolCallId?: string): void {
    const windows = shellWindowClaims.get(sessionId);
    if (!windows) return;
    const now = Date.now();
    const cutoff = now - CLAIM_TTL_MS;
    let write = 0;
    for (let read = 0; read < windows.length; read++) {
        const window = windows[read]!;
        // 已超 2h 的未闭僵尸窗或已过 TTL 的旧窗当场回收，避免闭合赋值将其复活续命 30 分钟
        if (isExpiredShellWindow(window, now, cutoff)) continue;
        if (window.end === Number.POSITIVE_INFINITY && (toolCallId === undefined || window.toolCallId === toolCallId)) {
            window.end = Math.min(now, window.start + MAX_OPEN_WINDOW_MS);
        }
        if (!isExpiredShellWindow(window, now, cutoff)) windows[write++] = window;
    }
    windows.length = write;
    if (windows.length === 0) shellWindowClaims.delete(sessionId);
}
/** mtime 是否也落入其他会话的 shell 窗口（含 LEAD/LAG 外延）——重叠即歧义（顺带惰性过滤过期窗与超时未闭窗） */
function shellWindowClaimedElsewhere(mtime: number, selfId: string): boolean {
    const now = Date.now();
    const cutoff = now - CLAIM_TTL_MS;
    let elsewhere = false;
    for (const [id, windows] of shellWindowClaims) {
        let write = 0;
        for (let read = 0; read < windows.length; read++) {
            const w = windows[read]!;
            if (isExpiredShellWindow(w, now, cutoff)) continue;
            windows[write++] = w;
            const effectiveEnd = w.end === Number.POSITIVE_INFINITY ? w.start + MAX_OPEN_WINDOW_MS : w.end;
            if (!elsewhere && id !== selfId && mtime >= w.start - WINDOW_LEAD_MS && mtime <= effectiveEnd + WINDOW_LAG_MS) {
                elsewhere = true;
            }
        }
        windows.length = write;
        if (windows.length === 0) shellWindowClaims.delete(id);
    }
    return elsewhere;
}
function cleanupDeliverablesSession(sessionId: string): void {
    shellWindowClaims.delete(sessionId);
    for (const [abs, slots] of toolClaims) {
        slots.delete(sessionId);
        if (slots.size === 0) toolClaims.delete(abs);
    }
}
/** 仅测试用：观测当前 shellWindowClaims 与 toolClaims 槽位计数。 */
export function deliverablesClaimStatsForTest(): { shellSessions: number; shellWindows: number; toolFiles: number } {
    let shellWindows = 0;
    for (const list of shellWindowClaims.values()) shellWindows += list.length;
    return { shellSessions: shellWindowClaims.size, shellWindows, toolFiles: toolClaims.size };
}
function claimTool(sessionId: string, abs: string): void {
    if (!abs) return;
    let claims = toolClaims.get(abs);
    if (!claims) {
        claims = new Map();
        toolClaims.set(abs, claims);
    }
    claims.set(sessionId, Date.now());
    if (toolClaims.size > 2000) {
        const cutoff = Date.now() - CLAIM_TTL_MS;
        for (const [key, slots] of toolClaims) {
            for (const [id, at] of slots) if (at < cutoff) slots.delete(id);
            if (slots.size === 0) toolClaims.delete(key);
        }
    }
}
/** 是否存在其他会话/分支的鲜活认领（顺带惰性清理过期槽） */
function claimedElsewhere(abs: string, selfId: string): boolean {
    const slots = toolClaims.get(abs);
    if (!slots) return false;
    const cutoff = Date.now() - CLAIM_TTL_MS;
    let elsewhere = false;
    for (const [id, at] of slots) {
        if (at < cutoff) {
            slots.delete(id);
            continue;
        }
        if (id !== selfId) elsewhere = true;
    }
    if (slots.size === 0) toolClaims.delete(abs);
    return elsewhere;
}
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
/** 观察事件时钟与消息时间戳的容差（同进程，宽 2s） */
const EPOCH_TOLERANCE_MS = 2_000;
/** 提交时间复判容差：git 提交时间戳是秒级存储（%cI 无毫秒），同秒内
 *  的真提交截断后可早于 runStart 至多 1s——容差取秒截断理论界 */
const COMMIT_EPOCH_TOLERANCE_MS = 1_000;
/** shell 窗口外延：启动前 1s / 结束后 3s（进程启动慢/收尾写盘） */
const WINDOW_LEAD_MS = 1_000;
const WINDOW_LAG_MS = 3_000;

// ─── 汇报契约（客户端 DeliverablesPanel 对位） ─────────────────────────

type Change = "created" | "modified" | "renamed" | "deleted";
type Via = "tool-input";

/** type alias（非 interface）：对象字面量类型带隐式索引签名，可赋给 JsonValue
 *  （postCustomMessage 载荷面）——image-gen generated_image 同款约束。 */
type ReportItem = {
    /** 展示路径：repo 相对（repo 非空时，正斜杠）或绝对路径 */
    path: string;
    /** 绝对路径（mode=null 时客户端 openAbsolute 用） */
    abs: string;
    /** repo relPath 键（"."/一级子目录/.worktrees/*）；null = git 区域外 */
    repo: string | null;
    change: Change;
    /** porcelain 字母（无 git 状态时 null） */
    status: string | null;
    /** 客户端 fetchDiff mode；null = 无 diff 可点（gitignore/区域外） */
    mode: "unstaged" | "staged" | "untracked" | "commit" | null;
    /** mode=commit 时的短哈希 */
    ref: string | null;
    via: Via;
    tool: string | null;
};

interface Candidate {
    abs: string;
    via: Via;
    /** write/edit 已知新建/修改；shell 抽取待 git 定 */
    change: Change | null;
    tool: string;
    /** 低置信（shell 命令文本/输出抽取）：必须 git 确认才报 */
    lowConfidence: boolean;
    /** 脚本体提及（宽收集最低置信）：无直接写语法证据，除 git/mtime 门
     *  外还需过并行让位（他方认领/他方窗口），比写语法目标更保守 */
    mention: boolean;
}

// ─── 观察者（每会话一个闭包，随会话生灭） ─────────────────────────────

interface RunState {
    runStart: number | null;
    /** 轮序号（run_start 递增）：收尾清理的恒等令牌。排队 followUp 的
     *  run_start(B) 与 run_end(A) 同 commit 交付，B 重置轮级状态时 A 的异步
     *  汇报仍在飞——A 的 finally 只清理仍属于自己的轮（时间戳同毫秒碰撞
     *  免疫）；无条件清会把 B 的 runStart 抹成 null → B 整轮汇报静默丢失 */
    runSeq: number;
    /** 本轮 cwd（挂载期与 run_start 时解析真实 agent 工作区；不可解析时为 null 并跳过归因，绝不冒用 process.cwd()） */
    cwd: string | null;
    /** write 工具 start 时刻的存在性快照（raw path → 是否已存在）——
     *  start 事件先于执行落盘，此刻 existsSync 区分新建/覆盖才可靠 */
    existedBefore: Map<string, boolean>;
    /** 本轮 write 工具【新建】的绝对路径：rm 直报的净零豁免（新建又删＝无产出
     *  不报）。只收新建——覆盖写的『写过』不是净零证据：轮前在盘的文件写了
     *  又删是净删除（pre-state + rm 成功 + 文件消失证据链完整），不豁免 */
    writtenThisRound: Set<string>;
    /** shell 写目标 start 时刻的存在性快照（abs → 是否已存在）：删除归因的
     *  pre-state 证据——rm -f 幻影文件/并行会话已删的路径不再误报；区域外
     *  重定向目标也用它区分新建/覆盖 */
    shellExisted: Map<string, boolean>;
}

/** 解析 agent 的真实执行工作目录：优先配置加载器，其次 session.agentConfig；均失败时留痕返回 null（绝不回退服务端 process.cwd()）。 */
function resolveAgentCwd(ctx: ExtensionContext, agentId: string, session: SessionObserverHandle): string | null {
    try {
        return ctx.paths.resolveExecutionCwd(ctx.agents.load(agentId));
    } catch {
        const activeConfig = (session as unknown as { agentConfig?: Record<string, unknown> }).agentConfig;
        if (activeConfig && typeof activeConfig.id === "string" && activeConfig.id) {
            try {
                return ctx.paths.resolveExecutionCwd(activeConfig);
            } catch {
                // fall through
            }
        }
        ctx.log.warn(`[deliverables] 无法解析 agent (${agentId}) 工作目录，跳过产出物归因`);
        return null;
    }
}

function createSessionObserver(ctx: ExtensionContext) {
    return (agentId: string, active: SessionObserverHandle): () => void => {
        const state: RunState = { runStart: Date.now(), runSeq: 0, cwd: resolveAgentCwd(ctx, agentId, active), existedBefore: new Map(), writtenThisRound: new Set(), shellExisted: new Map() };
        /** 记录本实例曾开窗的 sessionId：rebindToSession 会变更 active.id，teardown 时须一并闭合旧 sessionId */
        const openedSessionIds = new Set<string>();
        // 断点恢复兑底：服务重启后 durable 恢复在飞 run（日志重放续跑），该 run 的
        // run_start 事件消费于旧进程——新观察者只等来 run_end（pi-durable translate
        // 的 was 基线已含 live.run，runChanged=false 不补发 run_start）。runStart 取
        // 挂载时刻、cwd 在挂载期即解析真实 agent 工作区：恢复场景下本轮消息时间戳均晚于
        // 挂载（实测 36237）；正常 run 的 run_start 随后覆盖此值。
        const unsubscribe = active.observe((event) => {
            const type = event.type;
            const toolName = typeof event.toolName === "string" ? event.toolName : "";
            const args = (event.args && typeof event.args === "object") ? event.args as Record<string, unknown> : undefined;
            const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
            if (type === "run_start") {
                state.runStart = Date.now();
                state.runSeq += 1;
                state.existedBefore.clear();
                state.writtenThisRound.clear();
                state.shellExisted.clear();
                state.cwd = resolveAgentCwd(ctx, agentId, active);
                return;
            }
            // write/edit 同在 start 时认领（edit 无 start 认领会有时序洞：对方分支
            // run 未结束时本分支先 run_end，门查不到认领）；existedBefore 仍只属
            // write（新建/覆盖判定），edit 不需要
            if (type === "tool_execution_start" && WRITE_TOOLS.has(toolName)) {
                if (!state.cwd) return;
                const raw = args?.path;
                if (typeof raw === "string" && raw) {
                    const abs = toAbsPath(raw, state.cwd);
                    if (toolName === "write") state.existedBefore.set(raw, existsSync(abs));
                    claimTool(active.id, abs);
                }
                return;
            }
            if (type === "tool_execution_start" && SHELL_TOOLS.has(toolName)) {
                // shell 写目标 pre-state 快照（同 write existedBefore 语义）：start 事件
                // 先于执行，此刻 existsSync 是删除/新建归因的最早证据；同 abs 多次
                // 出现取最早（首轮快照即真实 pre-state）。同时开 shell 窗口登记
                //（脚本间接产出歧义让位，见 shellWindowClaims 头注）
                const sessionId = active.id;
                openedSessionIds.add(sessionId);
                openShellWindow(sessionId, Date.now(), toolCallId);
                if (!state.cwd) return;
                const command = typeof args?.command === "string" ? args.command : "";
                for (const target of extractShellWriteTargets(command)) {
                    const abs = toAbsPath(target.path, state.cwd);
                    claimTool(sessionId, abs);
                    if (abs && !state.shellExisted.has(abs)) state.shellExisted.set(abs, existsSync(abs));
                }
                // 脚本体提及不记 pre-state 快照：提及≠动作，占坑会屏蔽后续命令对同一
                // 路径的真实快照（first-wins：提及块的 true 会让 rm 写语法块跳过记录，
                // 削弱 rm -f 幻影文件防线）；且提及块的 true/undefined 在全部门行为等价
                return;
            }
            if (type === "tool_execution_end" && SHELL_TOOLS.has(toolName)) {
                closeShellWindows(active.id, toolCallId);
                return;
            }
            if (type === "run_end") {
                // 兜底闭窗（end 事件丢失/中止路径）+ 过期窗清理；在 track 之前——
                // report 的提及门要读到已闭合的窗口边界
                closeShellWindows(active.id);
                // 登记进 run-end-work 契约：流式端点写 done 前排空本 promise——
                // 回执在 done 之前接序送达（done 恒为流的最后一条事件）。
                // reportAndClear 内部自捕获，promise 永不 reject。
                ctx.sessions.trackRunEndWork(active.id, reportAndClear(ctx, active, agentId, state));
            }
        });
        return () => {
            unsubscribe();
            openedSessionIds.add(active.id);
            for (const sid of openedSessionIds) {
                closeShellWindows(sid);
            }
            openedSessionIds.clear();
        };
    };
}

// ─── run_end 汇报主流程 ────────────────────────────────────────────────

/** 分支条目里的本轮消息（timestamp 毫秒，按 run_start 过滤——观察者挂载于
 *  会话激活时，条目含全分支历史，只取本轮新增做归因）。 */
function messagesOfEntries(entries: ReadonlyArray<{ model?: unknown }>, runStart: number): Array<AssistantMessage | ToolResultMessage> {
    const out: Array<AssistantMessage | ToolResultMessage> = [];
    for (const entry of entries) {
        const message = (entry as { model?: Array<AssistantMessage | ToolResultMessage> }).model?.[0];
        if (!message) continue;
        if (message.role !== "assistant" && message.role !== "toolResult") continue;
        if (typeof message.timestamp !== "number" || message.timestamp < runStart - EPOCH_TOLERANCE_MS) continue;
        out.push(message);
    }
    return out;
}

async function reportAndClear(ctx: ExtensionContext, active: SessionObserverHandle, agentId: string, state: RunState): Promise<void> {
    const runStart = state.runStart;
    const runSeq = state.runSeq;
    try {
        if (runStart === null || !state.cwd) return;
        // 轮级快照：后继轮的 run_start（与本轮 run_end 同 commit 交付）会重置
        // 共享 state，而本汇报此后异步在飞——读快照不受重置影响；report 内的
        // writtenThisRound 累积也落在快照上（不污染后继轮的净零豁免集）
        const round: RunState = {
            runStart,
            runSeq,
            cwd: state.cwd,
            existedBefore: new Map(state.existedBefore),
            writtenThisRound: new Set(state.writtenThisRound),
            shellExisted: new Map(state.shellExisted),
        };
        const entries = await active.getBranchEntries();
        await report(ctx, active, agentId, round, messagesOfEntries(entries, runStart), runStart);
    } catch (error) {
        ctx.log.warn(`[deliverables] run_end 汇报失败: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        // 恒等守卫：仅当没有后继轮接管 state 时才清理（run_start 自带全套重置，
        // 此处兑「最后一轮」的复位；同毫秒双 run_start 由 runSeq 而非时间戳判别）
        if (state.runSeq === runSeq) {
            state.runStart = null;
            state.existedBefore.clear();
            state.writtenThisRound.clear();
            state.shellExisted.clear();
        }
    }
}

/** 本轮提交清单：短哈希 → (repo 相对路径 → 提交字母)。仅当存在「候选
 *  在册但 status 干净」时才调用（AI 中途 git commit 把变化移出了 status）。
 *  --name-status 保留 A/D/R 字母作 change 源（新建后提交的文件不再误标
 *  modified）。 */
async function commitsDuring(repoAbs: string, runStartIso: string, runStartMs: number): Promise<Map<string, Map<string, string>>> {
    const out = new Map<string, Map<string, string>>();
    try {
        // --since 只做秒级粗筛（性能）：git 对亚秒 ISO 会降级到秒，与
        // runStart 同秒的历史提交（测试实测：init 与 runStart 差 50ms）会
        // 逃过过滤。%cI 同为秒级存储，应用侧复判在同秒内也分不出先后——
        // 只拦「不同秒的历史提交」与解析失败；同秒歧义由调用方的 mtime
        // own-window 门独立拦截（评审：此门对同秒历史提交数学上不生效，
        // 勿再依赖时间判据）
        const { stdout } = await runGit(repoAbs, ["log", `--since=${runStartIso}`, "--name-status", "--pretty=format:commit:%h %cI"], { timeoutMs: 5000 });
        let hash = "";
        for (const line of stdout.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            if (trimmed.startsWith("commit:")) {
                const rest = trimmed.slice("commit:".length);
                const spaceAt = rest.indexOf(" ");
                const shortHash = spaceAt < 0 ? rest : rest.slice(0, spaceAt);
                const committedAt = spaceAt < 0 ? Number.NaN : Date.parse(rest.slice(spaceAt + 1));
                // 早于本轮开始（秒截断容差）的提交整段丢弃；同秒内的歧义
                // 由调用方 mtime 门兑底
                if (Number.isNaN(committedAt) || committedAt < runStartMs - COMMIT_EPOCH_TOLERANCE_MS) {
                    hash = "";
                    continue;
                }
                hash = shortHash;
                out.set(hash, new Map());
                continue;
            }
            if (!hash) continue;
            // 行形如 "A\tpath"；rename（R100）是 "R100\told\tnew"——old/new
            // 双列都登记（mv 源候选与目标候选各自命中，字母同 R）
            const tabAt = trimmed.indexOf("\t");
            if (tabAt < 0) continue;
            const letter = trimmed.slice(0, tabAt).trim();
            const paths = trimmed.slice(tabAt + 1).split("\t");
            for (const raw of paths) {
                const path = raw.trim();
                if (path) out.get(hash)!.set(path, letter.charAt(0));
            }
        }
    } catch {
        // git 不可用/无提交 → 空表（调用方按未提交处理）
    }
    return out;
}

async function report(ctx: ExtensionContext, active: SessionObserverHandle, agentId: string, state: RunState, messages: Array<AssistantMessage | ToolResultMessage>, runStart: number): Promise<void> {
    const cwd = state.cwd;
    if (!cwd) return;

    // ─ 本轮工具调用配对：assistant toolCall（输入） × toolResult（isError/输出/窗口） ─
    const results = new Map<string, ToolResultMessage>();
    for (const message of messages) {
        if (message.role === "toolResult") results.set(message.toolCallId, message);
    }
    interface ShellWindow {
        start: number;
        end: number;
        command: string;
    }
    const shellWindows: ShellWindow[] = [];
    const candidates = new Map<string, Candidate>();
    // 裸文件名定位队列：mention → 首次提及它的 shell 工具名（定位后作候选 tool）
    const pendingLocate = new Map<string, string>();
    const addCandidate = (candidate: Candidate): void => {
        if (!candidate.abs) return;
        const previous = candidates.get(candidate.abs);
        // 同为低置信时写语法目标（mention=false）盖过提及（mention=true）：
        // 先提及后重定向的同 abs 候选不该停留在提及等级被强加并行让位门
        //（评审 #2 证据等级倒挂）；高置信升级链不变
        if (!previous || (previous.lowConfidence && !candidate.lowConfidence) || (previous.mention && !candidate.mention)) {
            candidates.set(candidate.abs, candidate);
        } else if (candidate.change === "deleted" && previous.change !== "deleted") {
            // 写后删：删除终态不因证据等级被丢——rm 盲区直报分支认
            // change==="deleted"（untracked 场景 git 无痕，候选标签是唯一
            // 删除证据）。反向序（删后写回）自然保持写动作标签：文件在盘
            candidates.set(candidate.abs, { ...previous, change: "deleted" });
        }
    };
    for (const message of messages) {
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
            if (block?.type !== "toolCall") continue;
            const toolName = block.name;
            const result = results.get(block.id);
            // 失败/无结果的调用不入册（防历史脏冒领——edit 失败但文件本来就 M）
            if (!result || result.isError) continue;
            if (WRITE_TOOLS.has(toolName)) {
                const raw = typeof block.arguments?.path === "string" ? block.arguments.path : "";
                const abs = toAbsPath(raw, cwd);
                if (toolName === "write" && abs && state.existedBefore.get(raw) === false) state.writtenThisRound.add(abs);
                if (abs) claimTool(active.id, abs);
                const change: Change | null =
                    toolName === "write"
                        ? state.existedBefore.has(raw)
                            ? state.existedBefore.get(raw)
                                ? "modified"
                                : "created"
                            : null
                        : "modified";
                addCandidate({ abs, via: "tool-input", change, tool: toolName, lowConfidence: false, mention: false });
            } else if (SHELL_TOOLS.has(toolName)) {
                const command = typeof block.arguments?.command === "string" ? block.arguments.command : "";
                // shell 执行窗口：结果 timestamp + durationMs（1.6.0 起为 startedAt
                // 起的全程时长，含 park/gate 等待——窗口可能偏宽，挂起期间其它
                // 工具/用户的文件操作有低概率被误归入本命令，归因精度问题非正确性）
                const end = typeof result.timestamp === "number" ? result.timestamp : Date.now();
                const duration = typeof result.durationMs === "number" ? result.durationMs : 0;
                shellWindows.push({ start: end - duration, end, command });
                // 只收命令文本的写语法目标，不收工具输出文本的路径提及——
                // 提及≠动作（grep/vitest 输出列出并行会话改的文件即误报，实测
                // 35444 六连/36781 reply-prediction 皆此家族）；脚本间接产出
                // 的兜底不是文本解析，是下方命令全文的提及宽收集。
                // 脚本体提及（宽收集）：python/node 脚本的写动作在代码里，写语法
                // 抽取结构性看不见（gamer-50134 实测：python3 - <<EOF 改 spec
                // 文档整轮零候选）——命令全文里像文件名的字符串全收，git/mtime
                // 门淘汰没真改过的（收集撒大网，验证做裁决）
                for (const target of extractShellWriteTargets(command)) {
                    addCandidate({ abs: toAbsPath(target.path, cwd), via: "tool-input", change: target.deleted ? "deleted" : null, tool: toolName, lowConfidence: true, mention: false });
                }
                const mentions = extractShellMentionedPaths(command);
                for (const mention of mentions.paths) {
                    const abs = resolveMention(mention, mentions.cdHint, cwd);
                    if (!abs) continue;
                    if (isRegularFile(abs)) {
                        // 仅常规文件入册（目录不是产出物）；提及≠动作，真改过
                        // 与否交给 git/mtime 门
                        addCandidate({ abs, via: "tool-input", change: null, tool: toolName, lowConfidence: true, mention: true });
                    } else if (!existsSync(abs) && !mention.includes("/")) {
                        // 裸文件名且 cd/cwd 都拼不出：按名全树定位（下方统一处理）
                        if (!pendingLocate.has(mention)) pendingLocate.set(mention, toolName);
                    }
                }
            }
        }
    }

    // 裸文件名定位：脚本体常写裸名（cd 进目录再操作），cd/cwd 拼不出时按名
    // 在 workspace 全树搜索（剪枝引擎缓存目录，grep.ts 同源清单；同名多匹配
    // 各自成候选，git/mtime 门只放行本轮真被改的那个）。
    if (pendingLocate.size > 0) {
        const located = await locateByBasenames(cwd, new Set(pendingLocate.keys()));
        for (const [name, hits] of located) {
            for (const abs of hits) addCandidate({ abs, via: "tool-input", change: null, tool: pendingLocate.get(name)!, lowConfidence: true, mention: true });
        }
    }

    // 无候选早退（含只读 shell 轮）：反向归因已移除，零候选时 git 扫描毫无产出，
    // 直接收尾，流式端点的 done 前排空零等待。
    if (candidates.size === 0) return;

    // ─ git 验证（最终关卡）：仅对候选命中的仓库子集执行 git status ─
    const repos = discoverRepos(cwd);
    const sortedRepos = [...repos].sort((left, right) => right.absPath.length - left.absPath.length);
    const repoOf = (abs: string): { repo: RepoTarget; rel: string } | undefined => {
        for (const repo of sortedRepos) {
            const root = toFwd(repo.absPath);
            if (abs === root || abs.startsWith(`${root}/`)) {
                return { repo, rel: abs === root ? "" : abs.slice(root.length + 1) };
            }
        }
        return undefined;
    };
    const matchByAbs = new Map<string, { repo: RepoTarget; rel: string }>();
    const touchedRepos = new Set<RepoTarget>();
    for (const candidate of candidates.values()) {
        const match = repoOf(candidate.abs);
        if (match) {
            matchByAbs.set(candidate.abs, match);
            touchedRepos.add(match.repo);
        }
    }
    const statusByRepo = new Map<RepoTarget, Map<string, GitChange>>();
    await Promise.all([...touchedRepos].map(async (repo) => {
        try {
            const { stdout } = await runGit(repo.absPath, ["status", "--porcelain=v1", "-b", "-uall", "-z"]);
            statusByRepo.set(repo, buildStatusMap(parsePorcelainV1Z(stdout)));
        } catch (error) {
            ctx.log.warn(`[deliverables] git status 失败 (${repo.relPath}): ${error instanceof Error ? error.message : String(error)}`);
        }
    }));

    const items: ReportItem[] = [];
    // status 干净的候选（含高/低置信）→ 待 commit 检测（AI 轮内 git commit
    // 把变化移出了 status；低置信同样进——本轮提交清单命中即硬证据，
    // 下方 mtime own-window 门兑底同秒歧义/冒领）
    const unmatched: Array<{ candidate: Candidate; repo: RepoTarget; rel: string }> = [];

    for (const candidate of candidates.values()) {
        const match = matchByAbs.get(candidate.abs);
        if (!match) {
            // git 区域外（workspace 外/无仓目录）：git 无法裁决，以文件系统实效为准
            // （主人规则：write/edit/bash/rm 这类显式修改即使 git 无匹配也要显示，
            // 因为目标可能在 workspace 之外）。全部无 diff 可点，点击直开文件。
            if (candidate.change === "deleted") {
                // rm 家族：文件已消失 + 执行前存在（rm -f 幻影/并行已删的路径无
                // pre-state 证据，不认领）+ 非本轮 write 净零（写了又删＝无产出）
                if (!existsSync(candidate.abs) && state.shellExisted.get(candidate.abs) === true && !state.writtenThisRound.has(candidate.abs)) {
                    items.push({ path: candidate.abs, abs: candidate.abs, repo: null, change: "deleted", status: null, mode: null, ref: null, via: candidate.via, tool: candidate.tool });
                }
            } else if (existsSync(candidate.abs)) {
                // write/edit 参数与 bash 写语法目标（mv/cp/tee/重定向）：目标在盘上。
                // 新建/覆盖用 pre-state 快照区分（区域外无 git 可依）。
                // 低置信候选 mtime 门（与仓内同标准，补齐旧不对称）：区域外无
                // git 关卡，「提及/写语法目标在盘上」不等于本轮改过——历史脏
                // 与并行会话旧改动由 mtime 淘汰；start 快照证明本轮新建
                //（shellExisted === false，mv 目标 rename 保留旧 mtime）豁免。
                const existed = state.shellExisted.get(candidate.abs);
                if (candidate.lowConfidence && existed !== false) {
                    const mtime = mtimeMs(candidate.abs);
                    if (mtime === null || mtime < runStart - EPOCH_TOLERANCE_MS) continue;
                    // 脚本体提及是最低置信证据：并行会话已认领（write/edit）或
                    // mtime 也落他方 shell 窗口 → 让位不冒领（宁漏勿报）；且
                    // mtime 必须落本会话自身窗口（脚本写盘必在自身窗口内）
                    if (candidate.mention && (!inOwnShellWindow(mtime, shellWindows) || claimedElsewhere(candidate.abs, active.id) || shellWindowClaimedElsewhere(mtime, active.id))) continue;
                }
                items.push({ path: candidate.abs, abs: candidate.abs, repo: null, change: candidate.change ?? (existed === false ? "created" : "modified"), status: null, mode: null, ref: null, via: candidate.via, tool: candidate.tool });
            }
            continue;
        }
        const { repo, rel } = match;
        const change = statusByRepo.get(repo)?.get(rel);
        if (change) {
            // 低置信候选 mtime 归因门：git 脏 ≠ 本轮所致（并行会话/历史脏——实测
            // seedagent-35444 审核会话只跑了 grep/vitest，输出文本提到 6 个路径，
            // 而它们恰是并行会话的真改动 → 全数误报）。mtime 早于本轮开始的提及
            // 不认领；write/edit（高置信）本轮调用成功即本轮落盘，无需此门。
            // start 快照证明本轮新建的目标（shellExisted === false）豁免：同盘
            // rename 保留源文件 mtime，mv 既有文件的目标 mtime 必早于本轮开始
            // ——无豁免则目标侧系统性漏报（与区域外分支的 pre-state 判新建对称）。
            // 显式 rm 目标（change=deleted）例外：文件已消失无 mtime 可言，
            // git D + 本轮命令成功即证据。
            if (candidate.lowConfidence && candidate.change !== 'deleted' && state.shellExisted.get(candidate.abs) !== false) {
                const mtime = mtimeMs(candidate.abs);
                if (mtime === null || mtime < runStart - EPOCH_TOLERANCE_MS) continue;
                // 脚本体提及（最低置信）：git 脏 + mtime 新也可能是并行会话的
                // 改动——mtime 必须落本会话自身窗口（脚本写盘必在窗口内，
                // 评审 #3 收紧），他方已认领或 mtime 落他方窗口时让位不冒领
                if (candidate.mention && (!inOwnShellWindow(mtime, shellWindows) || claimedElsewhere(candidate.abs, active.id) || shellWindowClaimedElsewhere(mtime, active.id))) continue;
            }
            // 删除候选 pre-state 证据：执行前不存在（rm -f 幻影/并行已删）不认领
            if (candidate.change === 'deleted' && state.shellExisted.get(candidate.abs) !== true) continue;
            // git D 是轮末终态硬证据：写动作标签让位于删除终态——覆盖写后删
            // ＝净 deleted（轮前在盘、轮末消失），报 modified 是动作快照错位
            const finalChange = changeOf(change) === "deleted" ? "deleted" : candidate.change ?? changeOf(change);
            items.push({ path: rel, abs: candidate.abs, repo: repo.relPath, change: finalChange, status: statusLetters(change), mode: change.mode, ref: null, via: candidate.via, tool: candidate.tool });
            continue;
        }
        // rm 未跟踪文件（git 盲区——status 对未跟踪删除无痕）：命令成功（失败
        // 调用已滤）+ 文件已消失 + 非本轮 write 净零（写了又删＝无产出）→ 直报。
        // 无 diff 可点；「; 连接下 rm 段失败但整条成功」等启发式边角见 readme
        if (candidate.change === "deleted" && !existsSync(candidate.abs) && state.shellExisted.get(candidate.abs) === true && !state.writtenThisRound.has(candidate.abs)) {
            items.push({ path: rel, abs: candidate.abs, repo: repo.relPath, change: "deleted", status: null, mode: null, ref: null, via: candidate.via, tool: candidate.tool });
            continue;
        }
        // status 干净的候选 → commit 检测：AI 轮内 git commit 把变化移出了
        // status，commit log 里的本轮提交清单是硬证据——低置信（提及/写语法
        // 目标）命中本轮提交同样算真改过（gamer-50566 实测：python 脚本改
        // .cs 后轮内 commit，提及候选被「干净=没改」丢弃，整轮仓内产出
        // 全漏）；log 未命中的低置信在下方维持丢弃（提及≠动作）
        unmatched.push({ candidate, repo, rel });
    }

    // ─ commit 检测：AI 中途提交把变化移出了 status ─
    if (unmatched.length > 0) {
        const runStartIso = new Date(runStart).toISOString();
        // 并行拉各仓 log（同 status 并行理由：串行 await 在多仓下超时叠加，
        // 会拖过流式端点的 done 前排空上限）
        const logByRepo = new Map<RepoTarget, Map<string, Map<string, string>>>();
        await Promise.all([...new Set(unmatched.map((entry) => entry.repo))].map(async (repo) => {
            logByRepo.set(repo, await commitsDuring(repo.absPath, runStartIso, runStart));
        }));
        const pendingIgnoreChecks: Array<{ candidate: Candidate; repo: RepoTarget; rel: string }> = [];
        for (const { candidate, repo, rel } of unmatched) {
            const log = logByRepo.get(repo);
            let ref: string | null = null;
            let letter: string | null = null;
            if (log) {
                for (const [hash, files] of log) {
                    const hit = files.get(rel);
                    if (hit !== undefined) {
                        ref = hash;
                        letter = hit;
                        break;
                    }
                }
            }
            if (ref) {
                // deleted 候选 pre-state 门（与 status 分支同标准）：执行前不存在
                //（rm -f 幻影/并行会话已删）→ 命令成功也非本会话所为，不冒领
                if (candidate.change === "deleted" && state.shellExisted.get(candidate.abs) !== true) continue;
                // 提及/写语法目标是低置信证据：提交清单命中只证明「文件本轮被
                // 提交」，不证明是本会话写的（并行会话 heredoc 写盘在
                // toolClaims 无痕；--since 同秒历史提交也可能混入清单）。
                // commit 不改工作区 mtime——本会话脚本真写盘必落自身窗口，
                // own-window 复判在 commit 后仍有效；提及再叠加他方认领/
                // 他方窗口让位（与 status 脏分支同标准）。deleted 候选例外
                //（文件已消失无 mtime，pre-state 快照 + 命令成功已是证据）；
                // start 快照证新建的豁免（rename 保留旧 mtime）。
                if (candidate.mention) {
                    const mtime = mtimeMs(candidate.abs);
                    if (mtime === null || !inOwnShellWindow(mtime, shellWindows) || claimedElsewhere(candidate.abs, active.id) || shellWindowClaimedElsewhere(mtime, active.id)) continue;
                } else if (candidate.lowConfidence && candidate.change !== "deleted" && state.shellExisted.get(candidate.abs) !== false) {
                    const mtime = mtimeMs(candidate.abs);
                    if (mtime === null || !inOwnShellWindow(mtime, shellWindows)) continue;
                }
                // --name-status 字母作 change 源（新建后提交→created 不再误标
                // modified）；候选自带的 change（rm/mv 家族）优先
                const byLetter = letter ? (letter === "A" ? "created" : letter === "D" ? "deleted" : letter === "R" ? "renamed" : "modified") : null;
                items.push({ path: rel, abs: candidate.abs, repo: repo.relPath, change: candidate.change ?? byLetter ?? "modified", status: null, mode: "commit", ref, via: candidate.via, tool: candidate.tool });
            } else if (!candidate.lowConfidence && existsSync(candidate.abs)) {
                // 「status 干净 + log 未命中 + 在盘」按仓批量 check-ignore 裁决：
                // ignored 才是「git 无法作证的真产出」，非 ignored ＝无净变化丢弃
                pendingIgnoreChecks.push({ candidate, repo, rel });
            }
        }
        if (pendingIgnoreChecks.length > 0) {
            const byRepo = new Map<RepoTarget, string[]>();
            for (const entry of pendingIgnoreChecks) {
                const list = byRepo.get(entry.repo) ?? [];
                list.push(entry.rel);
                byRepo.set(entry.repo, list);
            }
            const ignoredByRepo = new Map<RepoTarget, Set<string>>();
            await Promise.all([...byRepo.entries()].map(async ([repo, rels]) => {
                ignoredByRepo.set(repo, await checkIgnoredBatch(repo.absPath, rels));
            }));
            for (const { candidate, repo, rel } of pendingIgnoreChecks) {
                if (ignoredByRepo.get(repo)?.has(rel)) {
                    items.push({ path: rel, abs: candidate.abs, repo: repo.relPath, change: candidate.change ?? "modified", status: null, mode: null, ref: null, via: candidate.via, tool: candidate.tool });
                }
            }
        }
    }

    // 变化表中不在候选的文件一律不产出（反向归因已移除）：工具输入是唯一
    // 文件源，git status/mtime 只是验证门。曾有「mtime 撞窗反推脚本产出」的
    // 反向兑底——但只读命令的窗口与外部写入（用户手改/IDE 自动保存）在
    // mtime 证据上无法区分，2414 实测：用户在 Unity 里保存 prefab 恰落
    // 只读 git diff 命令窗口，被报为本会话脚本产出。脚本间接产出改由
    // 提及收集正向路承接（命令全文含 heredoc 体的路径提及），拼文件名/
    // 深链写盘等字面不可见场景明确漏报（宁漏勿报）。

    if (items.length === 0) return;
    const order: Record<Change, number> = { created: 0, modified: 1, renamed: 2, deleted: 3 };
    items.sort((left, right) => order[left.change] - order[right.change] || left.path.localeCompare(right.path));
    const summary = {
        created: items.filter((item) => item.change === "created").length,
        modified: items.filter((item) => item.change === "modified").length,
        renamed: items.filter((item) => item.change === "renamed").length,
        deleted: items.filter((item) => item.change === "deleted").length,
    };
    await active.postCustomMessage(KIND, { files: items, summary });
    ctx.log.info(`[deliverables] 已汇报本轮产出物 (${agentId}/${active.id}): ${items.length} 个文件`);
}

/** 提及路径 → 绝对路径：cd 线索优先（脚本体内相对名以 cd 目录为基准，
 *  与 extractShellWriteTargets 的 cwdHint 同语义），无线索按 cwd */
function resolveMention(mention: string, cdHint: string | undefined, cwd: string): string {
    return toAbsPath(cdHint && !isAbsolute(mention) ? `${cdHint}/${mention}` : mention, cwd);
}

/** mtime 是否落入本会话任一 shell 执行窗口（含 LEAD/LAG 外延）——提及
 *  候选的收紧判据：脚本写盘必发生在自身执行窗口内（评审 #3：把判据从
 *  「∈ 整轮」收紧到「∈ 本会话窗口」，消掉外部写入者（用户手改/后台
 *  进程）轮内改被提及文件的冒领面，gamer 场景零召回损失） */
function inOwnShellWindow(mtime: number, windows: ReadonlyArray<{ start: number; end: number }>): boolean {
    return windows.some((window) => mtime >= window.start - WINDOW_LEAD_MS && mtime <= window.end + WINDOW_LAG_MS);
}

function statusLetters(change: GitChange): string | null {
    return `${change.x}${change.y}`.trim() || null;
}

/** 按仓批量判定路径是否被 gitignore（`git check-ignore -z --stdin` 单进程完成）。
 *  - exit 0：返回 stdout 按 NUL 拆出的被忽略路径集；
 *  - exit 1 且 stderr 为空：无一路径被忽略，返回空集；
 *  - git 异常/超时：保守返回全集（维持报出，不引入新漏报）。 */
async function checkIgnoredBatch(repoAbs: string, rels: readonly string[]): Promise<Set<string>> {
    if (rels.length === 0) return new Set();
    return new Promise<Set<string>>((resolve) => {
        const child = execFile(
            "git",
            ["check-ignore", "-z", "--stdin"],
            {
                cwd: repoAbs,
                env: {
                    ...process.env,
                    GIT_TERMINAL_PROMPT: "0",
                    LC_ALL: "C",
                    GIT_OPTIONAL_LOCKS: "0",
                },
                encoding: "utf8",
                timeout: 5000,
            },
            (err, stdout, stderr) => {
                if (err) {
                    const timedOut = err.killed === true || err.signal === "SIGTERM" || err.code === "ETIMEDOUT";
                    if (!timedOut && err.code === 1 && (!stderr || String(stderr).trim() === "")) {
                        resolve(new Set());
                        return;
                    }
                    resolve(new Set(rels));
                    return;
                }
                const ignored = new Set<string>();
                for (const item of String(stdout ?? "").split("\0")) {
                    if (item) ignored.add(item);
                }
                resolve(ignored);
            },
        );
        child.stdin?.on("error", () => { /* EPIPE 忽略 */ });
        child.stdin?.end(rels.join("\0") + "\0");
    });
}

export const extension = defineExtension({ name: "deliverables" });

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    return {
        extension,
        contributions: {
            displayableKinds: [KIND],
        },
        hooks: {
            "session.delete": ({ sessionId }) => cleanupDeliverablesSession(sessionId),
        },
        sessionObserver: createSessionObserver(ctx),
    };
});
