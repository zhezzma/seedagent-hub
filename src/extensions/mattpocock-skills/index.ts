import { dirname } from "node:path";
import { defineExtension, section, type Extension } from "@earendil-works/pi-durable";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";
import { createMattpocockSkillsSettingsRoutes } from "./settings-routes.js";

function buildQuestionToolMapping(presentInteractiveTools: readonly string[], delegationTools: readonly string[]): string {
    const toolList = presentInteractiveTools.map((name) => `\`${name}\``).join(" / ");
    const lookupTools = ["read", "grep", ...delegationTools].join("/");
    const lines = [
        "## 交互提问工具映射",
        "",
        `grilling / grill-me / grill-with-docs / ask-matt 及其他 mattpocock 技能向用户提问时，不要照搬上游正文的纯文本 Markdown 问法（❓ **Q1** ... ➡️ 推荐答案），改用当前环境可用的交互面板工具（${toolList}）：`,
        "",
        "- 单个问题优先用单题交互面板工具（如有选项将推荐项放首位并标注「推荐」；开放题可省略选项）。",
        "- 一轮多个问题（grilling 每轮的整个 frontier）优先一次用多题问卷工具装下本轮所有题（推荐答案写进题干「推荐：xxx」），不要拆成多次调用，也不要再用纯文本另列一遍。",
        "- 多轮节奏不变：出新卷等作答 → 用户提交 → 消化答案、重算 frontier → 下一轮再继续提问。",
        `- 环境里能查到的事实自己查（${lookupTools}），只有决策才进问卷/提问。`,
        "- 例外：`to-questionnaire` 是给第三方写 Markdown 问卷文档（写文件），不走交互面板。",
    ];
    return lines.join("\n");
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureVendorInstall({
        vendorRoot: dirname(ctx.paths.vendorDir()),
        warn: (msg) => ctx.log.warn(msg),
    });

    const questionToolMapping = section(
        "mattpocock-question-tools",
        async (input, context) => {
            const agentId = await ctx.sessions.readAgentId(input.read, context);
            const interactiveMap = await ctx.host.contracts.getInteractiveTools(agentId);
            const interactive = new Set(Object.keys(interactiveMap));
            const availableToolNames = new Set(input.agent.tools.map((tool) => tool.name));
            const presentInteractive = [...availableToolNames].filter((name) => interactive.has(name));
            if (presentInteractive.length === 0) return undefined;
            const delegationTools = ctx.host.contracts.toolsForCapability("delegation", { availableToolNames });
            return buildQuestionToolMapping(presentInteractive, delegationTools);
        },
        { tag: false },
    );

    const extension: Extension = defineExtension({
        name: "mattpocock-skills",
        sections: [questionToolMapping],
    });

    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createMattpocockSkillsSettingsRoutes({
                        invalidate: () => ctx.agents.invalidateResources(),
                    }),
                );
            },
        },
    };
}
