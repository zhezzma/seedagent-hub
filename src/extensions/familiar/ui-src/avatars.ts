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

/** Shared light/shadow palette and consistent 96px silhouette; original vector artwork. */
function spiritSvg(bodyLight: string, bodyShade: string, art: string): string {
    return `<svg viewBox="0 0 96 96" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <defs>
            <linearGradient id="avatar-gradient-body" x1="20%" y1="5%" x2="85%" y2="96%"><stop stop-color="${bodyLight}"/><stop offset="1" stop-color="${bodyShade}"/></linearGradient>
        </defs>
        <g class="familiar-figure">${art}</g>
    </svg>`;
}

export const FAMILIAR_AVATAR_PRESETS: readonly AvatarPresetMeta[] = [
    {
        id: "owl",
        label: { zh: "书卷鸮", en: "Owl" },
        accent: "#ea7a1f",
        svg: spiritSvg("#f8ac54", "#bb6734", `
<path d="M20 31Q17 17 25 15Q34 15 39 23Q48 19 57 23Q62 15 71 15Q79 17 76 31Q84 43 79 61Q75 77 48 79Q21 77 17 61Q12 43 20 31Z" fill="url(#avatar-gradient-body)" stroke="#9e5130" stroke-width="1.5"/>
<path d="M24 48Q13 51 17 63Q21 72 32 67M72 48Q83 51 79 63Q75 72 64 67" fill="#c16a34" stroke="#9e5130" stroke-width="1.3"/>
<path d="M48 29C30 13 15 40 27 53Q36 65 48 54Q60 65 69 53C81 40 66 13 48 29Z" fill="#fff1cd"/>
<g class="familiar-eyes"><ellipse cx="35" cy="41" rx="7.6" ry="9" fill="#58372e"/><ellipse cx="61" cy="41" rx="7.6" ry="9" fill="#58372e"/><circle cx="32.8" cy="37.8" r="2.4" fill="#fff"/><circle cx="58.8" cy="37.8" r="2.4" fill="#fff"/></g>
<path d="M43 48Q48 45 53 48L49 54Q48 56 47 54Z" fill="#eaa737" stroke="#a85d26" stroke-width="1"/>
<path d="M32 62Q48 54 64 62Q61 72 48 72Q35 72 32 62Z" fill="#fbd9aa"/>
<path d="M39 64q4 4 8 0m3 0q4 4 8 0" fill="none" stroke="#cb955c" stroke-width="1.6" stroke-linecap="round"/>
<path d="M39 77v3m18-3v3" stroke="#8c4e30" stroke-width="4" stroke-linecap="round"/>
        `),
    },
    {
        id: "flame",
        label: { zh: "小火苗", en: "Flame" },
        accent: "#ef4444",
        svg: spiritSvg("#ffcf63", "#e45b4f", `
<path d="M48 9C47 22 62 26 61 40C69 36 71 29 70 25C81 38 85 51 78 66C72 79 59 84 44 83C24 82 13 70 14 54C14 42 23 34 28 28C28 39 34 40 36 35C35 24 44 17 48 9Z" fill="url(#avatar-gradient-body)" stroke="#c94d4a" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M48 33C49 45 67 46 67 61C67 75 54 79 47 79C32 79 24 70 26 58C28 48 38 45 37 38C41 41 44 39 48 33Z" fill="#ffe4a6"/>
<path d="M24 57Q18 45 28 39" stroke="#fff3bd" stroke-width="2" stroke-linecap="round" fill="none" opacity=".9"/>
<g class="familiar-eyes"><ellipse cx="38" cy="57" rx="4.7" ry="6.5" fill="#773f38"/><ellipse cx="58" cy="57" rx="4.7" ry="6.5" fill="#773f38"/><circle cx="36.6" cy="55" r="1.5" fill="#fff"/><circle cx="56.6" cy="55" r="1.5" fill="#fff"/></g>
<path d="M44 65q4 4 8 0" stroke="#b75748" stroke-width="2.3" fill="none" stroke-linecap="round"/><ellipse cx="29" cy="64" rx="4" ry="2" fill="#f58e77" opacity=".78"/><ellipse cx="67" cy="64" rx="4" ry="2" fill="#f58e77" opacity=".78"/>
<path d="M76 16v8m-4-4h8" stroke="#f5be59" stroke-width="2" stroke-linecap="round"/>
        `),
    },
    {
        id: "sprout",
        label: { zh: "小芽芽", en: "Sprout" },
        accent: "#22c55e",
        svg: spiritSvg("#cce985", "#68aa73", `
<path d="M48 31C47 20 39 15 30 14C23 13 18 15 16 17C23 31 35 34 47 31Z" fill="#69ae71" stroke="#488d60" stroke-width="1.3"/>
<path d="M47 31C49 16 62 11 79 13C76 27 65 34 47 31Z" fill="#8ac685" stroke="#488d60" stroke-width="1.3"/>
<path d="M49 33L63 22M47 31L30 21" stroke="#427c53" stroke-width="1.6" stroke-linecap="round" opacity=".55"/>
<path d="M48 28C67 28 82 42 81 59C80 74 66 82 48 82C30 82 16 74 15 59C14 42 29 28 48 28Z" fill="url(#avatar-gradient-body)" stroke="#639963" stroke-width="1.4"/>
<path d="M23 53C24 40 36 34 48 34C61 34 72 40 73 53C75 69 64 75 48 75C32 75 21 69 23 53Z" fill="#f7f5d9"/>
<g class="familiar-eyes"><ellipse cx="36" cy="54" rx="5" ry="7" fill="#3a6551"/><ellipse cx="60" cy="54" rx="5" ry="7" fill="#3a6551"/><circle cx="34.6" cy="51.8" r="1.7" fill="#fff"/><circle cx="58.6" cy="51.8" r="1.7" fill="#fff"/></g>
<path d="M44 63q4 5 8 0" fill="none" stroke="#60836a" stroke-width="2.2" stroke-linecap="round"/><ellipse cx="28" cy="62" rx="4.3" ry="2.3" fill="#eda9a0"/><ellipse cx="68" cy="62" rx="4.3" ry="2.3" fill="#eda9a0"/>
<path d="M33 77Q37 80 41 78M55 78Q59 80 63 77" stroke="#437a51" stroke-width="2.2" fill="none" stroke-linecap="round"/>
        `),
    },
    {
        id: "bot",
        label: { zh: "蓝屏机", en: "Blue Bot" },
        accent: "#3b82f6",
        svg: spiritSvg("#c9deff", "#7f9ccf", `
<path d="M48 26V16" stroke="#5975a1" stroke-width="4" stroke-linecap="round"/><circle cx="48" cy="12.5" r="5.5" fill="#74c9d8" stroke="#557caa" stroke-width="1.5"/>
<rect x="12" y="42" width="13" height="25" rx="6" fill="#9bb6e0" stroke="#5f7cb1" stroke-width="1.5"/><rect x="71" y="42" width="13" height="25" rx="6" fill="#9bb6e0" stroke="#5f7cb1" stroke-width="1.5"/>
<rect x="19" y="23" width="58" height="56" rx="21" fill="url(#avatar-gradient-body)" stroke="#596f9f" stroke-width="1.5"/>
<path d="M29 36Q31 30 40 29H57" stroke="#f1f6ff" stroke-width="2.3" fill="none" stroke-linecap="round"/>
<rect x="26" y="37" width="44" height="30" rx="13" fill="#253f6a"/><rect x="29" y="40" width="38" height="24" rx="10" fill="#305781"/>
<g class="familiar-eyes" fill="#bcf6f3"><rect x="35" y="45" width="8" height="12" rx="4"/><rect x="53" y="45" width="8" height="12" rx="4"/><path d="M37 47v4m18-4v4" stroke="#f4ffff" stroke-width="1.4" stroke-linecap="round"/></g>
<path d="M44 60q4 3 8 0" stroke="#84d6df" stroke-width="1.8" fill="none" stroke-linecap="round"/>
<circle cx="48" cy="72" r="2.4" fill="#e6f9fd" stroke="#759ac4" stroke-width="1"/>
        `),
    },
    {
        id: "stone",
        label: { zh: "圆石灵", en: "Pebble" },
        accent: "#a8a29e",
        svg: spiritSvg("#d4c8b7", "#95877a", `
<path d="M23 42C25 31 35 22 48 24C53 23 60 20 66 25C75 29 83 46 83 59C83 75 67 82 48 82C29 82 14 74 14 59C14 51 18 46 23 42Z" fill="url(#avatar-gradient-body)" stroke="#81776d" stroke-width="1.6"/>
<path d="M25 46Q30 34 38 34M65 34q8 5 10 12" stroke="#f0e9dc" stroke-width="2.7" fill="none" stroke-linecap="round"/>
<path d="M25 57C24 44 34 37 47 38C62 38 73 45 72 59C71 71 60 76 48 76C35 76 25 71 25 57Z" fill="#f3e9db"/>
<g class="familiar-eyes"><ellipse cx="36" cy="55" rx="5.2" ry="6.8" fill="#625b60"/><ellipse cx="60" cy="55" rx="5.2" ry="6.8" fill="#625b60"/><circle cx="34.4" cy="52.5" r="1.7" fill="#fff"/><circle cx="58.4" cy="52.5" r="1.7" fill="#fff"/></g>
<path d="M44 63q4 4 8 0" stroke="#8e6f60" stroke-width="2" stroke-linecap="round" fill="none"/><ellipse cx="29" cy="63" rx="3.8" ry="2" fill="#dfaea0"/><ellipse cx="67" cy="63" rx="3.8" ry="2" fill="#dfaea0"/>
<path d="M48 27C44 24 42 20 43 17C47 16 50 19 50 23C53 18 58 17 60 21C58 26 53 28 48 27Z" fill="#91b697" stroke="#6b8b75" stroke-width="1.2"/>
        `),
    },
    {
        id: "cat",
        label: { zh: "墨玉猫", en: "Night Cat" },
        accent: "#6366f1",
        svg: spiritSvg("#726da1", "#35324f", `
<path d="M22 42L18 18Q18 14 23 17L38 29Q48 25 58 29L73 17Q78 14 78 19L74 42C83 51 82 66 75 73C63 85 34 85 22 74C13 66 13 51 22 42Z" fill="url(#avatar-gradient-body)" stroke="#37344e" stroke-width="1.6" stroke-linejoin="round"/>
<path d="M23 22L34 32L25 37ZM73 22L62 32L71 37Z" fill="#d8a2b8" opacity=".9"/>
<path d="M29 65Q35 61 48 62Q61 61 67 65Q65 76 48 76Q31 76 29 65Z" fill="#aaa5c3" opacity=".8"/>
<g class="familiar-eyes"><ellipse cx="35" cy="51" rx="8" ry="9.5" fill="#f9dc98"/><ellipse cx="61" cy="51" rx="8" ry="9.5" fill="#f9dc98"/><ellipse cx="36" cy="51" rx="3.1" ry="7" fill="#363147"/><ellipse cx="60" cy="51" rx="3.1" ry="7" fill="#363147"/><circle cx="33.5" cy="47" r="2" fill="#fff7db"/><circle cx="57.5" cy="47" r="2" fill="#fff7db"/></g>
<path d="M44 62Q48 59 52 62Q50 66 48 66Q46 66 44 62Z" fill="#e9a0b0"/><path d="M48 66q-4 4-8 1m8-1q4 4 8 1" stroke="#504862" stroke-width="1.5" fill="none" stroke-linecap="round"/>
<path d="M22 60l-7-2m9 8l-9 1m59-7l7-2m-9 8l9 1" fill="none" stroke="#ded2e6" stroke-width="1.5" stroke-linecap="round"/>
<path d="M44 30Q39 35 39 39Q45 35 51 36" fill="none" stroke="#c3b5de" stroke-width="1.6" stroke-linecap="round"/>
        `),
    },
    {
        id: "star",
        label: { zh: "星尘灵", en: "Starlight" },
        accent: "#06b6d4",
        svg: spiritSvg("#fff2ad", "#e9ae49", `
<path d="M48 11C51 11 54 17 57 24L63 34L77 36Q83 37 81 42Q80 45 74 50L65 58L68 72Q70 79 66 82Q63 84 57 80L48 74L37 81Q30 85 27 80Q25 77 28 70L30 58L20 48Q14 43 17 39Q20 36 27 36L33 35L40 19Q44 11 48 11Z" fill="url(#avatar-gradient-body)" stroke="#c58a42" stroke-width="1.6" stroke-linejoin="round"/>
<path d="M48 22l8 16 13 3" fill="none" stroke="#fff7d7" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>
<g class="familiar-eyes"><ellipse cx="37" cy="49" rx="5.2" ry="7.3" fill="#876549"/><ellipse cx="59" cy="49" rx="5.2" ry="7.3" fill="#876549"/><circle cx="35.4" cy="46.8" r="1.65" fill="#fff"/><circle cx="57.4" cy="46.8" r="1.65" fill="#fff"/></g>
<path d="M44 58q4 6 8 0" stroke="#a87747" stroke-width="2.2" stroke-linecap="round" fill="none"/><ellipse cx="30" cy="57" rx="3.9" ry="2" fill="#ecab80"/><ellipse cx="66" cy="57" rx="3.9" ry="2" fill="#ecab80"/>
<path d="M13 24v10m-5-5h10M83 63v12m-6-6h12" stroke="#8fc8cd" stroke-width="2" stroke-linecap="round"/>
        `),
    },
    {
        id: "null",
        label: { zh: "NULL 机", en: "NULL" },
        accent: "#64748b",
        svg: spiritSvg("#8b98b9", "#43465f", `
<path d="M48 14C60 14 74 25 78 41C83 50 81 69 72 77C66 83 58 83 48 81C38 83 30 83 24 77C15 69 13 50 18 41C22 25 36 14 48 14Z" fill="url(#avatar-gradient-body)" stroke="#41455f" stroke-width="1.6"/>
<path d="M48 23C65 23 74 35 74 50C74 67 64 74 48 74C32 74 22 67 22 50C22 35 31 23 48 23Z" fill="#282b43"/>
<path d="M48 30C64 30 69 42 69 53C69 65 58 69 48 69C38 69 27 65 27 53C27 42 32 30 48 30Z" fill="#383951"/>
<path d="M30 32Q38 22 47 22" stroke="#c6cfea" stroke-width="2.4" fill="none" stroke-linecap="round" opacity=".8"/>
<g class="familiar-eyes" fill="#e1d3fb"><path d="M32 49Q36 43 42 46Q45 48 44 53Q42 57 38 57Q33 56 32 53Z"/><path d="M52 53Q51 48 54 46Q60 43 64 49L64 53Q63 56 58 57Q54 57 52 53Z"/><ellipse cx="38" cy="51" rx="1.6" ry="3.2" fill="#72628d"/><ellipse cx="58" cy="51" rx="1.6" ry="3.2" fill="#72628d"/></g>
<path d="M44 61q4-2 8 0" fill="none" stroke="#b8a8d8" stroke-width="1.7" stroke-linecap="round"/>
<path d="M48 13l1-5 5 3-6 5-6-5 5-3Z" fill="#b8c6dc" stroke="#61708c" stroke-width="1.1"/>
<circle cx="48" cy="78" r="1.8" fill="#c2c9e2"/>
        `),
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
