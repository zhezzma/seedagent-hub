// tests/extensions/diagram-design/skills-root-declaration.test.ts
// 一致性哨兵：package.json 的 pi.skills / pi.prompts 声明必须与 vendor-installer 的
// 路径常量指向同一目录。声明漂移会让「可用技能」索引 / 提示词模板清单与 vendor
// 安装位静默分叉（装载面找不到安装产物），在这里兑住。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { diagramDesignPromptsDir, diagramDesignSkillsDir } from "@/extensions/diagram-design/vendor-installer.js";

const FAKE_VENDOR_ROOT = resolve("/tmp/fake-seedagent-vendor");

describe("diagram-design pi 声明一致性", () => {
    function readPiRecord(): { pi?: { skills?: unknown; prompts?: unknown } } {
        // 锚定仓库 src 的声明文件，不读 paths.codeRoot：后者受 SEEDAGENT_CODE_ROOT
        // 影响（测试可能继承真实部署环境变量，读到旧构建的 package.json）
        const repoSrc = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src");
        const packageJsonPath = join(repoSrc, "extensions", "diagram-design", "package.json");
        return JSON.parse(readFileSync(packageJsonPath, "utf-8")) as { pi?: { skills?: unknown; prompts?: unknown } };
    }

    function firstDeclaredString(entries: unknown[] | undefined): string {
        expect(Array.isArray(entries)).toBe(true);
        expect((entries as unknown[]).length).toBeGreaterThan(0);
        const declared = (entries as unknown[])[0];
        expect(typeof declared).toBe("string");
        return declared as string;
    }

    it("package.json pi.skills[0]（<vendor> 解析后）=== vendor-installer 的技能安装目录", () => {
        const record = readPiRecord();
        const declared = firstDeclaredString(record.pi?.skills);
        // resolve 归一化分隔符（声明串用 /、join 产物用 \，fs 层两者等价）
        const resolved = resolve(declared.replaceAll("<vendor>", FAKE_VENDOR_ROOT));
        expect(resolved).toBe(resolve(diagramDesignSkillsDir(join(FAKE_VENDOR_ROOT, "diagram-design"))));
    });

    it("package.json pi.prompts[0]（<vendor> 解析后）=== vendor-installer 的提示词模板安装目录", () => {
        const record = readPiRecord();
        const declared = firstDeclaredString(record.pi?.prompts);
        const resolved = resolve(declared.replaceAll("<vendor>", FAKE_VENDOR_ROOT));
        expect(resolved).toBe(resolve(diagramDesignPromptsDir(join(FAKE_VENDOR_ROOT, "diagram-design"))));
    });
});
