/** Share-package import guards. No host writes: callers stop before adding cards on any mismatch. */
import { normalizeCardFingerprint, type LvPackageCard } from "./lvcards-package";

export class LvCardsImportError extends Error {
    constructor(readonly code: "incomplete-deck" | "block-mismatch" | "enrollment-mismatch") {
        super(code);
        this.name = "LvCardsImportError";
    }
}

/**
 * 分享包 V2 行身份记账属性（由 lvcards-export 写入 extraAttrs）：
 * 导入时必须过滤，禁止把内部记账键写到用户的思源块上。
 */
export const LV_SOURCE_BLOCK_ATTR = "custom-lv-source-block";
export const LV_SOURCE_TYPE_ATTR = "custom-lv-source-type";
const INTERNAL_EXPORT_ATTRS = new Set<string>([LV_SOURCE_BLOCK_ATTR, LV_SOURCE_TYPE_ATTR]);

interface DeckPage {
    blocks: { id: string }[];
    total: number;
    pageCount: number;
}

export async function readLvCardsDeckIDs(
    deckID: string,
    readPage: (id: string, page: number, pageSize: number) => Promise<DeckPage>,
): Promise<string[]> {
    if (!deckID.trim()) throw new LvCardsImportError("incomplete-deck");
    const ids = new Set<string>();
    let total = -1;
    let pageCount = 1;
    for (let page = 1; page <= pageCount; page++) {
        const data = await readPage(deckID, page, 500);
        if (!data || !Array.isArray(data.blocks) || !Number.isSafeInteger(data.total) || data.total < 0
            || !Number.isSafeInteger(data.pageCount) || data.pageCount < 0
            || (data.total > 0 && (data.pageCount < 1 || data.pageCount > data.total))
            || (data.total === 0 && data.pageCount > 1)) throw new LvCardsImportError("incomplete-deck");
        if (page === 1) { total = data.total; pageCount = Math.max(1, data.pageCount); }
        else if (data.total !== total || data.pageCount !== pageCount) throw new LvCardsImportError("incomplete-deck");
        if (total > 0 && data.blocks.length === 0) throw new LvCardsImportError("incomplete-deck");
        for (const block of data.blocks) {
            if (typeof block?.id !== "string" || !block.id.trim() || ids.has(block.id)) throw new LvCardsImportError("incomplete-deck");
            ids.add(block.id);
        }
        if (ids.size > total) throw new LvCardsImportError("incomplete-deck");
    }
    if (ids.size !== total) throw new LvCardsImportError("incomplete-deck");
    return [...ids];
}

/** Read every page, then read source Markdown; rendered riff content is not a source fingerprint. */
export async function readLvCardsExisting(
    deckID: string,
    readPage: (id: string, page: number, pageSize: number) => Promise<DeckPage>,
    query: (sql: string) => Promise<Record<string, unknown>[]>,
): Promise<{ id: string; markdown: string }[]> {
    const allIDs = await readLvCardsDeckIDs(deckID, readPage);
    const existing: { id: string; markdown: string }[] = [];
    // Explicit LIMIT bypasses the user's default SQL result cap. Every requested row must exist.
    for (let offset = 0; offset < allIDs.length; offset += 400) {
        const chunk = allIDs.slice(offset, offset + 400);
        const rows = await query(`SELECT id, markdown FROM blocks WHERE id IN (${chunk.map(sqlString).join(",")}) LIMIT ${chunk.length}`);
        const expected = new Set(chunk);
        if (!Array.isArray(rows) || rows.length !== chunk.length) throw new LvCardsImportError("incomplete-deck");
        for (const row of rows) {
            if (typeof row?.id !== "string" || !expected.delete(row.id) || typeof row.markdown !== "string" || !row.markdown.trim()) {
                throw new LvCardsImportError("incomplete-deck");
            }
            existing.push({ id: row.id, markdown: row.markdown });
        }
    }
    return existing;
}

export function sqlString(value: string): string { return `'${value.replace(/'/g, "''")}'`; }

/** Match block identity and source content, without relying on SQL sort order or count alone. */
export function pairLvCardsBlocks(
    cards: LvPackageCard[],
    rows: Record<string, unknown>[],
    rootID: string,
): string[] {
    if (!rootID?.trim() || !Array.isArray(rows) || rows.length !== cards.length) throw new LvCardsImportError("block-mismatch");
    const byFingerprint = new Map<string, string>();
    const ids = new Set<string>();
    for (const row of rows) {
        if (typeof row?.id !== "string" || !row.id.trim() || ids.has(row.id) || row.root_id !== rootID
            || row.parent_id !== rootID || typeof row.type !== "string" || !row.type || row.type === "d" || typeof row.markdown !== "string") {
            throw new LvCardsImportError("block-mismatch");
        }
        const fingerprint = normalizeCardFingerprint(row.markdown);
        if (!fingerprint || byFingerprint.has(fingerprint)) throw new LvCardsImportError("block-mismatch");
        ids.add(row.id);
        byFingerprint.set(fingerprint, row.id);
    }
    return cards.map(card => {
        const fingerprint = normalizeCardFingerprint(card.markdown);
        const id = byFingerprint.get(fingerprint);
        if (!id) throw new LvCardsImportError("block-mismatch");
        byFingerprint.delete(fingerprint);
        return id;
    });
}

/**
 * 行身份配对结果。
 * 导入侧已知边界：V2 原生「1 个源块 → N 张卡」无法在导入时无损重建（需要制卡网关），
 * 因此同一 `custom-lv-source-block` **且同正文**的多张卡片会被合并为 1 张导入，合并数由 mergedCount 如实报告；
 * 同源但正文不同的卡片一律各自保留（不合并、不丢正文）。
 */
export interface LvCardsRowPairing {
    /** 每个源块的代表卡片（与 blockIDs 一一对应） */
    cards: LvPackageCard[];
    /** 与 cards 一一对应的新落盘块 ID */
    blockIDs: string[];
    /** 因同源被合并掉的卡片数（0 表示无降级） */
    mergedCount: number;
}

/**
 * 同源多卡的落盘降级（导入侧唯一分组口径）：按 `custom-lv-source-block` + 正文指纹分组
 * （只有同源且同正文才算同一张卡的重复表达），无源块身份时退回卡片身份（cardID → markdown 指纹）。
 * 导入侧「1 源块 → N 卡」无法零丢失重建，因此重复表达仅保留首张为代表卡，其余计入 mergedCount；
 * 同源不同正文的卡片互不合并，各自参与配对。
 * 调用方可先用它决定「实际落盘哪些卡片」，再把原始卡片交给 pairLvCardsRowsByCardMeta 取真实合并数。
 */
export function collapseLvCardsBySource(cards: LvPackageCard[]): { cards: LvPackageCard[]; mergedCount: number } {
    if (!Array.isArray(cards)) throw new LvCardsImportError("block-mismatch");
    const kept: LvPackageCard[] = [];
    const seenGroups = new Set<string>();
    let mergedCount = 0;
    for (const card of cards) {
        if (!card || typeof card.markdown !== "string") throw new LvCardsImportError("block-mismatch");
        const cardID = typeof card.id === "string" ? card.id.trim() : "";
        const sourceBlock = String(card.extraAttrs?.[LV_SOURCE_BLOCK_ATTR] ?? "").trim();
        const fingerprint = normalizeCardFingerprint(card.markdown);
        // 同源只代表「同一来源」，正文不同就是不同内容：分组键必须带上正文指纹，否则会吞掉用户的卡。
        // 无源块身份时按卡片身份分组，保持既有「一卡一块」语义。
        const key = sourceBlock ? `source:${sourceBlock}:${fingerprint}` : `card:${cardID || fingerprint}`;
        if (seenGroups.has(key)) {
            mergedCount++;
            continue;
        }
        seenGroups.add(key);
        kept.push(card);
    }
    return { cards: kept, mergedCount };
}

/**
 * 按 cardID / custom-lv-source-block 优先、markdown 指纹兜底的行身份配对（不改动 pairLvCardsBlocks 的旧语义）。
 * 1. 同源多卡（相同 custom-lv-source-block 且同正文）合并为 1 张，计入 mergedCount，不抛 block-mismatch；
 *    同源但正文不同的卡片各自保留，并在同一源块的候选行里按正文指纹定行（不交叉错配属性）；
 * 2. 行数必须等于去重后的源块数，多行或少行都判定 block-mismatch；
 * 3. 行可携带可选的 cardID / sourceBlockID 元数据（V2 行），用于优先配对；缺失时退回指纹配对；
 * 4. 行结构校验（root_id / parent_id / type / 重复 id）与 pairLvCardsBlocks 口径一致。
 */
export function pairLvCardsRowsByCardMeta(
    cards: LvPackageCard[],
    rows: Record<string, unknown>[],
    rootID: string,
): LvCardsRowPairing {
    if (!rootID?.trim() || !Array.isArray(cards) || !Array.isArray(rows)) {
        throw new LvCardsImportError("block-mismatch");
    }

    const rowIDs = new Set<string>();
    const rowFingerprints = new Map<string, string>();
    const byCardID = new Map<string, string[]>();
    const bySourceBlock = new Map<string, string[]>();
    const byFingerprint = new Map<string, string[]>();
    const push = (map: Map<string, string[]>, key: string, value: string) => {
        const list = map.get(key);
        if (list) list.push(value);
        else map.set(key, [value]);
    };

    for (const row of rows) {
        if (typeof row?.id !== "string" || !row.id.trim() || rowIDs.has(row.id)) {
            throw new LvCardsImportError("block-mismatch");
        }
        if (row.root_id !== undefined && row.root_id !== rootID) throw new LvCardsImportError("block-mismatch");
        if (row.parent_id !== undefined && row.parent_id !== rootID) throw new LvCardsImportError("block-mismatch");
        if (row.type !== undefined && (typeof row.type !== "string" || !row.type || row.type === "d")) {
            throw new LvCardsImportError("block-mismatch");
        }
        if (typeof row.markdown !== "string") throw new LvCardsImportError("block-mismatch");
        rowIDs.add(row.id);
        const cardID = typeof row.cardID === "string" ? row.cardID.trim() : "";
        if (cardID) push(byCardID, cardID, row.id);
        const sourceBlockID = typeof row.sourceBlockID === "string" ? row.sourceBlockID.trim() : "";
        if (sourceBlockID) push(bySourceBlock, sourceBlockID, row.id);
        const fingerprint = normalizeCardFingerprint(row.markdown);
        if (fingerprint) {
            rowFingerprints.set(row.id, fingerprint);
            push(byFingerprint, fingerprint, row.id);
        }
    }

    // 先按源块 + 正文 collapse：同源同正文才降级为 1 张（V2 重建多卡需要制卡网关），同源不同正文各自保留。
    const collapsed = collapseLvCardsBySource(cards);
    const mergedCount = collapsed.mergedCount;
    const groups: { card: LvPackageCard; cardID: string; sourceBlock: string; fingerprint: string }[] =
        collapsed.cards.map(card => ({
            card,
            cardID: typeof card.id === "string" ? card.id.trim() : "",
            sourceBlock: String(card.extraAttrs?.[LV_SOURCE_BLOCK_ATTR] ?? "").trim(),
            fingerprint: normalizeCardFingerprint(card.markdown),
        }));

    if (groups.length !== rows.length) {
        throw new LvCardsImportError("block-mismatch");
    }

    const usedRows = new Set<string>();
    const takeRow = (candidates: string[] | undefined): string | undefined => {
        for (const id of candidates ?? []) {
            if (!usedRows.has(id)) return id;
        }
        return undefined;
    };

    const keptCards: LvPackageCard[] = [];
    const blockIDs: string[] = [];
    for (const group of groups) {
        let rowID = group.cardID ? takeRow(byCardID.get(group.cardID)) : undefined;
        if (!rowID && group.sourceBlock) {
            // 同一源块现在可以对应多个保留组（同源不同正文），源块候选里先用正文指纹定行，
            // 否则可能把 A 卡的便签/标签写到 B 卡的块上。
            const sameSource = bySourceBlock.get(group.sourceBlock) ?? [];
            const exact = group.fingerprint
                ? sameSource.find(id => !usedRows.has(id) && rowFingerprints.get(id) === group.fingerprint)
                : undefined;
            rowID = exact ?? takeRow(sameSource);
        }
        if (!rowID && group.fingerprint) rowID = takeRow(byFingerprint.get(group.fingerprint));
        if (!rowID) throw new LvCardsImportError("block-mismatch");
        usedRows.add(rowID);
        keptCards.push(group.card);
        blockIDs.push(rowID);
    }
    if (usedRows.size !== rows.length) throw new LvCardsImportError("block-mismatch");

    return { cards: keptCards, blockIDs, mergedCount };
}

/**
 * 将分享包卡片的可选元数据（如助记便签 memo、标签 tags）恢复至对应思源块属性
 * 1. 严格对齐：cards 与 blockIDs 必须一一对应且长度一致；
 * 2. 差异化设置：仅当存在 memo 或 tags 时才发起请求，避免无谓网络开销；
 * 3. 错误隔离与韧性：单块属性设置失败不阻断整包导入（旁路增强），返回实际成功写入元数据的块数量；
 * 4. 有界并发：分批（如每批 5 个）并发调用 setAttrs，避免瞬间冲击思源内核请求队列。
 */
export async function applyPackageCardMetadata(
    cards: LvPackageCard[],
    blockIDs: string[],
    setAttrs: (id: string, attrs: Record<string, string>) => Promise<void>,
    options?: { batchSize?: number; onError?: (blockID: string, err: unknown) => void },
): Promise<number> {
    if (!Array.isArray(cards) || !Array.isArray(blockIDs) || cards.length !== blockIDs.length) {
        return 0;
    }

    const tasks: { id: string; attrs: Record<string, string> }[] = [];
    for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const blockID = blockIDs[i];
        if (!card || !blockID?.trim()) continue;

        const attrs: Record<string, string> = {};
        // 过滤导出侧内部记账属性（custom-lv-source-block / custom-lv-source-type），不得写回用户块。
        for (const [key, value] of Object.entries(card.extraAttrs ?? {})) {
            if (INTERNAL_EXPORT_ATTRS.has(key)) continue;
            attrs[key] = value;
        }
        if (typeof card.memo === "string" && card.memo.trim()) {
            attrs.memo = card.memo.trim();
        }
        if (Array.isArray(card.tags) && card.tags.length > 0) {
            const cleanTags = card.tags
                .filter(t => typeof t === "string" && t.trim())
                .map(t => t.trim());
            if (cleanTags.length > 0) {
                const joined = cleanTags.join(",");
                attrs.tags = joined;
                attrs["custom-card-tags"] = joined;
            }
        }

        if (Object.keys(attrs).length > 0) {
            tasks.push({ id: blockID, attrs });
        }
    }

    if (tasks.length === 0) return 0;

    let appliedCount = 0;
    const batchSize = Math.max(1, Math.min(options?.batchSize ?? 5, 20));

    for (let offset = 0; offset < tasks.length; offset += batchSize) {
        const chunk = tasks.slice(offset, offset + batchSize);
        await Promise.all(
            chunk.map(async task => {
                try {
                    await setAttrs(task.id, task.attrs);
                    appliedCount++;
                } catch (err) {
                    options?.onError?.(task.id, err);
                }
            })
        );
    }

    return appliedCount;
}
