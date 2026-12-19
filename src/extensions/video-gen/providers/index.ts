/**
 * video-gen 渠道注册表。
 *
 * 新增渠道：新建 providers/<id>.ts 实现 VideoTaskProvider（契约见 types.ts
 * 文件头），在下方 REGISTRY 登记一行——工具 provider 参数枚举、模型/分辨率/
 * 比例枚举并集、工具描述、默认渠道候选与未配置指引全部从本注册表动态派生；
 * 后台轮询任务按 input.provider 从这里找渠道查询/取消，其余代码零改动。
 *
 * 设置表单的 Tab 是手写声明的（同 audio-gen），新渠道需要顺手加一页。
 */
import { minimaxProvider } from "./minimax.js";
import type { VideoTaskProvider } from "./types.js";

/** 全部已注册渠道（注册序） */
const REGISTRY: readonly VideoTaskProvider[] = [minimaxProvider];

/** 全部已注册渠道（注册序；工具描述/枚举动态派生） */
export function getVideoProviders(): readonly VideoTaskProvider[] {
    return REGISTRY;
}

/** 按 id 查找渠道（工具 provider 参数 / 配置 defaultProvider / 任务输入 provider 的解析） */
export function findVideoProvider(id: string): VideoTaskProvider | undefined {
    return REGISTRY.find((p) => p.id === id);
}
