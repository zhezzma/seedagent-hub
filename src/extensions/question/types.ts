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
export interface QuestionPanel extends QuestionData {
    id: string;
    sessionId: string;
}