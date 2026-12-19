/**
 * 视频生成请求的共享归一化工具（渠道无关）：素材地址的类型/空白防御。
 *
 * 语义：「传了但全部无效」不静默退化成文生视频——LLM 拼错地址时必须得到
 * 明确报错（同 image-gen 的 images 参数语义），由各渠道 validate 首步调用。
 */

/** 单个素材地址归一：非字符串报错；trim 后为空报错（「传了但全部无效」不静默
 *  退化成文生视频，同 image-gen 的 images 参数语义） */
export function normalizeSingleMaterial(value: unknown, label: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new Error(`${label} 必须是字符串地址。`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(`${label} 地址全部无效（空白字符串）。`);
    }
    return trimmed;
}

/** 素材地址数组归一：非数组/含非字符串元素报错；trim 过滤空串；过滤后为空且
 *  原数组非空时报错（同上，不静默退化） */
export function normalizeMaterialList(value: unknown, label: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
        throw new Error(`${label} 必须是字符串地址数组。`);
    }
    if (value.some((v) => typeof v !== "string")) {
        throw new Error(`${label} 必须是字符串地址数组。`);
    }
    const list = (value as string[]).map((v) => v.trim()).filter(Boolean);
    if (value.length > 0 && list.length === 0) {
        throw new Error(`${label} 地址全部无效（空白字符串）。`);
    }
    return list;
}
