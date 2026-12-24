import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SpaceConflictError, SpaceNotFoundError, SpaceValidationError } from "./errors.js";
import { ASSET_IMAGE_PATH_RE, ASSET_DOCUMENT_PATH_RE, ASSET_DOCUMENT_IMAGE_PATH_RE, isSpaceAssetPath } from "./types.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_REQUEST_BYTES = MAX_TEXT_BYTES * 6 + 4096;
const IMAGE_MIME = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as const;
type ImageExt = keyof typeof IMAGE_MIME;
type AssetPath = { kind: "document"; documentId: string; mime: string } |
    { kind: "image"; documentId?: string; name: string; hash: string; ext: ImageExt; mime: string };

export interface SpaceAsset {
    path: string;
    mime: string;
    bytes: number;
    updatedAt: string;
}
export interface SpaceTextAsset extends SpaceAsset {
    content: string;
    version: string;
}
export interface SpaceAssetStore {
    listAssets(appId: string): SpaceAsset[];
    uploadImage(appId: string, data: Uint8Array, documentPath?: string): SpaceAsset;
    createTextAsset(appId: string, content: string): SpaceTextAsset;
    readAsset(appId: string, path: string): { asset: SpaceAsset; bytes: Buffer };
    readTextAsset(appId: string, path: string): SpaceTextAsset;
    writeTextAsset(appId: string, path: string, content: string, expectedVersion: string): SpaceTextAsset;
    deleteAsset(appId: string, path: string): { deleted: true; path: string };
}
function digest(data: Uint8Array): string {
    return createHash("sha256").update(data).digest("hex");
}
function imageExtension(data: Buffer): ImageExt {
    if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "png";
    if (data.length >= 4 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "jpg";
    if (data.length >= 13 && /^(GIF87a|GIF89a)$/.test(data.toString("ascii", 0, 6))) return "gif";
    if (data.length >= 16 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "webp";
    throw new SpaceValidationError("仅支持 PNG、JPEG、GIF、WebP 图片");
}
function validateText(content: string): Buffer {
    if (typeof content !== "string") throw new SpaceValidationError("Markdown 内容必须是字符串");
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_TEXT_BYTES) throw new SpaceValidationError("Markdown 文件超过 2 MiB");
    return bytes;
}
function inspect(path: string) {
    try { return lstatSync(path); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
}
function ensureDirectory(path: string, create = false) {
    const stat = inspect(path);
    if (stat && !stat.isDirectory()) throw new SpaceValidationError("资源目录无效");
    if (!stat && create) mkdirSync(path);
}
function inspectFile(path: string) {
    const stat = inspect(path);
    if (stat && (!stat.isFile() || stat.nlink > 1)) throw new SpaceValidationError("资源文件无效");
    return stat;
}
function documentPath(id: string): string {
    return "assets/documents/" + id + "/document.md";
}
/** API paths are opaque, application-relative identifiers, never user filesystem paths. */
function parsePath(path: unknown): AssetPath {
    if (!isSpaceAssetPath(path)) throw new SpaceValidationError("无效的文件路径");
    const document = ASSET_DOCUMENT_PATH_RE.exec(path);
    if (document) return { kind: "document", documentId: document[1]!, mime: "text/markdown; charset=utf-8" };
    const owned = ASSET_DOCUMENT_IMAGE_PATH_RE.exec(path);
    const image = owned ?? ASSET_IMAGE_PATH_RE.exec(path)!;
    const hash = image[owned ? 2 : 1]!;
    const ext = image[owned ? 3 : 2] as ImageExt;
    return {
        kind: "image", ...(owned ? { documentId: owned[1]! } : {}),
        name: hash + "." + ext, hash, ext, mime: IMAGE_MIME[ext],
    };
}
export function createSpaceAssetStore(opts: {
    appDirectory: (appId: string) => string;
    persistFile: (path: string, data: Uint8Array) => void;
}): SpaceAssetStore {
    function directory(appId: string, kind: "images" | "documents", create = false): string {
        const app = opts.appDirectory(appId);
        if (!inspect(app)?.isDirectory()) throw new SpaceValidationError("空间目录无效");
        const root = join(app, "assets");
        const dir = join(root, kind);
        ensureDirectory(root, create);
        ensureDirectory(dir, create);
        return dir;
    }
    function documentDirectory(appId: string, documentId: string, create = false): string {
        const dir = join(directory(appId, "documents", create), documentId);
        ensureDirectory(dir, create);
        return dir;
    }
    function fileInfo(appId: string, path: string, create = false) {
        const info = parsePath(path);
        let file: string;
        if (info.kind === "document") {
            file = join(documentDirectory(appId, info.documentId, create), "document.md");
        } else if (info.documentId) {
            const docDir = documentDirectory(appId, info.documentId);
            if (!inspectFile(join(docDir, "document.md"))) throw new SpaceNotFoundError("文档不存在");
            const images = join(docDir, "images");
            ensureDirectory(images, create);
            file = join(images, info.name);
        } else {
            file = join(directory(appId, "images", create), info.name);
        }
        return { info, file, stat: inspectFile(file) };
    }
    function listAssets(appId: string): SpaceAsset[] {
        const result: SpaceAsset[] = [];
        function add(path: string) {
            if (!isSpaceAssetPath(path)) return;
            const { stat, info } = fileInfo(appId, path);
            if (stat) result.push({ path, mime: info.mime, bytes: stat.size, updatedAt: stat.mtime.toISOString() });
        }
        const images = directory(appId, "images");
        if (inspect(images)) {
            for (const entry of readdirSync(images, { withFileTypes: true })) {
                if (entry.isFile()) add("assets/images/" + entry.name);
            }
        }
        const documents = directory(appId, "documents");
        if (inspect(documents)) {
            for (const entry of readdirSync(documents, { withFileTypes: true })) {
                if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
                const prefix = "assets/documents/" + entry.name;
                const docPath = documentPath(entry.name);
                if (!fileInfo(appId, docPath).stat) continue;
                add(docPath);
                const ownedImages = join(documentDirectory(appId, entry.name), "images");
                ensureDirectory(ownedImages);
                if (!inspect(ownedImages)) continue;
                for (const image of readdirSync(ownedImages, { withFileTypes: true })) {
                    if (image.isFile()) add(prefix + "/images/" + image.name);
                }
            }
        }
        return result.sort((a,b) => a.path.localeCompare(b.path));
    }
    function readAsset(appId: string, path: string) {
        const { file, stat, info } = fileInfo(appId, path);
        if (!stat) throw new SpaceNotFoundError("资源文件不存在");
        if (stat.size > (info.kind === "image" ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES)) throw new SpaceValidationError("资源文件超过大小上限");
        const bytes = readFileSync(file);
        if (info.kind === "image") {
            if (imageExtension(bytes) !== info.ext || digest(bytes) !== info.hash) throw new SpaceValidationError("图片资源校验失败");
        }
        return { asset: { path, mime: info.mime, bytes: bytes.length, updatedAt: stat.mtime.toISOString() }, bytes };
    }
    function uploadImage(appId: string, input: Uint8Array, ownerPath?: string): SpaceAsset {
        if (input.byteLength > MAX_IMAGE_BYTES || input.byteLength === 0) throw new SpaceValidationError("图片大小必须为 1 字节至 10 MiB");
        const bytes = Buffer.from(input);
        let prefix = "assets/images/";
        if (ownerPath !== undefined) {
            const owner = parsePath(ownerPath);
            if (owner.kind !== "document") throw new SpaceValidationError("只允许指定 Markdown 文档作为图片所有者");
            prefix = "assets/documents/" + owner.documentId + "/images/";
        }
        const path = prefix + digest(bytes) + "." + imageExtension(bytes);
        const { file, stat } = fileInfo(appId, path, true);
        if (!stat) opts.persistFile(file, bytes);
        return readAsset(appId, path).asset;
    }
    function readTextAsset(appId: string, path: string): SpaceTextAsset {
        if (parsePath(path).kind !== "document") throw new SpaceValidationError("只支持 Markdown 文档");
        const { asset, bytes } = readAsset(appId, path);
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return { ...asset, content: bytes.toString("utf8"), version: digest(bytes) };
    }
    function createTextAsset(appId: string, content: string): SpaceTextAsset {
        const bytes = validateText(content);
        const documentId = randomUUID().replace(/-/g, "");
        const root = directory(appId, "documents", true);
        const dir = join(root, documentId);
        // Exclusive directory creation: never adopt an existing directory on ID collision.
        try { mkdirSync(dir); }
        catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new SpaceConflictError("文档 ID 冲突");
            throw err;
        }
        const path = documentPath(documentId);
        try { opts.persistFile(join(dir, "document.md"), bytes); }
        catch (err) { rmSync(dir, { recursive: true, force: true }); throw err; }
        return readTextAsset(appId, path);
    }
    function writeTextAsset(appId: string, path: string, content: string, expectedVersion: string): SpaceTextAsset {
        const bytes = validateText(content);
        const before = readTextAsset(appId, path);
        if (before.version !== expectedVersion) throw new SpaceConflictError("文档已由其他客户端修改，请重新读取");
        if (before.version !== digest(bytes)) opts.persistFile(fileInfo(appId, path).file, bytes);
        return readTextAsset(appId, path);
    }
    function deleteAsset(appId: string, path: string): { deleted: true; path: string } {
        const { file, stat, info } = fileInfo(appId, path);
        if (!stat) throw new SpaceNotFoundError("资源文件不存在");
        if (info.kind === "document") {
            const dir = documentDirectory(appId, info.documentId);
            // Only the explicitly addressed document directory may be removed. Refuse linked
            // or unexpected members rather than following them or deleting unknown data.
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                if (entry.name === "document.md") inspectFile(join(dir, entry.name));
                else if (entry.name === "images") {
                    const images = join(dir, "images");
                    ensureDirectory(images);
                    for (const image of readdirSync(images, { withFileTypes: true })) {
                        const owned = "assets/documents/" + info.documentId + "/images/" + image.name;
                        if (!isSpaceAssetPath(owned)) throw new SpaceValidationError("资源文件无效");
                        inspectFile(join(images, image.name));
                    }
                } else throw new SpaceValidationError("文档目录包含未知资源");
            }
            rmSync(dir, { recursive: true });
        } else {
            rmSync(file);
        }
        return { deleted: true, path };
    }
    return { listAssets, uploadImage, createTextAsset, readAsset, readTextAsset, writeTextAsset, deleteAsset };
}
