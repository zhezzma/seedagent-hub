/**
 * 仓内提及候选的并行让位端到端（独立文件：模块级 toolClaims/shell 窗口
 * 状态按测试文件隔离，claim 测试同款）。
 *
 * 修复契约的两条不变量（评审 #7）：
 * 1. 他方认领让位——会话 A 的 write 工具 start 认领 x.ts（不落盘，失败
 *    调用认领保留语义）→ B 的 heredoc 脚本提及 x.ts 且同刻落盘（模拟
 *    B 的脚本真写）：B 让位不报（直接证据 > 提及推定）；同命令提及的
 *    y.ts 无认领 → B 照报（提及候选主路不受让位误伤）。
 * 2. 提及不 claim——会话 A 只在命令文本里提及 z.ts（只读，无写语法），
 *    不产生认领；B 的命令同样提及 z.ts 且 z.ts 在 B 窗口内被改 →
 *    B 的提及候选照报（提及只是候选来源，认领才是让位依据）。
 *    历史注：本用例曾以「B 的 mtime 撞窗反向归因」为观察载体，反向
 *    归因已移除（2414 误报），观察点换成提及候选主路。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    const active = {
        id,
        agentConfig: { id: "no-such-agent-dlv-mclaim", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-mclaim", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

describe("deliverables：仓内提及候选的并行让位", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-mclaim-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "x.ts"), "old");
        writeFileSync(join(repoDir, "y.ts"), "old");
        writeFileSync(join(repoDir, "z.ts"), "old");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("他方 write 认领 x.ts：B 的提及让位不报；未认领的 y.ts 照报", async () => {
        const a = makeSession("dlv-mclaim-a");
        a.dispatch({ type: "run_start" });
        // A 的 write start 认领 x.ts（不落盘——认领在 start 时刻已登记）
        a.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: join(repoDir, "x.ts") } });

        const command = [
            `cd ${repoDir} && python3 - <<'EOF'`,
            "import io",
            "for p in ['x.ts', 'y.ts']:",
            "    s = io.open(p, encoding='utf-8').read()",
            "    io.open(p, 'w', encoding='utf-8').write(s + 'new')",
            "EOF",
        ].join("\n");
        const b = makeSession("dlv-mclaim-b");
        b.dispatch({ type: "run_start" });
        b.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(join(repoDir, "x.ts"), "oldnew"); // 模拟 B 的脚本落盘（落入 B 窗口）
        writeFileSync(join(repoDir, "y.ts"), "oldnew");
        const now = Date.now();
        b.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now, durationMs: 300, content: [] }] },
        ]);
        b.dispatch({ type: "run_end" });

        await waitForReceipt(b.sent);
        const changes = Object.fromEntries(b.sent[0].data.files.map((f) => [f.path, f.change]));
        expect(changes["x.ts"]).toBeUndefined(); // 他方认领：让位不冒领
        expect(changes["y.ts"]).toBe("modified"); // 无认领：提及候选主路照报
    });

    it("提及不 claim：A 只读提及 z.ts，不挡 B 的提及候选照报", async () => {
        // A 的命令引用 z.ts（只读，无写语法）→ 提及登记但不 claim。
        // 时序注意：A 的 bash 窗口（含 +3s LAG）必须先过去，否则 B 的提及
        // 候选会因「窗口重叠歧义」让位——那测的是窗口让位不是 claim 让位
        const a = makeSession("dlv-mclaim-ro");
        a.dispatch({ type: "run_start" });
        a.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `cd ${repoDir} && grep -n "old" z.ts` } });
        a.dispatch({ type: "tool_execution_end", toolName: "bash" }); // 闭窗
        await new Promise((r) => setTimeout(r, 3300)); // 等他方窗口 LAG 过去（含前用例窗口）

        // B 的命令同样提及 z.ts，窗口内 z.ts 被改 → B 的提及候选主路照报
        const b = makeSession("dlv-mclaim-b2");
        const command = `cd ${repoDir} && grep -n "old" z.ts`;
        b.dispatch({ type: "run_start" });
        b.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(join(repoDir, "z.ts"), "oldnew");
        const now = Date.now();
        b.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c2", isError: false, timestamp: now, durationMs: 200, content: [] }] },
        ]);
        b.dispatch({ type: "run_end" });

        await waitForReceipt(b.sent);
        const changes = Object.fromEntries(b.sent[0].data.files.map((f) => [f.path, f.via]));
        expect(changes["z.ts"]).toBe("tool-input"); // A 的提及没挡 B 的提及候选（提及不 claim）
    }, 15000);
});
