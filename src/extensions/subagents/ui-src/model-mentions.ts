import type { ExtensionHostContext, ExtensionViewModule, TriggerCompletionItem } from "@seedagent/sdk/ui";
import type { PoolMention } from "../model-pool-types";

export function modelMentions(query: string, models: readonly PoolMention[]): TriggerCompletionItem[] | null {
    const needle = query.trim().toLowerCase();
    const items: TriggerCompletionItem[] = [];
    for (const { provider, model, alias } of models) {
        const ref = `${provider}/${model}`;
        if (!ref.toLowerCase().includes(needle) && !alias?.toLowerCase().includes(needle)) continue;
        items.push({ id: ref, label: alias || ref, description: alias ? ref : undefined, insertText: `model:${ref}` });
    }
    return items.length ? items : null;
}

export function registerModelMentions(ctx: ExtensionHostContext) {
    return ctx.input.registerTriggerProvider({
        trigger: "#",
        title: { zh: "子代理模型", en: "Subagent models" },
        async query(query) {
            try {
                const { models } = await ctx.api.ext<{ models: PoolMention[] }>("/model-pool", { silent: true });
                return modelMentions(query, models);
            } catch {
                return null;
            }
        },
    });
}

/**
 * Headless bundle view. The host preloads and activates it app-wide once the UI manifest has loaded,
 * on the new-chat page too, where it mounts no chat-dock view. It owns the single `#` provider.
 */
const modelMentionsView: ExtensionViewModule = { activate: registerModelMentions };

export default modelMentionsView;
