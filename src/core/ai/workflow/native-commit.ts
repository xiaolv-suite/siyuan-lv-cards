/**
 * WO-08 ①③④ 卡型草稿 → 3.9 原生卡源的入库编排（纯编排 + 注入 IO，node 可单测）。
 *
 * 分工：
 *  - `card-type-router` 决定「这条内容该做成哪种卡」并给出块 Markdown / 原生模式；
 *  - 本模块负责「落块 → 建原生卡源 → 入组 → 失败回滚」，且**幂等**：
 *    每张卡的首行带 `<!-- lv-ai:<jobId>:<key> -->` 标记，续跑时先按标记找回已建块，
 *    已有卡源直接跳过——同一内容绝不重复建卡；
 *  - 真正的内核请求由调用方注入（复用 WO-07 的 `createBasicSource` / `createAdvancedSource` /
 *    `createPluginCardSource` 与既有 `enrollCardsDualTrack`），本模块不 import siyuan。
 *
 * 边界：不改用户原文 Markdown——只在自己新建的块上落内容，或只写插件卡源 pluginData。
 */

import type { RoutedCardDraft } from "./card-type-router";
import { fnv1a } from "./provenance";

export interface CommitCreateResult {
    sourceID: string;
    cardIDs: string[];
}

/** 入库所需的宿主能力（向导用真实 API 装配，测试用假实现） */
export interface NativeCommitIO {
    /** 取（或新建）落块文档；同一作业必须复用同一文档 */
    ensureDoc: () => Promise<string>;
    /** 追加一个块并返回块 ID */
    appendBlock: (markdown: string, parentID: string) => Promise<string>;
    /** 写块属性（attr-qa 的问答属性、作业标记等） */
    setBlockAttrs?: (blockID: string, attrs: Record<string, string>) => Promise<void>;
    /** 按 HTML 注释标记找回已建块（续跑幂等） */
    findBlockByMarker?: (marker: string, docID: string) => Promise<string>;
    /** 该批块是否已有原生卡源（有则跳过建源，避免重复卡） */
    hasCardSource?: (blockIDs: readonly string[]) => Promise<boolean>;
    createBasic: (input: { sourceID: string; blockIDs: string[]; direction: "forward" | "reverse" | "bidirectional" }) => Promise<CommitCreateResult>;
    createAdvanced: (input: {
        sourceID: string;
        blockIDs: string[];
        mode: string;
        correctOptionIndexes?: number[];
    }) => Promise<CommitCreateResult>;
    createPlugin: (input: {
        typeName: "attr-qa" | "exam-quiz" | "sequence";
        blockIDs: string[];
        reviewSetIDs: string[];
        pluginData: Record<string, unknown>;
    }) => Promise<CommitCreateResult>;
    /** 把已建卡加入目标卡组（原生卡型创建不直接入组时必须补这一步） */
    enrollCards: (cardIDs: readonly string[], deckID: string) => Promise<void>;
    /**
     * 问答/超级块走既有双轨入组网关（内部自带「已存在卡源复用」语义）。
     * 不注入时退回 createBasic + enrollCards。
     */
    enrollQuick?: (blockIDs: readonly string[], deckID: string) => Promise<void>;
    /** 回滚：删除本次新建的卡源（入组失败时不得留下「有源无组」半成品） */
    removeSource?: (sourceID: string) => Promise<void>;
    /** 回滚：删除本次新建的块（建源失败时不得留下孤儿块） */
    removeBlock?: (blockID: string) => Promise<void>;
    /** 记录来源指纹（既有防篡改机制；不注入则跳过） */
    rememberFingerprint?: (blockID: string, docID: string) => Promise<void>;
}

export interface CommitOptions {
    jobId: string;
    deckID: string;
    /** 卡片内容键白名单：只入库这些（分块续跑时传入本块新键） */
    onlyKeys?: readonly string[];
    /** 已有块的卡键（本会话前面已建成功），跳过建源 */
    skipKeys?: readonly string[];
    signal?: AbortSignal;
    now?: () => number;
    onCard?: (index: number, result: { draft: RoutedCardDraft; blockIDs: string[]; cardIDs: string[]; sourceIDs: string[]; skipped: boolean }) => void;
}

export interface CommitOutcome {
    docID: string;
    created: { key: string; type: string; blockIDs: string[]; cardIDs: string[]; sourceIDs: string[] }[];
    /** 因已建过而跳过的卡（幂等命中） */
    skipped: { key: string; type: string; reason: string; blockIDs: string[] }[];
    failed: { key: string; type: string; error: string; blockIDs: string[] }[];
    /** 本批实际产出且可入账的卡键（未失败） */
    cardKeys: string[];
}

/** 卡片标记：只含作业 ID 与内容键，不含任何材料明文 */
export function buildRoutedCardMarker(jobId: string, key: string): string {
    const safeJob = String(jobId ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24) || "job";
    return `<!-- lv-ai:${safeJob}:${key} -->`;
}

/** 每张卡首个块的首行需要 marker（SQL LIKE 从块 markdown 里找它） */
export function withMarker(markdown: string, marker: string): string {
    const text = String(markdown ?? "");
    if (!marker) return text;
    return text.startsWith(marker) ? text : `${marker}\n${text}`;
}

/** 原生卡源 ID：按作业+内容键确定性生成，重试同一张卡不会漂移成两个源 */
export function routedSourceID(jobId: string, key: string): string {
    return `lvai-${fnv1a(`${jobId}|${key}`)}`;
}

function attrQaAttrs(draft: RoutedCardDraft): Record<string, string> {
    const data = draft.pluginData ?? {};
    return {
        "custom-lv-question": String(data.question ?? draft.question ?? ""),
        "custom-lv-answer": String(data.answer ?? draft.answer ?? ""),
        ...(data.hint ? { "custom-lv-hint": String(data.hint) } : {}),
        ...(data.subtype ? { "custom-lv-attr-subtype": String(data.subtype) } : {}),
        "custom-lv-card-type": "attr-qa",
    };
}

/**
 * 逐卡入库：落块 → 建原生卡源 → 入组。
 * 单卡失败只回滚该卡并记入 `failed`，不中断整批；取消时立即停手（已完成的卡保留）。
 */
export async function commitRoutedCards(
    drafts: readonly RoutedCardDraft[],
    io: NativeCommitIO,
    options: CommitOptions,
): Promise<CommitOutcome> {
    const docID = await io.ensureDoc();
    const only = options.onlyKeys ? new Set(options.onlyKeys) : null;
    const skip = new Set(options.skipKeys ?? []);
    const outcome: CommitOutcome = { docID, created: [], skipped: [], failed: [], cardKeys: [] };

    for (let index = 0; index < drafts.length; index += 1) {
        const draft = drafts[index];
        if (options.signal?.aborted) break;
        if (only && !only.has(draft.key)) continue;
        if (skip.has(draft.key)) {
            outcome.skipped.push({ key: draft.key, type: draft.type, reason: "本批已建过该内容", blockIDs: [] });
            continue;
        }

        const marker = buildRoutedCardMarker(options.jobId, draft.key);
        let blockIDs: string[] = [];
        let sourceIDs: string[] = [];
        let cardIDs: string[] = [];
        /** 块是本次新建还是幂等命中（决定失败时是否允许删块） */
        let reusedBlocks = false;
        try {
            // 1) 幂等：按标记找回已建块，绝不重复落块
            const existingBlock = io.findBlockByMarker ? await io.findBlockByMarker(marker, docID) : "";
            if (existingBlock) {
                blockIDs = [existingBlock];
                reusedBlocks = true;
            } else {
                for (let blockIndex = 0; blockIndex < draft.blocks.length; blockIndex += 1) {
                    const markdown = blockIndex === 0 ? withMarker(draft.blocks[blockIndex], marker) : draft.blocks[blockIndex];
                    const blockID = await io.appendBlock(markdown, docID);
                    if (!blockID) throw new Error("落块失败：内核没有返回块 ID");
                    blockIDs.push(blockID);
                }
                if (io.setBlockAttrs) {
                    // 归属标记：坏卡改写据此区分「插件自建卡」与「用户笔记原文」（后者按红线禁止原地改写）
                    const attrs: Record<string, string> = { "custom-lv-ai-card": "true", "custom-lv-ai-job": String(options.jobId ?? "") };
                    if (draft.type === "attr-qa") Object.assign(attrs, attrQaAttrs(draft));
                    await io.setBlockAttrs(blockIDs[0], attrs);
                }
            }

            // 2) 幂等：块上已有卡源则不再建源（避免一张块两张卡）
            if (io.hasCardSource && await io.hasCardSource(blockIDs)) {
                outcome.skipped.push({ key: draft.key, type: draft.type, reason: "该块已有原生卡源", blockIDs });
                options.onCard?.(index, { draft, blockIDs, cardIDs: [], sourceIDs: [], skipped: true });
                continue;
            }

            const sourceID = routedSourceID(options.jobId, draft.key);
            if (draft.native.kind === "plugin") {
                const created = await io.createPlugin({
                    typeName: draft.native.typeName,
                    blockIDs,
                    reviewSetIDs: [options.deckID],
                    pluginData: draft.pluginData ?? { textFallback: draft.textFallback },
                });
                sourceIDs = [created.sourceID || sourceID];
                cardIDs = created.cardIDs;
            } else if (draft.native.kind === "advanced") {
                const created = await io.createAdvanced({
                    sourceID,
                    blockIDs,
                    mode: draft.native.mode,
                    ...(draft.correctOptionIndexes ? { correctOptionIndexes: draft.correctOptionIndexes } : {}),
                });
                sourceIDs = [created.sourceID || sourceID];
                cardIDs = created.cardIDs;
                await io.enrollCards(cardIDs, options.deckID);
            } else if (io.enrollQuick && draft.type === "qa") {
                // 问答卡复用既有双轨网关：已存在卡源直接复用，不重复建源
                await io.enrollQuick(blockIDs, options.deckID);
            } else {
                const created = await io.createBasic({
                    sourceID,
                    blockIDs,
                    direction: draft.native.direction,
                });
                sourceIDs = [created.sourceID || sourceID];
                cardIDs = created.cardIDs;
                await io.enrollCards(cardIDs, options.deckID);
            }

            if (io.rememberFingerprint) {
                for (const blockID of blockIDs) await io.rememberFingerprint(blockID, docID).catch(() => {});
            }
            outcome.created.push({ key: draft.key, type: draft.type, blockIDs, cardIDs, sourceIDs });
            outcome.cardKeys.push(draft.key);
            options.onCard?.(index, { draft, blockIDs, cardIDs, sourceIDs, skipped: false });
        } catch (e) {
            // 回滚：先删卡源（避免有源无组），再删本次新建的块（避免孤儿块）
            for (const sourceID of sourceIDs) {
                if (!io.removeSource) break;
                await io.removeSource(sourceID).catch(() => {});
            }
            if (blockIDs.length > 0 && !reusedBlocks) {
                for (const blockID of blockIDs) {
                    if (!io.removeBlock) break;
                    await io.removeBlock(blockID).catch(() => {});
                }
            }
            outcome.failed.push({
                key: draft.key,
                type: draft.type,
                error: (e instanceof Error ? e.message : String(e ?? "unknown")).slice(0, 300),
                blockIDs,
            });
        }
    }
    return outcome;
}

/** UI/报告用：入库结果一行摘要 */
export function describeCommitOutcome(outcome: CommitOutcome): string {
    const parts = [`已建 ${outcome.created.length} 张`];
    if (outcome.skipped.length > 0) parts.push(`跳过 ${outcome.skipped.length} 张（已存在）`);
    if (outcome.failed.length > 0) parts.push(`失败 ${outcome.failed.length} 张`);
    return parts.join(" · ");
}
