/**
 * 旧版考试联动卡修复宿主：只负责读取思源数据、调用纯逻辑计划/应用/回滚，
 * 以及显式确认弹窗；不自动在启动/复习时改任何用户数据。
 */
import { getBlockAttrs, getBlockMarkdown, setBlockAttrs, sqlQuery, updateBlock } from "@/api/siyuan";
import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import { getRiffCardsByBlockIDs } from "@/api/riff";
import { fetchV2CardBlockIDs, hasV2TransportAvailable } from "@/api/v2-adapter";
import { confirmDialogBool } from "@/libs/dialog";
import { showMessage } from "@/libs/notice";
import {
    appendBackupHistory,
    applyLegacyExamRepair,
    buildLegacyExamRepairPlan,
    buildWrongQuestionFallbackCardMarkdown,
    filterOwnedLegacyCandidates,
    hasFlashcardOwnershipAttrs,
    parseBlockIalAttrs,
    parseExamQuestionBlock,
    rollbackLegacyExamRepair,
    type ExamQuestionSource,
    type FlashcardCandidate,
    type LegacyRepairApplyResult,
    type LegacyRepairBackup,
    type LegacyRepairPlan,
    type LegacyRepairPlanItem,
    type LegacyRepairRollbackResult,
} from "@/core/legacy-exam-repair";

export const LEGACY_EXAM_REPAIR_BACKUP_KEY = "legacy-exam-repair-backup.json";
export const LEGACY_EXAM_REPAIR_HISTORY_KEY = "legacy-exam-repair-history.json";
const SOURCE_ATTR_LIMIT = 4000;
const CANDIDATE_LIMIT = 500;
const BACKUP_HISTORY_LIMIT = 10;

const STRUCTURED_EXAM_TYPES = new Set(["single", "multiple", "judge", "fill"]);

function normalizeChoiceLetters(rawValue: string): string {
    const stripped = String(rawValue ?? "")
        .trim()
        .replace(/^(?:[【\[（(]?(?:正确|标准)?(?:参考答案|答案|Answer|Key)[】\]）)]?\s*[:：]?\s*)/i, "")
        .trim();
    const unquoted = stripped.replace(/^["'“”‘’`「」『』\s]+|["'“”‘’`「」『』\s]+$/g, "");
    // 仅剥已知前缀/空白/分隔符/引号；剩余字符必须全为 A-J 大写选项字母，不得把 "not sure"/"bad" 等词滤成合法键。
    const compact = unquoted.replace(/[\s,，、;；/\\|&+·•.\-—–_"'“”‘’`「」『』]+/g, "");
    return compact && /^[A-J]+$/.test(compact) ? compact : "";
}

/** 结构化考试答案归一化 + 强校验：选择题字母去前缀并限定选项范围，判断题只接受 对/错，填空题要求非空。 */
export function normalizeStructuredExamAnswer(
    examType: string,
    answerKeys?: string,
    judgeAnswer?: string | boolean,
    options: string[] = [],
): { answer: string; error?: string } {
    const primary = examType === "judge" ? (judgeAnswer ?? answerKeys) : (answerKeys ?? judgeAnswer);
    if (typeof primary === "boolean") {
        return examType === "judge" ? { answer: primary ? "对" : "错" } : { answer: "", error: "invalid-answer" };
    }
    const raw = String(primary ?? "").trim();
    if (!raw) return { answer: "", error: "missing-answer" };
    if (examType === "judge") {
        const low = raw.toLowerCase();
        if (["对", "正确", "t", "true", "√", "是", "y", "yes", "1"].includes(low)) return { answer: "对" };
        if (["错", "错误", "f", "false", "×", "x", "否", "n", "no", "0"].includes(low)) return { answer: "错" };
        return { answer: "", error: "invalid-judge-answer" };
    }
    if (examType === "single" || examType === "multiple") {
        const letters = normalizeChoiceLetters(raw);
        const keys = [...new Set(letters.split(""))].sort();
        if (!keys.length) return { answer: "", error: "invalid-choice-answer" };
        if (examType === "single" && keys.length !== 1) return { answer: "", error: "single-choice-needs-one-key" };
        if (options.length < 2) return { answer: "", error: "choice-options-required" };
        if (keys.some((key) => key.charCodeAt(0) - 65 >= options.length)) return { answer: "", error: "answer-key-out-of-range" };
        return { answer: keys.join("") };
    }
    if (examType === "fill") return { answer: raw };
    return { answer: raw };
}

/**
 * 结构化考试卡载荷准备（external-bridge 通过 hub chunk 服务调用，避免把这段逻辑打进主包）：
 * 保留选项换行与题干，写全 custom-exam-type/answer/analysis；缺答案/脏答案明确返回 structured:false + error。
 */
export function prepareStructuredExamCard(input: {
    front?: string;
    examType?: string;
    options?: string[];
    answerKeys?: string;
    judgeAnswer?: string | boolean;
    analysis?: string;
}): { structured: boolean; content: string; extraAttrs: Record<string, string>; error?: string } {
    const examType = String(input?.examType ?? "").trim().toLowerCase();
    const front = String(input?.front ?? "").trim();
    if (!STRUCTURED_EXAM_TYPES.has(examType)) {
        return { structured: false, content: front, extraAttrs: {} };
    }
    const options = Array.isArray(input?.options)
        ? input.options.map((item) => String(item ?? "").trim()).filter(Boolean)
        : [];
    const answerResult = normalizeStructuredExamAnswer(examType, input?.answerKeys, input?.judgeAnswer, options);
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
        const hasAll = optionLines.every((line) => new RegExp(`(?:^|\\s)${line.slice(0, 1)}\\s*[\\.、:：\\)）]\\s+`).test(content));
        if (!hasAll) finalContent = `${content}\n${optionLines.join("\n")}`.trim();
    }
    const extraAttrs: Record<string, string> = {
        "custom-exam-type": examType,
        "custom-exam-answer": answerResult.answer,
    };
    const analysis = String(input?.analysis ?? "").replace(/[\r\n]+/g, " ").trim();
    if (analysis) extraAttrs["custom-exam-analysis"] = analysis;
    return { structured: true, content: finalContent, extraAttrs };
}

/** 外部桥 createCard 载荷整理（从主包 external-bridge 移入 hub chunk）：结构化/普通问答/挖空/摘录反思兼容。 */
export function prepareExternalCardPayload(options: any): { content: string; extraAttrs: Record<string, string>; error?: string } {
    const rawFront = String(options?.front ?? "").trim();
    const rawBack = String(options?.back ?? "").trim();
    const inferredQid = String(
        options?.qid
        || (options?.requestId?.startsWith("exam-wrong:") ? options.requestId.slice("exam-wrong:".length) : "")
        || "",
    ).trim();
    const extraAttrs: Record<string, string> = {};
    if (inferredQid) extraAttrs["custom-exam-card-qid"] = inferredQid;
    if (options?.examType) {
        const prepared = prepareStructuredExamCard(options);
        if (!prepared.structured) {
            return { content: rawFront, extraAttrs: {}, error: prepared.error || "invalid-structured-card" };
        }
        return { content: prepared.content, extraAttrs: { ...extraAttrs, ...prepared.extraAttrs } };
    }
    let content = rawFront;
    if (rawBack) {
        const safeInline = !rawBack.includes("\n") && !rawBack.includes("==") && !rawFront.includes("==");
        if (safeInline) {
            content = `${rawFront} ==${rawBack}==`;
        } else {
            extraAttrs["custom-lv-attr-subtype"] = "direct";
            extraAttrs["custom-lv-answer"] = rawBack.replace(/[\r\n]+/g, " ").trim();
            extraAttrs["custom-riff-answer"] = rawBack.replace(/[\r\n]+/g, " ").trim();
        }
    } else if (rawFront && !rawFront.includes("==") && !/::/.test(rawFront)) {
        const reflectionPrompt = options?.deckName
            ? `💡 反思与要点（来自《${String(options.deckName).trim()}》）：请结合原文回顾该摘录的核心含义与启发`
            : "💡 反思与要点：请回顾该摘录的核心含义、适用场景与个人启发";
        content = rawFront.startsWith(">") ? rawFront : `> 📌 摘录：${rawFront}`;
        extraAttrs["custom-lv-attr-subtype"] = "direct";
        extraAttrs["custom-lv-answer"] = reflectionPrompt;
        extraAttrs["custom-riff-answer"] = reflectionPrompt;
    }
    return { content, extraAttrs };
}

/** 错题自动联动卡面 + 结构化属性（含答案归一化校验；缺答案/脏答案明确失败返回 null）。 */
export function buildWrongQuestionFallbackCard(payload: any): { markdown: string; examAttrs: Record<string, string> } | null {
    const examType = String(payload?.examType || payload?.type || "").trim().toLowerCase();
    if (STRUCTURED_EXAM_TYPES.has(examType)) {
        const options = Array.isArray(payload?.options)
            ? payload.options.map((option: any) => String(option ?? "").trim()).filter(Boolean)
            : [];
        const answerResult = normalizeStructuredExamAnswer(examType, payload?.answer || payload?.standardAnswer, payload?.judgeAnswer, options);
        if (!answerResult.answer) return null;
        const markdown = buildWrongQuestionFallbackCardMarkdown(payload);
        if (!markdown) return null;
        const examAttrs: Record<string, string> = {
            "custom-exam-type": examType,
            "custom-exam-answer": answerResult.answer,
        };
        const analysis = String(payload?.analysis || payload?.explanation || payload?.memo || "").trim();
        if (analysis) examAttrs["custom-exam-analysis"] = analysis.replace(/\s*\n+\s*/g, " ").trim();
        return { markdown, examAttrs };
    }
    const markdown = buildWrongQuestionFallbackCardMarkdown(payload);
    if (!markdown) return null;
    const examAttrs: Record<string, string> = {};
    if (examType) examAttrs["custom-exam-type"] = examType;
    return { markdown, examAttrs };
}

/** 外部原子卡入参整理（qid 合并、结构化保换行/普通卡压平）；由 createCardsExternalAtomicCard 通过 hub service 调用。 */
export function prepareAtomicCardInput(input: any): { content: string; cardAttrs?: Record<string, string>; qid: string; structured: boolean } {
    const raw = String(input?.content ?? "").trim();
    const attrs: Record<string, string> = { ...(input?.cardAttrs ?? {}) };
    const qid = String(input?.qid || attrs["custom-exam-qid"] || attrs["custom-exam-card-qid"] || "").trim();
    const structured = STRUCTURED_EXAM_TYPES.has(String(attrs["custom-exam-type"] ?? "").trim().toLowerCase());
    if (qid) {
        attrs["custom-exam-qid"] = qid;
        attrs["custom-exam-card-qid"] = qid;
    }
    const content = structured
        ? raw.replace(/[ \t]*\r?\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim()
        : raw.replace(/\s*\n+\s*/g, " ");
    const hasAttrs = Object.keys(attrs).length > 0;
    return { content, ...(hasAttrs ? { cardAttrs: attrs } : {}), qid, structured };
}

function sqlString(value: string): string {
    return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

function repairI18n(plugin: any, key: string, params?: Record<string, string | number>): string {
    const raw = plugin?.i18n?.[key];
    let text = typeof raw === "string" ? raw : "";
    if (params) {
        for (const [name, value] of Object.entries(params)) {
            text = text.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(value));
        }
    }
    return text;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

export interface LegacyExamSourceCollection {
    sources: ExamQuestionSource[];
    truncated: boolean;
}

/** 读取考试题库中的结构化题源（custom-exam-id + custom-exam-type）；超过上限时显式标记 truncated。 */
export async function collectLegacyExamRepairSources(): Promise<LegacyExamSourceCollection> {
    const attrRows = await sqlQuery(
        `SELECT block_id, name, value FROM attributes WHERE name IN ('custom-exam-id','custom-exam-type','custom-exam-answer','custom-exam-analysis') LIMIT ${SOURCE_ATTR_LIMIT + 1}`,
    ).catch(() => [] as Record<string, unknown>[]);
    const truncatedAttrs = attrRows.length > SOURCE_ATTR_LIMIT;
    const attrsByBlock = new Map<string, Record<string, string>>();
    for (const row of attrRows.slice(0, SOURCE_ATTR_LIMIT)) {
        const blockId = String(row?.block_id ?? "").trim();
        const name = String(row?.name ?? "").trim();
        if (!blockId || !name) continue;
        const bucket = attrsByBlock.get(blockId) ?? {};
        bucket[name] = String(row?.value ?? "");
        attrsByBlock.set(blockId, bucket);
    }
    const candidateIds = [...attrsByBlock.entries()]
        .filter(([, attrs]) => attrs["custom-exam-id"] && attrs["custom-exam-type"])
        .map(([blockId]) => blockId);
    if (candidateIds.length === 0) return { sources: [], truncated: truncatedAttrs };

    const markdownById = new Map<string, string>();
    for (const ids of chunk(candidateIds, 80)) {
        const rows = await sqlQuery(`SELECT id, markdown FROM blocks WHERE id IN (${ids.map(sqlString).join(",")}) LIMIT ${ids.length}`)
            .catch(() => [] as Record<string, unknown>[]);
        for (const row of rows) {
            const id = String(row?.id ?? "").trim();
            if (id) markdownById.set(id, String(row?.markdown ?? ""));
        }
    }

    const sources: ExamQuestionSource[] = [];
    for (const blockId of candidateIds) {
        const attrs = attrsByBlock.get(blockId) ?? {};
        let markdown = markdownById.get(blockId) ?? "";
        if (!markdown) {
            markdown = await getBlockMarkdown(blockId).catch(() => "");
        }
        const parsed = parseExamQuestionBlock({ blockId, markdown, attrs });
        if (parsed) sources.push(parsed);
    }
    return { sources, truncated: truncatedAttrs };
}

export interface LegacyExamCandidateCollection {
    candidates: FlashcardCandidate[];
    truncated: boolean;
}

async function defaultEnrolledFlashcardIds(ids: string[]): Promise<Set<string>> {
    const owned = new Set<string>();
    for (const chunkIds of chunk(ids, 80)) {
        const legacy = await getRiffCardsByBlockIDs(chunkIds).catch(() => null);
        for (const block of legacy?.blocks ?? []) {
            if (block?.id) owned.add(String(block.id));
        }
        if (hasV2TransportAvailable()) {
            try {
                const v2 = await fetchV2CardBlockIDs(chunkIds);
                v2?.forEach((id) => owned.add(String(id)));
            } catch { /* V2 归属探测失败不阻断旧轨过滤 */ }
        }
    }
    return owned;
}

/**
 * 读取疑似旧版考试联动卡（含已修复标记卡，用于 already-ok 统计；只读，不写任何数据）。
 * 只保留有闪卡归属证据的块（入组 riff/V2，或带闪卡/exam 属性），避免误伤正文同名的普通笔记。
 */
export async function collectLegacyExamRepairCandidates(
    isEnrolled?: (ids: string[]) => Promise<Set<string>>,
): Promise<LegacyExamCandidateCollection> {
    // TODO(P2): 归属过滤（riff/V2 入组）在内存中完成；LIMIT 位于归属过滤之前，大量普通笔记含
    // 「见题目解析」时可能占满 CANDIDATE_LIMIT+1 名额。后续可改分页推进或下推入组归属条件到 SQL。
    const rows = await sqlQuery(
        `SELECT id, markdown, ial FROM blocks WHERE type IN ('p','l','s') AND (markdown LIKE '%见题目解析%' OR (ial LIKE '%custom-exam-card-qid%' AND ial NOT LIKE '%custom-exam-type%') OR (ial LIKE '%custom-exam-qid%' AND ial NOT LIKE '%custom-exam-type%') OR ial LIKE '%custom-exam-legacy-repaired%' OR ial LIKE '%custom-riff-decks%' OR ial LIKE '%custom-lv-card-type%') LIMIT ${CANDIDATE_LIMIT + 1}`,
    ).catch(() => [] as Record<string, unknown>[]);
    const truncated = rows.length > CANDIDATE_LIMIT;
    const rawCandidates: FlashcardCandidate[] = [];
    for (const row of rows.slice(0, CANDIDATE_LIMIT)) {
        const blockId = String(row?.id ?? "").trim();
        if (!blockId) continue;
        const attrs = await getBlockAttrs(blockId).catch(() => parseBlockIalAttrs(String(row?.ial ?? "")));
        let markdown = String(row?.markdown ?? "");
        if (!markdown) markdown = await getBlockMarkdown(blockId).catch(() => "");
        if (!markdown) continue;
        rawCandidates.push({ blockId, markdown, attrs: attrs ?? {} });
    }
    const enrolledIds = new Set<string>();
    const needsMembershipCheck = rawCandidates.filter((item) => !hasFlashcardOwnershipAttrs(item.attrs)).map((item) => item.blockId);
    if (needsMembershipCheck.length > 0) {
        const checker = isEnrolled ?? defaultEnrolledFlashcardIds;
        const owned = await checker(needsMembershipCheck).catch(() => new Set<string>());
        owned.forEach((id) => enrolledIds.add(id));
    }
    const candidates = filterOwnedLegacyCandidates(rawCandidates, enrolledIds);
    return { candidates, truncated };
}

export interface LegacyExamRepairPreview {
    plan: LegacyRepairPlan;
    sourceCount: number;
    warnings: string[];
}

/** 显式预览：扫描旧卡 + 考试题源，生成修复计划（不写任何数据）；LIMIT 截断会进入 warnings。 */
export async function previewLegacyExamCardRepair(): Promise<LegacyExamRepairPreview> {
    const [candidateResult, sourceResult] = await Promise.all([
        collectLegacyExamRepairCandidates(),
        collectLegacyExamRepairSources(),
    ]);
    const plan = buildLegacyExamRepairPlan(candidateResult.candidates, sourceResult.sources);
    const warnings: string[] = [];
    if (candidateResult.truncated) {
        warnings.push(`旧卡候选超过扫描上限 ${CANDIDATE_LIMIT} 张，本次仅预览/处理前 ${CANDIDATE_LIMIT} 张，请分批处理后重跑。`);
    }
    if (sourceResult.truncated) {
        warnings.push(`考试题源属性行超过上限 ${SOURCE_ATTR_LIMIT} 行，部分题源可能未纳入匹配。`);
    }
    return { plan, sourceCount: sourceResult.sources.length, warnings };
}

/** 写入新备份前把上一份备份归档进历史（对象信封，最多 10 份），避免连续修复时单槽覆盖旧备份。 */
export async function saveRepairBackupWithHistory(plugin: any, backup: LegacyRepairBackup): Promise<void> {
    const previousRaw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY).catch(() => null);
    const previous = previousRaw && typeof previousRaw === "object" && !Array.isArray(previousRaw) ? previousRaw as LegacyRepairBackup : null;
    const historyRaw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_HISTORY_KEY).catch(() => null);
    const nextHistory = appendBackupHistory(historyRaw, previous, BACKUP_HISTORY_LIMIT);
    if (nextHistory.length > 0) {
        // plugin-json-file 写后回读拒收数组根文档：历史必须用对象信封落盘。
        await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_HISTORY_KEY, { schema: 1, items: nextHistory });
    }
    await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY, backup);
}

/** 回滚成功后轮转当前备份：优先提升上一份历史备份，否则清理当前备份键，避免下次入口重复回滚。 */
async function rotateRepairBackupAfterRollback(plugin: any): Promise<void> {
    try {
        const historyRaw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_HISTORY_KEY).catch(() => null);
        const [latest, ...rest] = appendBackupHistory(historyRaw, null, BACKUP_HISTORY_LIMIT);
        if (latest) {
            await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_HISTORY_KEY, { schema: 1, items: rest });
            await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY, latest);
        } else {
            await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY, null);
        }
    } catch {
        // 备份键清理为回滚后的收尾动作，失败不影响已完成的回滚结果。
    }
}

function repairDeps(plugin: any) {
    return {
        getBlock: async (blockId: string) => {
            const [attrs, markdown] = await Promise.all([
                getBlockAttrs(blockId).catch(() => ({})),
                getBlockMarkdown(blockId).catch(() => ""),
            ]);
            if (!markdown && !attrs) return null;
            return { markdown: String(markdown ?? ""), attrs: attrs ?? {} };
        },
        updateMarkdown: async (blockId: string, markdown: string) => {
            await updateBlock("markdown", markdown, blockId);
        },
        setAttrs: async (blockId: string, attrs: Record<string, string | null>) => {
            await setBlockAttrs(blockId, attrs);
        },
        saveBackup: async (backup: LegacyRepairBackup) => {
            await saveRepairBackupWithHistory(plugin, backup);
        },
    };
}

/** 显式确认后应用计划（备份先落盘；单卡冲突/失败不覆盖新内容）。 */
export async function applyLegacyExamCardRepair(plugin: any, plan: LegacyRepairPlan): Promise<LegacyRepairApplyResult> {
    return await applyLegacyExamRepair(plan, repairDeps(plugin));
}

/** 读取上次备份并回滚（修复后又被编辑的卡片自动跳过）。 */
export async function rollbackLegacyExamCardRepair(plugin: any): Promise<LegacyRepairRollbackResult | null> {
    const raw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY).catch(() => null);
    const backup = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as LegacyRepairBackup : null;
    if (!backup || !Array.isArray(backup.entries) || backup.entries.length === 0) return null;
    const result = await rollbackLegacyExamRepair(backup, repairDeps(plugin));
    if (result.restoredBlockIds.length > 0 && result.failed.length === 0) {
        await rotateRepairBackupAfterRollback(plugin);
    }
    return result;
}

function examTypeLabel(type: string): string {
    switch (type) {
        case "single": return "单选题";
        case "multiple": return "多选题";
        case "judge": return "判断题";
        case "fill": return "填空题";
        default: return type || "未知题型";
    }
}

function buildItemPreviewText(item: LegacyRepairPlanItem): string {
    const type = item.afterAttrs?.["custom-exam-type"] ?? "";
    const answer = item.afterAttrs?.["custom-exam-answer"] ?? "";
    return [
        `题型：${examTypeLabel(type)}；答案：${answer || "（空）"}`,
        "",
        "【修复前】",
        item.beforeMarkdown.slice(0, 260),
        "",
        "【修复后】",
        (item.afterMarkdown ?? "").slice(0, 320),
    ].join("\n");
}

/** 复习页单卡「一键修复」：先预览 + 确认，再备份并应用。 */
export async function repairCurrentLegacyExamCard(plugin: any, blockId: string): Promise<{ ok: boolean; applied: boolean; message?: string }> {
    const id = String(blockId ?? "").trim();
    if (!id) return { ok: false, applied: false, message: "缺少卡片块 ID" };
    const [attrs, markdown, sourceResult] = await Promise.all([
        getBlockAttrs(id).catch(() => ({})),
        getBlockMarkdown(id).catch(() => ""),
        collectLegacyExamRepairSources(),
    ]);
    const plan = buildLegacyExamRepairPlan([{ blockId: id, markdown: String(markdown ?? ""), attrs: attrs ?? {} }], sourceResult.sources);
    if (sourceResult.truncated) {
        showMessage(repairI18n(plugin, "legacyExamRepairSourcesTruncated"), 3200, "error");
    }
    const item = plan.items[0];
    if (!item) {
        return { ok: true, applied: false, message: "该卡片不是旧版考试联动卡，无需修复" };
    }
    if (item.status === "unmatched") {
        return { ok: false, applied: false, message: item.reason || "未在考试题库中找到同题，保留为旧版降级卡" };
    }
    if (item.status === "already-ok") {
        return { ok: true, applied: false, message: "该卡片已是修复后状态" };
    }
    const confirmed = await confirmDialogBool({
        title: "修复旧版考试卡",
        content: buildItemPreviewText(item),
        width: "560px",
    });
    if (!confirmed) return { ok: true, applied: false, message: "已取消修复" };
    const result = await applyLegacyExamCardRepair(plugin, plan);
    if (result.appliedBlockIds.includes(id)) {
        showMessage(repairI18n(plugin, "legacyExamRepairApplied"), 2600, "info");
        return { ok: true, applied: true };
    }
    if (result.conflicts.some((c) => c.blockId === id)) {
        return { ok: false, applied: false, message: "卡片在预览后已被修改，未覆盖" };
    }
    const failure = result.failed.find((f) => f.blockId === id);
    return { ok: false, applied: false, message: failure?.message || "修复未生效" };
}

/** 命令入口：扫描全部旧卡 → 预览摘要 → 确认 → 备份并批量修复；若无待修卡但存在上次备份，转为撤销入口。 */
export async function repairLegacyExamCardsInteractive(plugin: any): Promise<LegacyRepairApplyResult | null> {
    const { plan, sourceCount, warnings } = await previewLegacyExamCardRepair();
    const { repairable, unmatched, alreadyOk } = plan.summary;
    if (repairable === 0) {
        const raw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY).catch(() => null);
        const backup = raw && typeof raw === "object" ? raw as LegacyRepairBackup : null;
        if (backup && Array.isArray(backup.entries) && backup.entries.length > 0) {
            return await rollbackLegacyExamCardsInteractive(plugin) as any;
        }
        showMessage(
            repairI18n(plugin, unmatched > 0 ? "legacyExamRepairUnmatchedOnly" : "legacyExamRepairNothing", { n: unmatched }),
            3000,
            "info",
        );
        return null;
    }
    // 预览列出全部命中（不再只展示前 6 张），并标注每张的匹配依据与目标题型/答案
    const sample = plan.items
        .filter((item) => item.status === "repairable")
        .map((item) => `· ${item.blockId}（${item.matchBy === "qid" ? "题号匹配" : "题干匹配"} → ${examTypeLabel(item.afterAttrs?.["custom-exam-type"] ?? "")} / ${item.afterAttrs?.["custom-exam-answer"] ?? ""}）`)
        .join("\n");
    const unmatchedItems = plan.items.filter((item) => item.status === "unmatched");
    const content = [
        `考试题源：${sourceCount} 题`,
        `可修复：${repairable} 张；无法匹配/降级：${unmatched} 张；已修复：${alreadyOk} 张`,
        ...(warnings.length > 0 ? ["", "⚠ 扫描提示：", ...warnings.map((w) => `· ${w}`)] : []),
        "",
        sample,
        ...(unmatchedItems.length > 0 ? ["", "未匹配（保持原样，不写入）：", ...unmatchedItems.map((item) => `· ${item.blockId}：${item.reason ?? "未匹配"}`)] : []),
        "",
        "确认后将先保存修复前备份（含正文与属性；上一份备份自动归档保留，最多 10 份），再逐张写入；若写入中途失败会尽力恢复该卡原状，修复后再次执行本命令会提示撤销上次修复。",
    ].filter(Boolean).join("\n");
    const confirmed = await confirmDialogBool({
        title: "修复旧版考试联动卡",
        content,
        width: "560px",
    });
    if (!confirmed) return null;
    const result = await applyLegacyExamCardRepair(plugin, plan);
    showMessage(
        repairI18n(plugin, "legacyExamRepairDoneSummary", {
            applied: result.appliedBlockIds.length,
            skipped: result.skippedBlockIds.length,
            conflicts: result.conflicts.length,
            failed: result.failed.length,
        }),
        3600,
        result.failed.length > 0 ? "error" : "info",
    );
    return result;
}

/** 命令入口：确认后撤销上次旧版考试卡修复。 */
export async function rollbackLegacyExamCardsInteractive(plugin: any): Promise<LegacyRepairRollbackResult | null> {
    const raw = await readPluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY).catch(() => null);
    const backup = raw && typeof raw === "object" ? raw as LegacyRepairBackup : null;
    if (!backup || !Array.isArray(backup.entries) || backup.entries.length === 0) {
        showMessage(repairI18n(plugin, "legacyExamRepairRollbackNone"), 2600, "info");
        return null;
    }
    const confirmed = await confirmDialogBool({
        title: "撤销上次旧版考试卡修复",
        content: `将恢复 ${backup.entries.length} 张卡片的修复前正文与属性；若某张卡在修复后又被编辑，将自动跳过以保护新内容。`,
        width: "520px",
    });
    if (!confirmed) return null;
    const result = await rollbackLegacyExamCardRepair(plugin);
    if (!result) return null;
    showMessage(
        repairI18n(plugin, "legacyExamRepairRollbackDoneSummary", {
            restored: result.restoredBlockIds.length,
            skipped: result.skippedBlockIds.length,
            conflicts: result.conflicts.length,
            failed: result.failed.length,
        }),
        3600,
        result.failed.length > 0 ? "error" : "info",
    );
    return result;
}
