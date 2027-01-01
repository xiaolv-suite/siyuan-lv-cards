import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 旧版考试联动卡修复（纯逻辑，无 DOM / 无 IO 依赖，便于夹具测试）。
 *
 * 背景：2026-11 旧版「考试 → 闪卡」联动只生成 `==见题目解析==` 普通问答卡，
 * 没有 custom-exam-type / custom-exam-answer / custom-exam-analysis 属性，
 * 导致判断/单选/多选退化成自由回忆。本模块提供：
 *   扫描候选 → 生成可预览计划（预览前不写任何数据） → 备份 → 确认应用 → 幂等/可回滚。
 * 真正的写入由宿主（src/bootstrap/legacy-exam-repair-host.ts）注入 deps 后执行。
 */

import { normalizeExamAnswer } from "./exam-answer";
import { trimBoundedLogEntries } from "../libs/core/lv-bounded-log";

export type LegacyExamType = "single" | "multiple" | "judge" | "fill";

export interface ExamQuestionSource {
    qid: string;
    blockId?: string;
    examType: LegacyExamType;
    stem: string;
    options: string[];
    answer: string;
    analysis?: string;
}

export interface FlashcardCandidate {
    blockId: string;
    markdown: string;
    attrs: Record<string, string>;
}

export type LegacyRepairStatus = "repairable" | "unmatched" | "already-ok";

export interface LegacyRepairPlanItem {
    blockId: string;
    status: LegacyRepairStatus;
    matchBy: "qid" | "stem" | null;
    qid?: string;
    beforeMarkdown: string;
    beforeAttrs: Record<string, string>;
    afterMarkdown?: string;
    afterAttrs?: Record<string, string>;
    reason?: string;
}

export interface LegacyRepairSummary {
    repairable: number;
    unmatched: number;
    alreadyOk: number;
}

export interface LegacyRepairPlan {
    schema: 1;
    generatedAt: number;
    items: LegacyRepairPlanItem[];
    summary: LegacyRepairSummary;
}

export interface LegacyRepairBackupEntry {
    blockId: string;
    beforeMarkdown: string;
    beforeAttrs: Record<string, string>;
    afterMarkdown?: string;
    afterAttrs?: Record<string, string>;
}

export interface LegacyRepairBackup {
    schema: 1;
    createdAt: number;
    entries: LegacyRepairBackupEntry[];
}

/** 历史备份文件使用对象信封（plugin-json-file 拒收数组根文档）。 */
export interface LegacyRepairBackupHistory {
    schema: 1;
    items: LegacyRepairBackup[];
}

/** 错题自动联动的独立卡面：题干+选项 / 答案（缺失时用解析），都没有则拒绝生成废卡。 */
export function buildWrongQuestionFallbackCardMarkdown(payload: any): string | null {
    const question = String(payload?.question || payload?.title || payload?.stem || "").trim();
    if (!question) return null;
    const options = Array.isArray(payload?.options)
        ? payload.options.map((option: any) => String(option ?? "").trim()).filter(Boolean)
        : [];
    const optionsText = options.length
        ? "\n" + options.map((option: string, index: number) => `${String.fromCharCode(65 + index)}. ${option}`).join("\n")
        : "";
    const answer = String(payload?.answer || payload?.standardAnswer || "").trim();
    const analysis = String(payload?.analysis || payload?.explanation || payload?.memo || "").trim();
    const back = answer || analysis;
    if (!back) return null;
    const structured = /^(single|multiple|judge|fill)$/.test(String(payload?.examType || payload?.type || "").trim().toLowerCase());
    // 保留选项换行（单行选项列表仍是同一段块），避免 A/B/C/D 与题干粘连导致解析漏项。
    const cleanQ = (question + optionsText).replace(/==/g, "").replace(/[ \t]*\r?\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim();
    const cleanA = back.replace(/==/g, "").replace(/\s*\n+\s*/g, " ").trim();
    if (!cleanQ || !cleanA) return null;
    // 结构化考试卡由 custom-exam-* 属性判分；题干/选项里保留 ==答案== 会在翻面前泄题或污染解析。
    return structured ? cleanQ : `${cleanQ} ==${cleanA}==`;
}

/** 闪卡归属证据属性：批量修复只允许处理带这些属性、或已入组（riff/V2）的块。 */
export const FLASHCARD_OWNERSHIP_ATTRS = [
    "custom-exam-card-qid",
    "custom-exam-qid",
    "custom-exam-legacy-repaired",
    "custom-lv-card-type",
    "custom-riff-title",
    "custom-riff-answer",
    "custom-riff-decks",
    "custom-lv-source-block",
    "custom-lv-source-doc",
] as const;

export function hasFlashcardOwnershipAttrs(attrs: Record<string, string> | null | undefined): boolean {
    if (!attrs) return false;
    return FLASHCARD_OWNERSHIP_ATTRS.some((key) => String(attrs[key] ?? "").trim().length > 0);
}

/** 批量修复候选过滤：仅保留带闪卡属性或已入组（riff/V2）的块，防止误伤正文同名的普通笔记。 */
export function filterOwnedLegacyCandidates(
    candidates: readonly FlashcardCandidate[],
    enrolledIds: ReadonlySet<string>,
): FlashcardCandidate[] {
    return candidates.filter((item) => hasFlashcardOwnershipAttrs(item.attrs) || enrolledIds.has(item.blockId));
}

export const LEGACY_REPAIR_ATTR_KEYS = [
    "custom-exam-type",
    "custom-exam-answer",
    "custom-exam-analysis",
    "custom-exam-qid",
    "custom-exam-card-qid",
    "custom-exam-legacy-repaired",
] as const;

export interface LegacyRepairDeps {
    getBlock(blockId: string): Promise<{ markdown: string; attrs: Record<string, string> } | null>;
    updateMarkdown(blockId: string, markdown: string): Promise<void>;
    setAttrs(blockId: string, attrs: Record<string, string | null>): Promise<void>;
    saveBackup(backup: LegacyRepairBackup): Promise<void>;
}

function decodeEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'");
}

function htmlToPlain(text: string): string {
    return decodeEntities(
        String(text ?? "")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
            .replace(/<[^>]+>/g, " "),
    );
}

function normalizeMarkdown(markdown: string): string {
    return String(markdown ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

const INTERNAL_ATTR_KEYS = new Set(["id", "updated"]);

function withoutInternalAttrs(attrs: Record<string, string> | null | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(attrs ?? {})) {
        if (INTERNAL_ATTR_KEYS.has(key)) continue;
        out[key] = String(value ?? "");
    }
    return out;
}

function sameNonInternalAttrs(a: Record<string, string> | null | undefined, b: Record<string, string> | null | undefined): boolean {
    const left = withoutInternalAttrs(a);
    const right = withoutInternalAttrs(b);
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
        if (String(left[key] ?? "") !== String(right[key] ?? "")) return false;
    }
    return true;
}

function isHtmlOnlyMarkdownLine(line: string): boolean {
    const stripped = line
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<\/?[a-z][^>]*>/gi, "")
        .trim();
    return stripped.length === 0 && /[<>]/.test(line);
}

/** 把题面/选项文本归一成用于题干匹配的指纹（去标记、去选项、去空白与标点）。 */
export function normalizeStemKey(raw: string): string {
    let plain = htmlToPlain(String(raw ?? ""))
        .replace(/==[^=\r\n]{0,200}?==/g, " ");
    // 旧卡单行压平后题干与 A. 选项同行：在第一个 A 选项标记处截断
    const optionA = plain.match(/(?:^|[\s,，;；：:。？！?!])[\(（\[【]?\s*A\s*[\)）\]】]?[\.\、\:\：\)）]\s*/);
    if (optionA && typeof optionA.index === "number") {
        plain = plain.slice(0, optionA.index);
    }
    const lines = plain
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    const kept: string[] = [];
    for (const line of lines) {
        if (/^(?:[-*+•·●]\s*)?[\(（\[【]?[A-Za-z][\)）\]】]?[\.\、\:\：\)）]\s+\S/.test(line) && kept.length > 0) {
            break;
        }
        kept.push(line);
    }
    return kept.join(" ")
        .toLowerCase()
        .replace(/[\s\u3000,，。．.、;；:：!！?？"'“”‘’（）()\[\]【】《》<>—\-_/\\|`~*#>]/g, "");
}

/** 旧版考试联动卡判定：无结构化题型属性，且带旧占位答案或带考试题号但已退化为普通问答。 */
export function isLegacyExamCard(attrs: Record<string, string> | null | undefined, text: string): boolean {
    const type = String(attrs?.["custom-exam-type"] || attrs?.["exam-type"] || "").trim();
    if (type) return false;
    const qid = String(attrs?.["custom-exam-card-qid"] || attrs?.["custom-exam-qid"] || attrs?.["custom-exam-id"] || "").trim();
    const content = htmlToPlain(String(text ?? ""));
    if (/见题目解析/.test(content)) return true;
    if (!qid) return false;
    return /(?:^|[\s,，;；：:。？！?!])[\(（\[【]?[A-D][\)）\]】]?[\.\、\:\：\)）]\s+\S/.test(content)
        || /【(?:判断|单选|多选|填空)/.test(content);
}

/** 从考试题块（markdown + custom-exam-* 属性）解析结构化题目。 */
export function parseExamQuestionBlock(input: {
    blockId?: string;
    markdown: string;
    attrs: Record<string, string>;
}): ExamQuestionSource | null {
    const attrs = input?.attrs ?? {};
    const qid = String(attrs["custom-exam-id"] || attrs["exam-id"] || "").trim();
    const examType = String(attrs["custom-exam-type"] || attrs["exam-type"] || "").trim().toLowerCase();
    if (!qid || !["single", "multiple", "judge", "fill"].includes(examType)) return null;

    const lines = String(input?.markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
    const stemLines: string[] = [];
    const options: string[] = [];
    const parsedAnalysis: string[] = [];
    let inAnalysis = false;
    let inOptions = false;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^\{\{\{/.test(line) || /^\}\}\}\s*$/.test(line) || /^\{:.*\}\s*$/.test(line)) continue;
        // 题册尾部残留的纯 HTML 壳（如只含 `</details>`）不是题干；避免同 qid 空源覆盖有效题源。
        if (isHtmlOnlyMarkdownLine(line)) continue;
        if (line.startsWith(">")) {
            inAnalysis = true;
            parsedAnalysis.push(line.replace(/^>\s?/, ""));
            continue;
        }
        const optMatch = line.match(/^(?:[-*+•]\s*)?([A-Ja-j])[\.\、\:\：\)）]\s+(.+)$/);
        if (optMatch && !inAnalysis) {
            inOptions = true;
            options.push(optMatch[2].trim());
            continue;
        }
        if (inAnalysis) {
            parsedAnalysis.push(line);
            continue;
        }
        if (!inOptions) stemLines.push(line);
    }

    const answer = String(attrs["custom-exam-answer"] || attrs["exam-answer"] || "").trim();
    const analysis = String(attrs["custom-exam-analysis"] || attrs["exam-analysis"] || parsedAnalysis.join(" ")).trim();
    const stem = stemLines.join(" ").replace(/\s+/g, " ").trim();
    const plainStem = htmlToPlain(stem).replace(/\s+/g, " ").trim();
    if (!stem || !plainStem) return null;
    return {
        qid,
        blockId: input.blockId,
        examType: examType as LegacyExamType,
        stem,
        options,
        answer,
        analysis,
    };
}

/** 修复计划与属性构造共用严格题源答案校验：选择/判断/填空非法直接返回空答案。 */
function repairSourceAnswer(source: ExamQuestionSource): { answer: string; error?: string } {
    const optionCount = source.examType === "single" || source.examType === "multiple"
        ? (Array.isArray(source.options) ? source.options.length : 0)
        : undefined;
    return normalizeExamAnswer(source.examType, source.answer, optionCount, false);
}

/** 同 qid 多题源时择优：有效题干 + 非空合法答案优先，其次看解析/选项完整度。 */
export function scoreExamQuestionSource(source: ExamQuestionSource): number {
    if (!source || typeof source !== "object") return Number.NEGATIVE_INFINITY;
    let score = 0;
    const stemKey = normalizeStemKey(source.stem);
    if (stemKey.length >= 8) score += 20;
    else if (stemKey.length > 0) score += 5;
    if (repairSourceAnswer(source).answer) score += 100;
    if (String(source.analysis ?? "").trim()) score += 10;
    if ((source.examType === "single" || source.examType === "multiple")
        && Array.isArray(source.options)
        && source.options.some((option) => String(option ?? "").trim().length > 0)) score += 5;
    return score;
}

export function preferExamQuestionSource(current: ExamQuestionSource | undefined, candidate: ExamQuestionSource): ExamQuestionSource {
    if (!current) return candidate;
    return scoreExamQuestionSource(candidate) > scoreExamQuestionSource(current) ? candidate : current;
}

/** 按 qid 去重并择优；没有 qid 的题源原样保留。 */
export function dedupeExamQuestionSources(sources: readonly ExamQuestionSource[]): ExamQuestionSource[] {
    const out: ExamQuestionSource[] = [];
    const indexByQid = new Map<string, number>();
    for (const source of sources) {
        if (!source || !normalizeStemKey(source.stem)) continue;
        if (!source.qid) {
            out.push(source);
            continue;
        }
        const index = indexByQid.get(source.qid);
        if (index === undefined) {
            indexByQid.set(source.qid, out.length);
            out.push(source);
        } else {
            out[index] = preferExamQuestionSource(out[index], source);
        }
    }
    return out;
}

/** 修复后的卡片正文：选择题为「题干 + 换行选项列表」；判断/填空只保留题干（答案放属性）。 */
export function buildRepairedCardMarkdown(source: ExamQuestionSource): string {
    const stem = String(source.stem ?? "").replace(/==/g, "").trim();
    if (source.examType === "single" || source.examType === "multiple") {
        const optionLines = source.options
            .map((option, index) => `${String.fromCharCode(65 + index)}. ${String(option ?? "").trim()}`)
            .filter((line) => line.length > 3)
            .join("\n");
        return optionLines ? `${stem}\n${optionLines}` : stem;
    }
    return stem;
}

/** 修复后的完整属性集合（保留原有属性，覆盖 custom-exam-* 并打上修复标记）。 */
export function buildRepairedCardAttrs(
    source: ExamQuestionSource,
    existing: Record<string, string>,
    qidHint?: string,
): Record<string, string> {
    const answer = repairSourceAnswer(source).answer;
    const attrs: Record<string, string> = { ...(existing ?? {}) };
    attrs["custom-exam-type"] = source.examType;
    attrs["custom-exam-answer"] = answer;
    attrs["custom-exam-analysis"] = String(source.analysis ?? "").trim();
    const qid = String(source.qid || qidHint || "").trim();
    if (qid) {
        attrs["custom-exam-qid"] = qid;
        attrs["custom-exam-card-qid"] = qid;
    }
    attrs["custom-exam-legacy-repaired"] = "1";
    return attrs;
}

function sameRepairAttrs(a: Record<string, string>, b: Record<string, string>): boolean {
    return LEGACY_REPAIR_ATTR_KEYS.every((key) => String(a?.[key] ?? "") === String(b?.[key] ?? ""));
}

function isAlreadyRepairedState(
    markdown: string,
    attrs: Record<string, string>,
    afterMarkdown: string,
    afterAttrs: Record<string, string>,
): boolean {
    return normalizeMarkdown(markdown) === normalizeMarkdown(afterMarkdown)
        && sameRepairAttrs(attrs, afterAttrs);
}

/** 根据卡片候选与考试题源生成修复计划；纯只读，不修改任何数据。 */
export function buildLegacyExamRepairPlan(
    candidates: readonly FlashcardCandidate[],
    sources: readonly ExamQuestionSource[],
    now = Date.now(),
): LegacyRepairPlan {
    const byQid = new Map<string, ExamQuestionSource>();
    const byStem = new Map<string, ExamQuestionSource[]>();
    for (const source of sources) {
        if (!source) continue;
        const key = normalizeStemKey(source.stem);
        if (!key) continue;
        if (source.qid) byQid.set(source.qid, preferExamQuestionSource(byQid.get(source.qid), source));
        const list = byStem.get(key) ?? [];
        const duplicateIndex = list.findIndex((item) => item.qid === source.qid);
        if (duplicateIndex < 0) list.push(source);
        else list[duplicateIndex] = preferExamQuestionSource(list[duplicateIndex], source);
        byStem.set(key, list);
    }
    const MIN_STEM_KEY_LEN = 8;
    const items: LegacyRepairPlanItem[] = [];
    const seenBlocks = new Set<string>();
    for (const candidate of candidates) {
        if (!candidate?.blockId || seenBlocks.has(candidate.blockId)) continue;
        seenBlocks.add(candidate.blockId);
        const attrs = { ...(candidate.attrs ?? {}) };
        const markdown = String(candidate.markdown ?? "");
        const legacy = isLegacyExamCard(attrs, markdown);
        // 已修复过的卡（带修复标记）也参与计划，用于准确统计 already-ok 且不重复写入
        const repairedMarker = String(attrs["custom-exam-legacy-repaired"] ?? "") === "1";
        if (!legacy && !repairedMarker) continue;
        const qid = String(attrs["custom-exam-card-qid"] || attrs["custom-exam-qid"] || "").trim();
        let source: ExamQuestionSource | undefined = qid ? byQid.get(qid) : undefined;
        let matchBy: "qid" | "stem" | null = source ? "qid" : null;
        let ambiguousStem = false;
        let genericStem = false;
        if (!source) {
            const key = normalizeStemKey(markdown);
            if (key.length < MIN_STEM_KEY_LEN) {
                genericStem = true;
            } else {
                const matches = byStem.get(key) ?? [];
                if (matches.length === 1) {
                    source = matches[0];
                    matchBy = "stem";
                } else if (matches.length > 1) {
                    ambiguousStem = true;
                }
            }
        }
        if (!source) {
            if (!legacy) continue;
            items.push({
                blockId: candidate.blockId,
                status: "unmatched",
                matchBy: null,
                qid: qid || undefined,
                beforeMarkdown: markdown,
                beforeAttrs: attrs,
                reason: ambiguousStem
                    ? "题干匹配到多道考试题（歧义），未自动匹配，请按题号确认"
                    : genericStem
                        ? "题干过短或过于泛化，未自动匹配"
                        : "未在考试题库中找到同题号或同题干的题目，保留为旧版降级卡",
            });
            continue;
        }
        const answerResult = repairSourceAnswer(source);
        const afterMarkdown = answerResult.answer ? buildRepairedCardMarkdown(source) : "";
        const afterAttrs = answerResult.answer ? buildRepairedCardAttrs(source, attrs, qid) : undefined;
        if (!answerResult.answer || !afterMarkdown || !afterAttrs?.["custom-exam-answer"]) {
            if (!legacy) continue;
            items.push({
                blockId: candidate.blockId,
                status: "unmatched",
                matchBy,
                qid: source.qid,
                beforeMarkdown: markdown,
                beforeAttrs: attrs,
                reason: `考试题源答案非法（${answerResult.error ?? "missing-answer"}）或缺少可用题干，未生成修复方案`,
            });
            continue;
        }
        const already = isAlreadyRepairedState(markdown, attrs, afterMarkdown, afterAttrs);
        if (!legacy) {
            if (already) {
                items.push({
                    blockId: candidate.blockId,
                    status: "already-ok",
                    matchBy,
                    qid: source.qid,
                    beforeMarkdown: markdown,
                    beforeAttrs: attrs,
                    afterMarkdown,
                    afterAttrs,
                    reason: "已是修复后状态",
                });
            }
            continue;
        }
        items.push({
            blockId: candidate.blockId,
            status: already ? "already-ok" : "repairable",
            matchBy,
            qid: source.qid,
            beforeMarkdown: markdown,
            beforeAttrs: attrs,
            afterMarkdown,
            afterAttrs,
            reason: already ? "已是修复后状态" : undefined,
        });
    }
    return {
        schema: 1,
        generatedAt: now,
        items,
        summary: {
            repairable: items.filter((item) => item.status === "repairable").length,
            unmatched: items.filter((item) => item.status === "unmatched").length,
            alreadyOk: items.filter((item) => item.status === "already-ok").length,
        },
    };
}

export interface LegacyRepairApplyResult {
    appliedBlockIds: string[];
    skippedBlockIds: string[];
    conflicts: { blockId: string; reason: string }[];
    failed: { blockId: string; message: string }[];
    backup: LegacyRepairBackup | null;
}

function isSubsetAttrs(expected: Record<string, string>, actual: Record<string, string>): boolean {
    return Object.entries(expected).every(([key, value]) => String(actual?.[key] ?? "") === String(value ?? ""));
}

/** 修复写入的完整属性：保留当前所有非内部属性，再覆盖 exam/repair 键并补齐预览前已有但当前缺失的原属性。 */
function buildFullRepairAttrs(current: Record<string, string>, after: Record<string, string>): Record<string, string> {
    const merged = withoutInternalAttrs(current);
    for (const key of LEGACY_REPAIR_ATTR_KEYS) {
        if (typeof after?.[key] === "string") merged[key] = after[key];
    }
    for (const [key, value] of Object.entries(withoutInternalAttrs(after))) {
        if (!(key in merged)) merged[key] = value;
    }
    return merged;
}

/** 完整恢复 before：覆盖所有 before 非内部属性，并清掉修复新增但 before 不存在的受管键；当前额外非受管键不写入、不删除。 */
function buildFullRestoreAttrs(before: Record<string, string>, after: Record<string, string>): Record<string, string | null> {
    const beforeAttrs = withoutInternalAttrs(before);
    const afterAttrs = withoutInternalAttrs(after);
    const write: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(beforeAttrs)) write[key] = value;
    const managedAdded = new Set<string>([...LEGACY_REPAIR_ATTR_KEYS]);
    for (const key of Object.keys(afterAttrs)) {
        if (!(key in beforeAttrs)) managedAdded.add(key);
    }
    for (const key of managedAdded) {
        if (!(key in beforeAttrs)) write[key] = null;
    }
    return write;
}

function buildRollbackWrite(current: Record<string, string>, before: Record<string, string>, after: Record<string, string>): Record<string, string | null> {
    const currentAttrs = withoutInternalAttrs(current);
    const fullRestore = buildFullRestoreAttrs(before, after);
    const write: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(fullRestore)) {
        if (value === null) {
            if (Object.prototype.hasOwnProperty.call(currentAttrs, key)) write[key] = null;
        } else if (!Object.prototype.hasOwnProperty.call(currentAttrs, key) || currentAttrs[key] !== value) {
            write[key] = value;
        }
    }
    return write;
}

/** 显式确认应用计划：先保存备份，再逐卡校验「仍等于预览前快照」后写入；单卡失败不中断其它卡。 */
export async function applyLegacyExamRepair(
    plan: LegacyRepairPlan,
    deps: LegacyRepairDeps,
    now = Date.now(),
): Promise<LegacyRepairApplyResult> {
    const targets = (plan?.items ?? []).filter(
        (item) => item.status === "repairable" && typeof item.afterMarkdown === "string" && item.afterAttrs,
    );
    const result: LegacyRepairApplyResult = {
        appliedBlockIds: [],
        skippedBlockIds: [],
        conflicts: [],
        failed: [],
        backup: null,
    };
    if (targets.length === 0) return result;

    // 先逐卡校验当前状态：已修复→幂等跳过；预览后被改→阻断；只有真正要写的卡才进备份。
    const ready: { item: LegacyRepairPlanItem; current: { markdown: string; attrs: Record<string, string> } }[] = [];
    for (const item of targets) {
        try {
            const current = await deps.getBlock(item.blockId);
            if (!current) {
                result.skippedBlockIds.push(item.blockId);
                continue;
            }
            if (isAlreadyRepairedState(current.markdown, current.attrs, item.afterMarkdown!, item.afterAttrs!)) {
                result.skippedBlockIds.push(item.blockId);
                continue;
            }
            const stillBefore = normalizeMarkdown(current.markdown) === normalizeMarkdown(item.beforeMarkdown)
                && sameNonInternalAttrs(current.attrs, item.beforeAttrs);
            if (!stillBefore) {
                result.conflicts.push({ blockId: item.blockId, reason: "卡片在预览后已被修改，未覆盖" });
                continue;
            }
            ready.push({ item, current });
        } catch (error) {
            result.failed.push({
                blockId: item.blockId,
                message: sanitizeLvUserError(error),
            });
        }
    }
    if (ready.length === 0) return result;

    const backup: LegacyRepairBackup = {
        schema: 1,
        createdAt: now,
        entries: ready.map(({ item }) => ({
            blockId: item.blockId,
            beforeMarkdown: item.beforeMarkdown,
            beforeAttrs: { ...item.beforeAttrs },
            afterMarkdown: item.afterMarkdown,
            afterAttrs: { ...item.afterAttrs },
        })),
    };
    // 先落备份；备份失败直接抛出，绝不开始写入
    await deps.saveBackup(backup);
    result.backup = backup;

    for (const { item, current } of ready) {
        let markdownTouched = false;
        try {
            const expectedAttrs = buildFullRepairAttrs(current.attrs, item.afterAttrs!);
            const needsMarkdown = normalizeMarkdown(current.markdown) !== normalizeMarkdown(item.afterMarkdown!);
            const needsAttrsWrite = Object.entries(expectedAttrs).some(
                ([key, value]) => String(current.attrs?.[key] ?? "") !== String(value ?? ""),
            );
            if (needsMarkdown) {
                await deps.updateMarkdown(item.blockId, item.afterMarkdown!);
                markdownTouched = true;
            }
            // 真实思源 updateBlock("markdown") 会重置块 IAL；因此只要正文或属性有变化，都写完整 merged attrs，
            // 不能只补 exam 6 键，否则 memo/custom-riff-decks 等原属性会被覆盖丢失。
            if (needsMarkdown || needsAttrsWrite) {
                await deps.setAttrs(item.blockId, expectedAttrs);
            }
            const afterBlock = await deps.getBlock(item.blockId);
            if (!afterBlock) throw new Error("写后回读校验失败：卡片不存在");
            if (normalizeMarkdown(afterBlock.markdown) !== normalizeMarkdown(item.afterMarkdown!)) {
                throw new Error("写后回读校验失败：正文与预期不一致");
            }
            for (const [key, value] of Object.entries(expectedAttrs)) {
                if (String(afterBlock.attrs?.[key] ?? "") !== String(value ?? "")) {
                    throw new Error(`写后回读校验失败：属性 ${key} 未保留或未生效`);
                }
            }
            const currentId = String(current.attrs?.id ?? "");
            const afterId = String(afterBlock.attrs?.id ?? "");
            if (currentId && afterId && currentId !== afterId) {
                throw new Error("写后回读校验失败：块 id 发生变化");
            }
            result.appliedBlockIds.push(item.blockId);
        } catch (error) {
            // 半写入保护：best-effort 把本卡恢复为 before 正文与完整属性（缺失的修复键清空），
            // 避免遗留「新正文+旧属性」或因 IAL 被重置导致原属性再次丢失。
            let restored = true;
            try {
                if (markdownTouched) {
                    await deps.updateMarkdown(item.blockId, item.beforeMarkdown);
                }
                const restore = buildFullRestoreAttrs(item.beforeAttrs, item.afterAttrs!);
                if (Object.keys(restore).length > 0) {
                    await deps.setAttrs(item.blockId, restore);
                }
            } catch {
                restored = false;
            }
            result.failed.push({
                blockId: item.blockId,
                message: (sanitizeLvUserError(error))
                    + (restored ? "" : "（自动回滚未完成，可使用撤销修复恢复）"),
            });
        }
    }
    return result;
}

/** 备份历史：支持对象信封 `{schema:1, items}` 与历史数组，按 createdAt 去重（最新在前，最多 limit 份）。 */
export function appendBackupHistory(
    history: unknown,
    previous: LegacyRepairBackup | null | undefined,
    limit = 10,
): LegacyRepairBackup[] {
    const rawItems = Array.isArray(history)
        ? history
        : history && typeof history === "object" && Array.isArray((history as Partial<LegacyRepairBackupHistory>).items)
            ? (history as Partial<LegacyRepairBackupHistory>).items!
            : [];
    const existing = rawItems.filter((item): item is LegacyRepairBackup => Boolean(item && typeof item === "object"));
    const validPrevious = previous && Array.isArray(previous.entries) && previous.entries.length > 0 ? previous : null;
    const merged = validPrevious ? [validPrevious, ...existing] : existing;
    const seen = new Set<number>();
    const deduped: LegacyRepairBackup[] = [];
    for (const item of merged) {
        if (typeof item.createdAt === "number") {
            if (seen.has(item.createdAt)) continue;
            seen.add(item.createdAt);
        }
        deduped.push(item);
    }
    // 统一走 lv-bounded-log 做条数截断：历史顺序是「操作先后」（新归档的 previous 永远在最前，见上），
    // 不是 createdAt 大小（旧数据可能 createdAt 更小），所以用 -插入下标 作排序键（越靠前越大）按原顺序保留前 limit 条；不传 TTL。
    const kept = trimBoundedLogEntries(
        deduped.map((item, index) => ({ item, order: -index })),
        { maxEntries: Math.max(1, limit), order: "newest-first", timestampKeys: ["order"] },
    );
    return kept.map((wrapped) => wrapped.item);
}

export interface LegacyRepairRollbackResult {
    restoredBlockIds: string[];
    skippedBlockIds: string[];
    conflicts: { blockId: string; reason: string }[];
    failed: { blockId: string; message: string }[];
}

/** 按备份回滚上次修复；若卡片在修复后又被编辑则跳过并标记冲突。 */
export async function rollbackLegacyExamRepair(
    backup: LegacyRepairBackup | null | undefined,
    deps: LegacyRepairDeps,
): Promise<LegacyRepairRollbackResult> {
    const result: LegacyRepairRollbackResult = {
        restoredBlockIds: [],
        skippedBlockIds: [],
        conflicts: [],
        failed: [],
    };
    const entries = Array.isArray(backup?.entries) ? backup!.entries : [];
    for (const entry of entries) {
        try {
            const current = await deps.getBlock(entry.blockId);
            if (!current) {
                result.skippedBlockIds.push(entry.blockId);
                continue;
            }
            const beforeAttrs = withoutInternalAttrs(entry.beforeAttrs);
            const afterAttrs = withoutInternalAttrs(entry.afterAttrs);
            const currentAttrs = withoutInternalAttrs(current.attrs);
            if (entry.afterMarkdown && entry.afterAttrs) {
                const mdAfter = normalizeMarkdown(current.markdown) === normalizeMarkdown(entry.afterMarkdown);
                const mdBefore = normalizeMarkdown(current.markdown) === normalizeMarkdown(entry.beforeMarkdown);
                const repairKeys = new Set<string>(LEGACY_REPAIR_ATTR_KEYS);
                const repairAfter = sameRepairAttrs(currentAttrs, entry.afterAttrs);
                const oldAfterCompatible = Object.entries(afterAttrs)
                    .filter(([key]) => !repairKeys.has(key))
                    .every(([key, value]) => !(key in currentAttrs) || String(currentAttrs[key] ?? "") === String(value ?? ""));
                // 完整 after 态；或旧版 12.40 事故遗留的“exam 已修但旧属性被清”降级 after 态。
                const attrsAfter = isSubsetAttrs(afterAttrs, currentAttrs) || (repairAfter && oldAfterCompatible);
                const attrsBefore = isSubsetAttrs(beforeAttrs, currentAttrs);
                const emptyCurrentAttrs = Object.keys(currentAttrs).length === 0;
                // 接受完整修复态、完整 before 态（自动恢复成功/重复回滚），以及正文已切但属性为空/半应用的态，保证失败后仍可恢复
                const rollbackSafe = (mdAfter && attrsAfter)
                    || (mdBefore && attrsBefore)
                    || (mdAfter && attrsBefore)
                    || (mdBefore && attrsAfter)
                    || (mdAfter && emptyCurrentAttrs)
                    || (mdBefore && emptyCurrentAttrs);
                if (!rollbackSafe) {
                    result.conflicts.push({ blockId: entry.blockId, reason: "卡片在修复后发生后续编辑，未回滚以保护新内容" });
                    continue;
                }
            }
            const managedKeys = new Set<string>([...Object.keys(beforeAttrs), ...Object.keys(afterAttrs), ...LEGACY_REPAIR_ATTR_KEYS]);
            const preserved = Object.fromEntries(Object.entries(currentAttrs).filter(([key]) => !managedKeys.has(key)));
            const needsMarkdown = normalizeMarkdown(current.markdown) !== normalizeMarkdown(entry.beforeMarkdown);
            if (needsMarkdown) {
                await deps.updateMarkdown(entry.blockId, entry.beforeMarkdown);
            }
            // updateBlock 同样会重置 IAL：正文有写入时无条件回收完整 before 属性与当前非受管键；
            // 否则只补差异并清掉修复新增键，不触碰额外非受管键。
            const write = needsMarkdown
                ? { ...preserved, ...buildFullRestoreAttrs(entry.beforeAttrs, entry.afterAttrs) }
                : buildRollbackWrite(current.attrs, entry.beforeAttrs, entry.afterAttrs);
            if (Object.keys(write).length > 0) {
                await deps.setAttrs(entry.blockId, write);
            }
            const afterBlock = await deps.getBlock(entry.blockId);
            if (!afterBlock) throw new Error("回滚回读校验失败：卡片不存在");
            if (normalizeMarkdown(afterBlock.markdown) !== normalizeMarkdown(entry.beforeMarkdown)) {
                throw new Error("回滚回读校验失败：正文未恢复为修复前状态");
            }
            const actualAttrs = withoutInternalAttrs(afterBlock.attrs);
            for (const [key, value] of Object.entries(beforeAttrs)) {
                if (String(actualAttrs[key] ?? "") !== String(value ?? "")) {
                    throw new Error(`回滚回读校验失败：原属性 ${key} 未恢复`);
                }
            }
            for (const key of Object.keys(afterAttrs)) {
                if (!(key in beforeAttrs) && Object.prototype.hasOwnProperty.call(actualAttrs, key)) {
                    throw new Error(`回滚回读校验失败：修复属性 ${key} 未清除`);
                }
            }
            for (const [key, value] of Object.entries(preserved)) {
                if (String(actualAttrs[key] ?? "") !== String(value ?? "")) {
                    throw new Error(`回滚回读校验失败：非受管属性 ${key} 被改动`);
                }
            }
            result.restoredBlockIds.push(entry.blockId);
        } catch (error) {
            result.failed.push({
                blockId: entry.blockId,
                message: sanitizeLvUserError(error),
            });
        }
    }
    return result;
}

/** 把 blocks.ial 里的属性解析出来（host 读取 blocks.ial 时用；支持 \" 等转义引号与 \\\\ 转义）。 */
export function parseBlockIalAttrs(ial: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([A-Za-z0-9_-]+)="((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(ial ?? ""))) !== null) {
        const raw = m[2]
            .replace(/\\(["\\])/g, "$1")
            .replace(/\\n/g, "\n");
        attrs[m[1]] = decodeEntities(raw);
    }
    return attrs;
}
