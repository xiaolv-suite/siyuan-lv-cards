/**
 * 12.41 未匹配旧版考试联动卡：人工确认 / 保留标记 / 手动修正（纯逻辑，无 IO/DOM）。
 *
 * 所有写入仍复用 Phase 0 的 applyLegacyExamRepair/rollbackLegacyExamRepair：
 * 完整 merged attrs、单卡备份、写后回读、半失败恢复。本模块只负责：
 * - 校验手工填写/选择题源的字段（复用 exam-answer 统一口径）；
 * - 生成单卡修复计划（不依赖题号/题干自动匹配）；
 * - 生成列表摘要、旧类型线索、预填文本与稳定错误码。
 */
import { normalizeExamAnswer } from "./exam-answer";
import {
    LEGACY_REPAIR_ATTR_KEYS,
    buildRepairedCardAttrs,
    buildRepairedCardMarkdown,
    isLegacyExamCard,
    normalizeStemKey,
    type ExamQuestionSource,
    type FlashcardCandidate,
    type LegacyExamType,
    type LegacyRepairPlan,
    type LegacyRepairPlanItem,
    type LegacyRepairRollbackResult,
} from "./legacy-exam-repair";

export const LEGACY_MANUAL_EXAM_TYPES: readonly LegacyExamType[] = ["single", "multiple", "judge", "fill"] as const;

export interface LegacyManualExamFields {
    examType?: string;
    stem?: string;
    options?: string[] | string;
    answer?: string;
    analysis?: string;
}

export interface LegacyManualExpectedBefore {
    markdown: string;
    attrs: Record<string, string>;
}

export type LegacyManualRepairRequest =
    | { blockId: string; mode: "source"; sourceBlockId: string }
    | { blockId: string; mode: "manual"; manual: LegacyManualExamFields };

/** 写入必须同时提交预检时看到的正文与完整属性快照；缺失或结构非法时 host 拒写。 */
export type LegacyManualRepairInput = LegacyManualRepairRequest & {
    expectedBefore: LegacyManualExpectedBefore;
};

export function isValidLegacyManualExpectedBefore(raw: unknown): raw is LegacyManualExpectedBefore {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const value = raw as { markdown?: unknown; attrs?: unknown };
    if (typeof value.markdown !== "string") return false;
    if (!value.attrs || typeof value.attrs !== "object" || Array.isArray(value.attrs)) return false;
    for (const [key, val] of Object.entries(value.attrs as Record<string, unknown>)) {
        if (!key || typeof val !== "string") return false;
    }
    return true;
}

export interface LegacyManualSourceSummary {
    blockId: string;
    qid: string;
    examType: LegacyExamType;
    stem: string;
    answer: string;
    options: string[];
    analysis: string;
}

export interface LegacyManualUnmatchedItem {
    blockId: string;
    qid: string;
    stem: string;
    fullStem: string;
    optionsPrefill: string[];
    oldTypeHint: string;
    reason: string;
    kept: boolean;
    keptAt?: number;
}

export interface LegacyManualPortalSnapshot {
    generatedAt: number;
    summary: { repairable: number; unmatched: number; alreadyOk: number };
    sourceCount: number;
    warnings: string[];
    items: LegacyManualUnmatchedItem[];
    keptCount: number;
    manualBackupCount: number;
    batchBackupCount: number;
    lastManualBackup?: { id: string; createdAt: number; blockIds: string[] };
}

export interface LegacyManualKeepResult {
    ok: boolean;
    kept?: boolean;
    keptCount?: number;
    error?: string;
}

export interface LegacyManualSourceSearchResult {
    ok: boolean;
    sources: LegacyManualSourceSummary[];
    total: number;
    truncated: boolean;
    error?: string;
}

export interface LegacyManualPreviewResult {
    ok: boolean;
    error?: string;
    item?: LegacyRepairPlanItem;
    plan?: LegacyRepairPlan;
    source?: LegacyManualSourceSummary;
}

export interface LegacyManualApplyResult {
    ok: boolean;
    applied: boolean;
    error?: string;
    item?: LegacyRepairPlanItem;
    conflicts?: { blockId: string; reason: string }[];
    failed?: { blockId: string; message: string }[];
    backupId?: string;
}

export interface LegacyManualRollbackOutcome {
    ok: boolean;
    cancelled?: boolean;
    error?: string;
    result?: LegacyRepairRollbackResult;
    remaining?: number;
    removed?: boolean;
}

export interface LegacyManualBatchOutcome {
    ok: boolean;
    cancelled?: boolean;
    applied?: number;
    message?: string;
}

export interface LegacyManualPortalActions {
    scan(): Promise<LegacyManualPortalSnapshot>;
    toggleKeep(blockId: string, kept: boolean): Promise<LegacyManualKeepResult>;
    searchSources(query: string): Promise<LegacyManualSourceSearchResult>;
    preview(input: LegacyManualRepairRequest): Promise<LegacyManualPreviewResult>;
    apply(input: LegacyManualRepairInput): Promise<LegacyManualApplyResult>;
    rollbackManual(): Promise<LegacyManualRollbackOutcome>;
    rollbackBatch(): Promise<LegacyManualRollbackOutcome>;
    batchRepair(): Promise<LegacyManualBatchOutcome>;
    close(): void;
}

export interface LegacyManualBuiltSource {
    ok: boolean;
    source?: ExamQuestionSource;
    error?: string;
}

function errorResult(code: string): { ok: false; error: string } {
    return { ok: false, error: code };
}

function normalizeMarkdownForCompare(markdown: string): string {
    return String(markdown ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

function sameRepairKeys(a: Record<string, string> | null | undefined, b: Record<string, string> | null | undefined): boolean {
    return LEGACY_REPAIR_ATTR_KEYS.every((key) => String(a?.[key] ?? "") === String(b?.[key] ?? ""));
}

function sameNonInternalAttrs(a: Record<string, string> | null | undefined, b: Record<string, string> | null | undefined): boolean {
    const left = Object.fromEntries(Object.entries(a ?? {}).filter(([k]) => k !== "id" && k !== "updated").map(([k, v]) => [k, String(v ?? "")]));
    const right = Object.fromEntries(Object.entries(b ?? {}).filter(([k]) => k !== "id" && k !== "updated").map(([k, v]) => [k, String(v ?? "")]));
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) if (String(left[key] ?? "") !== String(right[key] ?? "")) return false;
    return true;
}

/** 写前校验：当前卡仍等于用户预检时看到的快照（正文 + 全部非内部属性）。 */
export function matchesLegacyManualBefore(
    current: { markdown: string; attrs: Record<string, string> },
    expected: { markdown: string; attrs: Record<string, string> },
): boolean {
    return normalizeMarkdownForCompare(current.markdown) === normalizeMarkdownForCompare(expected.markdown)
        && sameNonInternalAttrs(current.attrs, expected.attrs);
}

/** 把手工输入/已有题源的答案按统一口径校验并规范化；错误码与 exam-answer 对齐。 */
export function validateLegacyManualSourceFields(input: LegacyManualExamFields): LegacyManualBuiltSource {
    const examType = String(input?.examType ?? "").trim().toLowerCase() as LegacyExamType;
    if (!LEGACY_MANUAL_EXAM_TYPES.includes(examType)) return errorResult("invalid-exam-type");
    const stem = cleanLegacyManualStem(String(input?.stem ?? ""));
    if (!stem) return errorResult("missing-stem");
    let options: string[] = [];
    if (examType === "single" || examType === "multiple") {
        options = parseLegacyManualOptions(input?.options);
        if (options.length < 2) return errorResult("choice-options-required");
        if (options.length > 10) return errorResult("choice-options-too-many");
    }
    const rawAnswer = String(input?.answer ?? "").trim();
    if (!rawAnswer) return errorResult("missing-answer");
    const answerResult = normalizeExamAnswer(
        examType,
        rawAnswer,
        examType === "single" || examType === "multiple" ? options.length : undefined,
        examType === "single",
    );
    if (!answerResult.answer) return errorResult(answerResult.error || "invalid-answer");
    return {
        ok: true,
        source: {
            qid: "",
            blockId: "manual-entry",
            examType,
            stem,
            options,
            answer: answerResult.answer,
            analysis: String(input?.analysis ?? "").trim(),
        },
    };
}

/** 校验选择题源/手工题源（同一个强口径，不静默修改原题源）。 */
export function normalizeLegacyManualSource(source: ExamQuestionSource): LegacyManualBuiltSource {
    if (!source || typeof source !== "object") return errorResult("source-not-found");
    const examType = String(source.examType ?? "").trim().toLowerCase() as LegacyExamType;
    if (!LEGACY_MANUAL_EXAM_TYPES.includes(examType)) return errorResult("invalid-exam-type");
    const stem = cleanLegacyManualStem(String(source.stem ?? ""));
    if (!stem) return errorResult("missing-stem");
    let options: string[] = [];
    if (examType === "single" || examType === "multiple") {
        options = parseLegacyManualOptions(source.options ?? []);
        if (options.length < 2) return errorResult("choice-options-required");
        if (options.length > 10) return errorResult("choice-options-too-many");
    }
    const rawAnswer = String(source.answer ?? "").trim();
    if (!rawAnswer) return errorResult("missing-answer");
    const answerResult = normalizeExamAnswer(
        examType,
        rawAnswer,
        examType === "single" || examType === "multiple" ? options.length : undefined,
        examType === "single",
    );
    if (!answerResult.answer) return errorResult(answerResult.error || "invalid-answer");
    return {
        ok: true,
        source: {
            ...source,
            qid: String(source.qid ?? "").trim(),
            examType,
            stem,
            options,
            answer: answerResult.answer,
            analysis: String(source.analysis ?? "").trim(),
        },
    };
}

/** 根据人工选择的题源 / 手工填写生成单卡改造计划；不做自动匹配，但仍完整校验卡型与题源。 */
export function buildLegacyManualExamPlan(input: {
    candidate: FlashcardCandidate;
    source: ExamQuestionSource;
    now?: number;
}): { ok: true; plan: LegacyRepairPlan; item: LegacyRepairPlanItem } | { ok: false; error: string } {
    const candidate = input?.candidate;
    if (!candidate?.blockId) return errorResult("missing-block-id");
    if (!isLegacyExamCard(candidate.attrs, candidate.markdown)) return errorResult("not-legacy-exam-card");
    const normalized = normalizeLegacyManualSource(input.source);
    if (!normalized.ok || !normalized.source) return { ok: false, error: normalized.error || "invalid-source" };
    const source = normalized.source;
    if (!normalizeStemKey(source.stem)) return errorResult("missing-stem");
    const afterMarkdown = buildRepairedCardMarkdown(source);
    const qidHint = String(
        candidate.attrs?.["custom-exam-card-qid"]
        || candidate.attrs?.["custom-exam-qid"]
        || candidate.attrs?.["custom-exam-id"]
        || "",
    ).trim();
    const afterAttrs = buildRepairedCardAttrs(source, { ...(candidate.attrs ?? {}) }, qidHint);
    if (!afterMarkdown || !afterAttrs["custom-exam-answer"]) return errorResult("invalid-source");
    if (
        !Object.prototype.hasOwnProperty.call(afterAttrs, "custom-exam-type")
        || !Object.prototype.hasOwnProperty.call(afterAttrs, "custom-exam-answer")
    ) return errorResult("invalid-source");
    const already = normalizeMarkdownForCompare(candidate.markdown) === normalizeMarkdownForCompare(afterMarkdown)
        && sameRepairKeys(candidate.attrs, afterAttrs);
    const item: LegacyRepairPlanItem = {
        blockId: candidate.blockId,
        status: already ? "already-ok" : "repairable",
        matchBy: source.qid ? "qid" : null,
        qid: source.qid || qidHint || undefined,
        beforeMarkdown: candidate.markdown,
        beforeAttrs: { ...(candidate.attrs ?? {}) },
        afterMarkdown,
        afterAttrs,
        reason: already ? "已是修复后状态" : undefined,
    };
    const plan: LegacyRepairPlan = {
        schema: 1,
        generatedAt: input.now ?? Date.now(),
        items: [item],
        summary: {
            repairable: already ? 0 : 1,
            unmatched: 0,
            alreadyOk: already ? 1 : 0,
        },
    };
    return { ok: true, plan, item };
}

export function parseLegacyManualOptions(raw: string[] | string | undefined): string[] {
    const list = Array.isArray(raw)
        ? raw.map((item) => String(item ?? ""))
        : String(raw ?? "").split(/\r?\n/);
    return list
        .map((item) => item.trim().replace(/^[A-Ja-j]\s*[.、:：)）]\s*/, "").trim())
        .filter(Boolean);
}

export function cleanLegacyManualStem(raw: string): string {
    return String(raw ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/==[^=\r\n]{0,200}?==/g, " ")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n")
        .trim();
}

/** 从旧卡 Markdown 提取可预填的选项文本（仅辅助编辑，用户可修改）。 */
export function extractLegacyManualOptions(markdown: string): string[] {
    const text = cleanLegacyManualStem(markdown);
    if (!text) return [];
    const byLetter = new Map<string, string>();
    const lineRe = /^(?:[-*+•]\s*)?([A-J])\s*[.、:：)）]\s+(.+)$/;
    let lineMatched = false;
    for (const line of text.split("\n")) {
        const m = line.trim().match(lineRe);
        if (m && !byLetter.has(m[1])) { byLetter.set(m[1], m[2].trim()); lineMatched = true; }
    }
    if (!lineMatched) {
        const flat = text.replace(/\s+/g, " ");
        const inlineRe = /(?:^|\s)([A-J])\s*[.、:：)）]\s+(.+?)(?=\s+[A-J]\s*[.、:：)）]\s+|$)/g;
        for (const m of flat.matchAll(inlineRe)) {
            if (!byLetter.has(m[1])) byLetter.set(m[1], m[2].trim());
        }
    }
    const options: string[] = [];
    for (let code = 65; code <= 74; code++) {
        const key = String.fromCharCode(code);
        const value = byLetter.get(key);
        if (value) options.push(value);
    }
    return options;
}

export function summarizeLegacyManualStem(markdown: string, maxLength = 120): string {
    const text = cleanLegacyManualStem(String(markdown ?? ""))
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!text) return "（无题干文本）";
    return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
}

export function legacyManualOldTypeHint(attrs: Record<string, string> | null | undefined, markdown: string): string {
    const stored = String(attrs?.["custom-exam-card-type"] || attrs?.["custom-exam-type"] || "").trim().toLowerCase();
    if (stored === "single") return "单选线索";
    if (stored === "multiple") return "多选线索";
    if (stored === "judge") return "判断线索";
    if (stored === "fill") return "填空线索";
    const text = String(markdown ?? "");
    if (/判断/.test(text)) return "判断线索";
    if (/多选|多空/.test(text)) return /多空/.test(text) ? "填空线索" : "多选线索";
    if (/单选/.test(text)) return "单选线索";
    if (/填空|数值/.test(text)) return "填空线索";
    return "旧卡";
}

export function legacyManualSourceSummary(source: ExamQuestionSource): LegacyManualSourceSummary {
    return {
        blockId: String(source.blockId ?? ""),
        qid: String(source.qid ?? ""),
        examType: source.examType,
        stem: String(source.stem ?? ""),
        answer: String(source.answer ?? ""),
        options: Array.isArray(source.options) ? source.options.map((x) => String(x ?? "")) : [],
        analysis: String(source.analysis ?? ""),
    };
}
