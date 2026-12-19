import type { ImageContent } from "@earendil-works/pi-ai";
import { getImageGenContext } from "./ctx.js";

export type ImageCompressionConfig = Record<string, unknown>;

export function getAgentImageCompressionConfig(agentId?: string): ImageCompressionConfig | undefined {
    if (!agentId) return undefined;
    return getImageGenContext().host.media.getAgentImageCompressionConfig(agentId);
}

export async function compressForUpstream(
    image: { data: string | Uint8Array | Buffer; mimeType: string },
    config?: ImageCompressionConfig,
): Promise<{ data: string; mimeType: string; resized?: { from: { width: number; height: number }; to: { width: number; height: number } }; prepared?: boolean }> {
    const base64 = typeof image.data === "string"
        ? image.data
        : Buffer.from(image.data).toString("base64");
    const content: ImageContent = { type: "image", data: base64, mimeType: image.mimeType };
    return await getImageGenContext().host.media.compressImage(content, config);
}
