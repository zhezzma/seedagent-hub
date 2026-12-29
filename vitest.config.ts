import { resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

// 钉住 NODE_ENV：vitest 只在该变量未设置时才注入 'test'（test.env 也只补缺不覆盖），
// 宿主 shell 的 production 会让 Vue 在 vite 服务器启动阶段就选 prod 构建，吞掉渲染期同步 throw
process.env.NODE_ENV = "test";

export default defineConfig({
    plugins: [vue()],
    resolve: {
        alias: {
            "@seedagent/sdk/ui": resolve(import.meta.dirname, "packages/sdk/dist/ui/index.js"),
            "@seedagent/sdk": resolve(import.meta.dirname, "packages/sdk/dist/index.js"),
            "@/extensions": resolve(import.meta.dirname, "src/extensions"),
            "@/shared": resolve(import.meta.dirname, "src/shared"),
        },
    },
    test: {
        include: ["tests/**/*.test.ts"],
        testTimeout: 15_000,
    },
});
