/**
 * 卡组目录变更的跨页面失效信号。
 *
 * 卡组列表没有全局 store：制卡页、闪卡管理器、卡组管理页各自持有快照。
 * 任一入口新建/重命名/移动/删除卡组后，通过 document 级 CustomEvent 通知其它
 * 已挂载页面标记过期，并在选择器打开/聚焦时重新拉取，避免「新建卡组后回到
 * 制卡页仍是旧列表」。
 *
 * 用 DOM 事件而非模块单例：hub / dialogs / review 是独立 chunk，模块实例可能
 * 各有一份，只有 document 事件能跨 chunk 送达。
 */

export const DECK_LIST_CHANGED_EVENT = "lv-cards:deck-list-changed";

export type DeckListChangeKind = "create" | "rename" | "move" | "delete" | "merge" | "import";

export interface DeckListChangedDetail {
    kind: DeckListChangeKind;
    /** 相关卡组 ID（删除源卡组、新建卡组等场景可省略）。 */
    deckID?: string;
    /** 毫秒时间戳，消费方可据此去重/排序。 */
    ts: number;
}

export type DeckListChangeListener = (detail: DeckListChangedDetail) => void;

/** 广播一次卡组目录变更；无 DOM（SSR/纯状态测试）时静默跳过。 */
export function emitDeckListChanged(kind: DeckListChangeKind, deckID = ""): void {
    if (typeof document === "undefined" || typeof CustomEvent === "undefined") return;
    const detail: DeckListChangedDetail = {
        kind,
        ts: Date.now(),
        ...(deckID ? { deckID } : {}),
    };
    document.dispatchEvent(new CustomEvent<DeckListChangedDetail>(DECK_LIST_CHANGED_EVENT, { detail }));
}

/** 订阅卡组目录变更，返回取消订阅函数。 */
export function subscribeDeckListChanged(listener: DeckListChangeListener): () => void {
    if (typeof document === "undefined") return () => {};
    const handler = (event: Event): void => {
        const detail = (event as CustomEvent<DeckListChangedDetail>).detail;
        if (!detail || typeof detail.kind !== "string") return;
        listener(detail);
    };
    document.addEventListener(DECK_LIST_CHANGED_EVENT, handler);
    return () => document.removeEventListener(DECK_LIST_CHANGED_EVENT, handler);
}

/**
 * 列表刷新闸门：把「事件置脏」与「打开/聚焦时节流刷新」收敛成可测试的纯状态。
 * - 初始为脏（首次挂载必须拉一次）；
 * - 加载成功后 markLoaded() 清零；
 * - 变更事件 markDirty()，下一次交互强制刷新；
 * - 超过 minIntervalMs 未刷新时，普通聚焦也会补一次，兜住漏事件。
 */
export interface DeckListRefreshGate {
    markDirty(): void;
    markLoaded(at?: number): void;
    isDirty(): boolean;
    shouldRefresh(at?: number): boolean;
}

export function createDeckListRefreshGate(
    minIntervalMs = 1500,
    now: () => number = Date.now,
): DeckListRefreshGate {
    let dirty = true;
    let lastLoadedAt = 0;
    return {
        markDirty(): void {
            dirty = true;
        },
        markLoaded(at: number = now()): void {
            dirty = false;
            lastLoadedAt = at;
        },
        isDirty(): boolean {
            return dirty;
        },
        shouldRefresh(at: number = now()): boolean {
            return dirty || at - lastLoadedAt >= minIntervalMs;
        },
    };
}
