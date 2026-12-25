import { getSubagentContext } from "@/extensions/subagents/ctx.js";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

export function installTestPool() {
    Object.assign(getSubagentContext(), {
        models: { ...getSubagentContext().models, listAuthorizedCatalog: async () => [{ provider: "worker", models: ["x/y", "b"] }] },
        config: { ...getSubagentContext().config, get: () => ({ modelPool: [
            { provider: "worker", model: "x/y", enabled: true, alias: "Dev", tags: ["coding"] },
            { provider: "worker", model: "b", enabled: true, tags: ["coding"] },
            { provider: "other", model: "hidden", enabled: true, tags: [] },
        ], tagDescriptionOverrides: { coding: "按现有规范\n补测试" } }) },
    });
    return getSubagentContext().config;
}

export function workerProvider() {
    const worker = fauxProvider({ provider: "worker", api: "worker-api", models: [{ id: "x/y" }] });
    worker.setResponses([fauxAssistantMessage("worker done")]);
    return worker.provider;
}
