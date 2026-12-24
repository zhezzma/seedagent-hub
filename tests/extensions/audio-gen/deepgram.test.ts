import { describe, expect, it, vi } from "vitest";
import type { ExtensionHostDomain } from "@seedagent/sdk";
import { deepgramSpeechProvider as provider } from "@/extensions/audio-gen/providers/deepgram.js";
import { synthesizeDeepgramTts } from "@/shared/deepgram-tts.js";

const cfg = { apiKey: "synthetic-tts-secret", endpoint: "api.eu.deepgram.com", defaultVoice: "flux-haoran-zh" };
function socket() {
    let message: (data: string | Uint8Array) => void = () => {};
    let opened: () => void = () => {};
    let closed: (code: number, reason: string) => void = () => {};
    const sent: Array<{type:string;text?:string}> = [];
    const close = vi.fn();
    const ws = {
        send: (data: string) => sent.push(JSON.parse(data)),
        close, ping: vi.fn(),
        onOpen: (f: typeof opened) => { opened = f; return () => {}; },
        onMessage: (f: typeof message) => { message = f; return () => {}; },
        onClose: (f: typeof closed) => { closed = f; return () => {}; },
        onError: () => () => {},
    };
    const create = vi.fn(() => ws) as unknown as ExtensionHostDomain["createWebSocket"];
    return { create, sent, close, ready: () => {opened();message('{"type":"Connected"}');}, frame:(data:Uint8Array)=>message(data), end:()=>message('{"type":"SpeechMetadata"}'), drop:()=>closed(1006,"") };
}

describe("Deepgram TTS over a mock socket", () => {
    it("uses independent auth, speaks and flushes, returns exact WAV framing", async () => {
        const sock=socket();
        const promise=provider.generate({text:"synthetic text"},cfg,undefined,sock.create);
        expect(sock.create).toHaveBeenCalledWith("wss://api.eu.deepgram.com/v2/speak?model=flux-haoran-zh&encoding=linear16&sample_rate=24000",{headers:{Authorization:"Token synthetic-tts-secret"}});
        sock.ready();
        expect(sock.sent).toEqual([{type:"Speak",text:"synthetic text"},{type:"Flush"}]);
        sock.frame(new Uint8Array([1,2])); sock.frame(new Uint8Array([3,4]));sock.end();
        const result=await promise;
        expect(result.ext).toBe("wav");expect(result.mimeType).toBe("audio/wav");
        expect(result.data.toString("ascii",0,4)).toBe("RIFF");
        expect(result.data.readUInt32LE(4)).toBe(40);expect(result.data.readUInt32LE(24)).toBe(24000);
        expect(result.data.readUInt16LE(22)).toBe(1);expect(result.data.readUInt16LE(34)).toBe(16);
        expect(result.data.readUInt32LE(40)).toBe(4);expect([...result.data.subarray(44)]).toEqual([1,2,3,4]);
        expect(sock.close).toHaveBeenCalledTimes(1);
    });
    it("rejects pre-abort, unsupported parameters and invalid endpoint before opening", async()=>{
        const sock=socket(), ctrl=new AbortController();ctrl.abort();
        await expect(provider.generate({text:"test"},cfg,ctrl.signal,sock.create)).rejects.toThrow();
        await expect(provider.generate({text:"test",speed:1},cfg,undefined,sock.create)).rejects.toThrow(/text and voice/);
        await expect(provider.generate({text:"test"},{...cfg,endpoint:"attacker.invalid"},undefined,sock.create)).rejects.toThrow(/endpoint/);
        expect(sock.create).not.toHaveBeenCalled();
    });
    it("abort during synthesis closes once and never returns partial PCM",async()=>{
        const sock=socket(),ctrl=new AbortController();
        const promise=provider.generate({text:"test"},cfg,ctrl.signal,sock.create);
        const failed=expect(promise).rejects.toThrow();
        sock.ready();sock.frame(new Uint8Array([1,2]));ctrl.abort();sock.end();
        await failed;expect(sock.close).toHaveBeenCalledTimes(1);
    });
    it("rejects exceeding byte cap, odd or empty PCM and premature socket close",async()=>{
        for(const mode of ["large","odd","empty","close"]){
            const sock=socket();const promise=provider.generate({text:"test"},cfg,undefined,sock.create);
            const failed=expect(promise).rejects.toThrow();sock.ready();
            if(mode==="large")sock.frame(new Uint8Array(4*1024*1024+2));
            if(mode==="odd")sock.frame(new Uint8Array([1]));
            if(mode==="close")sock.drop();else sock.end();
            await failed;
        }
    });
    it("bounds waiting for ready with timeout and disposes socket",async()=>{
        vi.useFakeTimers();
        try{
            const sock=socket();const result=synthesizeDeepgramTts(sock.create,{apiKey:cfg.apiKey,endpoint:cfg.endpoint,voice:cfg.defaultVoice},"synthetic",undefined,100);
            await vi.advanceTimersByTimeAsync(100);
            expect(await result).toMatchObject({ok:false});expect(sock.close).toHaveBeenCalledTimes(1);
        }finally{vi.useRealTimers();}
    });
});
