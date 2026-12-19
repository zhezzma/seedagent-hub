import { A2UI_VERSION, SEEDCODE_BASIC_CATALOG_ID } from "@seedagent/sdk";

export interface QuestionOption {
    label: string;
    value: string;
    description?: string;
}

export interface QuestionData {
    question: string;
    options?: QuestionOption[];
    allowCustom?: boolean;
    customLabel?: string;
}

// 纯渲染：给定已解析的问题数据与 surfaceId，生成 A2UI 报文。surfaceId 由调用方
// 从按 session 隔离的内存注册表解析，render 不自行推导。
export function renderQuestionToA2UI(data: QuestionData, surfaceId: string): string {
    const options = data.options ?? [];
    const allowCustom = data.allowCustom !== false;

    const rootChildren: string[] = ["question_text"];
    const components: object[] = [
        { id: "root", component: "Column", children: rootChildren, justify: "start", align: "stretch" },
        { id: "question_text", component: "Text", text: data.question, variant: "h3" },
    ];

    // 每个选项 = 一张 Card：卡片内「标题 + 确定按钮」压到同一行（Row），说明在行下方。
    // Row 内标题 weight:1 占满、按钮靠右贴合内容，降低卡片高度；点击「确定」即提交。
    options.forEach((option, index) => {
        const cardId = `option_card_${index}`;
        const colId = `option_col_${index}`;
        const rowId = `option_row_${index}`;
        const labelId = `option_label_${index}`;
        const buttonId = `option_btn_${index}`;
        const buttonLabelId = `option_btn_label_${index}`;
        const colChildren = [rowId];

        rootChildren.push(cardId);
        components.push(
            { id: cardId, component: "Card", child: colId },
            { id: labelId, component: "Text", text: option.label, variant: "body", weight: 1 },
            { id: buttonLabelId, component: "Text", text: "✓" },
            {
                id: buttonId,
                component: "Button",
                child: buttonLabelId,
                variant: "borderless",
                action: { event: { name: "question.submit", context: { value: option.value, label: option.label } } },
            },
            { id: rowId, component: "Row", children: [labelId, buttonId], justify: "spaceBetween", align: "center" },
        );
        if (option.description) {
            const descId = `option_desc_${index}`;
            colChildren.push(descId);
            components.push({ id: descId, component: "Text", text: option.description, variant: "caption" });
        }
        components.push({ id: colId, component: "Column", children: colChildren, align: "stretch" });
    });

    // 自定义输入区：单独一张 Card，标题在上，输入框 + 提交按钮压到同一行。
    if (allowCustom) {
        rootChildren.push("custom_card");
        components.push(
            { id: "custom_card", component: "Card", child: "custom_col" },
            {
                id: "custom_col",
                component: "Column",
                children: ["custom_title", "custom_row"],
                align: "stretch",
            },
            { id: "custom_title", component: "Text", text: data.customLabel ?? "或自己输入一个答案", variant: "caption" },
            {
                id: "custom_answer",
                component: "TextField",
                variant: "shortText",
                value: { path: "/customAnswer" },
                weight: 1,
            },
            { id: "custom_submit_label", component: "Text", text: "提交" },
            {
                id: "custom_submit_btn",
                component: "Button",
                child: "custom_submit_label",
                variant: "primary",
                action: { event: { name: "question.submit" } },
            },
            { id: "custom_row", component: "Row", children: ["custom_answer", "custom_submit_btn"], justify: "spaceBetween", align: "center" },
        );
    }

    rootChildren.push("result_text");
    components.push({ id: "result_text", component: "Text", text: { path: "/result" }, variant: "caption" });

    const dataModel = {
        customAnswer: "",
        result: "",
    };

    return [
        "<a2ui>",
        JSON.stringify({ version: A2UI_VERSION, createSurface: { surfaceId, catalogId: SEEDCODE_BASIC_CATALOG_ID } }),
        JSON.stringify({ version: A2UI_VERSION, updateComponents: { surfaceId, components } }),
        JSON.stringify({ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/", value: dataModel } }),
        "</a2ui>",
    ].join("\n");
}
