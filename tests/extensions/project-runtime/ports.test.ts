import { describe, expect, it, vi } from "vitest";
import { listProjectPorts, selectProjectPorts, type ListenerSnapshot, type ManagedPortProcess, type ProcessIdentity } from "@/extensions/project-runtime/ports.js";

vi.mock("@/extensions/project-runtime/terminal-store.js", () => ({ listRunningProcesses: vi.fn(async () => []) }));

const source = (id: string, pid: number, startedAt: number, agentId = "alpha"): ManagedPortProcess =>
    ({ id, pid, startedAt, agentId, cwd: "D:\\fixture", sessionId: agentId + "-1" });
const p = (pid: number,parentPid:number,startedAt:number): ProcessIdentity => ({pid,parentPid,startedAt});
function snapshot(): ListenerSnapshot {
    const processes = [
        p(100,1,1000), p(101,100,1050), p(102,101,1100),
        p(200,1,2000), p(201,200,2050), // unrelated terminal/child
        p(300,1,4000), p(301,300,4050), // root PID reused after terminal startedAt
        p(103,101,800), // parent created later than this child
    ];
    return {
        before:[...processes,p(104,100,1100)],
        after:[...processes,p(104,100,3000)], // child replaced during scan
        lanAddresses:["192.168.1.5","10.0.0.2","8.8.8.8","169.254.1.2"],
        netstat:[
            "  TCP    0.0.0.0:5173  0.0.0.0:0 LISTENING 101",
            "  TCP    [::]:5173     [::]:0  LISTENING 101",
            "  TCP    127.0.0.1:3001 0.0.0.0:0 LISTENING 102",
            "  TCP    192.168.1.5:8000 0.0.0.0:0 LISTENING 101",
            "  TCP    192.168.1.88:8001 0.0.0.0:0 LISTENING 101",
            "  TCP    0.0.0.0:8123 8.8.8.8:443 ESTABLISHED 101",
            "  TCP    0.0.0.0:18789 0.0.0.0:0 LISTENING 101",
            "  TCP    127.0.0.2:18889 0.0.0.0:0 LISTENING 102",
            "  TCP    0.0.0.0:9999 0.0.0.0:0 LISTENING 101",
            "  TCP    0.0.0.0:7001 0.0.0.0:0 LISTENING 201",
            "  TCP    0.0.0.0:7002 0.0.0.0:0 LISTENING 301",
            "  TCP    0.0.0.0:7003 0.0.0.0:0 LISTENING 103",
            "  TCP    0.0.0.0:7004 0.0.0.0:0 LISTENING 104",
            "  TCP    [::1]:7005 [::]:0 LISTENING 101",
            "  UDP    0.0.0.0:9000 *:* 101"
        ].join("\r\n"),
    };
}
describe("project owned listener selection",()=>{
    it("lists only current managed root and descendants, never another process/reused PID/actual host port",()=>{
        const result=selectProjectPorts([source("first",100,1005),source("reused",300,3000)],snapshot(),9999);
        expect(result.map(x=>x.port)).toEqual([3001,5173,7005,8000,8001,18789,18889]);
        expect(result.every(x=>x.terminalId==="first"&&x.sessionId==="alpha-1")).toBe(true);
        expect(result.find(x=>x.port===5173)).toEqual({
            terminalId:"first",sessionId:"alpha-1",port:5173,addresses:["0.0.0.0","::"],
            localUrl:"http://127.0.0.1:5173",lanUrls:["http://10.0.0.2:5173","http://192.168.1.5:5173"]
        });
        expect(result.find(x=>x.port===3001)).toMatchObject({localUrl:"http://127.0.0.1:3001",lanUrls:[]});
        expect(result.find(x=>x.port===18889)).toMatchObject({localUrl:"http://127.0.0.2:18889",lanUrls:[]});
        expect(result.find(x=>x.port===7005)).toMatchObject({localUrl:"http://[::1]:7005",lanUrls:[]});
        expect(result.find(x=>x.port===8000)).toMatchObject({localUrl:null,lanUrls:["http://192.168.1.5:8000"]});
        expect(result.find(x=>x.port===8001)).toMatchObject({localUrl:null,lanUrls:[]});
    });
    it("does not assume IPv4 LAN connectivity from an IPv6 wildcard",()=>{
        const data=snapshot();
        data.netstat=" TCP [::]:5173 [::]:0 LISTENING 101";
        expect(selectProjectPorts([source("first",100,1005)],data,18789)).toEqual([
            {terminalId:"first",sessionId:"alpha-1",port:5173,addresses:["::"],localUrl:"http://[::1]:5173",lanUrls:[]}
        ]);
    });
    it("returns no stale entries when the root exited or is older than the verified native start bound",()=>{
        expect(selectProjectPorts([source("old",100,100_000)],snapshot(),18789)).toEqual([]);
        const data=snapshot();data.after=data.after.filter(x=>x.pid!==100);
        expect(selectProjectPorts([source("ended",100,1005)],data,18789)).toEqual([]);
    });
    it("does not inspect all machine listeners for an empty project and fails closed when inspection unavailable",async()=>{
        const inspect=vi.fn(async()=>{throw new Error("private process diagnostics");});
        expect(await listProjectPorts([],9999,inspect,"win32")).toEqual({available:true,ports:[]});
        expect(inspect).not.toHaveBeenCalled();
        expect(await listProjectPorts([source("first",100,1005)],9999,inspect,"linux")).toEqual({available:false,reason:"unsupported_platform",ports:[]});
        expect(inspect).not.toHaveBeenCalled();
        expect(await listProjectPorts([source("first",100,1005)],9999,inspect,"win32")).toEqual({available:false,reason:"inspection_unavailable",ports:[]});
    });
});

describe("project ports HTTP scope", () => {
    const routeFixture = async () => {
        const { createPortRoutes } = await import("@/extensions/project-runtime/port-routes.js");
        const ctx = {
            id:"project-runtime",
            agents:{has:vi.fn((id:string)=>id==="alpha0"),isExtensionDisabled:vi.fn(()=>false)},
            config:{host:()=>({serverPort:9999})},
        } as unknown as import("@seedagent/sdk").ExtensionContext;
        const own=source("own",100,1005,"alpha0");
        const unrelated=source("foreign",200,2005,"beta");
        const processes=vi.fn(async()=>[own,unrelated]);
        const inspect=vi.fn(async()=>snapshot());
        const app=createPortRoutes(ctx,{processes,inspect,platform:"win32"});
        return {app,ctx,own,processes,inspect};
    };
    it("only requests the named valid agent and filters any returned foreign identity",async()=>{
        const {app,processes,inspect}=await routeFixture();
        expect((await app.request("/agents/unknown/ports")).status).toBe(404);
        expect(processes).not.toHaveBeenCalled();
        const result=await app.request("/agents/alpha0/ports");
        expect(result.status).toBe(200);
        const body=await result.json();
        expect(body.payload.ports.every((row: {terminalId:string})=>row.terminalId==="own")).toBe(true);
        expect(body.payload.ports.some((row:{port:number})=>row.port===7001)).toBe(false);
        expect(processes.mock.calls).toEqual([["alpha0"],["alpha0"]]);
        expect(inspect).toHaveBeenCalledTimes(1);
        expect((await app.request("/agents/%2e%2e%2fother/ports")).status).toBe(404);
        expect((await app.request("/agents/alpha0/ports",{method:"POST",body:'{"port":7001}'})).status).toBe(404);
    });
    it("drops an ended or replaced terminal during the native inspection",async()=>{
        const {app,own,processes}=await routeFixture();
        processes.mockResolvedValueOnce([own]).mockResolvedValueOnce([{...own,startedAt:99999}]);
        expect((await (await app.request("/agents/alpha0/ports")).json()).payload.ports).toEqual([]);
        processes.mockResolvedValueOnce([own]).mockResolvedValueOnce([]);
        expect((await (await app.request("/agents/alpha0/ports")).json()).payload.ports).toEqual([]);
    });
    it("rechecks extension access after inspection and does not leak stale port rows",async()=>{
        const {app,ctx,processes,inspect}=await routeFixture();
        vi.mocked(ctx.agents.isExtensionDisabled).mockReturnValue(true);
        expect((await app.request("/agents/alpha0/ports")).status).toBe(403);
        expect(processes).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();
        vi.mocked(ctx.agents.isExtensionDisabled).mockReturnValueOnce(false).mockReturnValue(true);
        expect((await app.request("/agents/alpha0/ports")).status).toBe(403);
        expect(processes).toHaveBeenCalledTimes(1);
    });
});
