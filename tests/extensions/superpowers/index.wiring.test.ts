/**
 * superpowers 契约接线测试（v16 activate(ctx) 形态）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry, type Registry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate, superpowersRootSkillPath } from "@/extensions/superpowers/index.js";
import { parseFrontmatter } from "@/extensions/subagents/frontmatter.js";

const tempDirs: string[] = [];
let currentInstallDir = "";

beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "seedagent-superpowers-wiring-"));
    tempDirs.push(root);
    currentInstallDir = join(root, "vendor", "superpowers");
    mkdirSync(join(currentInstallDir, "content", "skills", "test-skill"), { recursive: true });
    writeFileSync(
        join(currentInstallDir, "content", "skills", "test-skill", "SKILL.md"),
        "---\nname: test-skill\ndescription: 测试技能\n---\n正文",
        "utf8",
    );
    process.env.SUPERPOWERS_INSTALL_DIR = currentInstallDir;
});

afterEach(() => {
    delete process.env.SUPERPOWERS_INSTALL_DIR;
    while (tempDirs.length > 0) {
        try {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        } catch {
            // Windows 句柄未释放时容忍
        }
    }
});

function rootSkillEntry() {
    return {
        name: "superpowers",
        content: parseFrontmatter(readFileSync(superpowersRootSkillPath, "utf8")).body,
        filePath: superpowersRootSkillPath,
    };
}

function makeCtx(skills: Array<{ name: string; content: string; filePath: string }> | undefined) {
    const warn = vi.fn();
    const ctx = {
        id: "superpowers",
        paths: { vendorDir: () => currentInstallDir },
        log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
        agents: {
            resolveAgentSection: vi.fn(async () => skills),
            invalidateResources: vi.fn(),
        },
        host: {
            contracts: {
                toolsForCapability: () => [],
            },
        },
    } as unknown as ExtensionContext;
    return { ctx, warn };
}

function sectionKeysOf(registry: Registry): string[] {
    return registry.snapshot().sections().map(({ section }) => section.key);
}

describe("superpowers 契约接线（pi-durable sections）", () => {
    it("注册唯一 section superpowers-bootstrap（tag:false），无 hooks", () => {
        const { ctx } = makeCtx([rootSkillEntry()]);
        const activation = activate(ctx);
        const registry = createRegistry();
        registry.install(activation.extension);
        expect(sectionKeysOf(registry)).toEqual(["superpowers-bootstrap"]);
        const sections = activation.extension.sections ?? [];
        expect(sections).toHaveLength(1);
        expect(sections[0]!.key).toBe("superpowers-bootstrap");
        expect(sections[0]!.tag).toBe(false);
        expect(activation.extension.hooks ?? []).toEqual([]);
    });

    it("section render 读快照根技能返回 bootstrap 正文（同快照两次渲染相等）", async () => {
        const { ctx } = makeCtx([rootSkillEntry(), { name: "other", content: "x", filePath: join("z", "SKILL.md") }]);
        const activation = activate(ctx);
        const sec = activation.extension.sections![0]!;
        const input = { conversationId: "conv-wiring", read: { snapshot: async () => undefined } } as never;
        const first = await sec.render(input, BACKGROUND_CONTEXT);
        expect(first).toBeTruthy();
        expect(first!.startsWith("<EXTREMELY_IMPORTANT>")).toBe(true);
        expect(first).toContain("superpowers:using-superpowers bootstrap for pi");
        expect(first).toContain("- " + superpowersRootSkillPath);
        expect(await sec.render(input, BACKGROUND_CONTEXT)).toBe(first);
    });

    it("快照缺根技能 → undefined 省略 + warn", async () => {
        const { ctx, warn } = makeCtx([]);
        const activation = activate(ctx);
        const sec = activation.extension.sections![0]!;
        expect(await sec.render({} as never, BACKGROUND_CONTEXT)).toBeUndefined();
        expect(warn).toHaveBeenCalled();
    });

    it("resolveAgentSection 返回 undefined（身份缺失）→ undefined 省略 + warn", async () => {
        const { ctx, warn } = makeCtx(undefined);
        const activation = activate(ctx);
        const sec = activation.extension.sections![0]!;
        expect(await sec.render({} as never, BACKGROUND_CONTEXT)).toBeUndefined();
        expect(warn).toHaveBeenCalled();
    });

    it("dispose 注销 section 与扩展整体", () => {
        const { ctx } = makeCtx([rootSkillEntry()]);
        const activation = activate(ctx);
        const registry = createRegistry();
        registry.install(activation.extension);
        expect(registry.snapshot().installed().some((e) => e.name === "superpowers")).toBe(true);

        registry.uninstall(activation.extension);
        expect(registry.snapshot().sections().map(({ section }) => section).length).toBe(0);
        expect(registry.snapshot().installed().some((e) => e.name === "superpowers")).toBe(false);
    });
});
