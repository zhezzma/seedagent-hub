/**
 * registry.ts — tunnel provider 注册表（多后端并发的接线单点）。
 *
 * 分发层（server-routes / index.ts 的 onStart/onStop / settings-routes）只认本表，
 * 协议无关；新后端接入 = providers/ 加一个实现 + 此处追加一行（设计定案 A）。
 */
import type { TunnelProvider } from "./tunnel-provider.js";
import { sshProvider } from "./providers/ssh.js";
import { devbridgeProvider } from "./providers/devbridge.js";
import { cloudflareProvider } from "./providers/cloudflare.js";

export const providerRegistry: TunnelProvider[] = [sshProvider, devbridgeProvider, cloudflareProvider];
