/**
 * mv/rename 目标的 mtime 门豁免回归（真实 git 仓端到端）。
 *
 * bug 复现（修复前红）：同盘 rename 保留源文件 mtime（Windows/POSIX 通用文件
 * 系统语义）——AI 本轮 `mv a.ts b.ts` 移动既有文件时，b.ts 的 mtime 早于本轮
 * runStart，低置信候选的 mtime 归因门将其拦截 → 目标侧系统性漏报（面板只见
 * 「a.ts 已删除」，b.ts 无影）。区域外分支对同场景用 shellExisted pre-state
 * 判新建（start 时刻不存在 = 本轮产物），仓内分支却只信 mtime——同一证据的
 * 采纳标准不对称即 bug 根源。
 *
 * 修复契约：低置信 mtime 门对「start 快照证明本轮新建」的目标豁免
 * （shellExisted === false）——与区域外路径对称；git 匹配随后给出正确语义
 * （?? → created / R → renamed）。未快照路径（undefined，恢复场景）保持
 * 原 mtime 门（保守不变）。
 *
 * 环境驱动：真实临时 git 仓（discoverRepos 按一级子目录发现），chdir 到父
 * 目录 + 不存在的 agentId → cwd 解析 catch 落 process.cwd()，零 config mock。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, utimesSync } from "node:fs";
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

let parent: string;
let repoDir: string;
const prevCwd = process.cwd();

function git(args: string[], cwd: string): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

/** 等 deliverables 回执到达（git status 异步在飞，轮询上限 5s） */
async function waitForReceipt(sent: unknown[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

interface Receipt {
    kind: string;
    data: { files: Array<{ path: string; change: string; mode: string | null }>; summary: Record<string, number> };
}

/** 建观察者 + 派发一轮「mv 既有文件」的工具事件，返回回执收集器 */

describe("deliverables：mv/rename 目标不被 mtime 门误拦", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-mv-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"], repoDir);
        writeFileSync(join(repoDir, "a.ts"), "old-content");
        git(["add", "a.ts"], repoDir);
        git(["commit", "-q", "-m", "init"], repoDir);
        process.chdir(parent); // cwd 解析 catch 落 process.cwd()；discoverRepos 见 repo 一级子目录
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("mv 既有文件：源报 deleted、目标报 created（rename 保留的旧 mtime 不再拦截目标）", async () => {
        // a.ts mtime 拨回 60s 前（既有文件的旧修改时刻——mv 后被 b.ts 继承）
        const past = new Date(Date.now() - 60_000);
        utimesSync(join(repoDir, "a.ts"), past, past);

        const sent: Receipt[] = [];
        let listener: ((event: FakeEvent) => void) | null = null;
        let entries: unknown[] = [];
        const active = {
            id: "dlv-mv-target",
            agentConfig: { id: "no-such-agent-dlv-mv", workspaceDir: parent },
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
        sessionObserver("no-such-agent-dlv-mv", active as never);

        const command = `mv ${join(repoDir, "a.ts")} ${join(repoDir, "b.ts")}`;
        listener!({ type: "run_start" });
        listener!({ type: "tool_execution_start", toolName: "bash", args: { command } });
        renameSync(join(repoDir, "a.ts"), join(repoDir, "b.ts")); // 工具落盘：rename 保留旧 mtime
        const now = Date.now();
        entries = [
            { model: [{ role: "assistant", timestamp: now - 500, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now, durationMs: 400, content: [] }] },
        ];
        listener!({ type: "run_end" });

        await waitForReceipt(sent);
        expect(sent.length).toBe(1);
        expect(sent[0].kind).toBe("deliverables");
        const changes = Object.fromEntries(sent[0].data.files.map((f) => [f.path, f.change]));
        expect(changes["a.ts"]).toBe("deleted"); // 源侧：git D + pre-state 证据
        expect(changes["b.ts"]).toBe("created"); // 目标侧：rename 保留旧 mtime，pre-state 豁免后由 ?? 映射
    });
});
