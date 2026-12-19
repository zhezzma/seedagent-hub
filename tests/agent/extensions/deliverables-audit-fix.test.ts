/**
 * 审计修复回归（真实 git 仓）：中-1 / 中-2 / 低-5。
 *
 * 中-1：commit 检测对 deleted 候选零验证放行——并行会话 rm+commit 后，
 *   本会话 rm -f 空转成功（start 时文件已不存在，快照 false），log 命中
 *   D 字母直达 push → 冒领并行会话的删除。修复：补与 status 分支同款
 *   deleted pre-state 门（shellExisted !== true → continue）。
 * 中-2：净零豁免把「写过」当「新建」——覆盖写（轮前已存在）后删是净
 *   deleted，却被 writtenThisRound 无差别豁免压制（untracked 漏报）；
 *   tracked 场景走 status=D 分支，write 的 modified 动作标签盖掉删除
 *   终态报 modified。修复：净零集只收「本轮新建」（existedBefore===false）；
 *   git D 是轮末终态硬证据，动作标签让位。
 * 低-5：gitignore 分支不验证 ignore 状态——tracked 空转 write（内容与
 *   HEAD 逐字节相同）status 干净 + log 未命中 + 在盘 → 被当 gitignore
 *   产出报 modified。修复：git check-ignore 裁决，非 ignored 的干净
 *   高置信丢弃（空转/被外部还原，无净变化）。
 */
import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as gitModule from "@/extensions/deliverables/git.js";
import { activate } from "@/extensions/deliverables/index.js";
const sessionObserver = activate({
    id: "deliverables",
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    agents: { has: () => false, load: () => { throw new Error("agent not found"); } },
    paths: { resolveExecutionCwd: (cfg: { workspaceDir?: string }) => cfg?.workspaceDir || process.cwd() },
    sessions: { trackRunEndWork: () => {} },
} as any).sessionObserver!;

type FakeEvent = { type: string; toolName?: string; args?: unknown };

interface Receipt {
    kind: string;
    data: { files: Array<{ path: string; change: string; via: string; mode: string | null }> };
}

let parent: string;
let repoDir: string;
let untouchedRepoDir: string;

function git(args: string[], cwd = repoDir): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    const active = {
        id,
        agentConfig: { id: "no-such-agent-dlv-audit", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-audit", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

/** entries：write（成功）+ bash（成功）——本轮先写后删 */
function writeThenRmEntries(writePath: string, rmCommand: string, now = Date.now()): unknown[] {
    return [
        { model: [{ role: "assistant", timestamp: now - 2000, content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: writePath } }] }] },
        { model: [{ role: "toolResult", toolCallId: "w1", isError: false, timestamp: now - 1500, durationMs: 100, content: [] }] },
        { model: [{ role: "assistant", timestamp: now - 1000, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: rmCommand } }] }] },
        { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now - 500, durationMs: 100, content: [] }] },
    ];
}

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

describe("deliverables：审计修复（中-1/中-2/低-5）", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-audit-"));
        repoDir = join(parent, "repo");
        mkdirSync(repoDir);
        git(["init", "-q"]);
        writeFileSync(join(repoDir, "cache.log"), "old");
        writeFileSync(join(repoDir, "notes.md"), "old");
        writeFileSync(join(repoDir, "same.txt"), "stable");
        writeFileSync(join(repoDir, ".gitignore"), "ignored.log\nignored2.log\n");
        git(["add", "."]);
        git(["commit", "-q", "-m", "init"]);
        untouchedRepoDir = join(parent, "untouched-repo");
        mkdirSync(untouchedRepoDir);
        git(["init", "-q"], untouchedRepoDir);
        writeFileSync(join(untouchedRepoDir, "seed.txt"), "seed");
        git(["add", "."], untouchedRepoDir);
        git(["commit", "-q", "-m", "init"], untouchedRepoDir);
    });

    afterAll(() => {
        rmSync(parent, { recursive: true, force: true });
    });

    it("中-1：并行会话删+commit，本会话 rm -f 空转 → 不冒领", async () => {
        const session = makeSession("dlv-audit-m1");
        session.dispatch({ type: "run_start" });
        // 并行会话：删 cache.log 并 commit（变化移出 status）
        git(["rm", "-q", "cache.log"]);
        git(["commit", "-q", "-m", "remove cache"]);
        // 本会话：rm -f 空转（start 时文件已不存在 → 快照 false）
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `cd ${repoDir} && rm -f cache.log` } });
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: `cd ${repoDir} && rm -f cache.log` } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now, durationMs: 100, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        // 修复前：log 命中 D → deleted 候选绕过 pre-state 门 → 冒领
        await new Promise((r) => setTimeout(r, 800));
        expect(session.sent.length).toBe(0);
    });

    it("中-2a：untracked 轮前已存在，覆盖写后 rm → 报 deleted（净零豁免只属新建）", async () => {
        const session = makeSession("dlv-audit-m2a");
        const file = join(repoDir, "scratch.tmp");
        writeFileSync(file, "old"); // 轮前已存在（untracked）
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: file } });
        writeFileSync(file, "new"); // 覆盖写落盘
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `cd ${repoDir} && rm scratch.tmp` } });
        rmSync(file); // 删除
        session.setEntries(writeThenRmEntries(file, `cd ${repoDir} && rm scratch.tmp`));
        session.dispatch({ type: "run_end" });

        // 修复前：writtenThisRound 无差别豁免 → 漏报；修复后：净删除证据完整 → 报
        await waitForReceipt(session.sent);
        expect(session.sent.length).toBe(1);
        expect(session.sent[0].data.files[0].change).toBe("deleted");
    });

    it("中-2b：tracked 覆盖写后 rm（status=D）→ 报 deleted（git 终态硬证据）", async () => {
        const session = makeSession("dlv-audit-m2b");
        const file = join(repoDir, "notes.md");
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: file } });
        writeFileSync(file, "new"); // 覆盖写落盘
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `cd ${repoDir} && rm notes.md` } });
        rmSync(file); // 删除 → git status D
        session.setEntries(writeThenRmEntries(file, `cd ${repoDir} && rm notes.md`));
        session.dispatch({ type: "run_end" });

        // 修复前：write 的 modified 动作标签盖掉 D 终态 → 报 modified；修复后：deleted
        await waitForReceipt(session.sent);
        expect(session.sent.length).toBe(1);
        expect(session.sent[0].data.files[0].change).toBe("deleted");
    });

    it("中-2 回归：新建写后删（净零）→ 维持不报", async () => {
        const session = makeSession("dlv-audit-m2c");
        const file = join(repoDir, "fresh.tmp"); // 轮前不存在
        session.dispatch({ type: "run_start" });
        session.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: file } });
        writeFileSync(file, "new"); // 新建写落盘
        session.dispatch({ type: "tool_execution_start", toolName: "bash", args: { command: `cd ${repoDir} && rm fresh.tmp` } });
        rmSync(file); // 删除 → 净零
        session.setEntries(writeThenRmEntries(file, `cd ${repoDir} && rm fresh.tmp`));
        session.dispatch({ type: "run_end" });

        await new Promise((r) => setTimeout(r, 800));
        expect(session.sent.length).toBe(0); // 新建又删：无产出
    });

    it("低-5：tracked 空转 write（内容与 HEAD 相同）→ 不报；gitignore 区域 write → 照报", async () => {
        // 空转 write：同内容重写，status 干净 + log 未命中
        const sessionA = makeSession("dlv-audit-m5a");
        const same = join(repoDir, "same.txt");
        sessionA.dispatch({ type: "run_start" });
        sessionA.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: same } });
        writeFileSync(same, "stable"); // 与 HEAD 逐字节相同
        const now = Date.now();
        sessionA.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: same } }] }] },
            { model: [{ role: "toolResult", toolCallId: "w1", isError: false, timestamp: now, durationMs: 100, content: [] }] },
        ]);
        sessionA.dispatch({ type: "run_end" });

        // 修复前：被当 gitignore 产出报 modified；修复后：check-ignore 非 ignored → 丢弃
        await new Promise((r) => setTimeout(r, 800));
        expect(sessionA.sent.length).toBe(0);

        // gitignore 区域：真产出，报出但不打 diff
        const sessionB = makeSession("dlv-audit-m5b");
        const ignored = join(repoDir, "ignored.log");
        sessionB.dispatch({ type: "run_start" });
        sessionB.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: ignored } });
        writeFileSync(ignored, "real output"); // ignored.log 在 .gitignore
        const now2 = Date.now();
        sessionB.setEntries([
            { model: [{ role: "assistant", timestamp: now2 - 400, content: [{ type: "toolCall", id: "w2", name: "write", arguments: { path: ignored } }] }] },
            { model: [{ role: "toolResult", toolCallId: "w2", isError: false, timestamp: now2, durationMs: 100, content: [] }] },
        ]);
        sessionB.dispatch({ type: "run_end" });

        await waitForReceipt(sessionB.sent);
        expect(sessionB.sent.length).toBe(1);
        expect(sessionB.sent[0].data.files[0].path).toBe("ignored.log");
        expect(sessionB.sent[0].data.files[0].change).toBe("created");
    });

    it("P-06：只读 bash 零候选不跑 git status；单仓命中不扫其他仓；批量 check-ignore 一次区分多文件", async () => {
        const runGitSpy = vi.spyOn(gitModule, "runGit");
        try {
            // 1) 只读 bash 零候选：直接早退，零 git status 调用
            const roSession = makeSession("dlv-audit-p06-ro");
            roSession.dispatch({ type: "run_start" });
            const now0 = Date.now();
            roSession.setEntries([
                { model: [{ role: "assistant", timestamp: now0 - 200, content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "echo hello" } }] }] },
                { model: [{ role: "toolResult", toolCallId: "b1", isError: false, timestamp: now0, durationMs: 50, content: [] }] },
            ]);
            roSession.dispatch({ type: "run_end" });
            await new Promise((r) => setTimeout(r, 200));
            expect(runGitSpy).not.toHaveBeenCalled();

            // 2) 命中 repo 的多文件（same.txt 非忽略 + ignored.log / ignored2.log 忽略）：
            //    仅对 repo 跑 git status（绝不扫 untouched-repo），批量 check-ignore 精准区分
            const batchSession = makeSession("dlv-audit-p06-batch");
            const same = join(repoDir, "same.txt");
            const ign1 = join(repoDir, "ignored.log");
            const ign2 = join(repoDir, "ignored2.log");
            batchSession.dispatch({ type: "run_start" });
            batchSession.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: same } });
            batchSession.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: ign1 } });
            batchSession.dispatch({ type: "tool_execution_start", toolName: "write", args: { path: ign2 } });
            writeFileSync(same, "stable");
            writeFileSync(ign1, "a");
            writeFileSync(ign2, "b");
            const now1 = Date.now();
            batchSession.setEntries([
                {
                    model: [{
                        role: "assistant",
                        timestamp: now1 - 400,
                        content: [
                            { type: "toolCall", id: "w1", name: "write", arguments: { path: same } },
                            { type: "toolCall", id: "w2", name: "write", arguments: { path: ign1 } },
                            { type: "toolCall", id: "w3", name: "write", arguments: { path: ign2 } },
                        ],
                    }],
                },
                { model: [{ role: "toolResult", toolCallId: "w1", isError: false, timestamp: now1 - 200, durationMs: 10, content: [] }] },
                { model: [{ role: "toolResult", toolCallId: "w2", isError: false, timestamp: now1 - 100, durationMs: 10, content: [] }] },
                { model: [{ role: "toolResult", toolCallId: "w3", isError: false, timestamp: now1, durationMs: 10, content: [] }] },
            ]);
            batchSession.dispatch({ type: "run_end" });

            await waitForReceipt(batchSession.sent);
            expect(batchSession.sent[0].data.files.map((f) => f.path).sort()).toEqual(["ignored.log", "ignored2.log"]);
            const statusRepos = runGitSpy.mock.calls
                .filter(([, args]) => args[0] === "status")
                .map(([dir]) => dir);
            expect(statusRepos).toEqual([repoDir]);
            expect(statusRepos).not.toContain(untouchedRepoDir);
        } finally {
            runGitSpy.mockRestore();
        }
    });
});
