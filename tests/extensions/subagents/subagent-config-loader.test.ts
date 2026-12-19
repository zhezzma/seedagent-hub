import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { state, loggerMock } = vi.hoisted(() => ({
    state: { root: "" },
    loggerMock: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}));

import { getSubagent, hasSubagentFile, loadSubagentsForAgent, parseSubagentFile, saveSubagent } from "@/extensions/subagents/subagent-config-loader.js";

describe("subagent config loader thinkingLevel", () => {
    beforeEach(() => {
        state.root = mkdtempSync(join(tmpdir(), "seedagent-subagents-"));
        setSubagentContext({
            id: "subagents",
            log: loggerMock,
            paths: {
                agentDir: (agentId: string) => `${state.root}/${agentId}`,
            },
        } as unknown as ExtensionContext);
    });

    afterEach(() => {
        rmSync(state.root, { recursive: true, force: true });
        state.root = "";
    });

    it("reads thinkingLevel from subagent frontmatter", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/reviewer.md`, `---
id: reviewer
name: Reviewer
description: Reviews code
tools:
  type: inherit
skills:
  type: none
provider: anthropic
model: claude-sonnet
thinkingLevel: high
---

Review code carefully.
`);

        const [subagent] = loadSubagentsForAgent("coder");

        expect(subagent.thinkingLevel).toBe("high");
    });

    it("rejects invalid thinkingLevel values from frontmatter (no silent wash)", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        const filePath = `${dir}/reviewer.md`;
        writeFileSync(filePath, `---
id: reviewer
name: Reviewer
description: Reviews code
thinkingLevel: highest
---

Review code carefully.
`);

        expect(() => parseSubagentFile(filePath)).toThrow(/thinkingLevel/);
        expect(() => getSubagent("coder", "reviewer")).toThrow(/thinkingLevel/);
        loggerMock.error.mockClear();
        expect(loadSubagentsForAgent("coder")).toEqual([]);
        expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining("thinkingLevel"), "coder");
    });

    it("accepts all valid thinkingLevel values from frontmatter", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
            writeFileSync(`${dir}/sub-${level}.md`, `---
id: sub-${level}
name: Sub ${level}
description: d
thinkingLevel: ${level}
---

body
`);
        }

        const byId = new Map(loadSubagentsForAgent("coder").map(s => [s.id, s.thinkingLevel]));

        expect(byId.get("sub-off")).toBe("off");
        expect(byId.get("sub-minimal")).toBe("minimal");
        expect(byId.get("sub-xhigh")).toBe("xhigh");
        expect(byId.get("sub-max")).toBe("max");
    });

    it("writes thinkingLevel to subagent frontmatter", () => {
        const saved = saveSubagent("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            provider: "anthropic",
            model: "claude-sonnet",
            thinkingLevel: "low",
            systemPrompt: "Review code carefully.",
        } as any);

        const content = readFileSync(`${state.root}/coder/subagents/reviewer.md`, "utf-8");

        expect(saved.thinkingLevel).toBe("low");
        expect(content).toContain("thinkingLevel: low");
    });

    it("rejects saving an invalid thinkingLevel", () => {
        expect(() => saveSubagent("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            thinkingLevel: "highest",
            systemPrompt: "Review code carefully.",
        } as any)).toThrow(/thinkingLevel/);
    });

    it("treats null/empty thinkingLevel as cleared and does not write the field", () => {
        const fromNull = saveSubagent("coder", {
            id: "reviewer-null",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            thinkingLevel: null,
            systemPrompt: "Review code carefully.",
        } as any);

        const fromEmpty = saveSubagent("coder", {
            id: "reviewer-empty",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            thinkingLevel: "",
            systemPrompt: "Review code carefully.",
        } as any);

        const nullContent = readFileSync(`${state.root}/coder/subagents/reviewer-null.md`, "utf-8");
        const emptyContent = readFileSync(`${state.root}/coder/subagents/reviewer-empty.md`, "utf-8");

        expect(fromNull.thinkingLevel).toBeUndefined();
        expect(fromEmpty.thinkingLevel).toBeUndefined();
        expect(nullContent).not.toContain("thinkingLevel");
        expect(emptyContent).not.toContain("thinkingLevel");
    });
});

describe("subagent extensions 白名单往返", () => {
    beforeEach(() => {
        state.root = mkdtempSync(join(tmpdir(), "seedagent-subagents-"));
    });

    afterEach(() => {
        rmSync(state.root, { recursive: true, force: true });
        state.root = "";
    });

    it("save 写入 frontmatter，load 读回并归一化（小写、去重、滤非字符串）", () => {
        saveSubagent("coder", {
            id: "reviewer",
            name: "Reviewer",
            description: "Reviews code",
            tools: { type: "inherit" },
            skills: { type: "none" },
            systemPrompt: "Review code carefully.",
            extensions: ["Code_Review", "tasklist", "code_review", 123 as any, ""],
        } as any);

        const content = readFileSync(`${state.root}/coder/subagents/reviewer.md`, "utf-8");
        expect(content).toContain("extensions: [code_review, tasklist]");

        const [subagent] = loadSubagentsForAgent("coder");
        expect(subagent.extensions).toEqual(["code_review", "tasklist"]);
    });

    it("无 extensions 字段的旧文件 → 解析为 []（基线零扩展，行为不变）", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/old.md`, `---\nid: old\nname: Old\ndescription: legacy\n---\nbody`);

        const [subagent] = loadSubagentsForAgent("coder");
        expect(subagent.extensions).toEqual([]);
    });

    it("frontmatter 内非字符串元素被过滤", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/mixed.md`, `---\nid: mixed\nname: M\ndescription: d\nextensions:\n  - TASKLIST\n  - 42\n  - true\n---\nbody`);

        const [subagent] = loadSubagentsForAgent("coder");
        expect(subagent.extensions).toEqual(["tasklist"]);
    });

    it("save 空数组不写 extensions 键（与旧文件格式兼容）", () => {
        saveSubagent("coder", {
            id: "bare",
            name: "Bare",
            description: "d",
            systemPrompt: "s",
            extensions: [],
        } as any);

        const content = readFileSync(`${state.root}/coder/subagents/bare.md`, "utf-8");
        expect(content).not.toContain("extensions");
    });

    it("YAML 标量形态的扩展 ID 加引号落盘并原样读回（数字/布尔/null 不漂移）", () => {
        saveSubagent("coder", {
            id: "scalar",
            name: "S",
            description: "d",
            systemPrompt: "s",
            extensions: ["007", "true", "1.5", "tasklist"],
        } as any);

        const content = readFileSync(`${state.root}/coder/subagents/scalar.md`, "utf-8");
        // YAML 1.2 core schema 会把不加引号的 007 解成 7、true 解成 boolean——必须引号包襄
        expect(content).toContain(`extensions: ["007", "true", "1.5", tasklist]`);

        const [subagent] = loadSubagentsForAgent("coder");
        expect(subagent.extensions).toEqual(["007", "true", "1.5", "tasklist"]);
    });
});

describe("subagent extensionsMode 往返", () => {
    beforeEach(() => {
        state.root = mkdtempSync(join(tmpdir(), "seedagent-subagents-"));
    });

    afterEach(() => {
        rmSync(state.root, { recursive: true, force: true });
        state.root = "";
    });

    it("save config 模式写 extensionsMode: config，load 读回 'config'", () => {
        saveSubagent("coder", {
            id: "follower",
            name: "Follower",
            description: "d",
            systemPrompt: "s",
            extensions: [],
            extensionsMode: "config",
        } as any);

        const content = readFileSync(`${state.root}/coder/subagents/follower.md`, "utf-8");
        expect(content).toContain("extensionsMode: config");

        const [subagent] = loadSubagentsForAgent("coder");
        expect(subagent.extensionsMode).toBe("config");
    });

    it("save custom/未传不写键（旧文件零迁移），load 读回 undefined（custom 默认）", () => {
        saveSubagent("coder", {
            id: "whitelist",
            name: "W",
            description: "d",
            systemPrompt: "s",
            extensions: ["tasklist"],
            extensionsMode: "custom",
        } as any);
        saveSubagent("coder", {
            id: "legacy",
            name: "L",
            description: "d",
            systemPrompt: "s",
            extensions: [],
        } as any);

        const whitelistContent = readFileSync(`${state.root}/coder/subagents/whitelist.md`, "utf-8");
        expect(whitelistContent).not.toContain("extensionsMode");

        const subagents = loadSubagentsForAgent("coder");
        const byId = new Map(subagents.map((s) => [s.id, s]));
        expect(byId.get("whitelist")?.extensionsMode).toBeUndefined();
        expect(byId.get("legacy")?.extensionsMode).toBeUndefined();
    });

    it("frontmatter 非法 extensionsMode 拒绝静默洗值：单文件抛错，目录扫描记 error 并跳过", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/weird.md`, `---\nid: weird\nname: Weird\ndescription: d\nextensionsMode: inherit\n---\nbody`);
        writeFileSync(`${dir}/upper.md`, `---\nid: upper\nname: Upper\ndescription: d\nextensionsMode: Config\n---\nbody`);
        writeFileSync(`${dir}/listed.md`, `---\nid: listed\nname: Listed\ndescription: d\nextensionsMode:\n  - config\n---\nbody`);

        expect(() => getSubagent("coder", "weird")).toThrow(/extensionsMode/);
        expect(() => getSubagent("coder", "upper")).toThrow(/extensionsMode/);
        expect(() => getSubagent("coder", "listed")).toThrow(/extensionsMode/);

        loggerMock.error.mockClear();
        expect(loadSubagentsForAgent("coder")).toEqual([]);
        expect(loggerMock.error).toHaveBeenCalledTimes(3);
    });

    it("save 非法 extensionsMode 直接抛错（拒绝静默归一化）", () => {
        expect(() => saveSubagent("coder", {
            id: "normalized",
            name: "N",
            description: "d",
            systemPrompt: "s",
            extensionsMode: "bogus" as any,
        } as any)).toThrow(/extensionsMode/);
    });
});

describe("F-19 严格校验与单文件故障隔离（不兼容无 id/name 旧文件、不对非法枚举静默洗值）", () => {
    beforeEach(() => {
        state.root = mkdtempSync(join(tmpdir(), "seedagent-subagents-"));
        loggerMock.error.mockClear();
    });

    afterEach(() => {
        rmSync(state.root, { recursive: true, force: true });
        state.root = "";
    });

    it("缺 id 或缺 name 的旧 .md：parseSubagentFile / getSubagent 抛明确错误，不再用文件名/id 兜底", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/no-id.md`, `---\nname: NoId\ndescription: legacy\n---\nbody`);
        writeFileSync(`${dir}/no-name.md`, `---\nid: no-name\ndescription: legacy\n---\nbody`);

        expect(() => parseSubagentFile(`${dir}/no-id.md`)).toThrow(/missing required field "id"/);
        expect(() => getSubagent("coder", "no-id")).toThrow(/missing required field "id"/);
        expect(() => parseSubagentFile(`${dir}/no-name.md`)).toThrow(/missing required field "name"/);
        expect(() => getSubagent("coder", "no-name")).toThrow(/missing required field "name"/);
    });

    it("非法 tools.type 与 skills.type：读写两路均拒绝静默洗值并抛明确错误", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/bad-tools.md`, `---\nid: bad-tools\nname: T\ndescription: d\ntools:\n  type: all\n---\nbody`);
        writeFileSync(`${dir}/bad-skills.md`, `---\nid: bad-skills\nname: S\ndescription: d\nskills:\n  type: all\n---\nbody`);

        expect(() => getSubagent("coder", "bad-tools")).toThrow(/tools\.type/);
        expect(() => getSubagent("coder", "bad-skills")).toThrow(/skills\.type/);

        expect(() => saveSubagent("coder", {
            id: "bad-tools-save",
            name: "T",
            description: "d",
            tools: { type: "all" as any },
            systemPrompt: "s",
        })).toThrow(/tools\.type/);

        expect(() => saveSubagent("coder", {
            id: "bad-skills-save",
            name: "S",
            description: "d",
            skills: { type: "all" as any },
            systemPrompt: "s",
        })).toThrow(/skills\.type/);
    });

    it("loadSubagentsForAgent 故障隔离：同目录含 1 个损坏 .md 与 1 个合法 .md 时，记 logger.error 跳过坏文件并正常返回合法子代理", () => {
        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/broken.md`, `---\nid: broken\nname: Broken\ndescription: bad\ntools:\n  type: bogus\n---\nbody`);
        writeFileSync(`${dir}/good.md`, `---\nid: good\nname: Good\ndescription: ok\ntools:\n  type: inherit\nskills:\n  type: none\n---\nbody`);

        const loaded = loadSubagentsForAgent("coder");
        expect(loaded.map((s) => s.id)).toEqual(["good"]);
        expect(loggerMock.error).toHaveBeenCalledTimes(1);
        expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining("broken.md"), "coder");
    });

    it("回归：saveSubagent 拒绝空/纯空白/非字符串 description，且 hasSubagentFile 对损坏文件仍返回 true", () => {
        for (const badDesc of ["", "   \t\n ", undefined, null, 123]) {
            expect(() => saveSubagent("coder", {
                id: "bad-desc",
                name: "BadDesc",
                description: badDesc as any,
                systemPrompt: "sys",
            })).toThrow(/description/);
        }

        const dir = `${state.root}/coder/subagents`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/broken-only.md`, `---\nid: broken-only\nname: Broken\ntools:\n  type: invalid\n---\nbody`);
        expect(hasSubagentFile("coder", "broken-only")).toBe(true);
        expect(hasSubagentFile("coder", "missing")).toBe(false);
    });
});
