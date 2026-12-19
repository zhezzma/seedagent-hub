// src/extensions/rea/index.ts
// rea 扩展入口（薄壳，形态对位 diagram-design）：本扩展不定义任何工具——
// 全部工具面来自 MCP 子系统（生命周期在 <DATA_DIR>/mcp/servers.json
// 维护托管条目，连接/重连/工具注册由既有链路承担）。
import { dirname } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";
import { configureReaConfig } from "./config.js";
import { configureReaInstaller } from "./installer.js";
import { configureReaMcpEntry, removeReaEntry, upsertReaEntry } from "./mcp-entry.js";
import { createReaSettingsRoutes } from "./settings-routes.js";

export const extension = defineExtension({
    name: "rea",
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    const vendorDir = ctx.paths.vendorDir();
    configureVendorInstall({
        vendorRoot: dirname(vendorDir),
        warn: (msg) => ctx.log.warn(msg),
    });
    configureReaConfig({ config: ctx.config, log: ctx.log });
    configureReaInstaller({ vendorDir });
    configureReaMcpEntry(ctx);

    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createReaSettingsRoutes({}, ctx));
            },
            onStart: async () => {
                await upsertReaEntry();
            },
            onStop: async () => {
                await removeReaEntry();
            },
        },
    };
});
