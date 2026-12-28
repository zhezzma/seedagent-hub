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
export interface QuestionnairePanel extends QuestionnaireData {
    id: string;
    sessionId: string;
}