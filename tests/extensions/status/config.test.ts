/**
 * status 显示配置读写单测：未配置默认全开 / 合法透传 / 脏形状 warn 一次 + null /
 * write 走 configApi.update 整体覆盖 display 槽。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    DEFAULT_STATUS_DISPLAY,
    readStatusDisplayConfig,
    writeStatusDisplayConfig,
} from "@/extensions/status/config.js";

function makeConfigApi(initial: Record<string, unknown> = {}) {
    let store = { ...initial };
    const update = vi.fn((updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
        store = updater(store);
    });
    return {
        api: {
            get: <T>() => store as T,
            update,
        },
        update,
        getStore: () => store,
    };
}

describe("readStatusDisplayConfig", () => {
    const warn = vi.fn();

    beforeEach(() => {
        warn.mockClear();
    });

    it("未配置 → 全段默认开（拷贝，不共享引用）", () => {
        const { api } = makeConfigApi();
        expect(readStatusDisplayConfig(api, { warn })).toEqual(DEFAULT_STATUS_DISPLAY);
        expect(readStatusDisplayConfig(api, { warn })).not.toBe(DEFAULT_STATUS_DISPLAY);
    });

    it("合法形状原样透传", () => {
        const { api } = makeConfigApi({
            display: { tokens: false, model: true, cpu: false, memory: true, disk: false },
        });
        expect(readStatusDisplayConfig(api, { warn })).toEqual({
            tokens: false,
            model: true,
            cpu: false,
            memory: true,
            disk: false,
        });
        expect(warn).not.toHaveBeenCalled();
    });

    it.each([
        ["缺键", { tokens: true, model: true, cpu: true, memory: true }],
        ["非布尔值", { tokens: "yes", model: true, cpu: true, memory: true, disk: true }],
        ["多余键", { tokens: true, model: true, cpu: true, memory: true, disk: true, extra: true }],
        ["非对象", "all-on"],
    ])("脏形状（%s）→ null + warn 一次（去重）", (_label, raw) => {
        const { api } = makeConfigApi({ display: raw });
        expect(readStatusDisplayConfig(api, { warn })).toBeNull();
        expect(warn).toHaveBeenCalledTimes(1);
        // 同一脏值重复读取不重复告警
        expect(readStatusDisplayConfig(api, { warn })).toBeNull();
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe("writeStatusDisplayConfig", () => {
    it("整体覆盖 display 槽，扩展内其余配置槽原样保留", () => {
        const { api, update, getStore } = makeConfigApi({ other: 1 });
        const next = { tokens: false, model: true, cpu: false, memory: false, disk: true };
        writeStatusDisplayConfig(api, next);
        expect(update).toHaveBeenCalledWith(expect.any(Function));
        expect(getStore()).toEqual({ other: 1, display: next });
    });
});
