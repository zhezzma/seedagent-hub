import { describe, expect, it, vi } from "vitest";
import { createSSRApp } from "vue";
import { renderToString } from "@vue/server-renderer";

vi.mock("@seedagent/sdk/ui", async importOriginal => ({
    ...(await importOriginal<typeof import("@seedagent/sdk/ui")>()),
    useHostContext: () => ({ locale: "zh-CN" }),
}));

import SubagentToolCard from "@/extensions/subagents/ui-src/SubagentToolCard.vue";

async function renderCard(mode: "background" | "single", action: string, state: "calling" | "success" | "error", status = "working") {
    return renderToString(createSSRApp(SubagentToolCard, {
        toolName: "subagent", state,
        details: { mode, action, sessionId: "parent-1", results: [
            { agent: "worker", bgName: "background-worker", subagentSessionId: "11", status },
        ] },
    }));
}

describe("background submission tool-card snapshots", () => {
    it("distinguishes creation, actual response and missing historical metadata", async () => {
        const render = (mode: string, extra: object) => renderToString(createSSRApp(SubagentToolCard, {
            toolName: "subagent", state: "success", args: { agent: { model: "obsolete" } },
            details: { mode, action: "spawn", results: [{ agent: "w", status: "completed", subagentSessionId: "42", ...extra }] },
        }));
        const refs = { selectedModelRef: "p/a", actualModelRef: "q/b" };
        const fg = await render("foreground", refs);
        expect(fg).toContain("p/a");
        expect(fg).toContain("q/b");
        const bg = await render("background", refs);
        expect(bg).toContain("p/a");
        expect(bg).not.toContain("q/b");
        expect(await render("foreground", { model: "old" })).not.toMatch(/obsolete|实际模型|创建模型/);
    });
    it("does not show an accepted background spawn or send as a live running task", async () => {
        const spawn = await renderCard("background", "spawn", "success");
        expect(spawn).toContain("subagent: background-worker 已启动");
        expect(spawn).toContain("启动时：运行中");
        const send = await renderCard("background", "send", "success");
        expect(send).toContain("subagent: background-worker 已提交");
        expect(send).toContain("提交时：运行中");
    });
    it("keeps status queries, foreground results and failed launches truthful", async () => {
        const status = await renderCard("background", "status", "success");
        expect(status).not.toContain("已启动");
        expect(status).not.toContain("启动时：");
        const foreground = await renderCard("single", "spawn", "success", "completed");
        expect(foreground).not.toContain("已启动");
        expect(foreground).toContain("已完成");
        const failed = await renderCard("background", "spawn", "error", "error");
        expect(failed).not.toContain("已启动");
        expect(failed).toContain("出错");
    });
});
