/**
 * WO-08 ④ 原位坏卡 Diff 重写：复用 `maintenance-repair` 的「预览 → 确认 → 事务写入 → 回滚」链。
 *
 * 三条边界（频道红线「数据零污染」）：
 *  1) **不改用户原文 Markdown**：目标若来自用户笔记（`user-note`），直接拒绝，并给出
 *     「另存为新卡 / 手动在原文修改」的替代路径。只有插件自己创建的 AI 卡块
 *     （`plugin-created-block`）才允许原位改写；
 *  2) 插件一等公民卡型（attr-qa 等）的改写**只写卡源 pluginData**（`plugin-card-source`），
 *     不碰块内容与块属性；
 *  3) 任何写入都必须先出 diff 给用户确认；写回失败由既有补偿事务回滚，且保留
 *     `BatchRepairTransaction` 供事后一键撤销（`rollbackBadCardRepair`）。
 *
 * 本模块不 import siyuan：读块 / 写块 / 写卡源全部注入，node 可单测。
 */

import {
    applyBatchRepair,
    confirmBatchRepair,
    previewBatchRepair,
    rollbackBatchRepair,
    type BatchRepairApplyResult,
    type BatchRepairPreview,
    type BatchRepairStorage,
    type BatchRepairTransaction,
    type MaintenanceRepairCard,
} from "../../maintenance-repair";

/** 改写落点：决定允许写什么 */
export type RepairWriteTarget = "plugin-created-block" | "user-note" | "plugin-card-source";

export class RepairPolicyError extends Error {
    public readonly code: "user-markdown-forbidden" | "target-missing" | "no-change" | "invalid-source-data";

    constructor(code: RepairPolicyError["code"], message: string) {
        super(message);
        this.name = "RepairPolicyError";
        this.code = code;
    }
}

export interface BadCardTarget {
    blockID: string;
    /** 当前卡面内容（Markdown）；`plugin-card-source` 时可为空 */
    markdown: string;
    attrs?: Record<string, string>;
    target: RepairWriteTarget;
    sourceID?: string;
    /** 仅 `plugin-card-source` 使用 */
    pluginData?: Record<string, unknown>;
}

export interface BadCardRewriteSuggestion {
    blockID: string;
    afterMarkdown: string;
    reason?: string;
    /** 生成改写时看到的原文；与当前不一致则整批拒绝（防覆盖用户/他人刚做的修改） */
    expectedMarkdown?: string;
}

export interface BadCardDiffLine {
    kind: "same" | "add" | "del";
    text: string;
}

export interface BadCardDiff {
    blockID: string;
    before: string;
    after: string;
    lines: BadCardDiffLine[];
    reason?: string;
    /** 折叠显示的省略标记（超长 diff 只展示上下文） */
    truncated?: boolean;
}

export interface BadCardRepairPlan {
    policy: RepairWriteTarget;
    /** 既有维护链的预览（提交/回滚都基于它） */
    preview: BatchRepairPreview;
    diffs: BadCardDiff[];
    canApply: boolean;
    /** 给用户看的一句话结论（含拦截原因） */
    message: string;
}

/**
 * 逐行 diff（LCS）。只用于展示与确认，不参与写入；超长内容截断以避免 UI 卡死。
 */
export function diffMarkdownLines(before: string, after: string, opts: { maxLines?: number } = {}): { lines: BadCardDiffLine[]; truncated: boolean } {
    const maxLines = Math.max(20, opts.maxLines ?? 400);
    const beforeLines = String(before ?? "").replace(/\r\n/g, "\n").split("\n");
    const afterLines = String(after ?? "").replace(/\r\n/g, "\n").split("\n");
    const n = beforeLines.length;
    const m = afterLines.length;
    // 超长直接给「整段替换」，避免 O(n*m) 在异常输入上爆炸
    if (n * m > 250_000) {
        return {
            lines: [
                ...beforeLines.slice(0, maxLines).map(text => ({ kind: "del" as const, text })),
                ...afterLines.slice(0, maxLines).map(text => ({ kind: "add" as const, text })),
            ],
            truncated: true,
        };
    }
    const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            lcs[i][j] = beforeLines[i] === afterLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    const lines: BadCardDiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (beforeLines[i] === afterLines[j]) {
            lines.push({ kind: "same", text: beforeLines[i] });
            i += 1;
            j += 1;
        } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
            lines.push({ kind: "del", text: beforeLines[i] });
            i += 1;
        } else {
            lines.push({ kind: "add", text: afterLines[j] });
            j += 1;
        }
        if (lines.length > maxLines) {
            return { lines: lines.slice(0, maxLines), truncated: true };
        }
    }
    while (i < n) lines.push({ kind: "del", text: beforeLines[i++] });
    while (j < m) lines.push({ kind: "add", text: afterLines[j++] });
    if (lines.length > maxLines) return { lines: lines.slice(0, maxLines), truncated: true };
    return { lines, truncated: false };
}

function toRepairCard(target: BadCardTarget): MaintenanceRepairCard {
    return {
        blockID: String(target.blockID ?? "").trim(),
        markdown: String(target.markdown ?? ""),
        ...(target.attrs ? { attrs: { ...target.attrs } } : {}),
        exists: true,
        // 已有合法卡源证明遮挡数据可用；不改遮挡结构，避免把「坏卡改写」扩大成遮挡编辑
        occlusionValid: true,
    };
}

/**
 * 生成原位改写预览。
 * - `user-note` 目标直接抛 `RepairPolicyError`（不是静默跳过：用户必须知道为什么不行）；
 * - 目标缺失 / 无实际改动 / 结构门禁不过 → `preview.ok=false`，`canApply=false`；
 * - 只有全部候选都合法时 `canApply=true`（沿用维护链的 all-or-nothing 语义）。
 */
export function planBadCardRepair(
    targets: readonly BadCardTarget[],
    suggestions: readonly BadCardRewriteSuggestion[],
    now: number = Date.now(),
): BadCardRepairPlan {
    const targetMap = new Map(targets.map(target => [String(target.blockID ?? "").trim(), target]));
    const blocked = targets.find(target => target.target === "user-note");
    if (blocked) {
        throw new RepairPolicyError(
            "user-markdown-forbidden",
            `「${blocked.blockID}」来自用户笔记原文：按数据零污染红线不能原地改写，请改用「另存为新卡」或在原文中手动修改。`,
        );
    }
    if (targets.some(target => target.target === "plugin-card-source")) {
        throw new RepairPolicyError("invalid-source-data", "插件卡源改写请走 planCardSourceRewrite（只写 pluginData，不走 Markdown 事务）。");
    }
    const cards: MaintenanceRepairCard[] = [];
    for (const target of targets) {
        cards.push(toRepairCard(target));
    }
    for (const suggestion of suggestions) {
        const target = targetMap.get(String(suggestion.blockID ?? "").trim());
        if (!target) throw new RepairPolicyError("target-missing", `改写建议指向不存在的卡片：${suggestion.blockID}`);
    }
    const preview = previewBatchRepair(
        cards,
        suggestions.map(suggestion => ({
            blockID: suggestion.blockID,
            afterMarkdown: suggestion.afterMarkdown,
            ...(suggestion.reason ? { reason: suggestion.reason } : {}),
            ...(suggestion.expectedMarkdown !== undefined ? { expectedMarkdown: suggestion.expectedMarkdown } : {}),
        })),
        now,
    );
    const diffs: BadCardDiff[] = preview.diffs
        .filter(diff => diff.action === "update")
        .map(diff => {
            const result = diffMarkdownLines(diff.beforeMarkdown ?? "", diff.afterMarkdown ?? "");
            return {
                blockID: diff.blockID,
                before: diff.beforeMarkdown ?? "",
                after: diff.afterMarkdown ?? "",
                lines: result.lines,
                ...(diff.reason ? { reason: diff.reason } : {}),
                ...(result.truncated ? { truncated: true } : {}),
            };
        });
    const rejected = preview.diffs.filter(diff => diff.action === "rejected");
    const message = preview.ok
        ? `将改写 ${preview.summary.update} 张卡，${preview.summary.unchanged} 张无变化；确认后写回。`
        : `改写预览未通过：${[...preview.errors, ...rejected.flatMap(diff => diff.errors ?? [])].slice(0, 3).join("；")}`;
    return {
        policy: "plugin-created-block",
        preview,
        diffs,
        canApply: preview.ok && preview.summary.update > 0,
        message,
    };
}

/** 用户确认后生成可写事务；预览不合法或 token 不匹配时抛错（沿用维护链语义） */
export function confirmBadCardRepair(plan: BadCardRepairPlan, acknowledged: boolean, now = Date.now()): BatchRepairTransaction {
    if (!plan.canApply) throw new RepairPolicyError("no-change", plan.message);
    if (!acknowledged) throw new RepairPolicyError("no-change", "需要用户明确确认后才能写回。");
    return confirmBatchRepair(plan.preview, { previewID: plan.preview.previewID, acknowledged: true }, now);
}

/** 块写入适配器（宿主注入真实 getBlockMarkdown/setBlockMarkdown） */
export function createBlockRepairStorage(io: {
    readMarkdown: (blockID: string) => Promise<string | null>;
    writeMarkdown: (blockID: string, markdown: string) => Promise<void>;
    restoreMarkdown?: (blockID: string, markdown: string) => Promise<void>;
    logError?: (message: string) => void;
}): BatchRepairStorage {
    return {
        readCard: async (blockID: string) => {
            const markdown = await io.readMarkdown(blockID);
            return markdown === null || markdown === undefined ? null : { blockID, markdown };
        },
        writeMarkdown: (blockID, markdown) => io.writeMarkdown(blockID, markdown),
        ...(io.restoreMarkdown ? { restoreMarkdown: (blockID: string, markdown: string) => io.restoreMarkdown!(blockID, markdown) } : {}),
        ...(io.logError ? { logError: io.logError } : {}),
    };
}

/** 写回；失败时维护链内部已逆序补偿回滚（异常向上抛，UI 必须显示失败而不是假成功） */
export async function applyBadCardRepair(
    transaction: BatchRepairTransaction,
    storage: BatchRepairStorage,
    now = Date.now(),
): Promise<BatchRepairApplyResult> {
    return applyBatchRepair(transaction, storage, now);
}

/** 一键撤销（按快照恢复；要求卡面仍是修复后的内容，避免覆盖用户新编辑） */
export async function rollbackBadCardRepair(
    transaction: BatchRepairTransaction,
    storage: BatchRepairStorage,
    now = Date.now(),
): Promise<BatchRepairApplyResult> {
    return rollbackBatchRepair(transaction, storage, now);
}

// ---------------------------------------------------------------------------
// 插件卡源（plugin:*）改写：只写 pluginData，绝不碰用户 Markdown
// ---------------------------------------------------------------------------

export interface CardSourceRewritePlan {
    policy: "plugin-card-source";
    sourceID: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    fields: { key: string; before: string; after: string }[];
    diff: BadCardDiff;
    canApply: boolean;
    message: string;
}

/** pluginData 白名单：只允许改「卡片内容」相关字段，卡型/命名空间/模板由内核与注册契约持有 */
const SOURCE_DATA_EDITABLE_KEYS = ["question", "answer", "hint", "subtype", "bidi", "title", "items", "stem", "options", "analysis", "judgeAnswer", "answerKeys", "textFallback"] as const;

const PLUGIN_DATA_MAX_BYTES = 1024 * 1024;

function byteSize(value: unknown): number {
    try {
        return new TextEncoder().encode(JSON.stringify(value ?? null)).length;
    } catch {
        return Infinity;
    }
}

/**
 * 卡源改写预览：字段级 diff；`textFallback` 必须非空（3.9 硬约束），体积 ≤1 MiB。
 */
export function planCardSourceRewrite(input: {
    sourceID: string;
    pluginData: Record<string, unknown>;
    patch: Record<string, unknown>;
}): CardSourceRewritePlan {
    const sourceID = String(input.sourceID ?? "").trim();
    if (!sourceID) throw new RepairPolicyError("target-missing", "缺少卡源 ID，无法改写插件卡。");
    const allowed = new Set<string>(SOURCE_DATA_EDITABLE_KEYS);
    const before = { ...(input.pluginData ?? {}) };
    const after = { ...before };
    const fields: CardSourceRewritePlan["fields"] = [];
    for (const [key, value] of Object.entries(input.patch ?? {})) {
        if (!allowed.has(key)) continue; // 白名单外（命名空间/模板/卡型）一律忽略
        const prev = before[key];
        if (JSON.stringify(prev) === JSON.stringify(value)) continue;
        after[key] = value;
        fields.push({ key, before: prev === undefined ? "" : String(typeof prev === "object" ? JSON.stringify(prev) : prev), after: String(typeof value === "object" ? JSON.stringify(value) : value) });
    }
    if (typeof after.textFallback === "string" && !after.textFallback.trim()) {
        throw new RepairPolicyError("invalid-source-data", "textFallback 不能为空（3.9 原生卡源硬约束）。");
    }
    if (byteSize(after) > PLUGIN_DATA_MAX_BYTES) {
        throw new RepairPolicyError("invalid-source-data", `卡源数据超过 1 MiB 上限（当前 ${Math.round(byteSize(after) / 1024)} KiB）。`);
    }
    const diff = diffMarkdownLines(JSON.stringify(before, null, 2), JSON.stringify(after, null, 2));
    const message = fields.length > 0 ? `将改写卡源 ${fields.length} 个字段（只写卡源，不改笔记原文）。` : "没有可写入的字段变化。";
    return {
        policy: "plugin-card-source",
        sourceID,
        before,
        after,
        fields,
        diff: { blockID: sourceID, before: JSON.stringify(before, null, 2), after: JSON.stringify(after, null, 2), lines: diff.lines, ...(diff.truncated ? { truncated: true } : {}) },
        canApply: fields.length > 0,
        message,
    };
}

export interface CardSourceWriteIO {
    writePluginData: (sourceID: string, pluginData: Record<string, unknown>) => Promise<void>;
}

/** 写回卡源；失败抛出，调用方可原样重试（幂等：同内容再写一遍结果一致） */
export async function applyCardSourceRewrite(plan: CardSourceRewritePlan, io: CardSourceWriteIO): Promise<void> {
    if (!plan.canApply) throw new RepairPolicyError("no-change", plan.message);
    await io.writePluginData(plan.sourceID, plan.after);
}

/** 撤销卡源改写：把 before 原样写回（同样只动 pluginData） */
export async function rollbackCardSourceRewrite(plan: CardSourceRewritePlan, io: CardSourceWriteIO): Promise<void> {
    await io.writePluginData(plan.sourceID, plan.before);
}
