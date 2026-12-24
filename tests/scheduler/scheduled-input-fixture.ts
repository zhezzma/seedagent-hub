import type { ConversationId, PromptReceipt, ScheduledInput, ScheduledInputIdentity, ScheduledInputQuery } from "@seedagent/sdk";

export function scheduledInputFixture(prompt: (sessionId: string, content: string) => Promise<PromptReceipt>) {
    const receipts = new Map<string, ScheduledInputQuery>();
    const read = async (_sessionId: string, identity: ScheduledInputIdentity): Promise<ScheduledInputQuery> =>
        receipts.get(identity.requestId) ?? { state: "absent" };
    return {
        getScheduledInputIdentity: async (_sid: string, requestId: string): Promise<ScheduledInputIdentity> => ({
            requestId, expectedBranchId: 1 as ConversationId, expectedSessionCreatedAt: 1, expectedAgentCreatedAt: "fixture", expectedHeadMarkerId: null, expectedTailEntryId: null,
        }),
        readScheduledInput: read,
        waitScheduledInput: read,
        submitScheduledInput: async (sessionId: string, input: ScheduledInput, stillAuthorized?: () => boolean) => {
            if (stillAuthorized && !stillAuthorized()) throw Error("Authorization withdrawn");
            const result = await prompt(sessionId, input.content);
            const receipt = { sessionId, conversationId: result.submission.conversationId, submission: result.submission };
            receipts.set(input.requestId, { state: "present", receipt, answerText: result.answerText });
            return receipt;
        },
    };
}
