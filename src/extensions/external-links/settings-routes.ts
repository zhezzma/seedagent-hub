import { Hono, type Context } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import {
    appendExternalLink,
    loadExternalLinksStrict,
    mergeWithExistingLinks,
    saveExternalLinks,
    validateExternalLinkEntry,
    validateExternalLinks,
    MAX_LINKS,
    type ExternalLink,
} from "./links.js";

interface EditableLinkRow {
    name?: unknown;
    url?: unknown;
}

/**
 * external-links 设置路由：
 * - GET /settings                  → 读取当前链接列表（严格读盘，损坏时标记 corrupt）
 * - PUT /settings                  → 内联编辑批量保存（保留同 URL 原 id/createdAt）
 * - POST /settings/links           → 单条新增（即时追加落库）
 * - DELETE /settings/links/:id     → 单条删除（即时落库）
 *
 * 只读菜单端点 GET /links 保留在 index.ts 的 createExternalLinksRoutes() 中。
 */
export function createExternalLinksSettingsRoutes(): Hono {
    const app = new Hono();

    app.get("/settings", (c: Context) => {
        try {
            const links = loadExternalLinksStrict();
            return reply(c, { links, corrupt: false });
        } catch (error) {
            return reply(c, {
                links: [],
                corrupt: true,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const items = body.items;
        if (!Array.isArray(items)) {
            return fail(c, "链接列表数据损坏（items 必须是数组），已拒绝保存", 400);
        }

        const validated = validateExternalLinks(items as EditableLinkRow[]);
        if (!validated.ok) {
            return fail(c, validated.message, 400);
        }

        let existing: ExternalLink[];
        try {
            existing = loadExternalLinksStrict();
        } catch (error) {
            return fail(c, `保存失败：${error instanceof Error ? error.message : String(error)}`, 409);
        }

        const merged = mergeWithExistingLinks(validated.links, existing);
        try {
            saveExternalLinks(merged);
        } catch (error) {
            return fail(c, `保存失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
        return reply(c, { links: merged });
    });

    app.post("/settings/links", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const checked = validateExternalLinkEntry({ name: body.name, url: body.url });
        if (!checked.ok) {
            return fail(c, checked.message, 400);
        }

        let existing: ExternalLink[];
        try {
            existing = loadExternalLinksStrict();
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 409);
        }
        if (existing.some((link) => link.url === checked.link.url)) {
            return fail(c, `已存在相同 URL 的链接：${checked.link.url}`, 409);
        }
        if (existing.length >= MAX_LINKS) {
            return fail(c, `最多支持 ${MAX_LINKS} 条链接`, 400);
        }

        let created: ExternalLink;
        try {
            created = appendExternalLink(checked.link);
        } catch (error) {
            return fail(c, `保存失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
        return reply(c, { link: created, links: [...existing, created] });
    });

    app.delete("/settings/links/:id", (c: Context) => {
        const id = c.req.param("id") ?? "";
        let existing: ExternalLink[];
        try {
            existing = loadExternalLinksStrict();
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 409);
        }
        const next = existing.filter((link) => link.id !== id);
        if (next.length === existing.length) {
            return fail(c, "链接不存在或已被删除", 404);
        }
        try {
            saveExternalLinks(next);
        } catch (error) {
            return fail(c, `保存失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
        return reply(c, { links: next });
    });

    return app;
}
