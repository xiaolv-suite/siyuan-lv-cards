/**
 * 旧版考试联动卡修复宿主：只负责读取思源数据、调用纯逻辑计划/应用/回滚，
 * 以及显式确认弹窗；不自动在启动/复习时改任何用户数据。
 */
import { getBlockAttrs, getBlockMarkdown, setBlockAttrs, sqlQuery, updateBlock } from "@/api/siyuan";
import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import { confirmDialogBool } from "@/libs/dialog";
import { showMessage } from "@/libs/notice";
import {
    applyLegacyExamRepair,
    buildLegacyExamRepairPlan,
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

const STRUCTURED_EXAM_TYPES = new Set(["single", "multiple", "judge", "fill"]);

function normalizeStructuredExamAnswer(examType: string, answerKeys?: string, judgeAnswer?: string | boolean): string {
    const primary = examType === "judge" ? (judgeAnswer ?? answerKeys) : (answerKeys ?? judgeAnswer);
    if (typeof primary === "boolean") return primary ? "对" : "错";
    const raw = String(primary ?? "").trim();
    if (!raw) return "";
    if (examType === "judge") {
        const low = raw.toLowerCase();
        if (["对", "正确", "t", "true", "√", "是", "y", "yes", "1"].includes(low)) return "对";
        if (["错", "错误", "f", "false", "×", "x", "否", "n", "no", "0"].includes(low)) return "错";
        return raw;
    }
    if (examType === "single" || examType === "multiple") {
        const letters = raw.toUpperCase().replace(/[^A-J]/g, "");
        return letters || raw;
    }
    return raw;
}

/**
 * 结构化考试卡载荷准备（external-bridge 通过 hub chunk 服务调用，避免把这段逻辑打进主包）：
 * 保留选项换行与题干，写全 custom-exam-type/answer/analysis；非结构化题型返回 structured=false。
 */
export function prepareStructuredExamCard(input: {
    front?: string;
    examType?: string;
    options?: string[];
    answerKeys?: string;
    judgeAnswer?: string | boolean;
    analysis?: string;
}): { structured: boolean; content: string; extraAttrs: Record<string, string> } {
    const examType = String(input?.examType ?? "").trim().toLowerCase();
    const front = String(input?.front ?? "").trim();
    if (!STRUCTURED_EXAM_TYPES.has(examType)) {
        return { structured: false, content: front, extraAttrs: {} };
    }
    const options = Array.isArray(input?.options)
        ? input.options.map((item) => String(item ?? "").trim()).filter(Boolean)
        : [];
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
    const extraAttrs: Record<string, string> = { "custom-exam-type": examType };
    const answer = normalizeStructuredExamAnswer(examType, input?.answerKeys, input?.judgeAnswer);
    if (answer) extraAttrs["custom-exam-answer"] = answer;
    const analysis = String(input?.analysis ?? "").replace(/[\r\n]+/g, " ").trim();
    if (analysis) extraAttrs["custom-exam-analysis"] = analysis;
    return { structured: true, content: finalContent, extraAttrs };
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

/** 读取考试题库中的结构化题源（custom-exam-id + custom-exam-type）。 */
export async function collectLegacyExamRepairSources(): Promise<ExamQuestionSource[]> {
    const attrRows = await sqlQuery(
        "SELECT block_id, name, value FROM attributes WHERE name IN ('custom-exam-id','custom-exam-type','custom-exam-answer','custom-exam-analysis') LIMIT 4000",
    ).catch(() => [] as Record<string, unknown>[]);
    const attrsByBlock = new Map<string, Record<string, string>>();
    for (const row of attrRows) {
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
    if (candidateIds.length === 0) return [];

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
    return sources;
}

/** 读取疑似旧版考试联动卡（只读，不写任何数据）。 */
export async function collectLegacyExamRepairCandidates(): Promise<FlashcardCandidate[]> {
    const rows = await sqlQuery(
        "SELECT id, markdown, ial FROM blocks WHERE type IN ('p','l','s') AND (markdown LIKE '%见题目解析%' OR (ial LIKE '%custom-exam-card-qid%' AND ial NOT LIKE '%custom-exam-type%') OR (ial LIKE '%custom-exam-qid%' AND ial NOT LIKE '%custom-exam-type%')) LIMIT 500",
    ).catch(() => [] as Record<string, unknown>[]);
    const candidates: FlashcardCandidate[] = [];
    for (const row of rows) {
        const blockId = String(row?.id ?? "").trim();
        if (!blockId) continue;
        const attrs = await getBlockAttrs(blockId).catch(() => parseBlockIalAttrs(String(row?.ial ?? "")));
        let markdown = String(row?.markdown ?? "");
        if (!markdown) markdown = await getBlockMarkdown(blockId).catch(() => "");
        if (!markdown) continue;
        candidates.push({ blockId, markdown, attrs: attrs ?? {} });
    }
    return candidates;
}

export interface LegacyExamRepairPreview {
    plan: LegacyRepairPlan;
    sourceCount: number;
}

/** 显式预览：扫描旧卡 + 考试题源，生成修复计划（不写任何数据）。 */
export async function previewLegacyExamCardRepair(): Promise<LegacyExamRepairPreview> {
    const [candidates, sources] = await Promise.all([
        collectLegacyExamRepairCandidates(),
        collectLegacyExamRepairSources(),
    ]);
    const plan = buildLegacyExamRepairPlan(candidates, sources);
    return { plan, sourceCount: sources.length };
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
            await writePluginJsonFile(plugin.name, LEGACY_EXAM_REPAIR_BACKUP_KEY, backup);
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
    const backup = raw && typeof raw === "object" ? raw as LegacyRepairBackup : null;
    if (!backup || !Array.isArray(backup.entries) || backup.entries.length === 0) return null;
    return await rollbackLegacyExamRepair(backup, repairDeps(plugin));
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
    const [attrs, markdown, sources] = await Promise.all([
        getBlockAttrs(id).catch(() => ({})),
        getBlockMarkdown(id).catch(() => ""),
        collectLegacyExamRepairSources(),
    ]);
    const plan = buildLegacyExamRepairPlan([{ blockId: id, markdown: String(markdown ?? ""), attrs: attrs ?? {} }], sources);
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
    const { plan, sourceCount } = await previewLegacyExamCardRepair();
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
    const sample = plan.items
        .filter((item) => item.status === "repairable")
        .slice(0, 6)
        .map((item) => `· ${item.blockId}（${item.matchBy === "qid" ? "题号匹配" : "题干匹配"} → ${examTypeLabel(item.afterAttrs?.["custom-exam-type"] ?? "")}）`)
        .join("\n");
    const content = [
        `考试题源：${sourceCount} 题`,
        `可修复：${repairable} 张；无法匹配：${unmatched} 张（保留旧版降级卡）；已修复：${alreadyOk} 张`,
        "",
        sample,
        repairable > 6 ? `… 其余 ${repairable - 6} 张` : "",
        "",
        "确认后将先保存修复前备份（含正文与属性），再逐张写入；修复后再次执行本命令会提示撤销上次修复。",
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
