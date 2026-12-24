import { describe, expect, it } from "vitest";
import { portAccessUrl } from "@/extensions/project-runtime/ui-src/port-link.js";
const row = { port: 5173, localUrl: "http://127.0.0.2:5173/", lanUrls: ["http://192.168.1.10:5173/"] };
describe("verified project listener links", () => {
    it("uses actual loopback as the private relay target and keeps LAN-only direct access", () => {
        expect(portAccessUrl(row, "http://127.0.0.2:18789", false)).toBe(row.localUrl);
        expect(portAccessUrl(row, "http://localhost:18789", true)).toBe(row.localUrl);
        expect(portAccessUrl(row, "http://192.168.1.10:18789", true)).toBe(row.localUrl);
        expect(portAccessUrl(row, "https://127.evil:18789", false)).toBe(row.localUrl);
        expect(portAccessUrl(row, "https://remote.example:18789", false)).toBe(row.localUrl);
        expect(portAccessUrl(row, "http://192.168.1.11:18789", false)).toBe(row.localUrl);
        expect(portAccessUrl({...row,localUrl:null},"http://192.168.1.10:18789",true)).toBe(row.lanUrls[0]);
        expect(portAccessUrl({...row,localUrl:null},"https://remote.example",true)).toBeUndefined();
    });
    it("rejects invented domains, different ports and credential-bearing links even on desktop", () => {
        expect(portAccessUrl({ port: 5173, localUrl: "http://127.0.0.2:6666/", lanUrls: ["http://evil.example:5173/", "http://user@192.168.1.10:5173/"] }, "http://127.0.0.1:18789", false)).toBeUndefined();
    });
});
import { previewAddress } from "@/extensions/project-runtime/ui-src/port-link.js";
describe("manual browser preview address", () => {
    const gateway = "http://127.0.0.1:18789";
    it("accepts explicit HTTP(S) and conventional bare numeric host:port", () => {
        expect(previewAddress("localhost:8080", gateway, false)).toEqual({url:"http://localhost:8080/"});
        expect(previewAddress("http://127.0.0.2:5000/path", gateway, false)).toEqual({url:"http://127.0.0.2:5000/path"});
        expect(previewAddress("https://example.org/a?q=1#b", gateway, false)).toEqual({url:"https://example.org/a?q=1#b"});
    });
    it("rejects unsafe schemes, credentials and the gateway itself", () => {
        for (const value of ["javascript:alert(1)", "data:text/html,hi", "file:///C:/x", "https://user:pass@example.org", "//example.org", "http://x\\@y"]) {
            expect(previewAddress(value,gateway,false)).toEqual({error:"invalid"});
        }
        expect(previewAddress(gateway,gateway,false)).toEqual({error:"gateway"});
        expect(previewAddress("http://localhost:18789",gateway,false)).toEqual({error:"gateway"});
        expect(previewAddress("http://localhost.:18789",gateway,false)).toEqual({error:"gateway"});
        expect(previewAddress("http://[::ffff:127.0.0.1]:18789",gateway,false)).toEqual({error:"gateway"});
        expect(previewAddress("http://localhost:80","http://127.0.0.1",false)).toEqual({error:"gateway"});
    });
    it("explicitly relays mobile/remote loopback rather than navigating it directly", () => {
        expect(previewAddress("localhost:8080",gateway,true)).toEqual({url:"http://localhost:8080/",relay:true});
        expect(previewAddress("http://localhost.:8080",gateway,true)).toEqual({url:"http://localhost.:8080/",relay:true});
        expect(previewAddress("http://[::ffff:127.0.0.1]:8080",gateway,true)).toEqual({url:"http://[::ffff:7f00:1]:8080/",relay:true});
        expect(previewAddress("http://[::ffff:127.9.0.0]:8080","https://remote.example",false)).toEqual({url:"http://[::ffff:7f09:0]:8080/",relay:true});
        expect(previewAddress("http://[::ffff:192.168.1.1]:8080",gateway,true)).toEqual({url:"http://[::ffff:c0a8:101]:8080/"});
        expect(previewAddress("http://127.0.0.2:8080","https://remote.example",false)).toEqual({url:"http://127.0.0.2:8080/",relay:true});
        expect(previewAddress("http://[::1]:8080","http://192.168.1.10:18789",true)).toEqual({url:"http://[::1]:8080/",relay:true});
        expect(previewAddress("192.168.1.10:8080","http://192.168.1.10:18789",true)).toEqual({url:"http://192.168.1.10:8080/"});
        expect(previewAddress("https://127.evil:8080","http://192.168.1.10:18789",true)).toEqual({url:"https://127.evil:8080/"});
    });
});
