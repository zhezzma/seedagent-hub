// tests/extensions/tunnel/installers/binary-installer.test.ts
// binary-installer 骨架测试：cloudflared 资产名表驱动映射 + installBinary 的
// sha256 强校验（失败不落位）与 staging 原子顶替（成功后文件存在）。
// fetch 全 mock，无网络。
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { configureTunnelRuntime } from "@/extensions/tunnel/runtime.js";
import {
    cloudflaredAssetName,
    installBinary,
    spawnCapture,
    tunnelBinDir,
} from "@/extensions/tunnel/installers/binary-installer.js";

const mockVendorRoot = join(tmpdir(), "tunnel-bin-inst-vendor");
beforeEach(() => {
    configureTunnelRuntime({
        id: "tunnel",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { vendorDir: (sub?: string) => (sub ? join(mockVendorRoot, "tunnel", sub) : join(mockVendorRoot, "tunnel")) },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ serverPort: 3000 }) },
        host: { isShuttingDown: () => false, requireBearerToken: () => "test-token" },
    } as unknown as ExtensionContext);
});

const tmpDirs: string[] = [];
afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

describe("tunnelBinDir", () => {
    it("= <DATA_DIR>/vendor/tunnel/bin（cloudflared 落位处）", () => {
        expect(tunnelBinDir()).toBe(join(mockVendorRoot, "tunnel", "bin"));
    });
});

describe("cloudflaredAssetName（OS×arch 表驱动映射）", () => {
    it.each([
        ["linux", "x64", "cloudflared-linux-amd64"],
        ["linux", "arm64", "cloudflared-linux-arm64"],
        ["win32", "x64", "cloudflared-windows-amd64.exe"],
        ["win32", "arm64", "cloudflared-windows-arm64.exe"],
    ])("%s/%s → %s", (platform, arch, expected) => {
        expect(cloudflaredAssetName(platform as NodeJS.Platform, arch)).toBe(expected);
    });

    it("不支持的平台:arch 组合 → 明确抛错（列出已支持组合）", () => {
        expect(() => cloudflaredAssetName("sunos", "x64")).toThrow(/cloudflared 资产/);
    });
});

describe("installBinary", () => {
    const url = "https://github.test/cloudflare/cloudflared/releases/download/x/cloudflared-linux-amd64";
    const binary = Buffer.from("fake-cloudflared-binary\n");

    function fetchWith(body: Buffer) {
        const calls: string[] = [];
        const impl = (async (u: string) => {
            calls.push(u);
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
            } as unknown as Response;
        }) as unknown as typeof fetch;
        return { impl, calls };
    }

    it("sha256 校验失败 → 抛错且不落位（供应链防线，bin 目录不产生）", async () => {
        const installDir = makeTemp("bin-inst-");
        const { impl } = fetchWith(binary);
        await expect(
            installBinary({
                fetchImpl: impl,
                installDir,
                payloadName: "bin",
                fileName: "cloudflared",
                url,
                sha256Hex: "ab".repeat(32),
                label: "cloudflared-linux-amd64",
                platform: "linux",
            }),
        ).rejects.toThrow(/校验失败/);
        // 强校验失败绝不能留下载荷（半残/被调包的二进制比缺失更危险）
        expect(existsSync(join(installDir, "bin"))).toBe(false);
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("sha256 期望值非 64 位 hex → 直接报错（格式防线）", async () => {
        const installDir = makeTemp("bin-badhex-");
        await expect(
            installBinary({
                fetchImpl: fetchWith(binary).impl,
                installDir,
                payloadName: "bin",
                fileName: "cloudflared",
                url,
                sha256Hex: "not-hex",
                label: "cloudflared-linux-amd64",
                platform: "linux",
            }),
        ).rejects.toThrow(/sha256 期望值格式非法/);
    });

    it("成功 → staging 顶替后 bin/<fileName> 存在且 POSIX 置可执行位", async () => {
        const installDir = makeTemp("bin-ok-");
        const sha256Hex = createHash("sha256").update(binary).digest("hex");
        const finalPath = await installBinary({
            fetchImpl: fetchWith(binary).impl,
            installDir,
            payloadName: "bin",
            fileName: "cloudflared",
            url,
            sha256Hex,
            label: "cloudflared-linux-amd64",
            platform: "linux",
        });
        expect(finalPath).toBe(join(installDir, "bin", "cloudflared"));
        expect(existsSync(finalPath)).toBe(true);
        // POSIX 二进制需要可执行位（spawn 直接运行的前提）。
        // win32 物理机上 chmodSync 的 X 位不落盘（libuv 忽略），statSync 对无扩展名
        // 文件恒报 X=0——仅 POSIX 物理机断言可执行位
        if (process.platform !== "win32") {
            expect(statSync(finalPath).mode & 0o111).not.toBe(0);
        }
        expect(readdirSync(installDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
    });

    it("旧载荷存在时失败 → 原样保留（原子顶替）", async () => {
        const installDir = makeTemp("bin-atomic-");
        const oldBin = join(installDir, "bin", "cloudflared");
        const { mkdirSync, writeFileSync } = await import("node:fs");
        mkdirSync(join(installDir, "bin"), { recursive: true });
        writeFileSync(oldBin, "old-binary", "utf8");
        await expect(
            installBinary({
                fetchImpl: fetchWith(binary).impl,
                installDir,
                payloadName: "bin",
                fileName: "cloudflared",
                url,
                sha256Hex: "cd".repeat(32),
                label: "cloudflared-linux-amd64",
                platform: "linux",
            }),
        ).rejects.toThrow(/校验失败/);
        expect((await import("node:fs")).readFileSync(oldBin, "utf8")).toBe("old-binary");
    });
});

describe("spawnCapture", () => {
    /** 最小 child 形状 mock（对齐 process-guard 的 ChildProcessLike 测试手法）。 */
    function childOf(stdout: string, code: number) {
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => undefined;
        setImmediate(() => {
            child.stdout.emit("data", Buffer.from(stdout));
            child.emit("close", code);
        });
        return child;
    }

    it("exit 0 收 stdout，exit 非 0 ok:false，spawn error 不 reject", async () => {
        const ok = await spawnCapture(((() => childOf("hello", 0)) as unknown) as typeof import("node:child_process").spawn, "x", []);
        expect(ok).toMatchObject({ ok: true, code: 0, stdout: "hello" });

        const bad = await spawnCapture(((() => childOf("partial", 3)) as unknown) as typeof import("node:child_process").spawn, "x", []);
        expect(bad.ok).toBe(false);
        expect(bad.code).toBe(3);

        const errored = await new Promise<ReturnType<typeof spawnCapture extends (...a: never) => infer R ? R : never>>((resolve) => {
            void spawnCapture(
                (() => {
                    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
                    child.stdout = new EventEmitter();
                    child.stderr = new EventEmitter();
                    setImmediate(() => child.emit("error", new Error("ENOENT")));
                    return child;
                }) as unknown as typeof import("node:child_process").spawn,
                "no-such-cmd",
                [],
            ).then(resolve);
        });
        expect(errored.ok).toBe(false);
    });
});
