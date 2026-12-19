import type { ExtensionContext } from "@seedagent/sdk";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";
import { setImageGenContext } from "../../../src/extensions/image-gen/ctx.js";

export interface ImageGenTestContextOptions {
    dataRoot?: string;
    config?: Record<string, unknown>;
    updateConfig?: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => void;
    media?: Partial<{
        maxImageBytes: number;
        readImageToBase64Async: (url: string) => Promise<string | undefined>;
        readImageBytesAsync: (url: string) => Promise<Buffer | undefined>;
        statImageAsync: (url: string) => Promise<{ size: number; absPath?: string; mimeType?: string } | null>;
        loadInputImageBytesAsync: (url: string) => Promise<{ data: string; mimeType: string } | Buffer>;
        extractMarkdownImageUrls: (text: string) => string[];
        resolveImageUrlToPath: (url: string) => string | undefined;
        looksLikeImage: (buf: Buffer, mimeType: string) => boolean;
        isUnreachableWindowsDrivePath: (url: string) => boolean;
        imageMimeFromPath: (url: string) => string | undefined;
        getAgentImageCompressionConfig: (agentId: string) => Record<string, unknown> | undefined;
        compressImage: (content: { type: "image"; data: string; mimeType: string }, config?: Record<string, unknown>) => Promise<{ data: string; mimeType: string; resized?: { from: { width: number; height: number }; to: { width: number; height: number } }; prepared?: boolean }>;
    }>;
    paths?: Record<string, unknown>;
    models?: Record<string, unknown>;
    sessions?: Record<string, unknown>;
    log?: Record<string, unknown>;
    onDispose?: (fn: () => void) => void;
}

function defaultLooksLikeImage(buf: Buffer, mimeType: string): boolean {
    if (buf.length < 2) return false;
    if (mimeType === "image/png") return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (mimeType === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8;
    if (mimeType === "image/gif") return buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8";
    if (mimeType === "image/webp") return buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
    if (mimeType === "image/bmp") return buf[0] === 0x42 && buf[1] === 0x4d;
    if (mimeType === "image/x-icon") return buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00;
    return false;
}

export function initImageGenTestContext(opts: ImageGenTestContextOptions = {}): ExtensionContext {
    let configState: Record<string, unknown> = { ...(opts.config ?? {}) };
    const ctx = createMockExtensionContext({
        id: "image-gen",
        dataRoot: opts.dataRoot,
        extensionConfig: configState,
    }) as unknown as Record<string, any>;

    const disposeFns: Array<() => void> = [];
    ctx.onDispose = opts.onDispose ?? ((fn: () => void) => {
        disposeFns.push(fn);
        return () => {};
    });

    ctx.config = {
        ...ctx.config,
        get: () => ({ ...configState }),
        update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
            if (opts.updateConfig) {
                opts.updateConfig(updater);
            } else {
                configState = updater(configState);
            }
        },
        set: (next: Record<string, unknown>) => {
            configState = { ...next };
        },
    };

    ctx.sessions = {
        readAgentId: async (read: any) => {
            const id = await read?.snapshot?.({ definition: { kind: "seed.agentIdentity" } });
            return id?.agentId;
        },
        resolveSessionScopeId: async (read: any, conversationId: unknown) => {
            const meta = await read?.snapshot?.({ definition: { kind: "seed.meta" } });
            return meta?.ownerSessionId ?? String(conversationId);
        },
        branchEntries: async () => [],
        postCustomEntry: async () => undefined,
        trackRunEndWork: (_sessionId: string, work: Promise<unknown>) => work,
        ...ctx.sessions,
        ...(opts.sessions ?? {}),
    };

    if (opts.paths) {
        ctx.paths = { ...ctx.paths, ...opts.paths };
    }
    if (opts.models) {
        ctx.models = { ...ctx.models, ...opts.models };
    }
    if (opts.log) {
        ctx.log = { ...ctx.log, ...opts.log };
    }
    ctx.host.media = {
        ...ctx.host.media,
        looksLikeImage: defaultLooksLikeImage,
        getAgentImageCompressionConfig: () => undefined,
        compressImage: async (content: { type: "image"; data: string; mimeType: string }) => ({
            data: content.data,
            mimeType: content.mimeType,
        }),
        ...(opts.media ?? {}),
    };

    const typed = ctx as unknown as ExtensionContext;
    setImageGenContext(typed);
    return typed;
}
