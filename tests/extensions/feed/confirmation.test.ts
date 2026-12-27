import { expect, it, vi } from "vitest";
import { modelDescription, researchConfirm, type FeedStatus } from "../../../src/extensions/feed/ui-src/api.js";
import type { ExtensionHostContext } from "@seedagent/sdk/ui";

it("uses the saved custom model for manual research and draft model for plan confirmation",async()=>{
    const confirm=vi.fn(async(_options:{message:string})=>true);
    const ctx={ui:{confirm}} as unknown as ExtensionHostContext;
    const status={agents:[{id:"agent",name:"测试"}],settings:{model:"provider/saved"}} as FeedStatus;
    await researchConfirm(ctx,status,"agent");
    await researchConfirm(ctx,status,"agent",true,"provider/draft");
    await researchConfirm(ctx,status,"agent",true,null);
    expect(confirm.mock.calls.map(([v])=>v.message)).toEqual([
        expect.stringContaining("provider/saved"),expect.stringContaining("provider/draft"),expect.stringContaining("默认模型")
    ]);
    expect(modelDescription("provider/custom")).not.toContain("默认模型");
});
