/**
 * SubagentConfigLoader — 子代理配置的加载/保存/删除
 *
 * 每个 agent 的子代理定义存储在 data/agents/{agentId}/subagents/*.md 中，
 * 采用 YAML frontmatter 格式（与原版 pi-mono 兼容）。
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { ALL_THINKING_LEVELS } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { parseFrontmatter } from "./frontmatter.js";
import { getSubagentContext, normalizeExtensionId } from "./ctx.js";

// ALL_THINKING_LEVELS imported from @seedagent/sdk

// ─── Types ────────────────────────────────────────────────────────


/** 读取 frontmatter 时使用的宽松校验：非法值记日后降级为 undefined（允许加载旧文件）。
 *  同时被 executor 复用于 parentSession.thinkingLevel 与 subagent.thinkingLevel 入口检查，
 *  避免手改 / 上游枚举收窄后非法值直接穿透到 createAgentSession。 */
export function normalizeThinkingLevel(value: unknown, subagentName: string): string | undefined {
    if (typeof value !== "string" || value.trim() === "") return undefined;
    const level = value.trim();
    if ((ALL_THINKING_LEVELS as readonly string[]).includes(level)) return level;
    getSubagentContext().log.warn(`Subagent ${subagentName} has invalid thinkingLevel "${level}", ignoring (valid: ${ALL_THINKING_LEVELS.join("/")})`);
    return undefined;
}

/** 保存/API 入口使用的严格校验：undefined/null/空串 -> undefined；非法字符串抛错 */
export function coerceThinkingLevelInput(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
        throw new Error(`Invalid thinkingLevel: expected string, got ${typeof value}`);
    }
    const level = value.trim();
    if (level === "") return undefined;
    if ((ALL_THINKING_LEVELS as readonly string[]).includes(level)) return level;
    throw new Error(`Invalid thinkingLevel "${level}". Valid: ${ALL_THINKING_LEVELS.join("/")}`);
}


export interface SubagentToolsConfig {
    type: "inherit" | "custom";
    /** 当 type 为 'custom' 时生效，在原预设基础上排除掉的特定工具（与 AgentConfig.disabledTools 统一命名） */
    disabledTools?: string[];
}

export interface SubagentSkillsConfig {
    type: "inherit" | "custom" | "none";
    /** 当 type 为 'custom' 时生效，指定禁用的技能列表 */
    disabledSkills?: string[];
}

export interface SubagentConfig {
    /** Subagent 唯一标识符（文件名去掉 .md 后缀，用作 key） */
    id: string;
    /** Subagent 显示名称 */
    name: string;
    /** 描述信息 */
    description: string;
    /** 工具配置 */
    tools: SubagentToolsConfig;
    /** 技能配置 */
    skills?: SubagentSkillsConfig;
    /** 使用的提供商（空 = 继承父 agent 的提供商） */
    provider?: string;
    /** 使用的模型（空 = 继承父 agent 的模型） */
    model?: string;
    /** 思考程度（空 = 按 父 session → 父 agent → 系统默认 顺序回退） */
    thinkingLevel?: string;
    /** 挂载扩展白名单（归一化小写扩展 ID）。白名单语义：基线零扩展，列出的扩展才挂载；
     *  与 tools/skills 的黑名单语义（全集−排除项）不同，不共用 inherit/custom 开关。 */
    extensions: string[];
    /** 扩展白名单的数据来源：undefined/'custom' = 按自身 extensions 白名单（旧文件缺省，
     *  行为不变）；'config' = 运行时动态读取全局默认集（extension-mounts 的
     *  defaultExtensions，与动态子代理同源），自身 extensions 字段忽略仅保留。 */
    extensionsMode?: "custom" | "config";
    /** 系统提示词 */
    systemPrompt: string;
    /** 磁盘路径 */
    filePath: string;
}

export interface SubagentCreateInput {
    /** 唯一标识符（用作文件名和 key） */
    id: string;
    /** 显示名称 */
    name: string;
    description: string;
    tools?: SubagentToolsConfig;
    skills?: SubagentSkillsConfig;
    provider?: string;
    model?: string;
    /** 思考程度；传 null/空串表示清空（降级为继承父 agent）。 */
    thinkingLevel?: string | null;
    /** 挂载扩展白名单；未传/空 = 基线零扩展。 */
    extensions?: string[];
    /** 扩展白名单数据来源；非法值由 saveSubagent 归一化为 undefined（custom）。 */
    extensionsMode?: "custom" | "config";
    systemPrompt: string;
}

/** 扩展 ID 白名单归一化：滤非字符串 → normalizeExtensionId → 去重保序、滤空。
 *  磁盘文件可能被手改、API 入参可能来自任意客户端，一律容错降级而非抛错。 */
export function normalizeExtensionIdList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value
        .filter((item): item is string => typeof item === "string")
        .map(normalizeExtensionId)
        .filter(Boolean))];
}

// ─── Helpers ──────────────────────────────────────────────────────

/** 将 id 中的特殊字符替换为下划线，确保文件名安全 */
export function sanitizeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** 转义 YAML 值（包含特殊字符时用双引号包裹） */
function yamlValue(val: string): string {
    // YAML 1.2 core schema 会把不加引号的纯数字/浮点/布尔/null 标量解析成非字符串
    // （实测：007→7、true→boolean、null→null；yes/no 不受影响），导致往返后类型漂移
    // 被静默过滤——此类形态一律加引号强制为字符串
    if (/^(?:true|false|null|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/i.test(val)
        || /[:#"'\[\]{}|>&*!%@`,?\\\n]/.test(val) || val.trim() !== val) {
        return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return val;
}

/** 将 SubagentConfig 序列化为 YAML frontmatter + body 的 markdown 文件内容 */
function serializeToMd(input: SubagentCreateInput): string {
    const frontmatter: string[] = ["---"];
    frontmatter.push(`id: ${yamlValue(input.id)}`);
    frontmatter.push(`name: ${yamlValue(input.name)}`);
    frontmatter.push(`description: ${yamlValue(input.description)}`);

    // 序列化 Tools 对象
    if (input.tools) {
        frontmatter.push(`tools:`);
        frontmatter.push(`  type: ${input.tools.type || "inherit"}`);
        if (input.tools.disabledTools && input.tools.disabledTools.length > 0) {
            frontmatter.push(`  disabledTools: [${input.tools.disabledTools.map(t => yamlValue(t)).join(", ")}]`);
        }
    } else {
        frontmatter.push(`tools:`);
        frontmatter.push(`  type: inherit`);
    }

    // 序列化 Skills 对象
    if (input.skills) {
        frontmatter.push(`skills:`);
        frontmatter.push(`  type: ${input.skills.type || "none"}`);
        if (input.skills.disabledSkills && input.skills.disabledSkills.length > 0) {
            frontmatter.push(`  disabledSkills: [${input.skills.disabledSkills.map(t => yamlValue(t)).join(", ")}]`);
        }
    } else {
        frontmatter.push(`skills:`);
        frontmatter.push(`  type: none`);
    }

    if (input.provider && input.provider.trim()) {
        frontmatter.push(`provider: ${yamlValue(input.provider)}`);
    }
    if (input.model && input.model.trim()) {
        frontmatter.push(`model: ${yamlValue(input.model)}`);
    }
    if (input.thinkingLevel && input.thinkingLevel.trim()) {
        // 此处 thinkingLevel 已被 saveSubagent 中的 coerceThinkingLevelInput 过滤。
        frontmatter.push(`thinkingLevel: ${yamlValue(input.thinkingLevel)}`);
    }
    // extensions 白名单：空数组不写键（基线零扩展，与旧文件格式兼容）
    if (input.extensions && input.extensions.length > 0) {
        frontmatter.push(`extensions: [${input.extensions.map((e) => yamlValue(e)).join(", ")}]`);
    }
    // extensionsMode：仅 config 写键（custom 是缺省语义，不写键保持旧文件格式）
    if (input.extensionsMode === "config") {
        frontmatter.push(`extensionsMode: config`);
    }
    frontmatter.push("---");
    frontmatter.push("");
    frontmatter.push(input.systemPrompt);
    frontmatter.push("");
    return frontmatter.join("\n");
}

/** 严格校验 tools 配置：未提供时缺省 inherit；显式提供时拒绝非法 type 静默洗值。 */
function validateToolsConfig(value: unknown, context: string): SubagentToolsConfig {
    if (value === undefined) return { type: "inherit" };
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`${context}: invalid tools config (expected object)`);
    }
    const raw = value as { type?: unknown; disabledTools?: unknown };
    if (raw.type !== "inherit" && raw.type !== "custom") {
        throw new Error(`${context}: invalid tools.type "${String(raw.type)}" (valid: inherit/custom)`);
    }
    if (raw.disabledTools !== undefined && !Array.isArray(raw.disabledTools)) {
        throw new Error(`${context}: invalid tools.disabledTools (expected array)`);
    }
    return {
        type: raw.type,
        disabledTools: Array.isArray(raw.disabledTools) ? raw.disabledTools.map(String) : [],
    };
}

/** 严格校验 skills 配置：未提供时缺省 none；显式提供时拒绝非法 type 静默洗值。 */
function validateSkillsConfig(value: unknown, context: string): SubagentSkillsConfig {
    if (value === undefined) return { type: "none" };
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`${context}: invalid skills config (expected object)`);
    }
    const raw = value as { type?: unknown; disabledSkills?: unknown };
    if (raw.type !== "inherit" && raw.type !== "custom" && raw.type !== "none") {
        throw new Error(`${context}: invalid skills.type "${String(raw.type)}" (valid: inherit/custom/none)`);
    }
    if (raw.disabledSkills !== undefined && !Array.isArray(raw.disabledSkills)) {
        throw new Error(`${context}: invalid skills.disabledSkills (expected array)`);
    }
    return {
        type: raw.type,
        disabledSkills: Array.isArray(raw.disabledSkills) ? raw.disabledSkills.map(String) : [],
    };
}

/** 严格校验 extensionsMode：undefined/null/空串/'custom' 视为缺省 custom（返回 undefined），
 *  'config' 返回 'config'；任何其它非法值直接抛错，拒绝静默洗值。 */
function validateExtensionsMode(value: unknown, context: string): "config" | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
        throw new Error(`${context}: invalid extensionsMode (expected "custom" or "config", got ${Array.isArray(value) ? "array" : typeof value})`);
    }
    const mode = value.trim();
    if (mode === "" || mode === "custom") return undefined;
    if (mode === "config") return "config";
    throw new Error(`${context}: invalid extensionsMode "${mode}" (valid: custom/config)`);
}

/** 解析单个 .md 文件为 SubagentConfig（严格校验：不兼容无 id/name 旧文件，不对非法枚举静默洗值，失败直接抛错）。 */
export function parseSubagentFile(filePath: string): SubagentConfig {
    let frontmatter: Record<string, any>;
    let body: string;
    try {
        ({ frontmatter, body } = parseFrontmatter<Record<string, any>>(readFileSync(filePath, "utf-8")));
    } catch (err) {
        throw new Error(`Invalid subagent markdown "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
    }

    const ctx = `Subagent config "${filePath}"`;
    const rawId = frontmatter.id === undefined || frontmatter.id === null ? "" : String(frontmatter.id).trim();
    if (!rawId) {
        throw new Error(`${ctx}: missing required field "id"`);
    }
    const rawName = frontmatter.name === undefined || frontmatter.name === null ? "" : String(frontmatter.name).trim();
    if (!rawName) {
        throw new Error(`${ctx}: missing required field "name"`);
    }
    const rawDesc = frontmatter.description === undefined || frontmatter.description === null ? "" : String(frontmatter.description).trim();
    if (!rawDesc) {
        throw new Error(`${ctx}: missing required field "description"`);
    }

    const parsedTools = validateToolsConfig(frontmatter.tools, ctx);
    const parsedSkills = validateSkillsConfig(frontmatter.skills, ctx);
    const thinkingLevel = coerceThinkingLevelInput(frontmatter.thinkingLevel);
    const extensionsMode = validateExtensionsMode(frontmatter.extensionsMode, ctx);

    return {
        id: rawId,
        name: rawName,
        description: rawDesc,
        tools: parsedTools,
        skills: parsedSkills,
        provider: frontmatter.provider,
        model: frontmatter.model,
        thinkingLevel,
        extensions: normalizeExtensionIdList(frontmatter.extensions),
        extensionsMode,
        systemPrompt: body,
        filePath,
    };
}

// ─── Public API ───────────────────────────────────────────────────

/** 每个 agent 的子代理定义目录（data/agents/{agentId}/subagents）。
 *  本扩展私有路径：不进中央 paths.ts，目录在首次保存时懒创建。 */
function agentSubagentsDir(agentId: string): string {
    return join(getSubagentContext().paths.agentDir(agentId), "subagents");
}

interface SubagentCacheEntry {
    fingerprint: string;
    configs: SubagentConfig[];
}

const subagentCacheByDir = new Map<string, SubagentCacheEntry>();

/** 主动使指定 agent（或全部）的子代理配置缓存失效。 */
export function invalidateSubagentCache(agentId?: string): void {
    if (agentId === undefined) {
        subagentCacheByDir.clear();
        return;
    }
    subagentCacheByDir.delete(agentSubagentsDir(agentId));
}

/**
 * 加载指定 agent 的所有子代理配置（按目录 + .md 文件 mtimeMs/size 指纹缓存，未变化时零 readFileSync/YAML 解析）。
 * 单文件故障隔离边界：某个手编 .md 缺必填字段或枚举非法时，记 getSubagentContext().log.error 并跳过该文件
 * （拒绝静默洗值进运行态，同时避免 1 个坏文件拖垮整个 Agent 的每次 subagent-catalog 普通对话）。
 */
export function loadSubagentsForAgent(agentId: string): SubagentConfig[] {
    const dir = agentSubagentsDir(agentId);
    if (!existsSync(dir)) {
        subagentCacheByDir.delete(dir);
        return [];
    }

    let entries: Dirent[];
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        subagentCacheByDir.delete(dir);
        return [];
    }

    const mdFiles: Array<{ name: string; filePath: string; statKey: string }> = [];
    for (const entry of entries) {
        if (!entry.name.endsWith(".md")) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const filePath = join(dir, entry.name);
        try {
            const st = statSync(filePath);
            mdFiles.push({ name: entry.name, filePath, statKey: `${entry.name}:${st.mtimeMs}:${st.size}` });
        } catch {
            mdFiles.push({ name: entry.name, filePath, statKey: `${entry.name}:err` });
        }
    }
    mdFiles.sort((a, b) => a.name.localeCompare(b.name));
    const fingerprint = mdFiles.map((f) => f.statKey).join("|");

    const cached = subagentCacheByDir.get(dir);
    if (cached && cached.fingerprint === fingerprint) {
        return [...cached.configs];
    }

    const subagents: SubagentConfig[] = [];
    for (const file of mdFiles) {
        try {
            subagents.push(parseSubagentFile(file.filePath));
        } catch (err) {
            getSubagentContext().log.error(
                `Skipping invalid subagent config "${file.filePath}": ${err instanceof Error ? err.message : String(err)}`,
                agentId,
            );
        }
    }

    subagentCacheByDir.set(dir, { fingerprint, configs: subagents });
    return [...subagents];
}

/**
 * 检查指定子代理配置文件是否存在（仅判断磁盘文件存在性，不解析内容），
 * 避免 POST / PUT 改名查重遇到同名坏文件时抛错误折成 400 或泄露内部文件路径。
 */
export function hasSubagentFile(agentId: string, id: string): boolean {
    const safeId = sanitizeId(id);
    const filePath = join(agentSubagentsDir(agentId), `${safeId}.md`);
    return existsSync(filePath);
}

/**
 * 读取单个子代理配置（通过 id 查找）。
 * 文件不存在返回 null；文件存在但配置非法/损坏时直接抛错（不做静默洗值或伪装不存在）。
 */
export function getSubagent(agentId: string, id: string): SubagentConfig | null {
    const safeId = sanitizeId(id);
    const filePath = join(agentSubagentsDir(agentId), `${safeId}.md`);
    if (!existsSync(filePath)) return null;
    return parseSubagentFile(filePath);
}

/**
 * 创建或更新子代理配置（写入 .md 文件，文件名使用 id）
 */
export function saveSubagent(agentId: string, input: SubagentCreateInput): SubagentConfig {
    if (typeof input.id !== "string" || input.id.trim() === "") {
        throw new Error('Subagent "id" is required');
    }
    // id 必须通过 sanitizeId 往返不变（否则「a b」与「a_b」共享同一存储槽：
    // PUT 改名场景按未归一化 id 删旧文件会删掉刚写的新文件，静默自毁）。
    // 在写入口 fail-loud，路由层 catch 回 400；客户端表单本就限制同字符集。
    if (input.id !== sanitizeId(input.id)) {
        throw new Error(`子代理 id 只能包含字母、数字、下划线与连字符（收到 "${input.id}"）`);
    }
    if (typeof input.name !== "string" || input.name.trim() === "") {
        throw new Error('Subagent "name" is required');
    }
    if (typeof input.description !== "string" || input.description.trim() === "") {
        throw new Error('Subagent "description" is required');
    }
    const ctx = `Subagent "${input.id}"`;
    // 严格校验枚举字段：非法值直接抛错（路由层 catch 返回 400），绝不静默洗值
    const normalizedThinkingLevel = coerceThinkingLevelInput(input.thinkingLevel);
    const validatedTools = validateToolsConfig(input.tools, ctx);
    const validatedSkills = validateSkillsConfig(input.skills, ctx);
    const extensionsMode = validateExtensionsMode(input.extensionsMode, ctx);
    // extensions 白名单在序列化前归一化（serializeToMd 只处理字符串元素）
    const extensions = normalizeExtensionIdList(input.extensions);
    const safeInput: SubagentCreateInput = {
        ...input,
        tools: validatedTools,
        skills: validatedSkills,
        thinkingLevel: normalizedThinkingLevel,
        extensions,
        extensionsMode,
    };

    const dir = agentSubagentsDir(agentId);
    const safeId = sanitizeId(safeInput.id);
    const filePath = join(dir, `${safeId}.md`);
    const content = serializeToMd(safeInput);
    // 原子落盘（同目录唯一 tmp + rename）：写一半崩溃/断电不留半截 .md——frontmatter 残缺
    // 会让该子代理在下次加载时整条静默消失。tmp 后缀不匹配 .md 扫描（加载器
    // 只认 endsWith(".md")），唯一名避免并发保存竞态，失败自动清理 tmp。
    writeFileAtomicSync(filePath, content);
    invalidateSubagentCache(agentId);
    getSubagentContext().log.info(`Subagent saved: ${safeId}`, agentId);
    return {
        ...safeInput,
        tools: validatedTools,
        skills: validatedSkills,
        // SubagentCreateInput.thinkingLevel 是 string | null 以保留“null = 清空”语义，
        // 而 SubagentConfig.thinkingLevel 是 string | undefined。这里显式覆盖让 type narrow 到 string | undefined。
        thinkingLevel: normalizedThinkingLevel,
        extensions,
        extensionsMode,
        filePath,
    };
}

/**
 * 删除子代理配置（通过 id 删除）
 */
export function deleteSubagent(agentId: string, id: string): boolean {
    const safeId = sanitizeId(id);
    const filePath = join(agentSubagentsDir(agentId), `${safeId}.md`);
    if (!existsSync(filePath)) return false;
    try {
        unlinkSync(filePath);
        invalidateSubagentCache(agentId);
        getSubagentContext().log.info(`Subagent deleted: ${safeId}`, agentId);
        return true;
    } catch (err) {
        getSubagentContext().log.error(`Failed to delete subagent ${safeId}: ${err}`, agentId);
        return false;
    }
}
