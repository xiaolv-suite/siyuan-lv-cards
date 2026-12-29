import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 12.41 未匹配旧版考试卡「人工确认 / 重同步」宿主。
 *
 * - 列表：复用 previewLegacyExamCardRepair（只读），仅列出 unmatched 旧卡；
 * - 保留：本地标记 legacy-exam-unmatched-kept.json（对象信封；不写笔记；可撤销）；
 * - 修正：选择题库已有题源或手工填写，复用 exam-answer/legacy-exam-repair 校验与 Phase 0 apply；
 * - 备份：独立 legacy-exam-manual-backups.json（不覆盖 12.40/批量 legacy-exam-repair-backup.json）；
 * - 回滚：独立手动备份记录可还原完整 before 属性/正文；旧的批量回滚入口保留。
 */
import { getBlockAttrs, getBlockMarkdown, setBlockAttrs, updateBlock } from "@/api/siyuan";
import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import { confirmDialogBool, simpleDialog } from "@/libs/dialog";
import { mount, unmount } from "svelte";
import LegacyExamManualDialog from "@/ui/legacy-exam-manual-dialog.svelte";
import {
    applyLegacyExamRepair,
    buildLegacyExamRepairPlan,
    isLegacyExamCard,
    rollbackLegacyExamRepair,
    type LegacyRepairBackup,
    type LegacyRepairDeps,
    type LegacyRepairRollbackResult,
} from "@/core/legacy-exam-repair";
import {
    buildLegacyManualExamPlan,
    cleanLegacyManualStem,
    extractLegacyManualOptions,
    legacyManualOldTypeHint,
    legacyManualSourceSummary,
    isValidLegacyManualExpectedBefore,
    matchesLegacyManualBefore,
    normalizeLegacyManualSource,
    summarizeLegacyManualStem,
    validateLegacyManualSourceFields,
    type LegacyManualApplyResult,
    type LegacyManualBatchOutcome,
    type LegacyManualKeepResult,
    type LegacyManualPortalActions,
    type LegacyManualPortalSnapshot,
    type LegacyManualPreviewResult,
    type LegacyManualRepairInput,
    type LegacyManualRepairRequest,
    type LegacyManualRollbackOutcome,
    type LegacyManualSourceSearchResult,
    type LegacyManualUnmatchedItem,
    type LegacyManualExamFields,
} from "@/core/legacy-exam-manual";
import {
    collectLegacyExamRepairSources,
    previewLegacyExamCardRepair,
    repairCurrentLegacyExamCard as legacyRepairCurrentLegacyExamCard,
    repairLegacyExamCardsInteractive as legacyBatchRepairInteractive,
    rollbackLegacyExamCardsInteractive as legacyBatchRollbackInteractive,
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
} from "./legacy-exam-repair-host";

export const LEGACY_EXAM_UNMATCHED_KEEP_KEY = "legacy-exam-unmatched-kept.json";
export const LEGACY_EXAM_MANUAL_BACKUP_KEY = "legacy-exam-manual-backups.json";
const MANUAL_BACKUP_LIMIT = 50;

interface StoredKeepItem {
    blockId: string;
    keptAt: number;
}

interface StoredManualBackupRecord {
    id: string;
    createdAt: number;
    blockIds: string[];
    backup: LegacyRepairBackup;
}

function pluginName(plugin: any): string {
    return String(plugin?.name ?? "").trim();
}

function tx(plugin: any, key: string, fallback: string, params?: Record<string, string | number>): string {
    const raw = plugin?.i18n?.[key];
    let text = typeof raw === "string" && raw ? raw : fallback;
    if (params) for (const [name, value] of Object.entries(params)) text = text.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(value));
    return text;
}

function normalizeBlockId(raw: unknown): string {
    return String(raw ?? "").trim();
}

async function readKeepItems(plugin: any): Promise<StoredKeepItem[]> {
    const raw = await readPluginJsonFile(pluginName(plugin), LEGACY_EXAM_UNMATCHED_KEEP_KEY).catch(() => null) as any;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) return [];
    return raw.items
        .filter((item: any) => item && typeof item === "object" && typeof item.blockId === "string" && item.blockId.trim())
        .map((item: any) => ({ blockId: item.blockId.trim(), keptAt: Number.isFinite(Number(item.keptAt)) ? Number(item.keptAt) : 0 }));
}

async function writeKeepItems(plugin: any, items: StoredKeepItem[]): Promise<void> {
    await writePluginJsonFile(pluginName(plugin), LEGACY_EXAM_UNMATCHED_KEEP_KEY, { schema: 1, items });
}

async function readManualBackupRecords(plugin: any): Promise<StoredManualBackupRecord[]> {
    const raw = await readPluginJsonFile(pluginName(plugin), LEGACY_EXAM_MANUAL_BACKUP_KEY).catch(() => null) as any;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) return [];
    return raw.items.filter((item: any) => item && typeof item === "object" && item.backup && Array.isArray(item.backup.entries));
}

async function writeManualBackupRecords(plugin: any, items: StoredManualBackupRecord[]): Promise<void> {
    await writePluginJsonFile(pluginName(plugin), LEGACY_EXAM_MANUAL_BACKUP_KEY, { schema: 1, items: items.slice(0, MANUAL_BACKUP_LIMIT) });
}

async function batchBackupCount(plugin: any): Promise<number> {
    const raw = await readPluginJsonFile(pluginName(plugin), LEGACY_EXAM_REPAIR_BACKUP_KEY).catch(() => null) as any;
    return raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.entries) ? raw.entries.length : 0;
}

async function readCurrentBlock(blockId: string): Promise<{ markdown: string; attrs: Record<string, string> } | null> {
    const [attrs, markdown] = await Promise.all([
        getBlockAttrs(blockId).catch(() => ({})),
        getBlockMarkdown(blockId).catch(() => ""),
    ]);
    const attrsMap = { ...(attrs ?? {}) };
    const text = String(markdown ?? "");
    if (!text && Object.keys(attrsMap).length === 0) return null;
    return { markdown: text, attrs: attrsMap };
}

function manualDeps(saveBackup: (backup: LegacyRepairBackup) => Promise<void>): LegacyRepairDeps {
    return {
        getBlock: async (blockId: string) => await readCurrentBlock(blockId),
        updateMarkdown: async (blockId: string, markdown: string) => {
            await updateBlock("markdown", markdown, blockId);
        },
        setAttrs: async (blockId: string, attrs: Record<string, string | null>) => {
            await setBlockAttrs(blockId, attrs);
        },
        saveBackup,
    };
}

export async function saveLegacyManualBackup(plugin: any, backup: LegacyRepairBackup): Promise<StoredManualBackupRecord> {
    const records = await readManualBackupRecords(plugin);
    const record: StoredManualBackupRecord = {
        id: `manual-${backup.createdAt}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: backup.createdAt,
        blockIds: backup.entries.map((entry) => entry.blockId),
        backup,
    };
    await writeManualBackupRecords(plugin, [record, ...records.filter((item) => item.id !== record.id)]);
    return record;
}

/** 只读扫描：未匹配旧卡列表 + 保留标记 + 手动/批量备份计数。 */
export async function scanLegacyExamManualPortal(plugin: any): Promise<LegacyManualPortalSnapshot> {
    const [preview, keepItems, manualRecords, batchCount] = await Promise.all([
        previewLegacyExamCardRepair(),
        readKeepItems(plugin),
        readManualBackupRecords(plugin),
        batchBackupCount(plugin),
    ]);
    const kept = new Map(keepItems.map((item) => [item.blockId, item.keptAt]));
    const items: LegacyManualUnmatchedItem[] = preview.plan.items
        .filter((item) => item.status === "unmatched")
        .map((item) => {
            const attrs = item.beforeAttrs ?? {};
            const markdown = String(item.beforeMarkdown ?? "");
            return {
                blockId: item.blockId,
                qid: String(item.qid || attrs["custom-exam-card-qid"] || attrs["custom-exam-qid"] || "").trim(),
                stem: summarizeLegacyManualStem(markdown),
                fullStem: cleanLegacyManualStem(markdown),
                optionsPrefill: extractLegacyManualOptions(markdown),
                oldTypeHint: legacyManualOldTypeHint(attrs, markdown),
                reason: item.reason || "未在考试题库中找到同题号或同题干的题目，保留为旧版降级卡",
                kept: kept.has(item.blockId),
                keptAt: kept.get(item.blockId),
            };
        });
    const latest = manualRecords[0];
    return {
        generatedAt: Date.now(),
        summary: preview.plan.summary,
        sourceCount: preview.sourceCount,
        warnings: preview.warnings ?? [],
        items,
        keptCount: items.filter((item) => item.kept).length,
        manualBackupCount: manualRecords.length,
        batchBackupCount: batchCount,
        lastManualBackup: latest ? { id: latest.id, createdAt: latest.createdAt, blockIds: latest.blockIds } : undefined,
    };
}

/** 本地保留标记：仅写插件私有 JSON，不写笔记；可撤销（kept=false）。 */
export async function setLegacyUnmatchedKept(plugin: any, blockId: string, kept: boolean): Promise<LegacyManualKeepResult> {
    const id = normalizeBlockId(blockId);
    if (!id) return { ok: false, error: "missing-block-id" };
    try {
        const current = await readKeepItems(plugin);
        const remaining = current.filter((item) => item.blockId !== id);
        const next = kept ? [{ blockId: id, keptAt: Date.now() }, ...remaining] : remaining;
        await writeKeepItems(plugin, next);
        return { ok: true, kept: Boolean(kept), keptCount: next.length };
    } catch {
        return { ok: false, error: "save-failed" };
    }
}

/** 搜索已有考试题源（按 qid / 题干；只读）。 */
export async function searchLegacyExamManualSources(_plugin: any, query = ""): Promise<LegacyManualSourceSearchResult> {
    try {
        const collected = await collectLegacyExamRepairSources();
        const q = String(query ?? "").trim().toLowerCase();
        const matched = collected.sources.filter((source) => {
            if (!q) return true;
            return source.qid.toLowerCase().includes(q) || source.stem.toLowerCase().includes(q);
        });
        const limit = 30;
        return {
            ok: true,
            total: matched.length,
            sources: matched.slice(0, limit).map(legacyManualSourceSummary),
            truncated: Boolean(collected.truncated || matched.length > limit),
        };
    } catch {
        return { ok: false, total: 0, sources: [], truncated: false, error: "source-search-failed" };
    }
}

async function buildManualPreviewForCurrent(
    input: LegacyManualRepairRequest,
    blockId: string,
    current: { markdown: string; attrs: Record<string, string> },
): Promise<LegacyManualPreviewResult> {
    if (!isLegacyExamCard(current.attrs, current.markdown)) return { ok: false, error: "not-legacy-exam-card" };
    let source = null;
    if (input.mode === "source") {
        const sourceBlockId = normalizeBlockId(input.sourceBlockId);
        if (!sourceBlockId) return { ok: false, error: "source-required" };
        const collected = await collectLegacyExamRepairSources();
        const found = collected.sources.find((item) => String(item.blockId ?? "") === sourceBlockId);
        if (!found) return { ok: false, error: "source-not-found" };
        const normalized = normalizeLegacyManualSource(found);
        if (!normalized.ok || !normalized.source) return { ok: false, error: normalized.error || "invalid-source" };
        source = normalized.source;
    } else if (input.mode === "manual") {
        const fields: LegacyManualExamFields = input.manual ?? {};
        const validated = validateLegacyManualSourceFields(fields);
        if (!validated.ok || !validated.source) return { ok: false, error: validated.error || "invalid-source" };
        source = validated.source;
    } else {
        return { ok: false, error: "invalid-mode" };
    }
    const built = buildLegacyManualExamPlan({ candidate: { blockId, markdown: current.markdown, attrs: current.attrs }, source });
    if ("error" in built) return { ok: false, error: built.error };
    if (built.item.status === "already-ok") return { ok: false, error: "already-repaired" };
    return { ok: true, item: built.item, plan: built.plan, source: legacyManualSourceSummary(source) };
}

/** 单卡预检（只读）：校验卡仍为旧卡、题源/手工字段合法、生成 before/after。 */
export async function previewLegacyExamManualRepair(_plugin: any, input: LegacyManualRepairRequest): Promise<LegacyManualPreviewResult> {
    const blockId = normalizeBlockId(input?.blockId);
    if (!blockId) return { ok: false, error: "missing-block-id" };
    const current = await readCurrentBlock(blockId);
    if (!current) return { ok: false, error: "missing-block" };
    return await buildManualPreviewForCurrent(input, blockId, current);
}

/** 单卡应用：必须提交有效预检快照→写前比对→独立备份→Phase 0 apply（完整 merged attrs + 写后回读）→清保留标记。 */
export async function applyLegacyExamManualRepair(plugin: any, input: LegacyManualRepairInput): Promise<LegacyManualApplyResult> {
    const blockId = normalizeBlockId(input?.blockId);
    if (!blockId) return { ok: false, applied: false, error: "missing-block-id" };
    if (!isValidLegacyManualExpectedBefore(input?.expectedBefore)) {
        return { ok: false, applied: false, error: "snapshot-required" };
    }
    const current = await readCurrentBlock(blockId);
    if (!current) return { ok: false, applied: false, error: "missing-block" };
    if (!matchesLegacyManualBefore(current, input.expectedBefore)) {
        return {
            ok: false,
            applied: false,
            error: "conflict",
            conflicts: [{ blockId, reason: "卡片在预检后已被修改，未覆盖" }],
        };
    }
    const preview = await buildManualPreviewForCurrent(input, blockId, current);
    if (!preview.ok || !preview.plan || !preview.item) return { ok: false, applied: false, error: preview.error || "preview-failed" };
    let backupId = "";
    try {
        const result = await applyLegacyExamRepair(
            preview.plan,
            manualDeps(async (backup) => {
                const record = await saveLegacyManualBackup(plugin, backup);
                backupId = record.id;
            }),
        );
        const applied = result.appliedBlockIds.includes(blockId);
        if (applied) {
            try {
                const keep = await readKeepItems(plugin);
                if (keep.some((item) => item.blockId === blockId)) {
                    await writeKeepItems(plugin, keep.filter((item) => item.blockId !== blockId));
                }
            } catch { /* 保留标记清理失败不影响已成功写入 */ }
            return { ok: true, applied: true, item: preview.item, backupId };
        }
        if (result.conflicts.length > 0) return { ok: false, applied: false, error: "conflict", conflicts: result.conflicts };
        return { ok: false, applied: false, error: "apply-failed", failed: result.failed };
    } catch (error) {
        return { ok: false, applied: false, error: "apply-failed", failed: [{ blockId, message: sanitizeLvUserError(error) }] };
    }
}

/** 回滚最近一次/指定 id 的手动修复（独立备份；不动旧批量备份）。 */
export async function rollbackLegacyExamManualRepair(plugin: any, recordId?: string): Promise<LegacyManualRollbackOutcome> {
    const records = await readManualBackupRecords(plugin);
    const index = recordId ? records.findIndex((item) => item.id === recordId) : 0;
    if (index < 0 || !records[index]) return { ok: false, error: "no-manual-backup" };
    const record = records[index];
    try {
        const result: LegacyRepairRollbackResult = await rollbackLegacyExamRepair(record.backup, manualDeps(async () => {}));
        const clean = result.failed.length === 0 && result.conflicts.length === 0 && result.restoredBlockIds.length > 0;
        let remaining = records.length;
        if (clean) {
            const next = records.filter((_, i) => i !== index);
            try {
                await writeManualBackupRecords(plugin, next);
                remaining = next.length;
            } catch {
                return {
                    ok: false,
                    error: "rollback-backup-cleanup-failed",
                    result,
                    remaining: records.length,
                    removed: false,
                };
            }
        }
        return clean
            ? { ok: true, result, remaining, removed: true }
            : {
                ok: false,
                error: result.failed.length > 0 ? "rollback-failed" : "rollback-conflict",
                result,
                remaining,
                removed: false,
            };
    } catch (error) {
        return { ok: false, error: sanitizeLvUserError(error) };
    }
}

/** 复习页单卡入口包装：可自动匹配的仍走原流程；未匹配则直接打开人工确认面板。 */
export async function repairCurrentLegacyExamCardWithManualEntry(plugin: any, blockId: string): Promise<{ ok: boolean; applied: boolean; message?: string }> {
    const id = normalizeBlockId(blockId);
    if (!id) return { ok: false, applied: false, message: "缺少卡片块 ID" };
    const [attrs, markdown, sourceResult] = await Promise.all([
        getBlockAttrs(id).catch(() => ({})),
        getBlockMarkdown(id).catch(() => ""),
        collectLegacyExamRepairSources(),
    ]);
    const plan = buildLegacyExamRepairPlan([{ blockId: id, markdown: String(markdown ?? ""), attrs: attrs ?? {} }], sourceResult.sources);
    const item = plan.items[0];
    if (item?.status === "unmatched") {
        const portal = await openLegacyExamManualPortal(plugin, { focusBlockId: id });
        const applied = portal.appliedIds.includes(id);
        return {
            ok: true,
            applied,
            message: applied ? tx(plugin, "legacyExamRepairApplied", "已修复为交互题型卡（已保存修复前备份，可撤销）") : "",
        };
    }
    return await legacyRepairCurrentLegacyExamCard(plugin, id);
}

/** 命令入口：打开「未匹配旧卡人工确认 / 重同步」面板（保留原批量修复按钮）。 */
export async function openLegacyExamManualPortal(
    plugin: any,
    options: { focusBlockId?: string } = {},
): Promise<{ closed: boolean; appliedIds: string[]; applied: boolean }> {
    if (typeof document === "undefined") return { closed: true, appliedIds: [], applied: false };
    const holder = document.createElement("div");
    holder.className = "lv-legacy-manual-host";
    let app: any = null;
    let dialogHandle: { close: () => void } | null = null;
    let finished = false;
    const appliedIds: string[] = [];
    let resolveDone!: (value: { closed: boolean; appliedIds: string[]; applied: boolean }) => void;
    const done = new Promise<{ closed: boolean; appliedIds: string[]; applied: boolean }>((resolve) => { resolveDone = resolve; });
    const finish = () => {
        if (finished) return;
        finished = true;
        try { if (app) { const current = app; app = null; void unmount(current); } } catch { /* 卸载失败不阻断关闭 */ }
        resolveDone({ closed: true, appliedIds: [...appliedIds], applied: appliedIds.length > 0 });
    };
    const actions: LegacyManualPortalActions = {
        scan: () => scanLegacyExamManualPortal(plugin),
        toggleKeep: (blockId, kept) => setLegacyUnmatchedKept(plugin, blockId, kept),
        searchSources: (query) => searchLegacyExamManualSources(plugin, query),
        preview: (input) => previewLegacyExamManualRepair(plugin, input),
        apply: async (input) => {
            const result = await applyLegacyExamManualRepair(plugin, input);
            if (result.applied) {
                const id = normalizeBlockId(input.blockId);
                if (id && !appliedIds.includes(id)) appliedIds.push(id);
            }
            return result;
        },
        rollbackManual: async () => {
            const records = await readManualBackupRecords(plugin);
            if (records.length === 0) return { ok: false, error: "no-manual-backup", remaining: 0 };
            const confirmed = await confirmDialogBool({
                title: tx(plugin, "legacyManualRollbackManualTitle", "撤销上次手动修正"),
                content: tx(plugin, "legacyManualRollbackManualConfirm", "将按独立手动备份恢复最近一次手动修正的旧卡正文与完整原属性（修复后新增编辑会自动跳过）。当前手动备份 ${n} 份。", { n: records.length }),
                width: "520px",
            });
            if (!confirmed) return { ok: false, cancelled: true, remaining: records.length };
            return await rollbackLegacyExamManualRepair(plugin);
        },
        rollbackBatch: async () => {
            const result = await legacyBatchRollbackInteractive(plugin);
            return result
                ? { ok: true, result, removed: true, remaining: await batchBackupCount(plugin) }
                : { ok: false, cancelled: true, remaining: await batchBackupCount(plugin) };
        },
        batchRepair: async () => {
            const result = await legacyBatchRepairInteractive(plugin);
            return { ok: true, cancelled: !result, applied: result?.appliedBlockIds?.length ?? 0 } as LegacyManualBatchOutcome;
        },
        close: () => dialogHandle?.close(),
    };
    try {
        dialogHandle = simpleDialog({
            title: tx(plugin, "legacyManualTitle", "旧版考试卡人工确认与重同步"),
            ele: holder,
            width: "min(960px, 96vw)",
            callback: finish,
        });
        app = mount(LegacyExamManualDialog, {
            target: holder,
            props: {
                i18n: plugin?.i18n ?? {},
                focusBlockId: String(options.focusBlockId ?? ""),
                actions,
            },
        });
    } catch (error) {
        try { dialogHandle?.close(); } catch { /* ignore */ }
        finish();
        throw error;
    }
    return await done;
}
