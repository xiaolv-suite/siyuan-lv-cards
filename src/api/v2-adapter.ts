/**
 * SiYuan v3.9 Flashcard V2 与 v3.1~v3.8 Riff 双轨适配层（仅在 lazy chunks 中加载，严禁进入主包）。
 */
import type { FlashcardV2State } from "./v2-contract";
import * as riffMod from "./riff";
import type { Rating, RiffDeck, RiffDueCard, RiffCardsData } from "./riff";
import {
    hasV2TransportAvailable,
    startFlashcardSession,
    getFlashcardSessionQueue,
    updateFlashcardSessionCard,
    reviewFlashcardV2,
    undoFlashcardReview,
    finishFlashcardSession,
    queryFlashcards,
    listFlashcardEntities,
    summarizeFlashcardReviewSets,
    getFlashcardStatistics,
    getFlashcardRenderModel,
    manageFlashcards,
    setFlashcardEditLater,
    setFlashcardReviewSetMemberships,
    saveFlashcardEntity,
    type FlashcardV2RenderModel,
} from "./v2-client";
import { openTab } from "siyuan";

const V2_RATING_NAMES: Record<Rating, "again" | "hard" | "good" | "easy"> = {
    1: "again",
    2: "hard",
    3: "good",
    4: "easy",
};

export { hasV2TransportAvailable };

export function isV2Active(v2State?: FlashcardV2State | null): boolean {
    return v2State === "Active";
}

export function getV2MigrationNotice(v2State?: FlashcardV2State | null): string | null {
    if (v2State === "LegacyDiverged") {
        return "检测到思源闪卡 V2 存在旧版同步写入分歧（LegacyDiverged），请先在思源原生闪卡面板完成增量迁移后再执行制卡或评分写入。";
    }
    if (v2State === "Preparing") {
        return "思源闪卡 V2 正在迁移准备中（Preparing），写入操作暂受保护，请稍候迁移完成后重试。";
    }
    return null;
}

function mapV2StateNumber(stateStr: unknown): number {
    const s = String(stateStr ?? "").toLowerCase();
    if (s === "learning" || s === "relearning") return 1;
    if (s === "review") return 2;
    return 0;
}

function makeOpId(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {}
    return `lv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface DualTrackDueCard extends RiffDueCard {
    stability?: number;
    difficulty?: number;
    retrievability?: number;
    due?: string | number;
    isV2Card?: boolean;
    v2SessionID?: string;
    v2StateRevisionID?: string;
    v2SourceID?: string;
    v2SourceType?: string;
    v2VariantKey?: string;
    v2VariantData?: Record<string, unknown>;
    v2OptionOrder?: string[];
    v2DynamicOptions?: Array<{ id: string; entityID: string; entityType: string }>;
    v2TagIDs?: string[];
}

export interface DualTrackDueResult {
    cards: DualTrackDueCard[];
    unreviewedCount: number;
    unreviewedNewCardCount: number;
    unreviewedOldCardCount: number;
    v2SessionID?: string;
}

export async function loadDueQueueDualTrack(params: {
    v2State?: FlashcardV2State | null;
    scopeKey: string;
    reviewedIDs?: string[];
    isCram?: boolean;
    includeBuried?: boolean;
    includeSuspended?: boolean;
    includePaused?: boolean;
    newLimit?: number;
    reviewLimit?: number;
}): Promise<DualTrackDueResult> {
    const { v2State, scopeKey, reviewedIDs = [], isCram = false } = params;
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return riffMod.getRiffDueCardsForScope(scopeKey, reviewedIDs);
    }

    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = startOfDay.getTime() + 86_400_000;
    const generatedSessionID = makeOpId();

    const payload: Record<string, unknown> = {
        operationID: makeOpId(),
        sessionID: generatedSessionID,
        now,
        reviewDayStart: startOfDay.getTime(),
        reviewDayEnd: endOfDay,
        reviewMode: isCram ? "reinforcement" : "normal",
        includeBuried: params.includeBuried ?? isCram,
        includeSuspended: params.includeSuspended ?? false,
        includePaused: params.includePaused ?? isCram,
    };
    if (scopeKey.startsWith("deck:")) {
        payload.reviewSetID = scopeKey.slice(5);
        if (params.newLimit !== undefined || isCram) {
            payload.newLimit = params.newLimit ?? 1000;
        }
        if (params.reviewLimit !== undefined || isCram) {
            payload.reviewLimit = params.reviewLimit ?? 1000;
        }
    } else {
        // 非指定卡包范围（全部/笔记本/文档）必须显式传递正整数限额，防止 Go 内核零值解码为 0 导致拉不到卡
        payload.newLimit = params.newLimit ?? (isCram ? 1000 : 200);
        payload.reviewLimit = params.reviewLimit ?? (isCram ? 1000 : 500);
        if (scopeKey.startsWith("notebook:")) {
            payload.query = {
                version: 1,
                root: { operator: "predicate", field: "notebookID", comparator: "equal", value: scopeKey.slice(9) },
            };
        } else if (scopeKey.startsWith("doc:")) {
            payload.query = {
                version: 1,
                root: { operator: "predicate", field: "rootID", comparator: "equal", value: scopeKey.slice(4) },
            };
        }
    }

    const sessionRes = await startFlashcardSession(payload);
    const sessionID = String((sessionRes as any)?.session?.id ?? (sessionRes as any)?.sessionID ?? generatedSessionID);
    if (!sessionID) {
        return riffMod.getRiffDueCardsForScope(scopeKey, reviewedIDs);
    }

    const queueRes = await getFlashcardSessionQueue({
        sessionID,
        now,
        reviewDayStart: startOfDay.getTime(),
        reviewDayEnd: endOfDay,
    });
    const reviewedSet = new Set(reviewedIDs);
    const rawCards = Array.isArray(queueRes?.cards) ? queueRes.cards : [];
    const cards: DualTrackDueCard[] = [];
    for (const item of rawCards) {
        const card = item?.card;
        const rs = item?.reviewState;
        const sc = item?.sessionCard;
        const cardID = String(card?.id ?? sc?.cardID ?? "");
        if (!cardID || reviewedSet.has(cardID)) continue;
        if (sc?.status === "reviewed" || sc?.status === "skipped") continue;
        const sourceID = String(card?.sourceID ?? "");
        const blockID = sourceID || cardID;
        cards.push({
            cardID,
            deckID: scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "",
            blockID,
            lapses: Number(rs?.lapses ?? 0),
            reps: Number(rs?.reps ?? 0),
            state: mapV2StateNumber(rs?.state),
            lastReview: Number(rs?.lastReview ?? 0),
            nextDues: {},
            stability: typeof rs?.stability === "number" ? rs.stability : undefined,
            difficulty: typeof rs?.difficulty === "number" ? rs.difficulty : undefined,
            retrievability: typeof (rs as any)?.retrievability === "number" ? (rs as any).retrievability : undefined,
            due: rs?.due,
            isV2Card: true,
            v2SessionID: sessionID,
            v2StateRevisionID: String(rs?.stateRevisionID ?? sc?.stateRevisionID ?? ""),
            v2SourceID: sourceID,
            v2VariantKey: card?.variantKey,
            v2VariantData: (card?.variantData && typeof card.variantData === "object") ? card.variantData : undefined,
            v2OptionOrder: Array.isArray(sc?.optionOrder) ? sc.optionOrder : undefined,
            v2DynamicOptions: Array.isArray(sc?.dynamicOptions) ? sc.dynamicOptions : undefined,
        });
    }
    const newCount = cards.filter(c => c.state === 0).length;
    return {
        cards,
        unreviewedCount: cards.length,
        unreviewedNewCardCount: newCount,
        unreviewedOldCardCount: cards.length - newCount,
        v2SessionID: sessionID,
    };
}

export async function finishV2SessionSafe(v2State: FlashcardV2State | null | undefined, sessionID?: string): Promise<void> {
    if (!isV2Active(v2State) || !sessionID || !hasV2TransportAvailable()) return;
    try {
        await finishFlashcardSession({ operationID: makeOpId(), sessionID, finishedAt: Date.now() });
    } catch { /* 旁路清理 */ }
}

export async function reviewCardDualTrack(params: {
    v2State?: FlashcardV2State | null;
    card: DualTrackDueCard;
    rating: Rating;
    reviewedIDs?: string[];
    isCram?: boolean;
    durationMs?: number;
    operationID?: string;
}): Promise<{ buriedSiblingIDs: string[]; leechTagged: boolean; operationID?: string; eventID?: string; nextStateRevisionID?: string }> {
    const { v2State, card, rating, reviewedIDs = [], isCram = false, durationMs = 0 } = params;
    if (!isV2Active(v2State) || !card?.isV2Card || !hasV2TransportAvailable()) {
        await riffMod.reviewRiffCard(card.deckID, card.cardID, rating, reviewedIDs);
        return { buriedSiblingIDs: [], leechTagged: false };
    }
    const operationID = params.operationID || makeOpId();
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const reviewDayStart = startOfDay.getTime();
    const reviewDayEnd = reviewDayStart + 86_400_000;
    const res = await reviewFlashcardV2({
        operationID,
        cardID: card.cardID,
        stateRevisionID: card.v2StateRevisionID || "",
        rating: V2_RATING_NAMES[rating],
        reviewedAt: now,
        reviewDayStart,
        reviewDayEnd,
        buryUntil: reviewDayEnd,
        durationMS: Math.max(0, Math.round(durationMs)),
        sessionID: card.v2SessionID || "",
        reviewSetID: card.deckID || undefined,
        reviewMode: isCram ? "reinforcement" : "normal",
    });
    const buriedSiblingIDs = Array.isArray((res as any)?.buriedSiblingIDs) ? (res as any).buriedSiblingIDs : [];
    const leechTagged = Boolean((res as any)?.leechTagged);
    const eventID = String((res as any)?.event?.eventID ?? (res as any)?.eventID ?? (res as any)?.reviewEventID ?? "");
    const nextStateRevisionID = String((res as any)?.reviewState?.stateRevisionID ?? (res as any)?.stateRevisionID ?? "");
    return {
        buriedSiblingIDs,
        leechTagged,
        operationID,
        eventID: eventID || undefined,
        nextStateRevisionID: nextStateRevisionID || undefined,
    };
}

export async function undoReviewDualTrack(params: {
    v2State?: FlashcardV2State | null;
    cardID: string;
    reviewEventID?: string;
}): Promise<boolean> {
    if (!isV2Active(params.v2State) || !params.reviewEventID || !hasV2TransportAvailable()) return false;
    await undoFlashcardReview({
        operationID: makeOpId(),
        reviewEventID: params.reviewEventID,
        cardID: params.cardID,
        undoneAt: Date.now(),
    });
    return true;
}

export async function queryCardsDualTrack(params: {
    v2State?: FlashcardV2State | null;
    deckID?: string;
    page?: number;
    pageSize?: number;
    state?: string;
    suspended?: boolean;
    tagID?: string;
    rootID?: string;
    sortBy?: "due" | "reps" | "interval" | "difficulty" | "stability";
    includeSuspended?: boolean;
}): Promise<RiffCardsData> {
    const deckID = params.deckID ?? "";
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.max(1, params.pageSize ?? 20);
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable()) {
        return riffMod.getRiffCards(deckID, page, pageSize);
    }

    const offset = (page - 1) * pageSize;
    const options: Record<string, unknown> = {
        now: Date.now(),
        includeInactive: false,
        includeSuspended: params.includeSuspended ?? true,
        includeBuried: true,
        includePaused: true,
        groupBySource: true,
        limit: pageSize + 1,
        offset,
    };
    if (params.sortBy) {
        options.sortBy = params.sortBy;
    }
    const payload: Record<string, unknown> = { options };
    const predicates: Array<Record<string, unknown>> = [];
    if (deckID) {
        predicates.push({ operator: "predicate", field: "reviewSetID", comparator: "equal", value: deckID });
    }
    if (params.tagID) {
        predicates.push({ operator: "predicate", field: "tagID", comparator: "equal", value: params.tagID });
    }
    if (params.rootID) {
        predicates.push({ operator: "predicate", field: "rootID", comparator: "equal", value: params.rootID });
    }
    if (params.state) {
        predicates.push({ operator: "predicate", field: "state", comparator: "equal", value: params.state });
    }
    if (typeof params.suspended === "boolean") {
        predicates.push({ operator: "predicate", field: "suspended", comparator: "equal", value: params.suspended });
    }
    if (predicates.length === 1) {
        payload.query = { version: 1, root: predicates[0] };
    } else if (predicates.length > 1) {
        payload.query = { version: 1, root: { operator: "and", children: predicates } };
    }

    const res = await queryFlashcards(payload);
    const rawItems = Array.isArray(res?.cards) ? res.cards : [];
    const hasExplicitTotal = typeof res?.total === "number" && Number.isFinite(res.total) && res.total >= 0;
    const hasMore = hasExplicitTotal ? (offset + pageSize < res.total!) : (rawItems.length > pageSize);
    const items = rawItems.slice(0, pageSize);

    const seen = new Set<string>();
    const blocks: RiffCardsData["blocks"] = [];
    for (const raw of items) {
        const item = raw as any;
        const card = item?.card ?? item;
        const rs = item?.reviewState;
        const refBlock = Array.isArray(item?.references)
            ? item.references.find((r: any) => r?.entityID && (!r?.entityType || r.entityType === "block"))?.entityID
            : undefined;
        const blockID = String(item?.sourceBlockID ?? refBlock ?? card?.sourceID ?? item?.sourceID ?? card?.id ?? "");
        if (!blockID || seen.has(blockID)) continue;
        seen.add(blockID);
        const tagIDs = Array.isArray(item?.effectiveTagIDs)
            ? item.effectiveTagIDs.map(String)
            : Array.isArray(item?.cardTagIDs)
                ? item.cardTagIDs.map(String)
                : [];
        blocks.push({
            id: blockID,
            rootID: typeof item?.sourceRootID === "string" ? item.sourceRootID : undefined,
            content: String(item?.sourceTitle || item?.sourcePath || item?.preview || card?.variantKey || blockID),
            hPath: typeof item?.sourcePath === "string" ? item.sourcePath : undefined,
            riffCard: {
                id: String(card?.id ?? blockID),
                cardID: String(card?.id ?? blockID),
                sourceID: String(card?.sourceID ?? blockID),
                sourceType: String(item?.sourceType ?? "quick"),
                deckID,
                state: mapV2StateNumber(rs?.state),
                reps: Number(rs?.reps ?? 0),
                lapses: Number(rs?.lapses ?? 0),
                due: rs?.due,
                stability: typeof rs?.stability === "number" ? rs.stability : undefined,
                difficulty: typeof rs?.difficulty === "number" ? rs.difficulty : undefined,
                retrievability: typeof rs?.retrievability === "number" ? rs.retrievability : undefined,
                suspended: Boolean(rs?.suspended),
                buriedUntil: typeof rs?.buriedUntil === "number" ? rs.buriedUntil : undefined,
                flag: typeof card?.flag === "number" ? card.flag : undefined,
                editLater: card?.editLater,
                tags: tagIDs,
            },
        });
    }
    const total = hasExplicitTotal
        ? Number(res.total)
        : (hasMore ? offset + items.length + 1 : offset + items.length);
    const pageCount = hasExplicitTotal
        ? Math.max(1, Math.ceil(total / pageSize))
        : (hasMore ? page + 1 : page);
    return { blocks, total, pageCount };
}

export async function listDecksDualTrack(v2State?: FlashcardV2State | null): Promise<RiffDeck[]> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return riffMod.getRiffDecks();
    }
    try {
        const res = await listFlashcardEntities({
            entityType: "reviewSet",
            options: { limit: 500, offset: 0 },
        });
        const entities = Array.isArray(res?.entities) ? res.entities.filter(e => !e?.deleted) : [];
        if (entities.length === 0) {
            return riffMod.getRiffDecks();
        }
        const ids = entities.map(e => String(e.entityID || e.payload?.id || "")).filter(Boolean);
        const sumRes = ids.length > 0
            ? await summarizeFlashcardReviewSets({ reviewSetIDs: ids, now: Date.now() }).catch(() => null)
            : null;
        const summaries = sumRes?.summaries ?? {};
        return entities.map(e => {
            const id = String(e.entityID || e.payload?.id || "");
            const sum = summaries[id];
            return {
                id,
                name: String(e.payload?.name ?? id),
                size: Number(sum?.cards ?? 0),
                created: String(e.payload?.createdAt ?? e.updatedAt ?? ""),
                updated: String(e.updatedAt ?? ""),
            };
        });
    } catch {
        return riffMod.getRiffDecks();
    }
}

/**
 * 只读总览探针：供主页/卡包管理/统计页安全读取到期数与总卡数，严禁调用 startSession 写库建会话！
 */
export async function summarizeV2OverviewDualTrack(
    v2State: FlashcardV2State | null | undefined,
    decks?: readonly RiffDeck[],
): Promise<{
    dueCount: number;
    newCount: number;
    oldCount: number;
    totalCards: number;
    perDeckSummary: Record<string, { cards: number; due: number }>;
}> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return { dueCount: 0, newCount: 0, oldCount: 0, totalCards: 0, perDeckSummary: {} };
    }
    const now = Date.now();
    const deckList = decks ? [...decks] : await listDecksDualTrack(v2State);
    const ids = deckList.map(d => d.id).filter(Boolean);
    const [sumRes, statsRes] = await Promise.all([
        ids.length > 0
            ? summarizeFlashcardReviewSets({ reviewSetIDs: ids, now }).catch(() => null)
            : Promise.resolve(null),
        fetchV2StatisticsSafe(),
    ]);
    const summaries = sumRes?.summaries ?? {};
    const perDeckSummary: Record<string, { cards: number; due: number }> = {};
    let sumDue = 0;
    let sumCards = 0;
    for (const d of deckList) {
        const s = summaries[d.id];
        const cards = Number(s?.cards ?? d.size ?? 0);
        const due = Number(s?.due ?? 0);
        perDeckSummary[d.id] = { cards, due };
        sumDue += due;
        sumCards += cards;
    }

    const overview = (statsRes?.overview ?? statsRes ?? {}) as Record<string, unknown>;
    const num = (k: string): number | undefined => {
        const v = Number(overview[k]);
        return Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    const statTotal = num("totalCards") ?? num("cardsCount") ?? num("total");
    const statDue = num("dueCards") ?? num("dueCount") ?? num("due");
    const statNew = num("newDueCards") ?? num("dueNewCards") ?? num("newCards");
    const statReview = num("reviewDueCards") ?? num("dueReviewCards") ?? num("oldCards");

    const dueCount = statDue ?? sumDue;
    const newCount = statNew !== undefined ? Math.min(dueCount, statNew) : 0;
    const oldCount = statReview !== undefined ? Math.min(dueCount, statReview) : Math.max(0, dueCount - newCount);
    const totalCards = statTotal ?? sumCards;

    return { dueCount, newCount, oldCount, totalCards, perDeckSummary };
}

export async function createReviewSetOrRiffDeck(v2State: FlashcardV2State | null | undefined, name: string): Promise<RiffDeck | null> {
    const clean = name.trim();
    if (!clean) return null;
    if (v2State === "Preparing" || v2State === "LegacyDiverged") {
        throw new Error(getV2MigrationNotice(v2State) ?? "V2 状态受保护，暂不允许新建卡组");
    }
    if (isV2Active(v2State) && hasV2TransportAvailable()) {
        const res = await saveFlashcardEntity({
            operationID: makeOpId(),
            entityType: "reviewSet",
            payload: { name: clean },
        });
        const id = String((res as any)?.entity?.entityID ?? (res as any)?.entityID ?? (res as any)?.id ?? "");
        if (!id) throw new Error("V2 saveEntity 未返回有效卡组 ID");
        return { id, name: clean, size: 0, created: String(Date.now()), updated: String(Date.now()) };
    }
    return riffMod.createRiffDeck(clean);
}

export async function setV2ReviewSetMembershipsSafe(reviewSetID: string, sourceIDs: string[], action: "add" | "remove" = "add"): Promise<boolean> {
    if (!reviewSetID || sourceIDs.length === 0 || !hasV2TransportAvailable()) return false;
    await setFlashcardReviewSetMemberships({
        operationID: makeOpId(),
        reviewSetID,
        sourceIDs,
        action,
        changedAt: Date.now(),
    });
    return true;
}

export async function fetchV2RenderModelSafe(cardID: string): Promise<FlashcardV2RenderModel | null> {
    if (!cardID || !hasV2TransportAvailable()) return null;
    try {
        return await getFlashcardRenderModel({ cardID, includeRatingIntervals: true });
    } catch {
        return null;
    }
}

export async function fetchV2StatisticsSafe(reviewSetID?: string): Promise<Record<string, any> | null> {
    if (!hasV2TransportAvailable()) return null;
    try {
        const payload: Record<string, unknown> = {
            now: Date.now(),
            futureDays: 30,
            timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
        };
        if (reviewSetID) payload.reviewSetID = reviewSetID;
        return await getFlashcardStatistics(payload);
    } catch {
        return null;
    }
}

export async function skipV2SessionCardSafe(params: {
    v2State?: FlashcardV2State | null;
    sessionID?: string;
    cardID: string;
}): Promise<boolean> {
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable() || !params.cardID) return false;
    if (!params.sessionID) return true;
    await updateFlashcardSessionCard({
        operationID: makeOpId(),
        sessionID: params.sessionID,
        cardID: params.cardID,
        status: "skipped",
        updatedAt: Date.now(),
    });
    return true;
}

export async function rescheduleV2CardsSafe(params: {
    v2State?: FlashcardV2State | null;
    cardIDs: string[];
    dueMs: number;
}): Promise<boolean> {
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable() || params.cardIDs.length === 0) return false;
    await manageFlashcards({
        operationID: makeOpId(),
        action: "reschedule",
        cardIDs: params.cardIDs,
        due: params.dueMs,
        changedAt: Date.now(),
    });
    return true;
}

export async function renameReviewSetOrRiffDeck(
    v2State: FlashcardV2State | null | undefined,
    deckID: string,
    name: string,
): Promise<void> {
    const clean = name.trim();
    if (!clean || !deckID) return;
    if (v2State === "Preparing" || v2State === "LegacyDiverged") {
        throw new Error(getV2MigrationNotice(v2State) ?? "V2 状态受保护，暂不允许重命名卡组");
    }
    if (isV2Active(v2State) && hasV2TransportAvailable()) {
        await saveFlashcardEntity({
            operationID: makeOpId(),
            entityType: "reviewSet",
            entityID: deckID,
            payload: { name: clean },
        });
        return;
    }
    await riffMod.renameRiffDeck(deckID, clean);
}

export async function removeReviewSetOrRiffDeck(
    v2State: FlashcardV2State | null | undefined,
    deckID: string,
): Promise<void> {
    if (!deckID) return;
    if (v2State === "Preparing" || v2State === "LegacyDiverged") {
        throw new Error(getV2MigrationNotice(v2State) ?? "V2 状态受保护，暂不允许解散卡组");
    }
    if (isV2Active(v2State) && hasV2TransportAvailable()) {
        await saveFlashcardEntity({
            operationID: makeOpId(),
            entityType: "reviewSet",
            entityID: deckID,
            deleted: true,
        });
        return;
    }
    await riffMod.removeRiffDeck(deckID);
}

export async function manageV2CardsSafe(action: string, cardIDs: string[], extra: Record<string, unknown> = {}): Promise<boolean> {
    if (!cardIDs.length || !hasV2TransportAvailable()) return false;
    await manageFlashcards({
        operationID: makeOpId(),
        action,
        cardIDs,
        changedAt: Date.now(),
        ...extra,
    });
    return true;
}

export async function setV2EditLaterSafe(cardIDs: string[], note?: string, enabled?: boolean): Promise<boolean> {
    const ids = cardIDs.map(id => String(id || "").trim()).filter(Boolean);
    if (!ids.length || !hasV2TransportAvailable()) return false;
    const isEnabled = typeof enabled === "boolean" ? enabled : Boolean(note && note.trim().length > 0);
    const changedAt = Date.now();
    for (const cardID of ids) {
        await setFlashcardEditLater({
            operationID: makeOpId(),
            cardID,
            enabled: isEnabled,
            note: note ?? "",
            changedAt,
        });
    }
    return true;
}

export function openNativeV2ReviewTab(options: { cardIDs?: string[]; reviewSetIDs?: string[]; reviewMode?: "normal" | "reinforcement" | "practice" }): boolean {
    try {
        if (typeof openTab !== "function") return false;
        const normalizedMode = options.reviewMode === "practice" || options.reviewMode === "reinforcement"
            ? "reinforcement"
            : "normal";
        void openTab({
            app: (typeof window !== "undefined" ? (window as any).siyuan?.ws?.app : undefined) as any,
            card: {
                type: "all",
                cardIDs: options.cardIDs,
                reviewSetIDs: options.reviewSetIDs,
                reviewMode: normalizedMode,
            } as any,
        });
        return true;
    } catch {
        return false;
    }
}
