/** 本扩展溯源读取（纯镜像判定，对齐 team-chat/group-space.ts；monitor.ts 的绑定判定同用此读法）。 */
export function wechatOriginOf(
    metaOrigin: Readonly<Record<string, unknown>> | undefined,
): WechatOriginState | undefined {
    const mirror = metaOrigin?.["channel_wechat"];
    if (mirror && typeof mirror === "object"
        && typeof (mirror as WechatOriginState).channel === "string"
        && (mirror as WechatOriginState).channel !== "") {
        return mirror as WechatOriginState;
    }
    return undefined;
}

/** SeedMeta.origin.channel_wechat 镜像状态形状。 */
export type WechatOriginState = { channel: string; loginAccountId: string; peerUserId: string; agentId: string };
