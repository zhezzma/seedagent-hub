import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const sendMail = vi.fn();
const close = vi.fn();
const createTransport = vi.fn(() => ({ sendMail, close }));

// 核心广播契约绑定 spy：notification target 投递走 broadcastNotification
const broadcast = vi.fn();

// nodemailer 模块 mock：defaultCreateTransport（未注入工厂时）用的就是模块级 createTransport，
// 用独立 spy 验证它补齐了 SMTP 超时参数
const nmCreateTransport = vi.fn(() => ({ sendMail, close }));
vi.mock("nodemailer", async (importOriginal) => {
    const actual = await importOriginal<typeof import("nodemailer")>();
    return { ...actual, createTransport: (...args: unknown[]) => nmCreateTransport(...(args as [])) };
});

import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { DeliveryDispatcher, type DeliveryDispatchContext } from "@/extensions/scheduler/delivery-dispatcher.js";
import type { DeliveryTarget } from "@/extensions/scheduler/types.js";

const fullSmtp = {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    user: "bot@example.com",
    pass: "secret-pass",
    from: "seedagent@example.com",
};

const okContext: DeliveryDispatchContext = {
    source: "job",
    sourceId: "task-1",
    sourceName: "日报任务",
    agentId: "agent-1",
    sessionId: "session-1",
    executionStatus: "OK",
    resultSnippet: "任务已完成",
};

describe("scheduler email SMTP 投递", () => {
    beforeEach(() => {
        sendMail.mockReset().mockResolvedValue(undefined);
        close.mockReset();
        createTransport.mockClear();
        broadcast.mockClear();
        nmCreateTransport.mockClear();
        setSchedulerContext({
            id: "scheduler",
            events: { broadcastNotification: broadcast },
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        } as unknown as ExtensionContext);
    });

    afterEach(() => {
        setSchedulerContext(undefined);
    });

    it("配置齐全 → 真实 SMTP 发信，返回 OK", async () => {
        const dispatcher = new DeliveryDispatcher(() => fullSmtp, createTransport);
        const results = await dispatcher.dispatch([{ type: "email", to: ["a@x.com", "b@x.com"] }], okContext);

        expect(results).toHaveLength(1);
        expect(results[0].status).toBe("OK");
        expect(results[0].message).toContain("a@x.com, b@x.com");
        expect(createTransport).toHaveBeenCalledWith({
            host: "smtp.example.com",
            port: 465,
            secure: true,
            auth: { user: "bot@example.com", pass: "secret-pass" },
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
        const mail = sendMail.mock.calls[0][0];
        expect(mail.from).toBe("seedagent@example.com");
        expect(mail.to).toBe("a@x.com, b@x.com");
        expect(mail.subject).toContain("日报任务");
        expect(mail.subject).toContain("执行成功");
        expect(mail.text).toContain("任务已完成");
        expect(mail.text).toContain("task-1");
        // 发送后关闭传输器
        expect(close).toHaveBeenCalled();
    });

    it("SMTP 配置缺失/不完整 → FAILED 且不尝试连接", async () => {
        const dispatcher = new DeliveryDispatcher(() => null, createTransport);
        const results = await dispatcher.dispatch([{ type: "email", to: ["a@x.com"] }], okContext);

        expect(results[0].status).toBe("FAILED");
        expect(results[0].message).toContain("SMTP 配置缺失");
        expect(createTransport).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
    });

    it("SMTP 发送报错 → FAILED 且携带错误信息，不向调度循环抛错", async () => {
        sendMail.mockRejectedValue(new Error("535 authentication failed"));
        const dispatcher = new DeliveryDispatcher(() => fullSmtp, createTransport);
        const failContext: DeliveryDispatchContext = { ...okContext, executionStatus: "FAIL", resultSnippet: "", error: "任务爆炸" };

        const results = await dispatcher.dispatch([{ type: "email", to: ["a@x.com"] } as DeliveryTarget], failContext);

        expect(results[0].status).toBe("FAILED");
        expect(results[0].message).toContain("535 authentication failed");
        await expect(dispatcher.dispatch([{ type: "email", to: ["a@x.com"] } as DeliveryTarget], failContext)).resolves.toBeDefined();
    });

    it("email target FAILED 时同批 notification target 仍正常投递", async () => {
        sendMail.mockRejectedValue(new Error("connection refused"));
        const dispatcher = new DeliveryDispatcher(() => fullSmtp, createTransport);

        const results = await dispatcher.dispatch(
            [{ type: "email", to: ["a@x.com"] }, { type: "notification" }] as DeliveryTarget[],
            okContext,
        );

        // email 失败不阻断同批后续 target：notification 照常 broadcast 且返回 OK
        expect(results).toHaveLength(2);
        expect(results[0].status).toBe("FAILED");
        expect(results[0].message).toContain("connection refused");
        expect(results[1].status).toBe("OK");
        expect(results[1].message).toContain("Notification broadcast delivered");
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
            message: "任务已完成",
            title: "日报任务",
            type: "info",
        }));
    });

    it("defaultCreateTransport 补齐 SMTP 超时参数", async () => {
        const dispatcher = new DeliveryDispatcher(() => fullSmtp); // 不注入工厂 → 默认 createTransport
        const results = await dispatcher.dispatch([{ type: "email", to: ["a@x.com"] }] as DeliveryTarget[], okContext);

        expect(results[0].status).toBe("OK");
        expect(nmCreateTransport).toHaveBeenCalledWith({
            host: "smtp.example.com",
            port: 465,
            secure: true,
            auth: { user: "bot@example.com", pass: "secret-pass" },
            connectionTimeout: 15000,
            greetingTimeout: 15000,
            socketTimeout: 30000,
        });
    });
});
