/** Pinned official pi-env client and platform-native PTY binary. No npm scripts at runtime. */
import { Connection, attachTerminal, closeTerminal, listTerminals, openTerminal, type KeptTerminal, type RemoteTerminal, type TerminalOptions, type AttachTerminalOptions } from "@earendil-works/pi-env";
import { existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { downloadTarballToFile, extractTarball, installVendorPayload } from "../../shared/vendor-install.js";

export const TERMINAL_ENGINE_VERSION = "1.12.0";
const TARBALL = `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${TERMINAL_ENGINE_VERSION}.tgz`;
const INTEGRITY = "sha512-g1i+gRxSFqPMsupkKV0UPrKIAI86Ot1TB5340Kc6RBfwCtZmFOcfybwbnsd+i8c3paByTs/ySMSdc3LxO7IT6w==";

export interface TerminalEngineStatus {
    supported: boolean;
    available: boolean;
    installing: boolean;
    version: string;
    reason?: string;
}

function platformBinary() {
    const system = process.platform === "win32" ? "windows" : process.platform;
    if (!["windows", "linux", "darwin"].includes(system) || !["x64", "arm64"].includes(process.arch)) return undefined;
    return { folder: `pi-env-${system}-${process.arch}`, file: system === "windows" ? "pi-env.exe" : "pi-env" };
}

export interface TerminalEngine {
    status(): TerminalEngineStatus;
    install(): Promise<TerminalEngineStatus>;
    open(options: TerminalOptions): Promise<RemoteTerminal>;
    attach(options: AttachTerminalOptions): Promise<RemoteTerminal>;
    list(scope: string): Promise<KeptTerminal[]>;
    close(scope: string, id: string): Promise<void>;
    disconnect(): Promise<void>;
}

export class PiTerminalEngine implements TerminalEngine {
    private connection?: Connection;
    private installing?: Promise<TerminalEngineStatus>;
    constructor(private readonly ctx: ExtensionContext) {}
    private dir() { return this.ctx.paths.vendorDir(); }
    private binary() {
        const platform = platformBinary();
        return platform ? join(this.dir(), TERMINAL_ENGINE_VERSION, platform.file) : undefined;
    }
    status(): TerminalEngineStatus {
        const binary = this.binary();
        const available = binary !== undefined && existsSync(binary);
        return { supported: binary !== undefined, available, installing: Boolean(this.installing), version: TERMINAL_ENGINE_VERSION,
            ...(!available ? { reason: binary ? "Terminal engine is not installed" : "Terminal engine does not support this platform" } : {}) };
    }
    install(): Promise<TerminalEngineStatus> {
        if (this.installing) return this.installing;
        if (this.status().available) return Promise.resolve(this.status());
        const platform = platformBinary();
        if (!platform) return Promise.reject(new Error("Terminal engine does not support this platform"));
        const promise = (async () => {
            await installVendorPayload({
                installDir: this.dir(), payloadName: TERMINAL_ENGINE_VERSION,
                build: async (payload, scratch) => {
                    const archive = join(scratch, "pi-env.tgz");
                    await downloadTarballToFile(fetch, TARBALL, archive, INTEGRITY, `pi-env@${TERMINAL_ENGINE_VERSION}`);
                    await extractTarball(archive, payload, {
                        subpath: `package/bin/${platform.folder}`, stripComponents: 3, maxBytes: 64 * 1024 * 1024,
                    });
                    const executable = join(payload, platform.file);
                    if (!existsSync(executable)) throw new Error("The pinned archive does not include this platform's daemon");
                    if (process.platform !== "win32") chmodSync(executable, 0o755);
                },
            });
            return { supported: true, available: true, installing: false, version: TERMINAL_ENGINE_VERSION };
        })();
        this.installing = promise;
        void promise.finally(() => { if (this.installing === promise) this.installing = undefined; }).catch(() => {});
        return promise;
    }
    private async connect(): Promise<Connection> {
        const binary = this.binary();
        if (!binary || !existsSync(binary)) throw new Error("Terminal engine is not installed");
        const connection = this.connection ??= new Connection({ command: [binary] });
        const info = await connection.info();
        if (!info.features?.includes("keptPty")) throw new Error("The installed terminal daemon cannot keep PTYs");
        return connection;
    }
    async open(options: TerminalOptions) { return openTerminal(await this.connect(), options); }
    async attach(options: AttachTerminalOptions) { return attachTerminal(await this.connect(), options); }
    async list(scope: string) { return listTerminals(await this.connect(), scope); }
    async close(scope: string, id: string) { return closeTerminal(await this.connect(), scope, id); }
    async disconnect() {
        const c = this.connection;
        this.connection = undefined;
        await c?.close();
    }
}
