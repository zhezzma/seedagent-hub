type ChannelWechatCommand =
    | { type: 'none' }
    | { type: 'listAgents' }
    | { type: 'switchAgent'; agentId: string }
    | { type: 'usageError' };

export function parseChannelWechatCommand(raw: string): ChannelWechatCommand {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/')) {
        return { type: 'none' };
    }

    const parts = trimmed.split(/\s+/);
    const command = parts[0]?.toLowerCase();

    if (command !== '/agents') {
        return { type: 'none' };
    }
    if (parts.length === 1) {
        return { type: 'listAgents' };
    }
    if (parts.length === 2) {
        return { type: 'switchAgent', agentId: parts[1] };
    }
    return { type: 'usageError' };
}
