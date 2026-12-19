/**
 * external-links 存储层：外链清单（名称 + URL）的解析、校验与落盘。
 *
 * 数据归属：本扩展私有数据，落在数据根目录下的独立 JSON（key-rotator 同款
 * 「扩展自管理 JSON」模式）；路径惰性求值，避免测试环境 mock paths 时
 * 模块顶层 join 在 import 期炸掉。
 *
 * 写入语义：设置表单直接提交结构化 `{ name, url }` 条目，经
 * validateExternalLinkEntry / validateExternalLinks 校验后由
 * appendExternalLink（单条追加）或 mergeWithExistingLinks（全量编辑合并，
 * 保留原条目的 id/createdAt）落盘（saveExternalLinks 原子 write→rename）。
 * 读取侧对损坏/手改文件防御：非法条目静默过滤，绝不抛错。
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";

let configuredDataDir: string | undefined;
let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureExternalLinks(opts: { dataDir: string; warn?: (msg: string) => void }): void {
    configuredDataDir = opts.dataDir;
    if (opts.warn) configuredWarn = opts.warn;
}

/** 单条外链（持久化形状）。id 仅内部使用（侧边栏 key、未来编辑定位）。 */
export interface ExternalLink {
    id: string;
    /** 显示名；留空时客户端回退显示 URL 域名 */
    name: string;
    url: string;
    createdAt: number;
}

/** 解析产物：尚无身份信息的条目（id/createdAt 由合并阶段赋予）。 */
export interface ParsedLink {
    name: string;
    url: string;
}

export const MAX_LINKS = 100;
export const MAX_LINK_NAME_LENGTH = 100;
export const MAX_LINK_URL_LENGTH = 2048;

/** external-links 数据文件：<DATA_DIR>/extension-data/external-links/external-links.json，扩展自管理。 */
export function externalLinksFile(): string {
    if (!configuredDataDir) {
        throw new Error("external-links: dataDir is not configured");
    }
    return join(configuredDataDir, "external-links.json");
}

/** 归一化 http(s) URL：trim 后解析，非 http/https 或非法输入返回 null。
 *  导出供 settings-routes.ts 复用（单条新增与批量保存同一归一化规则，防写读分叉）。 */
export function normalizeHttpUrl(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : null;
    } catch {
        return null;
    }
}

/** 校验单条结构化链接输入（名称可空且允许任意字符含 `|`；URL 必须为合法 http/https 且不超长）。 */
export function validateExternalLinkEntry(
    entry: { name?: unknown; url?: unknown },
): { ok: true; link: ParsedLink } | { ok: false; message: string } {
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
    if (!rawUrl) {
        return { ok: false, message: "缺少 URL（请输入合法的 http/https 地址）" };
    }
    if (name.length > MAX_LINK_NAME_LENGTH) {
        return { ok: false, message: `名称超过 ${MAX_LINK_NAME_LENGTH} 字符` };
    }
    if (rawUrl.length > MAX_LINK_URL_LENGTH) {
        return { ok: false, message: `URL 超过 ${MAX_LINK_URL_LENGTH} 字符` };
    }
    const url = normalizeHttpUrl(rawUrl);
    if (!url) {
        return { ok: false, message: "URL 不是合法的 http/https 地址" };
    }
    return { ok: true, link: { name, url } };
}

/**
 * 校验结构化链接列表（批量保存专用）：
 * - 名称与 URL 均为空的条目视为已清空行跳过；
 * - 总条数超上限、任一条非法或出现重复 URL 时整体拒收并给出带序号的错误信息。
 */
export function validateExternalLinks(
    entries: ReadonlyArray<{ name?: unknown; url?: unknown }>,
): { ok: true; links: ParsedLink[] } | { ok: false; message: string } {
    const nonEmpty: Array<{ name: string; url: string }> = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
        if (!name && !rawUrl) continue;
        nonEmpty.push({ name, url: rawUrl });
    }
    if (nonEmpty.length > MAX_LINKS) {
        return { ok: false, message: `最多支持 ${MAX_LINKS} 条链接` };
    }

    const links: ParsedLink[] = [];
    // URL → 首次出现的序号：重复 URL 会产生重复身份（merge 同 URL 映射同一 id）
    // 与客户端 v-for 重复 key，直接拒收
    const firstIndexByUrl = new Map<string, number>();
    for (let i = 0; i < nonEmpty.length; i += 1) {
        const index = i + 1;
        const checked = validateExternalLinkEntry(nonEmpty[i]);
        if (!checked.ok) {
            return { ok: false, message: `第 ${index} 条：${checked.message}` };
        }
        const duplicatedAt = firstIndexByUrl.get(checked.link.url);
        if (duplicatedAt !== undefined) {
            return { ok: false, message: `第 ${index} 条：URL 与第 ${duplicatedAt} 条重复` };
        }
        firstIndexByUrl.set(checked.link.url, index);
        links.push(checked.link);
    }
    return { ok: true, links };
}

function isEnoent(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sanitizeLoadedEntries(entries: unknown[]): ExternalLink[] {
    const links: ExternalLink[] = [];
    for (const entry of entries) {
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        const url = typeof item.url === "string" ? normalizeHttpUrl(item.url) : null;
        if (!url) continue;
        // 加载侧同样执行长度上限：手改文件可能塞超长条目，虽客户端有 truncate，
        // 响应体仍会被撑大（评审修复，与解析侧上限同源）
        if (url.length > MAX_LINK_URL_LENGTH) continue;
        const id = typeof item.id === "string" && item.id.trim() ? item.id : randomUUID();
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (name.length > MAX_LINK_NAME_LENGTH) continue;
        const createdAt = typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : 0;
        links.push({ id, name, url, createdAt });
        if (links.length >= MAX_LINKS) break;
    }
    return links;
}

/**
 * 严格读取链接列表（写路径专用）：
 * - 仅 `ENOENT`（文件尚未创建）视为合法空状态返回 `[]`；
 * - 非 `ENOENT` I/O 错、JSON 损坏或顶层结构非法（非对象 / 缺少 `links` 数组）直接抛出明确错误，
 *   防止写路径把损坏文件当成空列表 `[]` 静默覆毁原始数据。
 */
export function loadExternalLinksStrict(): ExternalLink[] {
    const file = externalLinksFile();
    let raw: string;
    try {
        raw = readFileSync(file, "utf8");
    } catch (error) {
        if (isEnoent(error)) return [];
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`读取外部链接文件失败（${file}）：${detail}`);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`外部链接文件 JSON 损坏，已拒绝覆写（${file}）：${detail}`);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`外部链接文件结构非法（根节点必须是对象），已拒绝覆写（${file}）`);
    }
    const entries = (parsed as { links?: unknown }).links;
    if (!Array.isArray(entries)) {
        throw new Error(`外部链接文件结构非法（缺少 links 数组），已拒绝覆写（${file}）`);
    }

    return sanitizeLoadedEntries(entries);
}

/** 读取链接列表（只读展示路径）。文件缺失/损坏/条目非法时按防御语义返回过滤后的列表（不抛错）。 */
export function loadExternalLinks(): ExternalLink[] {
    try {
        return loadExternalLinksStrict();
    } catch (error) {
        configuredWarn(`[external-links] ${error instanceof Error ? error.message : String(error)}`);
        return [];
    }
}

/** 原子落盘：write 临时文件 → rename 覆盖。失败清理残渣并向上抛（调用方转错误响应）。 */
export function saveExternalLinks(links: readonly ExternalLink[]): void {
    writeFileAtomicSync(externalLinksFile(), JSON.stringify({ links }, null, 2));
}

/**
 * 追加单条链接（rpc addLink 专用）：生成新身份并追加到现有列表尾部后原子落盘。
 * 走严格读盘：文件损坏或 I/O 异常时直接抛错，绝不以 `[]` 覆毁原文件。
 * 注意不能用 mergeWithExistingLinks([新条目], existing)——那是全量替换语义
 * （旧列表未出现的条目被移除），会把存量链接全部清掉（用户实测 bug 回归）。
 */
export function appendExternalLink(entry: ParsedLink): ExternalLink {
    const existing = loadExternalLinksStrict();
    const link: ExternalLink = { id: randomUUID(), name: entry.name, url: entry.url, createdAt: Date.now() };
    saveExternalLinks([...existing, link]);
    return link;
}

/**
 * 把新解析条目与旧列表合并：同 URL 的条目保留原 id/createdAt（改名不换
 * 身份，客户端 key 稳定），新增 URL 生成新身份；旧列表里未出现的条目
 * 被移除（文本编辑即全量语义：删行=删除）。
 */
export function mergeWithExistingLinks(parsed: readonly ParsedLink[], existing: readonly ExternalLink[]): ExternalLink[] {
    const byUrl = new Map(existing.map((link) => [link.url, link]));
    return parsed.map((entry) => {
        const previous = byUrl.get(entry.url);
        return previous
            ? { id: previous.id, name: entry.name, url: entry.url, createdAt: previous.createdAt }
            : { id: randomUUID(), name: entry.name, url: entry.url, createdAt: Date.now() };
    });
}
