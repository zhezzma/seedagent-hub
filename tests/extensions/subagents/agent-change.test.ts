/**
 * Task 1（instructions 直写重构）：纯渲染 helper 单测。
 * - buildSubagentInstructions：三段拼接（SYSTEM/技能索引/运行时段），逐字对位
 *   迁移前 subagentPreamble section 的组合语义（index.ts 待删实现）。
 * - filterSubagentSkills：none/custom/inherit 策略（迁自 index.ts，行为不变）。
 * - loadSubagentSkills：ResourceLayer 快照读取 + 抛错降级空索引（旧 section
 *   try/catch 语义的函数化）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const renderRuntimeMock = vi.hoisted(() => vi.fn((sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`));
const getSkillsMock = vi.hoisted(() => vi.fn());
const getExtensionCatalogGlobalMock = vi.hoisted(() => vi.fn(async () => []));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { rootDir: "/data", dataDir: "/data/subagents", agentDir: (id: string) => `/agents/${id}`, agentWorkspaceDir: (id: string) => `/workspace/${id}` },
        agents: {
            renderRuntime: renderRuntimeMock,
            getSkills: getSkillsMock,
            getExtensionCatalogGlobal: getExtensionCatalogGlobalMock,
            has: () => true,
            load: (id: string) => ({ id, name: id }),
        },
        models: {
            renderModelSection: (m: { provider?: string; modelId?: string }) =>
                m?.provider?.trim() && m?.modelId?.trim() ? `## 模型\n当前模型: ${m.provider.trim()}/${m.modelId.trim()}` : "",
        },
        host: {
            contracts: {
                getNoSubsessionExtensionIds: () => ["subagents", "team-chat"],
            },
        },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

import {
    buildSubagentAgentChange,
    buildSubagentInstructions,
    filterSubagentSkills,
    loadNoSubsessionExtensions,
    loadSubagentSkills,
} from "@/extensions/subagents/executor.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { SubagentConfig } from "@/extensions/subagents/subagent-config-loader.js";
type Skill = { name: string; description: string; content: string; filePath: string; sourceInfo: { source: string }; disableModelInvocation?: boolean };

function mkSkill(name: string, overrides: Partial<Skill> = {}): Skill {
    return {
        name,
        description: `${name} 技能描述`,
        content: "正文",
        filePath: `D:/skills/${name}/SKILL.md`,
        sourceInfo: { source: "project" },
        ...overrides,
    };
}

describe("buildSubagentInstructions", () => {
    it("uses the host runtime renderer without dropping additional directory context", () => {
        const shared = "## 运行时\n会话: seedagent-42\n工作区: /main\n附加目录: Project /other";
        renderRuntimeMock.mockReturnValueOnce(shared);
        const result = buildSubagentInstructions({ systemPrompt: "", skills: [], sessionId: "seedagent-42" });
        expect(result.trimEnd()).toBe(shared);
        expect(renderRuntimeMock).toHaveBeenCalledWith("seedagent-42");
    });
    it("三段齐全：SYSTEM 原文 + 技能索引块 + 运行时段（含编码会话 id）", () => {
        const text = buildSubagentInstructions({
            systemPrompt: "你是严谨的研究员。",
            skills: [mkSkill("tdd", { description: "Test-driven development" })],
            sessionId: "seedagent-42",
        });
        const parts = text.split("\n\n");
        expect(parts[0]).toBe("你是严谨的研究员。");
        expect(text).toContain("<available_skills>");
        expect(text).toContain("<name>tdd</name>");
        expect(text).toContain("Use the read tool to load a skill's file");
        expect(text).toMatch(/## 运行时\n会话: seedagent-42\n数据目录: .+/);
        // 运行时段为末段
        expect(text.trim().endsWith(parts[parts.length - 1].trim())).toBe(true);
    });

    it("systemPrompt 空且技能空：仅运行时段，无空段/无前导换行", () => {
        const text = buildSubagentInstructions({ systemPrompt: "  ", skills: [], sessionId: "seedagent-7" });
        expect(text.startsWith("## 运行时")).toBe(true);
        expect(text).not.toContain("<available_skills>");
        expect(text).toContain("会话: seedagent-7");
        expect(text).not.toMatch(/\n{3,}/);
    });

    it("disableModelInvocation 技能不入索引（formatSkillsForPrompt 原语义）", () => {
        const text = buildSubagentInstructions({
            systemPrompt: "S",
            skills: [mkSkill("hidden", { disableModelInvocation: true })],
            sessionId: "seedagent-1",
        });
        expect(text).not.toContain("<name>hidden</name>");
        expect(text).not.toContain("<available_skills>");
    });

    it("pi v1.9.1/v1.10.0：传入 model 时在末尾拼接 ## 模型 段，缺失/不完整时省略", () => {
        const withModel = buildSubagentInstructions({
            systemPrompt: "S",
            skills: [],
            sessionId: "seedagent-1",
            model: { provider: "openai", modelId: "gpt-6.2-sol" },
        });
        expect(withModel).toContain("## 模型\n当前模型: openai/gpt-6.2-sol");
        expect(withModel.endsWith("## 模型\n当前模型: openai/gpt-6.2-sol")).toBe(true);

        const incomplete = buildSubagentInstructions({
            systemPrompt: "S",
            skills: [],
            sessionId: "seedagent-1",
            model: { provider: "openai", modelId: "  " },
        });
        expect(incomplete).not.toContain("## 模型");
    });
});

describe("filterSubagentSkills", () => {
    const parent = [mkSkill("a"), mkSkill("b"), mkSkill("c")];

    it("none → 空集", () => {
        expect(filterSubagentSkills({ type: "none" }, parent)).toEqual([]);
    });

    it("custom → 父集减 disabledSkills", () => {
        expect(filterSubagentSkills({ type: "custom", disabledSkills: ["b"] }, parent).map((s) => s.name))
            .toEqual(["a", "c"]);
    });

    it("inherit → 父集原样", () => {
        expect(filterSubagentSkills({ type: "inherit" }, parent)).toEqual(parent);
    });
});

describe("loadSubagentSkills", () => {
    it("正常路径：getSkills 结果按策略过滤", async () => {
        getSkillsMock.mockResolvedValueOnce([mkSkill("x"), mkSkill("y")]);
        const skills = await loadSubagentSkills("coder", { type: "custom", disabledSkills: ["y"] });
        expect(skills.map((s) => s.name)).toEqual(["x"]);
        expect(getSkillsMock).toHaveBeenCalledWith("coder");
    });

    it("getSkills 抛错 → 降级空索引不抛（旧 section 容错语义）", async () => {
        getSkillsMock.mockRejectedValueOnce(new Error("snapshot unavailable"));
        await expect(loadSubagentSkills("coder", { type: "inherit" })).resolves.toEqual([]);
    });
});

// ─── buildSubagentAgentChange（Task 2：黑名单重构）──────────────────

const fakeTool = (name: string) => ({ name, description: name, parameters: {} }) as unknown as ToolRegistration;

function mkSubagent(overrides: Partial<SubagentConfig> = {}): SubagentConfig {
    return {
        id: "coder",
        name: "coder",
        description: "写代码",
        tools: { type: "inherit" },
        skills: { type: "inherit" },
        extensions: [],
        filePath: "",
        ...overrides,
    };
}

describe("buildSubagentAgentChange", () => {
    const installed = [
        { name: "coding-tools" },
        { name: "custom-tools" },
        { name: "subagents" },
        { name: "tasklist" },
    ];

    it("黑名单优先：白名单显式勾选 subagents 或 no-subsession 扩展仍被剥离", async () => {
        getExtensionCatalogGlobalMock.mockResolvedValueOnce([
            { id: "tasklist", tags: [] },
            { id: "team-chat", tags: ["no-subsession"] },
        ]);
        const excluded = await loadNoSubsessionExtensions();
        expect(excluded.has("subagents")).toBe(true);
        expect(excluded.has("team-chat")).toBe(true);
        expect(excluded.has("tasklist")).toBe(false);

        const change = buildSubagentAgentChange({
            subagent: mkSubagent({ extensions: ["tasklist", "subagents", "team-chat"] }),
            parentAgentTools: [fakeTool("read"), fakeTool("subagent")],
            installedExtensions: [...installed, { name: "team-chat" }],
            config: {},
            resolvedLevel: undefined,
            excludedExtensions: excluded,
        });
        expect((change.extensions as { remove: Array<{ name: string }> }).remove.map((e) => e.name))
            .toEqual(["subagents", "team-chat"]);
    });

    it("无多余可剔时无 extensions 字段；tools inherit 无 tools 字段", () => {
        const change = buildSubagentAgentChange({
            subagent: mkSubagent(),
            parentAgentTools: [fakeTool("read")],
            installedExtensions: [{ name: "coding-tools" }],
            config: {},
            resolvedLevel: undefined,
        });
        expect(change.extensions).toBeUndefined();
        expect(change.tools).toBeUndefined();
    });

    it("tools custom：仅剔 deniedTools（不再有 subagent 预剔）", () => {
        const bash = fakeTool("bash");
        const change = buildSubagentAgentChange({
            subagent: mkSubagent({ tools: { type: "custom", disabledTools: ["bash"] } }),
            parentAgentTools: [fakeTool("read"), bash],
            installedExtensions: [],
            config: {},
            resolvedLevel: undefined,
        });
        expect((change.tools as { remove: ToolRegistration[] }).remove).toEqual([bash]);
    });
});
