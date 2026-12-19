/**
 * permission-gate 面板渲染测试（Task 4）。
 *
 * 覆盖：a2ui 报文骨架（createSurface/updateComponents/updateDataModel）、
 * 头卡内容、三决定按钮、选项卡文案（含「本会话总是允许」副标题的记忆粒度
 * 动态生成）、附言卡与结果回填、RESULT_* 常量、buildRuleText、
 * 选项卡两行结构 + 紧凑 gap 回归。
 */
import { describe, expect, it } from "vitest";
import {
    RESULT_ALLOWED_ONCE,
    RESULT_ALLOWED_SESSION,
    RESULT_DENIED,
    RESULT_STALE,
    buildRuleText,
    renderPermissionPanel,
} from "@/extensions/permission-gate/render.js";

/** 解析 a2ui 多行报文 → 三类消息的关键字段。 */
function parsePanel(text: string) {
    const lines = text.split("\n").slice(1, -1).map(l => JSON.parse(l) as Record<string, any>);
    const create = lines.find(l => l.createSurface)!.createSurface;
    const components = lines.find(l => l.updateComponents)!.updateComponents.components as any[];
    const dataModel = lines.find(l => l.updateDataModel)!.updateDataModel;
    return { create, components, dataModel };
}

describe("renderPermissionPanel", () => {
    const panel = renderPermissionPanel(
        {
            tool: "bash",
            subject: "sudo rm -rf build/",
            asks: [
                { surface: "delete", ruleText: "sudo * → 询问", matchedRule: { pattern: "sudo *", action: "ask" } },
                { surface: "execute", ruleText: "默认策略 → 询问" },
            ],
        },
        "surface-1",
    );
    const { create, components, dataModel } = parsePanel(panel);

    it("createSurface 带 surfaceId 与基础目录", () => {
        expect(create).toMatchObject({ surfaceId: "surface-1", catalogId: expect.any(String) });
    });

    it("头卡：标题/工具与类别/命令/每面规则行/常驻 caption", () => {
        const texts = components.filter(c => c.component === "Text" && typeof c.text === "string").map(c => c.text);
        expect(texts).toContain("需要权限");
        expect(texts).toContain("工具：bash · 类别：删、执行");
        expect(texts).toContain("命令/路径：sudo rm -rf build/");
        expect(texts).toContain("sudo * → 询问");
        expect(texts).toContain("默认策略 → 询问");
        expect(texts.some(t => t.includes("面板常驻"))).toBe(true);
    });

    it("三个决定各就位（deny 两处：选项卡 + 附言提交）", () => {
        const actions = components
            .filter(c => c.component === "Button" && c.action?.event?.name === "permission.submit")
            .map(c => c.action.event.context?.decision);
        expect(actions).toEqual(["allow-once", "allow-session", "deny", "deny"]);
    });

    it("选项卡文案（混合场景 → 混合粒度副标题）", () => {
        const texts = components.filter(c => c.component === "Text" && typeof c.text === "string").map(c => c.text);
        expect(texts).toContain("允许");
        expect(texts).toContain("仅这一次");
        expect(texts).toContain("本会话总是允许");
        expect(texts).toContain("相同的规则或文件/命令不再询问");
        expect(texts).toContain("拒绝");
    });

    it("副标题粒度：全部命中规则 → 按规则记（同规则覆盖的所有命令都放行）", () => {
        const p = parsePanel(renderPermissionPanel(
            {
                tool: "bash",
                subject: "rm -rf build/",
                asks: [{ surface: "delete", ruleText: "rm -rf * → 询问", matchedRule: { pattern: "rm -rf *", action: "ask" } }],
            },
            "surface-2",
        ));
        const texts = p.components.filter(c => c.component === "Text" && typeof c.text === "string").map(c => c.text);
        expect(texts).toContain("命中相同规则时不再询问");
    });

    it("副标题粒度：全部走面默认（如 careful 模式）→ 按目标记（只这个文件/命令，其他仍会问）", () => {
        const p = parsePanel(renderPermissionPanel(
            {
                tool: "write",
                subject: "mode-test.txt",
                asks: [{ surface: "write", ruleText: "默认策略 → 询问" }],
            },
            "surface-3",
        ));
        const texts = p.components.filter(c => c.component === "Text" && typeof c.text === "string").map(c => c.text);
        expect(texts).toContain("完全相同的文件/命令不再询问，其他仍会询问");
    });

    it("附言卡：/note 绑定 + variant='shortText' + 提交按钮 + 说明 caption", () => {
        const noteField = components.find(c => c.id === "note_field")!;
        expect(noteField).toMatchObject({ component: "TextField", variant: "shortText", value: { path: "/note" } });
        expect(noteField.textFieldType).toBeUndefined();
        const submit = components.find(c => c.id === "note_submit_btn")!;
        expect(submit.action.event.context).toMatchObject({ decision: "deny" });
        const texts = components.filter(c => c.component === "Text" && typeof c.text === "string").map(c => c.text);
        expect(texts.some(t => t.includes("拒绝并附言"))).toBe(true);
    });

    it("result 绑定 /result；dataModel 初值 {note:'',result:''}", () => {
        const resultText = components.find(c => c.id === "result_text")!;
        expect(resultText.text).toEqual({ path: "/result" });
        expect(dataModel).toMatchObject({ value: { note: "", result: "" } });
    });
});

describe("RESULT_* 常量钉住", () => {
    it("回填文案（含批准记忆粒度消歧）", () => {
        expect(RESULT_ALLOWED_ONCE).toBe("✅ 已允许（仅这一次）");
        expect(RESULT_ALLOWED_SESSION).toBe("✅ 已允许（本会话内同规则/同目标不再询问）");
        expect(RESULT_DENIED).toBe("❌ 已拒绝");
        expect(RESULT_STALE).toBe("⚠️ 该请求已失效");
    });
});

describe("buildRuleText", () => {
    const rule = { pattern: "rm -rf *", action: "ask" as const };

    it("命中规则 → 规则文案（规则动作优先于传入动作）", () => {
        expect(buildRuleText(rule, "ask")).toBe("rm -rf * → 询问");
        expect(buildRuleText(rule, "deny")).toBe("rm -rf * → 询问"); // 命中规则即展示规则自身
    });

    it("无规则 → 默认策略 + 传入动作的标签（ask/deny 各自正确）", () => {
        expect(buildRuleText(undefined, "ask")).toBe("默认策略 → 询问");
        expect(buildRuleText(undefined, "deny")).toBe("默认策略 → 拒绝");
        expect(buildRuleText(undefined, "allow")).toBe("默认策略 → 允许");
    });
});

describe("选项卡布局（两行结构 + 紧凑 gap）", () => {
    it("desc 独立 caption 行（移动端友好），Column gap:1 紧贴 label 行", () => {
        const panel = renderPermissionPanel(
            { tool: "write", subject: "a.txt", asks: [{ surface: "write", ruleText: "默认策略 → 询问" }] },
            "surface-row",
        );
        const components = parsePanel(panel).components as any[];
        const card = components.find(c => c.id === "option_card_1")!;
        const col = components.find(c => c.id === card.child)!;
        expect(col.component).toBe("Column");
        expect(col.children).toEqual(["option_row_1", "option_desc_1"]);
        expect(col.gap).toBe(1);
    });
});
