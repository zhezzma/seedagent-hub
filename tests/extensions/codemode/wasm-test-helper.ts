/**
 * 测试专用 QuickJS wasm 路径解析助手（仅限 vitest 环境使用，不进入生产扩展代码）。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { resolveCodemodeExtensionRoot } from "@/extensions/codemode/runtime-assets.js";

export function resolveCodemodeWasmPath(): string | undefined {
    const root = resolveCodemodeExtensionRoot();
    const candidates = [join(root, "assets", "quickjs.wasm")];
    try {
        candidates.push(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"));
    } catch {
        // ignore
    }
    return candidates.find((candidate) => existsSync(candidate));
}
