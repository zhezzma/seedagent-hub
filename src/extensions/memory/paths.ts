/**
 * paths.ts — 人机分离的双目录路径计算（纯函数，不下放系统级 paths.ts）。
 *
 * - 白盒记忆目录：<agentDir>/memory/
 *   存放人类与模型均可直接浏览/手工纠偏的 Markdown 文件：
 *     - persona.md         （L3 用户画像）
 *     - scene_blocks/*.md  （L2 场景知识块）
 *   自动出现在前端 agent 配置树，随 agent 迁移/删除同行。
 *
 * - 机器索引与运行态目录：<DATA_DIR>/extension-data/memory/agents/<agentId>/
 *   存放数据库与流水账（对前端配置树隐形，避免暴露二进制/WAL 文件）：
 *     - vectors.db          （SQLite + FTS5 + 可选 sqlite-vec）
 *     - conversations/*.jsonl（L0 原始对话）
 *     - records/*.jsonl      （L1 原子事实）
 *     - .metadata/           （checkpoint / scene_index / manifest）
 *     - .backup/             （历史备份）
 */
import { join, resolve, sep } from "node:path";
import { getMemoryContext } from "./ctx.js";

/** 文件系统安全化 agentId（防御性收敛非 [a-zA-Z0-9_-] 字符）。 */
export function safeAgentId(agentId: string): string {
    return agentId.replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
}

/** 白盒记忆根目录：<agentDir>/memory */
export function agentMemoryDir(agentId: string): string {
    return join(getMemoryContext().paths.agentDir(agentId), "memory");
}

/** L3 用户画像白盒路径：<agentDir>/memory/persona.md */
export function agentPersonaPath(agentId: string): string {
    return join(agentMemoryDir(agentId), "persona.md");
}

/** L2 场景知识块目录：<agentDir>/memory/scene_blocks */
export function agentSceneBlocksDir(agentId: string): string {
    return join(agentMemoryDir(agentId), "scene_blocks");
}

/** 机器索引与运行态根目录：<DATA_DIR>/extension-data/memory/agents/<safeAgentId> */
export function agentMemoryDataDir(agentId: string): string {
    return join(getMemoryContext().paths.dataDir, "agents", safeAgentId(agentId));
}

/** 场景索引元文件路径：<agentMemoryDataDir>/.metadata/scene_index.json */
export function agentSceneIndexPath(agentId: string): string {
    return join(agentMemoryDataDir(agentId), ".metadata", "scene_index.json");
}

/**
 * 在 baseDir 沙箱内解析相对路径；拒绝空串、NUL、绝对路径或向上穿越（..）。
 * 返回安全绝对路径，非法返回 null。
 */
export function resolveSafeSubpath(baseDir: string, relativePath: string): string | null {
    if (!relativePath || typeof relativePath !== "string") return null;
    if (relativePath.includes("\0")) return null;
    const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null;
    if (normalized.split("/").includes("..")) return null;

    const absRoot = resolve(baseDir);
    const absTarget = resolve(absRoot, normalized.split("/").join(sep));
    const rootWithSep = absRoot.endsWith(sep) ? absRoot : absRoot + sep;
    if (absTarget !== absRoot && !absTarget.startsWith(rootWithSep)) {
        return null;
    }
    return absTarget;
}
