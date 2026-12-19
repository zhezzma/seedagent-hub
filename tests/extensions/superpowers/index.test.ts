import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate, superpowersRootSkillPath } from "@/extensions/superpowers/index.js";
import { parseFrontmatter } from "@/extensions/subagents/frontmatter.js";

const BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi";

function makeSuperpowersCtx(rootSkillBody: string, vendorRoot: string): ExtensionContext {
    const toolsByCapability: Record<string, string[]> = {
        delegation: ["subagent"],
        "task-tracking": ["tasklist"],
        "interactive-single-choice": ["ask_question"],
    };
    return {
        id: "superpowers",
        paths: { vendorDir: () => join(vendorRoot, "superpowers") },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        agents: {
            resolveAgentSection: vi.fn(async () => [
                { name: "superpowers", content: rootSkillBody, filePath: superpowersRootSkillPath },
            ]),
            invalidateResources: vi.fn(),
        },
        host: {
            contracts: {
                toolsForCapability: (cap: string) => toolsByCapability[cap] ?? [],
            },
        },
    } as unknown as ExtensionContext;
}

async function renderBootstrap(rootSkillBody: string, vendorRoot = tmpdir()): Promise<string> {
    const activation = activate(makeSuperpowersCtx(rootSkillBody, vendorRoot));
    const sec = activation.extension.sections![0]!;
    const out = await sec.render({ conversationId: 1, read: { snapshot: async () => undefined } } as never, BACKGROUND_CONTEXT);
    expect(typeof out).toBe("string");
    return out as string;
}

describe("superpowers bootstrap section content", () => {
    let bootstrap: string;
    const rootBody = parseFrontmatter(readFileSync(superpowersRootSkillPath, "utf8")).body;
    const tempDirs: string[] = [];

    beforeAll(async () => {
        bootstrap = await renderBootstrap(rootBody);
    });

    afterAll(() => {
        while (tempDirs.length > 0) {
            try {
                rmSync(tempDirs.pop()!, { recursive: true, force: true });
            } catch {
                // ignore
            }
        }
    });

    it("以 <EXTREMELY_IMPORTANT> 开头、</EXTREMELY_IMPORTANT> 结尾", () => {
        expect(bootstrap.startsWith("<EXTREMELY_IMPORTANT>")).toBe(true);
        expect(bootstrap.endsWith("</EXTREMELY_IMPORTANT>")).toBe(true);
    });

    it("包含去重标记", () => {
        expect(bootstrap).toContain(BOOTSTRAP_MARKER);
    });

    it("包含注入正文与 DO-NOT-READ 路径清单（随包根 SKILL.md 恒在）", () => {
        expect(bootstrap).toContain("Superpowers 超能力扩展");
        expect(bootstrap).toContain("以下文件禁止再次读取");
        const doNotReadLines = bootstrap
            .split("\n")
            .filter((line) => line.startsWith("- ") && line.trimEnd().endsWith("SKILL.md"));
        expect(doNotReadLines.length).toBeGreaterThanOrEqual(1);
    });

    it("包含工具映射的三个定制条目（subagent / tasklist / ask_question）", () => {
        expect(bootstrap).toContain("subagent");
        expect(bootstrap).toContain("tasklist");
        expect(bootstrap).toContain("ask_question");
    });

    it("不再包含技能清单段落", () => {
        expect(bootstrap).not.toContain("已安装的超能力技能");
        expect(bootstrap).not.toContain("技能目录位置");
    });

    it("确定性：同正文入参两次组装结果相等", async () => {
        expect(await renderBootstrap(rootBody)).toBe(bootstrap);
    });

    it("未安装技能库（安装位缺失）→ bootstrap 照常组装", async () => {
        const emptyDir = mkdtempSync(join(tmpdir(), "superpowers-empty-"));
        tempDirs.push(emptyDir);
        process.env.SUPERPOWERS_INSTALL_DIR = emptyDir;
        try {
            const content = await renderBootstrap("body", emptyDir);
            const doNotReadLines = content
                .split("\n")
                .filter((line) => line.startsWith("- ") && line.trimEnd().endsWith("SKILL.md"));
            expect(doNotReadLines.length).toBe(1);
        } finally {
            delete process.env.SUPERPOWERS_INSTALL_DIR;
        }
    });

    it("已装技能库 → DO-NOT-READ 含 vendor 副本行", async () => {
        const lateDir = mkdtempSync(join(tmpdir(), "superpowers-late-"));
        tempDirs.push(lateDir);
        process.env.SUPERPOWERS_INSTALL_DIR = lateDir;
        try {
            mkdirSync(join(lateDir, "content", "skills", "using-superpowers"), { recursive: true });
            writeFileSync(
                join(lateDir, "content", "skills", "using-superpowers", "SKILL.md"),
                "---\nname: using-superpowers\n---\n\nlate-install body\n",
                "utf8",
            );
            const content = await renderBootstrap("body", lateDir);
            const doNotReadLines = content
                .split("\n")
                .filter((line) => line.startsWith("- ") && line.trimEnd().endsWith("SKILL.md"));
            expect(doNotReadLines.length).toBe(2);
        } finally {
            delete process.env.SUPERPOWERS_INSTALL_DIR;
        }
    });
});
