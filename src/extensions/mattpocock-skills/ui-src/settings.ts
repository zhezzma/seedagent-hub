import { defineComponent, h } from "vue";
import { defineVueExtensionView, pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import VendorOnlySettingsView from "../../../shared/ui/VendorOnlySettingsView.vue";

export default defineVueExtensionView(
    defineComponent({
        setup() {
            const ctx = useHostContext();
            return () =>
                h(VendorOnlySettingsView, {
                    title: pickLocaleText(ctx.locale, {
                        zh: "Matt Pocock Skills（工程与效能技能库）",
                        en: "Matt Pocock Skills (engineering & productivity skills pack)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 Matt Pocock 工程与效能技能库（从 GitHub 按需下载安装到数据目录）。",
                        en: "Manage the Matt Pocock skills pack (downloaded on demand from GitHub to the data directory).",
                    }),
                });
        },
    }),
);
