// tests/extensions/superpowers/skills-root-declaration.test.ts
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configureVendorInstall } from "@/shared/vendor-install.js";
import { superpowersSkillsDir } from "@/extensions/superpowers/vendor-installer.js";

describe("superpowers pi.skills 声明一致性", () => {
    it("package.json pi.skills[0]（<vendor> 解析后）=== vendor-installer 的技能安装目录", () => {
        const vendorRoot = join(tmpdir(), "seedagent-superpowers-decl-vendor");
        const prevEnv = process.env.SUPERPOWERS_INSTALL_DIR;
        delete process.env.SUPERPOWERS_INSTALL_DIR;
        configureVendorInstall({ vendorRoot });
        try {
            const repoSrc = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src");
            const packageJsonPath = join(repoSrc, "extensions", "superpowers", "package.json");
            const record = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
                pi?: { skills?: unknown };
            };
            expect(Array.isArray(record.pi?.skills)).toBe(true);
            expect((record.pi!.skills as unknown[]).length).toBeGreaterThan(0);
            const declared = (record.pi!.skills as unknown[])[0];
            expect(typeof declared).toBe("string");
            const resolved = resolve((declared as string).replaceAll("<vendor>", vendorRoot));
            expect(resolved).toBe(resolve(superpowersSkillsDir()));
        } finally {
            if (prevEnv !== undefined) process.env.SUPERPOWERS_INSTALL_DIR = prevEnv;
        }
    });
});
