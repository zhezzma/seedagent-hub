import { mkdtempSync, mkdirSync, linkSync,readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { canSetInitialFamiliarName, readFamiliarConfig, writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { DEFAULT_IDENTITIES, FamiliarDocumentConflict, initializeFamiliarDocuments, readFamiliarDocument, writeFamiliarDocument } from "@/extensions/familiar/document-store.js";
import { buildFamiliarRuntimeInstruction } from "@/extensions/familiar/session-manager.js";
import { searchFamiliarMemory,upsertFamiliarMemoryRecord,recordFamiliarEpisode } from "@/extensions/familiar/memory-store.js";

const roots: string[] = [];
function context(): ExtensionContext {
    const dataDir=mkdtempSync(join(tmpdir(),"familiar-documents-"));
    roots.push(dataDir);
    return {paths:{dataDir},config:{get:()=>({})},agents:{has:()=>true,load:()=>({internal:false,managedBy:"familiar"})}} as unknown as ExtensionContext;
}
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
const edit=(id: "identity"|"soul"|"user"|"memory",content:string,ctx:ExtensionContext)=>writeFamiliarDocument(id,content,readFamiliarDocument(id,ctx).revision,ctx);
describe("Familiar curated documents",()=>{
    it("rejects an old profile without changing any old files or creating documents",()=>{
        const ctx=context();
        const root=ctx.paths.dataDir;
        mkdirSync(join(root,"memory","scene_blocks"),{recursive:true});
        const legacyProfile=JSON.stringify({name:"Companion",instructions:"Legacy SOUL phrase",avatarId:"owl",boundAgentId:"a",sessionId:"s",memorySyncEnabled:true,updatedAt:3});
        writeFileSync(join(root,"profile.json"),legacyProfile);
        writeFileSync(join(root,"memory","persona.md"),"Old user portrait");
        writeFileSync(join(root,"memory","scene_blocks","notes.md"),"# notes\n\n- [2026-12-24] original note\n");
        expect(()=>readFamiliarConfig(ctx)).toThrow("Invalid familiar profile storage");
        expect(()=>writeFamiliarConfig({name:"New"},ctx)).toThrow("Invalid familiar profile storage");
        expect(readFileSync(join(root,"profile.json"),"utf8")).toBe(legacyProfile);
        for(const file of ["IDENTITY.md","SOUL.md","USER.md","MEMORY.md"]) expect(existsSync(join(root,file))).toBe(false);
        expect(readFileSync(join(root,"memory","persona.md"),"utf8")).toBe("Old user portrait");
        expect(readFileSync(join(root,"memory","scene_blocks","notes.md"),"utf8")).toBe("# notes\n\n- [2026-12-24] original note\n");
    });
    it("initializes new documents without reading or deleting the legacy persona",async()=>{
        const ctx=context();
        const root=ctx.paths.dataDir;
        mkdirSync(join(root,"memory","scene_blocks"),{recursive:true});
        writeFileSync(join(root,"memory","persona.md"),"Old user portrait");
        writeFileSync(join(root,"memory","scene_blocks","notes.md"),"# notes\n\n- [2026-12-24] original note\n");
        const nickname=readFamiliarConfig(ctx).name;
        expect(DEFAULT_IDENTITIES).toContain(`Name: ${nickname}\n`); expect(readFamiliarDocument("identity",ctx).content).toBe(`Name: ${nickname}\n`); initializeFamiliarDocuments(ctx); expect(readFamiliarConfig(ctx).name).toBe(nickname); expect(canSetInitialFamiliarName(ctx)).toBe(true);
        for(const id of ["soul","user","memory"] as const) expect(readFamiliarDocument(id,ctx).content).toBe("");
        expect(existsSync(join(root,"profile.json"))).toBe(false);
        writeFamiliarConfig({name:"Companion",instructions:"New SOUL phrase"},ctx);
        const raw=JSON.parse(readFileSync(join(root,"profile.json"),"utf8"));
        expect(raw.documentsVersion).toBe(1); expect(raw).not.toHaveProperty("name"); expect(raw).not.toHaveProperty("instructions");
        edit("user","New user portrait",ctx);
        const files=["profile.json","IDENTITY.md","SOUL.md","USER.md","MEMORY.md"];
        const before=files.map(file=>readFileSync(join(root,file)));
        expect(readFamiliarConfig(ctx).name).toBe("Companion");
        expect(files.map(file=>readFileSync(join(root,file)))).toEqual(before);
        expect(readFamiliarDocument("soul",ctx).content).toBe("New SOUL phrase");
        expect(readFamiliarDocument("user",ctx).content).toBe("New user portrait");
        expect(readFileSync(join(root,"memory","persona.md"),"utf8")).toBe("Old user portrait");
        expect(readFileSync(join(root,"memory","scene_blocks","notes.md"),"utf8")).toBe("# notes\n\n- [2026-12-24] original note\n");
        expect(await searchFamiliarMemory("original note",8,ctx)).toEqual(expect.arrayContaining([expect.objectContaining({label:"scene_blocks/notes.md"})]));
        expect(await searchFamiliarMemory("old user portrait",8,ctx)).not.toEqual(expect.arrayContaining([expect.objectContaining({snippet:"Old user portrait"})]));
    });
    it("preserves existing new-format documents, rejects stale CAS and malformed names",()=>{
        const ctx=context();
        writeFileSync(join(ctx.paths.dataDir,"IDENTITY.md"),"Name: Existing\nPreserved body");
        initializeFamiliarDocuments(ctx);
        const original=readFamiliarDocument("identity",ctx);
        expect(original.content).toContain("Preserved body");
        const changed=edit("identity","Name: New\nDetails",ctx);
        expect(changed.revision).not.toBe(original.revision);
        expect(()=>writeFamiliarDocument("identity","Name: stale",original.revision,ctx)).toThrow(FamiliarDocumentConflict);
        expect(()=>edit("identity","No name",ctx)).toThrow();
        expect(()=>edit("memory","x".repeat(100001),ctx)).toThrow();
        expect(readFamiliarConfig(ctx).name).toBe("New");
        expect(canSetInitialFamiliarName(ctx)).toBe(false);
        expect(existsSync(join(ctx.paths.dataDir,"profile.json"))).toBe(false);
    });
    it("reads the name from a template-style IDENTITY.md and renames it in place",()=>{
        const ctx=context();
        const identity=join(ctx.paths.dataDir,"IDENTITY.md");
        // Note lines and fenced examples may contain "Name:"; only a field line counts, and the first one wins.
        const template=[
            "> **About this file.** This is how the companion describes itself.",
            "> Name: Ignored note line",
            "> - **Name:** Also ignored",
            "",
            "# IDENTITY.md",
            "",
            "```markdown",
            "Name: Example",
            "```",
            "",
            "- **Name:** 小宋",
            "- **Character:** _(an AI? a familiar?)_",
            "- **Vibe:** _warm_",
        ].join("\n")+"\n";
        writeFileSync(identity,template);
        writeFamiliarConfig({boundAgentId:"a",sessionId:"s"},ctx);
        expect(readFamiliarConfig(ctx).name).toBe("小宋");
        writeFamiliarConfig({name:"Dot"},ctx);
        expect(readFamiliarDocument("identity",ctx).content).toBe(template.replace("- **Name:** 小宋","- **Name:** Dot"));
        // Every accepted spelling reads back the same name and keeps its form across a rename.
        for (const [line,expected] of [
            ["Name:Legacy","Legacy"],["- Name: Bare","Bare"],["- **Name:** Bold","Bold"],["- **Name**: Colon outside","Colon outside"],
            ["**Name:** No bullet","No bullet"],["- **Name:**No space","No space"],["Name: **Value is bold**","**Value is bold**"],
        ] as const){
            writeFileSync(identity,line+"\n");
            expect(readFamiliarConfig(ctx).name).toBe(expected);
            writeFamiliarConfig({name:"Renamed"},ctx);
            expect(readFamiliarDocument("identity",ctx).content).toBe(line.replace(expected,"Renamed")+"\n");
        }
        // Line endings and a leading BOM survive a rename; the BOM itself is dropped.
        writeFileSync(identity,"> Note\r\n\r\n- **Name:** Crlf\r\n- **Vibe:** calm\r\n");
        writeFamiliarConfig({name:"Dot"},ctx);
        expect(readFamiliarDocument("identity",ctx).content).toBe("> Note\r\n\r\n- **Name:** Dot\r\n- **Vibe:** calm\r\n");
        writeFileSync(identity,"\uFEFF- **Name:** Bom\n");
        writeFamiliarConfig({name:"Dot"},ctx);
        expect(readFamiliarDocument("identity",ctx).content).toBe("- **Name:** Dot\n");
        // Fence edge cases: inline code at line start is not a fence; a longer fence wraps a shorter one.
        for (const [text,expected] of [
            ["```Name: Dot``` is legacy\n\n- **Name:** Inline","Inline"],
            ["````\n```\nName: Example\n```\n````\n\n- **Name:** Wrapped","Wrapped"],
        ] as const){
            writeFileSync(identity,text);
            expect(readFamiliarConfig(ctx).name).toBe(expected);
        }
        // Missing, empty (with or without trailing space), too long, control characters.
        for (const bad of ["No name","- **Name:**\n- **Name:** Later","- **Name:** \n- **Name:** Later","Name: "+"x".repeat(33),"Name: Bad\u0001Name"]){
            writeFileSync(identity,bad);
            expect(()=>readFamiliarConfig(ctx)).toThrow("name line");
        }
        // A name carrying a newline must never be written into the document.
        writeFileSync(identity,"Name: Dot\nBody\n");
        expect(()=>writeFamiliarConfig({name:"Dot\nInjected"},ctx)).toThrow("name line");
        expect(readFamiliarDocument("identity",ctx).content).toBe("Name: Dot\nBody\n");
        // A long whitespace run ending in a character `.` cannot match must fail fast instead of backtracking.
        // A lone \r (not \r\n, which the line split consumes) is what made the old value pattern backtrack.
        for (const tail of ["\r","\u2028"]){
            const started=Date.now();
            writeFileSync(identity,"Name:"+" ".repeat(50000)+tail+"\n- **Name:** Never reached\n");
            expect(()=>readFamiliarConfig(ctx)).toThrow("name line");
            expect(Date.now()-started).toBeLessThan(1000);
        }
    });
    it("keeps manual documents independent of automatic-memory toggle and isolates hidden session",async()=>{
        const ctx=context();
        expect(canSetInitialFamiliarName(ctx)).toBe(true);
        writeFamiliarConfig({name:"Dot",boundAgentId:"familiar",sessionId:"s"},ctx);
        edit("identity","Name: Dot\nIDENTITY_MARK",ctx);
        edit("soul","SOUL_MARK",ctx);
        edit("user","USER_MARK",ctx);
        edit("memory","MEMORY_MARK",ctx);
        expect(canSetInitialFamiliarName(ctx)).toBe(false);
        expect(await buildFamiliarRuntimeInstruction("other",ctx)).toBeUndefined();
        await upsertFamiliarMemoryRecord({kind:"fact",topic:"test",key:"automatic",content:"automatic distinctive AUTO_RECORD",sessionId:"s"},ctx);
        await recordFamiliarEpisode({user:"automatic AUTO_EPISODE",assistant:"reply",sessionId:"s",agentId:"a"},ctx);
        writeFileSync(join(ctx.paths.dataDir,"memory","scene_blocks","auto.md"),"# automatic\nAUTO_SCENE");
        const prompt=await buildFamiliarRuntimeInstruction("s",ctx,"automatic");
        for(const mark of ["IDENTITY_MARK","SOUL_MARK","USER_MARK","MEMORY_MARK"])expect(prompt?.split(mark).length).toBe(2);
        expect(prompt).toContain("AUTO_RECORD");
        expect(prompt).toContain("AUTO_SCENE");
        writeFamiliarConfig({memorySyncEnabled:false},ctx);
        const disabled=await buildFamiliarRuntimeInstruction("s",ctx,"automatic");
        expect(disabled).toContain("IDENTITY_MARK");
        expect(disabled).toContain("SOUL_MARK");
        expect(disabled).toContain("USER_MARK");
        expect(disabled).toContain("MEMORY_MARK");
        edit("identity","Name: Dot\n"+"a".repeat(8000)+"IDENTITY_TAIL",ctx);
        edit("soul","b".repeat(8000)+"SOUL_TAIL",ctx);
        const truncated=await buildFamiliarRuntimeInstruction("s",ctx);
        expect(truncated).toContain("offset=8000");
        expect(truncated).not.toContain("IDENTITY_TAIL");
        expect(truncated).not.toContain("SOUL_TAIL");
        for(const mark of ["AUTO_RECORD","AUTO_EPISODE","AUTO_SCENE"])expect(disabled).not.toContain(mark);
        edit("memory","Manual remains editable",ctx);
        expect(readFamiliarDocument("memory",ctx).content).toBe("Manual remains editable");
    });
    it("rejects linked document files instead of reading or replacing them",()=>{
        const ctx=context();
        writeFamiliarConfig({},ctx);
        const linked=join(ctx.paths.dataDir,"MEMORY.md");
        const original=join(ctx.paths.dataDir,"other.md");
        rmSync(linked);
        writeFileSync(original,"unrelated content");
        linkSync(original,linked);
        expect(()=>readFamiliarDocument("memory",ctx)).toThrow("Invalid familiar document file");
        expect(()=>writeFamiliarDocument("memory","replacement","",ctx)).toThrow();
        expect(readFileSync(original,"utf8")).toBe("unrelated content");
    });
    it("does not regenerate missing documents after a profile is saved",()=>{
        const ctx=context();
        writeFamiliarConfig({},ctx);
        rmSync(join(ctx.paths.dataDir,"IDENTITY.md"));
        expect(()=>readFamiliarConfig(ctx)).toThrow("missing");
        expect(existsSync(join(ctx.paths.dataDir,"IDENTITY.md"))).toBe(false);
    });
});
