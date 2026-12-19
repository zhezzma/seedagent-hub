/**
 * local-port.ts — 内嵌服务端自身监听端口解析（tunnel 多 provider 共用工具）。
 */
import { getTunnelServerPort } from "./runtime.js";

/** 解析内嵌服务端自身监听端口。 */
export function resolveLocalServerPort(): number {
    return getTunnelServerPort();
}
