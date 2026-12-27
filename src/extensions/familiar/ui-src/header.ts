import { defineComponent, h, onBeforeUnmount, onMounted, ref } from "vue";
import { defineVueExtensionView } from "@seedagent/sdk/ui";
import FamiliarHeaderAction from "./FamiliarHeaderAction.vue";

export default defineVueExtensionView(defineComponent({
    setup() {
        const viewport = window.matchMedia("(max-width: 1023px)");
        const mobile = ref(viewport.matches);
        const change = () => { mobile.value = viewport.matches; };
        onMounted(() => { viewport.addEventListener("change", change); change(); });
        onBeforeUnmount(() => viewport.removeEventListener("change", change));
        return () => mobile.value
            ? h("span", { class: "block w-18 h-8", "aria-hidden": "true" })
            : h(FamiliarHeaderAction);
    },
}));
