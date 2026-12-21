/**
 * codemode 扩展运行时资产解析测试。
 *
 * 钉住的契约（曾在这里出过 bug）：扩展根就是本文件所在目录。tsc 以 src 为 rootDir、
 * dist 为 outDir 平铺产物，src/extensions/codemode/runtime-assets.ts →
 * dist/extensions/codemode/runtime-assets.js，两种布局下本文件都与 index.ts /
 * package.json / worker.ts 同级。多上一级会指到 extensions/（所有扩展的父目录），
 * 于是 build.ts 拷进去的 assets/quickjs.wasm 与 tsc 产出的 worker.js 永远解析不到，
 * 而 node_modules 兜底会让磁盘部署"看起来是好的"，只在桌面 bundle 下才炸。
 */
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveCodemodeExtensionRoot, resolveCodemodeWorkerUrl } from "@/extensions/codemode/runtime-assets.js";
import { resolveCodemodeWasmPath } from "./wasm-test-helper.js";

describe("codemode 运行时资产解析", () => {
    it("扩展根 = 本文件所在目录（不多上一级）", () => {
        const root = resolveCodemodeExtensionRoot();
        // dist 布局：dist/extensions/codemode；src 布局：src/extensions/codemode
        expect(basename(root)).toBe("codemode");
        expect(basename(dirname(root))).toBe("extensions");
        // 与布局无关的强断言：扩展根必须带着自己的 package.json
        // （extensions/ 根下没有 package.json，多上一级立刻红）
        expect(existsSync(join(root, "package.json"))).toBe(true);
    });

    it("wasm：随包 assets 存在时优先用它，否则回落 node_modules", () => {
        const root = resolveCodemodeExtensionRoot();
        const bundled = join(root, "assets", "quickjs.wasm");
        const resolved = resolveCodemodeWasmPath();
        expect(resolved).toBeDefined();
        if (existsSync(bundled)) {
            // dist / 桌面 staging 布局
            expect(resolved).toBe(bundled);
        } else {
            // dev（tsx/vitest）布局：assets 还没拷，走 node_modules 兜底
            expect(resolved).toContain("quickjs-wasi");
            expect(resolved).not.toBe(join(dirname(root), "assets", "quickjs.wasm"));
        }
    });

    it("worker：自带 worker.js 存在时指向扩展目录内，否则交由沙箱用包内默认", () => {
        const workerUrl = resolveCodemodeWorkerUrl();
        const root = resolveCodemodeExtensionRoot();
        const bundled = join(root, "worker.js");
        if (existsSync(bundled)) {
            // dist 布局：让沙箱起我们自己的 worker（桌面 bundle 下唯一可用的形态）
            expect(workerUrl).toBeDefined();
            expect(basename(workerUrl!.pathname)).toBe("worker.js");
            expect(dirname(workerUrl!.pathname).endsWith("codemode")).toBe(true);
        } else {
            // dev 布局：只有 worker.ts，回退包内默认 worker
            expect(workerUrl).toBeUndefined();
        }
    });
});
