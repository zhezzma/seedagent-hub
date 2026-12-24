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
