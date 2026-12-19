/** 群头像图片压缩与 data:image/* 读取工具（客户端 canvas 缩放到 160x160 居中裁切，体积远低于服务端 700KB 上限）。 */
import { GROUP_ICON_MAX_CHARS } from "../types.js";

export { GROUP_ICON_MAX_CHARS };

export async function readGroupIconDataUrl(file: File): Promise<string> {
    if (!file.type.startsWith("image/")) {
        throw new Error("请选择图片文件");
    }
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(file);
    });

    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("解码图片失败"));
            el.src = rawDataUrl;
        });
        const size = 160;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx2d = canvas.getContext("2d");
        if (ctx2d) {
            const minSide = Math.min(img.width, img.height);
            const sx = (img.width - minSide) / 2;
            const sy = (img.height - minSide) / 2;
            ctx2d.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
            const webp = canvas.toDataURL("image/webp", 0.85);
            const compressed = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
            if (compressed.length <= GROUP_ICON_MAX_CHARS) {
                return compressed;
            }
        }
    } catch {
        // 回退原始 dataURL（如 SVG 或无 canvas 环境）
    }

    if (rawDataUrl.length > GROUP_ICON_MAX_CHARS) {
        throw new Error("图片过大，请选择更小的图片");
    }
    return rawDataUrl;
}
