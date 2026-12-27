import {beforeEach,describe,expect,it,vi} from "vitest";
import {connect} from "node:net";
import {authorizeOrigin,BROWSER_TUN_DNS_MESSAGE,createOriginGrant,createProxy} from "../../../src/extensions/browser/network.js";
import type {NetworkDenial,OriginGrant,Scope} from "../../../src/extensions/browser/types.js";
const {lookup}=vi.hoisted(()=>({lookup:vi.fn()}));
vi.mock("node:dns/promises",()=>({lookup}));
const scope:Scope={taskId:"t",agentId:"a",sessionId:"a-1",profileId:"p"};
const result=(addresses:string[])=>addresses.map(address=>({address,family:address.includes(":")?6:4}));
describe("browser DNS fake-IP compatibility and denial boundaries",()=>{
 beforeEach(()=>lookup.mockReset());
 it("uses the configured system lookup and pins an actual public result",async()=>{
  lookup.mockResolvedValue(result(["140.82.112.3","2606:4700:4700::1111"]));
  const allowed=await authorizeOrigin("https://github.com/path",scope,[],new Set());
  expect(allowed.ip).toBe("140.82.112.3");
  expect(lookup).toHaveBeenCalledExactlyOnceWith("github.com",{all:true,verbatim:true});
 });
 it("allows domain DNS answers resolving to TUN fake-IP 198.18.0.0/15",async()=>{
  lookup.mockResolvedValue(result(["198.18.0.50","198.19.255.254"]));
  const allowed=await authorizeOrigin("https://github.com/login",scope,[],new Set());
  expect(allowed.ip).toBe("198.18.0.50");
  expect(BROWSER_TUN_DNS_MESSAGE).toContain("198.18.0.0/15");
  expect(lookup).toHaveBeenCalledExactlyOnceWith("github.com",{all:true,verbatim:true});
 });
 it("continues to block literal fake IP, private, metadata, reserved, and forbidden ports",async()=>{
  await expect(authorizeOrigin("http://198.18.0.50",scope,[],new Set())).rejects.toMatchObject({message:"Destination blocked",status:403});
  await expect(authorizeOrigin("http://[::ffff:198.18.0.50]",scope,[],new Set())).rejects.toMatchObject({message:"Destination blocked",status:403});
  await expect(createOriginGrant("http://198.18.0.50/",{all:true},Date.now()+60_000,new Set())).rejects.toMatchObject({message:"Metadata or prohibited destination",status:403});
  expect(lookup).not.toHaveBeenCalled();
  for(const ip of ["127.0.0.1","10.0.0.1","172.16.0.1","192.168.1.1","::1","fc00::1"]){
   lookup.mockResolvedValueOnce(result([ip]));
   await expect(authorizeOrigin("https://private.example",scope,[],new Set())).rejects.toMatchObject({message:"Private destination blocked",status:403});
  }
  for(const ip of ["169.254.169.254","fd00:ec2::254","0.0.0.1","224.0.0.1"]){
   lookup.mockResolvedValueOnce(result([ip]));
   await expect(authorizeOrigin("https://blocked.example",scope,[],new Set())).rejects.toMatchObject({message:"Destination blocked",status:403});
  }
  await expect(authorizeOrigin("https://github.com:18789",scope,[],new Set([18789,9222,9223]))).rejects.toThrow("Host control port blocked");
  await expect(authorizeOrigin("https://github.com:9222",scope,[],new Set([18789,9222,9223]))).rejects.toThrow("Host control port blocked");
 });
 it("handles mixed fake-IP answers according to existing public/internal policies",async()=>{
  lookup.mockResolvedValue(result(["198.18.0.50","140.82.112.3"]));
  expect((await authorizeOrigin("https://github.com",scope,[],new Set())).ip).toBe("198.18.0.50");
  lookup.mockResolvedValue(result(["198.18.0.50","127.0.0.1"]));
  await expect(authorizeOrigin("https://github.com",scope,[],new Set())).rejects.toMatchObject({message:"Private destination blocked",status:403});
  const grant:OriginGrant={id:"g",origin:"https://github.com",addresses:["198.18.0.50","127.0.0.1"],scope:{taskId:"t"},expiresAt:Date.now()+60_000,revision:1};
  expect((await authorizeOrigin("https://github.com",scope,[grant],new Set())).ip).toBe("198.18.0.50");
  lookup.mockResolvedValue(result(["198.18.0.50","169.254.169.254"]));
  await expect(authorizeOrigin("https://github.com",scope,[grant],new Set())).rejects.toMatchObject({message:"Destination blocked",status:403});
 });
 it("records lastDenial on createProxy HTTP and CONNECT policy rejections",async()=>{
  const denials:NetworkDenial[]=[];
  const proxy=await createProxy(scope,()=>[],new Set([18789]),d=>denials.push(d));
  try{
   const auth="Basic "+Buffer.from(proxy.username+":"+proxy.password).toString("base64");
   const port=Number(new URL(proxy.server).port);
   const res=await new Promise<string>((resolve,reject)=>{
    const s=connect(port,"127.0.0.1",()=>s.write("GET http://198.18.0.50/ HTTP/1.1\r\nHost: 198.18.0.50\r\nProxy-Authorization: "+auth+"\r\nConnection: close\r\n\r\n"));
    let buf="";s.on("data",c=>buf+=c.toString());s.on("end",()=>resolve(buf));s.on("error",reject);
   });
   expect(res).toContain("403");
   expect(denials[0]).toMatchObject({host:"198.18.0.50",reason:"Destination blocked"});
   const res2=await new Promise<string>((resolve,reject)=>{
    const s=connect(port,"127.0.0.1",()=>s.write("CONNECT 127.0.0.1:18789 HTTP/1.1\r\nHost: 127.0.0.1:18789\r\nProxy-Authorization: "+auth+"\r\n\r\n"));
    let buf="";s.on("data",c=>buf+=c.toString());s.on("end",()=>resolve(buf));s.on("error",reject);
   });
   expect(res2).toContain("403");
   expect(denials[1]).toMatchObject({host:"127.0.0.1",reason:"Host control port blocked"});
   expect(denials[1]!.at).toBeGreaterThan(0);
  }finally{proxy.close()}
 });
});
