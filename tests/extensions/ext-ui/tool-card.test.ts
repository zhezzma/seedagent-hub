import { afterEach, describe, expect, it, vi } from "vitest";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { ToolCard, type ToolCardProps } from "@seedagent/sdk/ui";

afterEach(() => vi.unstubAllGlobals());

const props: ToolCardProps = { toolName: "demo", title: "Custom", args: "{", result: false, state: "aborted" };
const actions = () => h("button", "Open");
describe("ToolCard host contract", () => {
    it("forwards props and actions slot to native host component", async () => {
        vi.stubGlobal("__SEED_SHARED__", { components: { ToolCard: defineComponent({
            props: ["toolName", "args", "result", "state", "title"],
            setup(p, { slots }) { return () => h("div", [p.toolName, p.args, String(p.result), p.state, p.title, slots.actions?.()]); },
        }) } });
        const app = createSSRApp({ render: () => h(ToolCard, props, { actions }) });
        const html = await renderToString(app);
        expect(html).toContain("demo{falseabortedCustom");
        expect(html).toContain("<button>Open</button>");
    });

    it("fails explicitly when the required host primitive is missing", async () => {
        vi.stubGlobal("__SEED_SHARED__", { components: {} });
        const app = createSSRApp({ render: () => h(ToolCard, props, { actions }) });
        app.config.warnHandler = () => {};
        await expect(renderToString(app)).rejects.toThrow("Host ToolCard component is required");
    });
});
