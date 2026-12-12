/**
 * 卡包管理引擎（Deck Management & Legacy Ecosystem Sync）
 *
 * 统筹管理思源笔记全生态卡包资产：
 * 1. 思源本体原生卡包（RiffDecks）的全生命周期管理（创建、重命名、删除、清空、合并）；
 * 2. 存量与第三方插件卡包识别：
 *    - 思源原生块属性 `custom-riff-decks`
 *    - 社区闪卡插件属性 `custom-flashcard-deck` / `custom-deck` / `custom-card-deck` / `custom-card-group`
 *    - 标签化卡包 `#deck/*` / `#卡包/*` / `#卡组/*`
 *    - 未归组的孤儿闪卡（正文带 ==挖空== 或概念分隔符但未入组）
 * 3. 一键同步接入：将存量与第三方卡包无损对齐并注册为标准 Riff 卡组，纳入 FSRS 科学调度；
 * 4. 卡包合并与冗余空卡包批量清理。
 */

import type { RiffDeck } from "@/api/riff";
import { hasCardSourceMarker } from "./card-source";

export type DeckBadgeIcon = "graduation" | "book" | "home" | "check" | "flag" | "cards";

export type DeckCategory = "native" | "third-party" | "tag" | "orphan";

export interface ManagedDeckInfo {
    id: string;
    name: string;
    category: DeckCategory;
    cardCount: number;
    dueCount?: number;
    newCount?: number;
    synced: boolean;
    blockIDs: string[];
    sourceHint: string;
}

export interface DiscoveredLegacyDeck {
    name: string;
    category: DeckCategory;
    blockIDs: string[];
    sampleBlockContent?: string;
    sourcePlugin?: string;
}

export const SIYUAN_BUILTIN_DECK_ID = "20230218211946-2kw8jgx";

const ATTR_DECK_REGEXES = [
    /custom-riff-decks=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
    /custom-flashcard-deck=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
    /custom-deck=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
    /custom-card-deck=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
    /custom-card-group=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
    /custom-card-pack=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/,
];

const TAG_DECK_REGEX = /#(?:deck|卡包|卡组)\/([^\s#,]+)/;

/**
 * 从块 IAL 属性字符串中提取卡包标识（支持原生与第三方插件）
 */
export function extractDeckFromIal(ial: string): string | null {
    const list = extractDecksFromIal(ial);
    return list.length > 0 ? list[0] : null;
}

/**
 * 从块 IAL 属性中提取所有关联卡包（兼容思源原生逗号分隔的多卡包映射）
 */
export function extractDecksFromIal(ial: string): string[] {
    if (!ial) return [];
    const found: string[] = [];
    for (const reg of ATTR_DECK_REGEXES) {
        const m = ial.match(reg);
        if (m) {
            const rawVal = (m[1] ?? m[2] ?? m[3] ?? "").trim();
            if (rawVal) {
                // custom-riff-decks 是逗号分隔的多个卡包 ID
                const parts = rawVal.split(",").map(s => s.trim()).filter(Boolean);
                found.push(...parts);
            }
        }
    }
    return [...new Set(found)];
}

/**
 * 提取闪卡工具箱（sy-flashcard-toolbox-plugin）自定义卡片标题
 */
export function extractCustomRiffTitle(ial: string): string | null {
    if (!ial) return null;
    const m = ial.match(/custom-riff-title=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/) ||
              ial.match(/custom-card-title=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/);
    if (!m) return null;
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    return val || null;
}

/**
 * 从 Markdown 文本中提取标签化卡包名称（如 #deck/英语单词 或 #卡包/考研政治）
 */
export function extractDeckFromTags(markdown: string): string | null {
    if (!markdown) return null;
    const m = markdown.match(TAG_DECK_REGEX);
    return m ? m[1].trim() : null;
}

export interface RawScannedBlock {
    id: string;
    root_id?: string;
    markdown: string;
    ial: string;
}

/**
 * 扫描并分类存量与第三方插件卡包块
 */
export function discoverLegacyDecks(
    blocks: RawScannedBlock[],
    activeRiffDecks: RiffDeck[],
    options?: { v2CardBlockIDs?: ReadonlySet<string> | null },
): DiscoveredLegacyDeck[] {
    const v2CardBlockIDs = options?.v2CardBlockIDs ?? null;
    const activeDeckIdSet = new Set(activeRiffDecks.flatMap(d => [d.id.trim(), d.legacyDeckID?.trim() ?? ""].filter(Boolean)));
    const activeDeckNameSet = new Set(activeRiffDecks.map(d => d.name.trim().toLowerCase()));

    // 辅助检查某卡包标识（ID 或名称）是否已被原生 Riff 卡包收录
    const isAlreadyActive = (ref: string): boolean => {
        const clean = ref.trim();
        if (!clean) return true;
        if (activeDeckIdSet.has(clean)) return true;
        if (activeDeckNameSet.has(clean.toLowerCase())) return true;
        return false;
    };

    const deckMap = new Map<string, { category: DeckCategory; blockIDs: string[]; sample?: string; source?: string }>();
    const orphanBlockIDs: string[] = [];

    for (const b of blocks) {
        // 3.9 V2 新卡不写 custom-riff-decks，已入 V2 卡源的块不再参与条件未知的存量/孤儿扫描。
        if (v2CardBlockIDs?.has(b.id)) {
            continue;
        }
        const ialDecks = extractDecksFromIal(b.ial);
        const tagDeck = extractDeckFromTags(b.markdown);

        if (ialDecks.length > 0) {
            for (const deckRef of ialDecks) {
                const trimmedRef = deckRef.trim();
                const isBuiltin = trimmedRef === SIYUAN_BUILTIN_DECK_ID;
                const deckName = isBuiltin ? "思源默认内置卡组" : trimmedRef;

                // 如果已在活跃的原生卡组中（匹配 ID 或名称），已导入过的存量卡组不应再被识别
                if (isAlreadyActive(trimmedRef) || isAlreadyActive(deckName)) {
                    continue;
                }
                const ialStr = typeof b.ial === "string" ? b.ial : (b.ial ? JSON.stringify(b.ial) : "");
                const source = isBuiltin
                    ? "思源默认内置卡组"
                    : ialStr.includes("custom-flashcard-deck")
                    ? "SiYuanMemo / 第三方闪卡插件"
                    : ialStr.includes("custom-riff-decks")
                    ? "思源原生历史卡组"
                    : "第三方插件卡组";

                const existing = deckMap.get(deckName);
                if (existing) {
                    if (!existing.blockIDs.includes(b.id)) {
                        existing.blockIDs.push(b.id);
                    }
                } else {
                    deckMap.set(deckName, {
                        category: "third-party",
                        blockIDs: [b.id],
                        sample: b.markdown.slice(0, 60),
                        source,
                    });
                }
            }
        } else if (tagDeck) {
            const deckName = tagDeck.trim();
            // 如果标签卡包名称已存在同名活跃原生卡包，不重复识别
            if (isAlreadyActive(deckName)) {
                continue;
            }
            const existing = deckMap.get(deckName);
            if (existing) {
                if (!existing.blockIDs.includes(b.id)) {
                    existing.blockIDs.push(b.id);
                }
            } else {
                deckMap.set(deckName, {
                    category: "tag",
                    blockIDs: [b.id],
                    sample: b.markdown.slice(0, 60),
                    source: "标签卡组 (#deck/...)",
                });
            }
        } else if (/(?<!=)==(?!=)/.test(b.markdown) && !hasCardSourceMarker(b.ial)) {
            // 未归组的孤儿闪卡（正文带挖空但无任何卡组关联）
            orphanBlockIDs.push(b.id);
        }
    }

    const result: DiscoveredLegacyDeck[] = [];

    for (const [name, info] of deckMap.entries()) {
        if (isAlreadyActive(name)) {
            continue;
        }
        result.push({
            name,
            category: info.category,
            blockIDs: info.blockIDs,
            sampleBlockContent: info.sample,
            sourcePlugin: info.source,
        });
    }

    if (orphanBlockIDs.length > 0) {
        result.push({
            name: "未归组闪卡",
            category: "orphan",
            blockIDs: orphanBlockIDs,
            sampleBlockContent: "包含正文 ==挖空== 但尚未加入任何卡组的存量闪卡",
            sourcePlugin: "正文挖空卡片",
        });
    }

    return result;
}

export interface DeckSyncHelpers {
    getRiffDecks: () => Promise<RiffDeck[]>;
    createRiffDeck: (name: string) => Promise<RiffDeck>;
    addRiffCards: (deckID: string, blockIDs: string[]) => Promise<any>;
}

/** 内核 addRiffCards 单请求写入上限：超大卡包（如"未归组闪卡"全量孤儿块）一次性 POST
 *  可能触发内核请求体超限或长事务超时，按 200 块/批顺序写入，任何一批失败立即中断。 */
const ADD_RIFF_CARDS_CHUNK_SIZE = 200;

async function addRiffCardsChunked(
    addRiffCards: (deckID: string, blockIDs: string[]) => Promise<any>,
    deckID: string,
    blockIDs: readonly string[],
): Promise<number> {
    let added = 0;
    for (let i = 0; i < blockIDs.length; i += ADD_RIFF_CARDS_CHUNK_SIZE) {
        const chunk = blockIDs.slice(i, i + ADD_RIFF_CARDS_CHUNK_SIZE);
        await addRiffCards(deckID, chunk);
        added += chunk.length;
    }
    return added;
}

/**
 * 将发现的第三方/存量卡包一键接入并同步为思源原生 RiffDeck
 */
export async function syncDiscoveredDeckToRiff(
    discovered: DiscoveredLegacyDeck,
    helpers: DeckSyncHelpers,
): Promise<{ deckID: string; deckName: string; addedCount: number }> {
    const existingDecks = await helpers.getRiffDecks();
    const discoveredRef = discovered.name.trim();
    let target = existingDecks.find(d =>
        d.name.trim().toLowerCase() === discoveredRef.toLowerCase()
        || d.id.trim() === discoveredRef
        || d.legacyDeckID?.trim() === discoveredRef
    );

    if (!target) {
        target = await helpers.createRiffDeck(discovered.name);
    }

    let addedCount = 0;
    if (discovered.blockIDs.length > 0) {
        addedCount = await addRiffCardsChunked(helpers.addRiffCards, target.id, discovered.blockIDs);
    }

    return {
        deckID: target.id,
        deckName: target.name,
        addedCount,
    };
}

export interface DeckMergeHelpers {
    getRiffCards: (deckID: string, page: number, pageSize: number) => Promise<{ blocks: { id: string }[]; total: number }>;
    addRiffCards: (deckID: string, blockIDs: string[]) => Promise<any>;
    removeRiffDeck?: (deckID: string) => Promise<any>;
}

/**
 * 合并卡包：将源卡包内的所有卡片并入目标卡包，并可选删除源卡包
 */
export async function mergeRiffDecks(
    sourceDeckID: string,
    targetDeckID: string,
    helpers: DeckMergeHelpers,
    options?: { deleteSourceDeck?: boolean; maxPages?: number },
): Promise<{ mergedCount: number; truncated?: boolean }> {
    if (!sourceDeckID || !targetDeckID || sourceDeckID === targetDeckID) {
        return { mergedCount: 0 };
    }

    // 分页获取源卡包全部卡片（直到真实耗尽；若触及安全上限仍有剩余页，严禁删除源卡包）
    const allBlockIDs: string[] = [];
    const seenBlockIDs = new Set<string>();
    const PAGE_SIZE = 50;
    const MAX_PAGES = Math.max(1, options?.maxPages ?? 10000);
    let page = 1;
    let truncated = false;
    while (page <= MAX_PAGES) {
        const resp = await helpers.getRiffCards(sourceDeckID, page, PAGE_SIZE);
        if (!resp || !resp.blocks || resp.blocks.length === 0) break;
        let addedThisPage = 0;
        for (const b of resp.blocks) {
            if (b.id && !seenBlockIDs.has(b.id)) {
                seenBlockIDs.add(b.id);
                allBlockIDs.push(b.id);
                addedThisPage++;
            }
        }
        const total = Number(resp.total);
        if (Number.isFinite(total) && total > 0) {
            if (allBlockIDs.length >= total) break;
        } else if (resp.blocks.length < PAGE_SIZE) {
            break;
        }
        if (addedThisPage === 0) {
            break;
        }
        if (page === MAX_PAGES) {
            const hasMore = (Number.isFinite(total) && total > 0)
                ? allBlockIDs.length < total
                : resp.blocks.length >= PAGE_SIZE;
            if (hasMore) {
                truncated = true;
            }
            break;
        }
        page++;
    }

    let mergedCount = 0;
    if (allBlockIDs.length > 0) {
        mergedCount = await addRiffCardsChunked(helpers.addRiffCards, targetDeckID, allBlockIDs);
    }

    if (options?.deleteSourceDeck && helpers.removeRiffDeck && !truncated && mergedCount === allBlockIDs.length) {
        await helpers.removeRiffDeck(sourceDeckID);
    }

    return { mergedCount, ...(truncated ? { truncated: true } : {}) };
}

/**
 * V2 卡组合并的双轨辅助（不经制卡网关）
 */
export interface DeckMergeV2Helpers {
    /** 读取源卡组一页的卡片身份：一张卡一行（同源多卡各自一行，cardID 必填） */
    readCardsPage: (deckID: string, page: number, pageSize: number) => Promise<{
        cards: { cardID: string; blockID?: string }[];
        total: number;
        pageCount?: number;
    }>;
    /** 直调原生成员关系写入（include/exclude），绝不经过 createQuickSources 制卡网关 */
    setMemberships: (deckID: string, cardIDs: string[], mode: "include" | "exclude") => Promise<unknown>;
    removeDeck?: (deckID: string) => Promise<unknown>;
}

export interface MergeV2Result {
    /** 并入目标卡组的卡片数（按 cardID 计） */
    mergedCount: number;
    /** 源卡组被读取到的卡片总数（含同源兄弟卡） */
    sourceCardCount: number;
    /** 涉及的不同源块数（用于向用户说明「同源多卡」） */
    sourceBlockCount: number;
    truncated?: boolean;
}

/**
 * V2 合并卡组：把源卡组的**每一张卡**（按 cardID，不按 blockID 折叠）直调
 * `setReviewSetMemberships` 并入目标卡组。
 *
 * 为什么不再走 `enrollCardsDualTrack` 制卡网关：
 * 1. 网关会先跑 `validateRiffCardEntries` 结构门禁，合并一个含图片遮挡/属性问答/选择/超块的
 *    卡组时会被判「格式不合格」整单失败——这些卡本来就已经存在，根本不需要再校验建源；
 * 2. 网关按 blockID 建源，同源多卡（1 源 3 卡）会只保住 1 张，其余卡在源卡组被解散后变成孤儿；
 * 3. 已存在的卡再走一次制卡链路有概率被重建 cardID，排期与旗标随之丢失。
 *
 * 纯编排：所有 IO 经 helpers 注入，node 可单测；分页未读尽（truncated）时**绝不删除源卡组**。
 */
export async function mergeV2ReviewSets(
    sourceDeckID: string,
    targetDeckID: string,
    helpers: DeckMergeV2Helpers,
    options?: { deleteSourceDeck?: boolean; maxPages?: number; pageSize?: number },
): Promise<MergeV2Result> {
    if (!sourceDeckID || !targetDeckID || sourceDeckID === targetDeckID) {
        return { mergedCount: 0, sourceCardCount: 0, sourceBlockCount: 0 };
    }

    const PAGE_SIZE = Math.max(1, options?.pageSize ?? 100);
    const MAX_PAGES = Math.max(1, options?.maxPages ?? 10000);
    const cardIDs: string[] = [];
    const seenCards = new Set<string>();
    const blockIDs = new Set<string>();
    let truncated = false;

    for (let page = 1; page <= MAX_PAGES; page++) {
        const resp = await helpers.readCardsPage(sourceDeckID, page, PAGE_SIZE);
        const rows = Array.isArray(resp?.cards) ? resp.cards : [];
        if (rows.length === 0) break;
        let added = 0;
        for (const row of rows) {
            const cardID = String(row?.cardID ?? "").trim();
            const blockID = String(row?.blockID ?? "").trim();
            if (blockID) blockIDs.add(blockID);
            if (!cardID || seenCards.has(cardID)) continue;
            seenCards.add(cardID);
            cardIDs.push(cardID);
            added++;
        }
        const total = Number(resp?.total);
        const pageCount = Number(resp?.pageCount);
        const knownPages = Number.isFinite(pageCount) && pageCount > 0 ? pageCount : Infinity;
        if (page >= knownPages) break;
        if (Number.isFinite(total) && total > 0) {
            if (seenCards.size >= total) break;
        } else if (rows.length < PAGE_SIZE) {
            break;
        }
        if (added === 0) break; // 内核返回重复页：视为已读到末尾，避免死循环
        if (page === MAX_PAGES) truncated = true;
    }

    let mergedCount = 0;
    if (cardIDs.length > 0) {
        await helpers.setMemberships(targetDeckID, cardIDs, "include");
        mergedCount = cardIDs.length;
    }

    if (options?.deleteSourceDeck && helpers.removeDeck && !truncated && mergedCount === cardIDs.length) {
        await helpers.removeDeck(sourceDeckID);
    }

    return {
        mergedCount,
        sourceCardCount: cardIDs.length,
        sourceBlockCount: blockIDs.size,
        ...(truncated ? { truncated: true } : {}),
    };
}

/**
 * 筛选出卡片数量为 0 的冗余空卡包
 */
export function findEmptyDecks(decks: RiffDeck[]): RiffDeck[] {
    return decks.filter(d => (d.size ?? 0) === 0);
}

export const PINNED_DECKS_STORAGE_KEY = "lv-cards.pinned-decks";
export const DECK_SORT_STORAGE_KEY = "lv-cards.deck-sort-mode";

export type DeckSortMode = "default" | "size-desc" | "name-asc" | "review-desc";

/** 卡组排序所需的最小字段（RiffDeck / 树节点 deck 均满足）。 */
export interface DeckSortable {
    id: string;
    name: string;
    size?: number;
}

/**
 * 中文卡组名排序口径：显式 `zh-CN`（拼音序），并开启数字序号感知，
 * 让「卡包2」排在「卡包10」前。显式 locale 避免不同设备系统语言导致顺序漂移。
 */
export const deckNameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function compareDeckName(a: Pick<DeckSortable, "name">, b: Pick<DeckSortable, "name">): number {
    return deckNameCollator.compare(a.name, b.name);
}

/** deckID -> 最近一次正式评分时间戳（ms）；无记录返回 null/undefined。 */
export type DeckLastReviewedLookup = (deckID: string) => number | null | undefined;

/**
 * 卡组排序比较器（纯函数）。
 * - size-desc：卡片数降序，数量相同按名称升序。
 * - name-asc：名称升序（zh-CN 拼音 + 数字感知）。
 * - review-desc：最近复习时间新→旧，从未复习的排最后，时间相同按名称升序。
 * - default：返回 0，保留调用方的既有顺序（目录树按 orderMap，网格按输入顺序）。
 * 返回 0 时由 `Array.prototype.sort` 的稳定语义保留原相对顺序。
 */
export function compareDecksBySortMode(
    a: DeckSortable,
    b: DeckSortable,
    sortMode: DeckSortMode = "default",
    lastReviewedAt?: DeckLastReviewedLookup,
): number {
    if (sortMode === "size-desc") {
        const bySize = (b.size ?? 0) - (a.size ?? 0);
        return bySize !== 0 ? bySize : compareDeckName(a, b);
    }
    if (sortMode === "name-asc") {
        return compareDeckName(a, b);
    }
    if (sortMode === "review-desc") {
        const aAt = lastReviewedAt?.(a.id) ?? 0;
        const bAt = lastReviewedAt?.(b.id) ?? 0;
        if (aAt !== bAt) return bAt - aAt;
        return compareDeckName(a, b);
    }
    return 0;
}

/**
 * 读取置顶卡包 ID 列表（CF-05）
 */
export function loadPinnedDeckIds(storage?: Storage): string[] {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (!s) return [];
    try {
        const raw = s.getItem(PINNED_DECKS_STORAGE_KEY);
        if (!raw) return [];
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
    } catch {
        return [];
    }
}

/**
 * 保存置顶卡包 ID 列表
 */
export function savePinnedDeckIds(ids: string[], storage?: Storage): void {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (!s) return;
    try {
        s.setItem(PINNED_DECKS_STORAGE_KEY, JSON.stringify(ids));
    } catch { /* 旁路 */ }
}

/**
 * 切换某卡包的置顶状态
 */
export function togglePinnedDeckId(ids: string[], deckId: string, storage?: Storage): string[] {
    const set = new Set(ids);
    if (set.has(deckId)) {
        set.delete(deckId);
    } else {
        set.add(deckId);
    }
    const next = Array.from(set);
    savePinnedDeckIds(next, storage);
    return next;
}

/**
 * 卡包列表按置顶与排序模式重排（置顶优先排在前列）。
 * sortMode 为 default 时保持输入顺序；其余模式在每个置顶分组内按统一比较器排序。
 */
export function sortDecksWithPins<T extends DeckSortable>(
    decks: T[],
    pinnedIds: string[],
    sortMode: DeckSortMode = "default",
    lastReviewedAt?: DeckLastReviewedLookup,
): T[] {
    const pinSet = new Set(pinnedIds);
    const pinned: T[] = [];
    const unpinned: T[] = [];
    for (const d of decks) {
        if (pinSet.has(d.id)) pinned.push(d);
        else unpinned.push(d);
    }

    const sortFn = (a: T, b: T) => compareDecksBySortMode(a, b, sortMode, lastReviewedAt);

    pinned.sort(sortFn);
    unpinned.sort(sortFn);
    return [...pinned, ...unpinned];
}

export interface DeckClusterNode<T extends { id: string; name: string; size?: number }> {
    prefix: string;
    isGroup: boolean;
    totalSize: number;
    decks: T[];
}

/**
 * 识别卡包名称中的斜杠分级命名（如「考研/数学/高数」），按顶层前缀聚类（CF-02）
 */
export function clusterDecksBySlash<T extends { id: string; name: string; size?: number }>(
    decks: T[]
): DeckClusterNode<T>[] {
    const groups = new Map<string, T[]>();
    const rootOrder: string[] = [];

    for (const d of decks) {
        const parts = d.name.split("/").map(p => p.trim()).filter(Boolean);
        if (parts.length > 1) {
            const rootPrefix = parts[0];
            let list = groups.get(rootPrefix);
            if (!list) {
                list = [];
                groups.set(rootPrefix, list);
                rootOrder.push(rootPrefix);
            }
            list.push(d);
        } else {
            const key = `__single__:${d.id}`;
            groups.set(key, [d]);
            rootOrder.push(key);
        }
    }

    const clusters: DeckClusterNode<T>[] = [];
    for (const key of rootOrder) {
        const list = groups.get(key) ?? [];
        if (key.startsWith("__single__:")) {
            const d = list[0];
            clusters.push({
                prefix: d.name,
                isGroup: false,
                totalSize: d.size ?? 0,
                decks: [d],
            });
        } else {
            const totalSize = list.reduce((sum, d) => sum + (d.size ?? 0), 0);
            clusters.push({
                prefix: key,
                isGroup: list.length > 1,
                totalSize,
                decks: list,
            });
        }
    }
    return clusters;
}

export type EcosystemOrigin = "exam" | "glean" | "home" | "checkin" | "none";

export interface DeckEcosystemBadge {
    origin: EcosystemOrigin;
    label: string;
    icon: DeckBadgeIcon;
    colorTone: "brand" | "info" | "warning" | "success";
    actionLabel?: string;
}

/**
 * 识别卡包所属的小驴家族生态来源（如小驴考试、小驴拾遗、小驴管家等）
 */
export function getDeckEcosystemBadge(deckName: string): DeckEcosystemBadge | null {
    const trimmed = (deckName || "").trim();
    if (
        trimmed.startsWith("小驴考试/") ||
        trimmed === "小驴考试" ||
        trimmed === "小驴考试错题回炉" ||
        trimmed.startsWith("小驴考试错题回炉/") ||
        trimmed.startsWith("siyuan-exam/")
    ) {
        return {
            origin: "exam",
            label: "小驴考试",
            icon: "graduation",
            colorTone: "brand",
            actionLabel: "考试台",
        };
    }
    if (trimmed === "拾遗卡片" || trimmed.startsWith("拾遗卡片/") || trimmed.startsWith("小驴拾遗/")) {
        return {
            origin: "glean",
            label: "小驴拾遗",
            icon: "book",
            colorTone: "info",
        };
    }
    if (trimmed.startsWith("小驴管家/") || trimmed.startsWith("管家备忘")) {
        return {
            origin: "home",
            label: "小驴管家",
            icon: "home",
            colorTone: "warning",
        };
    }
    if (trimmed.startsWith("小驴打卡/") || trimmed.startsWith("打卡")) {
        return {
            origin: "checkin",
            label: "小驴打卡",
            icon: "check",
            colorTone: "success",
        };
    }
    return null;
}


