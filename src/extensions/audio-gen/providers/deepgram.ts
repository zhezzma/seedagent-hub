import {
    DEEPGRAM_ENDPOINTS, DEFAULT_DEEPGRAM_ENDPOINT, DEFAULT_DEEPGRAM_TTS_VOICE,
    DEEPGRAM_TTS_VOICES, validateDeepgramApiKey, synthesizeDeepgramTts,
} from "../../../shared/deepgram-tts.js";
import type { SpeechProvider, SoundProviderSettings } from "./types.js";

const textValue = (value: unknown, fallback = "") =>
    typeof value === "string" && value.trim() ? value.trim() : fallback;

export function resolveDeepgramSettings(settings: SoundProviderSettings | undefined) {
    return {
        apiKey: textValue(settings?.apiKey),
        endpoint: textValue(settings?.endpoint, DEFAULT_DEEPGRAM_ENDPOINT),
        defaultVoice: textValue(settings?.defaultVoice, DEFAULT_DEEPGRAM_TTS_VOICE),
    };
}

export const deepgramSpeechProvider: SpeechProvider = {
    id: "deepgram",
    label: "Deepgram Flux",
    defaultBaseUrl: DEFAULT_DEEPGRAM_ENDPOINT,
    description: "Text to speech via Deepgram Flux /v2/speak; 24kHz mono WAV. Supports text and voice only (no speed, volumeDb, temperature or topP).",
    isConfigured(settings) {
        const cfg = resolveDeepgramSettings(settings);
        return !validateDeepgramApiKey(cfg.apiKey, "TTS");
    },
    async generate(request, settings, signal, createWebSocket) {
        signal?.throwIfAborted();
        const cfg = resolveDeepgramSettings(settings);
        const keyError = validateDeepgramApiKey(cfg.apiKey, "TTS");
        if (keyError) throw Error(keyError);
        if (!(DEEPGRAM_ENDPOINTS as readonly string[]).includes(cfg.endpoint)) throw Error("Invalid Deepgram endpoint");
        if ([request.speed, request.volumeDb, request.temperature, request.topP].some(value => value !== undefined)) {
            throw Error("Deepgram supports text and voice only; omit speed, volumeDb, temperature and topP.");
        }
        const voice = request.voice?.trim() || cfg.defaultVoice;
        if (!DEEPGRAM_TTS_VOICES.some(option => option.value === voice)) throw Error("Unsupported Deepgram Flux voice");
        if (!createWebSocket) throw Error("Deepgram WebSocket transport unavailable");
        const result = await synthesizeDeepgramTts(createWebSocket, { apiKey: cfg.apiKey, endpoint: cfg.endpoint, voice }, request.text, signal, 120_000);
        signal?.throwIfAborted();
        if (!result.ok) throw Error("Deepgram TTS failed: no complete audio received within synthesis limits");
        const pcm = result.pcm;
        const wav = Buffer.alloc(44 + pcm.byteLength);
        wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVE", 8);
        wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22); wav.writeUInt32LE(result.sampleRate, 24);
        wav.writeUInt32LE(result.sampleRate * 2, 28); wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(pcm.byteLength, 40);
        wav.set(pcm, 44);
        return { ext: "wav", mimeType: "audio/wav", data: wav };
    },
};
