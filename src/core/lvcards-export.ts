/**
 * 原生小驴闪卡分享包导出纯模块（lvcards export）
 * 1. 完整分页读取：无硬编码页数上限，严格核对每一页的总数、页数与唯一 ID，分页漂移时拒绝导出；
 * 2. 原始 Markdown 完整性：分批通过 SQL 显式 LIMIT 读取 blocks.markdown 与可选 memo，绝不使用剥离 HTML 的截断文本；
 * 3. 卡型准确推断：支持 cloze、code、list、qa 等原生卡型识别；
 * 4. 往返一致性：导出的内容直接满足 lvcards.v1 规范，与 previewLvCardsImport / lvcards-import 形成无损闭环。
 * 5. V2 行式身份（多卡与全属性往返）：V2「1 个源块 → N 张卡」时每张卡单独成条，行身份用 cardID，
 *    源块身份写入 extraAttrs["custom-lv-source-block"]、卡源类型写入 extraAttrs["custom-lv-source-type"]；
 *    V1/无 cardID 的旧路径仍以 blockID 为身份，行为与字节级结构保持不变；
 * 6. 全属性往返：blocks.ial 中所有 custom-* 属性（custom-lv-* / custom-exam-* / custom-riff-* …）合并进 extraAttrs；
 * 7. 空源正文不中止整包：该卡跳过导出并在结果统计里回传 skipped，由调用方提示；
 *    旧函数 readCardsForExport 的空正文抛错语义保持不变（既有导入/导出测试依赖）。
 */

import { serializeLvCardsPackage, type LvPackageCard } from "./lvcards-package";
import {
    LV_SOURCE_BLOCK_ATTR,
    LV_SOURCE_TYPE_ATTR,
    sqlString,
} from "./lvcards-import";

export class LvCardsExportError extends Error {
    constructor(readonly code: "incomplete-deck" | "empty-deck" | "query-failed") {
        super(code);
        this.name = "LvCardsExportError";
    }
}

export interface DeckPageData {
    blocks: { id: string }[];
    total: number;
    pageCount: number;
}

/** 行式分页的一行：id 是卡片唯一身份（V2 cardID；V1 回退 blockID），blockID 是源块身份。 */
export interface DeckCardRow {
    id: string;
    blockID?: string;
    sourceType?: string;
}

/** 行式分页数据：V2 同源多卡时 total 可能按卡片计数，rows 可能已按源去重，故不要求 rows.length === total。 */
export interface DeckCardPageData {
    rows: DeckCardRow[];
    total: number;
    pageCount: number;
}

/** 分页读取器允许返回块式（旧）或行式（新）数据，旧调用点无需改动即可继续工作。 */
export type DeckExportPageData = DeckPageData | DeckCardPageData;

/** 归一化后的导出行（导出内部使用）。 */
export interface LvExportCardRow {
    /** 卡片唯一身份：cardID 或 blockID */
    id: string;
    /** 源块 ID（正文读取键） */
    blockID: string;
    /** 卡源类型（V2 riffCard.sourceType） */
    sourceType?: string;
}

export interface LvCardsExportRowsResult {
    cards: LvPackageCard[];
    /** 因源块正文为空而跳过的卡片数 */
    skipped: number;
}

export interface LvCardsExportResult {
    pkgJson: string;
    cards: LvPackageCard[];
    /** 空源卡（如纯媒体/空块）跳过导出的数量，0 表示全部导出 */
    skipped: number;
}

/**
 * 根据原始 Markdown 内容推断卡片类型
 */
export function inferPackageCardKind(markdown: string): "qa" | "cloze" | "code" | "list" {
    if (!markdown || typeof markdown !== "string") return "qa";
    // 包含 ==挖空==（严格排除代码中的 === 等全等运算符）
    if (/(?<!=)==(?!=)/.test(markdown)) return "cloze";
    // 包含多行代码块
    if (/```[\s\S]*?```/.test(markdown)) return "code";
    // 包含有序或无序列表
    if (/^(\s*[-*+]|\s*\d+\.)\s+/m.test(markdown)) return "list";
    return "qa";
}

/**
 * 完整顺序读取目标卡组的所有卡片 ID（V1 语义：blockID 唯一，重复即判定分页不完整）。
 * 契约冻结：签名与行为不得改动（tests/lvcards-export.spec.ts 的 14 条既有断言依赖）。
 */
export async function readDeckIDsForExport(
    deckID: string,
    readPage: (id: string, page: number, pageSize: number) => Promise<DeckPageData>,
    pageSize = 500,
): Promise<string[]> {
    if (!deckID?.trim()) throw new LvCardsExportError("incomplete-deck");
    const ids = new Set<string>();
    let total = -1;
    let pageCount = 1;

    for (let page = 1; page <= pageCount; page++) {
        let data: DeckPageData;
        try {
            data = await readPage(deckID, page, pageSize);
        } catch {
            throw new LvCardsExportError("incomplete-deck");
        }

        if (
            !data
            || !Array.isArray(data.blocks)
            || !Number.isSafeInteger(data.total)
            || data.total < 0
            || !Number.isSafeInteger(data.pageCount)
            || data.pageCount < 0
            || (data.total > 0 && (data.pageCount < 1 || data.pageCount > data.total))
            || (data.total === 0 && data.pageCount > 1)
        ) {
            throw new LvCardsExportError("incomplete-deck");
        }

        if (page === 1) {
            total = data.total;
            pageCount = Math.max(1, data.pageCount);
        } else if (data.total !== total || data.pageCount !== pageCount) {
            throw new LvCardsExportError("incomplete-deck");
        }

        if (total > 0 && data.blocks.length === 0) {
            throw new LvCardsExportError("incomplete-deck");
        }

        for (const block of data.blocks) {
            if (typeof block?.id !== "string" || !block.id.trim() || ids.has(block.id)) {
                throw new LvCardsExportError("incomplete-deck");
            }
            ids.add(block.id);
        }

        if (ids.size > total) {
            throw new LvCardsExportError("incomplete-deck");
        }
    }

    if (ids.size !== total) {
        throw new LvCardsExportError("incomplete-deck");
    }

    return [...ids];
}

function isSafePageMeta(total: unknown, pageCount: unknown): boolean {
    if (!Number.isSafeInteger(total) || (total as number) < 0) return false;
    if (!Number.isSafeInteger(pageCount) || (pageCount as number) < 0) return false;
    const t = total as number;
    const p = pageCount as number;
    if (t > 0 && (p < 1 || p > t)) return false;
    if (t === 0 && p > 1) return false;
    return true;
}

interface NormalizedPage {
    rows: DeckCardRow[];
    total: number;
    pageCount: number;
    /** true = 行式（调用方显式提供 rows）；false = 旧块式（blocks 视作 blockID 行） */
    explicitRows: boolean;
}

function normalizeDeckPage(raw: unknown): NormalizedPage | null {
    if (!raw || typeof raw !== "object") return null;
    const data = raw as Record<string, unknown>;
    if (Array.isArray(data.rows)) {
        return {
            rows: data.rows as DeckCardRow[],
            total: data.total as number,
            pageCount: data.pageCount as number,
            explicitRows: true,
        };
    }
    if (Array.isArray(data.blocks)) {
        return {
            rows: (data.blocks as { id: string }[]).map(block => ({ id: block?.id, blockID: block?.id })),
            total: data.total as number,
            pageCount: data.pageCount as number,
            explicitRows: false,
        };
    }
    return null;
}

/**
 * 行式完整分页读取（V2 多卡导出）：
 * - 行 id 唯一（cardID 或 blockID），页内/跨页重复即抛 incomplete-deck；
 * - total / pageCount 中途漂移即抛 incomplete-deck；
 * - 行式数据允许 rows.length ≤ total（V2 分页按卡片计数、行按源去重时属正常），
 *   块式（旧）数据仍要求行数与 total 完全一致，保持旧导出语义；
 * - 空行 id、缺 blockID 即抛 incomplete-deck。
 */
export async function readDeckCardsForExport(
    deckID: string,
    readPage: (id: string, page: number, pageSize: number) => Promise<DeckExportPageData>,
    pageSize = 500,
): Promise<LvExportCardRow[]> {
    if (!deckID?.trim()) throw new LvCardsExportError("incomplete-deck");
    const ids = new Set<string>();
    const rows: LvExportCardRow[] = [];
    let total = -1;
    let pageCount = 1;
    let explicitRows = false;

    for (let page = 1; page <= pageCount; page++) {
        let raw: DeckExportPageData;
        try {
            raw = await readPage(deckID, page, pageSize);
        } catch {
            throw new LvCardsExportError("incomplete-deck");
        }

        const data = normalizeDeckPage(raw);
        if (!data || !isSafePageMeta(data.total, data.pageCount)) {
            throw new LvCardsExportError("incomplete-deck");
        }

        if (page === 1) {
            total = data.total;
            pageCount = Math.max(1, data.pageCount);
            explicitRows = data.explicitRows;
        } else if (data.total !== total || data.pageCount !== pageCount || data.explicitRows !== explicitRows) {
            throw new LvCardsExportError("incomplete-deck");
        }

        if (total > 0 && data.rows.length === 0) {
            throw new LvCardsExportError("incomplete-deck");
        }
        if (!explicitRows && ids.size > total) {
            // 旧块式路径：行数超过 total 必然是分页数据自相矛盾。
            throw new LvCardsExportError("incomplete-deck");
        }
        if (explicitRows && total === 0 && data.rows.length > 0) {
            // 行式路径：total=0 却带回行，同样判定分页不完整。
            throw new LvCardsExportError("incomplete-deck");
        }

        const seenThisPage = new Set<string>();
        for (const rawRow of data.rows) {
            const id = typeof rawRow?.id === "string" ? rawRow.id.trim() : "";
            if (!id || seenThisPage.has(id) || ids.has(id)) {
                throw new LvCardsExportError("incomplete-deck");
            }
            seenThisPage.add(id);
            ids.add(id);

            const blockID = typeof rawRow.blockID === "string" ? rawRow.blockID.trim() : "";
            if (!blockID) throw new LvCardsExportError("incomplete-deck");
            const sourceType = typeof rawRow.sourceType === "string" && rawRow.sourceType.trim()
                ? rawRow.sourceType.trim()
                : undefined;
            rows.push({ id, blockID, ...(sourceType ? { sourceType } : {}) });
        }
    }

    // 旧块式路径保持字节级兼容：行数必须与 total 完全一致。行式路径允许 rows ≠ total（见函数注释）。
    if (!explicitRows && ids.size !== total) {
        throw new LvCardsExportError("incomplete-deck");
    }

    return rows;
}

function unescapeIalAttrValue(raw: string): string {
    return raw
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}

/** 提取 ial 中所有 custom-* 属性（含 custom-lv-* / custom-exam-* / custom-riff-*），保持原值。 */
function extractCustomIalAttrs(ial: unknown): Record<string, string> {
    if (typeof ial !== "string" || !ial.trim()) return {};
    const parsed: Record<string, string> = {};
    for (const m of ial.matchAll(/([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)')/g)) {
        const key = m[1];
        if (!key.startsWith("custom-")) continue;
        parsed[key] = unescapeIalAttrValue(m[2] ?? m[3] ?? "");
    }
    return parsed;
}

interface BlockExportContent {
    markdown: string;
    memo?: string;
    answer?: string;
    extraAttrs?: Record<string, string>;
}

/**
 * 单个源块的导出内容：正文、便签、direct 属性问答（question/answer 供旧导入方消费）与全部 custom-* 属性。
 * 既有 4 个键（custom-lv-card-type / custom-lv-attr-subtype / custom-lv-answer / custom-exam-card-qid）语义不变。
 */
function buildBlockExportContent(row: Record<string, unknown>): BlockExportContent {
    const markdown = row.markdown as string;
    const attrs = extractCustomIalAttrs(row.ial);
    const rawAnswer = typeof attrs["custom-lv-answer"] === "string" ? attrs["custom-lv-answer"] : "";
    const directAnswer = rawAnswer.trim();
    if (directAnswer) {
        attrs["custom-lv-card-type"] = (attrs["custom-lv-card-type"] ?? "").trim() || "qa";
        attrs["custom-lv-attr-subtype"] = (attrs["custom-lv-attr-subtype"] ?? "").trim() || "direct";
        attrs["custom-lv-answer"] = directAnswer;
        const qid = (attrs["custom-exam-card-qid"] ?? "").trim();
        if (qid) attrs["custom-exam-card-qid"] = qid;
    }
    return {
        markdown,
        memo: typeof row.memo === "string" && row.memo.trim() ? row.memo.trim() : undefined,
        ...(directAnswer ? { answer: directAnswer } : {}),
        ...(Object.keys(attrs).length > 0 ? { extraAttrs: attrs } : {}),
    };
}

function toPackageCard(id: string, content: BlockExportContent, row?: LvExportCardRow): LvPackageCard {
    const extraAttrs: Record<string, string> = { ...(content.extraAttrs ?? {}) };
    if (row && row.blockID !== id) {
        // V2 卡片身份（cardID）：源块身份与卡源类型只作为分享包内的记账元数据，不回写到用户块。
        extraAttrs[LV_SOURCE_BLOCK_ATTR] = row.blockID;
        if (row.sourceType) extraAttrs[LV_SOURCE_TYPE_ATTR] = row.sourceType;
    }
    return {
        id,
        markdown: content.markdown,
        kind: content.answer ? "qa" : inferPackageCardKind(content.markdown),
        memo: content.memo,
        ...(content.answer ? { question: content.markdown.trim(), answer: content.answer } : {}),
        ...(Object.keys(extraAttrs).length > 0 ? { extraAttrs } : {}),
    };
}

async function queryBlockRows(
    chunk: string[],
    query: (sql: string) => Promise<Record<string, unknown>[]>,
): Promise<Record<string, unknown>[]> {
    const safeChunk = chunk.map(sqlString).join(",");
    // 显式 LIMIT 规避宿主默认单次查询行数限制
    try {
        // 优先查询 memo 与 ial（保留属性问答卡与全部 custom-* 属性）
        return await query(`SELECT id, markdown, memo, ial FROM blocks WHERE id IN (${safeChunk}) LIMIT ${chunk.length}`);
    } catch {
        // 兼容旧版 SQLite / 测试 mock 仅提供 memo 列
        try {
            return await query(`SELECT id, markdown, memo FROM blocks WHERE id IN (${safeChunk}) LIMIT ${chunk.length}`);
        } catch {
            // 兼容未包含 memo 列的轻量环境
            try {
                return await query(`SELECT id, markdown FROM blocks WHERE id IN (${safeChunk}) LIMIT ${chunk.length}`);
            } catch {
                throw new LvCardsExportError("query-failed");
            }
        }
    }
}

/**
 * 分批从 blocks 表中回读真实的 Markdown 正文与助记便签（旧契约：ids 即 blockID，
 * 逐条成卡、id=blockID、空正文抛 incomplete-deck）。V2 多卡导出请用 readCardsForExportRows。
 */
export async function readCardsForExport(
    ids: string[],
    query: (sql: string) => Promise<Record<string, unknown>[]>,
    chunkSize = 400,
): Promise<LvPackageCard[]> {
    const cards: LvPackageCard[] = [];

    for (let offset = 0; offset < ids.length; offset += chunkSize) {
        const chunk = ids.slice(offset, offset + chunkSize);
        const rows = await queryBlockRows(chunk, query);

        if (!Array.isArray(rows) || rows.length !== chunk.length) {
            throw new LvCardsExportError("incomplete-deck");
        }

        const rowMap = new Map<string, BlockExportContent>();
        for (const row of rows) {
            if (typeof row?.id !== "string" || typeof row.markdown !== "string" || !row.markdown.trim()) {
                throw new LvCardsExportError("incomplete-deck");
            }
            rowMap.set(row.id, buildBlockExportContent(row));
        }

        for (const id of chunk) {
            const item = rowMap.get(id);
            if (!item) throw new LvCardsExportError("incomplete-deck");
            cards.push(toPackageCard(id, item));
        }
    }

    return cards;
}

/**
 * 行式回读：SQL 按 blockID 去重读取一次，再展开到每一行（同源多卡共享正文、id 各自为 cardID）。
 * 空正文源块（纯媒体/空块）跳过该卡并计入 skipped，绝不中止整包。
 */
export async function readCardsForExportRows(
    rows: LvExportCardRow[],
    query: (sql: string) => Promise<Record<string, unknown>[]>,
    chunkSize = 400,
): Promise<LvCardsExportRowsResult> {
    const blockIDs = [...new Set(rows.map(row => row.blockID))];
    const contentByBlock = new Map<string, BlockExportContent | null>();
    const safeChunkSize = Number.isSafeInteger(chunkSize) && chunkSize > 0 ? chunkSize : 400;

    for (let offset = 0; offset < blockIDs.length; offset += safeChunkSize) {
        const chunk = blockIDs.slice(offset, offset + safeChunkSize);
        const chunkRows = await queryBlockRows(chunk, query);

        if (!Array.isArray(chunkRows) || chunkRows.length !== chunk.length) {
            throw new LvCardsExportError("incomplete-deck");
        }

        const seen = new Set<string>();
        for (const row of chunkRows) {
            if (typeof row?.id !== "string" || seen.has(row.id) || !chunk.includes(row.id)) {
                throw new LvCardsExportError("incomplete-deck");
            }
            seen.add(row.id);
            if (typeof row.markdown !== "string") throw new LvCardsExportError("incomplete-deck");
            contentByBlock.set(row.id, row.markdown.trim() ? buildBlockExportContent(row) : null);
        }
        for (const id of chunk) {
            if (!contentByBlock.has(id)) throw new LvCardsExportError("incomplete-deck");
        }
    }

    const cards: LvPackageCard[] = [];
    let skipped = 0;
    for (const row of rows) {
        const content = contentByBlock.get(row.blockID);
        if (content === undefined) throw new LvCardsExportError("incomplete-deck");
        if (content === null) {
            skipped++;
            continue;
        }
        cards.push(toPackageCard(row.id, content, row));
    }

    return { cards, skipped };
}

/**
 * 把 queryCardsDualTrack / getRiffCards 返回的块映射为行式数据：
 * 行 id 取 riffCard.cardID（缺省回退块 id），源块取 riffCard.sourceID（缺省回退块 id）。
 * V2 需以 `groupBySource: false` 查询才会按 cardID 平铺返回同源多卡；折叠模式下每个源块只回 1 行，
 * 此时映射退化为「源块代表卡」，不会编造卡身份。V1 块式数据建议直接走旧块式分页（行为字节级不变）。
 */
export function deckCardRowsFromRiffBlocks(
    blocks: readonly { id: string; [key: string]: unknown }[],
): DeckCardRow[] {
    const rows: DeckCardRow[] = [];
    for (const block of blocks ?? []) {
        if (typeof block?.id !== "string" || !block.id.trim()) continue;
        const blockID = block.id.trim();
        const riffCard = (block as { riffCard?: { cardID?: unknown; sourceID?: unknown; sourceType?: unknown } }).riffCard;
        const cardID = typeof riffCard?.cardID === "string" && riffCard.cardID.trim()
            ? riffCard.cardID.trim()
            : blockID;
        const sourceID = typeof riffCard?.sourceID === "string" && riffCard.sourceID.trim()
            ? riffCard.sourceID.trim()
            : blockID;
        const sourceType = typeof riffCard?.sourceType === "string" && riffCard.sourceType.trim()
            ? riffCard.sourceType.trim()
            : undefined;
        rows.push({ id: cardID, blockID: sourceID, ...(sourceType ? { sourceType } : {}) });
    }
    return rows;
}

/**
 * 完整导出单卡组小驴闪卡分享包
 * @returns pkgJson 分享包 JSON；cards 导出的卡片；skipped 因空源正文被跳过的卡片数
 */
export async function exportLvCardsDeckPackage(
    deck: { id: string; name: string; description?: string },
    readPage: (id: string, page: number, pageSize: number) => Promise<DeckExportPageData>,
    query: (sql: string) => Promise<Record<string, unknown>[]>,
    options?: { generator?: string; pageSize?: number; chunkSize?: number }
): Promise<LvCardsExportResult> {
    const rows = await readDeckCardsForExport(deck.id, readPage, options?.pageSize ?? 500);
    if (rows.length === 0) {
        throw new LvCardsExportError("empty-deck");
    }

    const { cards, skipped } = await readCardsForExportRows(rows, query, options?.chunkSize ?? 400);
    if (cards.length === 0) {
        // 全部卡片的源块正文为空：没有可导出的正文，按空卡组处理（不产出空分享包）。
        throw new LvCardsExportError("empty-deck");
    }
    const pkgJson = serializeLvCardsPackage(deck, cards, options);
    return { pkgJson, cards, skipped };
}
