/**
 * 视频素材地址解析（generate_video 工具的本地预校验链）：把 LLM 传入的三种
 * 地址形态（/assets/... / 磁盘绝对路径 / 工作区相对路径）解析成本地文件并按
 * 调用方传入的渠道白名单做扩展名与大小上限校验，全部通过后才进入联网上传。
 * 白名单与上限由各渠道声明（VideoTaskProvider.materialLimits，如 MiniMax 的
 * MINIMAX_MATERIAL_LIMITS），本文件渠道无关。
 *
 * 不做魔数校验：各渠道上传接口会校验素材规格，不合格返回 400 且不留存——本地
 * 重复实现魔数表只会漂移。绝对路径不限目录，与 view_image 同一信任模型（单用户
 * 本地工具，readme 注明）。
 */

import { statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import type { ExtensionHostDomain } from "@seedagent/sdk";
import type { LocalMaterial, MaterialKind, MaterialLimits } from "./providers/types.js";

export type VideoMaterialMedia = Pick<ExtensionHostDomain["media"], "isUnreachableWindowsDrivePath" | "resolveImageUrlToPath">;

const KIND_LABELS: Record<MaterialKind, string> = { image: "图片", video: "视频", audio: "音频" };

/**
 * 解析并校验一个素材地址，返回本地绝对路径 / 文件名 / 字节数。
 *
 * 校验链（每步失败抛带原地址的中文错误）：
 * 空串 → Windows 盘符跨平台拦截 → 渠道是否支持该类素材（limits 未声明即不支持）
 * → 扩展名白名单 → 路径解析 → 存在且是文件 →
 * 大小上限。路径解析三种形态：
 * - `/assets/...`：交给 resolveAssetUrlToPath（内部 resolveSafe，防 .. 越界出 data 树）；
 * - 磁盘绝对路径：resolve(address) 原样使用；
 * - 其余按工作区相对路径 resolve(cwd, address)——与客户端 `@相对路径` 语义一致
 *   （不再支持 data 相对路径）。
 */
export function resolveMaterial(
    media: VideoMaterialMedia,
    address: string,
    kind: MaterialKind,
    cwd: string,
    limits: MaterialLimits,
): LocalMaterial {
    const label = KIND_LABELS[kind];
    const trimmed = typeof address === "string" ? address.trim() : "";
    if (!trimmed) {
        throw new Error(`${label}素材地址为空。`);
    }
    if (media.isUnreachableWindowsDrivePath(trimmed)) {
        throw new Error(`${label}素材地址是 Windows 路径，在当前环境不可访问：${trimmed}`);
    }
    const limit = limits[kind];
    if (!limit) {
        throw new Error(`当前视频提供商不支持${label}素材（${trimmed}）。`);
    }
    const ext = extname(trimmed).replace(/^\./, "").toLowerCase();
    if (!limit.exts.includes(ext)) {
        throw new Error(
            `${label}素材格式不支持（${trimmed}）：仅支持 ${limit.exts.join(" / ")}。`,
        );
    }

    let absPath: string;
    if (trimmed.startsWith("/assets/")) {
        // /assets/... → data 树内文件（resolveSafe 拒绝 .. 越界与符号链接穿越）
        absPath = media.resolveImageUrlToPath(trimmed);
    } else if (isAbsolute(trimmed)) {
        absPath = resolve(trimmed);
    } else {
        absPath = resolve(cwd, trimmed);
    }

    let stat;
    try {
        stat = statSync(absPath);
    } catch {
        throw new Error(`找不到${label}素材文件：${trimmed}`);
    }
    if (!stat.isFile()) {
        throw new Error(`${label}素材地址不是文件：${trimmed}`);
    }
    if (stat.size > limit.maxBytes) {
        throw new Error(
            `${label}素材超过大小上限（${stat.size} 字节 > 上限 ${limit.maxBytes} 字节）：${trimmed}`,
        );
    }
    return { absPath, filename: basename(absPath), bytes: stat.size };
}
