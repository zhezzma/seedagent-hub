/**
 * permission-gate 面板报文（Task 4）：question/render.ts 同款排版风格。
 *
 * 纯渲染：给定面板数据与 surfaceId 生成 `<a2ui>` 多行文本；提交走
 * `permission.submit` action（context.decision），附言绑定 /note、结果回填 /result。
 */
import { A2UI_VERSION, SEEDCODE_BASIC_CATALOG_ID } from "@seedagent/sdk";
import type { PermissionAction, PermissionRule, PermissionSurface } from "./policy.js";
import type { OpaquePermissionScope } from "./classify.js";
import { ACTION_LABELS, SURFACE_LABELS } from "./policy.js";

export interface PermissionAskView {
    surface: PermissionSurface;
    /** 例："rm -rf * → 询问"（matchedRule）或 "默认策略 → 询问"。 */
    ruleText: string;
    /** 命中的规则（决定批准记忆粒度：有规则按规则记，无规则按目标记）。 */
    matchedRule?: PermissionRule;
}

export interface PermissionPanelData {
    /** "bash" | "read" | "write" | "edit" */
    tool: string;
    /** 命令文本或路径。 */
    subject: string;
    asks: PermissionAskView[];
    opaque?: OpaquePermissionScope;
}

export const RESULT_ALLOWED_ONCE = "✅ 已允许（仅这一次）";
export const RESULT_ALLOWED_SESSION = "✅ 已允许（本会话内同规则/同目标不再询问）";
export const RESULT_DENIED = "❌ 已拒绝";
export const RESULT_STALE = "⚠️ 该请求已失效";

/** 面板规则行文案：命中规则展示规则自身；走默认展示传入动作。 */
export function buildRuleText(matchedRule: PermissionRule | undefined, action: PermissionAction): string {
    return matchedRule
        ? `${matchedRule.pattern} → ${ACTION_LABELS[matchedRule.action]}`
        : `默认策略 → ${ACTION_LABELS[action]}`;
}

/** 「本会话总是允许」副标题按本次询问的记忆粒度生成：
 *  命中规则 → 按规则记（同规则覆盖的所有命令都放行）；
 *  走面默认（如 careful 模式）→ 按目标记（只这个文件/命令，其他仍会问）。
 *  静态的「相同操作不再询问」会被误读成整类操作都放行。 */
function sessionAllowDesc(asks: PermissionAskView[], opaque?: OpaquePermissionScope): string {
    if (opaque) {
        const descriptions: Record<OpaquePermissionScope, string> = {
            "terminal-shell": "本会话放行任意终端 shell 能力（创建/输入）的本次询问面；拒绝规则仍生效",
            "terminal-output": "本会话放行终端输出读取；拒绝规则仍生效",
            "agent-delegate": "本会话放行跨智能体委派能力（任意目标）的本次询问面；拒绝规则仍生效",
            "agent-result": "本会话放行委派结果读取；拒绝规则仍生效",
            "agent-history": "本会话放行已授权目标的跨智能体历史读取；各目标授权和拒绝规则仍生效",
            "capability-docs": "本会话放行当前可见能力文档读取；拒绝规则仍生效",
        };
        return descriptions[opaque];
    }
    const fromRule = asks.filter(ask => ask.matchedRule).length;
    if (fromRule === asks.length) return "命中相同规则时不再询问";
    if (fromRule === 0) return "完全相同的文件/命令不再询问，其他仍会询问";
    return "相同的规则或文件/命令不再询问";
}

export function renderPermissionPanel(data: PermissionPanelData, surfaceId: string): string {
    const rootChildren: string[] = ["header_card"];
    const components: object[] = [];

    // 头卡：标题 + 工具/类别 + 命令 + 每面规则行 + 常驻说明
    {
        const headerChildren = ["title", "tool_line", "subject_line"];
        components.push(
            { id: "header_card", component: "Card", child: "header_col" },
            { id: "title", component: "Text", text: "需要权限", variant: "h3" },
            { id: "tool_line", component: "Text", text: `工具：${data.tool} · 类别：${data.asks.map(a => SURFACE_LABELS[a.surface]).join("、")}`, variant: "body" },
            { id: "subject_line", component: "Text", text: `命令/路径：${data.subject}`, variant: "body" },
        );
        data.asks.forEach((ask, i) => {
            const id = `ask_line_${i}`;
            headerChildren.push(id);
            components.push({ id, component: "Text", text: ask.ruleText, variant: "caption" });
        });
        headerChildren.push("wait_caption");
        components.push(
            { id: "wait_caption", component: "Text", text: "面板常驻会话流，可稍后作答；未决定前工具调用保持挂起", variant: "caption" },
            { id: "header_col", component: "Column", children: headerChildren, align: "stretch" },
        );
    }

    // 三张选项卡：Row（label 占满左侧 + 右贴按钮）+ desc 紧随其下（caption 小字，
    // 移动端友好：desc 长文案不与 label/按钮挤一行）；gap:1 紧贴 label 行，
    // 缺省 gap:2 会在两行间视觉上多出一条空行（客户端 A2UIColumn 已支持 gap 覆写）
    const options: Array<{ label: string; desc: string; icon: string; decision: string }> = [
        { label: "允许", desc: "仅这一次", icon: "✓", decision: "allow-once" },
        { label: "本会话总是允许", desc: sessionAllowDesc(data.asks, data.opaque), icon: "✓", decision: "allow-session" },
        { label: "拒绝", desc: "这次先拒绝", icon: "✕", decision: "deny" },
    ];
    options.forEach((option, i) => {
        const cardId = `option_card_${i}`;
        rootChildren.push(cardId);
        components.push(
            { id: cardId, component: "Card", child: `option_col_${i}` },
            { id: `option_label_${i}`, component: "Text", text: option.label, variant: "body", weight: 1 },
            { id: `option_icon_${i}`, component: "Text", text: option.icon },
            {
                id: `option_btn_${i}`,
                component: "Button",
                child: `option_icon_${i}`,
                variant: "borderless",
                action: { event: { name: "permission.submit", context: { decision: option.decision } } },
            },
            { id: `option_row_${i}`, component: "Row", children: [`option_label_${i}`, `option_btn_${i}`], justify: "spaceBetween", align: "center" },
            { id: `option_desc_${i}`, component: "Text", text: option.desc, variant: "caption" },
            { id: `option_col_${i}`, component: "Column", children: [`option_row_${i}`, `option_desc_${i}`], align: "stretch", gap: 1 },
        );
    });

    // 附言卡：说明 + 输入框 + 提交（提交 = 拒绝并附言）
    rootChildren.push("note_card");
    components.push(
        { id: "note_card", component: "Card", child: "note_col" },
        { id: "note_col", component: "Column", children: ["note_caption", "note_row"], align: "stretch" },
        { id: "note_caption", component: "Text", text: "告诉模型接下来应该怎么做（提交 = 拒绝并附言）", variant: "caption" },
        { id: "note_field", component: "TextField", variant: "shortText", value: { path: "/note" }, weight: 1 },
        { id: "note_submit_label", component: "Text", text: "提交" },
        {
            id: "note_submit_btn",
            component: "Button",
            child: "note_submit_label",
            variant: "primary",
            action: { event: { name: "permission.submit", context: { decision: "deny" } } },
        },
        { id: "note_row", component: "Row", children: ["note_field", "note_submit_btn"], justify: "spaceBetween", align: "center" },
    );

    // 结果回填
    rootChildren.push("result_text");
    components.push({ id: "result_text", component: "Text", text: { path: "/result" }, variant: "caption" });

    components.unshift({ id: "root", component: "Column", children: rootChildren, justify: "start", align: "stretch" });

    const dataModel = { note: "", result: "" };
    return [
        "<a2ui>",
        JSON.stringify({ version: A2UI_VERSION, createSurface: { surfaceId, catalogId: SEEDCODE_BASIC_CATALOG_ID } }),
        JSON.stringify({ version: A2UI_VERSION, updateComponents: { surfaceId, components } }),
        JSON.stringify({ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/", value: dataModel } }),
        "</a2ui>",
    ].join("\n");
}
