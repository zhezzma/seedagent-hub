import { defineVueExtensionView } from "@seedagent/sdk/ui";
import FamiliarDockBar from "./FamiliarDockBar.vue";
import { useFamiliarStore } from "./familiar-store.js";

export default defineVueExtensionView(FamiliarDockBar, {
    activate(ctx) {
        const store = useFamiliarStore(ctx);
        const offEvent = store.ensureSubscribed(ctx);
        return () => {
            offEvent();
            store.reset();
        };
    },
});
