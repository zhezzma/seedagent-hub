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
                        zh: "Agent Desktop 桌面自动化（观察与操作桌面 GUI）",
                        en: "Agent Desktop Automation (observe and operate desktop GUI)",
                    }),
                    description: pickLocaleText(ctx.locale, {
                        zh: "管理 agent-desktop CLI 本体（npm tarball 约 30MB，自带全平台二进制，按需安装到数据目录）。",
                        en: "Manage the agent-desktop CLI binary (~30MB npm tarball with cross-platform binaries, installed on demand to the data directory).",
                    }),
                });
        },
    }),
);
