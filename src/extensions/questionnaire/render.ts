import { A2UI_VERSION, SEEDCODE_BASIC_CATALOG_ID } from "@seedagent/sdk";

export interface QuestionnaireOption {
    label: string;
    value: string;
}

export type QuestionnaireQuestionType = "single" | "multi" | "judge" | "fill" | "essay";

export interface QuestionnaireQuestion {
    id: string;
    type: QuestionnaireQuestionType;
    text: string;
    options?: QuestionnaireOption[];
    result?: string;
}

export interface QuestionnaireData {
    title: string;
    questions: QuestionnaireQuestion[];
    summaryText?: string;
    submitted?: boolean;
}

export type QuestionnaireAnswers = Record<string, string | string[]>;

function isChoiceQuestion(question: QuestionnaireQuestion): boolean {
    return question.type === "single" || question.type === "multi" || question.type === "judge";
}

function buildQuestionComponents(question: QuestionnaireQuestion): object[] {
    const { id, type, text, options } = question;

    const components: object[] = [
        { id: `${id}_card`, component: "Card", child: `${id}_col` },
        { id: `${id}_col`, component: "Column", children: [`${id}_text`, `${id}_input`, `${id}_result`], align: "stretch" },
        { id: `${id}_text`, component: "Text", text, variant: "body" },
    ];

    if (type === "single" || type === "judge") {
        components.push({
            id: `${id}_input`,
            component: "ChoicePicker",
            variant: "mutuallyExclusive",
            displayStyle: "chips",
            options: options ?? [],
            value: { path: `/answers/${id}` },
        });
    } else if (type === "multi") {
        components.push({
            id: `${id}_input`,
            component: "ChoicePicker",
            variant: "multipleSelection",
            displayStyle: "chips",
            options: options ?? [],
            value: { path: `/answers/${id}` },
        });
    } else {
        components.push({
            id: `${id}_input`,
            component: "TextField",
            variant: type === "essay" ? "longText" : "shortText",
            label: type === "essay" ? "请输入你的回答" : "请输入答案",
            value: { path: `/answers/${id}` },
        });
    }

    components.push({
        id: `${id}_result`,
        component: "Text",
        text: { path: `/results/${id}` },
        variant: "caption",
    });

    return components;
}

export function createInitialAnswers(questions: QuestionnaireQuestion[]): QuestionnaireAnswers {
    const answers: QuestionnaireAnswers = {};
    for (const question of questions) {
        answers[question.id] = isChoiceQuestion(question) ? [] : "";
    }
    return answers;
}

// 纯渲染：给定已解析的问卷数据与 surfaceId，生成 A2UI 报文。surfaceId 由调用方
// 从按 session 隔离的内存注册表解析，render 不自行推导。
export function renderQuestionnaireToA2UI(data: QuestionnaireData, surfaceId: string): string {
    const questionCardIds = data.questions.map((question) => `${question.id}_card`);
    const results = Object.fromEntries(data.questions.map((question) => [question.id, question.result ?? ""]));

    const skeletonComponents: object[] = [
        {
            id: "root",
            component: "Column",
            children: ["questionnaire_header", ...questionCardIds, "divider_bottom", "submit_btn", "summary_text"],
            justify: "start",
            align: "stretch",
        },
        { id: "questionnaire_header", component: "Text", text: `🧾 ${data.title}`, variant: "h2" },
    ];

    const questionComponents = data.questions.flatMap(buildQuestionComponents);
    const footerComponents: object[] = [
        { id: "divider_bottom", component: "Divider", axis: "horizontal" },
        { id: "submit_label", component: "Text", text: "提交问卷" },
        {
            id: "submit_btn",
            component: "Button",
            child: "submit_label",
            variant: "primary",
            action: { event: { name: "questionnaire.submit" } },
        },
        { id: "summary_text", component: "Text", text: { path: "/summaryText" }, variant: "h3" },
    ];

    const dataModel = {
        answers: createInitialAnswers(data.questions),
        results,
        summaryText: data.summaryText ?? "",
        submitted: data.submitted ?? false,
    };

    return [
        "<a2ui>",
        JSON.stringify({ version: A2UI_VERSION, createSurface: { surfaceId, catalogId: SEEDCODE_BASIC_CATALOG_ID } }),
        JSON.stringify({ version: A2UI_VERSION, updateComponents: { surfaceId, components: [...skeletonComponents, ...questionComponents, ...footerComponents] } }),
        JSON.stringify({ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/", value: dataModel } }),
        "</a2ui>",
    ].join("\n");
}
