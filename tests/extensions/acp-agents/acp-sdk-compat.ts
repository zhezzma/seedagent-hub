/**
 * 类型哨兵（只做编译期校验，不含运行时逻辑，vitest 不收）。
 *
 * 本地结构类型（acp-sdk-runtime.ts）必须容纳真实 SDK 的对应类型，已纳入根 tsconfig.json
 * 由 `npm run typecheck` 常驻校验。方向：真实 → 本地（拿本地类型去调用真实对象）。
 * 两套入口各校验一遍：默认入口是 ACP v1，./experimental/v2 是协议 v2。
 */
import type * as Real from "@agentclientprotocol/sdk";
import type * as RealV2 from "@agentclientprotocol/sdk/experimental/v2";
import type {
    AcpActiveSession,
    AcpActiveSessionMessage,
    AcpClientApp,
    AcpClientConnection,
    AcpPermissionHandler,
    AcpPermissionOutcome,
    AcpRequestContext,
    AcpRequestPermissionRequest,
    AcpSdk,
    AcpSessionUpdate,
    AcpV1ClientApp,
    AcpWildcardHandler,
} from "../../../src/extensions/acp-agents/acp-sdk-runtime.js";

type RealClient = typeof Real.client;
type RealNdJsonStream = typeof Real.ndJsonStream;
type RealMessage = Awaited<ReturnType<Real.ActiveSession["nextUpdate"]>>;

// 各赋值点都是「真实对象当本地类型用」；值一律 null（只比类型，不产生运行时依赖）
export const clientFn = null as unknown as RealClient satisfies AcpSdk["client"];
// v1 的 ClientApp 额外带 fs / terminal 重载（v2 的没有——所以它们不并进通用的 AcpClientApp）
export const v1ClientApp = null as unknown as Real.ClientApp satisfies AcpV1ClientApp;
export const ndJsonStreamFn = null as unknown as RealNdJsonStream satisfies AcpSdk["ndJsonStream"];
export const connection = null as unknown as Real.ClientConnection satisfies AcpClientConnection;
export const session = null as unknown as Real.ActiveSession satisfies AcpActiveSession;
export const message = null as unknown as RealMessage satisfies AcpActiveSessionMessage;
export const update = null as unknown as Real.SessionUpdate satisfies AcpSessionUpdate;
export const permissionRequest = null as unknown as Real.RequestPermissionRequest satisfies AcpRequestPermissionRequest;
export const handlerContext = null as unknown as Real.ClientRequestContext<unknown> satisfies AcpRequestContext;
export const permissionContext = null as unknown as Real.ClientRequestContext<
    Real.RequestPermissionRequest
> satisfies AcpRequestContext<AcpRequestPermissionRequest>;

// onRequest 不能用 satisfies 比重载（返回递归的 this，比较结果不确定、注错不报——
// 实测 8 种写法对 4 类注错全漏）。改成「拿本地 handler 类型去调真实 ClientApp 的对应重载」：
// 方法名改了、handler 形参不兼容、上游删了通配重载，这里都调不通。
//
// 已知盲区：request(method, params: unknown) 的参数形状类型层不校验（如 initialize 的
// 请求体）——由 session-pool 端到端测试在运行时覆盖（fake agent 经真实 SDK 的 schema 校验）。
// 本文件的灵敏度靠阳性对照自证：注错后 tsc 必须报，报不出就说明断言是空转的。
export const wildcardCall = (app: Real.ClientApp, handler: AcpWildcardHandler): unknown => app.onRequest("*", handler);
export const permissionCall = (app: Real.ClientApp, handler: AcpPermissionHandler): unknown => app.onRequest("session/request_permission", handler);

// handler 里读到的 context：真实 context 要装得进本地声明（本地多要一个真实没有的字段 → 红）；
// method 必须是 string——本地类型带索引签名，删掉 method 声明它会退化成 unknown 而不报错
export const realContext = null as unknown as Real.ClientRequestContext<unknown> satisfies AcpRequestContext;
export const realPermissionContext = null as unknown as Real.ClientRequestContext<Real.RequestPermissionRequest> satisfies AcpRequestContext<AcpRequestPermissionRequest>;
export const methodIsString: string = null as unknown as AcpRequestContext["method"];
// 我们写死的方法名要在 SDK 的 client 方法名集合里（上游改名 → 红）。
// 用 ClientRequestHandlersByMethod 的键：稳定入口的类型没把 CLIENT_METHODS 常量再导出来
type RealClientMethod = keyof Real.ClientRequestHandlersByMethod;
export const permissionMethod: RealClientMethod = null as unknown as "session/request_permission";
// v1 专有 fs / terminal 方法名也必须落在真实 SDK 方法表里（上游改名 → 红）
export const v1ClientMethods: RealClientMethod[] = [
    "fs/read_text_file",
    "fs/write_text_file",
    "terminal/create",
    "terminal/output",
    "terminal/wait_for_exit",
    "terminal/release",
    "terminal/kill",
];
// v1 RequestError 构造器必须满足本地 AcpSdk["RequestError"]
export const v1RequestErrorCtor = null as unknown as typeof Real.RequestError satisfies NonNullable<AcpSdk["RequestError"]>;

// 反向：我们产出的 outcome 必须是协议接受的 outcome
export const outcome = { outcome: "selected", optionId: "x" } as const satisfies AcpPermissionOutcome satisfies Real.RequestPermissionResponse["outcome"];

// ─── v2 入口：同一套本地类型装 v2 的真实对象 ───────────────────────────────
type RealV2Message = Awaited<ReturnType<RealV2.ActiveSession["nextUpdate"]>>;

// v2 的 onRequest 多了 ExtensionMethod/UnrecognizedMethod 重载，不能直接用 satisfies 比对返回 this 的重载函数
// （见上方第 46-48 行）；改由下方 v2WildcardCall / v2PermissionCall 与 ReturnType 检查覆盖。
export const v2ClientOptions: Parameters<typeof RealV2.client>[0] = undefined as { name?: string } | undefined;
export const v2ClientReturn = null as unknown as ReturnType<typeof RealV2.client>["connect"] satisfies AcpClientApp["connect"];
export const v2NdJsonStreamFn = null as unknown as typeof RealV2.ndJsonStream satisfies AcpSdk["ndJsonStream"];
export const v2Connection = null as unknown as RealV2.ClientConnection satisfies AcpClientConnection;
export const v2Session = null as unknown as RealV2.ActiveSession satisfies AcpActiveSession;
export const v2Message = null as unknown as RealV2Message satisfies AcpActiveSessionMessage;
export const v2Update = null as unknown as RealV2.SessionUpdate satisfies AcpSessionUpdate;
export const v2PermissionRequest = null as unknown as RealV2.RequestPermissionRequest satisfies AcpRequestPermissionRequest;
export const v2HandlerContext = null as unknown as RealV2.ClientRequestContext<unknown> satisfies AcpRequestContext;
export const v2PermissionContext = null as unknown as RealV2.ClientRequestContext<
    RealV2.RequestPermissionRequest
> satisfies AcpRequestContext<AcpRequestPermissionRequest>;
// v2 的 onRequest：同一套本地 handler 类型也要能调通真实 v2 ClientApp 的对应重载
export const v2WildcardCall = (app: RealV2.ClientApp, handler: AcpWildcardHandler): unknown => app.onRequest("*", handler);
export const v2PermissionCall = (app: RealV2.ClientApp, handler: AcpPermissionHandler): unknown => app.onRequest("session/request_permission", handler);
export const v2RealContext = null as unknown as RealV2.ClientRequestContext<unknown> satisfies AcpRequestContext;
export const v2RealPermissionContext = null as unknown as RealV2.ClientRequestContext<
    RealV2.RequestPermissionRequest
> satisfies AcpRequestContext<AcpRequestPermissionRequest>;
export const v2PermissionMethod: keyof RealV2.ClientRequestHandlersByMethod = null as unknown as "session/request_permission";
// v2 RequestError 构造器必须满足本地 AcpSdk["RequestError"]
export const v2RequestErrorCtor = null as unknown as typeof RealV2.RequestError satisfies NonNullable<AcpSdk["RequestError"]>;
// v2 的 prompt 应答只带 messageId（停止原因走 stop 消息）；v1 的带 stopReason——本地类型两种都收
export const v2PromptResponse = null as unknown as Awaited<ReturnType<RealV2.ActiveSession["prompt"]>> satisfies Awaited<
    ReturnType<AcpActiveSession["prompt"]>
>;
export const v1PromptResponse = null as unknown as Awaited<ReturnType<Real.ActiveSession["prompt"]>> satisfies Awaited<
    ReturnType<AcpActiveSession["prompt"]>
>;
