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
                        zh: "Superpowers 超能力（开发工作流方法论注入 + 技能库）",
                        en: "Superpowers (development workflow methodology injection + skills pack)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 Superpowers 技能包（从 GitHub 按需下载安装到数据目录）。",
                        en: "Manage the Superpowers skills pack (downloaded on demand from GitHub to the data directory).",
                    }),
                });
        },
    }),
);
