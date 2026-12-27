import { afterEach, describe, expect, it, vi } from "vitest";
import { loadFeedImages } from "../../../src/extensions/feed/ui-src/images.js";

afterEach(()=>vi.restoreAllMocks());
describe("Feed independent image loading",()=>{
    it("keeps both successes when one image fails",async()=>{
        const create=vi.spyOn(URL,"createObjectURL").mockReturnValueOnce("blob:one").mockReturnValueOnce("blob:two");
        const accept=vi.fn();
        await loadFeedImages(3,async i=>i===1?Promise.reject(new Error("failed")):new Response("file"),()=>true,accept);
        expect(create).toHaveBeenCalledTimes(2);
        expect(accept.mock.calls.map(c=>c[0]).sort()).toEqual([0,2]);
    });
    it("creates no URL for a response reaching an already inactive view",async()=>{
        const create=vi.spyOn(URL,"createObjectURL");
        const accept=vi.fn();
        await loadFeedImages(1,async()=>new Response("file"),()=>false,accept);
        expect(create).not.toHaveBeenCalled();
        expect(accept).not.toHaveBeenCalled();
    });
});
