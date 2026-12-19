/**
 * 脚本体提及（宽收集）端到端回归——gamer-50134 事故复现。
 *
 * bug：python3 - <<EOF 改 spec 文档（区域外非 git 目录），写动作在脚本体
 * 里（io.open(p,'w')），shell 写语法抽取零候选；兜底的脚本归因只枚举
 * discoverRepos 的 git status 变化表，workspace 根/docs 均无 .git → 枚举
 * 为空 → 整轮 17+ 次脚本改写全部静默漏报（「git 区域外 × 脚本间接写」
 * 双盲象限）。
 *
 * 修复契约（主人拍板的两段式）：收集撒大网——命令全文（含 heredoc 体）
 * 里像文件名的字符串全收（cd 线索拼路径，裸名全树定位）；验证做裁决——
 * 区域外低置信候选补 mtime 门（本轮内真被改过才报，start 快照证新建的
 * 豁免），提及候选额外过并行让位（他方认领/他方窗口，见 claim 测试）。
 *
 * 环境驱动：临时目录无任何 git 仓（区域外路径直达），chdir + 不存在的
 * agentId → cwd 解析 catch 落 process.cwd()，零 config mock（mv 测试同款）。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    data: { files: Array<{ path: string; abs: string; change: string; via: string; repo: string | null }>; summary: Record<string, number> };
}

let parent: string;
const prevCwd = process.cwd();

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

/** 单会话假件：dispatch 派发；setEntries 注入本轮条目；sent 收回执 */
function makeSession(id: string) {
    const sent: Receipt[] = [];
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: unknown[] = [];
    const active = {
        id,
        agentConfig: { id: "no-such-agent-dlv-mention", workspaceDir: parent },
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
    sessionObserver("no-such-agent-dlv-mention", active as never);
    return {
        dispatch: (event: FakeEvent) => listener!(event),
        setEntries: (value: unknown[]) => {
            entries = value;
        },
        sent,
    };
}

/** 派发一轮「shell 命令 + 工具落盘」事件流（entries 注入 assistant/toolResult 对） */
function runRound(session: ReturnType<typeof makeSession>, command: string, toolName = "bash"): void {
    session.dispatch({ type: "run_start" });
    session.dispatch({ type: "tool_execution_start", toolName, args: { command } });
}

describe("deliverables：脚本体提及（区域外脚本写）端到端", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-mention-"));
        mkdirSync(join(parent, "docs", "superpowers", "specs"), { recursive: true });
        process.chdir(parent); // cwd 解析 catch 落 process.cwd()；parent 无任何 git 仓（区域外）
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("gamer-50134 复现：cd + python3 heredoc 改区域外 spec 文档 → 报 modified", async () => {
        const file = join(parent, "docs", "superpowers", "specs", "2026-10-12-unified-room-system-design.md");
        writeFileSync(file, "# v2\n");
        const specsDir = join(parent, "docs", "superpowers", "specs");
        const command = [
            `cd ${specsDir} && python3 - <<'EOF'`,
            "import io",
            "p = '2026-10-12-unified-room-system-design.md'",
            "s = io.open(p, encoding='utf-8').read()",
            "io.open(p, 'w', encoding='utf-8').write(s + '# v3')",
            "EOF",
        ].join("\n");

        const session = makeSession("dlv-mention-heredoc");
        runRound(session, command);
        writeFileSync(file, "# v2\n# v3"); // 工具落盘（脚本等效动作，mtime = 本轮）
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 500, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now, durationMs: 300, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await waitForReceipt(session.sent);
        expect(session.sent.length).toBe(1);
        const changes = Object.fromEntries(session.sent[0].data.files.map((f) => [f.path, f.change]));
        expect(changes[file.replace(/\\/g, "/")]).toBe("modified"); // 绝对路径直报（repo=null 无 diff 可点）
    });

    it("只读提及（mtime 早于本轮）：不冒领——修复前区域外无门，修复后 mtime 门淘汰", async () => {
        const file = join(parent, "docs", "readme.md");
        writeFileSync(file, "keep");
        const past = new Date(Date.now() - 120_000);
        utimesSync(file, past, past); // 本轮之前的老文件（AGENTS 教训：显式顶值，不赌自然 mtime）
        const command = `cd ${parent}/docs && python3 -c "print(open('readme.md').read())"`;

        const session = makeSession("dlv-mention-readonly");
        runRound(session, command); // 命令成功但无任何落盘
        const now = Date.now();
        session.setEntries([
            { model: [{ role: "assistant", timestamp: now - 400, content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c2", isError: false, timestamp: now, durationMs: 100, content: [] }] },
        ]);
        session.dispatch({ type: "run_end" });

        await new Promise((r) => setTimeout(r, 800)); // 给异步汇报留完成窗口
        expect(session.sent.length).toBe(0); // 提及≠动作：没改过不报
    });
});
