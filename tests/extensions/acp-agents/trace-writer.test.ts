/**
 * trace-writer（ACP agent 的子代理同构轨迹写入器）单元测试。
 *
 * 覆盖面（设计 §4 方案 B / §5.2 轨迹；计划 Task 4）：
 * - details() 逐字段形状（SubagentDetails：mode/action/sessionId/results[一条]/statusText）；
 * - 状态行文案与 subagents 的 statusLineOf 逐字同款（六态 + 兜底）；
 * - lastActivityAt 随每次 setStatus 刷新、endedAt 仅首次进入终态时写一次（假时钟精确断言）；
 * - flush 游标三态（空 → null；有增量 → baseOffset/total 正确；无新条目 → null）；
 * - appendAssistant 块映射 / appendToolResult 消息形状 / pi-ai Message 必填字段齐全；
 * - 侧车文件名、行格式、全量覆写幂等、旧侧车清理、目录被占不抛；
 * - ownerKey / subId 非法时不落盘、返回 null、不抛；
 * - safeSubId 的字符白名单与非空保证。
 *
 * 隔离：paths.root 经 getter 委托到 vi.hoisted state（照 subagents 现有测试做法），初始值为
 * 不存在路径（executor 模块加载期的孤儿对账安全跳过），beforeEach 切到 mkdtemp 临时目录，
 * 不依赖真实 DATA_DIR。subagentSessionsDir 用真实实现（本模块唯一的 subagents 运行时引用），
 * logger / agent-manager 这类重型依赖 mock 掉。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";

const { state } = vi.hoisted(() => ({
    state: { dataRoot: "/nonexistent-seedagent-acp-trace-test" },
}));

import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), task: vi.fn(), agent: vi.fn() };
setAcpContext({
    log: logger,
    paths: {
        get dataDir() {
            return state.dataRoot ? join(state.dataRoot, "extension-data", "acp-agents") : "";
        },
    },
} as any);

import type { Usage } from "@earendil-works/pi-ai";
import type { AgentTraceDetailsResult as SubagentDetailsResult } from "@seedagent/sdk";
import {
    createTraceWriter,
    getLiveAcpTraceStatus,
    safeSubId,
    setLiveAcpTraceStatus,
    type AcpTraceStatus,
    type TraceWriter,
} from "@/extensions/acp-agents/trace-writer.js";

const OWNER = "11111111-2222-3333-4444-555555555555";
const SUB = "acp-claude-abc123";
/** 假时钟起点（ms）。 */
const T0 = 1_767_000_000_000;

const baseParams = () => ({ ownerKey: OWNER, subId: SUB, agent: "claude", task: "把仓库里的 TODO 清了" });

/** 单条结果的类型收窄（details.results 元素类型是前台/后台联合）。 */
function first(writer: TraceWriter): SubagentDetailsResult {
    const result = writer.details().results[0];
    if (!("exitCode" in result)) throw new Error("expected a foreground SubagentDetailsResult");
    return result as SubagentDetailsResult;
}

/** 只伪造 Date（不碰 setTimeout，executor/测试框架的计时器保持真实）。 */
function freezeClockAt(t: number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
}

let root = "";

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "seedagent-acp-trace-"));
    state.dataRoot = root;
});

afterEach(() => {
    vi.useRealTimers();
    if (root.startsWith(join(tmpdir(), "seedagent-acp-trace-"))) {
        rmSync(root, { recursive: true, force: true });
    }
    state.dataRoot = "/nonexistent-seedagent-acp-trace-test";
    vi.clearAllMocks();
});

// ─── safeSubId ───────────────────────────────────────────────────────────────

describe("safeSubId", () => {
    it("只保留 [A-Za-z0-9._-]，其余字符替换为 _", () => {
        expect(safeSubId("acp-claude_1.2")).toBe("acp-claude_1.2");
        expect(safeSubId("a/b\\c:d e")).toBe("a_b_c_d_e");
        expect(safeSubId("../x")).toBe(".._x");
        expect(safeSubId("中文")).toBe("__");
        expect(safeSubId("sess:1\t2")).toBe("sess_1_2");
    });

    it("保证非空：空串与全非法输入都得到占位下划线", () => {
        expect(safeSubId("")).toBe("_");
        expect(safeSubId("///")).toBe("___");
    });

    it("任意输入的结果都非空且只含白名单字符", () => {
        for (const input of ["", " ", "..", "🚀x", "a".repeat(300), "\0", "sessionId=1;drop"]) {
            const out = safeSubId(input);
            expect(out.length).toBeGreaterThan(0);
            expect(out).toMatch(/^[A-Za-z0-9._-]+$/);
        }
    });
});

// ─── details() 形状 ──────────────────────────────────────────────────────────

describe("details() 形状", () => {
    it("初始：foreground/spawn、sessionId=ownerKey、单条结果、initializing 状态行、不填充假 messages/usage", () => {
        freezeClockAt(T0);
        const writer = createTraceWriter(baseParams());
        expect(writer.startedAt).toBe(T0);
        expect(writer.details()).toStrictEqual({
            agentTrace: true,
            mode: "foreground",
            action: "spawn",
            sessionId: OWNER,
            results: [{
                agent: "claude",
                exitCode: 0,
                status: "initializing",
                startedAt: T0,
                lastActivityAt: T0,
                subagentSessionId: SUB,
            }],
            statusText: "⏳ [claude] 正在初始化...",
        });
    });

    it("可选字段未设置时不落键；设置了才出现", () => {
        const writer = createTraceWriter(baseParams());
        const initial = writer.details().results[0] as unknown as Record<string, unknown>;
        for (const key of ["messages", "usage", "model", "stopReason", "errorMessage", "streamingText", "currentTool", "endedAt"]) {
            expect(key in initial, `${key} 不应出现`).toBe(false);
        }
        writer.setStatus({ status: "tool_running", currentTool: "Bash", stopReason: "toolUse", streamingText: "部分文本" });
        const after = first(writer);
        expect(after.currentTool).toBe("Bash");
        expect(after.stopReason).toBe("toolUse");
        expect(after.streamingText).toBe("部分文本");
        expect(after.status).toBe("tool_running");
    });

    it("model / thoughtLevel / mode 参数透传进结果；缺省则不落键；setStatus 可中途/收尾更新", () => {
        const withModel = createTraceWriter({ ...baseParams(), model: "opus", thoughtLevel: "high", mode: "plan" });
        expect(first(withModel).model).toBe("opus");
        expect(first(withModel).thoughtLevel).toBe("high");
        expect(first(withModel).mode).toBe("plan");
        const withoutModel = createTraceWriter(baseParams());
        const empty = withoutModel.details().results[0] as unknown as Record<string, unknown>;
        expect("model" in empty).toBe(false);
        expect("thoughtLevel" in empty).toBe(false);
        expect("mode" in empty).toBe(false);
        withoutModel.setStatus({ status: "completed", model: "gemini-4", thoughtLevel: "medium", mode: "accept-edits" });
        expect(first(withoutModel).model).toBe("gemini-4");
        expect(first(withoutModel).thoughtLevel).toBe("medium");
        expect(first(withoutModel).mode).toBe("accept-edits");
        withoutModel.appendAssistant([{ type: "text", text: "ok" }]);
        expect((withoutModel.entries()[0].message as AssistantMessage).model).toBe("gemini-4");

        // 显式传 undefined 应能清空 via params 传入的默认值
        withModel.setStatus({ thoughtLevel: undefined, mode: undefined });
        expect("thoughtLevel" in (withModel.details().results[0] as unknown as Record<string, unknown>)).toBe(false);
        expect("mode" in (withModel.details().results[0] as unknown as Record<string, unknown>)).toBe(false);
        expect(first(withModel).model).toBe("opus");
    });

    it("exitCode：已有显式值用之（含 0）；否则 error → 1，其它状态 → 0", () => {
        const derived = createTraceWriter(baseParams());
        expect(first(derived).exitCode).toBe(0);
        derived.setStatus({ status: "error", errorMessage: "boom" });
        expect(first(derived).exitCode).toBe(1);
        derived.setStatus({ status: "completed" });
        expect(first(derived).exitCode).toBe(0);
        derived.setStatus({ status: "aborted" });
        expect(first(derived).exitCode).toBe(0);

        const explicit = createTraceWriter(baseParams());
        explicit.setStatus({ status: "error", exitCode: 3 });
        expect(first(explicit).exitCode).toBe(3);
        explicit.setStatus({ exitCode: 0 });
        explicit.setStatus({ status: "error" });
        expect(first(explicit).exitCode).toBe(0);
    });

    it("每次 details() 返回全新对象（调用方改写不影响内部状态）", () => {
        const writer = createTraceWriter(baseParams());
        const a = first(writer);
        a.exitCode = 42;
        a.agent = "mutated";
        expect(first(writer).exitCode).toBe(0);
        expect(first(writer).agent).toBe("claude");
    });
});

// ─── 时间字段：lastActivityAt / endedAt ─────────────────────────────────────

describe("setStatus 的时间字段", () => {
    it("lastActivityAt 随每次 setStatus 刷新；endedAt 仅首次进入终态时写入，之后不再改写", () => {
        freezeClockAt(T0);
        const writer = createTraceWriter(baseParams());

        freezeClockAt(T0 + 1000);
        writer.appendUser("任务");
        expect(first(writer).lastActivityAt, "append* 不刷新 lastActivityAt（只有 setStatus 刷新）").toBe(T0);

        writer.setStatus({ status: "thinking", streamingText: "嗯" });
        expect(first(writer).lastActivityAt).toBe(T0 + 1000);
        expect(first(writer).endedAt).toBeUndefined();

        freezeClockAt(T0 + 2000);
        writer.setStatus({ status: "tool_running", currentTool: "Bash" });
        expect(first(writer).lastActivityAt).toBe(T0 + 2000);
        expect(first(writer).endedAt).toBeUndefined();

        freezeClockAt(T0 + 3000);
        writer.setStatus({ status: "completed", stopReason: "end_turn" });
        expect(first(writer).endedAt).toBe(T0 + 3000);
        expect(first(writer).lastActivityAt).toBe(T0 + 3000);

        freezeClockAt(T0 + 4000);
        writer.setStatus({ status: "error", errorMessage: "late", endedAt: 999_999 });
        expect(first(writer).endedAt, "二次终态：即使显式给 endedAt 也不改写").toBe(T0 + 3000);
        expect(first(writer).lastActivityAt).toBe(T0 + 4000);
        expect(first(writer).status).toBe("error");
    });

    it("首次进入终态时采用 patch 显式给出的 endedAt", () => {
        const writer = createTraceWriter(baseParams());
        writer.setStatus({ status: "aborted", endedAt: 42 });
        expect(first(writer).endedAt).toBe(42);
    });

    it("setStatus：显式传 undefined 的可选字段被清空，未出现的键保持不变", () => {
        const writer = createTraceWriter(baseParams());
        writer.setStatus({ status: "tool_running", currentTool: "Bash", currentToolArgs: { cmd: "ls" }, streamingText: "x" });
        expect(first(writer).currentToolArgs).toEqual({ cmd: "ls" });
        writer.setStatus({ status: "thinking", currentTool: undefined, currentToolArgs: undefined });
        const after = first(writer);
        expect(after.currentTool).toBeUndefined();
        expect(after.currentToolArgs).toBeUndefined();
        expect(after.streamingText, "未出现的键不动").toBe("x");
        expect(after.status).toBe("thinking");
    });
});

// ─── statusText 逐字 ─────────────────────────────────────────────────────────

describe("statusText 与 subagents statusLineOf 逐字同款", () => {
    const textOf = (patch: Partial<AcpTraceStatus>): string => {
        const writer = createTraceWriter(baseParams());
        writer.setStatus(patch);
        return writer.details().statusText ?? "";
    };

    it("initializing", () => {
        expect(textOf({ status: "initializing" })).toBe("⏳ [claude] 正在初始化...");
    });

    it("thinking：无预览只有首行（无尾换行）", () => {
        expect(textOf({ status: "thinking" })).toBe("🧠 [claude] 正在思考...");
        expect(textOf({ status: "thinking", streamingText: "" })).toBe("🧠 [claude] 正在思考...");
    });

    it("thinking：带预览为两行，预览取 streamingText 末 120 字", () => {
        expect(textOf({ status: "thinking", streamingText: "你好" })).toBe("🧠 [claude] 正在思考...\n> 你好");
        const long = `前${"x".repeat(150)}`;
        expect(textOf({ status: "thinking", streamingText: long })).toBe(`🧠 [claude] 正在思考...\n> ${"x".repeat(120)}`);
    });

    it("tool_running：有 currentTool 用之，否则 unknown", () => {
        expect(textOf({ status: "tool_running" })).toBe("🔧 [claude] 正在执行工具: unknown");
        expect(textOf({ status: "tool_running", currentTool: "Bash" })).toBe("🔧 [claude] 正在执行工具: Bash");
    });

    it("completed / error / aborted", () => {
        expect(textOf({ status: "completed" })).toBe("✅ [claude] 已完成");
        expect(textOf({ status: "error" })).toBe("❌ [claude] 出错: unknown");
        expect(textOf({ status: "error", errorMessage: "连接失败" })).toBe("❌ [claude] 出错: 连接失败");
        expect(textOf({ status: "aborted" })).toBe("⛔ [claude] 已中止");
    });

    it("其它状态（pending）走兜底文案", () => {
        expect(textOf({ status: "pending" })).toBe("⏳ [claude] 运行中...");
    });
});

// ─── 消息形状 ────────────────────────────────────────────────────────────────

describe("消息形状（pi-ai Message）", () => {
    /** 各 role 在 pi-ai types.d.ts 里的必填字段（供集成者核对的契约面）。 */
    const REQUIRED: Record<string, string[]> = {
        user: ["role", "content", "timestamp"],
        assistant: ["role", "content", "api", "provider", "model", "usage", "stopReason", "timestamp"],
        toolResult: ["role", "toolCallId", "toolName", "content", "isError", "timestamp"],
    };
    const ZERO_USAGE: Usage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    it("appendUser → 一条 user 消息（content 为字符串）", () => {
        freezeClockAt(T0);
        const writer = createTraceWriter(baseParams());
        writer.appendUser("清理 TODO");
        expect(writer.entries()).toStrictEqual([
            { kind: "entry", type: "message", message: { role: "user", content: "清理 TODO", timestamp: T0 } },
        ]);
    });

    it("appendAssistant → assistant 消息：块映射、acp 身份、全零 usage、stopReason=stop", () => {
        freezeClockAt(T0 + 5);
        const writer = createTraceWriter({ ...baseParams(), model: "opus" });
        writer.setStatus({ status: "thinking" });
        writer.appendAssistant([
            { type: "text", text: "我来看看" },
            { type: "thinking", text: "先列目录" },
            { type: "toolCall", id: "call_1", name: "Bash", arguments: { command: "ls" } },
        ]);
        expect(writer.entries()).toStrictEqual([{
            kind: "entry",
            type: "message",
            message: {
                role: "assistant",
                content: [
                    { type: "text", text: "我来看看" },
                    { type: "thinking", thinking: "先列目录" },
                    { type: "toolCall", id: "call_1", name: "Bash", arguments: { command: "ls" } },
                ],
                api: "acp",
                provider: "acp-agents",
                model: "opus",
                usage: ZERO_USAGE,
                stopReason: "stop",
                timestamp: T0 + 5,
            },
        }]);
    });

    it("appendAssistant：无 model 参数时 model 回落为 agent 名；当前 status 为 error 时 stopReason=error", () => {
        const writer = createTraceWriter(baseParams());
        writer.appendAssistant([{ type: "text", text: "a" }]);
        const assistant = (index: number) => writer.entries()[index].message as AssistantMessage;
        expect(assistant(0).model).toBe("claude");
        expect(assistant(0).stopReason).toBe("stop");
        writer.setStatus({ status: "error", errorMessage: "x" });
        writer.appendAssistant([{ type: "thinking", text: "b" }]);
        expect(assistant(1).content).toStrictEqual([{ type: "thinking", thinking: "b" }]);
        expect(assistant(1).stopReason).toBe("error");
    });

    it("appendToolResult → toolResult 消息：text 内容块、isError 缺省 false", () => {
        freezeClockAt(T0);
        const writer = createTraceWriter(baseParams());
        writer.appendToolResult("call_1", "Bash", "a.txt\nb.txt", true);
        writer.appendToolResult("call_2", "Read", "ok");
        expect(writer.entries().map((e) => e.message)).toStrictEqual([
            {
                role: "toolResult",
                toolCallId: "call_1",
                toolName: "Bash",
                content: [{ type: "text", text: "a.txt\nb.txt" }],
                isError: true,
                timestamp: T0,
            },
            {
                role: "toolResult",
                toolCallId: "call_2",
                toolName: "Read",
                content: [{ type: "text", text: "ok" }],
                isError: false,
                timestamp: T0,
            },
        ]);
    });

    it("全部消息的 pi-ai 必填字段齐全", () => {
        const writer = createTraceWriter(baseParams());
        writer.appendUser("u");
        writer.appendAssistant([
            { type: "text", text: "t" },
            { type: "thinking", text: "th" },
            { type: "toolCall", id: "c", name: "Bash", arguments: {} },
        ]);
        writer.appendToolResult("c", "Bash", "r");
        for (const entry of writer.entries()) {
            expect(entry.kind).toBe("entry");
            expect(entry.type).toBe("message");
            const message = entry.message as Record<string, unknown>;
            for (const key of REQUIRED[String(message.role)]) {
                expect(key in message, `${String(message.role)}.${key}`).toBe(true);
            }
        }
    });
});

// ─── flush 游标 ──────────────────────────────────────────────────────────────

describe("flush 增量游标", () => {
    it("三态：空 → null；追加后有增量且 baseOffset/total 正确；无新条目再 flush → null", () => {
        const writer = createTraceWriter(baseParams());
        expect(writer.flush()).toBeNull();

        writer.appendUser("任务");
        writer.appendAssistant([{ type: "text", text: "好的" }]);
        writer.appendToolResult("c1", "Bash", "out");
        const firstDelta = writer.flush();
        expect(firstDelta).not.toBeNull();
        expect(firstDelta!.subId).toBe(SUB);
        expect(firstDelta!.baseOffset).toBe(0);
        expect(firstDelta!.total).toBe(3);
        expect(firstDelta!.entries).toStrictEqual(writer.entries());
        expect(firstDelta!.entries.map((e) => e.message.role)).toStrictEqual(["user", "assistant", "toolResult"]);
        expect(writer.flush(), "无新条目 → null").toBeNull();

        writer.appendAssistant([{ type: "thinking", text: "第二步" }]);
        writer.appendUser("继续");
        const second = writer.flush();
        expect(second).not.toBeNull();
        expect(second!.baseOffset).toBe(3);
        expect(second!.total).toBe(5);
        expect(second!.entries).toStrictEqual(writer.entries().slice(3));
        expect(writer.flush()).toBeNull();
    });

    it("entries() 返回全部条目（不受 flush 游标影响）且是副本", () => {
        const writer = createTraceWriter(baseParams());
        writer.appendUser("x");
        writer.appendUser("y");
        expect(writer.flush()).not.toBeNull();
        const all = writer.entries();
        expect(all).toHaveLength(2);
        all.pop();
        expect(writer.entries()).toHaveLength(2);
    });
});

// ─── 侧车 ────────────────────────────────────────────────────────────────────

describe("writeSidecar", () => {
    it("落盘到 extension-data/acp-agents/traces/<ownerKey>/<startedAt>_<subId>.jsonl：每行一个 entry、末尾换行，返回绝对路径", () => {
        const writer = createTraceWriter(baseParams());
        writer.appendUser("任务");
        writer.appendAssistant([{ type: "text", text: "收到" }, { type: "toolCall", id: "c1", name: "Bash", arguments: { cmd: "ls" } }]);
        writer.appendToolResult("c1", "Bash", "out", true);

        const path = writer.writeSidecar();
        const expected = join(root, "extension-data", "acp-agents", "traces", OWNER, `${writer.startedAt}_${SUB}.jsonl`);
        expect(path).toBe(expected);
        expect(path!.startsWith(root)).toBe(true);
        expect(existsSync(expected)).toBe(true);

        const raw = readFileSync(expected, "utf8");
        expect(raw.endsWith("\n")).toBe(true);
        expect(raw.endsWith("\n\n"), "不应有多余空行").toBe(false);
        const parsed = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
        expect(parsed).toStrictEqual(writer.entries());
        for (const record of parsed) {
            expect(record.kind).toBe("entry");
            expect(record.type).toBe("message");
        }
    });

    it("全量覆写幂等：同一文件名反复写入，内容始终等于当前全部条目", () => {
        const writer = createTraceWriter(baseParams());
        writer.appendUser("一");
        const path = writer.writeSidecar()!;
        writer.appendAssistant([{ type: "text", text: "二" }]);
        expect(writer.writeSidecar()).toBe(path);
        expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(2);
        expect(readdirSync(join(root, "extension-data", "acp-agents", "traces", OWNER))).toStrictEqual([`${writer.startedAt}_${SUB}.jsonl`]);
    });

    it("删除同后缀旧侧车（跳过自身），不动其它 subId 的文件与 runs.jsonl", () => {
        const dir = join(root, "extension-data", "acp-agents", "traces", OWNER);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `1_${SUB}.jsonl`), "old\n");
        writeFileSync(join(dir, `2_${SUB}.jsonl`), "older\n");
        writeFileSync(join(dir, `3_${SUB}.jsonl.bak`), "not-a-trace\n");
        writeFileSync(join(dir, `99_prefix_${SUB}.jsonl`), "different-sub-id\n");
        writeFileSync(join(dir, "4_other-sub.jsonl"), "keep\n");
        writeFileSync(join(dir, "runs.jsonl"), "{}\n");

        const writer = createTraceWriter(baseParams());
        writer.appendUser("x");
        const path = writer.writeSidecar();

        expect(path).toBe(join(dir, `${writer.startedAt}_${SUB}.jsonl`));
        expect(readdirSync(dir).sort()).toStrictEqual(
            [`${writer.startedAt}_${SUB}.jsonl`, `3_${SUB}.jsonl.bak`, `99_prefix_${SUB}.jsonl`, "4_other-sub.jsonl", "runs.jsonl"].sort(),
        );
    });

    it("目录位置被普通文件占住 → 返回 null 且不抛（只告警）", () => {
        mkdirSync(join(root, "extension-data", "acp-agents", "traces"), { recursive: true });
        writeFileSync(join(root, "extension-data", "acp-agents", "traces", OWNER), "not a dir\n");
        const writer = createTraceWriter(baseParams());
        writer.appendUser("x");
        expect(() => writer.writeSidecar()).not.toThrow();
        expect(writer.writeSidecar()).toBeNull();
        expect(logger.warn).toHaveBeenCalled();
        expect(readFileSync(join(root, "extension-data", "acp-agents", "traces", OWNER), "utf8")).toBe("not a dir\n");
    });

    it("写入失败时不得先删掉旧侧车（先写后清理）：目标名被目录占住 → null，旧文件仍在", () => {
        const dir = join(root, "extension-data", "acp-agents", "traces", OWNER);
        mkdirSync(dir, { recursive: true });
        const writer = createTraceWriter(baseParams());
        // 目标文件名位置摆一个同名目录：mkdirSync(dir) 成功、writeFileSync 抛 EISDIR
        mkdirSync(join(dir, `${writer.startedAt}_${SUB}.jsonl`));
        writeFileSync(join(dir, `1_${SUB}.jsonl`), "old\n");
        writer.appendUser("x");
        expect(writer.writeSidecar()).toBeNull();
        expect(existsSync(join(dir, `1_${SUB}.jsonl`)), "旧侧车必须保留").toBe(true);
        // 原子写入失败后不得遗留 .tmp 临时文件
        expect(readdirSync(dir).filter((name) => name.includes(".tmp."))).toEqual([]);
        expect(logger.warn).toHaveBeenCalled();
    });

    it("A6 增量写：后续 writeSidecar 仅序列化并追加新增条目（O(Δ)），不再重复清理旧文件；无新增零序列化；文件缺失时自动回退全量写", () => {
        const dir = join(root, "extension-data", "acp-agents", "traces", OWNER);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `1_${SUB}.jsonl`), "old-before-start\n");

        const writer = createTraceWriter(baseParams());
        writer.appendUser("首条消息");
        const path = writer.writeSidecar()!;
        expect(existsSync(join(dir, `1_${SUB}.jsonl`)), "首次落盘清理旧侧车").toBe(false);

        // 首次写入后再放入一个同模式诱饵文件：若后续刷新不重复 readdirSync 清理，它应保持不动
        const decoy = join(dir, `2_${SUB}.jsonl`);
        writeFileSync(decoy, "decoy\n");

        const stringifySpy = vi.spyOn(JSON, "stringify");
        try {
            // 无新增条目时直接命中快路径：零序列化
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).not.toHaveBeenCalled();

            // 追加 1 条新消息：仅序列化这 1 条（O(Δ)）并 append
            writer.appendAssistant([{ type: "text", text: "第二条" }]);
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).toHaveBeenCalledTimes(1);
            expect(existsSync(decoy), "后续刷新不再重复清理旧侧车").toBe(true);

            // 再追加 2 条（模拟终态落盘）：仅序列化新增的 2 条
            stringifySpy.mockClear();
            writer.appendToolResult("c1", "Bash", "ok");
            writer.setStatus({ status: "completed", stopReason: "end_turn" });
            writer.appendAssistant([{ type: "text", text: "完成" }]);
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).toHaveBeenCalledTimes(2);

            // 读侧兼容校验：逐行解析与 writer.entries() 完全一致，末尾单换行
            const raw = readFileSync(path, "utf8");
            expect(raw.endsWith("\n")).toBe(true);
            expect(raw.endsWith("\n\n")).toBe(false);
            const parsed = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
            expect(parsed).toStrictEqual(writer.entries());

            // 异常/重置回退：目标文件被外部截断（字节数不符 writtenBytes）时，无新增与有新增均自动回退全量原子写
            writeFileSync(path, "truncated\n", "utf8");
            stringifySpy.mockClear();
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).toHaveBeenCalledTimes(4);
            expect(readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))).toStrictEqual(writer.entries());

            writeFileSync(path, "short", "utf8");
            stringifySpy.mockClear();
            writer.appendUser("截断后追加");
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).toHaveBeenCalledTimes(5);
            expect(readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))).toStrictEqual(writer.entries());

            // 异常/重置回退：目标文件被外部删除后，下一次 writeSidecar 自动回退全量原子写恢复全部条目
            rmSync(path);
            stringifySpy.mockClear();
            writer.appendUser("恢复后追加");
            expect(writer.writeSidecar()).toBe(path);
            expect(stringifySpy).toHaveBeenCalledTimes(6);
            const restored = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
            expect(restored).toStrictEqual(writer.entries());
        } finally {
            stringifySpy.mockRestore();
        }
    });
});

describe("非法 id 不落盘", () => {
    it("ownerKey 含路径分隔符：writeSidecar 返回 null、不抛、不创建任何文件；details/flush 不受影响", () => {
        const writer = createTraceWriter({ ...baseParams(), ownerKey: "../escape" });
        writer.appendUser("x");
        expect(() => writer.writeSidecar()).not.toThrow();
        expect(writer.writeSidecar()).toBeNull();
        expect(existsSync(join(root, "extension-data", "acp-agents", "traces"))).toBe(false);
        expect(writer.details().sessionId).toBe("../escape");
        expect(writer.flush()?.subId).toBe(SUB);
    });

    it("subId 含非法字符（分隔符/空白/非 ASCII）：writeSidecar 返回 null、不抛、不落盘", () => {
        // 规则：subId 含任何 [A-Za-z0-9._-] 之外的字符即非法（safeSubId 会改动它）
        for (const subId of ["acp/x", "acp\\x", "acp x", "acp中", "", "sess:1"]) {
            const writer = createTraceWriter({ ...baseParams(), subId });
            writer.appendUser("x");
            expect(writer.writeSidecar(), subId).toBeNull();
        }
        expect(existsSync(join(root, "extension-data", "acp-agents", "traces", OWNER))).toBe(false);
    });

    it("合法 subId 含 . _ - 也能落盘（与 safeSubId 白名单一致）", () => {
        const writer = createTraceWriter({ ...baseParams(), subId: "acp.claude_sess-1" });
        writer.appendUser("x");
        expect(writer.writeSidecar()).toBe(join(root, "extension-data", "acp-agents", "traces", OWNER, `${writer.startedAt}_acp.claude_sess-1.jsonl`));
    });

    it("paths 未就绪（root 为空）→ null 不抛", () => {
        state.dataRoot = "";
        const writer = createTraceWriter(baseParams());
        writer.appendUser("x");
        expect(writer.writeSidecar()).toBeNull();
    });
});

describe("liveTraceStatusMap 有界 LRU 终态保留", () => {
    it("done=true 时保留 error / aborted / completed 真实终态、运行配置继承与容量有界（<=500）", () => {
        setLiveAcpTraceStatus("sub-err", "thinking", false);
        setLiveAcpTraceStatus("sub-err", "error", true);
        expect(getLiveAcpTraceStatus("sub-err")).toEqual({ status: "error", done: true });

        setLiveAcpTraceStatus("sub-meta", "thinking", false, { model: " gemini-4-neon ", thoughtLevel: "high", mode: "accept-edits" }, OWNER);
        expect(getLiveAcpTraceStatus("sub-meta")).toEqual({
            status: "thinking",
            done: false,
            sessionId: OWNER,
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "accept-edits",
        });
        setLiveAcpTraceStatus("sub-meta", "completed", true);
        expect(getLiveAcpTraceStatus("sub-meta")).toEqual({
            status: "completed",
            done: true,
            sessionId: OWNER,
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "accept-edits",
        });
        setLiveAcpTraceStatus("sub-meta", "completed", true, { model: "gemini-4-hydrogen", thoughtLevel: undefined, mode: "plan" });
        expect(getLiveAcpTraceStatus("sub-meta")).toEqual({
            status: "completed",
            done: true,
            sessionId: OWNER,
            model: "gemini-4-hydrogen",
            mode: "plan",
        });

        setLiveAcpTraceStatus("sub-abort", "aborted", true);
        expect(getLiveAcpTraceStatus("sub-abort")).toEqual({ status: "aborted", done: true });

        for (let i = 0; i < 520; i++) {
            setLiveAcpTraceStatus(`sub-lru-${i}`, "completed", true);
        }
        // 最早写入的已被逐出，最近写入的保留
        expect(getLiveAcpTraceStatus("sub-lru-0")).toBeUndefined();
        expect(getLiveAcpTraceStatus("sub-lru-519")).toEqual({ status: "completed", done: true });
    });
});
