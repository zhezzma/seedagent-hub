import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { canResearch, modelDescription, researchConfirm, type FeedStatus } from "../../../src/extensions/feed/ui-src/api.js";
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

it("reading entry only reads published data; its update starts research only after explicit confirmation",async()=>{
    const source=readFileSync(new URL("../../../src/extensions/feed/ui-src/FeedPage.vue",import.meta.url),"utf8");
    const body=source.slice(source.indexOf("async function runNow("),source.indexOf("async function favorite("));
    const initial=source.match(/function initial\(\)\{[^\n]+\}/)?.[0];
    const gate=source.match(/const canUpdate=computed\([^\n]+\);/)?.[0];
    expect(initial).toBeTruthy();expect(gate).toBeTruthy();
    const status={value:{canManage:true,searchAvailable:true,settingsVersion:7,activeRun:null as null|{id:string},agents:[{id:"a",name:"Fixture"}],settings:{agentId:"a",interests:"example",model:"provider/saved",sources:[]}}};
    const busy={value:false},confirm=vi.fn(async()=>false),ctx={ui:{confirm,toast:{error:vi.fn()}}};
    const post=vi.fn(async()=>({status:{...status.value,activeRun:{id:"synthetic"}}}));
    const refreshStatus=vi.fn(),loadPosts=vi.fn(),startTimer=vi.fn();
    const dependencies={status,busy,canManage:{value:true},currentRun:{get value(){return status.value.activeRun}},computed:(get:()=>boolean)=>({get value(){return get()}}),ctx,researchConfirm,canResearch,post,refreshStatus,loadPosts,startTimer,current:()=>true};
    const js=ts.transpileModule("let seq=0;\n"+gate+"\n"+body+"\n"+initial,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const actions=new Function(...Object.keys(dependencies),js+"\nreturn {runNow,initial,canUpdate}")(...Object.values(dependencies));
    actions.initial();expect(refreshStatus).toHaveBeenCalledOnce();expect(loadPosts).toHaveBeenCalledWith("refresh");expect(post).not.toHaveBeenCalled();
    await actions.runNow();expect(confirm).toHaveBeenCalledOnce();expect(post).not.toHaveBeenCalled();
    status.value.agents=[];expect(actions.canUpdate.value).toBe(false);await actions.runNow();expect(confirm).toHaveBeenCalledOnce();
    status.value.agents=[{id:"a",name:"Fixture"}];
    confirm.mockImplementationOnce(async()=>{status.value={...status.value,settingsVersion:8};return true});
    await actions.runNow();
    expect(post).toHaveBeenCalledExactlyOnceWith(ctx,"/refresh",{version:7});expect(actions.canUpdate.value).toBe(false);
    await actions.runNow();expect(post).toHaveBeenCalledOnce();
});

it("a confirmed settings save discards a GET that was already in flight",async()=>{
    const source=readFileSync(new URL("../../../src/extensions/feed/ui-src/FeedSettings.vue",import.meta.url),"utf8");
    const refresh=source.slice(source.indexOf("function apply("),source.indexOf("async function history("));
    const save=source.slice(source.indexOf("async function save("),source.indexOf("async function runNow("));
    const stale={canManage:true,searchAvailable:true,agents:[{id:"a",name:"Fixture"}],settings:{interests:"old interests",researchPrompt:"old strategy",enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,agentId:"a",model:null,sources:[]}};
    const saved={...stale,settings:{...stale.settings,researchPrompt:"new strategy",researchTimeoutMinutes:12}};
    const status={value:stale},draft={value:{...saved.settings,model:"",count:1}};
    const oldGet=Promise.withResolvers<typeof stale>();
    let statusReads=0;
    const get=vi.fn((_ctx:unknown,path:string)=>path==="/models"?Promise.resolve({groups:[]}):++statusReads===1?oldGet.promise:Promise.resolve(saved));
    const put=vi.fn(async()=>saved);
    const deps={status,draft,storedTimes:{value:["08:00"]},dirtyFields:{value:new Set(["researchPrompt","researchTimeoutMinutes"])},canManage:{value:true},canSave:{value:true},loading:{value:false},error:{value:""},note:{value:""},noteKind:{value:""},busy:{value:false},modelGroups:{value:[]},ctx:{},get,put,canResearch,current:()=>true,computedTimes:{value:["08:00"]}};
    const js=ts.transpileModule("let sequence=0;\n"+refresh+"\n"+save,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const actions=new Function(...Object.keys(deps),js+"\nreturn {refresh,save}")(...Object.values(deps));
    const pending=actions.refresh();
    await actions.save();expect(put).toHaveBeenCalledExactlyOnceWith(deps.ctx,"/settings",{researchPrompt:"new strategy",researchTimeoutMinutes:12});
    oldGet.resolve(stale);await pending;
    expect(status.value.settings.researchPrompt).toBe("new strategy");
    expect(draft.value.researchPrompt).toBe("new strategy");
    expect(draft.value.researchTimeoutMinutes).toBe(12);expect(source).toContain('v-model.number="draft.researchTimeoutMinutes"');
});
