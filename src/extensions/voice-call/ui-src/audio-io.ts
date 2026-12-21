/**
 * audio-io.ts — 浏览器端全双工 PCM 音频引擎：
 * - 麦克风采集（16kHz linear16，80ms = 1280 样本 / 2560B）：
 *   开启 echoCancellation + autoGainControl，关闭 noiseSuppression（避免切掉中文轻辅音），
 *   优先走内联 Blob AudioWorklet，兼容旧 WebView 自动降级 ScriptProcessorNode。
 * - AI 语音播放（24kHz linear16）：
 *   AudioBufferSourceNode 无缝调度播放队列，支持 0ms 瞬时清队（打断）与实时 RMS 声波电平。
 * - 移动端解锁：必须在点击事件同步调用 `unlockAudio()` 创建/resume AudioContext。
 */

const INPUT_TARGET_RATE = 16000;
const INPUT_FRAME_SAMPLES = 1280; // 80ms @ 16kHz（Deepgram Flux 推荐 80ms 帧）
const OUTPUT_SAMPLE_RATE = 24000;

const WORKLET_CODE = `
class VoiceCaptureProcessor extends AudioWorkletProcessor {
    process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch && ch.length) {
            const copy = new Float32Array(ch.length);
            copy.set(ch);
            this.port.postMessage(copy, [copy.buffer]);
        }
        return true;
    }
}
registerProcessor('voice-capture-processor', VoiceCaptureProcessor);
`;

export interface AudioIoCallbacks {
    onMicFrame: (pcm16k: Uint8Array) => void;
    onMicLevel: (level: number) => void;
    onAiLevel: (level: number) => void;
    onPlaybackProgress?: (playedMs: number) => void;
    /** 浏览器音频播放队列自然播空时回调（供服务端/前端收敛 speaking 状态）。 */
    onPlaybackIdle?: () => void;
}

export class VoiceAudioIO {
    private audioCtx: AudioContext | null = null;
    private mediaStream: MediaStream | null = null;
    private sourceNode: MediaStreamAudioSourceNode | null = null;
    private captureNode: AudioNode | null = null;
    private silentGain: GainNode | null = null;
    private workletUrl: string | null = null;
    private disposed = false;

    // 重采样（保留原始采样率连续缓冲与分数相位，避免 48k/44.1k 每 128 样本丢样产生音高/时序漂移）
    private rawInputBuf = new Float32Array(0);
    private resamplePhase = 0;
    private pendingSamples = new Float32Array(0);
    private muted = false;

    // AI 播放队列
    private activeSources = new Set<AudioBufferSourceNode>();
    /** 跨 WS 二进制帧奇数尾字节残留，防止 int16 采样错位变成白噪。 */
    private leftoverPcmByte: number | null = null;
    private nextPlayTime = 0;
    private playbackOriginTime = 0;
    private outputAnalyser: AnalyserNode | null = null;
    private analyserBuf: Float32Array<ArrayBuffer> | null = null;
    private meterRaf: number | null = null;
    private lastProgressSentAt = 0;

    constructor(private readonly cb: AudioIoCallbacks) {}

    /** 在用户手势的同步调用栈内调用，确保 iOS / Android WebView 解锁音频输出。 */
    unlockAudio(): void {
        const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtor) throw new Error("当前浏览器不支持 Web Audio API");
        if (!this.audioCtx || this.audioCtx.state === "closed") {
            this.audioCtx = new AudioCtor({ latencyHint: "interactive" });
            this.outputAnalyser = this.audioCtx.createAnalyser();
            this.outputAnalyser.fftSize = 256;
            this.outputAnalyser.connect(this.audioCtx.destination);
            this.analyserBuf = new Float32Array(new ArrayBuffer(this.outputAnalyser.fftSize * 4));
        }
        if (this.audioCtx.state === "suspended") {
            void this.audioCtx.resume();
        }
    }

    async startCapture(): Promise<void> {
        if (this.disposed) return;
        if (!this.audioCtx) this.unlockAudio();
        const ctx = this.audioCtx!;
        if (ctx.state === "suspended") await ctx.resume();
        if (this.disposed) return;

        if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error("当前环境不支持麦克风权限（需 HTTPS 或本地安全上下文）");
        }

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,
                autoGainControl: true,
                noiseSuppression: false,
            },
        });
        // 等待麦克风授权期间用户可能已挂断，立刻释放音轨避免红点残留
        if (this.disposed) {
            for (const track of stream.getTracks()) track.stop();
            return;
        }
        this.mediaStream = stream;

        const source = ctx.createMediaStreamSource(stream);
        this.sourceNode = source;
        // 静音输出汇，保证 AudioWorklet / ScriptProcessor 持续拉流且不产生回声
        const silent = ctx.createGain();
        silent.gain.value = 0;
        silent.connect(ctx.destination);
        this.silentGain = silent;

        const inputRate = ctx.sampleRate;
        const onFloatChunk = (chunk: Float32Array) => this.handleInputChunk(chunk, inputRate);

        let attachedWorklet = false;
        if (ctx.audioWorklet && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
            let blobUrl: string | null = null;
            try {
                const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
                blobUrl = URL.createObjectURL(blob);
                this.workletUrl = blobUrl;
                await ctx.audioWorklet.addModule(blobUrl);
                if (this.disposed) return;
                const worklet = new AudioWorkletNode(ctx, "voice-capture-processor", {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    channelCount: 1,
                });
                worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
                    if (ev.data instanceof Float32Array) onFloatChunk(ev.data);
                };
                source.connect(worklet);
                worklet.connect(silent);
                this.captureNode = worklet;
                attachedWorklet = true;
            } catch {
                // 部分 WebView/CSP 不允许 Blob AudioWorklet，回落到 ScriptProcessorNode
                if (blobUrl) {
                    URL.revokeObjectURL(blobUrl);
                    if (this.workletUrl === blobUrl) this.workletUrl = null;
                }
                if (this.disposed) return;
            }
        }

        if (!attachedWorklet && !this.disposed) {
            const processor = ctx.createScriptProcessor(2048, 1, 1);
            processor.onaudioprocess = (ev) => {
                // 复制一份独立副本避免浏览器复用 inputBuffer 造成别名污染，并清零输出防杂音
                const outBuf = ev.outputBuffer.getChannelData(0);
                outBuf.fill(0);
                onFloatChunk(new Float32Array(ev.inputBuffer.getChannelData(0)));
            };
            source.connect(processor);
            processor.connect(silent);
            this.captureNode = processor;
        }

        if (!this.disposed) this.startAiMeterLoop();
    }

    setMuted(muted: boolean): void {
        this.muted = muted;
        if (muted) {
            this.rawInputBuf = new Float32Array(0);
            this.resamplePhase = 0;
            this.pendingSamples = new Float32Array(0);
            this.cb.onMicLevel(0);
        }
    }

    /** 播放一帧服务端下发的 24kHz linear16 PCM 音频（容忍跨帧奇数拆包）。 */
    enqueuePcm24k(pcmBytes: Uint8Array): void {
        const ctx = this.audioCtx;
        if (!ctx || !this.outputAnalyser || pcmBytes.byteLength === 0) return;
        if (ctx.state === "suspended") void ctx.resume();

        let bytes = pcmBytes;
        if (this.leftoverPcmByte !== null) {
            const merged = new Uint8Array(pcmBytes.byteLength + 1);
            merged[0] = this.leftoverPcmByte;
            merged.set(pcmBytes, 1);
            this.leftoverPcmByte = null;
            bytes = merged;
        }
        if ((bytes.byteLength & 1) === 1) {
            this.leftoverPcmByte = bytes[bytes.byteLength - 1]!;
            bytes = bytes.subarray(0, bytes.byteLength - 1);
        }
        if (bytes.byteLength < 2) return;

        const sampleCount = bytes.byteLength >> 1;
        const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
        const audioBuffer = ctx.createBuffer(1, sampleCount, OUTPUT_SAMPLE_RATE);
        const channel = audioBuffer.getChannelData(0);
        for (let i = 0; i < sampleCount; i++) {
            channel[i] = view.getInt16(i * 2, true) / 32768;
        }

        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(this.outputAnalyser);

        const now = ctx.currentTime;
        if (this.activeSources.size === 0 || this.nextPlayTime < now) {
            // 新起一轮或发生欠载时留 15ms 微缓冲防咔哒声
            this.nextPlayTime = now + 0.015;
            if (this.activeSources.size === 0) {
                this.playbackOriginTime = this.nextPlayTime;
            }
        }
        src.start(this.nextPlayTime);
        this.nextPlayTime += audioBuffer.duration;

        this.activeSources.add(src);
        src.onended = () => {
            this.activeSources.delete(src);
            src.disconnect();
            if (this.activeSources.size === 0 && !this.disposed) {
                this.nextPlayTime = 0;
                this.playbackOriginTime = 0;
                this.cb.onAiLevel(0);
                this.cb.onPlaybackIdle?.();
            }
        };
    }

    /** 立即清零播放队列（Barge-in / Interrupt），返回当前已播放估算毫秒。 */
    clearPlayback(): number {
        const playedMs = this.getPlayedMs();
        for (const src of this.activeSources) {
            try {
                src.onended = null;
                src.stop();
                src.disconnect();
            } catch {
                // ignore
            }
        }
        this.activeSources.clear();
        this.leftoverPcmByte = null;
        this.nextPlayTime = 0;
        this.playbackOriginTime = 0;
        this.cb.onAiLevel(0);
        return playedMs;
    }

    get isPlaying(): boolean {
        return this.activeSources.size > 0;
    }

    getPlayedMs(): number {
        if (!this.audioCtx || this.activeSources.size === 0 || this.playbackOriginTime <= 0) return 0;
        return Math.max(0, Math.round((this.audioCtx.currentTime - this.playbackOriginTime) * 1000));
    }

    dispose(): void {
        this.disposed = true;
        if (this.meterRaf !== null) {
            cancelAnimationFrame(this.meterRaf);
            this.meterRaf = null;
        }
        this.clearPlayback();
        try { this.captureNode?.disconnect(); } catch { /* ignore */ }
        try { this.sourceNode?.disconnect(); } catch { /* ignore */ }
        try { this.silentGain?.disconnect(); } catch { /* ignore */ }
        this.captureNode = null;
        this.sourceNode = null;
        this.silentGain = null;

        if (this.mediaStream) {
            for (const track of this.mediaStream.getTracks()) track.stop();
            this.mediaStream = null;
        }
        if (this.workletUrl) {
            URL.revokeObjectURL(this.workletUrl);
            this.workletUrl = null;
        }
        if (this.audioCtx) {
            void this.audioCtx.close().catch(() => {});
            this.audioCtx = null;
        }
        this.outputAnalyser = null;
        this.analyserBuf = null;
        this.rawInputBuf = new Float32Array(0);
        this.resamplePhase = 0;
        this.pendingSamples = new Float32Array(0);
        this.cb.onMicLevel(0);
        this.cb.onAiLevel(0);
    }

    private handleInputChunk(input: Float32Array, sourceRate: number): void {
        if (this.muted || this.disposed) return;

        // 计算平滑 RMS 电平（0~1）供声波球跳动
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) {
            const v = input[i]!;
            sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / Math.max(1, input.length));
        this.cb.onMicLevel(Math.min(1, rms * 4.5));

        const resampled = this.resampleContinuous(input, sourceRate, INPUT_TARGET_RATE);
        if (resampled.length === 0) return;

        const merged = new Float32Array(this.pendingSamples.length + resampled.length);
        merged.set(this.pendingSamples, 0);
        merged.set(resampled, this.pendingSamples.length);

        let offset = 0;
        while (merged.length - offset >= INPUT_FRAME_SAMPLES) {
            const frame = merged.subarray(offset, offset + INPUT_FRAME_SAMPLES);
            offset += INPUT_FRAME_SAMPLES;
            this.cb.onMicFrame(float32ToLinear16(frame));
        }
        this.pendingSamples = merged.slice(offset);
    }

    /** 跨 chunk 保持连续分数相位线性重采样，确保 48kHz / 44.1kHz 下零丢样、零越界 NaN。 */
    private resampleContinuous(input: Float32Array, fromRate: number, toRate: number): Float32Array {
        const res = resampleContinuousStep(this.rawInputBuf, this.resamplePhase, input, fromRate, toRate);
        this.rawInputBuf = res.tail;
        this.resamplePhase = res.phase;
        return res.out;
    }

    private startAiMeterLoop(): void {
        const tick = () => {
            if (!this.audioCtx || !this.outputAnalyser || !this.analyserBuf) return;
            if (this.activeSources.size > 0) {
                this.outputAnalyser.getFloatTimeDomainData(this.analyserBuf);
                let sumSq = 0;
                for (let i = 0; i < this.analyserBuf.length; i++) {
                    const v = this.analyserBuf[i]!;
                    sumSq += v * v;
                }
                const rms = Math.sqrt(sumSq / this.analyserBuf.length);
                this.cb.onAiLevel(Math.min(1, rms * 4.0));

                const now = performance.now();
                if (this.cb.onPlaybackProgress && now - this.lastProgressSentAt >= 300) {
                    this.lastProgressSentAt = now;
                    this.cb.onPlaybackProgress(this.getPlayedMs());
                }
            } else {
                this.cb.onAiLevel(0);
            }
            this.meterRaf = requestAnimationFrame(tick);
        };
        this.meterRaf = requestAnimationFrame(tick);
    }
}

/**
 * 连续分数相位线性重采样单步纯函数（导出供单测验证 48kHz/44.1kHz 跨块无漂移与无越界 NaN）：
 * - 严格保证 pos < combined.length - 1，使 idx 与 idx + 1 均在有效索引内；
 * - consumed 钳制在 combined.length 内，保留超出本块末尾的剩余相位供下一块衔接。
 */
export function resampleContinuousStep(
    prevTail: Float32Array,
    prevPhase: number,
    input: Float32Array,
    fromRate: number,
    toRate: number,
): { out: Float32Array; tail: Float32Array; phase: number } {
    if (fromRate === toRate) {
        return { out: input, tail: new Float32Array(0), phase: 0 };
    }
    const combined = new Float32Array(prevTail.length + input.length);
    combined.set(prevTail, 0);
    combined.set(input, prevTail.length);

    const ratio = fromRate / toRate;
    const maxPos = combined.length - 1;
    if (maxPos <= 0 || prevPhase >= maxPos) {
        const consumed = Math.min(combined.length, Math.floor(prevPhase));
        return {
            out: new Float32Array(0),
            tail: combined.slice(consumed),
            phase: prevPhase - consumed,
        };
    }

    const outCount = Math.ceil((maxPos - prevPhase) / ratio);
    const out = new Float32Array(outCount);
    let pos = prevPhase;
    for (let i = 0; i < outCount; i++) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const s0 = combined[idx]!;
        const s1 = combined[idx + 1] ?? s0;
        out[i] = s0 + (s1 - s0) * frac;
        pos += ratio;
    }

    const consumed = Math.min(combined.length, Math.floor(pos));
    return {
        out,
        tail: combined.slice(consumed),
        phase: pos - consumed,
    };
}

function float32ToLinear16(input: Float32Array): Uint8Array {
    const buf = new ArrayBuffer(input.length * 2);
    const view = new DataView(buf);
    for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]!));
        view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(buf);
}
