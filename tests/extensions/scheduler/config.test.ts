import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { readSchedulerConfig, writeSchedulerConfig, DEFAULT_SCHEDULER_CONFIG } from "@/extensions/scheduler/config.js";

const getMock = vi.fn();
const updateMock = vi.fn();
const errorSpy = vi.fn();

beforeEach(() => {
    getMock.mockReset();
    updateMock.mockReset();
    errorSpy.mockReset();
    setSchedulerContext({
        id: "scheduler",
        config: {
            get: getMock,
            update: updateMock,
        },
        log: { info: vi.fn(), warn: vi.fn(), error: errorSpy, debug: vi.fn() },
    } as unknown as ExtensionContext);
});

describe("scheduler 扩展配置", () => {
    it("缺省回退默认值", () => {
        getMock.mockReturnValue(undefined);
        expect(readSchedulerConfig()).toEqual(DEFAULT_SCHEDULER_CONFIG);
    });

    it("部分字段缺失逐项回退", () => {
        getMock.mockReturnValue({ every: "5m" });
        const cfg = readSchedulerConfig();
        expect(cfg.every).toBe("5m");
        expect(cfg.sessionMode).toBe(DEFAULT_SCHEDULER_CONFIG.sessionMode);
        expect(cfg.deliveryTargets).toEqual(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
    });

    it("非法 sessionMode 回退默认", () => {
        getMock.mockReturnValue({ sessionMode: "bogus" });
        expect(readSchedulerConfig().sessionMode).toBe(DEFAULT_SCHEDULER_CONFIG.sessionMode);
    });

    it("write 经 ctx.config.update 写入", () => {
        writeSchedulerConfig({ every: "1h", sessionMode: "newSession", deliveryTargets: [{ type: "notification" }] });
        expect(updateMock).toHaveBeenCalledWith(expect.any(Function));
    });

    it("deliveryTargets 未配置时使用默认值且不记 error；合法配置经规范化返回", () => {
        getMock.mockReturnValue({ every: "15m" });
        const cfgDefault = readSchedulerConfig();
        expect(cfgDefault.deliveryTargets).toEqual(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
        expect(cfgDefault.deliveryTargets).not.toBe(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
        expect(errorSpy).not.toHaveBeenCalled();

        getMock.mockReturnValue({
            deliveryTargets: [{ type: "email", to: [" a@x.com ", "a@x.com", "b@x.com"] }],
        });
        const cfgValid = readSchedulerConfig();
        expect(cfgValid.deliveryTargets).toEqual([{ type: "email", to: ["a@x.com", "b@x.com"] }]);
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it("deliveryTargets 配置为非法值时记 error 并回退默认", () => {
        const invalidPayloads: unknown[] = [
            "notification",
            [{ type: "bogus" }],
            [{ type: "email" }],
            [{ type: "email", to: [] }],
            [{ type: "none" }, { type: "notification" }],
            [{ type: "bogus" }, { type: "notification" }],
        ];

        for (const payload of invalidPayloads) {
            errorSpy.mockClear();
            getMock.mockReturnValue({ deliveryTargets: payload });
            const cfg = readSchedulerConfig();
            expect(cfg.deliveryTargets).toEqual(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
            expect(errorSpy).toHaveBeenCalledTimes(1);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("deliveryTargets"));
        }
    });
});
