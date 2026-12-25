/**
 * 结构化考试卡（单选/多选/判断/填空）载荷准备与校验（纯逻辑，无 DOM / 无 IO）。
 *
 * 从 `bootstrap/legacy-exam-repair-host.ts` 抽出的前端既有规则，供：
 * - 浏览器外部桥 `prepareExternalCardPayload`；
 * - 内核 MCP `create_card` 模板/题型路径
 * 共用同一套答案规范化、选项数量边界（2–10）与 `custom-exam-*` 属性生成逻辑。
 */

import { normalizeExamAnswer } from "./exam-answer";

export const STRUCTURED_EXAM_TYPES = ["single", "multiple", "judge", "fill"] as const;
export type StructuredExamType = typeof STRUCTURED_EXAM_TYPES[number];

export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 10;

export interface StructuredExamCardInput {
    front?: string;
    examType?: string;
    options?: string[];
    answerKeys?: string;
    judgeAnswer?: string | boolean;
    analysis?: string;
}

export interface StructuredExamCardNormalized {
    examType: StructuredExamType;
    options: string[];
    answer: string;
    analysis: string;
}

export interface PreparedStructuredExamCard {
    structured: boolean;
    content: string;
    extraAttrs: Record<string, string>;
    error?: string;
    normalized?: StructuredExamCardNormalized;
}

export function isStructuredExamType(raw: unknown): raw is StructuredExamType {
    return typeof raw === "string" && (STRUCTURED_EXAM_TYPES as readonly string[]).includes(raw.trim().toLowerCase());
}

/** 选项清洗：去首尾空白、去空项、剥离手写的 `A.` / `B、` 等题号前缀，保持原顺序。 */
export function cleanStructuredExamOptions(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .map((item) => String(item ?? "").trim().replace(/^[A-Ja-j]\s*[.、:：)）]\s*/, "").trim())
        .filter(Boolean);
}

function normalizeStructuredAnswer(
    examType: StructuredExamType,
    input: StructuredExamCardInput,
    options: string[],
): { answer: string; error?: string } {
    const primary = examType === "judge"
        ? (input.judgeAnswer ?? input.answerKeys)
        : (input.answerKeys ?? input.judgeAnswer);
    if (typeof primary === "boolean") {
        return examType === "judge"
            ? { answer: primary ? "对" : "错" }
            : { answer: "", error: "invalid-choice-answer" };
    }
    const optionCount = examType === "single" || examType === "multiple" ? options.length : undefined;
    // 单选拒绝重复键（"AA"），与人工入口 validateLegacyManualSourceFields 的严格口径一致。
    const result = normalizeExamAnswer(examType, primary, optionCount, examType === "single");
    if (!result.answer) return { answer: "", error: result.error || "missing-answer" };
    if (examType === "multiple") {
        const keys = [...new Set(result.answer.split(""))].filter(Boolean);
        if (keys.length < 2) return { answer: "", error: "multiple-choice-needs-two-keys" };
    }
    return { answer: result.answer };
}

/**
 * 结构化考试卡载荷准备：保留选项换行与题干，写全 `custom-exam-type/answer/analysis`；
 * 缺答案/脏答案/选项越界/单选多键/多选单键明确返回 `error`，不生成半成品。
 */
export function prepareStructuredExamCard(input: StructuredExamCardInput): PreparedStructuredExamCard {
    const examTypeRaw = String(input?.examType ?? "").trim().toLowerCase();
    const front = String(input?.front ?? "").trim();
    if (!isStructuredExamType(examTypeRaw)) {
        return { structured: false, content: front, extraAttrs: {} };
    }
    const examType: StructuredExamType = examTypeRaw;
    if (!front) {
        return { structured: false, content: front, extraAttrs: {}, error: "missing-stem" };
    }
    const options = examType === "single" || examType === "multiple"
        ? cleanStructuredExamOptions(input?.options)
        : [];
    if (examType === "single" || examType === "multiple") {
        if (options.length < MIN_CHOICE_OPTIONS) {
            return { structured: false, content: front, extraAttrs: {}, error: "choice-options-required" };
        }
        if (options.length > MAX_CHOICE_OPTIONS) {
            return { structured: false, content: front, extraAttrs: {}, error: "choice-options-too-many" };
        }
    }
    const answerResult = normalizeStructuredAnswer(examType, input, options);
    if (!answerResult.answer) {
        return { structured: false, content: front, extraAttrs: {}, error: answerResult.error || "missing-answer" };
    }

    const content = front
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{2,}/g, "\n")
        .trim();
    let finalContent = content;
    if ((examType === "single" || examType === "multiple") && options.length > 0) {
        const optionLines = options.map((text, index) => `${String.fromCharCode(65 + index)}. ${text}`);
        const hasAll = optionLines.every((line) =>
            new RegExp(`(?:^|\\s)${line.slice(0, 1)}\\s*[\\.、:：\\)）]\\s+`).test(content),
        );
        if (!hasAll) finalContent = `${content}\n${optionLines.join("\n")}`.trim();
    }
    const analysis = String(input?.analysis ?? "")
        .replace(/[\r\n]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const extraAttrs: Record<string, string> = {
        "custom-exam-type": examType,
        "custom-exam-answer": answerResult.answer,
    };
    if (analysis) extraAttrs["custom-exam-analysis"] = analysis;
    return {
        structured: true,
        content: finalContent,
        extraAttrs,
        normalized: {
            examType,
            options,
            answer: answerResult.answer,
            analysis,
        },
    };
}
