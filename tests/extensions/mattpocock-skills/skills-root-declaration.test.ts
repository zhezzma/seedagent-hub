import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configureVendorInstall } from "@/shared/vendor-install.js";
import { mattpocockSkillsDir } from "@/extensions/mattpocock-skills/vendor-installer.js";

const REPO_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src");
const EXT_DIR = join(REPO_SRC, "extensions", "mattpocock-skills");

describe("mattpocock-skills pi.skills 声明一致性", () => {
    it("package.json pi.skills[0]（<vendor> 解析后）=== vendor-installer 的技能安装目录", () => {
        const vendorRoot = join(tmpdir(), "mps-decl-vendor");
        configureVendorInstall({ vendorRoot, warn: () => {} });

        const record = JSON.parse(
            readFileSync(join(EXT_DIR, "package.json"), "utf-8"),
        ) as { pi?: { skills?: unknown } };
        expect(Array.isArray(record.pi?.skills)).toBe(true);
        expect((record.pi!.skills as unknown[]).length).toBeGreaterThan(0);
        const declared = (record.pi!.skills as unknown[])[0];
        expect(typeof declared).toBe("string");
        const resolved = resolve((declared as string).replaceAll("<vendor>", vendorRoot));
        expect(resolved).toBe(resolve(mattpocockSkillsDir()));
    });
});
