/**
 * 仓内提及候选 × 轮内 commit 端到端（独立文件：模块级认领/窗口状态按测试
 * 文件隔离）。
 *
 * gamer-50566 事故复现：python3 <<'PYEOF' 脚本改仓内 .cs 后，AI 轮末
 * `git add -A && git commit` 把变化移出 status——旧规则「低置信候选 status
 * 干净 → 丢弃（只是被提到）」把提及候选全灭，整轮仓内产出零报告。
 *
 * 修复契约：status 干净的候选（含低置信/提及）统一进 commit 检测，本轮
 * 提交清单命中 = git 硬证据 → 报 mode=commit；log 未命中的低置信维持丢弃
 * （提及≠动作），高置信维持 gitignore 区域报出。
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
    data: { files: Array<{ path: string; change: string; mode: string | null; ref: string | null; via: string }> };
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
        agentConfig: { id: "no-such-agent-dlv-mcommit", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-mcommit", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

describe("deliverables：仓内提及候选 × 轮内 commit", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-mcommit-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "Command.cs"), "old");
        writeFileSync(join(repoDir, "Unrelated.cs"), "old");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("gamer-50566 复现：heredoc 改仓内文件 + 轮内 commit → 报 mode=commit", async () => {
        const command = [
            `cd ${repoDir} && python3 << 'PYEOF'`,
            "p = 'Command.cs'",
            "s = open(p, encoding='utf-8').read()",
            "open(p, 'w', encoding='utf-8').write(s + 'new')",
            "PYEOF",
        ].join("\n");
        const session = makeSession("dlv-mcommit-1");
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(join(repoDir, "Command.cs"), "oldnew"); // 脚本等效落盘
        git(["add", "-A"]); // AI 轮内提交（与实拍命令的 git add -A && git commit 对齐）
        git(["commit", "-q", "-m", "fix: script edit"]);
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 600, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now - 100, durationMs: 400, content: [] }] },
            { model: [{ role: "assistant", timestamp: now - 50, content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: `cd ${repoDir} && git add -A && git commit -q -m "fix"` } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c2", isError: false, timestamp: now, durationMs: 100, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await waitForReceipt(session.sent);
        const files = Object.fromEntries(session.sent[0].data.files.map((f) => [f.path, f]));
        expect(files["Command.cs"]).toMatchObject({ change: "modified", mode: "commit", via: "tool-input" });
        expect(files["Command.cs"].ref).toMatch(/^[0-9a-f]{7,}$/); // commit 短哈希可点 diff
    });

    it("只读提及 + 轮内 commit 了别的文件 → 不报（log 未命中维持丢弃）", async () => {
        // 时序隔离：beforeAll 的 init 提交距本用例 runStart 必须 >1s（提交
        // 复判容差）——否则 init（含 Unrelated.cs）落在容差窗内被当本轮提交
        await new Promise((r) => setTimeout(r, 1200));
        const command = `cd ${repoDir} && python3 << 'PYEOF'\np = 'Unrelated.cs'\ns = open(p, encoding='utf-8').read()\nprint(s)\nPYEOF`;
        const session = makeSession("dlv-mcommit-2");
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        // 轮内提交了一个未被提及的文件（提及的 Unrelated.cs 没改、不在清单）
        writeFileSync(join(repoDir, "Other.txt"), "data");
        git(["add", "-A"]);
        git(["commit", "-q", "-m", "other"]);
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "c3", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c3", isError: false, timestamp: now, durationMs: 300, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await new Promise((r) => setTimeout(r, 800));
        expect(session.sent.length).toBe(0); // 提及不在本轮提交清单 → 没真改过
    });

    it("gamer 核心形态：heredoc 新建文件 + 轮内 commit → 报 created（A 字母作 change 源）", async () => {
        // 时序隔离：前用例会话的已闭 shell 窗口（+3s LAG）不得罩住本用例落盘
        await new Promise((r) => setTimeout(r, 3300));
        const command = [
            `cd ${repoDir} && python3 << 'PYEOF'`,
            "p = 'NewCmd.cs'",
            "open(p, 'w', encoding='utf-8').write('brand new')",
            "PYEOF",
        ].join("\n");
        const session = makeSession("dlv-mcommit-3");
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(join(repoDir, "NewCmd.cs"), "brand new"); // 新建落盘（mtime 落本窗口）
        git(["add", "-A"]);
        git(["commit", "-q", "-m", "feat: new file"]);
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 500, content: [{ type: "toolCall", id: "c4", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c4", isError: false, timestamp: now, durationMs: 300, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await waitForReceipt(session.sent);
        const files = Object.fromEntries(session.sent[0].data.files.map((f) => [f.path, f]));
        expect(files["NewCmd.cs"]).toMatchObject({ change: "created", mode: "commit" });
    });
});
