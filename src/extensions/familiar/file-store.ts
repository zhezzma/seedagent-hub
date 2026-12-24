/**
 * file-store.ts — 陪伴精灵独立文件账本。
 *
 * 独立落盘于 <DATA_DIR>/extension-data/familiar/files.json，只登记明确发布给用户的实际成果文件，脱离具体会话与 Agent 生命周期持久保留。
 */
import { existsSync, readFileSync, statSync, realpathSync } from "node:fs";
import { join, isAbsolute, normalize, resolve, relative, sep } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicAsync } from "../../shared/atomic-write.js";
import { getFamiliarContext } from "./ctx.js";
import type { FamiliarFileItem } from "./types.js";
import { readActivitiesStateSync } from "./activity-store.js";
import { readFamiliarConfig } from "./config.js";

const MAX_FILES = 300;
function fileKey(path: string): string {
    const value = normalize(path);
    return process.platform === "win32" ? value.toLowerCase() : value;
}
const writeChains = new Map<string, Promise<unknown>>();

export function filesLedgerPath(ctx: ExtensionContext = getFamiliarContext()): string {
    return join(ctx.paths.dataDir, "files.json");
}

function withFilesLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = writeChains.get(filePath) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    writeChains.set(filePath, tail);
    void tail.finally(() => {
        if (writeChains.get(filePath) === tail) {
            writeChains.delete(filePath);
        }
    });
    return next;
}

export function readFileLedgerSync(ctx: ExtensionContext = getFamiliarContext()): FamiliarFileItem[] {
    const p = filesLedgerPath(ctx);
    if (!existsSync(p)) return [];
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as { files?: unknown };
    if (!Array.isArray(parsed?.files)) throw new Error("Invalid familiar file ledger; existing data was not overwritten");
    if (parsed.files.some(x => !x || typeof x.path !== "string" || typeof x.source !== "string" ||
        (x.source === "published" && (!isAbsolute(x.path) || typeof x.label !== "string" || !Number.isFinite(x.addedAt))))) {
        throw new Error("Invalid file ledger entry; existing data was not overwritten");
    }
    return parsed.files.filter((x): x is FamiliarFileItem => x.source === "published" && isAbsolute(x.path));
}

export async function recordFilesToLedger(
    items: readonly FamiliarFileItem[],
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarFileItem[]> {
    if (items.length === 0) return readFileLedgerSync(ctx);
    const p = filesLedgerPath(ctx);
    return withFilesLock(p, async () => {
        const current = readFileLedgerSync(ctx);
        const byPath = new Map<string, FamiliarFileItem>();
        for (const item of current) {
            byPath.set(fileKey(item.path), item);
        }
        for (const incoming of items) {
            const path = incoming.path.trim();
            if (!isAbsolute(path) || incoming.source !== "published") continue;
            const prev = byPath.get(fileKey(path));
            if (!prev || incoming.addedAt >= prev.addedAt) {
                byPath.set(fileKey(path), {
                    path,
                    label: incoming.label || path.split(/[\\/]/).pop() || path,
                    source: "published",
                    description: incoming.description,
                    ...(incoming.activityId ? { activityId: incoming.activityId } : prev?.activityId ? { activityId: prev.activityId } : {}),
                    ...(incoming.activityTitle ? { activityTitle: incoming.activityTitle } : prev?.activityTitle ? { activityTitle: prev.activityTitle } : {}),

                    addedAt: incoming.addedAt || Date.now(),
                });
            }
        }
        const sorted = [...byPath.values()]
            .sort((a, b) => b.addedAt - a.addedAt)
            .slice(0, MAX_FILES);
        await writeFileAtomicAsync(p, JSON.stringify({ files: sorted }, null, 2), {
            windowsRetry: {},
        });
        return sorted;
    });
}

export async function removeFileFromLedger(
    targetPath: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarFileItem[]> {
    const p = filesLedgerPath(ctx);
    return withFilesLock(p, async () => {
        const current = readFileLedgerSync(ctx);
        const next = current.filter((item) => fileKey(item.path) !== fileKey(targetPath));
        if (next.length !== current.length) {
            await writeFileAtomicAsync(p, JSON.stringify({ files: next }, null, 2), {
                windowsRetry: {},
            });
        }
        return next;
    });
}

export async function publishFamiliarFile(
    input: { path: string; label: string; description: string; activityId?: string; activityTitle?: string },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarFileItem> {
    const requested = normalize(input.path.trim());
    if (!isAbsolute(requested) || !statSync(requested, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("请选择存在的绝对文件路径，不能登记目录或不存在的文件。");
    }
    const path = realpathSync(requested);
    const label = input.label.trim().slice(0, 120);
    const description = input.description.trim().slice(0, 300);
    if (!label || !description) throw new Error("请填写对用户有意义的成果名称和说明。");
    const item: FamiliarFileItem = { path, label, description, source: "published",
        ...(input.activityId ? { activityId: input.activityId, activityTitle: input.activityTitle } : {}), addedAt: Date.now() };
    await recordFilesToLedger([item], ctx);
    return item;
}

/** Check only already registered references; never stat an arbitrary client path. */
export function resolveRegisteredFamiliarFile(
    path: string,
    sessionId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): { kind: "file"; path: string } | { kind: "directory" | "unavailable" } {
    const cfg = readFamiliarConfig(ctx);
    if (!path || !sessionId || cfg.sessionId !== sessionId || !cfg.boundAgentId) return { kind: "unavailable" };
    const registered = readFileLedgerSync(ctx).some(item => item.path === path)
        || readActivitiesStateSync(ctx).activities.some(activity => activity.files?.some(item => item.path === path));
    if (!registered) return { kind: "unavailable" };
    try {
        const root = isAbsolute(path) ? undefined : realpathSync(ctx.paths.resolveWorkspaceDir(ctx.agents.load(cfg.boundAgentId)));
        const target = root ? resolve(root, path) : normalize(path);
        const canonical = realpathSync(target);
        if (root) {
            const rel = relative(root, canonical);
            if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return { kind: "unavailable" };
        }
        const st = statSync(canonical, { throwIfNoEntry: false });
        if (st?.isDirectory()) return { kind: "directory" };
        if (st?.isFile()) return { kind: "file", path: canonical };
    } catch { /* missing, inaccessible or unsafe relative reference */ }
    return { kind: "unavailable" };
}