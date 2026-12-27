import { defineComponent, h } from "vue";
import { defineVueExtensionView } from "@seedagent/sdk/ui";
import FamiliarHeaderAction from "./FamiliarHeaderAction.vue";

export default defineVueExtensionView(defineComponent({
    setup: () => () => h(FamiliarHeaderAction, { mobile: true }),
}));
