// client-capabilities 端到端用的假 ACP agent：独立子进程，真实 stdio NDJSON，官方 SDK 的 agent()，**只挂 v1**。
//
// 它在 session/prompt 里反向请求 client 的 v1 能力，把结果拼成一段文本（"k=v" 以 " | " 相连）经
// agent_message_chunk 回给 client，client 侧的测试据此断言。prompt 文本选模式：
//   run：fs/read_text_file（ACP_CAPS_READ，根内）→ fs/write_text_file（ACP_CAPS_WRITE，content = "written:" + 读到的内容）
//        → terminal/create（ACP_CAPS_COMMAND，cwd = ACP_CAPS_CWD）→ terminal/output → terminal/wait_for_exit
//        → terminal/output → terminal/release；报告 caps=<initialize 收到的 clientCapabilities 的 JSON>、read=…、write=ok、
//        exit=<exitCode>/<signal>、output=…、truncated=…、exitStatus=<JSON>、release=ok；
//   outside：fs/read_text_file 读 ACP_CAPS_OUTSIDE（根外）→ 期望被拒，报告 outside-error=<code>、outside-message=<message>；
//   unknown-terminal：terminal/output 一个不存在的 id → 期望被拒，报告 unknown-error=<code>、unknown-message=<message>。
//
// 请求 / 应答都走 SDK 的类型化方法名（client.request("fs/read_text_file", …) 等），字段名由 SDK 的 schema 校验。
// SDK 入口直接来自 devDependencies（@agentclientprotocol/sdk）。
const sdk = await import("@agentclientprotocol/sdk");
import { Readable, Writable } from "node:stream";

const log = (msg) => process.stderr.write(`[fake-acp-caps-agent] ${msg}\n`);
const promptText = (params) => (typeof params.prompt === "string" ? params.prompt : (params.prompt[0]?.text ?? ""));

/** initialize 收到的 clientCapabilities：run 模式原样回显，证明声明到达了对端。 */
let clientCapabilitiesSeen = null;

/** 把一次 client 请求的结果 / 错误压成文本：成功 → `${prefix}=${值}`，失败 → `${prefix}-error=${code} | ${prefix}-message=${message}`。 */
async function attempt(prefix, run) {
    try {
        return `${prefix}=${await run()}`;
    } catch (error) {
        return `${prefix}-error=${error.code} | ${prefix}-message=${error.message}`;
    }
}

const conn = sdk
    .agent({ name: "fake-acp-caps-agent" })
    .onRequest("initialize", ({ params }) => {
        clientCapabilitiesSeen = params.clientCapabilities ?? null;
        log(`initialize clientCapabilities=${JSON.stringify(clientCapabilitiesSeen)}`);
        return { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] };
    })
    .onRequest("session/new", ({ params }) => {
        log(`session/new cwd=${params.cwd}`);
        return { sessionId: `caps-${Math.random().toString(36).slice(2, 8)}` };
    })
    .onRequest("session/prompt", async ({ params, client }) => {
        const sessionId = params.sessionId;
        const mode = promptText(params);
        log(`session/prompt ${sessionId} mode=${mode}`);
        const say = (text) =>
            client.notify("session/update", {
                sessionId,
                update: { sessionUpdate: "agent_message_chunk", messageId: "caps-report", content: { type: "text", text } },
            });

        if (mode === "outside") {
            await say(await attempt("outside", async () => {
                const result = await client.request("fs/read_text_file", { sessionId, path: process.env.ACP_CAPS_OUTSIDE });
                return `UNEXPECTED-OK:${result.content}`;
            }));
            return { stopReason: "end_turn" };
        }

        if (mode === "unknown-terminal") {
            await say(await attempt("unknown", async () => {
                await client.request("terminal/output", { sessionId, terminalId: "no-such-terminal" });
                return "UNEXPECTED-OK";
            }));
            return { stopReason: "end_turn" };
        }

        // run
        const parts = [`caps=${JSON.stringify(clientCapabilitiesSeen)}`];
        let readContent = "";
        parts.push(
            await attempt("read", async () => {
                const result = await client.request("fs/read_text_file", { sessionId, path: process.env.ACP_CAPS_READ });
                readContent = result.content;
                return readContent;
            }),
        );
        parts.push(
            await attempt("write", async () => {
                await client.request("fs/write_text_file", { sessionId, path: process.env.ACP_CAPS_WRITE, content: `written:${readContent}` });
                return "ok";
            }),
        );
        const defaultCmd = process.platform === "win32" ? `"${process.execPath}" -e "process.stdout.write('terminal-ok\\n'); process.exit(7)"` : "echo terminal-ok; exit 7";
        const terminalParams = { sessionId, command: process.env.ACP_CAPS_COMMAND ?? defaultCmd };
        if (process.env.ACP_CAPS_CWD) terminalParams.cwd = process.env.ACP_CAPS_CWD;
        const terminal = await attempt("terminal", async () => {
            const created = await client.request("terminal/create", terminalParams);
            // terminal/output 是非破坏性读取（返回至今累积的环形缓冲，对齐 ACP v1 规范与 Zed）：退出后的 after 包含完整输出
            const before = await client.request("terminal/output", { sessionId, terminalId: created.terminalId });
            const exit = await client.request("terminal/wait_for_exit", { sessionId, terminalId: created.terminalId });
            const after = await client.request("terminal/output", { sessionId, terminalId: created.terminalId });
            const release = await client.request("terminal/release", { sessionId, terminalId: created.terminalId });
            return [
                `id=${typeof created.terminalId === "string"}`,
                `exit=${exit.exitCode}/${exit.signal}`,
                `output=${after.output}`,
                `truncated=${after.truncated}`,
                `exitStatus=${JSON.stringify(after.exitStatus)}`,
                `release=${JSON.stringify(release) === "{}" ? "ok" : JSON.stringify(release)}`,
                `polls=${before.output.length > 0 ? "early" : "late"}`,
            ].join(" | terminal-");
        });
        parts.push(terminal);
        const text = parts.join(" | ");
        log(`report: ${text}`);
        await say(text);
        return { stopReason: "end_turn" };
    })
    .onRequest("session/close", ({ params }) => {
        log(`session/close ${params.sessionId}`);
        return {};
    })
    // stdio → web stream（Node 内置转换）。ndJsonStream(output, input)：第一参是写端
    .connect(sdk.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
conn.closed.then(() => {
    log("closed");
    process.exit(0);
});
