import { defineVueExtensionView } from "@seedagent/sdk/ui";
import GroupCreatePage from "./GroupCreatePage.vue";

export default defineVueExtensionView(GroupCreatePage, {
    open(ctx) {
        ctx.ui.navigate("/ext/team-chat/group-create");
    },
});
