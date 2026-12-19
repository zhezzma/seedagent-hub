/**
 * 反向归因（脚本归因）移除回归：git/mtime 只是验证，不是产出来源。
 *
 * 2414 实测误报：审核会话整轮只读（git diff/grep/sed），用户在 Unity
 * 里手动保存 prefab——mtime 恰落入某条只读 bash 的执行窗口（±容差外延），
 * 被反向归因报为 via:"script" 的本轮产出。工具输入从未收集到该文件，
 * 产出却从 git 变化表反向冒出来——违背「工具输入是唯一文件源，
 * git/mtime 只做验证」的采集模型。
 *
 * 场景：tracked 文件在轮内被外部（用户）修改，mtime 撞上本会话只读
 * 命令窗口 → 断言零产出（无行为证据不冒领）。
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
        agentConfig: { id: "no-such-agent-dlv-ro-win", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-ro-win", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

describe("deliverables：只读窗口内的外部写入不冒领（反向归因移除）", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-ro-win-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "prefab.txt"), "old");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("用户手改撞上只读命令窗口：零产出（2414 复现）", async () => {
        const session = makeSession("dlv-ro-win-A");
        // 2414 该轮真实形态的只读命令（纯查询，无写盘能力）
        const command = "git diff HEAD --stat -- '*.cs' '*.md' | tail -60";
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        // 用户在命令执行期间手动保存（模拟 Unity 保存 prefab）
        writeFileSync(join(repoDir, "prefab.txt"), "user-edited");
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        utimesSync(join(repoDir, "prefab.txt"), touched, touched);
        session.dispatch({ type: "tool_execution_end", toolName: "bash" });
        const end = touchAt + 100;
        session.setEntries([
            { model: [{ role: "assistant", timestamp: end - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: end, durationMs: 5000, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        // 反向归因存在时：prefab.txt git 脏 + mtime 撞窗 → 报 via:"script"（误报）
        // 反向归因移除后：无候选 → 无产出（git/mtime 只是验证，不是来源）
        await new Promise((r) => setTimeout(r, 800));
        expect(session.sent.length).toBe(0);
    });

    it("纯读命令提及路径 + 外部同窗手改：提及候选走正向验证路，不受影响", async () => {
        // 提及（工具输入）是合法候选来源：命令文本提到 prefab.txt + git 脏 +
        // mtime 落自身窗口 + 无他方认领 → 正向路照报（这是采集模型内行为，
        // 与反向归因的「零证据冒领」不同——有无行为证据之别）。
        // 时序：先等上一用例会话的窗口 LAG（+3s）过去，否则他方窗口重叠
        // 让位（宁漏勿报）会把本用例的提及候选一并让掉
        await new Promise((r) => setTimeout(r, 3500));
        const session = makeSession("dlv-ro-win-B");
        const command = `grep -n "m_Terrain" ${join(repoDir, "prefab.txt")} | head -80`;
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(join(repoDir, "prefab.txt"), "user-edited-2");
        const touchAt = Date.now();
        const touched = new Date(touchAt);
        utimesSync(join(repoDir, "prefab.txt"), touched, touched);
        session.dispatch({ type: "tool_execution_end", toolName: "bash" });
        const end = touchAt + 100;
        session.setEntries([
            { model: [{ role: "assistant", timestamp: end - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: end, durationMs: 5000, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await new Promise((r) => {
            const deadline = Date.now() + 4000;
            const poll = () => {
                if (session.sent.length > 0 || Date.now() > deadline) r();
                else setTimeout(poll, 50);
            };
            poll();
        });
        expect(session.sent.length).toBe(1);
        expect(session.sent[0].data.files[0].via).toBe("tool-input");
    }, 15000);
});
