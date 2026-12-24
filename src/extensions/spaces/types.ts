/**
 * 空间（Spaces）扩展共享类型定义。
 */

export const SPACES_EXTENSION_ID = "spaces";

export const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const COLLECTION_NAME_RE = /^[a-z][a-z0-9_-]{0,47}$/;
export const RECORD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ASSET_IMAGE_PATH_RE = /^assets\/images\/([a-f0-9]{64})\.(png|jpg|gif|webp)$/;
export const ASSET_DOCUMENT_PATH_RE = /^assets\/documents\/([a-f0-9]{32})\/document\.md$/;
export const ASSET_DOCUMENT_IMAGE_PATH_RE = /^assets\/documents\/([a-f0-9]{32})\/images\/([a-f0-9]{64})\.(png|jpg|gif|webp)$/;
export function isSpaceAssetPath(path: unknown): path is string {
    return typeof path === "string" && [ASSET_IMAGE_PATH_RE, ASSET_DOCUMENT_PATH_RE, ASSET_DOCUMENT_IMAGE_PATH_RE]
        .some(pattern => pattern.exec(path)?.[0] === path);
}
export const KV_KEY_RE = /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,64}$/;

export interface SpaceCollectionSchema {
    description?: string;
    fields?: Record<string, string>;
}

export interface SpaceManifest {
    id: string;
    name: string;
    icon?: string;
    description?: string;
    pinned?: boolean;
    collections?: Record<string, SpaceCollectionSchema>;
    aiGuide?: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
}

export interface SpaceSummary {
    id: string;
    name: string;
    icon?: string;
    description?: string;
    pinned: boolean;
    createdAt: string;
    updatedAt: string;
}

export interface SpaceDetail {
    manifest: SpaceManifest;
    html: string;
    collectionCounts: Record<string, number>;
}

export interface SpaceVersionSummary {
    revision: number;
    archivedAt: string;
    bytes: number;
}

export interface SpaceHistory {
    currentRevision: number;
    versions: SpaceVersionSummary[];
}

export interface SpaceVersion extends SpaceVersionSummary {
    html: string;
}

export interface SpaceRecord {
    id: string;
    createdAt: string;
    updatedAt: string;
    [key: string]: unknown;
}

export interface QueryRecordsOptions {
    where?: Record<string, unknown>;
    q?: string;
    sort?: string;
    limit?: number;
    offset?: number;
    fields?: string[];
}

export type SpaceBatchOp =
    | { op: "create"; collection: string; id?: string; data: Record<string, unknown> }
    | { op: "update"; collection: string; id: string; data: Record<string, unknown> }
    | { op: "remove"; collection: string; id: string }
    | { op: "delete_where"; collection: string; where: Record<string, unknown> };

export interface SpaceHtmlEdit {
    oldText: string;
    newText: string;
}

export interface CreateSpaceInput {
    id: string;
    name: string;
    icon?: string;
    description?: string;
    pinned?: boolean;
    collections?: Record<string, SpaceCollectionSchema>;
    aiGuide?: string;
    html: string;
}

export interface UpdateSpaceInput {
    /** 源码/元信息乐观锁：业务数据写入不改变 revision。 */
    expectedRevision?: number;
    name?: string;
    icon?: string | null;
    description?: string | null;
    pinned?: boolean;
    collections?: Record<string, SpaceCollectionSchema> | null;
    aiGuide?: string | null;
    html?: string;
    edits?: SpaceHtmlEdit[];
}
