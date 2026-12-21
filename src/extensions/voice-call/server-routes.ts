/** voice-call 服务端路由：settings / config / delegate。 */
import { Hono } from "hono";
import { fail, reply, type ExtensionContext, type SessionObserverHandle } from "@seedagent/sdk";
import { maskSecret, parseJsonBody, resolveMaskedSecret } from "../../shared/model-selection.js";
import { cleanForSpeech, readConfig, ReplyCollector, str } from "./core.js";

const DELEGATE_WAIT_MS = 25_000;
const SETTLED_MAX_MS = 10 * 60_000;
export const SPEAK_EVENT = "ext.voice_speak";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** delegate 按会话防重入：上一件没干完（最多等 10 分钟）就不接新的，防两个 collector 串话。 */
const busy = new Set<string>();

/** run 返回响应和 settled（任务真正干完）；busy 等 settled 才释放，响应可先回。调用方先查 busy。 */
function serialize<T>(
    sessionId: string,
    run: () => Promise<{ response: T; settled: Promise<unknown> }>,
): Promise<T> {
    busy.add(sessionId);
    const started = run();
    const tail = started.then(
        (r) => Promise.race([r.settled, delay(SETTLED_MAX_MS)]),
        () => undefined,
    );
    void tail.then(() => busy.delete(sessionId));
    return started.then((r) => r.response);
}

export function createVoiceCallRoutes(ctx: ExtensionContext): Hono {
    const app = new Hono();

    const settingsBody = () => {
        const cfg = readConfig(ctx);
        return {
            apiKey: maskSecret(cfg.apiKey),
            voice: cfg.voice,
            language: cfg.language,
            listenModel: cfg.listenModel,
        };
    };

    app.get("/settings", (c) => reply(c, settingsBody()));

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const prev = readConfig(ctx);
        ctx.config.update((current) => ({
            ...current,
            apiKey: resolveMaskedSecret(parsed.body.apiKey, prev.apiKey),
            voice: str(parsed.body.voice, prev.voice),
            language: str(parsed.body.language, prev.language),
            listenModel: str(parsed.body.listenModel, prev.listenModel),
        }));
        return reply(c, settingsBody());
    });

    // 客户端直连 Deepgram 用：返回设置里填的 key 和语音配置
    app.get("/config", (c) => {
        const cfg = readConfig(ctx);
        if (!cfg.apiKey) return fail(c, "还没填 Deepgram API key，先去扩展设置里填", 400);
        return reply(c, cfg);
    });

    app.post("/delegate", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const sessionId = typeof parsed.body.sessionId === "string" ? parsed.body.sessionId : "";
        const task = typeof parsed.body.task === "string" ? parsed.body.task.trim() : "";
        if (!sessionId || !task) return fail(c, "sessionId 和 task 必填", 400);
        // 上一件还没干完就不排队，直接回忙
        if (busy.has(sessionId)) return reply(c, { text: "上一件还在处理，等它完了再说", pending: false });

        return serialize(sessionId, async () => {
            let handle: SessionObserverHandle;
            try {
                handle = (await ctx.sessions.ensure(sessionId)) as unknown as SessionObserverHandle;
            } catch (e) {
                return { response: fail(c, e instanceof Error ? e.message : String(e), 400), settled: Promise.resolve() };
            }
            const collector = new ReplyCollector();
            const off = handle.observe((event) => collector.handle(event));
            let driveError: unknown;
            let finished = "";
            const finish = (emit: boolean, fallback = "") => {
                if (finished) return finished;
                off();
                finished = fallback
                    || (driveError instanceof ctx.sessions.SessionBusyError
                        ? "会话正忙，等它跑完再说"
                        : cleanForSpeech(collector.text)
                            || (driveError
                                ? `处理失败：${driveError instanceof Error ? driveError.message : String(driveError)}`
                                : "处理完了，没有文字回复。"));
                // done 时结果随响应返回，不再 emit 防重复播报；超时补播才 emit
                if (emit) ctx.events.emit(sessionId, SPEAK_EVENT, { text: finished, sessionId }, { refreshMessages: "when-idle" });
                return finished;
            };

            // prompt 等整轮跑完才 resolve，不能 await 它再等 collector（25 秒超时永远轮不到）
            const drive = ctx.sessions.prompt(sessionId, task).then(
                () => null,
                (error: unknown) => (driveError = error),
            );
            const winner = await Promise.race([
                drive.then(() => "done" as const),
                delay(DELEGATE_WAIT_MS).then(() => "timeout" as const),
            ]);
            if (winner === "done") {
                return { response: reply(c, { text: finish(false), pending: false }), settled: drive };
            }
            // 超时先回一句，干完（或 10 分钟兜底）推补播事件；busy 仍等 settled 不串话
            const settled = Promise.race([
                drive.then(() => false),
                delay(SETTLED_MAX_MS).then(() => true),
            ]).then((timedOut) => finish(true, timedOut ? "还在处理，结果看聊天界面" : ""));
            return { response: reply(c, { text: "正在处理，稍等一下。", pending: true }), settled };
        });
    });

    return app;
}
