import { describe, it, expect } from "vitest";
import { pairingLink } from "@/extensions/tunnel/ui-src/pairing-link.js";

describe("one-use pairing link", () => {
    const code = "A".repeat(43);
    it("keeps the actual LAN or provider origin and carries only the pair code", () => {
        for (const base of ["http://192.168.0.3:18789", "https://device.example", "https://device.example/prefix/"]) {
            const link = new URL(pairingLink(base, code)!);
            expect(link.origin).toBe(new URL(base).origin);
            expect(link.hash).toBe("#pair=" + code);
            expect(link.search).toBe("");
        }
    });
    it("does not turn credentials, malformed codes or unsafe URLs into a pairing link", () => {
        for (const bad of ["javascript:alert(1)", "https://user:secret@device.example", "https://device.example/?secret=x", "https://device.example/#token=old"]) {
            expect(pairingLink(bad, code)).toBeUndefined();
        }
        expect(pairingLink("https://device.example", "invalid")).toBeUndefined();
    });
});
