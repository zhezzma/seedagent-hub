/**
 * acp-sdk-runtime：内置打包的 @agentclientprotocol/sdk（v1 默认入口 + v2 ./experimental/v2）
 * 与测试注入（setAcpSdkForTests）的解析行为。
 */
import { describe, it, expect, afterEach } from "vitest";
import {
    resolveAcpSdk,
    setAcpSdkForTests,
    type AcpSdk,
} from "@/extensions/acp-agents/acp-sdk-runtime.js";

afterEach(() => {
    setAcpSdkForTests(undefined);
});

const stubSdk = (tag: string): AcpSdk & { tag: string } =>
    ({ tag, client: () => ({}) as never, ndJsonStream: () => ({}) as never }) as unknown as AcpSdk & { tag: string };

describe("resolveAcpSdk：内置打包 + 测试注入", () => {
    it("默认返回内置 v1 SDK（包含 client / ndJsonStream / RequestError）", () => {
        const sdk = resolveAcpSdk();
        expect(typeof sdk.client).toBe("function");
        expect(typeof sdk.ndJsonStream).toBe("function");
        expect(typeof sdk.RequestError).toBe("function");
        expect(resolveAcpSdk({ protocol: "v1" })).toBe(sdk);
    });

    it("protocol: 'v2' 返回内置 v2 SDK（与 v1 为不同子路径入口）", () => {
        const v1 = resolveAcpSdk({ protocol: "v1" });
        const v2 = resolveAcpSdk({ protocol: "v2" });
        expect(typeof v2.client).toBe("function");
        expect(typeof v2.ndJsonStream).toBe("function");
        expect(typeof v2.RequestError).toBe("function");
        expect(v2).not.toBe(v1);
    });

    it("setAcpSdkForTests 优先覆盖 v1 与 v2，传入 undefined 后恢复内置 SDK", () => {
        const fake = stubSdk("injected");
        setAcpSdkForTests(fake);
        expect(resolveAcpSdk({ protocol: "v1" })).toBe(fake);
        expect(resolveAcpSdk({ protocol: "v2" })).toBe(fake);

        setAcpSdkForTests(undefined);
        expect(resolveAcpSdk({ protocol: "v1" })).not.toBe(fake);
        expect(typeof resolveAcpSdk({ protocol: "v1" }).client).toBe("function");
    });
});
