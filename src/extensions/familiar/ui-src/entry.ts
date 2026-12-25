import { defineVueExtensionView } from "@seedagent/sdk/ui";
import FamiliarEntryPage from "./FamiliarEntryPage.vue";
import { useFamiliarStore } from "./familiar-store.js";
import { getExistingFamiliarRoute } from "./state-merge.js";
import type { ExtensionHostContext } from "@seedagent/sdk/ui";

export default defineVueExtensionView(FamiliarEntryPage, {
    resolveNavigation(ctx: ExtensionHostContext): string | undefined {
        return getExistingFamiliarRoute(useFamiliarStore(ctx).state.value);
    },
});
