/**
 * member-config 安全契约单测（C-P1-12）：
 * - Spec §9.9 M-2'：目标 agent 已被删除（配置文件不存在 / ENOENT）时保留运行中竞态降级为空快照；
 * - agent 存在但配置损坏（如 disabledTools/disabledExtensions 非数组触发 agentConfigLoader.load
 *   fail-closed 抛错，或 JSON 语法损坏）时，绝不吞错清空工具与扩展黑名单，必须向外传播异常。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setTeamChatContext } from "@/extensions/team-chat/ctx.js";

const { loadMock, hasMock, configFilePathRef, resolveModelMock, classifyMock, extensionConfigRef } = vi.hoisted(() => ({
    loadMock: vi.fn(),
    hasMock: vi.fn(),
    configFilePathRef: { dir: "" },
    resolveModelMock: vi.fn(),
    classifyMock: vi.fn(),
    extensionConfigRef: { current: { deciderModel: "opencode/jev-1.13-free" } as Record<string, unknown> },
}));

vi.mock("@/extensions/team-chat/group-space.js", () => ({
    HUB_AGENT_ID: "team-chat-hub",
}));

import { decideAutoResponders } from "@/extensions/team-chat/auto-decider.js";
import {
    buildMemberInstructions,
    loadAgentBodySnapshot,
    memberConfigureChange,
    readAgentBriefPrompt,
} from "@/extensions/team-chat/member-config.js";
import { buildMemberPrompt } from "@/extensions/team-chat/member-prompt.js";
import type { GroupMemberDoc } from "@/extensions/team-chat/types.js";

beforeEach(() => {
    setTeamChatContext({
        id: "team-chat",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        config: { get: () => extensionConfigRef.current, update: vi.fn() },
        models: {
            resolveModel: (...args: unknown[]) => resolveModelMock(...args),
            directCall: vi.fn(),
        },
        agents: {
            load: (...args: unknown[]) => loadMock(...args),
            has: (...args: unknown[]) => hasMock(...args),
            list: () => [],
            getSkills: async () => [],
            getExtensionCatalogGlobal: () => [],
        },
        paths: {
            agentDir: (agentId: string) => join(configFilePathRef.dir, agentId),
            agentConfigFile: (agentId: string) => join(configFilePathRef.dir, agentId, "settings.json"),
            agentSystemMd: (agentId: string) => join(configFilePathRef.dir, agentId, "SYSTEM.md"),
            agentAgentsMd: (agentId: string) => join(configFilePathRef.dir, agentId, "AGENTS.md"),
        },
        sessions: {
            branchEntries: async () => [],
        },
        host: {
            getNoSubsessionExtensionIds: () => [],
        },
    } as unknown as ExtensionContext);
});

const INSTALLED_EXTENSIONS = [
    { name: "coding-tools" },
    { name: "custom-tools" },
    { name: "subagents" },
    { name: "music" },
    { name: "browser" },
];

const REGISTRY_TOOLS = [
    { tool: { name: "read" } },
    { tool: { name: "bash" } },
    { tool: { name: "write" } },
] as unknown as Array<{ tool: Parameters<typeof memberConfigureChange>[2][number]["tool"] }>;

function agentMember(agentId: string): GroupMemberDoc {
    return {
        key: `ag-${agentId}`,
        name: agentId,
        source: { type: "agent", agentId },
        persistent: false,
    };
}

describe("member-config（agent 引用配置安全与竞态降级）", () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), "seedagent-member-config-"));
        configFilePathRef.dir = tempDir;
        loadMock.mockReset();
        hasMock.mockReset();
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    it("正常 agent：工具黑名单与扩展黑名单正确生效", () => {
        loadMock.mockReturnValue({
            id: "coder",
            name: "Coder",
            defaultProvider: "openai",
            defaultModel: "gpt-5",
            defaultThinkingLevel: "high",
            disabledTools: ["bash"],
            disabledExtensions: ["browser"],
        });

        const change = memberConfigureChange(
            agentMember("coder"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
            { excludedExtensions: new Set(["subagents"]) },
        );

        expect(change.model).toEqual({ provider: "openai", modelId: "gpt-5" });
        expect(change.thinkingLevel).toBe("high");
        expect(change.tools).toEqual({ remove: [{ name: "bash" }] });
        expect((change.extensions as { remove: Array<{ name: string }> }).remove.map((e) => e.name).sort())
            .toEqual(["browser", "subagents"]);

        const snap = loadAgentBodySnapshot("coder");
        expect(snap.disabledTools).toEqual(["bash"]);
        expect(snap.disabledExtensions).toEqual(["browser"]);
    });

    it("agent 已被删除（Agent config not found）：保留 Spec §9.9 M-2' 竞态降级为空快照", () => {
        hasMock.mockReturnValue(false);
        loadMock.mockImplementation((agentId: string) => {
            throw new Error(`Agent config not found: /tmp/agents/${agentId}/settings.json`);
        });

        const change = memberConfigureChange(
            agentMember("deleted-agent"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            { provider: "p0", model: "m0" },
            "P",
            { excludedExtensions: new Set(["subagents"]) },
        );
        expect(change.model).toEqual({ provider: "p0", modelId: "m0" });
        expect(change.tools).toBeUndefined();
        expect(change.extensions).toEqual({ remove: [{ name: "subagents" }] });

        expect(loadAgentBodySnapshot("deleted-agent")).toEqual({
            systemPrompt: "",
            disabledTools: [],
            disabledExtensions: [],
        });
    });

    it("agent 已被删除（读盘瞬间 ENOENT 竞态）：同样安全降级为空快照", () => {
        hasMock.mockReturnValue(false);
        loadMock.mockImplementation(() => {
            const err = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
            throw err;
        });

        expect(() => memberConfigureChange(
            agentMember("raced-agent"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
        )).not.toThrow();
        expect(loadAgentBodySnapshot("raced-agent")).toEqual({
            systemPrompt: "",
            disabledTools: [],
            disabledExtensions: [],
        });
    });

    it("agent 存在但 disabledTools 非法抛错 → 绝不吞错清零黑名单，必须向外抛错", () => {
        hasMock.mockReturnValue(true);
        const corruptionErr = new Error('Invalid agent config "disabledTools" for coder: expected string[], got string');
        loadMock.mockImplementation(() => {
            throw corruptionErr;
        });

        expect(() => memberConfigureChange(
            agentMember("coder"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
            { authoritative: true },
        )).toThrow(corruptionErr);

        expect(() => loadAgentBodySnapshot("coder")).toThrow(corruptionErr);
    });

    it("agent 存在但 disabledExtensions 非法或 JSON 损坏 → 绝不吞错放行，必须向外抛错", () => {
        const invalidExtErr = new Error('Invalid agent config "disabledExtensions" for coder: expected string[], got null');
        loadMock.mockImplementation(() => {
            throw invalidExtErr;
        });
        expect(() => memberConfigureChange(
            agentMember("coder"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
        )).toThrow(invalidExtErr);
        expect(() => loadAgentBodySnapshot("coder")).toThrow(invalidExtErr);

        const syntaxErr = new SyntaxError("Unexpected token } in JSON at position 10");
        loadMock.mockImplementation(() => {
            throw syntaxErr;
        });
        expect(() => memberConfigureChange(
            agentMember("coder"),
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
        )).toThrow(syntaxErr);
        expect(() => loadAgentBodySnapshot("coder")).toThrow(syntaxErr);
    });

    it("P1-4：群内存在配置损坏成员时，健康成员的 buildMemberPrompt 与 decideAutoResponders 仍正常成功，但直接调度损坏成员本人仍 fail-closed 抛错", async () => {
        const healthyDir = join(tempDir, "healthy-agent");
        mkdirSync(healthyDir, { recursive: true });
        writeFileSync(join(healthyDir, "SYSTEM.md"), "负责后端接口开发", "utf-8");

        const brokenDir = join(tempDir, "broken-agent");
        mkdirSync(brokenDir, { recursive: true });
        writeFileSync(join(brokenDir, "SYSTEM.md"), "负责安全审计", "utf-8");

        loadMock.mockImplementation((id: string) => {
            if (id === "broken-agent") throw new Error('Invalid agent config "disabledTools"');
            return { id, name: "Healthy" };
        });
        hasMock.mockImplementation((id: string) => id === "healthy-agent");

        const healthyMember = agentMember("healthy-agent");
        const brokenMember = agentMember("broken-agent");
        const members = [healthyMember, brokenMember];

        // 2. readAgentBriefPrompt 仅读 SYSTEM.md/AGENTS.md，不触碰损坏的 settings.json
        expect(readAgentBriefPrompt("broken-agent")).toBe("负责安全审计");
        expect(readAgentBriefPrompt("missing-agent")).toBe("");

        // 3. 健康成员的 buildMemberPrompt 正常构造（名册可展示损坏成员简介，不连坐抛错）
        const prompt = await buildMemberPrompt(
            {
                shellConversationId: 1,
                speakerName: "主人",
                message: "帮忙实现接口",
                picks: [healthyMember.key],
                relayDepth: 0,
                answered: [],
            },
            { bulletin: "", members },
            healthyMember,
            [],
        );
        expect(prompt).toContain("@broken-agent（agent broken-agent：负责安全审计）");
        expect(prompt).toContain("帮忙实现接口");

        // 4. auto 智能路由决选（decideAutoResponders）遍历全员简介时不被损坏成员连坐瘫痪
        classifyMock.mockResolvedValue({
            answers: {
                pick: {
                    type: "choice",
                    choice: healthyMember.key,
                    probabilities: { [healthyMember.key]: 0.92 },
                    confidence: 0.92,
                },
            },
            stopReason: "stop",
        });
        resolveModelMock.mockResolvedValue({
            type: "classifier",
            model: { type: "classifier", provider: "opencode", id: "jev-1.13-free" },
            models: { classify: classifyMock },
        });

        await expect(decideAutoResponders("帮忙实现接口", "主人", members)).resolves.toEqual([healthyMember.key]);
        expect(classifyMock).toHaveBeenCalledTimes(1);

        // 5. 直接调度损坏成员本人仍严格 fail-closed 抛错（memberConfigureChange & buildMemberInstructions）
        expect(() => memberConfigureChange(
            brokenMember,
            INSTALLED_EXTENSIONS,
            REGISTRY_TOOLS,
            {},
            "P",
        )).toThrow(/Invalid agent config "disabledTools"/);
        await expect(buildMemberInstructions(brokenMember)).rejects.toThrow(/Invalid agent config "disabledTools"/);
    });
});
