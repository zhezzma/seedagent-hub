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
                        zh: "Vercel Skills 技能市场（搜索/安装社区技能到三级技能目录）",
                        en: "Vercel Skills Marketplace (search and install community skills)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 vercel-labs/skills CLI 本体（约 1MB，按需安装到数据目录）。",
                        en: "Manage the vercel-labs/skills CLI (~1MB, installed on demand to the data directory).",
                    }),
                });
        },
    }),
);
