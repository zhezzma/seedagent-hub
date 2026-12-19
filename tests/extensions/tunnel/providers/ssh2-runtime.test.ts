// tests/extensions/tunnel/providers/ssh2-runtime.test.ts
// 解析链单测：测试注入 > 内置打包的 ssh2 模块，含纯 JS vm.compileFunction 沙盒冒烟。
import { createRequire, isBuiltin } from "node:module";
import { resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

import { resolveSsh2, setSsh2RuntimeForTests } from "@/extensions/tunnel/providers/ssh2-runtime.js";

afterEach(() => {
    setSsh2RuntimeForTests(undefined);
});

describe("resolveSsh2", () => {
    it("默认返回内置 ssh2 模块（含 Client 构造器）", () => {
        const mod = resolveSsh2();
        expect(typeof mod.Client).toBe("function");
    });

    it("测试注入优先于内置 ssh2，传入 undefined 后恢复", () => {
        const fake = Symbol("fake");
        setSsh2RuntimeForTests({ Client: fake as unknown as never });
        expect((resolveSsh2() as unknown as { Client: symbol }).Client).toBe(fake);

        setSsh2RuntimeForTests(undefined);
        expect(typeof resolveSsh2().Client).toBe("function");
    });

    it("esbuild CJS + 纯 JS stub 经 vm.compileFunction 严格沙盒加载并可实例化 Client", async () => {
        const esbuild = (await import("esbuild")).default;
        const entry = resolve("src/extensions/tunnel/providers/ssh2-runtime.ts");
        const built = await esbuild.build({
            entryPoints: [entry],
            bundle: true,
            platform: "node",
            format: "cjs",
            target: "node24",
            write: false,
            logLevel: "silent",
            plugins: [
                {
                    name: "seed-optional-native-test",
                    setup(build) {
                        build.onResolve({ filter: /.*/ }, (args) => {
                            if (args.path === "cpu-features" || args.path.endsWith("/sshcrypto.node")) {
                                return { path: args.path, namespace: "seed-optional-native" };
                            }
                            if (args.path.startsWith("node:") || isBuiltin(args.path)) {
                                return { path: args.path, external: true };
                            }
                            return null;
                        });
                        build.onLoad({ filter: /.*/, namespace: "seed-optional-native" }, (args) => ({
                            contents: `const err = new Error(${JSON.stringify(`Optional native addon not bundled: ${args.path}`)}); err.code = "MODULE_NOT_FOUND"; throw err;`,
                            loader: "js",
                        }));
                    },
                },
            ],
        });
        expect(built.warnings).toEqual([]);
        const code = built.outputFiles[0]!.text;
        const hostRequire = createRequire(import.meta.url);
        const mod: { exports: Record<string, unknown> } = { exports: {} };
        const customRequire = (spec: string) => {
            if (spec.startsWith("node:") || isBuiltin(spec)) return hostRequire(spec);
            throw new Error(`Disallowed require inside sandbox: ${spec}`);
        };
        const fn = runInThisContext(`(function(require, module, exports, __filename, __dirname) { ${code}\n})`, {
            filename: "ssh2-runtime.sandbox.cjs",
        });
        fn(customRequire, mod, mod.exports, entry, resolve("src/extensions/tunnel/providers"));
        const runtime = mod.exports as { resolveSsh2: typeof resolveSsh2 };
        const ssh2 = runtime.resolveSsh2();
        expect(typeof ssh2.Client).toBe("function");
        const client = new ssh2.Client();
        expect(client).toBeTruthy();
        client.destroy();
    });
});
