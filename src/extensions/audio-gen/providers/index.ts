/**
 * 声音生成 provider 注册表（同步声效 + 异步音乐 + 同步语音合成三张，互不相交）。
 *
 * 新增同步声效提供商：新建 providers/<id>.ts 实现 SoundProvider（契约见 types.ts
 * 文件头），在下方 REGISTRY 登记一行——工具参数枚举、工具描述、默认提供商
 * 候选与未配置指引全部从本注册表动态派生，其余代码零改动。
 *
 * 新增异步音乐提供商（分钟级后台任务，如 DoubaoMusic）：新建 providers/<id>.ts
 * 实现 MusicTaskProvider（submit 提交即返回 + query 归一化轮询），在下方
 * MUSIC_TASK_REGISTRY 登记一行——轮询任务（music-task.ts）、状态条
 * （ext.music_state）、stop 路由、回执气泡全部零改动。
 *
 * 新增同步语音合成（TTS）提供商：新建 providers/<id>.ts 实现 SpeechProvider，
 * 在下方 SPEECH_REGISTRY 登记一行——generate_speech 的 provider 枚举、工具描述、
 * 默认语音提供商候选与未配置指引全部自动派生。
 *
 * 设置表单的 Tab 是手写声明的（同 tunnel），新提供商需要顺手加一页。
 */
import { deepgramSpeechProvider } from "./deepgram.js";
import { elevenlabsProvider } from "./elevenlabs.js";
import { fishaudioProvider } from "./fishaudio.js";
import { stepaudioProvider } from "./stepaudio.js";
import { stepMusicTaskProvider } from "./stepmusic.js";
import type { MusicTaskProvider, SoundProvider, SpeechProvider } from "./types.js";

/** 同步生成注册表（秒级 HTTP 往返） */
const REGISTRY: readonly SoundProvider[] = [elevenlabsProvider, stepaudioProvider];

/** 异步音乐任务注册表（分钟级后台生成：提交即返回 + durable 轮询，见
 *  ../music-task.ts）。与 REGISTRY 互不相交：同步 provider 不在其中（无 taskId
 *  可轮询），音乐 provider 不在 REGISTRY（同步 generate 契约不适用）。 */
const MUSIC_TASK_REGISTRY: readonly MusicTaskProvider[] = [stepMusicTaskProvider];

/** 同步语音合成（TTS）注册表（与 REGISTRY / MUSIC_TASK_REGISTRY 互不相交） */
const SPEECH_REGISTRY: readonly SpeechProvider[] = [fishaudioProvider, deepgramSpeechProvider];

/** 全部已注册 provider（注册序） */
export function getSoundProviders(): readonly SoundProvider[] {
    return REGISTRY;
}

/** 按 id 查找 provider（工具 provider 参数 / 配置 defaultProvider 的解析） */
export function findSoundProvider(id: string): SoundProvider | undefined {
    return REGISTRY.find((p) => p.id === id);
}

/** 全部已注册的异步音乐 provider（注册序；工具描述/枚举动态派生） */
export function getMusicTaskProviders(): readonly MusicTaskProvider[] {
    return MUSIC_TASK_REGISTRY;
}

/** 按 id 查找异步音乐 provider（工具 provider 分支解析 + 轮询任务查询面适配） */
export function findMusicTaskProvider(id: string): MusicTaskProvider | undefined {
    return MUSIC_TASK_REGISTRY.find((p) => p.id === id);
}

/** 全部已注册的同步语音合成（TTS）provider（注册序；工具描述/枚举/下拉动态派生） */
export function getSpeechProviders(): readonly SpeechProvider[] {
    return SPEECH_REGISTRY;
}

/** 按 id 查找同步语音合成（TTS）provider（generate_speech 工具 provider 参数解析） */
export function findSpeechProvider(id: string): SpeechProvider | undefined {
    return SPEECH_REGISTRY.find((p) => p.id === id);
}
