import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { canResearch, modelDescription, researchConfirm, settingsFailure, type FeedSettings, type FeedStatus } from "../../../src/extensions/feed/ui-src/api.js";
import type { ExtensionHostContext } from "@seedagent/sdk/ui";
import { MAX_RESEARCH_TIMEOUT_MINUTES } from "../../../src/extensions/feed/types.js";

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
function sourceOf(file:string){return readFileSync(new URL("../../../src/extensions/feed/ui-src/"+file,import.meta.url),"utf8");}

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
    const save=source.slice(source.indexOf("function changed("),source.indexOf("async function runNow("));
    const stale={canManage:true,searchAvailable:true,agents:[{id:"a",name:"Fixture"}],settings:{interests:"old interests",researchPrompt:"old strategy",enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,agentId:"a",model:null,sources:[],focusExcludedAgents:[]}};
    const saved={...stale,settings:{...stale.settings,researchPrompt:"new strategy",researchTimeoutMinutes:12}};
    const status={value:stale},draft={value:{...saved.settings,model:"",count:1}};
    const oldGet=Promise.withResolvers<typeof stale>();
    let statusReads=0;
    const get=vi.fn((_ctx:unknown,path:string)=>path==="/models"?Promise.resolve({groups:[]}):++statusReads===1?oldGet.promise:Promise.resolve(saved));
    const put=vi.fn(async()=>saved);
    const deps={status,draft,storedTimes:{value:["08:00"]},dirtyFields:{value:new Set(["researchPrompt","researchTimeoutMinutes"])},canManage:{value:true},canSave:{value:true},loading:{value:false},error:{value:""},note:{value:""},noteKind:{value:""},busy:{value:false},saveError:{value:""},modelGroups:{value:[]},ctx:{},get,put,canResearch,settingsFailure,current:()=>true,computedTimes:{value:["08:00"]}};
    const js=ts.transpileModule("let sequence=0;\n"+refresh+"\n"+save,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const actions=new Function(...Object.keys(deps),js+"\nreturn {refresh,save}")(...Object.values(deps));
    const pending=actions.refresh();
    await actions.save();expect(put).toHaveBeenCalledExactlyOnceWith(deps.ctx,"/settings",{researchPrompt:"new strategy",researchTimeoutMinutes:12});
    oldGet.resolve(stale);await pending;
    expect(status.value.settings.researchPrompt).toBe("new strategy");
    expect(draft.value.researchPrompt).toBe("new strategy");
    expect(draft.value.researchTimeoutMinutes).toBe(12);expect(source).toContain('v-model.number="draft.researchTimeoutMinutes"');
});

/** Runs the real apply/refresh and the draft/save handlers of FeedSettings.vue against mocked host calls. */
function settingsActions(initial:FeedStatus,put:ReturnType<typeof vi.fn>,get:(path:string)=>Promise<unknown>=async()=>initial){
    const source=sourceOf("FeedSettings.vue");
    const refresh=source.slice(source.indexOf("function apply("),source.indexOf("async function history("));
    const handlers=source.slice(source.indexOf("function changed("),source.indexOf("async function runNow("));
    const status={value:initial},draft={value:{...initial.settings,model:initial.settings.model??"",count:1}};
    const confirm=vi.fn(async()=>true);
    const deps={status,draft,dirtyFields:{value:new Set<string>()},storedTimes:{value:[...initial.settings.times]},canManage:{value:true},canSave:{value:true},loading:{value:false},error:{value:""},note:{value:""},noteKind:{value:""},busy:{value:false},saveError:{value:""},modelGroups:{value:[]},ctx:{ui:{confirm}},get:vi.fn((_ctx:unknown,path:string)=>path==="/models"?Promise.resolve({groups:[]}):get(path)),put,canResearch,settingsFailure,current:()=>true,computedTimes:{value:[...initial.settings.times]}};
    const js=ts.transpileModule("let sequence=0;\n"+refresh+"\n"+handlers,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const actions=new Function(...Object.keys(deps),js+"\nreturn {refresh,save,changed,toggleFocusAgent}")(...Object.values(deps));
    return {actions,status,draft,deps,confirm};
}
const FOCUS_AGENTS=[{id:"a",name:"甲"},{id:"b",name:"乙"},{id:"c",name:"丙"}];
const FOCUS_SETTINGS:FeedSettings={interests:"",researchPrompt:"",enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,agentId:"a",model:null,sources:[],autoFocus:false,focusExcludedAgents:[]};
const FOCUS_INITIAL:FeedStatus={canManage:true,searchAvailable:true,settingsVersion:4,agents:FOCUS_AGENTS,settings:FOCUS_SETTINGS};

it("switching automatic focus or its Agent scope only edits the draft; the Save button sends both without a dialog",async()=>{
    const saved:FeedStatus={...FOCUS_INITIAL,settingsVersion:5,settings:{...FOCUS_SETTINGS,autoFocus:true,focusExcludedAgents:["c"]}};
    const put=vi.fn(async()=>saved);
    const {actions,status,draft,deps,confirm}=settingsActions(FOCUS_INITIAL,put,async()=>status.value);
    await actions.refresh();
    draft.value.autoFocus=true;actions.changed("autoFocus");
    await actions.toggleFocusAgent("c");
    expect(put).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled();expect(deps.busy.value).toBe(false);
    expect(draft.value.autoFocus).toBe(true);expect(draft.value.focusExcludedAgents).toEqual(["c"]);
    expect([...deps.dirtyFields.value].sort()).toEqual(["autoFocus","focusExcludedAgents"]);
    expect(status.value.settings.autoFocus).toBe(false);expect(deps.note.value).toBe("");
    await actions.save();
    expect(confirm).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledExactlyOnceWith(deps.ctx,"/settings",{autoFocus:true,focusExcludedAgents:["c"],version:4});
    expect(status.value.settingsVersion).toBe(5);expect(draft.value.autoFocus).toBe(true);expect(draft.value.focusExcludedAgents).toEqual(["c"]);
    expect(deps.dirtyFields.value.size).toBe(0);expect(deps.noteKind.value).toBe("success");expect(deps.note.value).toBe("设置已保存；每日自动更新已暂停，仍可手动更新。");
    const view=sourceOf("FeedSettings.vue");
    expect(view).toContain(':disabled="!canManage||busy||!draft.agentId" @change="changed(\'autoFocus\')"');
    expect(view).toContain('@change="toggleFocusAgent(a.id)"');
    expect(view).not.toMatch(/setAutoFocus|saveFocus|focusError/);
    expect(view).toContain('<p class="text-xs leading-relaxed text-base-content/70">只记录下方勾选 Agent 的普通会话新增真人发言；更新动态时发给所选模型总结，可能计费。</p>');
    expect(view).toContain('<p class="text-xs leading-relaxed text-base-content/70">关闭会清空关注点和暂存文本，暂停每日更新不影响记录。</p>');
});

it("without a research Agent the automatic focus switch is disabled, says why and cannot be saved as enabled",()=>{
    const view=sourceOf("FeedSettings.vue");
    expect(view).toContain('<p v-if="!draft.agentId" class="text-xs text-warning">请先在运行设置中选择执行 Agent。</p>');
    const gate=view.match(/const canSave=computed\([^\n]+\);/)?.[0];expect(gate).toBeTruthy();
    const draft={value:{...FOCUS_SETTINGS,agentId:null,model:"",count:1,autoFocus:true}},status={value:{...FOCUS_INITIAL,settings:{...FOCUS_SETTINGS,agentId:null}}};
    const deps={draft,status,canManage:{value:true},dirtyFields:{value:new Set(["autoFocus"])},busy:{value:false},countError:{value:""},MAX_RESEARCH_TIMEOUT_MINUTES,computed:(get:()=>boolean)=>({get value(){return get()}})};
    const canSave=new Function(...Object.keys(deps),"const dirty=computed(()=>dirtyFields.value.size>0);\n"+gate+"\nreturn canSave")(...Object.values(deps));
    expect(canSave.value).toBe(false);
    draft.value.agentId="a";expect(canSave.value).toBe(true);
    draft.value.agentId=null;draft.value.autoFocus=false;expect(canSave.value).toBe(true);
});

it("a failed Save keeps the draft edits dirty and shows the server reason beside the Save button",async()=>{
    const saved:FeedStatus={...FOCUS_INITIAL,settingsVersion:5,settings:{...FOCUS_SETTINGS,autoFocus:true,focusExcludedAgents:["b"]}};
    const put=vi.fn().mockRejectedValueOnce(new Error("Agent unavailable")).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(saved);
    const {actions,status,draft,deps}=settingsActions(FOCUS_INITIAL,put,async()=>status.value);
    draft.value.autoFocus=true;actions.changed("autoFocus");await actions.toggleFocusAgent("b");
    await actions.save();
    expect(put).toHaveBeenCalledExactlyOnceWith(deps.ctx,"/settings",{autoFocus:true,focusExcludedAgents:["b"],version:4});
    expect(deps.saveError.value).toBe("所选研究 Agent 不可用。");expect(deps.note.value).toBe("");expect(deps.busy.value).toBe(false);
    expect(draft.value.autoFocus).toBe(true);expect(draft.value.focusExcludedAgents).toEqual(["b"]);
    expect([...deps.dirtyFields.value].sort()).toEqual(["autoFocus","focusExcludedAgents"]);
    await actions.save();
    expect(deps.saveError.value).toBe("网络错误，请检查连接后重试。");expect(draft.value.autoFocus).toBe(true);
    // Editing a field clears the stale reason; so does the next successful save.
    actions.changed("interests");expect(deps.saveError.value).toBe("");
    await actions.save();
    expect(put).toHaveBeenLastCalledWith(deps.ctx,"/settings",{autoFocus:true,focusExcludedAgents:["b"],version:4});
    expect(status.value.settings.autoFocus).toBe(true);expect(deps.saveError.value).toBe("");expect(deps.noteKind.value).toBe("success");expect(deps.dirtyFields.value.size).toBe(0);
    const view=sourceOf("FeedSettings.vue");
    expect(view).toMatch(/data-testid="feed-save"><p[^<]*<\/p><button[^>]*>保存设置<\/button><p v-if="saveError" role="alert"/);
    expect(view).not.toMatch(/<p v-if="focusError"/);
});

it("a settings version changed elsewhere is re-read and retried once instead of failing",async()=>{
    const bumped:FeedStatus={...FOCUS_INITIAL,settingsVersion:5};
    const enabled:FeedStatus={...bumped,settingsVersion:6,settings:{...FOCUS_SETTINGS,autoFocus:true}};
    const put=vi.fn().mockRejectedValueOnce(new Error("Feed settings changed; refresh before saving.")).mockResolvedValueOnce(enabled);
    const {actions,status,draft,deps}=settingsActions(FOCUS_INITIAL,put,async()=>status.value.settingsVersion===4?bumped:status.value);
    draft.value.autoFocus=true;actions.changed("autoFocus");await actions.save();
    expect(put.mock.calls.map(([, , body])=>body)).toEqual([{autoFocus:true,version:4},{autoFocus:true,version:5}]);
    expect(status.value.settings.autoFocus).toBe(true);expect(draft.value.autoFocus).toBe(true);
    expect(deps.saveError.value).toBe("");expect(deps.note.value).toBe("设置已保存；每日自动更新已暂停，仍可手动更新。");
    // A conflict that persists after the re-read is reported once, not retried forever; the draft edit stays.
    deps.note.value="";draft.value.autoFocus=false;actions.changed("autoFocus");
    put.mockRejectedValueOnce(new Error("Feed settings changed; refresh before saving.")).mockRejectedValueOnce(new Error("Feed settings changed; refresh before saving."));
    const get=deps.get as ReturnType<typeof vi.fn>;get.mockImplementation(async(_ctx:unknown,path:string)=>path==="/models"?{groups:[]}:{...status.value,settingsVersion:7});
    await actions.save();
    expect(put).toHaveBeenCalledTimes(4);expect(put).toHaveBeenLastCalledWith(deps.ctx,"/settings",{autoFocus:false,version:7});
    expect(deps.saveError.value).toBe("设置已在其他设备上变更，已刷新，请重试。");expect(draft.value.autoFocus).toBe(false);expect(deps.dirtyFields.value.has("autoFocus")).toBe(true);
});

it("the save button reports the server reason and retries a stale focus version once",async()=>{
    const saved:FeedStatus={...FOCUS_INITIAL,settingsVersion:5,settings:{...FOCUS_SETTINGS,interests:"new interests"}};
    const put=vi.fn().mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error("Search is unavailable; enable a source."));
    const {actions,status,draft,deps}=settingsActions(FOCUS_INITIAL,put,async()=>status.value);
    deps.dirtyFields.value.add("interests");draft.value.interests="new interests";
    await actions.save();
    expect(put).toHaveBeenCalledExactlyOnceWith(deps.ctx,"/settings",{interests:"new interests"});
    expect(deps.noteKind.value).toBe("success");expect(deps.note.value).toBe("设置已保存；每日自动更新已暂停，仍可手动更新。");
    put.mockClear();deps.dirtyFields.value.add("interests");draft.value.interests="other interests";
    await actions.save();
    expect(deps.note.value).toBe("");expect(deps.saveError.value).toBe("搜索不可用，请先启用订阅来源。");expect(deps.busy.value).toBe(false);expect(deps.dirtyFields.value.has("interests")).toBe(true);
    // A focus field from the Save button carries the version; a stale one is re-read and retried once.
    const bumped:FeedStatus={...saved,settingsVersion:6},enabled:FeedStatus={...bumped,settingsVersion:7,settings:{...bumped.settings,autoFocus:true}};
    put.mockClear();put.mockRejectedValueOnce(new Error("Feed settings changed; refresh before saving.")).mockResolvedValueOnce(enabled);
    let reads=0;(deps.get as ReturnType<typeof vi.fn>).mockImplementation(async(_ctx:unknown,path:string)=>path==="/models"?{groups:[]}:++reads===1?bumped:enabled);
    deps.dirtyFields.value=new Set(["autoFocus"]);draft.value.autoFocus=true;deps.note.value="";
    await actions.save();
    expect(put.mock.calls.map(([, , body])=>body)).toEqual([{autoFocus:true,version:5},{autoFocus:true,version:6}]);
    expect(deps.noteKind.value).toBe("success");expect(deps.saveError.value).toBe("");expect(deps.dirtyFields.value.size).toBe(0);
});

it("server settings reasons are shown in Chinese and unknown reasons verbatim",()=>{
    expect(settingsFailure(new Error("Choose an Agent before enabling."),"fallback")).toBe("请先选择研究 Agent。");
    expect(settingsFailure(new Error("Feed settings changed; refresh before saving."),"fallback")).toBe("设置已在其他设备上变更，已刷新，请重试。");
    expect(settingsFailure(new Error("Unexpected reason"),"fallback")).toBe("Unexpected reason");
    expect(settingsFailure(new TypeError("Failed to fetch"),"fallback")).toBe("网络错误，请检查连接后重试。");
    expect(settingsFailure("raw","fallback")).toBe("fallback");expect(settingsFailure(new Error(""),"fallback")).toBe("fallback");
});

it("every ui api helper a settings view uses is imported from ./api",()=>{
    const api=sourceOf("api.ts");
    const exported=[...api.matchAll(/^export (?:function|const) (\w+)/gm)].map(match=>match[1]!);
    expect(exported).toEqual(expect.arrayContaining(["settingsFailure","modelDescription","researchConfirm","canResearch"]));
    for(const file of ["FeedSettings.vue","FeedPage.vue","FeedSources.vue"]){
        const script=sourceOf(file).split("<script setup")[1]?.split("</script>")[0];
        expect(script,file).toBeTruthy();
        const imported=new Set([...script!.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/api"/g)].flatMap(match=>match[1]!.split(",").map(part=>part.trim().replace(/^type\s+/,"")).filter(Boolean)));
        const body=script!.replace(/^import[^\n]*$/gm,"");
        for(const name of exported){
            if(new RegExp(`\\b${name}\\b`).test(body))expect(imported,`${file} uses ${name}`).toContain(name);
        }
    }
});
