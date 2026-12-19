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
                        zh: "Diagram Design 图表设计（44 种编辑级图表技能 + 提示词模板）",
                        en: "Diagram Design (44 editorial diagram skills + prompt templates)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 Diagram Design 图表技能与提示词模板包（从 GitHub 按需下载安装到数据目录）。",
                        en: "Manage the Diagram Design skills and prompt template pack (downloaded on demand from GitHub to the data directory).",
                    }),
                });
        },
    }),
);
