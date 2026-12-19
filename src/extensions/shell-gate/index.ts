import { ToolTask, defineExtension, hook, type Extension } from "@earendil-works/pi-durable";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";

import { INTERACTIVE_BLOCKED_REASON, isInteractiveCommand, parseInteractiveShellCommand } from "../../shared/interactive-commands.js";

/**
 * shell-gate 扩展（原名 interactive-shell，2026-10 更名：本扩展是交互命令
 * 门禁/拦截器，不提供交互 shell，旧名有误导性；对齐 permission-gate 命名）。
 *
 * 本宿主是非交互宿主（rpc-only，TUI 全屏交互宿主已随 b358662 移除）：识别需要
 * 交互终端的命令并在执行前拒绝（fail-closed 占位结果），避免交互式 CLI 在无
 * 终端宿主里挂死。
 *
 * durable 形态（Task 9 复活；1.0.0 Extension 装配，Task 10.5）：ToolTask.beforeTool
 * 钩子经 defineExtension({hooks: [hook(...)]}) 声明——模型驱动的 shell 执行走
 * bash / powershell 工具，命中（自动识别或 `i ` 强制前缀）即以占位原因 block，未命中返回
 * undefined 放行。
 *
 * 检测纯函数与拦截文案已上提 @/utils/interactive-commands.ts（宿主 `!` 命令
 * 路径共用同一清单与文案，fail-closed 一致）；本文件只保留钩子装配。
 */

/** Extension（1.0.0 官方形态）：模块级 const，registry-assembly 唯一清单经 registry.install 装载。 */
export const extension: Extension = defineExtension({
    name: "shell-gate",
        hooks: [
            hook(ToolTask, {
                beforeTool: (call) => {
                    if (call.name !== "bash" && call.name !== "powershell") return undefined;

                    const command = call.arguments.command;
                    if (typeof command !== "string") return undefined;

                    const parsed = parseInteractiveShellCommand(command);
                    const shouldRunInteractively = parsed.forceInteractive || isInteractiveCommand(parsed.command);
                    if (!shouldRunInteractively) return undefined;

                    return { block: INTERACTIVE_BLOCKED_REASON };
                },
            }),
        ],
});

export function activate(_ctx: ExtensionContext): ExtensionActivation {
    return { extension };
}
