import { resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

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
