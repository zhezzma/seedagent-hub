import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getExtensionSettingMock, updateExtensionConfigMock } = vi.hoisted(() => ({
    getExtensionSettingMock: vi.fn(),
    updateExtensionConfigMock: vi.fn(),
}));

beforeEach(() => {
    setSubagentContext({
        id: "subagents",
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        config: {
            get: () => {
                const keys = ["defaultExtensions", "backgroundDeliveryMode", "stallTimeoutMinutes"];
                const out: Record<string, unknown> = {};
                for (const k of keys) {
                    const v = getExtensionSettingMock("subagents", k);
                    if (v !== undefined) out[k] = v;
                }
                return out;
            },
            update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) =>
                updateExtensionConfigMock("subagents", updater),
        },
    } as unknown as ExtensionContext);
});

import {
    DEFAULT_BACKGROUND_DELIVERY_MODE,
    getSubagentBackgroundDeliveryMode,
    getSubagentDefaultExtensions,
    normalizeBackgroundDeliveryMode,
    setSubagentBackgroundDeliveryMode,
    setSubagentDefaultExtensions,
} from "@/extensions/subagents/extension-mounts.js";

describe("subagent extension mounts config（application.json 扩展配置区块）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("get 读 extensions.subagents.defaultExtensions 并归一化（小写+去重+滤非字符串）", () => {
        getExtensionSettingMock.mockReturnValue(["Code_Review", "tasklist", "code_review", 42]);

        expect(getSubagentDefaultExtensions()).toEqual(["code_review", "tasklist"]);
        expect(getExtensionSettingMock).toHaveBeenCalledWith("subagents", "defaultExtensions");
    });

    it("未配置 → []（基线零扩展）", () => {
        getExtensionSettingMock.mockReturnValue(undefined);

        expect(getSubagentDefaultExtensions()).toEqual([]);
    });

    it("配置为非数组形态（如手改配置成字符串）→ 归一化为 []（fail-closed）", () => {
        getExtensionSettingMock.mockReturnValue("tasklist");

        expect(getSubagentDefaultExtensions()).toEqual([]);
    });

    it("set 走 updateExtensionConfig 写回归一化白名单，保留同区块其他键", () => {
        setSubagentDefaultExtensions(["TASKLIST", "tasklist", "code-review"]);

        expect(updateExtensionConfigMock).toHaveBeenCalledTimes(1);
        const [extensionName, updater] = updateExtensionConfigMock.mock.calls[0];
        expect(extensionName).toBe("subagents");
        expect(updater({ defaultExtensions: ["old"], someOtherSetting: 1 })).toEqual({
            defaultExtensions: ["tasklist", "code-review"],
            someOtherSetting: 1,
        });
    });

    it("set 非数组输入 → 归一化为空集（fail-closed 到基线零扩展）", () => {
        setSubagentDefaultExtensions("tasklist" as any);

        const [, updater] = updateExtensionConfigMock.mock.calls[0];
        expect(updater({})).toEqual({ defaultExtensions: [] });
    });

    it("backgroundDeliveryMode：缺省/非法值回退 steer；支持读取与保存 followUp/steer 并保留同区块其他键", () => {
        expect(DEFAULT_BACKGROUND_DELIVERY_MODE).toBe("steer");
        expect(normalizeBackgroundDeliveryMode(undefined)).toBe("steer");
        expect(normalizeBackgroundDeliveryMode("invalid")).toBe("steer");
        expect(normalizeBackgroundDeliveryMode("followUp")).toBe("followUp");
        expect(normalizeBackgroundDeliveryMode("steer")).toBe("steer");

        getExtensionSettingMock.mockReturnValue(undefined);
        expect(getSubagentBackgroundDeliveryMode()).toBe("steer");
        expect(getExtensionSettingMock).toHaveBeenCalledWith("subagents", "backgroundDeliveryMode");

        getExtensionSettingMock.mockReturnValue("followUp");
        expect(getSubagentBackgroundDeliveryMode()).toBe("followUp");

        getExtensionSettingMock.mockImplementation(() => { throw new Error("config not ready"); });
        expect(getSubagentBackgroundDeliveryMode()).toBe("steer");

        setSubagentBackgroundDeliveryMode("followUp");
        const [extName, updater] = updateExtensionConfigMock.mock.calls[0];
        expect(extName).toBe("subagents");
        expect(updater({ defaultExtensions: ["tasklist"] })).toEqual({
            defaultExtensions: ["tasklist"],
            backgroundDeliveryMode: "followUp",
        });
    });
});
