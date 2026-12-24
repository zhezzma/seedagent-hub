/**
 * vps-provision.ts — VPS 一键预热（扩展内自动执行，无需任何独立脚本）。
 * （自 src/extensions/tunnel/vps-provision.ts 挪位到 providers/，内容不变）
 *
 * 由面板「连接」触发：用 root 账号 SSH 到 VPS，一次完成：
 *   1. 创建专用账号 tunnel（/usr/sbin/nologin）
 *   2. 设置强密码（调用方生成后传入，由宿主负责配置存储与保护）
 *   3. GatewayPorts yes + Compression yes（/etc/ssh/sshd_config.d/40-tunnel.conf，
 *      全局项不能进 Match；Compression 是隧道性能的关键开关——sshd 默认 no，
 *      客户端请求压缩会被直接拒绝，JS/JSON 类响应跑不满带宽）
 *   4. Match 块最小权限（PermitListen/PermitOpen none/PasswordAuthentication yes 等，追加主配置末尾）
 *   5. sshd -t 校验 + systemctl restart sshd（不断已建立连接）
 *
 * 全部命令幂等：重复初始化安全（账号存在跳过、密码重置；生效配置四条件全中
 * 则跳过写配置与重启秒过，否则删旧块整体重写）。
 * 失败即抛错（路由层转 4xx/5xx），不产生半配置之外的副作用。
 */
import type { Client } from "ssh2";
import { randomInt } from "node:crypto";
import { getTunnelLog } from "../runtime.js";
import { verifyAndPinHostFingerprint } from "../config.js";
import { assertTunnelCredentialsReady } from "../runtime.js";
import { resolveSsh2 } from "./ssh2-runtime.js";

export interface VpsProvisionConfig {
    /** VPS 公网地址 */
    host: string;
    /** SSH 端口 */
    sshPort: number;
    /** 管理账号用户名（默认 root） */
    adminUsername: string;
    /** 管理账号密码（仅内存使用，绝不落盘） */
    adminPassword: string;
    /** 公网监听端口（PermitListen 精确匹配） */
    remotePort: number;
    /** 隧道专用账号用户名 */
    tunnelUsername: string;
    /** 隧道专用账号密码 */
    tunnelPassword: string;
}

const READY_TIMEOUT_MS = 20_000;
/** 单条命令超时：systemctl/sshd 卡死时不至于让 /start 请求无限悬挂。 */
const EXEC_TIMEOUT_MS = 30_000;
/** 非交互 SSH exec 的 PATH 不保证含 sbin（部分发行版裁剪）：前置补齐，避免 sshd/useradd/chpasswd 命令 127。 */
const SBIN_PATH = 'PATH="/usr/local/sbin:/usr/sbin:$PATH"';
const SSHD = `${SBIN_PATH} sshd`;

/** 生成 Match 块内容（真实换行分隔；独立导出供测试锁定 shell 语义）。 */
export function buildTunnelMatchBlock(remotePort: number, username: string): string {
    return [
        "",
        "# seedcode 移动端隧道（由 tunnel 扩展自动配置）",
        `Match User ${username}`,
        `    PermitListen 0.0.0.0:${remotePort}`,
        "    AllowTcpForwarding yes",
        // PermitOpen none：禁 direct-tcpip（-L 本地转发），堵住借 VPS 作出口跳板/内网
        // SSRF 的面；反向隧道只需要 server→client 的 forwarded-tcpip，由 PermitListen 管
        "    PermitOpen none",
        // PasswordAuthentication yes：全局禁用密码认证的加固 VPS 上，隧道账号仍能密码登录
        //（24 位随机密码 + nologin + ForceCommand false，风险可控）
        "    PasswordAuthentication yes",
        "    AllowStreamLocalForwarding no",
        "    PermitTTY no",
        "    X11Forwarding no",
        "    ForceCommand /bin/false",
    ].join("\n");
}

/** 单引号安全转义：sh 语境下单引号内不允许出现单引号，用 '\'' 拼接。 */
export function shQuote(value: string): string {
    return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** 正则转义（precheck 匹配端口字面量用）。 */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
}

function exec(client: Client, command: string, input?: string): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn();
        };
        const timer = setTimeout(() => {
            settle(() => reject(new Error(`命令超时（${EXEC_TIMEOUT_MS / 1000}s）: ${command}`)));
        }, EXEC_TIMEOUT_MS);
        timer.unref?.();
        client.exec(command, (err, stream) => {
            if (err) return settle(() => reject(err));
            let stdout = "";
            let stderr = "";
            stream.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
            stream.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
            // 防御性兜底：channel 异常路径若只发 error 而无 close，未监听的 EventEmitter
            // 会以 uncaught exception 带崩内嵌服务进程（close 随后到达时 settle 已完成，天然幂等）
            stream.on("error", (err: Error) => {
                settle(() => reject(err instanceof Error ? err : new Error(String(err))));
            });
            stream.on("close", (code: number) => {
                settle(() => {
                    if (code === 0) resolve({ stdout, stderr });
                    else reject(new Error(`exit ${code}: ${stderr.trim() || stdout.trim() || command}`));
                });
            });
            // stdin 输入（chpasswd 的 user:password）：凭据不进 argv，
            // 超时/失败时的错误消息与服务端日志都不会带出明文密码
            if (input !== undefined) stream.end(input);
        });
    });
}

/** 执行 VPS 预热；返回分步日志（面板展示用）。 */
export async function provisionVps(config: VpsProvisionConfig): Promise<string[]> {
    assertTunnelCredentialsReady();
    const steps: string[] = [];
    const user = config.tunnelUsername;

    const ssh2 = resolveSsh2();

    // 用户名同时进入 shell 命令（sshd -T -C user=...）与 sshd_config 文件内容（Match User），
    // 双重语境都必须安全：收紧为 useradd 接受的常规语法（内部只生成 "tunnel"，手改配置也在此拦截）
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(user)) {
        throw new Error(`隧道账号用户名不合法（仅允许字母/数字/_/-，且以字母或 _ 开头）: ${user}`);
    }

    // TOFU 主机密钥校验：与隧道腿共用同一指纹（root 密码绝不发给未认证的主机）。
    // 指纹在 hostVerifier 内实时读取（非 connect 时快照）：双腿并发首连时先完成
    // 握手的一方即为另一方建立信任锚，避免双重 pin 的混合信任窗口
    const client = await new Promise<Client>((resolve, reject) => {
        const client = new ssh2.Client();
        client
            .on("ready", () => resolve(client))
            .on("error", (err: Error) => reject(new Error(`SSH 连接失败：${err.message}`)))
            .connect({
                host: config.host,
                port: config.sshPort,
                username: config.adminUsername,
                password: config.adminPassword,
                readyTimeout: READY_TIMEOUT_MS,
                hostHash: "sha256",
                hostVerifier: (fingerprint: string) =>
                    verifyAndPinHostFingerprint(config.host, fingerprint),
            });
    });
    steps.push(`SSH 已连接（${config.adminUsername}@${config.host}:${config.sshPort}）`);

    try {
        await exec(client, `id ${shQuote(user)} >/dev/null 2>&1 || ${SBIN_PATH} useradd -m -s /usr/sbin/nologin ${shQuote(user)}`);
        steps.push(`账号 ${user} 就绪（/usr/sbin/nologin）`);

        // chpasswd 的输入走 stdin：凭据不进 argv（超时/失败时错误消息与日志不带出明文）
        await exec(client, `${SBIN_PATH} chpasswd`, `${user}:${config.tunnelPassword}\n`);
        steps.push(`${user} 密码已设置`);

        // 快速路径：只读检查 sshd 生效配置，已就绪则跳过写配置与重启（重复连接秒过）
        const precheck = await exec(client,
            `${SSHD} -T -C user=${shQuote(user)},host=localhost,addr=127.0.0.1 | grep -E '^gatewayports|^permitlisten|^permitopen|^forcecommand|^compression'`)
            .catch(() => ({ stdout: "", stderr: "" }));
        // 注意：模板字符串里要写 \\s（"\s" 求值后就是 "s"，构造器正则必须双反斜杠）；
        // (?!\\d) 防端口前缀误判：已配 18799 时请求 1879 不得命中旧条目；
        // forcecommand 一并校验：旧块/手改块若被删掉 ForceCommand，快速路径不得放行
        const alreadyEffective = /gatewayports\s+(?:yes|clientspecified)/i.test(precheck.stdout)
            && /permitopen\s+none/i.test(precheck.stdout)
            && /forcecommand\s+\/bin\/false/i.test(precheck.stdout)
            && /compression\s+yes/i.test(precheck.stdout)
            && new RegExp(`permitlisten\\s+${escapeRegExp(`0.0.0.0:${config.remotePort}`)}(?!\\d)`).test(precheck.stdout);

        if (alreadyEffective) {
            steps.push("VPS 配置已就绪（跳过 sshd 重启）");
        } else {
            // 无条件覆盖（而非 test -f || echo）：该文件由本扩展专管，若已有内容漂移
            //（如手写 GatewayPorts no），保留旧文件会让 forwardIn 永久失败且难以排查
            await exec(client, `printf '%s\\n' 'GatewayPorts yes' 'Compression yes' > /etc/ssh/sshd_config.d/40-tunnel.conf`);
            steps.push("GatewayPorts yes / Compression yes 已写入 /etc/ssh/sshd_config.d/40-tunnel.conf");

            // matchBlock 必须是真实换行 join("\n")：printf 的 %s 参数不解释 \n 转义，
            // 字面量反斜杠+n 会把整块写成单行垃圾（sshd -t 必然失败）；真实换行经
            // shQuote 单引号包裹后由 sh 原样保留、printf %s 原样输出。
            const matchBlock = buildTunnelMatchBlock(config.remotePort, user);
            // 幂等写入 = 先删旧块再整体追加：sshd_config 对重复选项取首个值，改 remotePort 后
            // 若只按「Match User 存在」跳过追加，旧端口的 PermitListen 会继续生效（隧道永久损坏）。
            // sed 范围删除可顺带清掉历史遗留的多个旧块；sshd -t 在重启前兜底校验语法。
            // 块内容经 shQuote 作为 printf 的单一参数，不再拼进单引号 shell 字符串。
            await exec(client,
                `sed -i -e '/^# seedcode 移动端隧道（由 tunnel 扩展自动配置）$/,/^    ForceCommand \\/bin\\/false$/d' /etc/ssh/sshd_config`
                + ` && printf '%s\\n' ${shQuote(matchBlock)} >> /etc/ssh/sshd_config`);
            steps.push(`Match 块已确保存在（PermitListen 0.0.0.0:${config.remotePort}）`);

            await exec(client, `${SSHD} -t`);
            await exec(client, "systemctl restart sshd");
            steps.push("sshd 配置校验通过并已重启");
        }

        // 只读自检：展开 Match 后确认 PermitListen 生效
        try {
            const { stdout } = await exec(client, `${SSHD} -T -C user=${shQuote(user)},host=localhost,addr=127.0.0.1 | grep -E '^permitlisten|^allowtcpforwarding|^gatewayports|^compression'`);
            steps.push(...stdout.trim().split("\n").filter(Boolean));
        } catch (error) {
            getTunnelLog().warn(`[tunnel] vps provision sshd -T self-check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    } finally {
        // ssh2 在协议析构后 end() 可能抛 "Instance unusable after fatal error"：
        // 吞掉，不掩盖真实预热错误（与 ssh provider 状态机的 teardownClientIf 同纪律）
        try { client.end(); } catch { /* ignore */ }
        try { client.destroy(); } catch { /* ignore */ }
    }

    return steps;
}

/** 生成隧道账号密码（24 位无歧义字符，crypto 随机）。 */
export function generateTunnelPassword(length = 24): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    let out = "";
    for (let i = 0; i < length; i++) {
        out += alphabet[randomInt(alphabet.length)];
    }
    return out;
}
