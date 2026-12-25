/** 结构化考试答案严格归一化：核心修复、宿主桥接与入组门禁共用同一口径。 */

export interface ExamAnswerResult {
    answer: string;
    error?: string;
}

const text = (value: unknown): string => String(value ?? "").trim();

function stripExamText(raw: unknown): string {
    // 选择题答案只由 A–J / 数字组成：不用 \p{L}/\p{N} 属性转义，兼容思源 3.9 goja 内核。
    return text(raw)
        .replace(/^[^A-Za-z0-9]*(?:(?:参考|正确)?答案|选|Answer|Key)[^A-Za-z0-9]*/i, "")
        .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
}

function parseChoice(text: string): { answer: string; duplicate: boolean } | null {
    const tokens = text.match(/[A-Za-z0-9]+/g) ?? [];
    let letters = "";
    for (const token of tokens) {
        if (!/^[A-J]+$/.test(token) && !/^[A-J]$/i.test(token)) return null;
        letters += token.toUpperCase();
    }
    const keys = [...new Set(letters)].sort();
    return { answer: keys.join(""), duplicate: keys.length !== letters.length };
}

/** 仅返回归一化答案（空串表示失败）；主包门禁只消费此结果，错误文案留给宿主/核心层。 */
export function normalizeExamAnswerValue(
    examType: string,
    raw: unknown,
    optionCount?: number,
    rejectDuplicates = false,
): string {
    const type = text(examType).toLowerCase();
    let value = text(raw);
    if (!value) return "";
    if (type === "judge") {
        const low = value.toLowerCase();
        if (/^(?:对|正确|t|true|√|是|y|yes|1)$/.test(low)) return "对";
        if (/^(?:错|错误|f|false|×|x|否|n|no|0)$/.test(low)) return "错";
        return "";
    }
    if (type !== "single" && type !== "multiple") return value;
    value = stripExamText(value);
    const parsed = parseChoice(value);
    if (!parsed || (rejectDuplicates && parsed.duplicate)) return "";
    if (type === "single" && parsed.answer.length !== 1) return "";
    if (typeof optionCount === "number" && (optionCount < 2 || [...parsed.answer].some((key) => key.charCodeAt(0) - 65 >= optionCount))) return "";
    return parsed.answer;
}

export function normalizeExamAnswer(
    examType: string,
    raw: unknown,
    optionCount?: number,
    rejectDuplicates = false,
): ExamAnswerResult {
    const answer = normalizeExamAnswerValue(examType, raw, optionCount, rejectDuplicates);
    if (answer) return { answer };
    const rawText = text(raw);
    if (!rawText) return { answer: "", error: "missing-answer" };
    const type = String(examType ?? "").trim().toLowerCase();
    if (type === "judge") return { answer: "", error: "invalid-judge-answer" };
    if (type === "fill") return { answer: "", error: "missing-answer" };
    if (type === "single" || type === "multiple") {
        const parsed = parseChoice(stripExamText(rawText));
        if (!parsed || !parsed.answer || (rejectDuplicates && parsed.duplicate)) return { answer: "", error: "invalid-choice-answer" };
        if (type === "single" && parsed.answer.length !== 1) return { answer: "", error: "single-choice-needs-one-key" };
        if (typeof optionCount === "number" && optionCount < 2) return { answer: "", error: "choice-options-required" };
        if (typeof optionCount === "number" && [...parsed.answer].some((key) => key.charCodeAt(0) - 65 >= optionCount)) {
            return { answer: "", error: "answer-key-out-of-range" };
        }
    }
    return { answer: "", error: "invalid-choice-answer" };
}

export function normalizeStructuredExamAnswer(
    examType: string,
    answerKeys?: string,
    judgeAnswer?: string | boolean,
    options: string[] = [],
): ExamAnswerResult {
    const type = String(examType ?? "").trim().toLowerCase();
    const primary = type === "judge" ? (judgeAnswer ?? answerKeys) : (answerKeys ?? judgeAnswer);
    if (typeof primary === "boolean") {
        return type === "judge" ? { answer: primary ? "对" : "错" } : { answer: "", error: "invalid-answer" };
    }
    return normalizeExamAnswer(type, primary, type === "single" || type === "multiple" ? options.length : undefined, false);
}
