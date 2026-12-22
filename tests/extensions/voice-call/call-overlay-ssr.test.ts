import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

const sharedBag = new Map<string, unknown>();
const mockCtx = {
    extensionId: "voice-call",
    locale: "zh-CN",
    shared: sharedBag,
    session: { key: "coder-1", agentId: "coder" },
    state: {
        get: () => ({ sessionKey: "coder-1", agentId: "coder", isBusy: false, agents: [], availableModels: [] }),
        onChange: () => () => {},
    },
    env: {
        get: () => ({ platform: "web", isMobile: false, theme: "dark", locale: "zh-CN" }),
        onChange: () => () => {},
    },
    ui: {
        toast: { success() {}, error() {}, warning() {}, info() {} },
        navigate() {},
        attachToSession() {},
        hasOpenDialog: () => false,
    },
    api: {
        ext: async () => ({}),
        getBaseUrl: () => "http://localhost:3000",
        resolveMediaUrl: (u: string) => u,
    },
};

vi.mock("@seedagent/sdk/ui", () => ({
    useHostContext: () => mockCtx,
    pickLocaleText: (_locale: string, d: { zh: string; en: string }) => d.zh,
    useExtensionStore: (_ctx: { shared: Map<string, unknown> }, key: string, factory: () => unknown) => {
        if (!sharedBag.has(key)) sharedBag.set(key, factory());
        return sharedBag.get(key);
    },
}));

import CallOverlay from "@/extensions/voice-call/ui-src/CallOverlay.vue";
import { getVoiceCallStore } from "@/extensions/voice-call/ui-src/call-store.js";

describe("CallOverlay SSR render guard", () => {
    it("mounts cleanly in idle, floating capsule, and fullscreen states without setup TDZ errors", async () => {
        const store = getVoiceCallStore(mockCtx as any);

        // 1. 空闲态（immediate watch 同步执行，回归防护 TDZ）
        store.state.value = "idle";
        const idleHtml = await renderToString(createSSRApp({ render: () => h(CallOverlay) }));
        expect(idleHtml).not.toContain("vc-capsule");
        expect(idleHtml).not.toContain("vc-fullscreen");

        // 2. 最小化贴边竖胶囊态
        store.state.value = "listening";
        store.activeAgentName.value = "Coder";
        store.fullscreen.value = false;
        const capsuleHtml = await renderToString(createSSRApp({ render: () => h(CallOverlay) }));
        expect(capsuleHtml).toContain("vc-capsule");
        expect(capsuleHtml).toContain("vc-capsule-orb");
        expect(capsuleHtml).toContain("挂断通话");

        // 3. 全屏声波球态（右上角极简收起图标）
        store.fullscreen.value = true;
        const fullHtml = await renderToString(createSSRApp({ render: () => h(CallOverlay) }));
        expect(fullHtml).toContain("vc-fullscreen");
        expect(fullHtml).toContain("收起为悬浮胶囊");
        expect(fullHtml).toContain("Coder");

        store.dispose();
    });
});
