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
                        zh: "Hallmark 设计底线（Together AI 上游技能包：七步流程 + 51 主题 + sloplint）",
                        en: "Hallmark Design Floor (Together AI skills pack: 7-step flow + 51 themes + sloplint)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 Hallmark 设计技能包（从 GitHub 按需下载安装到数据目录）。",
                        en: "Manage the Hallmark design skills pack (downloaded on demand from GitHub to the data directory).",
                    }),
                });
        },
    }),
);
