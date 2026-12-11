/**
 * 原生复习界面评分事件（eventBus `click-flashcard-action`）的规范化与幂等（AQ-5）：
 * - rating 严格收敛为 0-4 整数（0 仅限显式 skip），非法丢弃并进诊断；
 * - 事件时间优先取内核字段，缺失时回退本地时间并标记估算；
 * - 同一事件（eventId 或 cardID+时间窗）只记账一次，native/plugin 双来源不重复。
 */

export interface NativeRatingEvent {
    cardID: string;
    deckID: string;
    blockID: string;
    /** 1-4 为评分；0 仅表示内核显式跳过 */
    rating: 0 | 1 | 2 | 3 | 4;
    /** 事件时间戳（毫秒） */
    ts: number;
    /** true = 内核未带时间，回退本地时钟（仅诊断口径，不补造评分） */
    timeEstimated: boolean;
}

export interface FlashcardV2CardShownEvent {
    cardID: string;
    sourceID: string;
    sourceType: string;
    reviewSetID: string;
    reviewMode: string;
    /** 能解析出块身份时登记的真实块 ID（解析不出则不出现） */
    blockID?: string;
}

export interface FlashcardV2RatingCompletedEvent {
    cardID: string;
    deckID: string;
    blockID: string;
    sourceID: string;
    sourceType: string;
    rating: 1 | 2 | 3 | 4;
    operationID: string;
    eventID: string;
    reviewMode: string;
    isReinforcement: boolean;
    buriedSiblingIDs: string[];
    leechTagged: boolean;
    ts: number;
}

export interface FlashcardV2UndoneEvent {
    cardID: string;
    sourceID: string;
    eventID: string;
    reviewEventID: string;
    reviewMode: string;
}

const V2_RATING_STRING_MAP: Record<string, 1 | 2 | 3 | 4> = {
    again: 1,
    hard: 2,
    good: 3,
    easy: 4,
};

/** 思源块 ID 形状（14 位时间戳 + '-' + 7 位 base62）。 */
const SIYUAN_ID_SHAPE = /^\d{14}-[0-9a-z]{7}$/i;

/**
 * 卡片 → 块 ID 登记表（有界）。复习页在每次 setCurrent 时登记，原生评分事件只带 cardID+sourceID 时
 * 也能落对 blockID；这是纯记账用的旁路事实，丢一条只影响该卡的文档覆盖统计，不会写错块。
 */
const CARD_BLOCK_REGISTRY_LIMIT = 2000;
const cardBlockRegistry = new Map<string, string>();

export function registerCardBlockID(cardID: string, blockID: string): void {
    const cid = String(cardID ?? "").trim();
    const bid = String(blockID ?? "").trim();
    if (!cid || !bid) return;
    // 非块 ID 形状（V2 卡片/卡源实体 UUID、`lv-occlusion-<blockID>` 合成串）绝不进登记表：
    // 登记表只回答「这张卡的真实块是谁」，写进实体 ID 只会让后续评分把 revlog 写到不存在的块。
    if (!looksLikeBlockID(bid)) return;
    if (cardBlockRegistry.has(cid)) cardBlockRegistry.delete(cid);
    cardBlockRegistry.set(cid, bid);
    while (cardBlockRegistry.size > CARD_BLOCK_REGISTRY_LIMIT) {
        const oldest = cardBlockRegistry.keys().next().value;
        if (!oldest) break;
        cardBlockRegistry.delete(oldest);
    }
}

export function lookupCardBlockID(cardID: string): string {
    return cardBlockRegistry.get(String(cardID ?? "").trim()) ?? "";
}

/** 单测/卸载复位：只清旁路登记表，不动任何持久数据 */
export function resetCardBlockRegistry(): void {
    cardBlockRegistry.clear();
}

/**
 * 是否是块 ID 形状。cardID 在 V1（经典 Riff）里就是块 ID，在 V2 里是卡片实体 ID；
 * sourceID 在 V2 里是卡源实体 ID（图片遮挡等高级卡源还是 `lv-occlusion-<blockID>` 这类合成 ID），
 * 都不是块 ID。只有这个形状校验能让「回填 blockID」不写出脏来源。
 */
export function looksLikeBlockID(value: unknown): value is string {
    return typeof value === "string" && SIYUAN_ID_SHAPE.test(value.trim());
}

/**
 * 是否是插件/内核合成的卡源 ID（不是块 ID）：
 * 图片遮挡卡源是 `lv-occlusion-<blockID>`，其它插件源同样是 `lv-*` 前缀。
 */
export function isSyntheticSourceID(value: unknown): boolean {
    const clean = typeof value === "string" ? value.trim() : "";
    if (!clean) return false;
    return /^lv-/i.test(clean) || /-occlusion-/i.test(clean) || /^lv:/.test(clean);
}

/** V2 卡片/卡源实体 ID 的 UUID 形状：3.9 的 cardID / sourceID 就是这种 id，绝不是块 ID。 */
const ENTITY_UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEntityUUID(value: unknown): boolean {
    return typeof value === "string" && ENTITY_UUID_SHAPE.test(value.trim());
}

/**
 * revlog.blockID 写边界（`SessionLifecycleService.appendRevlog` 调用）：
 * 复习页会把到期卡的 `blockID`（没有真实块引用的 V2 卡用卡源实体 UUID 站位）原样回传，
 * 实体 UUID 与 `lv-` 合成卡源绝不能落进 revlog/水蛭属性（会写到不存在的块上，P1）。
 * 历史非块形状的兼容 ID 维持原样写入，不在这里扩大拦截范围（不改变既有记账口径）。
 */
export function sanitizeRevlogBlockID(value: unknown): string {
    const clean = typeof value === "string" ? value.trim() : "";
    if (!clean) return "";
    if (isEntityUUID(clean) || isSyntheticSourceID(clean)) return "";
    return clean;
}

/**
 * 卡片 → 块 ID 的旁路查询口（`Map` 或 `v2SourceIndex.getBlockIDByCardID` 一类轻量适配器都可）。
 * 返回值统一要过 `looksLikeBlockID` 形状校验，所以适配器不必自己过滤。
 */
export type CardBlockLookup = { get(cardID: string): string | undefined | null };

/** 只接受块形状的块 ID，其余（UUID、合成卡源、空串）一律丢弃。 */
function acceptBlockID(value: unknown): string {
    return looksLikeBlockID(value) ? value.trim() : "";
}

/**
 * 从原生评分事件解析真实块 ID（写 revlog、水蛭属性、文档温故覆盖都靠它，错一格就写到不存在的块上）。
 *
 * 解析顺序：显式 blockID / primaryBlockID / sourceBlockID（内核权威字段，原样采信）
 * → 队列登记的 cardID→blockID 映射 → 卡片 ID 本身是块形状（V1 原生卡语义）→ 卡源 ID。
 * 映射表与卡源 ID 两条「猜」出来的路径只接受思源块 ID 形状（14 位时间戳 + '-' + 7 位 base62）：
 * V2 的 cardID / sourceID 是实体 UUID，`lv-occlusion-<blockID>` 是合成卡源，
 * 它们一旦被当块 ID 落进 revlog，水蛭属性就会写到不存在的块上；猜不出就返回空串。
 */
export function resolveNativeBlockID(
    detail: Record<string, unknown> | null | undefined,
    cardID: string,
    sourceID: string,
    blockIdByCard?: CardBlockLookup,
): string {
    const d = detail ?? {};
    for (const key of ["blockID", "blockId", "primaryBlockID", "primaryBlockId", "sourceBlockID"] as const) {
        const raw = d[key];
        if (typeof raw === "string" && raw.trim()) return raw.trim();
    }
    if (blockIdByCard && cardID) {
        const accepted = acceptBlockID(blockIdByCard.get(cardID));
        if (accepted) return accepted;
    }
    if (cardID && cardBlockRegistry.has(cardID)) {
        const accepted = acceptBlockID(cardBlockRegistry.get(cardID));
        if (accepted) return accepted;
    }
    if (looksLikeBlockID(cardID)) return cardID.trim();
    // 卡源 ID 只在是块形状时沿用历史契约（3.9 快捷卡源以块 ID 为 source ID）；
    // V2 实体 UUID / `lv-` 合成卡源一律不当块 ID（P1：UUID 落进 revlog.blockID）。
    if (looksLikeBlockID(sourceID)) return sourceID.trim();
    return "";
}

export function normalizeFlashcardV2CardShown(detail: unknown): FlashcardV2CardShownEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = detail as Record<string, unknown>;
    const cardID = typeof d.cardID === "string" ? d.cardID.trim() : "";
    if (!cardID) return null;
    const shown: FlashcardV2CardShownEvent = {
        cardID,
        sourceID: typeof d.sourceID === "string" ? d.sourceID.trim() : "",
        sourceType: typeof d.sourceType === "string" ? d.sourceType.trim() : "",
        reviewSetID: typeof d.reviewSetID === "string" ? d.reviewSetID.trim() : "",
        reviewMode: typeof d.reviewMode === "string" ? d.reviewMode.trim() : "normal",
    };
    // 内核若在展示事件里带了块身份，顺手登记，后续评分/撤销事件就能落对 blockID。
    // 登记表只收块形状的块 ID，实体 UUID / 合成卡源绝不留脏。
    const blockID = resolveNativeBlockID(d, cardID, shown.sourceID);
    if (blockID) {
        if (looksLikeBlockID(blockID)) registerCardBlockID(cardID, blockID);
        return { ...shown, blockID };
    }
    return shown;
}

export function normalizeFlashcardV2RatingCompleted(
    detail: unknown,
    sourceIdByCard?: ReadonlyMap<string, string>,
    now = Date.now(),
    blockIdByCard?: CardBlockLookup,
): FlashcardV2RatingCompletedEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = detail as Record<string, unknown>;
    const cardID = typeof d.cardID === "string" ? d.cardID.trim() : "";
    if (!cardID) return null;
    const rawRating = d.rating;
    let rating: 1 | 2 | 3 | 4 | undefined;
    if (typeof rawRating === "string") {
        rating = V2_RATING_STRING_MAP[rawRating.trim().toLowerCase()];
    } else if (typeof rawRating === "number" && Number.isInteger(rawRating) && rawRating >= 1 && rawRating <= 4) {
        rating = rawRating as 1 | 2 | 3 | 4;
    }
    if (!rating) return null;
    const sourceID = (typeof d.sourceID === "string" && d.sourceID.trim())
        ? d.sourceID.trim()
        : (sourceIdByCard?.get(cardID) ?? "");
    // 块 ID 与卡源 ID 是两套身份：评分事件缺 blockID 时按队列映射/卡片形状解析，
    // 绝不把 sourceID（卡源实体 ID，可能是 lv-occlusion-<blockID> 合成串）当成块 ID 写进 revlog。
    const blockID = resolveNativeBlockID(d, cardID, sourceID, blockIdByCard);
    const reviewMode = typeof d.reviewMode === "string" ? d.reviewMode.trim() : "normal";
    const isReinforcement = Boolean(reviewMode && reviewMode !== "normal");
    const rawTs = Number(d.ts ?? d.reviewedAt ?? d.time);
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : now;
    return {
        cardID,
        deckID: typeof d.reviewSetID === "string" ? d.reviewSetID.trim() : (typeof d.deckID === "string" ? d.deckID.trim() : ""),
        blockID,
        sourceID,
        sourceType: typeof d.sourceType === "string" ? d.sourceType.trim() : "",
        rating,
        operationID: typeof d.operationID === "string" ? d.operationID.trim() : "",
        eventID: typeof d.eventID === "string" ? d.eventID.trim() : "",
        reviewMode,
        isReinforcement,
        buriedSiblingIDs: Array.isArray(d.buriedSiblingIDs) ? d.buriedSiblingIDs.map(String).filter(Boolean) : [],
        leechTagged: Boolean(d.leechTagged),
        ts,
    };
}

export function normalizeFlashcardV2Undone(detail: unknown): FlashcardV2UndoneEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = detail as Record<string, unknown>;
    const cardID = typeof d.cardID === "string" ? d.cardID.trim() : "";
    if (!cardID) return null;
    return {
        cardID,
        sourceID: typeof d.sourceID === "string" ? d.sourceID.trim() : "",
        eventID: typeof d.eventID === "string" ? d.eventID.trim() : "",
        reviewEventID: typeof d.reviewEventID === "string" ? d.reviewEventID.trim() : "",
        reviewMode: typeof d.reviewMode === "string" ? d.reviewMode.trim() : "normal",
    };
}

/**
 * 规范化一条原生事件；返回 null 表示事件不构成一次记账（缺卡 ID、非法评分）。
 * 宽容对象形状但严格字段类型：评分必须是 1-4 整数（或显式 skip 的 0）。
 */
export function normalizeNativeCardAction(detail: unknown, now = Date.now()): NativeRatingEvent | null {
    if (!detail || typeof detail !== "object") {
        return null;
    }
    const d = detail as Record<string, unknown>;
    const cardID = typeof d.cardID === "string" && d.cardID ? d.cardID : typeof d.id === "string" ? d.id : "";
    if (!cardID) {
        return null;
    }
    const action = typeof d.action === "string" ? d.action : "";
    const explicitSkip = action === "skip" || d.rating === 0 || d.level === 0;
    // 严格类型：评分字段必须是 number（字符串 "3" 等脏类型丢弃，AQ-5）
    const rawRating = typeof (d.rating ?? d.level) === "number" ? Number(d.rating ?? d.level) : NaN;
    let rating: 0 | 1 | 2 | 3 | 4;
    if (explicitSkip) {
        rating = 0;
    } else if (Number.isInteger(rawRating) && rawRating >= 1 && rawRating <= 4) {
        rating = rawRating as 1 | 2 | 3 | 4;
    } else {
        return null; // 5、-1、2.5 等非法定义为脏事件，丢弃并交给调用方记诊断
    }
    const rawTs = Number(d.ts ?? d.time);
    const timeEstimated = !Number.isFinite(rawTs) || rawTs <= 0;
    // V1 原生卡 cardID 即块 ID：缺 blockID 时按块形状回填，撤销/温故/水蛭属性才不会写空。
    const blockID = resolveNativeBlockID(d, cardID, typeof d.sourceID === "string" ? d.sourceID : "");
    return {
        cardID,
        deckID: typeof d.deckID === "string" ? d.deckID : "",
        blockID,
        rating,
        ts: timeEstimated ? now : rawTs,
        timeEstimated,
    };
}

/**
 * 幂等去重器（AQ-5）：eventId 命中即重复；无 eventId 时同卡在时间窗内只记一次。
 * 环形容量上限防止长期驻留膨胀。
 */
export class NativeEventDeduper {
    private readonly windowMs: number;
    private readonly capacity: number;
    private readonly byEvent = new Set<string>();
    private readonly byCard = new Map<string, number>();

    constructor(windowMs = 1000, capacity = 500) {
        this.windowMs = windowMs;
        this.capacity = capacity;
    }

    /** 预先登记已由插件侧提交的操作键（如 operationID / eventID），防止原生事件回推双计 */
    markSeen(keys: readonly (string | undefined | null)[], cardID?: string, ts = Date.now()): void {
        this.prune(ts);
        for (const k of keys) {
            if (typeof k === "string" && k) {
                this.byEvent.add(k);
            }
        }
        if (cardID) {
            this.byCard.set(cardID, ts);
        }
    }

    /** 多键（如 operationID + eventID）联合幂等去重：任一键命中即视为重复 */
    seenKeys(keys: readonly (string | undefined | null)[], cardID?: string, ts = Date.now()): boolean {
        this.prune(ts);
        const validKeys = keys.filter((k): k is string => typeof k === "string" && k.length > 0);
        for (const k of validKeys) {
            if (this.byEvent.has(k)) {
                // 把其余新键也补记进去，后续任意键回推都能命中
                for (const other of validKeys) this.byEvent.add(other);
                return true;
            }
        }
        if (validKeys.length === 0 && cardID) {
            const last = this.byCard.get(cardID);
            if (last !== undefined && ts - last < this.windowMs) {
                return true;
            }
        }
        for (const k of validKeys) {
            this.byEvent.add(k);
        }
        if (cardID) {
            this.byCard.set(cardID, ts);
        }
        return false;
    }

    /** true = 重复事件，应丢弃 */
    seen(eventId?: unknown, cardID?: string, ts = Date.now()): boolean {
        return this.seenKeys([typeof eventId === "string" ? eventId : undefined], cardID, ts);
    }

    private prune(now: number) {
        if (this.byEvent.size > this.capacity) {
            this.byEvent.clear();
        }
        if (this.byCard.size > this.capacity) {
            for (const [card, ts] of this.byCard) {
                if (now - ts >= this.windowMs) {
                    this.byCard.delete(card);
                }
            }
            if (this.byCard.size > this.capacity) {
                this.byCard.clear();
            }
        }
    }
}
