// tests/extensions/hallmark/skills-root-declaration.test.ts
// 一致性哨兵：
// 1) 扩展根目录必须没有 SKILL.md——防止根技能顶掉 vendor 安装的上游真技能；
// 2) package.json 的 pi.skills 声明必须与 vendor-installer 的路径常量指向同一目录。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hallmarkSkillsDir } from "@/extensions/hallmark/vendor-installer.js";

const REPO_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src");
const HALLMARK_EXT_DIR = join(REPO_SRC, "extensions", "hallmark");
const FAKE_VENDOR_ROOT = resolve("/tmp/fake-seedagent-vendor");

describe("hallmark pi 声明一致性", () => {
    it("扩展根目录没有 SKILL.md（vendor 技能是唯一发现面，防止根技能顶掉上游真技能）", () => {
        expect(existsSync(join(HALLMARK_EXT_DIR, "SKILL.md"))).toBe(false);
    });

    it("package.json pi.skills[0]（<vendor> 解析后）=== vendor-installer 的技能安装目录", () => {
        const record = JSON.parse(
            readFileSync(join(HALLMARK_EXT_DIR, "package.json"), "utf-8"),
        ) as { pi?: { skills?: unknown } };
        expect(Array.isArray(record.pi?.skills)).toBe(true);
        const declared = (record.pi?.skills as unknown[])[0];
        expect(typeof declared).toBe("string");
        const resolved = resolve((declared as string).replaceAll("<vendor>", FAKE_VENDOR_ROOT));
        expect(resolved).toBe(resolve(hallmarkSkillsDir(join(FAKE_VENDOR_ROOT, "hallmark"))));
    });
});
