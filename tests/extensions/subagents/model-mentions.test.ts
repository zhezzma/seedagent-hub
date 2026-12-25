import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import mentionView from "@/extensions/subagents/ui-src/model-mentions.js";
import { modelMentions } from "@/extensions/subagents/ui-src/model-mentions.js";
import { resolvePoolModel } from "@/extensions/subagents/model-pool.js";

it("pins a qualified mention even after the alias is rebound, preserving nested IDs", () => {
    const entry = { provider: "beta", model: "family/b", alias: "Dev", tags: [], enabled: true };
    const text = modelMentions("dev", [entry])![0].insertText;
    expect(text).toBe("model:beta/family/b");
    expect(modelMentions("BETA/family", [entry])![0].insertText).toBe(text);
    expect(modelMentions("missing", [entry])).toBeNull();
    const rebound = { ...entry, provider: "alpha" };
    expect(resolvePoolModel(text.slice(6), [{ ...entry, alias: undefined }, rebound])).toMatchObject({ provider: "beta" });
    expect(resolvePoolModel(text.slice(6), [rebound])).toMatchObject({ ok: false });
});

it("registers # from a headless view, declines the trigger when the directory is unavailable and unregisters on dispose", async () => {
    let provider: any;
    const dispose = mentionView.activate?.({
        input: { registerTriggerProvider: (p: unknown) => { provider = p; return () => { provider = null; }; } },
        api: { ext: async () => { throw new Error("offline"); } },
    } as never);
    expect(provider.trigger).toBe("#");
    expect(await provider.query("dev")).toBeNull();
    dispose?.();
    expect(provider).toBeNull();

    const root = "src/extensions/subagents/";
    const manifest = JSON.parse(readFileSync(resolve(root + "package.json"), "utf-8"));
    // The host preloads and activates headless bundle views app-wide, the new-chat page included,
    // where it mounts no chat-dock view. The provider must have exactly one owner.
    expect(manifest.pi.views).toContainEqual(expect.objectContaining({
        id: "model-mentions", slot: "headless", mode: "bundle",
        src: "./ui-src/model-mentions.ts", entry: "./ui/model-mentions.mjs",
    }));
    expect(readFileSync(resolve(root + "ui-src/bg-agents-bar.ts"), "utf-8")).not.toContain("model-mentions");
});
