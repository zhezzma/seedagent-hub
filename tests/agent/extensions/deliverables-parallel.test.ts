/**
 * 并行会话同步执行的产出物归因回归（真实 git 仓端到端）。
 *
 * 实测误报场景（main-3816/3774 同步测试，2026-10-23 19:31）：两会话在
 * workspace 下各建子仓、同步执行同构操作（write + cat>gen.py heredoc +
 * python 生成 report.txt）。3816 的回执冒领了 3774 的 gen.py/report.txt：
 *
 * 1. gen.py 漏认领：heredoc 体未摘除时，引号剥离把 cd 路径引号与 python
 *    体内引号链式错配成「多行引号串」，`cat > gen.py <<'EOF'` 整段被剥
 *    → 写目标零抽取 → 会话 A 的认领未登记 → B 的 mtime 撞窗冒领。
 *    修复：extract 先摘 heredoc 体再剥引号——heredoc 头部的写目标正常
 *    抽取 + 认领让位生效。
 * 2. report.txt 无认领可让：python 运行期间写的文件无工具级调用——
 *    双会话 shell 窗口完全重叠时 mtime 分不清写入者。修复：shell 窗口
 *    按会话登记（start 开窗/end+run_end 闭窗），脚本归因时其他会话窗口
 *    也覆盖 mtime → 不冒领（宁漏勿报——本会话自己的 report.txt 在完全
 *    同步歧义下同样不报，只有写目标直接可见的产出仍报）。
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
    data: { files: Array<{ path: string; change: string; via: string; repo: string | null }> };
}

let parent: string;
let repoA: string;
let repoB: string;
const prevCwd = process.cwd();

function git(args: string[], cwd: string): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    const active = {
        id,
        agentConfig: { id: "no-such-agent-dlv-par", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-par", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

const heredocCmd = (repo: string) =>
    `cd "${repo.replace(/\\/g, "/")}" && cat > gen.py <<'EOF'\nfrom pathlib import Path\n\nPath("report.txt").write_text("generated", encoding="utf-8")\nprint("done")\nEOF\npython gen.py && cat report.txt`;

describe("deliverables：并行会话同步执行的归因隔离", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-par-"));
        for (const name of ["repoA", "repoB"]) {
            const dir = join(parent, name);
            mkdirSync(dir);
            git(["init", "-q"], dir);
            writeFileSync(join(dir, "seed.txt"), "seed");
            git(["add", "."], dir);
            git(["commit", "-q", "-m", "init"], dir);
        }
        repoA = join(parent, "repoA");
        repoB = join(parent, "repoB");
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("双会话同步 heredoc+python：B 不冒领 A 的 gen.py/report.txt；B 自己的 gen.py（直接证据）仍报出", async () => {
        const sessionA = makeSession("dlv-par-A");
        const sessionB = makeSession("dlv-par-B");

        // —— 双会话同步执行（A 略先开窗、略后闭窗，覆盖同一时段）——
        sessionB.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: heredocCmd(repoA) } });
        sessionB.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: heredocCmd(repoB) } });
        // A 侧工具落盘（heredoc 直写 gen.py + python 间接写 report.txt）
        writeFileSync(join(repoA, "gen.py"), "print('A')");
        writeFileSync(join(repoA, "report.txt"), "A-report");
        // B 侧工具落盘（同构）
        writeFileSync(join(repoB, "gen.py"), "print('B')");
        writeFileSync(join(repoB, "report.txt"), "B-report");
        // A 先闭窗（bash end）
        sessionA.dispatch({ type: "tool_execution_end", toolName: "bash" });
        // B 的本轮条目：write（直接证据）+ bash toolResult（窗口覆盖全部写盘时刻）
        sessionB.setEntries([
            { model: [{ role: "assistant", timestamp: Date.now() - 1500, content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: join(repoB, "todo.md") } }] }] },
            { model: [{ role: "toolResult", toolCallId: "w1", isError: false, timestamp: Date.now() - 1400, durationMs: 100, content: [] }] },
            { model: [{ role: "assistant", timestamp: Date.now() - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: heredocCmd(repoB) } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: Date.now(), durationMs: 9000, content: [] }] },
        ]);
        // B 的 write 落盘（本轮工具输入直写）
        writeFileSync(join(repoB, "todo.md"), "todo");
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent.length).toBe(1);
        const byRepo = (name: string) => sessionB.sent[0].data.files.filter((f) => f.repo === name);
        const bFiles = byRepo("repoB");
        const aFiles = byRepo("repoA");

        // B 自己的产出：write 直写（tool-input）+ heredoc 直写目标（tool-input，
        // 修复前因引号错配走 script 兜底/漏抽）；report.txt 为脚本间接产出——
        // 双会话窗口完全重叠（A 窗口覆盖 B 的写盘时刻）→ 歧义不冒领，B 自己也不报
        const bByPath = Object.fromEntries(bFiles.map((f) => [f.path, f.via]));
        expect(bByPath["todo.md"]).toBe("tool-input");
        expect(bByPath["gen.py"]).toBe("tool-input"); // heredoc 修复实证：抽取成功
        expect(bByPath["report.txt"]).toBeUndefined(); // 窗口重叠歧义：宁漏勿报
        // A 的产出：gen.py（认领让位）与 report.txt（窗口让位）都不冒领
        expect(aFiles).toEqual([]);
    });
});
