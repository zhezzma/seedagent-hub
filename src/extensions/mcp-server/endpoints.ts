/**
 * 连接地址聚合（同时覆盖「服务器公网 IP / 反代直连」与「本机隧道」两类部署场景）。
 *
 * 严格零跨扩展引用：
 * - 隧道公网地址仅从核心只读契约 @/agent/contracts/public-endpoints 获取；
 * - 服务器公网/局域网网卡 IP 直接用 Node 原生 os.networkInterfaces() 探测。
 */
import { networkInterfaces } from "node:os";
import { getMcpServerContext } from "./ctx.js";
import { resolveServerPort, type McpServerConfig } from "./config.js";

export interface ExposedMcpEndpoint {
    readonly id: string;
    readonly label: string;
    readonly origin: string;
    readonly protocol: "https" | "http";
    readonly source: "public-origin" | "tunnel" | "server-ip" | "loopback";
    /** 带路径密钥的即贴即用 URL（适配 Gemini / ChatGPT 网页端「无认证」模式）。 */
    readonly capabilityUrl: string;
    /** 无路径密钥的标准 URL（适配 OAuth 2.1 或 Header 鉴权客户端）。 */
    readonly oauthUrl: string;
    /** 是否满足云端网页 AI 的 HTTPS 要求。 */
    readonly webAiReady: boolean;
}

function isTailscaleCgnatIpv4(address: string): boolean {
    const parts = address.split(".");
    if (parts.length !== 4) return false;
    const first = Number(parts[0]);
    const second = Number(parts[1]);
    return first === 100 && second >= 64 && second <= 127;
}

function isVirtualOrLinkLocal(ifaceName: string, address: string): boolean {
    if (address.startsWith("127.") || address.startsWith("169.254.")) return true;
    const lower = ifaceName.toLowerCase();
    // 保留 Tailscale 组网地址（100.64.0.0/10，常见于 tailscale* 或 macOS utun* 网卡）
    if (isTailscaleCgnatIpv4(address) && (lower.includes("tailscale") || lower.includes("utun"))) {
        return false;
    }
    return (
        lower.includes("vethernet") ||
        lower.includes("docker") ||
        lower.includes("wsl") ||
        lower.includes("vmnet") ||
        lower.includes("vbox") ||
        lower.includes("utun") ||
        lower.startsWith("br-") ||
        lower.startsWith("virbr") ||
        lower.startsWith("cni") ||
        lower.startsWith("flannel")
    );
}

/** 探测本机非回环 IPv4 地址（服务器公网 IP 或局域网 IP）。 */
export function detectHostIpv4Addresses(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    try {
        const ifaces = networkInterfaces();
        for (const [name, addrs] of Object.entries(ifaces)) {
            if (!addrs) continue;
            for (const info of addrs) {
                if (info.family !== "IPv4" || info.internal) continue;
                if (isVirtualOrLinkLocal(name, info.address)) continue;
                if (seen.has(info.address)) continue;
                seen.add(info.address);
                out.push(info.address);
            }
        }
    } catch {
        // 极端受限环境下探测失败静默返回空数组
    }
    return out;
}

function buildItem(
    id: string,
    label: string,
    origin: string,
    source: ExposedMcpEndpoint["source"],
    secretKey: string,
): ExposedMcpEndpoint {
    const cleanOrigin = origin.replace(/\/+$/, "");
    const protocol: "https" | "http" = cleanOrigin.toLowerCase().startsWith("https://") ? "https" : "http";
    return {
        id,
        label,
        origin: cleanOrigin,
        protocol,
        source,
        capabilityUrl: `${cleanOrigin}/mcp/${secretKey}`,
        oauthUrl: `${cleanOrigin}/mcp`,
        webAiReady: protocol === "https",
    };
}

/**
 * 聚合全部可用 MCP 连接地址（按推荐优先级排序）：
 * 1. 用户显式配置的 publicOrigin（服务器反代 HTTPS 域名或公网 IP）；
 * 2. 核心公网入口契约上报的在线隧道（HTTPS 优先于 HTTP）；
 * 3. 本机网卡 IPv4 直连地址（有公网 IP 的服务器可直接访问）；
 * 4. 本机 loopback 地址（供本机 Claude Code / Cursor / Codex 等客户端接入）。
 */
export function collectExposedMcpEndpoints(config: McpServerConfig): ExposedMcpEndpoint[] {
    const endpoints: ExposedMcpEndpoint[] = [];
    const seenOrigins = new Set<string>();
    const add = (item: ExposedMcpEndpoint) => {
        if (seenOrigins.has(item.origin)) return;
        seenOrigins.add(item.origin);
        endpoints.push(item);
    };

    if (config.publicOrigin) {
        add(buildItem("public-origin", "已配置公网地址", config.publicOrigin, "public-origin", config.secretKey));
    }

    const contracted = getMcpServerContext().host.listPublicEndpoints();
    // HTTPS 隧道排在前面（可直接连 Gemini / ChatGPT 网页端）
    const sorted = [...contracted].sort((a, b) => (a.protocol === b.protocol ? 0 : a.protocol === "https" ? -1 : 1));
    for (const ep of sorted) {
        add(buildItem(`tunnel:${ep.id}`, ep.label, ep.url, "tunnel", config.secretKey));
    }

    const port = resolveServerPort();
    for (const ip of detectHostIpv4Addresses()) {
        add(buildItem(`host-ip:${ip}`, `本机/服务器直连 (${ip})`, `http://${ip}:${port}`, "server-ip", config.secretKey));
    }

    add(buildItem("loopback", "本机回环（本地客户端）", `http://127.0.0.1:${port}`, "loopback", config.secretKey));

    return endpoints;
}
