/**
 * judge 扩展（pi-durable 官方形态 + Extension Hub activate）：通用结构化裁判模型通道。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import { configureJudgeImageUpstream } from "./image-upstream.js";
import { buildJudgeToolRegistration, configureJudgeTool } from "./judge-tool.js";
import { configureJudgeConfig } from "./provider.js";
import { createJudgeSettingsRoutes } from "./settings-routes.js";

/** Extension：模块级 const。 */
export const extension: Extension = defineExtension({
    name: "judge",
    tools: [buildJudgeToolRegistration()],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configureJudgeConfig(ctx.config);
    configureJudgeImageUpstream({
        getImagesProcessor: () => ctx.host.media.getImagesProcessor(),
        warn: (msg) => ctx.log.warn(msg),
    });
    configureJudgeTool(ctx);

    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createJudgeSettingsRoutes({
                        config: ctx.config,
                        models: ctx.models,
                    }),
                );
            },
        },
    };
});
