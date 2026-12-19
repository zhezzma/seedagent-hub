/**
 * 裸文件名全树定位端到端（独立文件：vitest 按文件隔离模块注册表——
 * mention 守卫的 shell 窗口是模块级状态，同文件前序用例的已闭窗口
 * +WINDOW_LAG 外延会罩住本用例的落盘时刻，让位导致回执永不到达）。
 *
 * 场景：python 脚本体里裸文件名（无 cd 线索、cwd 下不存在）→ 按名在
 * workspace 全树搜索（剪枝引擎缓存目录）定位真实路径 → git/mtime 门
 * 裁决后报出。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
    data: { files: Array<{ path: string; change: string; via: string; repo: string | null }> };
}

let parent: string;
const prevCwd = process.cwd();

async function waitForReceipt(sent: Receipt[], timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

describe("deliverables：裸文件名提及的全树定位", () => {
    beforeAll(() => {
        parent = mkdtempSync(join(tmpdir(), "dlv-locate-"));
        mkdirSync(join(parent, "docs", "superpowers", "specs"), { recursive: true });
        // 剪枝目录里的同名文件：定位不可见（引擎缓存噪声）
        mkdirSync(join(parent, "node_modules", "pkg"), { recursive: true });
        writeFileSync(join(parent, "node_modules", "pkg", "locate-target.md"), "noise");
        process.chdir(parent);
    });

    afterAll(() => {
        process.chdir(prevCwd);
        rmSync(parent, { recursive: true, force: true });
    });

    it("无 cd 线索的裸名：剪枝后定位到真实路径并报出；目录提及不入册", async () => {
        const file = join(parent, "docs", "superpowers", "specs", "locate-target.md");
        writeFileSync(file, "v1");
        const command = [
            "python3 - <<'EOF'",
            "import io",
            "p = 'locate-target.md'",
            "s = io.open(p, encoding='utf-8').read()",
            "io.open(p, 'w', encoding='utf-8').write(s + 'v2')",
            "EOF",
        ].join("\n");

        const sent: Receipt[] = [];
        let listener: ((event: FakeEvent) => void) | null = null;
        let entries: unknown[] = [];
        const active = {
            id: "dlv-locate-session",
            agentConfig: { id: "no-such-agent-dlv-locate", workspaceDir: parent },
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
        sessionObserver("no-such-agent-dlv-locate", active as never);

        listener!({ type: "run_start" });
        listener!({ type: "tool_execution_start", toolName: "bash", args: { command } });
        writeFileSync(file, "v1v2"); // 工具落盘（脚本等效动作）
        const now = Date.now();
        entries = [
            { model: [{ role: "assistant", timestamp: now - 500, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] }] },
            { model: [{ role: "toolResult", toolCallId: "c1", isError: false, timestamp: now, durationMs: 300, content: [] }] },
        ];
        listener!({ type: "run_end" });

        await waitForReceipt(sent);
        expect(sent.length).toBe(1);
        const changes = Object.fromEntries(sent[0].data.files.map((f) => [f.path, f.change]));
        expect(changes[file.replace(/\\/g, "/")]).toBe("modified");
        // 剪枝目录里的同名文件不可见；目录本身（若被提及）不是产出物
        expect(Object.keys(changes).some((p) => p.includes("node_modules"))).toBe(false);
    });
});

