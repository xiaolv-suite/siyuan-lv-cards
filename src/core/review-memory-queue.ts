/**
 * 本场内存队列的「即时出队」纯函数（WO-05 ③）。
 *
 * 场景：思源 3.9 `reviewCard` 回执会在埋藏同源兄弟卡后返回 `buriedSiblingIDs`，
 * 但本场队列是该回执之前拉的——被埋的兄弟卡还躺在 queue / 延迟重现队列 / Cram 子集里，
 * 翻过去就把刚评所的答案剧透了。这里只做内存剔除，不评分、不跳过、不改内核 due。
 */

export interface MemoryQueueLists<T> {
    queue: readonly T[];
    /** 延迟重现队列：元素形如 { card: T, dueAt } */
    pending: readonly { card: T }[];
    /** Cram 突击子集：未进入 Cram 时为 null */
    subset: readonly T[] | null;
}

export interface MemoryQueueEviction<T> {
    queue: T[];
    pending: { card: T }[];
    subset: T[] | null;
    /** 实际从内存里剔掉的卡片张数（跨三个列表计数，同卡只算一次） */
    removed: number;
    /** 被剔除的卡片 ID（去重、稳定顺序） */
    removedCardIDs: string[];
}

/**
 * 从三个内存列表里剔除指定卡片。
 * 无命中时原样返回入参引用，调用方可用引用相等判断是否需要重排 DOM/重算 derived。
 */
export function evictCardsFromMemoryQueue<T>(
    lists: MemoryQueueLists<T>,
    cardIDs: readonly string[],
    getCardID: (card: T) => string,
): MemoryQueueEviction<T> {
    const drop = new Set(cardIDs.map(id => String(id ?? "").trim()).filter(Boolean));
    if (drop.size === 0) {
        return {
            queue: [...lists.queue],
            pending: [...lists.pending],
            subset: lists.subset ? [...lists.subset] : null,
            removed: 0,
            removedCardIDs: [],
        };
    }
    const removedIds = new Set<string>();
    const filterList = <L extends readonly T[]>(list: L): T[] => {
        const kept: T[] = [];
        for (const item of list) {
            const id = String(getCardID(item) ?? "").trim();
            if (id && drop.has(id)) {
                removedIds.add(id);
                continue;
            }
            kept.push(item);
        }
        return kept;
    };
    const queue = filterList(lists.queue);
    const pendingCards: { card: T }[] = [];
    for (const entry of lists.pending) {
        const id = String(getCardID(entry.card) ?? "").trim();
        if (id && drop.has(id)) {
            removedIds.add(id);
            continue;
        }
        pendingCards.push(entry);
    }
    const subset = lists.subset ? filterList(lists.subset) : null;
    return {
        queue,
        pending: pendingCards,
        subset,
        removed: removedIds.size,
        removedCardIDs: [...removedIds],
    };
}
