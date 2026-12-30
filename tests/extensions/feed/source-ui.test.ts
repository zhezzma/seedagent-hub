import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { canResearch, safeHttps, sourceUrlIdentity, type FeedSource, type FeedStatus, type RecommendationStatus } from "../../../src/extensions/feed/ui-src/api.js";

const subscription:FeedSource={id:"source-test",name:"Fixture",kind:"ai",target:"https://example.org/ranking",instruction:"提取今日游戏项目",enabled:true,lastSuccessAt:null};

it("allows subscribed source and active search independently",()=>{
    const status={settings:{agentId:"a",interests:"",sources:[subscription]},agents:[{id:"a",name:"A"}],searchAvailable:false} as FeedStatus;
    expect(canResearch(status)).toBe(true);
    expect(canResearch({...status,settings:{...status.settings,sources:[]}})).toBe(false);
    expect(canResearch({...status,searchAvailable:true,settings:{...status.settings,interests:"technical updates",sources:[]}})).toBe(true);
    expect(canResearch({...status,agents:[]})).toBe(false);
});

it("verifies sources by preview and adds recommendations only on an explicit selection",async()=>{
    const source=readFileSync(new URL("../../../src/extensions/feed/ui-src/FeedSources.vue",import.meta.url),"utf8");
    const script=source.slice(source.indexOf("const props="),source.indexOf("</script>"));
    const saveSources=vi.fn(async(sources:FeedSource[])=>{props.sources=sources;return true;});
    const props={saveSources,sources:[] as FeedSource[],disabled:false,canRecommend:true,timeZone:"UTC",version:1,activeRun:null,recommendation:{run:null,sources:[subscription],stale:false} as RecommendationStatus};
    const emit=vi.fn();
    const ctx={api:{getBaseUrl:()=>"test"}};
    const post=vi.fn(async(_ctx:unknown,path:string)=>path.endsWith("recommend")?{sources:[subscription]}:{page:{sourceId:subscription.id,url:subscription.target,sections:[{text:"Game fixture",links:[]}],truncated:false}});
    const deps={safeHttps,sourceUrlIdentity,defineProps:()=>props,defineEmits:()=>emit,ref:<T>(value:T)=>({value}),computed:<T>(get:()=>T)=>({get value(){return get()}}),useHostContext:()=>ctx,post,nextTick:()=>Promise.resolve(),onBeforeUnmount:()=>{}};
    const js=ts.transpileModule(script,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const actions=new Function(...Object.keys(deps),js+"\nreturn {recommend,addRecommendation,previewSource,preview,recommendations,toggle,remove,editor,start,finish,dialog,closeDialog}")(...Object.values(deps));
    const dialog={open:false,showModal(){this.open=true;},close(){this.open=false;}};
    actions.dialog.value=dialog;
    await actions.recommend();
    expect(post).toHaveBeenCalledWith(ctx,"/sources/recommend",{version:1});expect(emit).toHaveBeenCalledWith("refresh");emit.mockClear();
    expect(saveSources).not.toHaveBeenCalled();expect(props.sources).toHaveLength(0);
    await actions.previewSource(subscription);expect(post).toHaveBeenCalledWith(ctx,"/sources/preview",{source:subscription});
    expect(actions.preview.value.page.sections).toHaveLength(1);expect(dialog.open).toBe(true);expect(saveSources).not.toHaveBeenCalled();actions.closeDialog();expect(dialog.open).toBe(false);
    actions.addRecommendation({...subscription,target:subscription.target+"?b=2&a=1"});
    actions.addRecommendation({...subscription,id:"alias",target:subscription.target+"?a=1&b=2&utm_source=x#top"});
    expect(saveSources).toHaveBeenCalledOnce();expect(props.sources).toEqual([{...subscription,target:subscription.target+"?b=2&a=1"}]);
    actions.toggle(props.sources[0]);expect(props.sources[0]?.enabled).toBe(false);
    actions.start(props.sources[0]);expect(dialog.open).toBe(true);actions.editor.value.name="Renamed";saveSources.mockResolvedValueOnce(false);await actions.finish();expect(actions.editor.value.name).toBe("Renamed");expect(dialog.open).toBe(true);await actions.finish();expect(props.sources[0]?.name).toBe("Renamed");expect(dialog.open).toBe(false);
    actions.remove(props.sources[0]);expect(props.sources).toHaveLength(0);
});
