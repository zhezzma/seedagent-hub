import type { ExtensionEventsDomain, ExtensionHostDomain } from "@seedagent/sdk";

export interface AutoNotifyPayload {
    title: string;
    message: string;
    type: "info" | "warning" | "error";
    sessionId?: string;
}

let configuredEvents: Pick<ExtensionEventsDomain, "broadcastNotification"> | undefined;
let configuredContracts: Pick<ExtensionHostDomain["contracts"], "getInteractiveTools"> | undefined;

export function configureNotifyDelivery(opts: {
    events: Pick<ExtensionEventsDomain, "broadcastNotification">;
    contracts: Pick<ExtensionHostDomain["contracts"], "getInteractiveTools">;
}): void {
    configuredEvents = opts.events;
    configuredContracts = opts.contracts;
}

export function broadcastNotifyPayload(payload: AutoNotifyPayload): void {
    configuredEvents?.broadcastNotification({
        message: payload.message,
        title: payload.title,
        type: payload.type,
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
    });
}

/**
 * 构建 agent 回复完成的自动通知载荷。
 */
export function buildAutoNotifyPayload(
    agentDisplayName: string,
    sessionLabel: string | undefined,
    sessionId?: string,
): AutoNotifyPayload {
    return {
        title: `${agentDisplayName} 回复完成`,
        message: sessionLabel ? `任务: ${sessionLabel}` : "任务: 未命名会话",
        ...(sessionId ? { sessionId } : {}),
        type: "info",
    };
}

/**
 * 构建交互等待回合（ask_question/show_questionnaire 挂起）的「等待你的回答」通知载荷。
 */
export async function buildPendingInteractionPayload(
    agentDisplayName: string,
    toolName: string,
    promptText: string | undefined,
    sessionId?: string,
    agentId: string = "",
): Promise<AutoNotifyPayload> {
    const labels = (await configuredContracts?.getInteractiveTools(agentId)) ?? {};
    const label = labels[toolName] ?? "问题";
    const body = promptText ? (promptText.length > 80 ? `${promptText.slice(0, 79)}…` : promptText) : "（打开面板查看）";
    return {
        title: `${agentDisplayName} 等待你的回答`,
        message: `${label}: ${body}`,
        ...(sessionId ? { sessionId } : {}),
        type: "info",
    };
}

/**
 * 进程内发送自动通知：经 ExtensionContext.events.broadcastNotification 直推。
 */
export async function sendAutoNotify(payload: AutoNotifyPayload): Promise<void> {
    broadcastNotifyPayload(payload);
}
