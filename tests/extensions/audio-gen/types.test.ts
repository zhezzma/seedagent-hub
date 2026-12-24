/**
 * audio-gen 扩展级类型层测试：
 * - 配置读取（缺省/切片防御）；
 * - pickProvider / pickMusicProvider（F17e+F22e：留空随机、显式默认有效优先、
 *   显式默认未注册或未配置密钥直接报错，绝不静默随机换别家付费渠道）；
 * - D09 三工具参数 schema：generate_sound（同步声效，无 kind / 无音乐参数）与
 *   generate_music（异步音乐，无 kind / 无声效参数）语义纯净隔离，generate_speech 独立。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { config: null as any };
const configApi = { get: () => state.config };

import {
    buildMusicProviderParamDescription,
    buildMusicToolParams,
    buildSoundProviderParamDescription,
    buildSoundToolParams,
    buildSpeechProviderParamDescription,
    buildSpeechToolParams,
    getProviderSettings as _getProviderSettings,
    loadConfig as _loadConfig,
    pickMusicProvider as _pickMusicProvider,
    pickProvider as _pickProvider,
    pickSpeechProvider as _pickSpeechProvider,
} from "@/extensions/audio-gen/types.js";

const loadConfig = () => _loadConfig(configApi);
const getProviderSettings = (id: string) => _getProviderSettings(configApi, id);
const pickProvider = () => _pickProvider(configApi);
const pickMusicProvider = () => _pickMusicProvider(configApi);
const pickSpeechProvider = () => _pickSpeechProvider(configApi);

describe("audio-gen types", () => {
    beforeEach(() => {
        state.config = null;
    });

    describe("配置读取", () => {
        it("无扩展配置时 loadConfig 返回空对象", () => {
            expect(loadConfig()).toEqual({});
        });

        it("getProviderSettings：返回切片；缺失或非对象返回 undefined", () => {
            state.config = { providers: { elevenlabs: { apiKey: "k" }, stepaudio: "corrupted" } };
            expect(getProviderSettings("elevenlabs")).toEqual({ apiKey: "k" });
            expect(getProviderSettings("stepaudio")).toBeUndefined();
            expect(getProviderSettings("stepmusic")).toBeUndefined();
            expect(getProviderSettings("unknown")).toBeUndefined();
        });
    });

    describe("pickProvider（同步声效默认选型：F17e+F22e）", () => {
        it("defaultProvider 留空且无任何已配置 provider 时返回 undefined", () => {
            state.config = { providers: { elevenlabs: {}, stepaudio: {} } };
            expect(pickProvider()).toBeUndefined();
        });

        it("defaultProvider 留空（含空串/空白）时在已配置声效 provider 中随机选择", () => {
            state.config = {
                defaultProvider: "   ",
                providers: { elevenlabs: { apiKey: "el" }, stepaudio: { apiKey: "sf" } },
            };
            for (let i = 0; i < 10; i++) {
                expect(["elevenlabs", "stepaudio"]).toContain(pickProvider()?.id);
            }
        });

        it("defaultProvider 显式配置且已配置密钥时返回该 provider", () => {
            state.config = {
                defaultProvider: "stepaudio",
                providers: { elevenlabs: { apiKey: "el" }, stepaudio: { apiKey: "sf" } },
            };
            expect(pickProvider()?.id).toBe("stepaudio");
        });

        it("defaultProvider 显式配置但未配置密钥时直接报错（不静默随机换别家）", () => {
            state.config = {
                defaultProvider: "stepaudio",
                providers: { elevenlabs: { apiKey: "el" } },
            };
            expect(() => pickProvider()).toThrow(/默认声效提供商 StepAudio（stepaudio）未配置 API 密钥/);
        });

        it("defaultProvider 显式配置但未注册或错填音乐提供商时直接报错（不静默随机换别家）", () => {
            state.config = {
                defaultProvider: "gone",
                providers: { elevenlabs: { apiKey: "el" }, stepaudio: { apiKey: "sf" } },
            };
            expect(() => pickProvider()).toThrow(/默认声效提供商（gone）未注册/);

            state.config = {
                defaultProvider: "stepmusic",
                providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" } },
            };
            expect(() => pickProvider()).toThrow(/默认声效提供商（stepmusic）未注册/);
        });

        it("defaultProvider 留空时 stepmusic（异步后台任务面）绝不进入随机候选", () => {
            state.config = {
                providers: { stepmusic: { apiKey: "sm" } },
            };
            expect(pickProvider()).toBeUndefined();

            state.config = {
                providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" } },
            };
            for (let i = 0; i < 10; i++) {
                expect(pickProvider()?.id).toBe("elevenlabs");
            }
        });
    });

    describe("pickMusicProvider（异步音乐默认选型：F17e+F22e）", () => {
        it("defaultMusicProvider 留空且无已配置音乐 provider 时返回 undefined", () => {
            state.config = { providers: { elevenlabs: { apiKey: "el" }, stepmusic: {} } };
            expect(pickMusicProvider()).toBeUndefined();
        });

        it("defaultMusicProvider 留空时在已配置音乐 provider 中随机选择", () => {
            state.config = { providers: { stepmusic: { apiKey: "sm" } } };
            expect(pickMusicProvider()?.id).toBe("stepmusic");
        });

        it("defaultMusicProvider 显式配置且已配置密钥时返回该 provider", () => {
            state.config = {
                defaultMusicProvider: "stepmusic",
                providers: { stepmusic: { apiKey: "sm" } },
            };
            expect(pickMusicProvider()?.id).toBe("stepmusic");
        });

        it("defaultMusicProvider 显式配置但未配置密钥时直接报错", () => {
            state.config = {
                defaultMusicProvider: "stepmusic",
                providers: { stepmusic: {} },
            };
            expect(() => pickMusicProvider()).toThrow(/默认音乐提供商 StepMusic（stepmusic）未配置 API 密钥/);
        });

        it("defaultMusicProvider 显式配置但未注册或错填声效提供商时直接报错", () => {
            state.config = {
                defaultMusicProvider: "gone",
                providers: { stepmusic: { apiKey: "sm" } },
            };
            expect(() => pickMusicProvider()).toThrow(/默认音乐提供商（gone）未注册/);

            state.config = {
                defaultMusicProvider: "elevenlabs",
                providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" } },
            };
            expect(() => pickMusicProvider()).toThrow(/默认音乐提供商（elevenlabs）未注册/);
        });
    });

    describe("pickSpeechProvider（同步语音默认选型）", () => {
        it("defaultSpeechProvider 留空且无已配置语音 provider 时返回 undefined（声效/音乐不串入）", () => {
            state.config = { providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" }, fishaudio: {} } };
            expect(pickSpeechProvider()).toBeUndefined();
        });

        it("defaultSpeechProvider 留空（含空白）时在已配置语音 provider 中随机选择", () => {
            state.config = { defaultSpeechProvider: "   ", providers: { fishaudio: { apiKey: "fa" } } };
            expect(pickSpeechProvider()?.id).toBe("fishaudio");
        });

        it("defaultSpeechProvider 显式配置且已配置密钥时返回该 provider", () => {
            state.config = {
                defaultSpeechProvider: "fishaudio",
                providers: { fishaudio: { apiKey: "fa" } },
            };
            expect(pickSpeechProvider()?.id).toBe("fishaudio");
        });

        it("defaultSpeechProvider 显式配置但未配置密钥时直接报错", () => {
            state.config = {
                defaultSpeechProvider: "fishaudio",
                providers: { fishaudio: {} },
            };
            expect(() => pickSpeechProvider()).toThrow(/默认语音提供商 Fish Audio（fishaudio）未配置 API 密钥/);
        });

        it("defaultSpeechProvider 显式配置但未注册或错填声效/音乐提供商时直接报错", () => {
            state.config = {
                defaultSpeechProvider: "gone",
                providers: { fishaudio: { apiKey: "fa" } },
            };
            expect(() => pickSpeechProvider()).toThrow(/默认语音提供商（gone）未注册/);

            state.config = {
                defaultSpeechProvider: "elevenlabs",
                providers: { elevenlabs: { apiKey: "el" }, fishaudio: { apiKey: "fa" } },
            };
            expect(() => pickSpeechProvider()).toThrow(/默认语音提供商（elevenlabs）未注册/);

            state.config = {
                defaultSpeechProvider: "stepmusic",
                providers: { stepmusic: { apiKey: "sm" }, fishaudio: { apiKey: "fa" } },
            };
            expect(() => pickSpeechProvider()).toThrow(/默认语音提供商（stepmusic）未注册/);
        });

        it("defaultProvider / defaultMusicProvider 留空时 fishaudio 绝不进入声效或音乐随机候选", () => {
            state.config = { providers: { fishaudio: { apiKey: "fa" } } };
            expect(pickProvider()).toBeUndefined();
            expect(pickMusicProvider()).toBeUndefined();
        });
    });

    describe("D09 三工具参数 schema", () => {
        it("buildSoundToolParams：仅含同步声效提供商与参数，彻底剔除 kind 与全部音乐参数", () => {
            const schema = buildSoundToolParams();
            const props = schema.properties as Record<string, any>;

            expect(props.provider).toMatchObject({ enum: ["elevenlabs", "stepaudio"] });
            expect(props.prompt.type).toBe("string");
            // prompt 可选：StepAudio 多角色场景可只交 scripts（execute 层至少其一校验）
            expect(schema.required ?? []).not.toContain("prompt");

            // ElevenLabs & StepAudio 同步参数齐全
            for (const key of [
                "durationSeconds",
                "promptInfluence",
                "loop",
                "instruction",
                "roles",
                "scripts",
                "pronunciationMap",
                "speed",
                "volume",
            ]) {
                expect(props[key], key).toBeDefined();
            }
            expect(props.loop.description).toContain("无缝循环");
            expect(props.loop.description).not.toContain("v2");

            // 音乐专属参数与 kind 彻底不存在
            for (const forbidden of [
                "kind",
                "lyrics",
                "instrumental",
                "temperature",
                "topP",
                "topK",
                "repetitionPenalty",
                "maxTokens",
                "lyricsRewrite",
                "disableCaptionRewrite",
                "referenceAudioPath",
                "referenceTask",
            ]) {
                expect(props[forbidden], forbidden).toBeUndefined();
            }
        });

        it("buildMusicToolParams：仅含异步音乐提供商与参数，prompt 必填，彻底剔除 kind 与同步声效参数", () => {
            const schema = buildMusicToolParams();
            const props = schema.properties as Record<string, any>;

            expect(props.provider).toMatchObject({ enum: ["stepmusic"] });
            expect(props.prompt.type).toBe("string");
            expect(schema.required).toEqual(["prompt"]);

            // StepMusic 音乐参数齐全
            for (const key of [
                "lyrics",
                "instrumental",
                "temperature",
                "topP",
                "topK",
                "repetitionPenalty",
                "maxTokens",
                "lyricsRewrite",
                "disableCaptionRewrite",
                "referenceAudioPath",
                "referenceTask",
            ]) {
                expect(props[key], key).toBeDefined();
            }
            expect(props.lyrics.description).toContain("[Intro]");
            expect(props.lyrics.description).toContain("互斥");
            expect(props.instrumental.description).toContain("互斥");

            // 同步声效参数与 kind 彻底不存在
            for (const forbidden of [
                "kind",
                "durationSeconds",
                "promptInfluence",
                "loop",
                "instruction",
                "roles",
                "scripts",
                "pronunciationMap",
                "speed",
                "volume",
            ]) {
                expect(props[forbidden], forbidden).toBeUndefined();
            }
        });

        it("provider 参数描述不烘焙配置状态，且同步/音乐两套描述互不串台", () => {
            state.config = { providers: { elevenlabs: { apiKey: "el" }, stepmusic: { apiKey: "sm" } } };

            const soundDesc = buildSoundProviderParamDescription();
            expect(soundDesc).toContain("elevenlabs（ElevenLabs）：");
            expect(soundDesc).toContain("stepaudio（StepAudio）：");
            expect(soundDesc).not.toContain("stepmusic");
            expect(soundDesc).not.toContain("，已配置）");
            expect(soundDesc).not.toContain("，未配置）");

            const musicDesc = buildMusicProviderParamDescription();
            expect(musicDesc).toContain("stepmusic（StepMusic）：");
            expect(musicDesc).toContain("提交后立即返回，完成后自动注入会话");
            expect(musicDesc).not.toContain("elevenlabs");
            expect(musicDesc).not.toContain("stepaudio（");
            expect(musicDesc).not.toContain("fishaudio");
            expect(musicDesc).not.toContain("，已配置）");
            expect(musicDesc).not.toContain("，未配置）");

            expect(soundDesc).not.toContain("fishaudio");

            const speechDesc = buildSpeechProviderParamDescription();
            expect(speechDesc).toContain("fishaudio（Fish Audio）：");
            expect(speechDesc).not.toContain("elevenlabs");
            expect(speechDesc).not.toContain("stepaudio（");
            expect(speechDesc).not.toContain("stepmusic");
            expect(speechDesc).not.toContain("，已配置）");
            expect(speechDesc).not.toContain("，未配置）");
        });

        it("buildSpeechToolParams：仅含同步语音提供商与 TTS 参数，text 必填，彻底隔离声效与音乐参数", () => {
            const schema = buildSpeechToolParams();
            const props = schema.properties as Record<string, any>;

            expect(props.provider).toMatchObject({ enum: ["fishaudio","deepgram"] });
            expect(props.text.type).toBe("string");
            expect(schema.required).toEqual(["text"]);

            for (const key of ["voice", "speed", "volumeDb", "temperature", "topP"]) {
                expect(props[key], key).toBeDefined();
            }
            expect(props.volumeDb.description).toContain("仅 Fish Audio：");
            expect(props.temperature.description).toContain("仅 Fish Audio：");
            expect(props.topP.description).toContain("仅 Fish Audio：");

            for (const forbidden of [
                "prompt",
                "lyrics",
                "instrumental",
                "durationSeconds",
                "roles",
                "scripts",
                "volume",
                "referenceId",
            ]) {
                expect(props[forbidden], forbidden).toBeUndefined();
            }
        });
    });
});
