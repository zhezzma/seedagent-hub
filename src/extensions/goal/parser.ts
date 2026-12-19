import type { ExplicitJudgeConfig, GoalDefaults, LlmJudgeConfig, ParseCommandResult } from "./types.js";

// maxTurns 默认 0：表示「不启用轮数上限」，仅靠裁判 / 中止 / 异常停止。
const DEFAULT_MAX_TURNS = 0;

/**
 * 默认续跑消息。
 *
 * 这条消息作为 `turnMessage` 发给「干活的主 agent」（不是裁判）。主 agent 有工具、
 * 能跑命令，适合承载「先验证再收尾」这种需要实际检查的纪律（裁判是独立 LLM
 * 调用，只看得到末轮 assistant 文本，跑不了命令）。
 *
 * 生效范围：
 * - 未传 --turn-prompt：本消息生效。传了 --turn-prompt：尊重用户原值、不注入纪律。
 * - **非裁判模式**（仅 --turns 的固定轮数模式）：每轮都发这条，纪律完整生效。
 * - **裁判模式**：裁判返回的 continueMessage 会优先于本默认值（见 index.ts 的 messageToSend），
 *   所以本纪律仅在裁判未返回 continueMessage 时作为 fallback。若需裁判模式也带验证
 *   纪律，应在裁判 system prompt 侧额外注入（本期未做）。
 */
const DEFAULT_TURN_MESSAGE = [
    "继续推进未完成的工作。在声明完成前，先做一次完成核对：",
    "1. 把目标拆成具体交付物（哪些文件/行为/测试/产物必须存在）。",
    "2. 逐项用实际证据验证：读相关文件、跑相关命令或测试，不要凭记忆或「看起来对」。",
    "3. 验证范围要匹配声明范围（单测过 ≠ 端到端可用）。",
    "4. 任何一项缺少当前状态的直接证据，就继续做，不要草草收尾。",
].join("\n");

/**
 * 状态汇报要求：统一追加到所有来源的 turnMessage 末尾（默认消息 / --turn-prompt /
 * 配置默认值，见 parseGoalCommand 的唯一追加点）。
 *
 * 裁判只看得到末轮 assistant 文本（chat 路径 user prompt / classifier 路径 state），
 * 主 agent 若不主动汇报进度，末轮文本可能不含任何状态信息，裁判就无从判断。
 * 追加在解析层而非发送层，保证 resume 等复用存储 turnMessage 的路径同样携带。
 * 首发消息（startMessage）的追加在 index.ts 发送点做——存储值保持原文，
 * 避免污染 UI 状态条载荷。 */
export const STATUS_REPORT_REQUIREMENT =
    "\n\n另外：每轮回复都必须明确汇报当前完成状态（哪些交付物已完成、哪些进行中或未开始、剩余工作是什么）。";

function tokenizeArgs(input: string): string[] {
    const tokens: string[] = [];
    let current = "";
    // 标记 token 是否已开始，使空引号参数（"" 或 ''）得以保留（同步上游 #10867 修复）
    let hasToken = false;
    let quote: '"' | "'" | null = null;

    for (let i = 0; i < input.length; i += 1) {
        const char = input[i];

        if (quote) {
            if (char === quote) {
                quote = null;
            } else {
                current += char;
            }
            continue;
        }

        if (char === '"' || char === "'") {
            quote = char;
            hasToken = true;
            continue;
        }

        if (/\s/.test(char)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
            continue;
        }

        current += char;
        hasToken = true;
    }

    if (quote) {
        throw new Error("参数中的引号未闭合");
    }

    if (hasToken) {
        tokens.push(current);
    }

    return tokens;
}

function parsePositiveInteger(value: string): number {
    if (!/^\d+$/.test(value)) {
        throw new Error("--turns 必须是大于 0 的整数");
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--turns 必须是大于 0 的整数");
    }
    return parsed;
}

function parseExplicitJudgeModel(value: string): ExplicitJudgeConfig {
    const firstSlash = value.indexOf("/");
    if (firstSlash <= 0 || firstSlash === value.length - 1) {
        throw new Error("--judge-model 格式必须是 provider/model");
    }

    return {
        enabled: true,
        mode: "explicit",
        provider: value.slice(0, firstSlash),
        model: value.slice(firstSlash + 1),
    };
}

function rejectEqualsStyleOption(token: string): void {
    // 仅拦截现行参数的等号写法（--turns=x 等）；历史已移除旗标（--max/--next/--judge 等）
    // 的友好报错表已随产品裁决删除，此类 token 一律按普通文本并入消息。
    if (/^--(?:turns|turn-prompt|judge-model|judge-prompt)=/.test(token)) {
        throw new Error("请使用空格分隔参数");
    }
}

function readOptionValue(tokens: string[], index: number, optionName: string): string {
    const next = tokens[index + 1];
    if (!next || next.startsWith("--")) {
        throw new Error(`${optionName} 需要一个值`);
    }
    return next;
}

export function parseGoalCommand(args: string, defaults?: GoalDefaults): ParseCommandResult {
    const trimmed = args.trim();
    if (!trimmed) {
        return { kind: "help" };
    }

    const tokens = tokenizeArgs(trimmed);
    if (tokens.length === 1) {
        if (tokens[0] === "help") return { kind: "help" };
        // /goal off（含别名 stop）已移除：停止只走状态条 ⏹ 按钮（扩展路由 POST stop，
        // busy 期也可用）。必须显式拒绝而非静默落入 start 解析——否则 "off" 会被
        // 当成任务消息启动 goal（与移除意图完全相反）。
        if (tokens[0] === "off" || tokens[0] === "stop") {
            throw new Error("/goal off 已移除：请在状态条点 ⏹ 按钮停止（busy 期也可用）");
        }
        if (tokens[0] === "restart") return { kind: "restart" };
        if (tokens[0] === "resume") return { kind: "resume" };
    }

    let maxTurns = DEFAULT_MAX_TURNS;
    let turnsProvided = false;
    let turnMessage = DEFAULT_TURN_MESSAGE;
    let turnPromptProvided = false;
    let llmJudge: LlmJudgeConfig = { enabled: false };
    let judgeModelProvided = false;
    let judgePrompt: string | undefined;
    const messageParts: string[] = [];

    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];

        if (token === "--turns") {
            maxTurns = parsePositiveInteger(readOptionValue(tokens, i, "--turns"));
            turnsProvided = true;
            i += 1;
            continue;
        }
        if (token === "--turn-prompt") {
            turnMessage = readOptionValue(tokens, i, "--turn-prompt");
            turnPromptProvided = true;
            i += 1;
            continue;
        }
        if (token === "--judge-model") {
            judgeModelProvided = true;
            try {
                llmJudge = parseExplicitJudgeModel(readOptionValue(tokens, i, "--judge-model"));
            } catch (error) {
                if (error instanceof Error && error.message === "--judge-model 需要一个值") {
                    throw new Error("--judge-model 需要一个值，格式 provider/model");
                }
                throw error;
            }
            i += 1;
            continue;
        }
        if (token === "--judge-prompt") {
            judgePrompt = readOptionValue(tokens, i, "--judge-prompt");
            i += 1;
            continue;
        }
        rejectEqualsStyleOption(token);
        messageParts.push(token);
    }

    // judgePrompt 存在时附加到裁判配置：已有 explicit 模型则保留模型，否则 session 模式。
    if (judgePrompt) {
        if (llmJudge.enabled && llmJudge.mode === "explicit") {
            llmJudge = { enabled: true, mode: "explicit", provider: llmJudge.provider, model: llmJudge.model, judgePrompt };
        } else {
            llmJudge = { enabled: true, mode: "session", judgePrompt };
        }
    }

    // 配置默认值注入（语义：等效隐式传参，命令行显式提供的参数永远优先）。
    // turns/turnPrompt 在裸判定前注入：turns 会占用 turnsProvided，使裸命令落入固定轮数模式。
    if (!turnsProvided && typeof defaults?.turns === "number" && Number.isInteger(defaults.turns) && defaults.turns > 0) {
        maxTurns = defaults.turns;
        turnsProvided = true;
    }
    if (!turnPromptProvided && defaults?.turnPrompt) {
        turnMessage = defaults.turnPrompt;
    }

    // 裸 /goal（既无任何裁判配置，也未指定 --turns）默认启用 session 裁判（默认规则）。
    // 此时 maxTurns=0 不限轮数，完全由裁判决定何时停止。
    if (!llmJudge.enabled && !turnsProvided) {
        llmJudge = { enabled: true, mode: "session" };
    }

    // judgeModel 在裸判定后注入：裸 /goal 的默认 session 裁判也要能被升级为 explicit；
    // 裁判未启用时（如显式 --turns 固定轮数模式）等效隐式带 --judge-model，启用 explicit 裁判。
    if (!judgeModelProvided && defaults?.judgeModel) {
        const explicit = parseExplicitJudgeModel(defaults.judgeModel);
        if (llmJudge.enabled && llmJudge.mode === "session") {
            llmJudge = { enabled: true, mode: "explicit", provider: explicit.provider, model: explicit.model, judgePrompt: llmJudge.judgePrompt };
        } else if (!llmJudge.enabled) {
            llmJudge = explicit;
        }
    }

    const startMessage = messageParts.join(" ").trim();
    if (!startMessage) {
        throw new Error("开始消息不能为空");
    }

    // 唯一追加点：三条来源（默认 / --turn-prompt / 配置默认值）在此之后统一带上
    // 状态汇报要求，resume 复用存储值时天然继承。
    turnMessage += STATUS_REPORT_REQUIREMENT;

    return {
        kind: "start",
        startMessage,
        maxTurns,
        turnMessage,
        llmJudge,
    };
}
