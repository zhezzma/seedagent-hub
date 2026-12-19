// 测试用 fake ACP agent：独立子进程，真实 stdio NDJSON，走官方 SDK 的 agent()——**双栈**。
//
// ACP_FAKE_PROTOCOLS（环境变量）决定它对 client 表现成哪一类真实对端：
//   auto（缺省）：SDK 的 agentProtocolRouter 同时挂 v1 与 v2——与 claude-agent-acp /
//                codex-acp 同构（client 请求 2 给 v2，其余给 v1）；
//   v1：只挂 v1 入口、没有路由器——与 gemini --acp 同构（钉在 v1：对 v2 的 initialize
//       照回 v1 形状的应答，由 client 自己识别并回退）；
//   v2：只挂 v2 入口——对 v1 的 initialize 回 -32022（Unsupported protocol version）；
//   router-v1：挂了官方路由器但只注册 v1——「先用上路由器、还没加 v2 支持」的过渡形态；
//   rejects-v2 / rejects-all：在 SDK 之前先截第一条 initialize，按规范回「不支持该协议版本」
//                （-32022 + data.supported）——前者 supported:[1]（对端只认 v1），后者 [3]（换了版本也没用）。
//
// 行为由 argv[2] 指定：echo（默认）| multi（多消息交错分块）| permission（先发
// request_permission 再回文本）| hang（不响应 prompt）| slow（每轮固定延时，检测同一
// session 的回合重叠）| rendezvous（等另一个 session 的回合也开跑才结束，证明两次调用真并发）|
// hang-init（起来但永不应答 initialize——等交互式登录的那种）| noisy（stdout 混入非 JSON 行）|
// die-on-prompt（收到 prompt 直接退出——崩溃）| auth（initialize 报登录方式；没登录时 prompt 回
// -32000 Authentication required；登录标记文件存在则照常 echo）| login（终端型登录：打印提示、
// 等一行输入，读到 ACP_FAKE_LOGIN_CODE 写的码即写标记文件并以 0 退出，否则以 1 退出）|
// options（记录 session/new 的参数、set_mode / set_config_option 的调用，经 __stats__ 暴露）|
// rich（thought 流 / notice / plan / 工具 diff 内容 / 压缩 / 选项更新一次全发——补齐面的回归样本）。
//
// ACP_FAKE_NO_IMAGE=1：initialize 不声明图片输入能力（池子应过滤 prompt 的图片并注明）。
//
// 有状态：按 sessionId 记轮次、协议版本与关闭标记——「上下文是否延续」「协商到哪一版」
// 因此都可以直接断言。prompt 为 "__stats__" 时回 agent 侧状态的 JSON。
//
// SDK 入口直接来自 devDependencies（@agentclientprotocol/sdk）。
const protocols = process.env.ACP_FAKE_PROTOCOLS ?? "auto";
if (!["auto", "v1", "v2", "router-v1", "rejects-v2", "rejects-all"].includes(protocols)) {
    throw new Error(`ACP_FAKE_PROTOCOLS must be auto|v1|v2|router-v1|rejects-v2|rejects-all, got ${protocols}`);
}
// 最后一个参数是模式：终端型登录会让 client 在启动命令后面追加 "login"（协议就是这么定义的，没有 command 字段）
const mode = process.argv.at(-1) === "login" ? "login" : (process.argv[2] ?? "echo");

// ─── 不需要 SDK 的模式：握手不应答 / 登录 ─────────────────────────────────
// 各分支要么进程退出、要么永远挂起（top-level await 不落地），绝不落到后面的连接逻辑
if (mode === "hang-init") {
    // 起来了但永不应答 initialize（等交互式登录的那种）：读掉 stdin，靠 client 的握手超时收场
    process.stdin.resume();
    await new Promise(() => {});
} else if (mode === "login") {
    // 终端型登录：提示 → 等一行 → 对码。标记文件让随后重拉的 auth 模式 agent 知道已登录
    process.stdout.write("打开 https://example.test/login 完成登录，然后粘贴代码：\n");
    process.stdin.setEncoding("utf8");
    let line = "";
    const timer = setTimeout(() => {
        process.stderr.write("login: timeout\n");
        process.exit(2);
    }, 30000);
    await new Promise((resolve) => {
        process.stdin.on("data", (chunk) => {
            line += chunk;
            if (!/[\r\n]/.test(line)) return;
            clearTimeout(timer);
            if (line.trim() === process.env.ACP_FAKE_LOGIN_CODE) {
                writeFileSync(process.env.ACP_FAKE_AUTH_MARKER, new Date().toISOString());
                process.stdout.write("登录成功\n");
                process.exit(0);
            }
            process.stdout.write("代码不对\n");
            process.exit(1);
        });
        process.stdin.on("end", () => resolve());
    });
    process.exit(1);
}

const v1 = protocols !== "v2" ? await import("@agentclientprotocol/sdk") : undefined;
const v2 = protocols !== "v1" ? await import("@agentclientprotocol/sdk/experimental/v2") : undefined;
import { Readable, Writable } from "node:stream";
import { existsSync, rmSync, writeFileSync } from "node:fs";

/** auth 模式：登录标记文件存在 = 已登录（由 login 模式写入；未指定标记路径视为已登录）。 */
const loggedIn = () => (process.env.ACP_FAKE_AUTH_MARKER ? existsSync(process.env.ACP_FAKE_AUTH_MARKER) : true);
/**
 * initialize 报告的登录方式，与 Antigravity CLI 的真实形态同构：终端型 + 浏览器型 + 环境变量型。
 * 字段形状以 SDK 2.12.1 的 schema 为准（两版不同）：v1 用 id、agent 型不带 type、env 是对象；
 * v2 一律 methodId + type、env 是 [{name, value}]。终端型没有 command——client 用 agent 的启动命令
 * 追加 args 另起进程；且只有 client 声明了 clientCapabilities.auth.terminal 才报（与 Antigravity 同款条件）。
 */
const authMethods = (version) => {
    const terminal = { type: "terminal", name: "Log in from the terminal", args: ["login"] };
    const web = { name: "Log in with Google" };
    const apiKey = { name: "Gemini API key" };
    const caps = clientCaps.value;
    const wantsTerminal = !!(caps && (caps.auth?.terminal === true || (caps.auth?.terminal && typeof caps.auth.terminal === "object")));
    const terminalEntry = version === 2 ? { ...terminal, methodId: "terminal-login", env: [] } : { ...terminal, id: "terminal-login", env: {} };
    const rest = version === 2
        ? [{ type: "agent", methodId: "oauth-personal", ...web }, { type: "agent", methodId: "gemini-api-key", ...apiKey }]
        : [{ id: "oauth-personal", ...web }, { id: "gemini-api-key", ...apiKey }];
    return [...(wantsTerminal ? [terminalEntry] : []), ...rest];
};
/** 规范定义的错误应答：必须用 SDK 的 RequestError——普通 Error 抛出会被包成 -32603 内部错误。 */
const requestError = (code, message) => new (v1 ?? v2).RequestError(code, message);
/** initialize 时 client 声明的能力（fs/terminal 透传是否被 client 接受）。 */
const clientCaps = { value: null };

const log = (msg) => process.stderr.write(`[fake-agent:${mode}/${protocols}] ${msg}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const STATS_PROMPT = "__stats__";
// slow 模式每轮的延时（毫秒）；卡住超时的用例靠环境变量把它调到阈值之上
const SLOW_MS = Number(process.env.ACP_FAKE_SLOW_MS ?? 800);
const RENDEZVOUS_WAIT_MS = 6000;

/** sessionId → { turns, cwd, closed, protocol }：agent 侧的会话状态。 */
const sessions = new Map();
/** 开始过回合的 sessionId（只增不减）：rendezvous 模式据此判断「另一个 session 也开跑了」。 */
const started = new Set();
/** set_mode / set_config_option 的调用记录（options 模式经 __stats__ 暴露）。 */
const setCalls = [];
let requestErrorCtor = null;
/** 此刻有在途回合的 sessionId：slow 模式据此检测回合重叠。 */
const inTurn = new Set();
/** 收到 session/close 的 sessionId（按顺序）。 */
const closed = [];

const promptText = (params) => (typeof params.prompt === "string" ? params.prompt : (params.prompt[0]?.text ?? ""));

/**
 * 按协议版本装一套 handler：业务逻辑共用，差异只在应答形状上——
 * v1：进度是 tool_call + tool_call_update，prompt 的应答带 stopReason；
 * v2：进度只有 tool_call_update，回合以 state_update(idle) 收尾，应答只带 messageId；
 *     echo 模式在分块之后再发一条**整条** agent_message（同 messageId），用来实证
 *     「整条替换同号分块」的聚合语义。
 */
function registerHandlers(sdk, version) {
    /** 发一条 session/update 通知（两版同名同信封）。 */
        const update = (client, sessionId, payload) => client.notify("session/update", { sessionId, update: payload });
    const chunk = (client, sessionId, messageId, text) =>
        update(client, sessionId, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    const toolProgress = async (client, sessionId) => {
        if (version === 2) {
            // v2 没有 tool_call 变体（只有 tool_call_update / state_update）
            await update(client, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "搜索仓库", kind: "search", status: "in_progress" });
            await update(client, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "搜索仓库", status: "completed" });
            return;
        }
        await update(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "搜索仓库", kind: "search", status: "in_progress" });
        await update(client, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "搜索仓库", status: "completed" });
    };
    /** 回合收尾：v2 必须发 state_update(idle)——client 的 stop 消息由它触发，不由应答触发。 */
    const finish = async (client, sessionId, stopReason) => {
        if (version === 2) {
            await update(client, sessionId, { sessionUpdate: "state_update", state: "idle", stopReason });
            return { messageId: `final-${sessionId}` };
        }
        return { stopReason };
    };

    let chain = sdk
        .agent({ name: `fake-agent-v${version}` })
        .onRequest("initialize", ({ params }) => {
            // 记录 client 声明的能力（fs/terminal 透传是否被 client 接受）
            clientCaps.value = params.clientCapabilities ?? params.capabilities ?? null;
            // 声明图片输入能力（对齐真实 agent）；ACP_FAKE_NO_IMAGE=1 时不声明——池子必须过滤图片
            const supportsImage = !process.env.ACP_FAKE_NO_IMAGE;
            return version === 2
                ? {
                      protocolVersion: 2,
                      info: { name: "fake-agent", version: "0.0.0" },
                      capabilities: supportsImage ? { session: { prompt: { image: {} } } } : {},
                      authMethods: authMethods(version),
                  }
                : {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: false, ...(supportsImage ? { promptCapabilities: { image: true } } : {}) },
                      authMethods: authMethods(version),
                  };
        })
        .onRequest("session/new", ({ params }) => {
            const sessionId = `s-${Math.random().toString(36).slice(2, 8)}`;
            const state = { turns: 0, cwd: params.cwd, closed: false, protocol: version, sessionNew: params, prompts: [], currentMode: "code", currentModel: "agy-default", configOptions: null };
            sessions.set(sessionId, state);
            log(`session/new ${sessionId} cwd=${params.cwd}`);
            // options 模式：声明模式与配置项，供 client 采集与设置。两版字段名不同（schema 核实）：
            // v1 的选项项用 id、另有独立的 modes；v2 的选项项用 configId、模式是 category=mode 的配置项
            if (mode === "options") {
                // 会话记住自己的当前值：设置之后 current_mode_update 与应答里的 currentValue 如实回报
                const modelOption = { name: "Model", category: "model", type: "select", currentValue: () => state.currentModel, options: [{ value: "agy-default", name: "Default" }, { value: "gemini-4", name: "Gemini 4" }] };
                const modeOption = { name: "Thinking mode", category: "mode", type: "select", currentValue: () => state.currentMode, options: [{ value: "code", name: "Code" }, { value: "plan", name: "Plan" }] };
                const configOptions = () =>
                    version === 2
                        ? [{ ...modelOption, currentValue: modelOption.currentValue(), configId: "model" }, { ...modeOption, currentValue: modeOption.currentValue(), configId: "mode" }]
                        : [{ ...modelOption, currentValue: modelOption.currentValue(), id: "model" }];
                state.configOptions = configOptions;
                return version === 2
                    ? { sessionId, configOptions: configOptions() }
                    : { sessionId, modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }] }, configOptions: configOptions() };
            }
            return { sessionId };
        });
    // agent 自处理的登录：v1 叫 authenticate、v2 叫 auth/login（参数都是 {methodId}）。
    // 终端型方式传进来是违规的（规范要求 client 自己跑）；不认识的 methodId 按规范回 -32000
    const loginName = version === 1 ? "authenticate" : "auth/login";
    chain = chain.onRequest(loginName, ({ params }) => {
        const method = authMethods(version).find((item) => (item.methodId ?? item.id) === params.methodId);
        if (!method || method.type === "terminal") throw requestError(-32000, `Unknown auth method: ${params.methodId}`);
        writeFileSync(process.env.ACP_FAKE_AUTH_MARKER, new Date().toISOString());
        return {};
    });
    // auth/logout 只存在于 v2：删掉登录标记文件（验证「登出后未登录」路径）
    if (version === 2) {
        chain = chain.onRequest("auth/logout", () => {
            if (process.env.ACP_FAKE_AUTH_MARKER && existsSync(process.env.ACP_FAKE_AUTH_MARKER)) rmSync(process.env.ACP_FAKE_AUTH_MARKER);
            return {};
        });
    }
    // session/set_mode 只存在于 v1（v2 的方法表里没有它，SDK 2.12.1 methods.d.ts 核实）
    if (version === 1) {
        chain = chain.onRequest("session/set_mode", ({ params }) => {
            setCalls.push({ method: "session/set_mode", params });
            const state = sessions.get(params.sessionId);
            if (state) state.currentMode = params.modeId;
            return {};
        });
    }
    return chain
        .onRequest("session/set_config_option", ({ params }) => {
            setCalls.push({ method: "session/set_config_option", params });
            const state = sessions.get(params.sessionId);
            if (state) {
                if (params.configId === "mode") state.currentMode = params.value;
                if (params.configId === "model") state.currentModel = params.value;
            }
            // 两版的应答都必带 configOptions（schema 核实）：如实回报设置后的全部选项
            return { configOptions: state?.configOptions ? state.configOptions() : [] };
        })
        .onRequest("session/prompt", async ({ params, client }) => {
            const sessionId = params.sessionId;
            const text = promptText(params);
            const state = sessions.get(sessionId);
            // 已被 session/close 的会话不再接受 prompt（agent 侧真的释放了）
            if (!state || state.closed) throw new Error(`unknown or closed session: ${sessionId}`);
            state.turns += 1;
            state.prompts.push(params.prompt);
            const messageId = `m-${state.turns}`;
            log(`session/prompt ${sessionId} #${state.turns} text=${JSON.stringify(text)}`);

            if (text === STATS_PROMPT) {
                const stats = {
                    pid: process.pid,
                    setCalls,
                    clientCapabilities: clientCaps.value,
                    sessionNew: [...sessions.values()].map((item) => item.sessionNew ?? null),
                    promptHistory: [...sessions.values()].map((item) => item.prompts),
                    sessions: Object.fromEntries([...sessions].map(([id, s]) => [id, s.turns])),
                    closed,
                    protocols,
                    sessionProtocols: Object.fromEntries([...sessions].map(([id, s]) => [id, `v${s.protocol}`])),
                };
                await chunk(client, sessionId, messageId, JSON.stringify(stats));
                return finish(client, sessionId, "end_turn");
            }
            if (mode === "hang") return new Promise(() => {}); // 永不响应，等 cancel
            if (mode === "die-on-prompt") {
                // 收到 prompt 就崩：client 侧 pending 的请求要干净地失败，且往已死进程的 stdin 写入不能炸进程
                log("dying on prompt");
                process.exit(3);
            }
            if (mode === "noisy") process.stdout.write("info: turn starting\n");
            if (mode === "auth" && !loggedIn()) {
                // 规范定义的「需要登录」：-32000（与 Antigravity CLI 同码同文案）
                throw requestError(-32000, "Authentication required");
            }

            if (mode === "permission") {
                // 反向请求：client 必须应答 session/request_permission（v2 要求带 title）
                const decision = await client.request("session/request_permission", {
                    sessionId,
                    ...(version === 2 ? { title: "写入文件" } : {}),
                    toolCall: { toolCallId: "tc1", title: "写入文件", kind: "edit", status: "pending" },
                    options: [
                        { optionId: "allow", name: "允许", kind: "allow_once" },
                        { optionId: "reject", name: "拒绝", kind: "reject_once" },
                    ],
                });
                log(`permission outcome=${JSON.stringify(decision.outcome)}`);
                const allowed = decision.outcome.outcome === "selected" && decision.outcome.optionId === "allow";
                await chunk(client, sessionId, messageId, `permission→${allowed ? "allowed" : "rejected"}`);
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "slow") {
                // 回合重叠：同一 session 前一轮未结束又来了 prompt——客户端没串行化才会发生
                if (inTurn.has(sessionId)) {
                    await chunk(client, sessionId, messageId, `OVERLAP:${text}`);
                    return finish(client, sessionId, "end_turn");
                }
                inTurn.add(sessionId);
                try {
                    await sleep(SLOW_MS);
                } finally {
                    inTurn.delete(sessionId);
                }
                await chunk(client, sessionId, messageId, `done:${text}`);
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "rendezvous") {
                // 记录「我开跑了」，再等另一个 session 也开跑；等不到说明被串行化了。
                // started 只增不减：对方的回合可能很短，用「此刻在跑」的集合会漏判
                started.add(sessionId);
                await chunk(client, sessionId, messageId, `STARTED:${text}\n`);
                const otherRunning = () => [...started].some((id) => id !== sessionId);
                for (const deadline = Date.now() + RENDEZVOUS_WAIT_MS; !otherRunning() && Date.now() < deadline; ) await sleep(10);
                await chunk(client, sessionId, messageId, `${otherRunning() ? "done" : "TIMEOUT"}:${text}`);
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "multi") {
                // 三个消息号交错出现：期望顺序 = 首次出现的顺序（A1 A2 B1）
                await chunk(client, sessionId, "m-a", "A1");
                await chunk(client, sessionId, "m-b", "B1");
                await chunk(client, sessionId, "m-a", "A2");
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "unkeyed-interleave") {
                // v1 省略 messageId 时交替发 text → thought → text：第二段 text 不得因复用已 flush 槽位而丢失
                await update(client, sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一段" } });
                await update(client, sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考中" } });
                await update(client, sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二段" } });
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "compaction-chunks") {
                // compaction_summary_chunk 先流式累积，随后 compaction_update 仅改 status（省略 summary）应携带累积的摘要
                await update(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c-stream", status: "in_progress" });
                await update(client, sessionId, { sessionUpdate: "compaction_summary_chunk", compactionId: "c-stream", content: { type: "text", text: "摘要前段+" } });
                await update(client, sessionId, { sessionUpdate: "compaction_summary_chunk", compactionId: "c-stream", content: { type: "text", text: "摘要后段" } });
                await update(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c-stream", status: "completed" });
                // 未知 planId 的 plan_removed 应被忽略
                await update(client, sessionId, { sessionUpdate: "plan_removed", planId: "unknown-plan" });
                await chunk(client, sessionId, messageId, "compaction-ok");
                return finish(client, sessionId, "end_turn");
            }

            if (mode === "rich") {
                // 补齐面的一次性回归（严格对齐 ACP v1/v2 schema）：
                // 1) thought 携带标准 ContentBlock（type:"text"），v2 再发同号整条 agent_thought（upsert 替换而非重复追加）
                await update(client, sessionId, { sessionUpdate: "agent_thought_chunk", messageId: "thought-1", content: { type: "text", text: "思考：先定位文件再改。" } });
                if (version === 2) {
                    await update(client, sessionId, { sessionUpdate: "agent_thought", messageId: "thought-1", content: [{ type: "text", text: "思考：先定位文件再改。（整条）" }] });
                }
                // 2) notice
                await update(client, sessionId, { sessionUpdate: "notice", severity: "warning", title: "MCP server unavailable", description: "已回退到内置工具" });
                // 3) plan（v1 整条 plan；v2 plan_update；PlanEntryPriority 枚举是 high/medium/low）
                if (version === 1) {
                    await update(client, sessionId, { sessionUpdate: "plan", entries: [{ content: "梳理调用点", priority: "medium", status: "completed" }, { content: "改实现", priority: "medium", status: "in_progress" }] });
                } else {
                    await update(client, sessionId, { sessionUpdate: "plan_update", plan: { type: "items", planId: "p1", entries: [{ content: "梳理调用点", priority: "medium", status: "completed" }, { content: "改实现", priority: "medium", status: "in_progress" }] } });
                }
                // 4) 工具内容：先发部分更新（缺省 status / 带单对象 ContentBlock + terminal + session），再终态 completed 带 diff；v2 额外走 tool_call_content_chunk
                await update(client, sessionId, {
                    sessionUpdate: version === 1 ? "tool_call" : "tool_call_update",
                    toolCallId: "t-content",
                    title: "检查输出",
                    kind: "read",
                    status: "in_progress",
                });
                await update(client, sessionId, {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t-content",
                    // 省略 status：部分更新不应提前落 toolResult；content 里的 type:"content" 是单个 ContentBlock 对象
                    content: [
                        { type: "content", content: { type: "text", text: "扫描完成：命中 3 处" } },
                        { type: "terminal", terminalId: "term-9" },
                        { type: "session", sessionId: "sub-ref-1" },
                    ],
                });
                if (version === 2) {
                    await update(client, sessionId, {
                        sessionUpdate: "tool_call_content_chunk",
                        toolCallId: "t-content",
                        content: { type: "content", content: { type: "text", text: "流式追加段" } },
                    });
                }
                await update(client, sessionId, {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t-content",
                    status: "completed",
                });
                await update(client, sessionId, {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t-rich",
                    title: "编辑文件",
                    kind: "edit",
                    status: "completed",
                    content:
                        version === 1
                            ? [{ type: "diff", path: "src/a.ts", oldText: "let a = 1;", newText: "let a = 2;" }]
                            : [{ type: "diff", changes: [{ operation: "modify", path: "src/a.ts" }], patch: { format: "git_patch", text: "@@ -1 +1 @@\n-let a = 1;\n+let a = 2;" } }],
                });
                await update(client, sessionId, {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t-fail",
                    title: "运行失败命令",
                    kind: "execute",
                    status: "failed",
                    content: [{ type: "content", content: { type: "text", text: "exit code 2" } }],
                });
                // 5) compaction
                await update(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
                await update(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [{ type: "text", text: "已压缩 3 轮对话" }] });
                // 6) config_option_update（含 Grouped 分组选项：v1 用 group、v2 用 groupId，对齐 SDK schema）
                const groupedOptions = [
                    { ...(version === 2 ? { groupId: "default" } : { group: "default" }), name: "Default", options: [{ value: "new-model", name: "New Model" }, { value: "fast-model", name: "Fast Model" }] },
                ];
                await update(client, sessionId, {
                    sessionUpdate: "config_option_update",
                    configOptions: [
                        version === 1
                            ? { id: "model", name: "Model", category: "model", type: "select", currentValue: "new-model", options: groupedOptions }
                            : { configId: "model", name: "Model", category: "model", type: "select", currentValue: "new-model", options: groupedOptions },
                    ],
                });
                await chunk(client, sessionId, messageId, `rich:${text}`);
                return finish(client, sessionId, "end_turn");
            }

            // echo：会话标题 / 用量 / 模式通知 + 两条 tool 进度 + 文本（前缀 + 原样回显 + agent 侧的会话内条数）
            await update(client, sessionId, { sessionUpdate: "session_info_update", title: `回复：${text.slice(0, 8)}` });
            await update(client, sessionId, { sessionUpdate: "usage_update", used: 1200, size: 200000 });
            if (version === 1) await update(client, sessionId, { sessionUpdate: "current_mode_update", currentModeId: state.currentMode });
            await toolProgress(client, sessionId);
            const parts = [`回复(${mode})：`, text, `｜本会话第 ${state.turns} 条`];
            for (const part of parts) await chunk(client, sessionId, messageId, part);
            if (version === 2) {
                await update(client, sessionId, { sessionUpdate: "agent_message", messageId, content: [{ type: "text", text: parts.join("") }] });
            }
            return finish(client, sessionId, "end_turn");
        })
        // session/cancel 是 client → agent 的 notification（无应答）
        .onNotification("session/cancel", ({ params }) => {
            log(`session/cancel ${params.sessionId}`);
        })
        .onRequest("session/close", ({ params }) => {
            const state = sessions.get(params.sessionId);
            if (state) state.closed = true;
            closed.push(params.sessionId);
            log(`session/close ${params.sessionId}`);
            return {};
        });
}

/**
 * 规范定义的版本拒绝：SDK 自己的 initialize 应答没法伪造，所以在 SDK 之前先截第一条消息。
 * 请求 v2 → 回 -32022（data.supported 说明对端认哪些版本）；请求 v1 → 把已读出的那一行
 * 连同余量、后续 stdin 拼成新读流转交 SDK 的 v1 agent。
 */
async function rejectThenServeV1(v1, supported) {
    const iterator = process.stdin[Symbol.asyncIterator]();
    let buffered = "";
    let first = null;
    while (first === null) {
        const { value, done } = await iterator.next();
        if (done) process.exit(0);
        buffered += value.toString("utf8");
        const newline = buffered.indexOf("\n");
        if (newline >= 0) {
            first = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
        }
    }
    const message = JSON.parse(first);
    if (message.params?.protocolVersion === 2) {
        process.stdout.write(
            `${JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32022, message: "Unsupported protocol version", data: { requested: 2, supported } },
            })}\n`,
        );
        return; // client 会关连接并结束本进程
    }
    const { Readable: NodeReadable } = await import("node:stream");
    const rest = (async function* () {
        for (;;) {
            const { value, done } = await iterator.next();
            if (done) return;
            yield value;
        }
    })();
    // 回放的是字节块（Buffer）：SDK 的 NDJSON 流按字节解码，喂字符串块会让对端读到一半挂住
    const replay = NodeReadable.from(
        (async function* () {
            yield Buffer.from(`${first}\n`, "utf8");
            if (buffered) yield Buffer.from(buffered, "utf8");
            yield* rest;
        })(),
    );
    const conn = registerHandlers(v1, 1).connect(v1.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(replay)));
    conn.closed.then(() => process.exit(0));
}

if (protocols === "rejects-v2" || protocols === "rejects-all") {
    // 拒绝模式要自己读 stdin：stdin 一旦转成 web 流就被锁住，所以只在其它模式里转
    await rejectThenServeV1(v1, protocols === "rejects-v2" ? [1] : [3]);
} else {
    // stdio → web stream（Node 内置转换）。ndJsonStream(output, input)：第一参是写端
    if (mode === "noisy") {
        // 启动横幅等非 JSON 行混在 stdout 里（真实 agent 的常见毛病）：client 必须过滤而不是让协议流报错
        process.stdout.write("Antigravity CLI 1.5.20\n");
        process.stdout.write("(c) 2026 Google — loading...\n\n");
    }
    const stream = (v2 ?? v1).ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
    let conn;
    if (protocols === "auto") {
        // 与 claude-agent-acp 的 acpProtocolRouter 同构：读到 initialize 才按请求的版本开连接
        conn = v2.agentProtocolRouter().withV1(registerHandlers(v1, 1)).withV2(registerHandlers(v2, 2)).connect(stream);
    } else if (protocols === "router-v1") {
        conn = v2.agentProtocolRouter().withV1(registerHandlers(v1, 1)).connect(stream);
    } else {
        conn = registerHandlers(protocols === "v2" ? v2 : v1, protocols === "v2" ? 2 : 1).connect(stream);
    }
    conn.closed.then(() => {
        log("closed");
        process.exit(0);
    });
}
