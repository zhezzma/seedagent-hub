/**
 * 群成员配置装配（v7.4.3 从 turn-task.ts 拆出——任务状态机与「成员配置装配」
 * 是两个变更轴：前者随调度语义变，后者随配置源语义变（v7.4 配置源统一只动了
 * 后者，却曾在任务文件深处手术））。
 *
 * 内容：memberConfigureChange（configure 变更计算）+ loadAgentBodySnapshot
 * （agent 引用成员本体快照）+ loadMemberSkills/buildMemberInstructions（人格
 * 与技能索引装配）。回退链权威=hub agent AgentConfig（v7.4 统一配置源）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { CORE_RUNTIME_EXTENSION_NAMES, getTeamChatContext, isAgentConfigNotFoundError } from "./ctx.js";
import { HUB_AGENT_ID } from "./group-space.js";
import type { GroupMemberDoc } from "./types.js";
import type { AgentChange, ToolRegistration } from "@earendil-works/pi-durable";

interface Skill {
    name: string;
    description: string;
    filePath: string;
    content: string;
    disableModelInvocation?: boolean;
    [key: string]: unknown;
}

function escapeXml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function formatSkillsForPrompt(skills: Skill[]): string {
    const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
    if (visibleSkills.length === 0) return "";
    const lines = [
        "\n\nThe following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
        "",
        "<available_skills>",
    ];
    for (const skill of visibleSkills) {
        lines.push("  <skill>");
        lines.push(`    <name>${escapeXml(skill.name)}</name>`);
        lines.push(`    <description>${escapeXml(skill.description)}</description>`);
        lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
        lines.push("  </skill>");
    }
    lines.push("</available_skills>");
    return lines.join("\n");
}

type ExtendedAgentConfig = {
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
    disabledTools?: string[];
    disabledExtensions?: string[];
    [key: string]: unknown;
};

/**
 * 读取 agent 引用成员的本体 AgentConfig：
 * - 正常存在：返回 config；
 * - 目标 agent 已被删除（Spec §9.9 M-2' 运行中竞态降级）：仅当 load() 抛出明确缺失错误
 *   （Agent config not found / ENOENT）时返回 undefined，交由调用方按空快照降级；
 * - 目标 agent 仍存在但配置损坏（如 JSON 语法错误或 disabledTools/disabledExtensions 非法
 *   触发 agentConfigLoader.load() fail-closed 抛错，或其他读取异常）：绝不吞错清空工具与
 *   扩展黑名单，直接向上传播异常中止该成员本回合执行。
 */
function loadAgentConfigIfPresent(agentId: string): ExtendedAgentConfig | undefined {
    try {
        return getTeamChatContext().agents.load(agentId) as ExtendedAgentConfig;
    } catch (error) {
        if (isAgentConfigNotFoundError(error)) {
            return undefined;
        }
        throw error;
    }
}

/** inline 成员的 configure 面（子代理级）：instructions=人格+技能索引；模型/思考
 *  逐项「成员显式覆盖 → hub agent 配置（v7.4 统一配置源）」；工具黑名单
 *  tools.remove；扩展白名单裁剪（undefined=继承全部仅剔 subagents 防嵌套，
 *  显式数组=基线 coding-tools+custom-tools+白名单，subagents 恒剔）。
 *  ⚠ extensions.remove 必须是 {name} 对象数组（pi-durable AgentChange 契约，
 *  executor.ts buildSubagentAgentChange 同款——字符串数组 .name=undefined 落盘
 *  脏值且静默剔不掉，第 1 轮审核 P1-1）：从群库 registry 的 installed 列表里
 *  按 name 取对象；registry 未开（异常降级）则不剔并留痕。
 *
 *  两种下发模式（v7.4.3 收参：回退链终点从 defaults 内部推导，不再双参数
 *  各传一份同源 hubBody）：
 *  - 缺省（创建路径）：条件展开——未解析到的字段省略，新 child 继承壳基线；
 *  - authoritative（持续会话成员复用路径）：model/thinking/tools/extensions 整包
 *    下发（applyChange 的 set(undefined) 是 no-op，条件展开会让「成员清空/
 *    切回默认」在复用会话上永不生效，首回合值永久定格）。model/thinking 终点
 *    =defaults 折算（hub 配置有成对值→下发该值；缺→显式 null 清除残留）。 */
export function memberConfigureChange(
    member: GroupMemberDoc,
    installedExtensions: ReadonlyArray<{ name: string }>,
    registryTools: ReadonlyArray<{ tool: ToolRegistration }>,
    defaults: { provider?: string; model?: string; thinkingLevel?: string },
    instructions: string,
    options?: { authoritative?: boolean; excludedExtensions?: ReadonlySet<string> },
): AgentChange {
    // 配置源：inline=doc 成员配置；agent 引用=本体 AgentConfig（后台子代理化）。
    // 统一折算到 {模型三件，工具黑名单，扩展白名单（undefined=继承仅剔 subagents）}
    const body = (() => {
        if (member.source.type === "inline") {
            return {
                provider: member.source.provider,
                model: member.source.model,
                thinkingLevel: member.source.thinkingLevel,
                disabledTools: member.source.disabledTools ?? [],
                // 显式数组（含空）=白名单语义；undefined=继承全部仅剔 subagents
                extensionsWhitelist: member.source.extensions,
            };
        }
        const config = loadAgentConfigIfPresent(member.source.agentId);
        const disabledExtensions = config?.disabledExtensions ?? [];
        return {
            provider: config?.defaultProvider?.trim() || undefined,
            model: config?.defaultModel?.trim() || undefined,
            thinkingLevel: config?.defaultThinkingLevel?.trim() || undefined,
            disabledTools: config?.disabledTools ?? [],
            // 本体的 disabledExtensions 黑名单折算白名单：继承面−黑名单（空黑名单
            // →undefined 保持继承语义）；subagents 恒剔在下方 keep/exclude 统一处理
            extensionsWhitelist: disabledExtensions.length > 0
                ? installedExtensions
                    .map((e) => e.name)
                    .filter((name) => !disabledExtensions.includes(name))
                : undefined,
        };
    })();
    // 成对回退：成员显式 provider+model 必须成对才覆盖 defaults，避免半对值与 defaults 拼出跨 provider 错配模型
    const bodyProvider = body.provider?.trim();
    const bodyModel = body.model?.trim();
    const defaultProvider = defaults.provider?.trim();
    const defaultModel = defaults.model?.trim();
    const hasBodyPair = Boolean(bodyProvider && bodyModel);
    const hasDefaultPair = Boolean(defaultProvider && defaultModel);
    const provider = hasBodyPair ? bodyProvider : (hasDefaultPair ? defaultProvider : undefined);
    const model = hasBodyPair ? bodyModel : (hasDefaultPair ? defaultModel : undefined);
    const thinking = body.thinkingLevel?.trim() || defaults.thinkingLevel?.trim() || undefined;
    // 工具黑名单：全集−排除（需具体工具对象，名字来自 registry.tools()）
    const denied = new Set(body.disabledTools);
    const removeTools = registryTools
        .filter((entry) => denied.has(entry.tool.name))
        .map((entry) => entry.tool);
    const whitelist = body.extensionsWhitelist;
    // 基线恒含 coding-tools/custom-tools（成员要能干活）——刻意设计：即使 agent
    // 引用成员本体 AgentConfig 的 disabledExtensions 含这两者，进群也被加回
    const keep = new Set([...CORE_RUNTIME_EXTENSION_NAMES, ...(whitelist ?? [])]);
    const excluded = options?.excludedExtensions ?? new Set<string>();
    const removeExtensions = whitelist === undefined
        ? installedExtensions.filter((e) => excluded.has(e.name))
        : installedExtensions.filter((e) => excluded.has(e.name) || !keep.has(e.name));
    if (options?.authoritative) {
        const terminalModel = hasDefaultPair
            ? { provider: defaultProvider!, modelId: defaultModel! }
            : null;
        const terminalThinking = defaults.thinkingLevel?.trim() || null;
        return {
            instructions,
            model: provider !== undefined && model !== undefined
                ? { provider, modelId: model }
                : terminalModel,
            thinkingLevel: thinking !== undefined
                ? (thinking as ModelThinkingLevel)
                : (terminalThinking !== null ? (terminalThinking as ModelThinkingLevel) : null),
            tools: { remove: removeTools },
            extensions: { remove: removeExtensions },
        };
    }
    return {
        instructions,
        ...(provider && model ? { model: { provider, modelId: model } } : {}),
        ...(thinking ? { thinkingLevel: thinking as ModelThinkingLevel } : {}),
        ...(removeTools.length > 0 ? { tools: { remove: removeTools } } : {}),
        ...(removeExtensions.length > 0 ? { extensions: { remove: removeExtensions } } : {}),
    };
}

/** 技能快照（inline 成员读 hub 技能目录；agent 引用成员优先读其本体技能目录，空或失败回落 hub）。 */
export async function loadMemberSkills(agentId: string = HUB_AGENT_ID): Promise<Skill[]> {
    try {
        const skills = await getTeamChatContext().agents.getSkills(agentId);
        if (skills.length > 0 || agentId === HUB_AGENT_ID) return skills;
    } catch (error) {
        getTeamChatContext().log.warn(`[team-chat] skills unavailable for ${agentId}, degrade: ${error instanceof Error ? error.message : String(error)}`, agentId);
    }
    if (agentId !== HUB_AGENT_ID) {
        try {
            return await getTeamChatContext().agents.getSkills(HUB_AGENT_ID);
        } catch (error) {
            getTeamChatContext().log.warn(`[team-chat] hub skills unavailable, degrade to empty: ${error instanceof Error ? error.message : String(error)}`, HUB_AGENT_ID);
        }
    }
    return [];
}

/**
 * 只读读取 agent 的人格摘要原文（SYSTEM.md + 可选 AGENTS.md），不加载 settings.json：
 * 供群名册简介（memberBrief / deciderMemberBrief）使用，确保单个成员的 settings.json
 * 损坏不会在遍历全员简介时连坐瘫痪同群全部健康成员或破坏 auto 智能路由。
 * 文件缺失/不可读时容错返回空串。
 */
export function readAgentBriefPrompt(agentId: string): string {
    const agentDir = getTeamChatContext().paths.agentDir(agentId);
    let systemMd = "";
    try {
        systemMd = readFileSync(join(agentDir, "SYSTEM.md"), "utf-8").trim();
    } catch {
        // SYSTEM.md 缺失/不可读：人格空串降级
    }
    let agentsMd = "";
    if (agentId !== HUB_AGENT_ID) {
        try {
            agentsMd = readFileSync(join(agentDir, "AGENTS.md"), "utf-8").trim();
        } catch {
            // AGENTS.md 可选，缺失忽略
        }
    }
    return [systemMd, agentsMd].filter(Boolean).join("\n\n");
}

/** agent 引用成员的本体配置快照（后台子代理化后的人格/模型源）：读其
 *  SYSTEM.md（人格）+ AGENTS.md（工作指南，可选）+ AgentConfig（缺省模型/思考/工具与扩展黑名单）。
 *  目标 agent 已被删除（配置文件不存在）→ 空快照降级（人格空串、全缺省，Spec §9.9 M-2'
 *  运行中删除竞态容错）；配置损坏/黑名单非法 → 直接向外抛错，绝不吞错清零黑名单。 */
export interface AgentBodySnapshot {
    systemPrompt: string;
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    disabledTools: string[];
    disabledExtensions: string[];
}
export function loadAgentBodySnapshot(agentId: string): AgentBodySnapshot {
    const empty: AgentBodySnapshot = { systemPrompt: "", disabledTools: [], disabledExtensions: [] };
    const config = loadAgentConfigIfPresent(agentId);
    if (!config) return empty;
    const systemPrompt = readAgentBriefPrompt(agentId);
    return {
        systemPrompt,
        provider: config.defaultProvider?.trim() || undefined,
        model: config.defaultModel?.trim() || undefined,
        thinkingLevel: config.defaultThinkingLevel?.trim() || undefined,
        disabledTools: config.disabledTools ?? [],
        disabledExtensions: config.disabledExtensions ?? [],
    };
}

/** 成员 instructions：人格 + 可见技能索引（inline 读 hub 目录；agent 引用优先读本体技能目录）。 */
export async function buildMemberInstructions(member: GroupMemberDoc): Promise<string> {
    const base = member.source.type === "inline"
        ? member.source.systemPrompt
        : loadAgentBodySnapshot(member.source.agentId).systemPrompt;
    const policy = member.source.type === "inline" ? member.source.skills : undefined;
    if (policy?.type === "none") return base;
    const skillOwner = member.source.type === "agent" ? member.source.agentId : HUB_AGENT_ID;
    const skills = await loadMemberSkills(skillOwner);
    const visible = policy?.type === "custom"
        ? skills.filter((s) => !(policy.disabledSkills ?? []).includes(s.name))
        : skills;
    const block = formatSkillsForPrompt(visible);
    return block ? `${base}${block}` : base;
}
