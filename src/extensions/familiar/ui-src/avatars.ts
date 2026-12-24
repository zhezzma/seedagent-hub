/**
 * avatars.ts — 陪伴精灵原创像素风形象预设（纯 SVG，零外部依赖）与自定义头像压缩工具。
 */
import type { AvatarPresetId, FamiliarAvatarId } from "../types.js";

export interface AvatarPresetMeta {
    id: AvatarPresetId;
    label: { zh: string; en: string };
    accent: string;
    svg: string;
}

export const FAMILIAR_AVATAR_PRESETS: readonly AvatarPresetMeta[] = [
    {
        id: "owl",
        label: { zh: "书卷鸮", en: "Owl" },
        accent: "#ea7a1f",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="4" y="1" width="2" height="1" fill="#9a3c0c"/>
            <rect x="10" y="1" width="2" height="1" fill="#9a3c0c"/>
            <rect x="3" y="2" width="10" height="1" fill="#b84c12"/>
            <rect x="2" y="3" width="12" height="9" fill="#ea7a1f"/>
            <rect x="3" y="12" width="10" height="2" fill="#d96716"/>
            <rect x="1" y="6" width="1" height="5" fill="#b84c12"/>
            <rect x="14" y="6" width="1" height="5" fill="#b84c12"/>
            <rect x="3" y="4" width="4" height="4" fill="#fff4dc"/>
            <rect x="9" y="4" width="4" height="4" fill="#fff4dc"/>
            <rect x="3" y="4" width="4" height="1" fill="#4b2611"/>
            <rect x="9" y="4" width="4" height="1" fill="#4b2611"/>
            <rect x="3" y="7" width="4" height="1" fill="#4b2611"/>
            <rect x="9" y="7" width="4" height="1" fill="#4b2611"/>
            <rect x="3" y="5" width="1" height="2" fill="#4b2611"/>
            <rect x="6" y="5" width="1" height="2" fill="#4b2611"/>
            <rect x="9" y="5" width="1" height="2" fill="#4b2611"/>
            <rect x="12" y="5" width="1" height="2" fill="#4b2611"/>
            <rect x="7" y="5" width="2" height="1" fill="#4b2611"/>
            <rect x="4" y="5" width="2" height="2" fill="#2b1206"/>
            <rect x="10" y="5" width="2" height="2" fill="#2b1206"/>
            <rect x="4" y="5" width="1" height="1" fill="#ffffff"/>
            <rect x="10" y="5" width="1" height="1" fill="#ffffff"/>
            <rect x="7" y="7" width="2" height="2" fill="#f7b733"/>
            <rect x="5" y="10" width="6" height="2" fill="#f6a856"/>
            <rect x="5" y="14" width="2" height="1" fill="#f59e0b"/>
            <rect x="9" y="14" width="2" height="1" fill="#f59e0b"/>
        </svg>`,
    },
    {
        id: "flame",
        label: { zh: "小火苗", en: "Flame" },
        accent: "#ef4444",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="7" y="1" width="2" height="2" fill="#fde047"/>
            <rect x="6" y="2" width="4" height="2" fill="#fb923c"/>
            <rect x="5" y="3" width="6" height="2" fill="#f97316"/>
            <rect x="3" y="5" width="10" height="6" fill="#dc2626"/>
            <rect x="4" y="6" width="8" height="4" fill="#ffe6cc"/>
            <rect x="5" y="7" width="1" height="2" fill="#27272a"/>
            <rect x="10" y="7" width="1" height="2" fill="#27272a"/>
            <rect x="7" y="9" width="2" height="1" fill="#dc2626"/>
            <rect x="4" y="11" width="8" height="3" fill="#f59e0b"/>
            <rect x="6" y="12" width="4" height="2" fill="#fef08a"/>
            <rect x="5" y="14" width="2" height="1" fill="#991b1b"/>
            <rect x="9" y="14" width="2" height="1" fill="#991b1b"/>
        </svg>`,
    },
    {
        id: "sprout",
        label: { zh: "小芽芽", en: "Sprout" },
        accent: "#22c55e",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="4" y="2" width="3" height="2" fill="#4ade80"/>
            <rect x="9" y="2" width="3" height="2" fill="#22c55e"/>
            <rect x="7" y="3" width="2" height="2" fill="#16a34a"/>
            <rect x="3" y="5" width="10" height="6" fill="#d9f99d"/>
            <rect x="4" y="6" width="8" height="4" fill="#fefce8"/>
            <rect x="5" y="7" width="1" height="2" fill="#1f2937"/>
            <rect x="10" y="7" width="1" height="2" fill="#1f2937"/>
            <rect x="4" y="9" width="1" height="1" fill="#fda4af"/>
            <rect x="11" y="9" width="1" height="1" fill="#fda4af"/>
            <rect x="5" y="11" width="6" height="3" fill="#86efac"/>
            <rect x="7" y="12" width="2" height="1" fill="#16a34a"/>
            <rect x="5" y="14" width="2" height="1" fill="#4d7c0f"/>
            <rect x="9" y="14" width="2" height="1" fill="#4d7c0f"/>
        </svg>`,
    },
    {
        id: "bot",
        label: { zh: "蓝屏机", en: "Pixel Bot" },
        accent: "#3b82f6",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="7" y="1" width="2" height="2" fill="#60a5fa"/>
            <rect x="7" y="3" width="2" height="1" fill="#94a3b8"/>
            <rect x="2" y="4" width="12" height="7" fill="#e2e8f0"/>
            <rect x="3" y="5" width="10" height="5" fill="#2563eb"/>
            <rect x="4" y="6" width="1" height="1" fill="#93c5fd"/>
            <rect x="6" y="7" width="1" height="2" fill="#ffffff"/>
            <rect x="9" y="7" width="1" height="2" fill="#ffffff"/>
            <rect x="5" y="11" width="6" height="3" fill="#cbd5e1"/>
            <rect x="7" y="12" width="2" height="1" fill="#3b82f6"/>
            <rect x="4" y="14" width="3" height="1" fill="#475569"/>
            <rect x="9" y="14" width="3" height="1" fill="#475569"/>
        </svg>`,
    },
    {
        id: "stone",
        label: { zh: "圆石灵", en: "Pebble" },
        accent: "#a8a29e",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="6" y="2" width="4" height="1" fill="#78716c"/>
            <rect x="4" y="3" width="8" height="2" fill="#a8a29e"/>
            <rect x="2" y="5" width="12" height="7" fill="#d6d3d1"/>
            <rect x="4" y="6" width="8" height="5" fill="#f5f5f4"/>
            <rect x="5" y="7" width="2" height="2" fill="#292524"/>
            <rect x="9" y="7" width="2" height="2" fill="#292524"/>
            <rect x="4" y="9" width="1" height="1" fill="#fca5a5"/>
            <rect x="11" y="9" width="1" height="1" fill="#fca5a5"/>
            <rect x="3" y="12" width="10" height="2" fill="#78716c"/>
            <rect x="5" y="14" width="2" height="1" fill="#57534e"/>
            <rect x="9" y="14" width="2" height="1" fill="#57534e"/>
        </svg>`,
    },
    {
        id: "cat",
        label: { zh: "墨玉猫", en: "Night Cat" },
        accent: "#6366f1",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="3" y="2" width="2" height="2" fill="#312e81"/>
            <rect x="11" y="2" width="2" height="2" fill="#312e81"/>
            <rect x="4" y="3" width="1" height="1" fill="#f472b6"/>
            <rect x="11" y="3" width="1" height="1" fill="#f472b6"/>
            <rect x="3" y="4" width="10" height="7" fill="#1e1b4b"/>
            <rect x="5" y="6" width="2" height="2" fill="#fde047"/>
            <rect x="9" y="6" width="2" height="2" fill="#fde047"/>
            <rect x="6" y="7" width="1" height="1" fill="#1e1b4b"/>
            <rect x="10" y="7" width="1" height="1" fill="#1e1b4b"/>
            <rect x="7" y="8" width="2" height="1" fill="#f472b6"/>
            <rect x="4" y="11" width="8" height="3" fill="#312e81"/>
            <rect x="7" y="11" width="2" height="2" fill="#e0e7ff"/>
            <rect x="5" y="14" width="2" height="1" fill="#1e1b4b"/>
            <rect x="9" y="14" width="2" height="1" fill="#1e1b4b"/>
        </svg>`,
    },
    {
        id: "star",
        label: { zh: "星尘灵", en: "Starlight" },
        accent: "#06b6d4",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="7" y="1" width="2" height="2" fill="#67e8f9"/>
            <rect x="6" y="3" width="4" height="2" fill="#22d3ee"/>
            <rect x="2" y="5" width="12" height="3" fill="#06b6d4"/>
            <rect x="4" y="8" width="8" height="3" fill="#22d3ee"/>
            <rect x="3" y="11" width="4" height="3" fill="#0891b2"/>
            <rect x="9" y="11" width="4" height="3" fill="#0891b2"/>
            <rect x="5" y="6" width="2" height="2" fill="#0f172a"/>
            <rect x="9" y="6" width="2" height="2" fill="#0f172a"/>
            <rect x="5" y="6" width="1" height="1" fill="#ffffff"/>
            <rect x="9" y="6" width="1" height="1" fill="#ffffff"/>
            <rect x="7" y="8" width="2" height="1" fill="#fef08a"/>
        </svg>`,
    },
    {
        id: "null",
        label: { zh: "NULL 机", en: "NULL" },
        accent: "#64748b",
        svg: `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
            <rect x="7" y="1" width="2" height="2" fill="#94a3b8"/>
            <rect x="3" y="3" width="10" height="7" fill="#334155"/>
            <rect x="4" y="4" width="8" height="5" fill="#0f172a"/>
            <rect x="5" y="5" width="1" height="3" fill="#f87171"/>
            <rect x="6" y="6" width="1" height="1" fill="#f87171"/>
            <rect x="7" y="5" width="1" height="3" fill="#f87171"/>
            <rect x="9" y="5" width="2" height="3" fill="#f87171"/>
            <rect x="10" y="6" width="1" height="1" fill="#0f172a"/>
            <rect x="5" y="10" width="6" height="4" fill="#475569"/>
            <rect x="7" y="11" width="2" height="2" fill="#94a3b8"/>
            <rect x="5" y="14" width="2" height="1" fill="#1e293b"/>
            <rect x="9" y="14" width="2" height="1" fill="#1e293b"/>
        </svg>`,
    },
];

export function getAvatarPreset(id: FamiliarAvatarId | string | undefined): AvatarPresetMeta {
    return FAMILIAR_AVATAR_PRESETS.find((p) => p.id === id) ?? FAMILIAR_AVATAR_PRESETS[0]!;
}

/** 浏览器端将选择的图片文件压缩为 <= 160x160 的 PNG/WebP dataURL。 */
export async function compressAvatarFile(file: File): Promise<string> {
    if (!file.type.startsWith("image/")) {
        throw new Error("请选择图片文件");
    }
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("图片解码失败"));
            el.src = url;
        });
        const size = 160;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const c2d = canvas.getContext("2d");
        if (!c2d) throw new Error("浏览器不支持 Canvas");
        const side = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - side) / 2);
        const sy = Math.floor((img.height - side) / 2);
        c2d.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        return canvas.toDataURL("image/png");
    } finally {
        URL.revokeObjectURL(url);
    }
}
