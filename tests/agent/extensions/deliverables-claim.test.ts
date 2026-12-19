/**
 * 工具认领登记（claimTool/claimedElsewhere）语义回归（真实 git 仓）。
 *
 * 机制：各会话工具执行在 tool_execution_start 时刻对写目标登记认领
 * （Map<abs, Map<sessionId, at>> 按会话分槽）；提及候选（命令文本提到 +
 * git 脏 + mtime 落自身窗口）的 mtime 门发现目标已被【其他】会话认领
 * → 让位不报（直接证据 > mtime 推定）。本会话自己的认领（含上一轮
 * 遗留，如后台延迟写盘）不拦自己。
 *
 * 场景驱动：会话 A 认领 x.ts（write start，不落盘——失败调用认领保留
 * 语义）→ 人工 touch x.ts/y.ts 落入 B 的命令窗口（模拟并行写入者真写/
 * 用户手改）→ B 的命令提及两者：x.ts 让位不报，y.ts 无认领照报。
 *
 * 历史注：本测试曾以「mtime 撞窗反向归因（via:script）」为观察载体，
 * 反向归因已移除（2414 误报：用户手改撞只读命令窗口被冒领为本会话
 * 脚本产出）——git/mtime 只是验证不是来源，认领登记现由提及门消费。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { activate } from "@/extensions/deliverables/index.js";
const sessionObserver = activate({
    id: "deliverables",
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    agents: { has: () => false, load: () => ({}) },
    paths: { resolveExecutionCwd: (cfg: { workspaceDir?: string }) => cfg?.workspaceDir || process.cwd() },
    sessions: { trackRunEndWork: () => {} },
} as any).sessionObserver!;

type FakeEvent = { type: string; toolName?: string; args?: unknown };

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

/** 单会话观察者假件：dispatch 派发事件；entries 注入本轮条目；sent 收回执 */
function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    const active = {
        id,
        agentConfig: { id: "no-such-agent-dlv-claim", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-claim", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

/** B 轮条目：一条成功只读 bash，命令提及 targets（grep 读两者）——窗口覆盖 touchAt 时刻 */
function entriesForWindow(touchAt: number, targets: string) {
    const end = touchAt + 500;
    return [
        { model: [{ role: "assistant", timestamp: end - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: `cd ${repoDir} && grep -n "TODO" ${targets}` } }] }] },
        { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: end, durationMs: 5000, content: [] }] },
    ];
}

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

describe("deliverables：工具认领登记（提及门的让位裁决）", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-claim-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "x.ts"), "x");
        writeFileSync(join(repoDir, "y.ts"), "y");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("他方认领的提及候选让位不报；未认领的照报", async () => {
        const sessionA = makeSession("dlv-claim-A");
        const sessionB = makeSession("dlv-claim-B");

        sessionB.dispatch({ type: "run_start" }); // B 轮开始（runStart 就位）
        // A 的 write start 认领 x.ts（不落盘：失败调用认领保留语义）
        sessionA.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: join(repoDir, "x.ts") } });
        // x/y 均被真改（内容变化进 status；mtime 落入 B 的 shell 窗口——模拟并行写入者真写/用户手改）
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        writeFileSync(join(repoDir, "x.ts"), "x-edited");
        writeFileSync(join(repoDir, "y.ts"), "y-edited");
        utimesSync(join(repoDir, "x.ts"), touched, touched);
        utimesSync(join(repoDir, "y.ts"), touched, touched);
        sessionB.setEntries(entriesForWindow(touchAt, "x.ts y.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent.length).toBe(1);
        const changes = Object.fromEntries(sessionB.sent[0].data.files.map((f) => [f.path, f.via]));
        expect(changes["y.ts"]).toBe("tool-input"); // 无认领：提及候选过 mtime 门照报
        expect(changes["x.ts"]).toBeUndefined(); // 他方认领：让位（mtime 推定 < 直接证据）
    });

    it("本会话自己的认领（上一轮遗留）不拦自己：提及候选照报", async () => {
        const sessionB = makeSession("dlv-claim-B2");
        // 上一轮：B 的 bash start 认领 z.ts（echo 重定向目标；不落盘）
        sessionB.dispatch({ type: "run_start" });
        sessionB.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `echo hi > ${join(repoDir, "z.ts")}` } });
        sessionB.dispatch({ type: "run_end" });
        await new Promise((r) => setTimeout(r, 100)); // 上一轮收尾（空条目早退，认领已留存）

        // 本轮：z.ts 落入 B 的新窗口（如上一轮后台进程延迟写盘）且被 B 的命令提及
        writeFileSync(join(repoDir, "z.ts"), "late");
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        utimesSync(join(repoDir, "z.ts"), touched, touched);
        sessionB.dispatch({ type: "run_start" });
        sessionB.setEntries(entriesForWindow(touchAt, "z.ts"));
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent.length).toBe(1);
        const changes = Object.fromEntries(sessionB.sent[0].data.files.map((f) => [f.path, f.via]));
        expect(changes["z.ts"]).toBe("tool-input"); // 自己的认领（上一轮遗留）不拦自己
    });
});
