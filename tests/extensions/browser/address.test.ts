import { describe, expect, it } from "vitest";
import { normalizeAddress, parseOrigin } from "../../../src/extensions/browser/network.js";

describe("browser address normalization",()=>{
 it("adds HTTP to bare hosts and keeps explicit schemes",()=>{
  for(const raw of ["baidu.com","192.168.2.3","localhost:3000/x","baidu.com:8080/p?q=1","127.0.0.1:54320/second"])expect(parseOrigin(normalizeAddress(raw)).protocol).toBe("http:");
  expect(normalizeOrigin("baidu.com/path")).toBe("http://baidu.com/path");
  expect(normalizeOrigin("  https://example.com/a  ")).toBe("https://example.com/a");
  expect(parseOrigin(normalizeAddress("192.168.2.3:8080")).host).toBe("192.168.2.3:8080");
 });
 it("does not reinterpret non-HTTP schemes or empty input",()=>{
  for(const raw of ["javascript:alert(1)","data:text/html,x","file:///etc/passwd","ftp://example.com","about:blank"])expect(()=>parseOrigin(normalizeAddress(raw))).toThrow();
  expect(()=>normalizeAddress("  ")).toThrow("Invalid URL");
 });
});
function normalizeOrigin(raw:string):string{const u=parseOrigin(normalizeAddress(raw));return u.protocol+"//"+u.host+u.pathname;}
