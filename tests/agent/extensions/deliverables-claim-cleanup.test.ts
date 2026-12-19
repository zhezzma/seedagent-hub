/**
 * deliverables 认领/窗口内存回收测试（D5）：
 * - closeShellWindows 末尾就地过滤过期窗，空数组删除 sessionId 槽位；
 * - shellWindowClaimedElsewhere 遍历时惰性过滤过期窗并删除空槽位；
 * - session 删除钩子（deliverables-cleanup）释放对应 sessionId 的
 *   shellWindowClaims 与 toolClaims 槽位，不伤其他会话。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { deliverablesClaimStatsForTest, activate } from "@/extensions/deliverables/index.js";
const _dlvActivation = activate({
    id: "deliverables",
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    agents: { has: () => false, load: () => ({}) },
    paths: { resolveExecutionCwd: (cfg: { workspaceDir?: string }) => cfg?.workspaceDir || process.cwd() },
    sessions: { trackRunEndWork: () => {} },
} as any);
const sessionObserver = _dlvActivation.sessionObserver!;
const emitSessionDeleteHooks = async (payload: { sessionId: string; agentId?: string }) => {
    await _dlvActivation.hooks?.["session.delete"]?.(payload as any);
};

type FakeEvent = { type: string; toolName?: string; toolCallId?: string; args?: unknown };

interface Receipt {
    kind: string;
    data: { files: Array<{ path: string; change: string; via: string }> };
}

let parent: string;
let repoDir: string;
const prevCwd = process.cwd();

function git(args: string[]): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repoDir, encoding: "utf8" });
}

function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    let currentId = id;
    const active = {
        get id() {
            return currentId;
        },
        agentConfig: { id: "no-such-agent-dlv-cleanup", workspaceDir: parent },
        observe: (fn: (event: FakeEvent) => void) => {
            listener = fn;
            return () => {
                listener = null;
            };
        },
        getBranchEntries: async () => entries,
        postCustomMessage: async (kind: string, data: Receipt["data"]) => {
            sent.push({ kind, data });
        },
    };
    const teardown = sessionObserver("no-such-agent-dlv-cleanup", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        rebindId: (nextId: string) => {
            currentId = nextId;
        },
        teardown,
        sent,
    };
}

function entriesForWindow(touchAt: number, target: string) {
    const end = touchAt + 500;
    return [
        { model: [{ role: "assistant", timestamp: end - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: `cd ${repoDir} && grep -n "x" ${target}` } }] }] },
        { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: end, durationMs: 5000, content: [] }] },
    ];
}

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

describe("deliverables：过期窗回收与 session 删除钩子释放（D5）", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-d5-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "a.ts"), "a");
        writeFileSync(join(repoDir, "b.ts"), "b");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        process.chdir(parent);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        for (const id of [
            "d5-close-A", "d5-lazy-C", "d5-lazy-B", "d5-del-A", "d5-del-B",
            "d5-par-A", "d5-par-B", "p21-leak-A", "p21-leak-B", "p21-td-A", "p21-td-B",
            "r22-zombie-td", "r22-zombie-end", "r22-zombie-B", "r22-rebind-old", "r22-rebind-new", "r22-rebind-B",
        ]) {
            await emitSessionDeleteHooks({ sessionId: id, sessionPath: "", agentId: "a", cwd: parent });
        }
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("closeShellWindows 就地过滤过期窗，空数组时删除 sessionId 槽位", () => {
        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

        const sessionA = makeSession("d5-close-A");
        sessionA.dispatch({ type: "run_start" });
        // 窗口 1 在 t0 开启并闭合
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: "echo 1" } });
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash" });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 1, shellWindows: 1 });

        // 推进 31 分钟（超过 CLAIM_TTL_MS = 30 分钟），再开一个新窗并闭合 → 旧窗被过滤，只留新窗
        fakeNow = baseNow + 31 * 60_000;
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: "echo 2" } });
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash" });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 1, shellWindows: 1 });

        // 再推进 31 分钟，不新开窗直接触发 closeShellWindows（tool_execution_end）→ 全部过期，整槽删除
        fakeNow += 31 * 60_000;
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash" });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 0, shellWindows: 0 });
    });

    it("shellWindowClaimedElsewhere 遍历时惰性过滤过期窗并删除空槽位", async () => {
        const realNow = Date.now();
        const expiredTime = realNow - 31 * 60_000;
        const nowSpy = vi.spyOn(Date, "now");

        // 会话 C 在 31 分钟前开窗并闭窗（窗口已过期，但 C 此后再无事件）
        nowSpy.mockReturnValue(expiredTime);
        const sessionC = makeSession("d5-lazy-C");
        sessionC.dispatch({ type: "run_start" });
        sessionC.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: "echo old" } });
        sessionC.dispatch({ type: "tool_execution_end", toolName: "bash" });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 1, shellWindows: 1 });

        // 恢复真实时间：会话 B 的 mention 流程触发 shellWindowClaimedElsewhere
        nowSpy.mockRestore();
        const sessionB = makeSession("d5-lazy-B");
        sessionB.dispatch({ type: "run_start" });
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        writeFileSync(join(repoDir, "a.ts"), "a-modified");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(touchAt, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
        // C 的过期窗口在 shellWindowClaimedElsewhere 遍历时已被惰性清理并删槽
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 0, shellWindows: 0 });
    });

    it("session 删除钩子释放对应 sessionId 的 shellWindowClaims 与 toolClaims，不伤其他会话且解除阻拦", async () => {
        const sessionA = makeSession("d5-del-A");
        const sessionB = makeSession("d5-del-B");

        // A 认领 b.ts 并开启 shell 窗口；B 认领 a.ts 并开启 shell 窗口
        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: join(repoDir, "b.ts") } });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: "echo a" } });
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash" });

        sessionB.dispatch({ type: "run_start" });
        sessionB.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: join(repoDir, "a.ts") } });
        sessionB.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: "echo b" } });
        sessionB.dispatch({ type: "tool_execution_end", toolName: "bash" });

        expect(deliverablesClaimStatsForTest()).toEqual({ shellSessions: 2, shellWindows: 2, toolFiles: 2 });

        // 删除会话 A：只释放 A 的槽位，B 保持完好
        await emitSessionDeleteHooks({ sessionId: "d5-del-A", sessionPath: "", agentId: "a", cwd: parent });
        expect(deliverablesClaimStatsForTest()).toEqual({ shellSessions: 1, shellWindows: 1, toolFiles: 1 });

        // A 被删除后，B 提及 b.ts 不再因 A 的旧认领/窗口让位，正常报出
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        writeFileSync(join(repoDir, "b.ts"), "b-modified");
        utimesSync(join(repoDir, "b.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(touchAt, "b.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("b.ts");
    });

    it("同会话并行 shell 工具窗精确闭合：先结束 call-1 不误关仍在运行的 call-2，run_end 兜底闭合全部", async () => {
        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

        const sessionA = makeSession("d5-par-A");
        const sessionB = makeSession("d5-par-B");

        sessionA.dispatch({ type: "run_start" });
        // A 并行启动两个 bash 工具：call-1 与 call-2
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "call-1", args: { command: "echo 1" } });
        fakeNow = baseNow + 100;
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "call-2", args: { command: "echo 2" } });

        // t+200ms：call-1 结束，call-2 仍在运行
        fakeNow = baseNow + 200;
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash", toolCallId: "call-1" });

        // t+10s（已远超 call-1 闭合后 WINDOW_LAG_MS=3s）：call-2 仍未闭合，B 提及的文件若 mtime 落在此刻应让位
        fakeNow = baseNow + 10_000;
        sessionB.dispatch({ type: "run_start" });
        const touched = new Date(fakeNow);
        writeFileSync(join(repoDir, "a.ts"), "a-during-call-2");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(fakeNow, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        // 因 A 的 call-2 窗口仍处于开放态，B 必须让位（不冒领）
        await new Promise((r) => setTimeout(r, 400));
        expect(sessionB.sent).toHaveLength(0);

        // A run_end 无参兜底闭合残余未关的 call-2 窗口
        fakeNow = baseNow + 11_000;
        sessionA.dispatch({ type: "run_end" });

        // t+20s（超出 call-2 闭合后的 WINDOW_LAG_MS=3s）：B 再次触发，此时 A 全部窗口已闭 → B 正常报出
        fakeNow = baseNow + 20_000;
        sessionB.dispatch({ type: "run_start" });
        const touchedAfter = new Date(fakeNow);
        writeFileSync(join(repoDir, "a.ts"), "a-after-run-end");
        utimesSync(join(repoDir, "a.ts"), touchedAfter, touchedAfter);
        sessionB.setEntries(entriesForWindow(fakeNow, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
    });

    it("P21：异常会话遗留未闭 shell 窗超过 MAX_OPEN_WINDOW_MS（2 小时）后自动失效并回收，不再永久毒化其他会话", async () => {
        const realNow = Date.now();
        const twoHoursOneMinAgo = realNow - (2 * 60 + 1) * 60_000;
        const nowSpy = vi.spyOn(Date, "now");

        // 会话 A 在 2 小时 1 分钟前开窗但从未收到 tool_execution_end / run_end
        nowSpy.mockReturnValue(twoHoursOneMinAgo);
        const sessionA = makeSession("p21-leak-A");
        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "leaked", args: { command: "sleep 999" } });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 1, shellWindows: 1 });

        // 恢复真实时间：会话 B 的 mention 流程触发 shellWindowClaimedElsewhere → 过期未闭窗被回收，B 正常报出
        nowSpy.mockRestore();
        const sessionB = makeSession("p21-leak-B");
        sessionB.dispatch({ type: "run_start" });
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        writeFileSync(join(repoDir, "a.ts"), "a-after-open-window-ttl");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(touchAt, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 0, shellWindows: 0 });
    });

    it("P21：observer teardown 回调自动闭合该会话未闭 shell 窗，避免异常销毁后毒化其他会话", async () => {
        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

        const sessionA = makeSession("p21-td-A");
        const sessionB = makeSession("p21-td-B");

        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "td-1", args: { command: "echo hi" } });

        // A 未发 tool_execution_end / run_end 即被 teardown（如会话销毁/重绑）
        fakeNow = baseNow + 500;
        sessionA.teardown();

        // t+10s（超出 WINDOW_LAG_MS=3s）：A 的窗口已在 teardown 时刻闭合，B 提及 a.ts 正常报出
        fakeNow = baseNow + 10_000;
        sessionB.dispatch({ type: "run_start" });
        const touched = new Date(fakeNow);
        writeFileSync(join(repoDir, "a.ts"), "a-after-teardown");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(fakeNow, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
    });

    it("R2-2：超过 2h 的未闭僵尸窗经 teardown / run_end 闭合后当场回收、不续命 30 分钟且绝不阻拦并行会话", async () => {
        const realNow = Date.now();
        const nowSpy = vi.spyOn(Date, "now");

        // 会话 A1 在 2 小时 1 分钟前开窗（刚超 2h）；会话 A2 在 3 小时前开窗
        nowSpy.mockReturnValue(realNow - (2 * 60 + 1) * 60_000);
        const sessionA1 = makeSession("r22-zombie-td");
        sessionA1.dispatch({ type: "run_start" });
        sessionA1.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "z-1", args: { command: "sleep 999" } });

        nowSpy.mockReturnValue(realNow - 3 * 60 * 60_000);
        const sessionA2 = makeSession("r22-zombie-end");
        sessionA2.dispatch({ type: "run_start" });
        sessionA2.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "z-2", args: { command: "sleep 999" } });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 2, shellWindows: 2 });

        // 回到当前时刻：分别通过 teardown 与 run_end 闭合，两个超 2h 僵尸窗都必须当场回收（绝不以 now 续命）
        nowSpy.mockRestore();
        sessionA1.teardown();
        sessionA2.dispatch({ type: "run_end" });
        expect(deliverablesClaimStatsForTest()).toMatchObject({ shellSessions: 0, shellWindows: 0 });

        // 紧接着同一时刻（0ms 内，无需等 WINDOW_LAG_MS）：并行会话 B 提及 a.ts 必须立即报出，不被阻拦
        const sessionB = makeSession("r22-zombie-B");
        sessionB.dispatch({ type: "run_start" });
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        writeFileSync(join(repoDir, "a.ts"), "a-zombie-not-revived");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(touchAt, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
    });

    it("R2-2：rebindToSession 切换 active.id 后，teardown 同时闭合旧 sessionId 的未闭 shell 窗", async () => {
        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

        const sessionA = makeSession("r22-rebind-old");
        const sessionB = makeSession("r22-rebind-B");

        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", toolCallId: "rb-1", args: { command: "echo old" } });

        // 模拟 ActiveSession.rebindToSession 变更 active.id 后再 teardown
        sessionA.rebindId("r22-rebind-new");
        fakeNow = baseNow + 500;
        sessionA.teardown();

        // t+10s（超出 WINDOW_LAG_MS=3s）：旧 sessionId 的窗口已随 teardown 闭合，并行会话 B 不被阻拦
        fakeNow = baseNow + 10_000;
        sessionB.dispatch({ type: "run_start" });
        const touched = new Date(fakeNow);
        writeFileSync(join(repoDir, "a.ts"), "a-after-rebind-teardown");
        utimesSync(join(repoDir, "a.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(fakeNow, "a.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent).toHaveLength(1);
        expect(sessionB.sent[0]!.data.files.map((f) => f.path)).toContain("a.ts");
    });
});
