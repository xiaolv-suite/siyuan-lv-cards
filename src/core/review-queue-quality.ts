import { validateCardEntry, type CardEntryIssue } from "./card-entry-gate";
import { mapChunksOrdered } from "./query-chunks";
import { hasQuestionMediaContent, validateFlashcardMarkdown } from "./flashcard-quality";
import { ATTR_LV_DISMISSED, ATTR_LV_CARD_TYPE, filterDismissedFromQueue, isDismissedCard } from "./incremental-learning";
import { isBlockFlashcardExcluded } from "./block-attributes";

export interface ReviewQualityCard {
    blockID: string;
    cardID?: string;
    isV2Card?: boolean;
    v2SourceID?: string;
    v2SourceType?: string;
    v2HasBlockRef?: boolean;
    v2Front?: string;
    v2Back?: string;
    front?: string;
    back?: string;
    v2VariantData?: Record<string, unknown>;
}

const SIYUAN_BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;
const NON_BLOCK_V2_SOURCE_TYPES = new Set(["anki", "plugin", "av-row"]);

function hasV2CardFaceContent(card: ReviewQualityCard): boolean {
    if (typeof card.v2Front === "string" && card.v2Front.trim()) return true;
    if (typeof card.v2Back === "string" && card.v2Back.trim()) return true;
    if (typeof card.front === "string" && card.front.trim()) return true;
    if (typeof card.back === "string" && card.back.trim()) return true;
    if (card.v2VariantData && typeof card.v2VariantData === "object") {
        for (const k of ["front", "back", "question", "answer", "prompt", "text"]) {
            const v = card.v2VariantData[k];
            if (typeof v === "string" && v.trim()) return true;
        }
    }
    return false;
}

function isV2NonBlockOrUuidCard(card: ReviewQualityCard, blockID: string): boolean {
    if (!card.isV2Card) return false;
    if (card.v2HasBlockRef === false) return true;
    if (hasV2CardFaceContent(card)) return true;
    const srcType = String(card.v2SourceType ?? "").trim().toLowerCase();
    if (srcType && (NON_BLOCK_V2_SOURCE_TYPES.has(srcType) || srcType.startsWith("plugin"))) {
        return true;
    }
    // SiYuan 3.9 Flashcard V2: sourceID / cardID 为 UUID 或非 14位-7字符 思源块 ID，
    // 或 blockID 仅为 sourceID 回退而非显式解析到的 sourceBlockID 时，不可因 blocks 表无该 UUID 误判结构异常。
    if (!blockID || !SIYUAN_BLOCK_ID_RE.test(blockID)) return true;
    if (card.v2SourceID && blockID === String(card.v2SourceID) && card.v2HasBlockRef !== true) {
        return true;
    }
    return false;
}

export interface ReviewQualityRow {
    id: string;
    markdown: string;
    ial?: string;
    attrs?: Record<string, string>;
}

export interface ReviewQualityResult<T extends ReviewQualityCard> {
    valid: T[];
    invalid: Array<{ blockID: string; cardID: string; issue: CardEntryIssue }>;
    dismissedBlockIDs?: string[];
}

function parseIalAttrs(ial?: string): Record<string, string> {
    if (!ial) return {};
    const attrs: Record<string, string> = {};
    for (const m of ial.matchAll(/([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
    }
    return attrs;
}

export function isRowDismissed(row?: { ial?: string; attrs?: Record<string, string> } | null): boolean {
    if (!row) return false;
    if (row.attrs && isDismissedCard(row.attrs)) return true;
    if (typeof row.ial === "string" && new RegExp(`${ATTR_LV_DISMISSED}=["']true["']`).test(row.ial)) {
        return true;
    }
    return false;
}

/**
 * 保留内核队列顺序，隔离结构无效或无法映射到来源块的存量卡。
 * 这是本场呈现过滤，不会评分、跳过或改动内核 due。
 * 若块带有 custom-lv-dismissed="true" 归档属性，直接从复习队列过滤且不计入结构坏卡。
 */
export function partitionReviewCardsByQuality<T extends ReviewQualityCard>(
    cards: T[],
    rows: ReviewQualityRow[],
    validOcclusionBlockIDs: ReadonlySet<string> = new Set(),
    options: { allowLegacyFormat?: boolean } = {},
): ReviewQualityResult<T> {
    const dismissedSet = new Set<string>();
    for (const row of rows) {
        if (isRowDismissed(row) || row.attrs?.[ATTR_LV_CARD_TYPE] === "extract" || new RegExp(`${ATTR_LV_CARD_TYPE}=["']extract["']`).test(row.ial ?? "")) {
            dismissedSet.add(String(row.id));
        }
    }
    const activeCards = dismissedSet.size > 0 ? filterDismissedFromQueue(cards, dismissedSet) : cards;
    const rowMap = new Map(rows.map(row => [String(row.id), row]));
    const valid: T[] = [];
    const invalid: Array<{ blockID: string; cardID: string; issue: CardEntryIssue }> = [];
    for (const card of activeCards) {
        const blockID = String(card.blockID ?? "");
        const row = rowMap.get(blockID);
        const exists = Boolean(row);
        const markdown = row?.markdown ?? "";
        const attrs = row?.attrs ?? parseIalAttrs(row?.ial);
        if (card.isV2Card) {
            if (exists && !isBlockFlashcardExcluded(attrs)) {
                valid.push(card);
                continue;
            }
            if (!exists && isV2NonBlockOrUuidCard(card, blockID)) {
                valid.push(card);
                continue;
            }
        }
        const decision = validateCardEntry({
            blockID,
            markdown,
            attrs,
            occlusionValid: validOcclusionBlockIDs.has(blockID),
            exists,
            allowLegacyFormat: options.allowLegacyFormat === true,
        });
        if (decision.ok) valid.push(card);
        else invalid.push({ blockID, cardID: String(card.cardID ?? ""), issue: decision.issue ?? "missing-block" });
    }
    return {
        valid,
        invalid,
        ...(dismissedSet.size > 0 ? { dismissedBlockIDs: [...dismissedSet] } : {}),
    };
}

/**
 * 针对出题卡片异步查询源块 Markdown 与遮挡属性，并执行质量分区
 */
export async function filterReviewQueueByQuality<T extends ReviewQualityCard>(
    cards: T[],
    queryBlocks: (sql: string) => Promise<Array<{ id?: string; markdown?: string; ial?: string; attrs?: Record<string, string> }>>,
    getBlockAttrs: (id: string) => Promise<Record<string, string>>,
    parseOcclusionFn: (attrs: Record<string, string>) => { rects: any[] } | null
): Promise<ReviewQualityResult<T>> {
    if (cards.length === 0) return { valid: [], invalid: [] };

    const blockIDs: string[] = Array.from(
        new Set(
            cards
                .filter(card => !(card.isV2Card && card.v2HasBlockRef === false))
                .map((card): string => String(card.blockID ?? ""))
                .filter(Boolean)
        )
    );
    if (blockIDs.length === 0) {
        return partitionReviewCardsByQuality(cards, [], new Set(), { allowLegacyFormat: true });
    }
    const chunkSize = 400;
    const concurrency = 3;
    const chunks: string[][] = Array.from({ length: Math.ceil(blockIDs.length / chunkSize) }, (_, index) =>
        blockIDs.slice(index * chunkSize, (index + 1) * chunkSize)
    );

    const rowsByChunk = await mapChunksOrdered(
        chunks,
        (ids: string[]) => {
            const safeIDs = ids.map(id => `'${String(id).replace(/'/g, "''")}'`).join(",");
            return queryBlocks(`SELECT id, ial, markdown FROM blocks WHERE id IN (${safeIDs})`);
        },
        concurrency
    );

    const rows: ReviewQualityRow[] = rowsByChunk.flat().map(row => ({
        id: String(row.id ?? ""),
        markdown: String(row.markdown ?? ""),
        ...(typeof row.ial === "string" ? { ial: row.ial } : {}),
        ...(row.attrs ? { attrs: row.attrs } : {}),
    }));
    const markdownByID = new Map(rows.map(row => [row.id, row.markdown]));

    const occlusionCandidates = blockIDs.filter(id => {
        const markdown = markdownByID.get(id);
        return Boolean(markdown && validateFlashcardMarkdown(markdown) === "missing-answer" && hasQuestionMediaContent(markdown));
    });

    const attrChunks: string[][] = Array.from({ length: Math.ceil(occlusionCandidates.length / concurrency) }, (_, index) =>
        occlusionCandidates.slice(index * concurrency, (index + 1) * concurrency)
    );

    const attrsByChunk = await mapChunksOrdered(
        attrChunks,
        (ids: string[]) => Promise.all(ids.map(async id => {
            try {
                return [id, await getBlockAttrs(id)] as const;
            } catch {
                return [id, {}] as const;
            }
        })),
        concurrency
    );

    const validOcclusionIDs = new Set<string>();
    for (const [id, attrs] of attrsByChunk.flat() as Array<[string, Record<string, string>]>) {
        if (parseOcclusionFn(attrs)?.rects?.length) validOcclusionIDs.add(String(id));
    }

    return partitionReviewCardsByQuality(cards, rows, validOcclusionIDs, { allowLegacyFormat: true });
}

