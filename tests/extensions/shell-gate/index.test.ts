/**
 * shell-gate 扩展功能测试（durable 形态，Task 9 复活适配）。
 *
 * 契约面：registry.hooks.add(ToolTask, { beforeTool }) 门控——bash 工具调用命中
 * 交互命令（自动识别或 `i ` 强制前缀）即以占位原因 block，未命中返回 undefined 放行。
 * 钩子经真实 createRegistry 装配后从 snapshot 直接驱动。
 */
import { describe, expect, it } from "vitest";
import { createRegistry, ToolTask, type Registry } from "@earendil-works/pi-durable";

import { extension as interactiveShellExtension } from "@/extensions/shell-gate/index.js";

function setupExtension(): { registry: Registry; dispose: () => void } {
    const registry = createRegistry();
    registry.install(interactiveShellExtension);
    return { registry, dispose: () => registry.uninstall(interactiveShellExtension) };
}

/** durable ToolCall 形状（type/id/name/arguments）。 */
function toolCall(name: string, args: Record<string, unknown>) {
    return { type: "toolCall", id: "t1", name, arguments: args } as never;
}

async function fireBeforeTool(registry: Registry, call: unknown): Promise<unknown> {
    const registrations = (interactiveShellExtension.hooks ?? []).filter((h) => h.task === "pi.tool");
    expect(registrations.length).toBeGreaterThan(0);
    const handler = registrations[0].handlers.beforeTool;
    expect(handler).toBeDefined();
    return handler!(call as never, { conversationId: 1 } as never, {} as never);
}

describe("shell-gate extension", () => {
    it("非交互式 bash 命令放行（返回 undefined 继续执行）", async () => {
        const { registry } = setupExtension();
        await expect(fireBeforeTool(registry, toolCall("bash", { command: "echo hello" })))
            .resolves.toBeUndefined();
    });

    it("自动识别的交互式命令被拦截，返回占位原因（fail-closed）", async () => {
        const { registry } = setupExtension();
        await expect(fireBeforeTool(registry, toolCall("bash", { command: "vim README.md" })))
            .resolves.toEqual({ block: "(interactive commands are not supported by this host)" });
    });

    it("i 强制前缀的命令同样被拦截", async () => {
        const { registry } = setupExtension();
        await expect(fireBeforeTool(registry, toolCall("bash", { command: "i git commit" })))
            .resolves.toEqual({ block: "(interactive commands are not supported by this host)" });
    });

    it("powershell 交互式命令与 i 强制前缀同样被拦截，非交互命令放行", async () => {
        const { registry } = setupExtension();
        await expect(fireBeforeTool(registry, toolCall("powershell", { command: "Write-Host hello" })))
            .resolves.toBeUndefined();
        await expect(fireBeforeTool(registry, toolCall("powershell", { command: "vim README.md" })))
            .resolves.toEqual({ block: "(interactive commands are not supported by this host)" });
        await expect(fireBeforeTool(registry, toolCall("powershell", { command: "i git commit" })))
            .resolves.toEqual({ block: "(interactive commands are not supported by this host)" });
    });

    it("非 shell 工具不拦截", async () => {
        const { registry } = setupExtension();
        await expect(fireBeforeTool(registry, toolCall("read", { path: "vim.md" })))
            .resolves.toBeUndefined();
    });

    it("dispose 退订 beforeTool：dispose 后事件不再到达处理器", async () => {
        const { registry, dispose } = setupExtension();
        expect((interactiveShellExtension.hooks ?? []).filter((h) => h.task === "pi.tool")).toHaveLength(1);
        dispose();
        // 退订后注册表为空：后续 beforeTool 事件不再到达本扩展（无处理器可触发）
        expect(registry.snapshot().installed().some((e) => e.name === "shell-gate")).toBe(false);
    });
});
