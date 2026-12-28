import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";

export interface MockContextOptions {
    id?: string;
    dataRoot?: string;
    extensionConfig?: Record<string, unknown>;
    overrides?: Record<string, unknown>;
}

/**
 * Create a lightweight mock `ExtensionContext` for unit-testing migrated v16 extensions
 * inside `seedagent-hub` without booting the host server.
 */
export function createMockExtensionContext(opts: MockContextOptions = {}): ExtensionContext {
    const id = opts.id ?? "test-ext";
    const root = opts.dataRoot ?? mkdtempSync(join(tmpdir(), `seedagent-hub-test-${id}-`));
    const extData = join(root, "data", id);
    const vendor = join(root, "vendor", id);
    const logs = join(root, "logs");
    mkdirSync(extData, { recursive: true });
    mkdirSync(vendor, { recursive: true });
    mkdirSync(logs, { recursive: true });

    let extConfig: Record<string, unknown> = { ...(opts.extensionConfig ?? {}) };
    const mockCredentials = new Map<string, unknown>();
    const noop = () => {};
    const noopAsync = async () => undefined;

    const base: Record<string, unknown> = {
        id,
        extDir: join(root, "ext"),
        log: {
            info: noop,
            warn: noop,
            error: noop,
            debug: noop,
            agent: noop,
            task: noop,
        },
        paths: {
            dataDir: () => extData,
            vendorDir: () => vendor,
            logsDir: () => logs,
            agentDir: (agentId: string) => join(root, "agents", agentId),
            agentWorkspaceDir: (agentId: string) => join(root, "agents", agentId, "workspace"),
            agentSessionsDir: (agentId: string) => join(root, "agents", agentId, "sessions"),
            executionCwd: () => root,
            sessionMediaDir: (sid: string) => join(root, "media", sid),
            assetUrl: (p: string) => `/assets/${encodeURIComponent(p)}`,
            assetPath: () => undefined,
        },
        config: {
            getExtension: () => ({ ...extConfig }),
            setExtension: (next: Record<string, unknown>) => {
                extConfig = { ...next };
            },
            updateExtension: (patch: Record<string, unknown>) => {
                extConfig = { ...extConfig, ...patch };
            },
            getHostSnapshot: () => ({ port: 3000 }),
        },
        agents: {
            has: () => true,
            load: (agentId: string) => ({ id: agentId, name: agentId }),
            list: () => ["default"],
            save: noop,
            create: async (agentId: string) => ({ id: agentId }),
            reload: async (agentId: string) => ({ id: agentId }),
            getDisplayName: (agentId: string) => agentId,
            renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: ${root}`,
            invalidateResources: noop,
            isExtensionDisabled: () => false,
            getSkills: async () => [],
            getCommands: async () => [],
            getTools: async () => [],
            getExtensionCatalogGlobal: () => [],
            getGlobalCatalogSnapshot: async () => ({ tools: [], skills: [] }),
            readPromptFiles: async () => ({ system: "", agentsFiles: [] }),
            buildPromptContext: async () => "",
            expandResource: async (_a: string, input: unknown) => input,
            resolveAgentSection: () => "",
        },
        sessions: {
            list: async () => [],
            getInfo: async () => undefined,
            getDetail: async () => undefined,
            getActive: () => undefined,
            ensure: async () => undefined,
            new: async () => ({ id: "default-1", agentId: "default" }),
            prompt: async () => undefined,
            steer: async () => undefined,
            followUp: async () => undefined,
            abort: async () => undefined,
            reset: async () => undefined,
            delete: async () => undefined,
            withSessionDocs: async () => undefined,
            withAgentDocs: async () => undefined,
            withDockedBranchDocs: async () => undefined,
            readMeta: () => undefined,
            isInteractiveHang: () => false,
            projectBranchMessages: () => [],
            saveAttachmentBuffer: async () => ({ url: "/assets/mock.png", path: join(root, "mock.png"), mimeType: "image/png", size: 0 }),
            sweepOrphanSessionDirs: () => 0,
            classifyOrigin: () => ({}),
            postCustomMessage: noopAsync,
        },
        models: {
            ensureBuilt: async () => undefined,
            getModel: () => undefined,
            getAuth: async () => undefined,
            listCatalog: () => [],
            listAuthorizedCatalog: () => [],
            resolveModel: () => undefined,
            resolveDirectCallModel: () => undefined,
            directCall: async () => ({ content: [] }),
            generateImages: async () => [],
            renderModelSection: () => "",
            availableThinkingLevels: () => ["off"],
            resolveEffectiveThinkingLevel: () => "off",
            resolveDefaultThinkingLevel: () => "off",
            readModelsConfigFile: () => ({ providers: {} }),
        },
        events: {
            broadcast: noop,
            registerA2uiActionHandler: () => noop,
            unregisterA2uiActionHandler: noop,
            unregisterA2uiActionHandlersBySession: noop,
            emitExtensionEvent: noop,
            registerRunEndWork: () => noop,
            notify: noopAsync,
        },
        host: {
            runMaintenanceWork: async (job: () => unknown) => job(),
            credentials: {
                assertReady: () => true,
                declareFiles: noop,
                readJson: (path: string) => structuredClone(mockCredentials.get(path)),
                writeJson: (path: string, value: unknown) => { mockCredentials.set(path, structuredClone(value)); },
                sealValue: (_scope: string, raw: string) => raw,
                openValue: (_scope: string, raw: string) => raw,
            },
            privateRoutes: { issue: () => ({ id: "A".repeat(43), expiresAt: Date.now()+180000 }), renew: () => ({ expiresAt: Date.now()+180000 }), close: noop },
            authPrincipal: (request: Request) => request.headers.get("Authorization") === "Bearer test-token" ? { kind: "owner" } : undefined,
            isAuthPrincipalActive: (principal: { kind: string }) => principal.kind === "owner",
            onAuthPrincipalRevoked: () => noop,
            resolveSafePath: (_base: string, rel: string) => join(root, rel),
            isShuttingDown: () => false,
            serverPort: () => 3000,
            getNoSubsessionExtensionIds: () => [],
            onDispose: () => noop,
            createVendorTsLoader: async () => ({ import: async () => ({}) }),
            media: {
                maxImageBytes: 20 * 1024 * 1024,
                readImageToBase64Async: async () => "",
                readImageBytesAsync: async () => Buffer.alloc(0),
                statImageAsync: async () => ({ size: 0 }),
                loadInputImageBytesAsync: async () => Buffer.alloc(0),
                extractMarkdownImageUrls: () => [],
                resolveImageUrlToPath: () => undefined,
                looksLikeImage: () => false,
                isUnreachableWindowsDrivePath: () => false,
                imageMimeFromPath: () => undefined,
            },
            mcp: {
                upsertManagedServer: async () => undefined,
                removeManagedServer: async () => undefined,
                getManagedServerState: () => undefined,
                normalizeServerConfig: (c: unknown) => c,
            },
            builtinTools: {
                ls: { tool: { name: "ls" }, run: async () => "" },
                find: { tool: { name: "find" }, run: async () => "" },
                grep: { tool: { name: "grep" }, run: async () => "" },
                ensureBinary: async () => "",
                withDocumentRead: (t: unknown) => t,
            },
            codemode: {
                createWorkerPool: () => ({}),
                loadQuickJSWasm: async () => new Uint8Array(),
                resolveWorkerUrl: () => "",
            },
            images: {
                compressForUpstream: async (b: Buffer) => b,
                getCompressionConfig: () => ({}),
                getProcessor: async () => ({}),
            },
        },
        ...(opts.overrides ?? {}),
    };

    return base as unknown as ExtensionContext;
}
