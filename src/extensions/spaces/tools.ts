/**
 * space_app 与 space_data Agent 工具：
 * - space_app：列出、读取、创建、更新、局部 patch、删除小应用
 * - space_data：查询、增删改、批量 batch 集合记录与读写 KV
 */
import { Type } from "typebox";
import type { JsonObject, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { broadcastSpacesChanged } from "./events.js";
import { getDefaultSpacesStore, type SpacesStore } from "./store.js";

const SpaceAppParams = Type.Object({
    action: Type.String({
        enum: ["list", "get", "create", "update", "patch", "delete"],
        description:
            "操作类型：list 列出空间；get 查看 manifest/html/集合计数；create 新建空间；update 更新元信息或整份 html；patch 局部替换 html；delete 删除空间。",
    }),
    appId: Type.Optional(Type.String({ description: "目标空间 ID（小写字母/数字/下划线/连字符，如 kanban、ledger）。" })),
    name: Type.Optional(Type.String({ description: "空间展示名称。" })),
    icon: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "空间图标（emoji 或短符号）。" })),
    description: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "空间简介。" })),
    pinned: Type.Optional(Type.Boolean({ description: "是否置顶在侧栏。" })),
    collections: Type.Optional(
        Type.Union(
            [
                Type.Record(
                    Type.String(),
                    Type.Object({
                        description: Type.Optional(Type.String()),
                        fields: Type.Optional(Type.Record(Type.String(), Type.String())),
                    }),
                ),
                Type.Null(),
            ],
            { description: "集合 Schema 声明（update 时传 null 可清空），供后续 AI 准确理解数据结构。" },
        ),
    ),
    aiGuide: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "给后续 AI 会话的操作约定说明。" })),
    html: Type.Optional(Type.String({ description: "create/update 时的完整单文件 index.html 内容。" })),
    edits: Type.Optional(
        Type.Array(
            Type.Object({
                oldText: Type.String({ description: "index.html 中待替换的唯一原文片段。" }),
                newText: Type.String({ description: "替换后的新片段。" }),
            }),
            { description: "patch 必填：局部精确替换列表。" },
        ),
    ),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 1, description: "update/patch 时传入最近一次 get 返回的 manifest.revision，避免覆盖其他源码修改。" })),
    includeHtml: Type.Optional(Type.Boolean({ description: "get 时是否返回完整 html（默认 true）。" })),
});

const SpaceDataParams = Type.Object({
    action: Type.String({
        enum: ["query", "get", "create", "update", "delete", "batch", "kv_get", "kv_set", "kv_delete", "file_list", "file_create_text", "file_read_text", "file_write_text", "file_delete"],
        description: "数据操作类型。",
    }),
    appId: Type.String({ description: "目标空间 ID。" }),
    collection: Type.Optional(Type.String({ description: "目标集合名（query/get/create/update/delete 必填）。" })),
    path: Type.Optional(Type.String({ description: "空间文件接口返回的相对路径，如 assets/documents/<id>/document.md。删除文档时同时删除其专属图片目录。" })),
    content: Type.Optional(Type.String({ description: "Markdown 文档正文。" })),
    expectedVersion: Type.Optional(Type.String({ description: "修改 Markdown 文档前读取的 version。" })),
    id: Type.Optional(Type.String({ description: "记录 ID（get/update/delete 必填；create 可选指定）。" })),
    data: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "记录数据对象（create/update 必填）。" })),
    where: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "query 精确字段过滤条件。" })),
    q: Type.Optional(Type.String({ description: "query 关键词模糊筛选。" })),
    sort: Type.Optional(Type.String({ description: "query 排序字段，前加 '-' 表示倒序（如 order、-createdAt）。" })),
    limit: Type.Optional(Type.Number({ description: "query 最大返回条数。" })),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: "query 分页偏移量。" })),
    fields: Type.Optional(Type.Array(Type.String(), { description: "query 只返回指定字段（始终包含 id、createdAt、updatedAt）。" })),
    ops: Type.Optional(
        Type.Array(
            Type.Object({
                op: Type.String({ enum: ["create", "update", "remove", "delete_where"] }),
                collection: Type.String(),
                id: Type.Optional(Type.String()),
                data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
                where: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            }),
            { description: "batch 必填：批量数据变更操作列表。" },
        ),
    ),
    key: Type.Optional(Type.String({ description: "kv_get / kv_set / kv_delete 的键名。" })),
    value: Type.Optional(Type.Unknown({ description: "kv_set 的值。" })),
});

function okResult(text: string, details: JsonObject): ToolExecutionResult<JsonObject> {
    return {
        output: [{ type: "text" as const, text }],
        isError: false,
        details,
    };
}

function errorResult(message: string, details: JsonObject = {}): ToolExecutionResult<JsonObject> {
    return {
        output: [{ type: "text" as const, text: `错误：${message}` }],
        isError: true,
        details,
    };
}

export function createSpaceAppTool(resolveStore: () => SpacesStore = getDefaultSpacesStore): ToolRegistration {
    return {
        name: "space_app",
        deferred: true,
        description:
            "管理用户的持久化可视化空间（小应用）：列出空间、查看结构与源码、创建空间、更新或局部 patch 界面以及删除空间。",
        parameters: SpaceAppParams,
        subject: (args: any) => ({
            action: String(args?.action ?? ""),
            ...(typeof args?.appId === "string" ? { appId: args.appId } : {}),
        }),
        async execute(rawParams: any) {
            const store = resolveStore();
            const action = String(rawParams?.action ?? "");
            try {
                switch (action) {
                    case "list": {
                        const apps = store.listApps();
                        return okResult(JSON.stringify({ apps }, null, 2), {
                            action,
                            count: apps.length,
                        });
                    }
                    case "get": {
                        const appId = String(rawParams?.appId ?? "");
                        const detail = store.getApp(appId);
                        const includeHtml = rawParams?.includeHtml !== false;
                        const output = includeHtml
                            ? detail
                            : { manifest: detail.manifest, collectionCounts: detail.collectionCounts };
                        return okResult(JSON.stringify(output, null, 2), {
                            action,
                            appId: detail.manifest.id,
                            appName: detail.manifest.name,
                            ...(detail.manifest.icon ? { appIcon: detail.manifest.icon } : {}),
                        });
                    }
                    case "create": {
                        const detail = store.createApp({
                            id: rawParams?.appId,
                            name: rawParams?.name,
                            icon: rawParams?.icon ?? undefined,
                            description: rawParams?.description ?? undefined,
                            pinned: rawParams?.pinned,
                            collections: rawParams?.collections ?? undefined,
                            aiGuide: rawParams?.aiGuide ?? undefined,
                            html: rawParams?.html,
                        });
                        broadcastSpacesChanged({ appId: detail.manifest.id, kind: "app_created" });
                        return okResult(
                            `已创建空间「${detail.manifest.name}」(id: ${detail.manifest.id})，集合统计：${JSON.stringify(detail.collectionCounts)}`,
                            {
                                action,
                                appId: detail.manifest.id,
                                appName: detail.manifest.name,
                                ...(detail.manifest.icon ? { appIcon: detail.manifest.icon } : {}),
                            },
                        );
                    }
                    case "update": {
                        const appId = String(rawParams?.appId ?? "");
                        const { detail, uiUpdated, metaUpdated } = store.updateApp(appId, {
                            expectedRevision: rawParams?.expectedRevision,
                            name: rawParams?.name,
                            icon: rawParams?.icon,
                            description: rawParams?.description,
                            pinned: rawParams?.pinned,
                            collections: rawParams?.collections,
                            aiGuide: rawParams?.aiGuide,
                            html: rawParams?.html,
                        });
                        if (uiUpdated) {
                            broadcastSpacesChanged({ appId, kind: "ui_updated" });
                        } else if (metaUpdated) {
                            broadcastSpacesChanged({ appId, kind: "app_updated" });
                        }
                        return okResult(
                            `已更新空间「${detail.manifest.name}」(id: ${detail.manifest.id})`,
                            {
                                action,
                                appId: detail.manifest.id,
                                appName: detail.manifest.name,
                                ...(detail.manifest.icon ? { appIcon: detail.manifest.icon } : {}),
                                uiUpdated,
                            },
                        );
                    }
                    case "patch": {
                        const appId = String(rawParams?.appId ?? "");
                        const { detail } = store.updateApp(appId, {
                            expectedRevision: rawParams?.expectedRevision,
                            name: rawParams?.name,
                            icon: rawParams?.icon,
                            description: rawParams?.description,
                            pinned: rawParams?.pinned,
                            collections: rawParams?.collections,
                            aiGuide: rawParams?.aiGuide,
                            edits: rawParams?.edits,
                        });
                        broadcastSpacesChanged({ appId, kind: "ui_updated" });
                        return okResult(
                            `已局部更新空间「${detail.manifest.name}」(id: ${detail.manifest.id}) 的界面代码（${rawParams?.edits?.length ?? 0} 处替换）`,
                            {
                                action,
                                appId: detail.manifest.id,
                                appName: detail.manifest.name,
                                ...(detail.manifest.icon ? { appIcon: detail.manifest.icon } : {}),
                                uiUpdated: true,
                            },
                        );
                    }
                    case "delete": {
                        const appId = String(rawParams?.appId ?? "");
                        const res = store.deleteApp(appId);
                        broadcastSpacesChanged({ appId, kind: "app_deleted" });
                        return okResult(`已删除空间 "${res.id}"`, {
                            action,
                            appId: res.id,
                        });
                    }
                    default:
                        return errorResult(`不支持的 action: "${action}"`, { action });
                }
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err), {
                    action,
                    ...(typeof rawParams?.appId === "string" ? { appId: rawParams.appId } : {}),
                });
            }
        },
    };
}

export function createSpaceDataTool(resolveStore: () => SpacesStore = getDefaultSpacesStore): ToolRegistration {
    return {
        name: "space_data",
        deferred: true,
        description:
            "读写任意空间（小应用）的持久化集合记录与 KV 状态，所有变更实时同步到用户界面。",
        parameters: SpaceDataParams,
        subject: (args: any) => ({
            action: String(args?.action ?? ""),
            appId: String(args?.appId ?? ""),
            ...(typeof args?.collection === "string" ? { collection: args.collection } : {}),
        }),
        async execute(rawParams: any) {
            const store = resolveStore();
            const action = String(rawParams?.action ?? "");
            const appId = String(rawParams?.appId ?? "");
            try {
                switch (action) {
                    case "query": {
                        const collection = String(rawParams?.collection ?? "");
                        const records = store.queryRecords(appId, collection, {
                            where: rawParams?.where,
                            q: rawParams?.q,
                            sort: rawParams?.sort,
                            limit: rawParams?.limit,
                            offset: rawParams?.offset,
                            fields: rawParams?.fields,
                        });
                        return okResult(JSON.stringify({ count: records.length, records }, null, 2), {
                            action,
                            appId,
                            collection,
                            count: records.length,
                        });
                    }
                    case "get": {
                        const collection = String(rawParams?.collection ?? "");
                        const record = store.getRecord(appId, collection, String(rawParams?.id ?? ""));
                        return okResult(JSON.stringify(record, null, 2), {
                            action,
                            appId,
                            collection,
                            recordId: record.id,
                        });
                    }
                    case "create": {
                        const collection = String(rawParams?.collection ?? "");
                        const record = store.createRecord(appId, collection, rawParams?.data, rawParams?.id);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection });
                        return okResult(JSON.stringify(record, null, 2), {
                            action,
                            appId,
                            collection,
                            recordId: record.id,
                        });
                    }
                    case "update": {
                        const collection = String(rawParams?.collection ?? "");
                        const record = store.updateRecord(appId, collection, String(rawParams?.id ?? ""), rawParams?.data);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection });
                        return okResult(JSON.stringify(record, null, 2), {
                            action,
                            appId,
                            collection,
                            recordId: record.id,
                        });
                    }
                    case "delete": {
                        const collection = String(rawParams?.collection ?? "");
                        const res = store.deleteRecord(appId, collection, String(rawParams?.id ?? ""));
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection });
                        return okResult(`已删除 ${collection}/${res.id}`, {
                            action,
                            appId,
                            collection,
                            recordId: res.id,
                        });
                    }
                    case "batch": {
                        const res = store.batchData(appId, rawParams?.ops);
                        broadcastSpacesChanged({
                            appId,
                            kind: "data_changed",
                            ...(res.collections.length === 1 ? { collection: res.collections[0] } : {}),
                        });
                        return okResult(JSON.stringify(res, null, 2), {
                            action,
                            appId,
                            applied: res.applied,
                            collections: res.collections,
                        });
                    }
                    case "file_list":
                        return okResult(JSON.stringify(store.listAssets(appId)), { action, appId });
                    case "file_read_text":
                        return okResult(JSON.stringify(store.readTextAsset(appId, rawParams.path)), { action, appId });
                    case "file_create_text": {
                        const file = store.createTextAsset(appId, rawParams.content);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_assets" });
                        return okResult(JSON.stringify(file), { action, appId });
                    }
                    case "file_write_text": {
                        const file = store.writeTextAsset(appId, rawParams.path, rawParams.content, rawParams.expectedVersion);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_assets" });
                        return okResult(JSON.stringify(file), { action, appId });
                    }
                    case "file_delete": {
                        const result = store.deleteAsset(appId, rawParams.path);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_assets" });
                        return okResult(JSON.stringify(result), { action, appId });
                    }
                    case "kv_get": {
                        const key = String(rawParams?.key ?? "");
                        const value = store.getKv(appId, key);
                        return okResult(JSON.stringify({ key, value }, null, 2), {
                            action,
                            appId,
                            key,
                        });
                    }
                    case "kv_set": {
                        const key = String(rawParams?.key ?? "");
                        store.setKv(appId, key, rawParams?.value);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_kv" });
                        return okResult(`已设置 KV ${key}`, { action, appId, key });
                    }
                    case "kv_delete": {
                        const key = String(rawParams?.key ?? "");
                        store.deleteKv(appId, key);
                        broadcastSpacesChanged({ appId, kind: "data_changed", collection: "_kv" });
                        return okResult(`已删除 KV ${key}`, { action, appId, key });
                    }
                    default:
                        return errorResult(`不支持的 action: "${action}"`, { action, appId });
                }
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err), {
                    action,
                    appId,
                    ...(typeof rawParams?.collection === "string" ? { collection: rawParams.collection } : {}),
                });
            }
        },
    };
}
