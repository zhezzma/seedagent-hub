/**
 * codemode 运行时资产（QuickJS wasm + worker 入口）解析。
 *
 * 通过 ExtensionContext.host.codemode 解析宿主提供的 QuickJS wasm 编译与
 * worker 入口 URL（零 `@/` 依赖，扩展自带 `assets/quickjs.wasm` 优先、宿主兜底）。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodemodeWasmModule } from "@earendil-works/pi-codemode";
import type { ExtensionContext } from "@seedagent/sdk";

let configuredCodemodeHost: ExtensionContext["host"]["codemode"] | undefined;

export function configureCodemodeAssets(host: ExtensionContext["host"]["codemode"]): void {
    configuredCodemodeHost = host;
}

/** 扩展根 = 本文件所在目录（与 index.ts / package.json 同级）。 */
function extensionRoot(): string {
    return dirname(fileURLToPath(import.meta.url));
}

/**
 * 扩展根（导出供测试/诊断钉住路径解析）。
 */
export function resolveCodemodeExtensionRoot(): string {
    return extensionRoot();
}

/** 第一个存在的 wasm 路径；都不存在时 undefined（沙箱构造会因此抛错）。 */
export function resolveCodemodeWasmPath(): string | undefined {
    const root = extensionRoot();
    const candidates = [join(root, "assets", "quickjs.wasm")];
    try {
        candidates.push(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"));
    } catch {
        // ignore
    }
    return candidates.find((candidate) => existsSync(candidate));
}

/**
 * 编译 QuickJS wasm（宿主内部按路径缓存 + 失败自动重试）。
 * 未配置 host 或缺失文件时返回 rejected promise。
 */
export function loadCodemodeWasm(): Promise<CodemodeWasmModule> {
    if (!configuredCodemodeHost) {
        return Promise.reject(new Error("codemode: host codemode runtime is not configured"));
    }
    return configuredCodemodeHost.loadQuickJSWasm(
        extensionRoot(),
        import.meta.url,
        "codemode",
    ) as Promise<CodemodeWasmModule>;
}

/**
 * worker 入口 URL。通过宿主 `ctx.host.codemode.resolveWorkerUrl` 解析。
 */
export function resolveCodemodeWorkerUrl(): URL | undefined {
    if (!configuredCodemodeHost) return undefined;
    return configuredCodemodeHost.resolveWorkerUrl(extensionRoot(), "worker.js");
}
