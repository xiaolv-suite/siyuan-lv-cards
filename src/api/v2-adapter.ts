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
    previewFlashcardReviewSet,
    queryFlashcards,
    getFlashcardEntity,
    listFlashcardEntities,
    mutateFlashcardEntities,
    deleteFlashcardReviewSet,
    summarizeFlashcardReviewSets,
    getFlashcardStatistics,
    getFlashcardRenderModel,
    manageFlashcards,
    manageFlashcardSourceLifecycle,
    setFlashcardEditLater,
    setFlashcardReviewSetMemberships,
    type FlashcardV2RenderModel,
} from "./v2-client";
import { resolveV2BlockID } from "../core/v2-face-renderer";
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
    v2HasBlockRef?: boolean;
    v2SourceTitle?: string;
    v2Front?: string;
    v2Back?: string;
    v2VariantKey?: string;
    v2VariantData?: Record<string, unknown>;
    v2OptionOrder?: string[];
    v2DynamicOptions?: Array<{ id: string; entityID: string; entityType: string }>;
    v2TagIDs?: string[];
}

function extractV2FrontBackText(item: any, card: any): { v2Front?: string; v2Back?: string } {
    const vd = (card?.variantData && typeof card.variantData === "object") ? card.variantData : undefined;
    const pluginData = (item?.source?.pluginData && typeof item.source.pluginData === "object") ? item.source.pluginData : undefined;
    const pick = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const v2Front =
        pick(item?.front) ??
        pick(card?.front) ??
        pick(vd?.front) ??
        pick(vd?.question) ??
        pick(vd?.prompt) ??
        pick(pluginData?.front) ??
        pick(pluginData?.question);
    const v2Back =
        pick(item?.back) ??
        pick(card?.back) ??
        pick(vd?.back) ??
        pick(vd?.answer) ??
        pick(pluginData?.back) ??
        pick(pluginData?.answer);
    return {
        ...(v2Front ? { v2Front } : {}),
        ...(v2Back ? { v2Back } : {}),
    };
}

const V2_DETAIL_ENRICH_DEADLINE_MS = 1500;
const V2_DETAIL_ENRICH_CONCURRENCY = 3;

export async function fetchV2CardDetailsMap(
    cardIDs: string[],
    now: number,
    options?: { deadlineMs?: number; concurrency?: number },
): Promise<Map<string, any>> {
    const detailByCardID = new Map<string, any>();
    const uniqueIDs = [...new Set(cardIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (uniqueIDs.length === 0) return detailByCardID;

    const deadlineMs = Math.max(50, options?.deadlineMs ?? V2_DETAIL_ENRICH_DEADLINE_MS);
    const concurrency = Math.max(1, options?.concurrency ?? V2_DETAIL_ENRICH_CONCURRENCY);
    const deadlineAt = Date.now() + deadlineMs;
    const chunkSize = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIDs.length; i += chunkSize) {
        chunks.push(uniqueIDs.slice(i, i + chunkSize));
    }

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < chunks.length) {
            const remaining = deadlineAt - Date.now();
            if (remaining <= 0) break;
            const chunk = chunks[nextIndex++];
            let timer: ReturnType<typeof setTimeout> | null = null;
            try {
                const reqPromise = queryFlashcards({
                    query: {
                        version: 1,
                        root: chunk.length === 1
                            ? { operator: "predicate", field: "cardID", comparator: "equal", value: chunk[0] }
                            : { operator: "predicate", field: "cardID", comparator: "in", value: chunk },
                    },
                    options: {
                        now,
                        includeInactive: false,
                        includeSuspended: true,
                        includeBuried: true,
                        includePaused: true,
                        groupBySource: false,
                        limit: chunk.length,
                        offset: 0,
                    },
                }, {
                    timeoutMs: remaining,
                    retries: 0,
                    latestKey: "",
                }).catch(() => null);
                const timeoutPromise = new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), remaining);
                });
                const detailRes = await Promise.race([reqPromise, timeoutPromise]);
                for (const d of (detailRes?.cards ?? []) as any[]) {
                    const cid = String(d?.card?.id ?? d?.id ?? "").trim();
                    if (cid) detailByCardID.set(cid, d);
                }
            } catch {
                // 单批失败立即继续下一批，不阻断复习队列加载
            } finally {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
            }
        }
    };

    const workerCount = Math.min(concurrency, chunks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return detailByCardID;
}

function mergeNonEmptyObjectFields(targetObj: Record<string, unknown>, detailObj: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(detailObj)) {
        if (v === undefined || v === null || v === "") continue;
        const existing = targetObj[k];
        if (v && typeof v === "object" && !Array.isArray(v)) {
            if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
                targetObj[k] = { ...(v as Record<string, unknown>) };
            } else {
                mergeNonEmptyObjectFields(existing as Record<string, unknown>, v as Record<string, unknown>);
            }
        } else if (Array.isArray(v)) {
            if (!Array.isArray(existing) || (existing.length === 0 && v.length > 0)) {
                targetObj[k] = [...v];
            }
        } else if (existing === undefined || existing === null || existing === "") {
            targetObj[k] = v;
        }
    }
}

export function mergeV2DetailFields(target: any, detail: any): void {
    if (!target || !detail) return;
    const isEmpty = (v: unknown) => v === undefined || v === null || v === "";
    if (!isEmpty(detail.sourceBlockID) && isEmpty(target.sourceBlockID)) target.sourceBlockID = detail.sourceBlockID;
    if (!isEmpty(detail.primaryRefID) && isEmpty(target.primaryRefID)) target.primaryRefID = detail.primaryRefID;
    if (!isEmpty(detail.blockID) && isEmpty(target.blockID)) target.blockID = detail.blockID;
    if (!isEmpty(detail.sourceTitle) && isEmpty(target.sourceTitle)) target.sourceTitle = detail.sourceTitle;
    if (!isEmpty(detail.sourceType) && isEmpty(target.sourceType)) target.sourceType = detail.sourceType;
    if (!isEmpty(detail.sourcePath) && isEmpty(target.sourcePath)) target.sourcePath = detail.sourcePath;
    if (!isEmpty(detail.sourceRootID) && isEmpty(target.sourceRootID)) target.sourceRootID = detail.sourceRootID;
    if (!isEmpty(detail.front) && isEmpty(target.front)) target.front = detail.front;
    if (!isEmpty(detail.back) && isEmpty(target.back)) target.back = detail.back;
    if (detail.source && typeof detail.source === "object") {
        if (!target.source || typeof target.source !== "object") {
            target.source = {};
        }
        mergeNonEmptyObjectFields(target.source as Record<string, unknown>, detail.source as Record<string, unknown>);
    }
    if (detail.card && typeof detail.card === "object" && target.card && typeof target.card === "object") {
        mergeNonEmptyObjectFields(target.card as Record<string, unknown>, detail.card as Record<string, unknown>);
    }
    if (detail.template && typeof detail.template === "object") {
        if (!target.template || typeof target.template !== "object") {
            target.template = {};
        }
        mergeNonEmptyObjectFields(target.template as Record<string, unknown>, detail.template as Record<string, unknown>);
    }
    if (Array.isArray(detail.references) && (!Array.isArray(target.references) || (target.references.length === 0 && detail.references.length > 0))) {
        target.references = detail.references;
    }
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
    detailEnrichDeadlineMs?: number;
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
    const pendingItems: Array<{ item: any; card: any; rs: any; sc: any; cardID: string }> = [];
    for (const item of rawCards) {
        const card = item?.card;
        const rs = item?.reviewState;
        const sc = item?.sessionCard;
        const cardID = String(card?.id ?? sc?.cardID ?? "");
        if (!cardID || reviewedSet.has(cardID)) continue;
        if (sc?.status === "reviewed" || sc?.status === "skipped") continue;
        pendingItems.push({ item, card, rs, sc, cardID });
    }

    const missingDetailCardIDs = pendingItems
        .filter(({ item }) => !resolveV2BlockID(item))
        .map(({ cardID }) => cardID);
    const detailByCardID = missingDetailCardIDs.length > 0
        ? await fetchV2CardDetailsMap(missingDetailCardIDs, now, {
            ...(params.detailEnrichDeadlineMs !== undefined ? { deadlineMs: params.detailEnrichDeadlineMs } : {}),
        })
        : new Map<string, any>();

    const cards: DualTrackDueCard[] = [];
    for (const { item, card, rs, sc, cardID } of pendingItems) {
        const detail = detailByCardID.get(cardID);
        if (detail) {
            mergeV2DetailFields(item, detail);
        }
        const sourceID = String(card?.sourceID ?? (item as any)?.sourceID ?? "");
        const explicitBlockID = resolveV2BlockID(item);
        const blockID = explicitBlockID || sourceID || cardID;
        const v2HasBlockRef = explicitBlockID ? true : (detail ? false : undefined);
        const v2SourceType = String((item as any)?.sourceType ?? (item as any)?.source?.sourceType ?? (card as any)?.sourceType ?? "").trim() || undefined;
        const v2SourceTitle = String((item as any)?.sourceTitle ?? "").trim() || undefined;
        const faceTexts = extractV2FrontBackText(item, card);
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
            ...(v2SourceType ? { v2SourceType } : {}),
            ...(v2HasBlockRef !== undefined ? { v2HasBlockRef } : {}),
            ...(v2SourceTitle ? { v2SourceTitle } : {}),
            ...faceTexts,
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

export async function finishV2SessionSafe(
    v2State: FlashcardV2State | null | undefined,
    sessionID?: string,
    options?: { status?: "completed" | "abandoned" },
): Promise<void> {
    if (!isV2Active(v2State) || !sessionID || !hasV2TransportAvailable()) return;
    try {
        await finishFlashcardSession({
            operationID: makeOpId(),
            sessionID,
            status: options?.status ?? "completed",
            endedAt: Date.now(),
        });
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
    const hasSortBy = Boolean(params.sortBy);
    const options: Record<string, unknown> = {
        now: Date.now(),
        includeInactive: false,
        includeSuspended: params.includeSuspended ?? true,
        includeBuried: true,
        includePaused: true,
        groupBySource: !hasSortBy,
        limit: pageSize + 1,
        offset,
    };
    if (params.sortBy) {
        options.sortBy = params.sortBy;
    }
    const predicates: Array<Record<string, unknown>> = [];
    if (params.tagID) {
        predicates.push({ operator: "predicate", field: "tagID", comparator: "equal", value: params.tagID });
    }
    if (params.rootID) {
        predicates.push({ operator: "predicate", field: "rootID", comparator: "equal", value: params.rootID });
    }
    if (params.state) {
        predicates.push({ operator: "predicate", field: "reviewState", comparator: "equal", value: params.state });
    }
    if (typeof params.suspended === "boolean") {
        predicates.push({ operator: "predicate", field: "suspended", comparator: "equal", value: params.suspended });
    }
    const query = predicates.length === 1
        ? { version: 1, root: predicates[0] }
        : predicates.length > 1
            ? { version: 1, root: { operator: "and", children: predicates } }
            : undefined;

    let res: { cardIDs?: string[]; cards?: any[]; total?: number } | undefined;
    if (deckID) {
        res = await previewFlashcardReviewSet({
            reviewSetID: deckID,
            ...(query ? { query } : {}),
            options: {
                ...options,
                returnCards: true,
            },
        });
        const previewCards = Array.isArray(res?.cards) ? res.cards : [];
        const missingDetailCardIDs = previewCards
            .filter((item: any) => !resolveV2BlockID(item))
            .map((item: any) => String(item?.card?.id ?? item?.id ?? "").trim())
            .filter(Boolean);
        if (missingDetailCardIDs.length > 0) {
            const detailByCardID = await fetchV2CardDetailsMap(missingDetailCardIDs, Number(options.now));
            for (const item of previewCards as any[]) {
                const cid = String(item?.card?.id ?? item?.id ?? "").trim();
                const detail = detailByCardID.get(cid);
                if (detail) {
                    mergeV2DetailFields(item, detail);
                }
            }
        }
    } else {
        const payload: Record<string, unknown> = { options };
        if (query) {
            payload.query = query;
        }
        res = await queryFlashcards(payload);
    }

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
        const explicitBlockID = resolveV2BlockID(item);
        const blockID = String(explicitBlockID || card?.sourceID || item?.sourceID || card?.id || "");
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
                sourceType: String(item?.sourceType ?? item?.source?.sourceType ?? card?.sourceType ?? "block"),
                ...(explicitBlockID ? { hasBlockRef: true } : {}),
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
            const legacyDeckID = typeof e.payload?.legacyDeckID === "string" ? e.payload.legacyDeckID.trim() : "";
            return {
                id,
                name: String(e.payload?.name ?? id),
                size: Number(sum?.cards ?? 0),
                created: String(e.payload?.createdAt ?? e.updatedAt ?? ""),
                updated: String(e.updatedAt ?? ""),
                ...(legacyDeckID ? { legacyDeckID } : {}),
                ...(e.payload?.queryAST ? { isDynamic: true } : {}),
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

    const overview = (statsRes?.overview ?? {}) as Record<string, unknown>;
    const dashboard = (statsRes?.dashboard ?? {}) as Record<string, unknown>;
    const reviewStates = (overview.reviewStates && typeof overview.reviewStates === "object")
        ? (overview.reviewStates as Record<string, unknown>)
        : {};
    const pickNonNeg = (obj: Record<string, unknown>, k: string): number | undefined => {
        if (!(k in obj) || obj[k] === undefined || obj[k] === null || obj[k] === "") return undefined;
        const v = Number(obj[k]);
        return Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    const statTotal = pickNonNeg(overview, "currentCards");
    const statDue = pickNonNeg(dashboard, "pastDue");
    const statNew = pickNonNeg(reviewStates, "new");
    const learningCnt = pickNonNeg(reviewStates, "learning");
    const reviewCnt = pickNonNeg(reviewStates, "review");
    const relearningCnt = pickNonNeg(reviewStates, "relearning");
    const hasNonNewStates = learningCnt !== undefined || reviewCnt !== undefined || relearningCnt !== undefined;
    const statReview = hasNonNewStates
        ? ((learningCnt ?? 0) + (reviewCnt ?? 0) + (relearningCnt ?? 0))
        : undefined;

    const dueCount = statDue !== undefined ? Math.max(statDue, sumDue) : sumDue;
    const newCount = statNew !== undefined ? Math.min(dueCount, statNew) : 0;
    const oldCount = statNew !== undefined
        ? Math.max(0, dueCount - newCount)
        : (statReview !== undefined ? Math.min(dueCount, statReview) : Math.max(0, dueCount - newCount));
    const totalCards = statTotal ?? sumCards;

    return { dueCount, newCount, oldCount, totalCards, perDeckSummary };
}

function getDefaultReviewSetConfig(): { newLimit: number; reviewLimit: number } {
    const fc = typeof window !== "undefined" ? (window as any)?.siyuan?.config?.flashcard : undefined;
    const newLimit = Number.isFinite(Number(fc?.newCardLimit)) && Number(fc?.newCardLimit) >= 0 ? Number(fc.newCardLimit) : 20;
    const reviewLimit = Number.isFinite(Number(fc?.reviewCardLimit)) && Number(fc?.reviewCardLimit) >= 0 ? Number(fc.reviewCardLimit) : 200;
    return { newLimit, reviewLimit };
}

export async function createReviewSetOrRiffDeck(v2State: FlashcardV2State | null | undefined, name: string): Promise<RiffDeck | null> {
    const clean = name.trim();
    if (!clean) return null;
    if (v2State === "Preparing" || v2State === "LegacyDiverged") {
        throw new Error(getV2MigrationNotice(v2State) ?? "V2 状态受保护，暂不允许新建卡组");
    }
    if (isV2Active(v2State) && hasV2TransportAvailable()) {
        const entityID = makeOpId();
        const now = Date.now();
        const { newLimit, reviewLimit } = getDefaultReviewSetConfig();
        const res = await mutateFlashcardEntities({
            operationID: makeOpId(),
            mutations: [{
                entityType: "reviewSet",
                entityID,
                requireAbsent: true,
                updatedAt: now,
                deleted: false,
                payload: {
                    id: entityID,
                    name: clean,
                    order: { mode: "priorityDue" },
                    newLimit,
                    reviewLimit,
                    defaultReviewMode: "normal",
                },
            }],
        });
        const id = String((res as any)?.revisions?.[0]?.entityID ?? entityID);
        if (!id) throw new Error("V2 mutateEntities 未返回有效卡组 ID");
        return { id, name: clean, size: 0, created: String(now), updated: String(now) };
    }
    return riffMod.createRiffDeck(clean);
}

export type ReviewSetMembershipMode = "include" | "exclude" | "automatic";

export async function setV2ReviewSetMembershipsSafe(
    reviewSetID: string,
    cardIDs: string[],
    mode: ReviewSetMembershipMode = "include",
): Promise<boolean> {
    const cleanIDs = [...new Set(cardIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (!reviewSetID || cleanIDs.length === 0 || !hasV2TransportAvailable()) return false;
    await setFlashcardReviewSetMemberships({
        operationID: makeOpId(),
        reviewSetID,
        cardIDs: cleanIDs,
        mode,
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
            dashboard: true,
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
        action: "setDue",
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
        const existing = await getFlashcardEntity({ entityType: "reviewSet", entityID: deckID }).catch(() => null);
        const existingPayload = (existing?.revision?.payload && typeof existing.revision.payload === "object")
            ? existing.revision.payload
            : {};
        const expectedRevisionID = typeof existing?.revision?.revisionID === "string"
            ? existing.revision.revisionID
            : undefined;
        const { newLimit, reviewLimit } = getDefaultReviewSetConfig();
        await mutateFlashcardEntities({
            operationID: makeOpId(),
            mutations: [{
                entityType: "reviewSet",
                entityID: deckID,
                ...(expectedRevisionID ? { expectedRevisionID } : {}),
                updatedAt: Date.now(),
                deleted: false,
                payload: {
                    order: { mode: "priorityDue" },
                    newLimit,
                    reviewLimit,
                    defaultReviewMode: "normal",
                    ...existingPayload,
                    id: deckID,
                    name: clean,
                },
            }],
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
        const existing = await getFlashcardEntity({ entityType: "reviewSet", entityID: deckID }).catch(() => null);
        const expectedRevisionID = typeof existing?.revision?.revisionID === "string"
            ? existing.revision.revisionID
            : undefined;
        await deleteFlashcardReviewSet({
            operationID: makeOpId(),
            reviewSetID: deckID,
            ...(expectedRevisionID ? { expectedRevisionID } : {}),
            deletedAt: Date.now(),
        });
        return;
    }
    await riffMod.removeRiffDeck(deckID);
}

export async function removeV2CardsByBlockIDs(params: {
    blockIDs: string[];
    deckID?: string;
    isDynamicDeck?: boolean;
    mode?: "automatic" | "exclude";
}): Promise<{ hadCards: boolean; blockIDs: string[]; cardIDs: string[]; sourceIDs: string[] }> {
    const cleanIDs = [...new Set(params.blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (cleanIDs.length === 0 || !hasV2TransportAvailable()) {
        return { hadCards: false, blockIDs: [], cardIDs: [], sourceIDs: [] };
    }
    const now = Date.now();
    const queryByField = async (field: "blockID" | "sourceID" | "cardID") => {
        const res = await queryFlashcards({
            query: {
                version: 1,
                root: cleanIDs.length === 1
                    ? { operator: "predicate", field, comparator: "equal", value: cleanIDs[0] }
                    : { operator: "predicate", field, comparator: "in", value: cleanIDs },
            },
            options: {
                now,
                includeInactive: false,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
                groupBySource: false,
                limit: Math.max(100, cleanIDs.length * 10),
                offset: 0,
            },
        });
        return Array.isArray(res?.cards) ? res.cards : [];
    };

    let matched = await queryByField("blockID");
    if (matched.length === 0) {
        matched = await queryByField("sourceID").catch(() => []);
    }
    if (matched.length === 0) {
        matched = await queryByField("cardID").catch(() => []);
    }
    if (matched.length === 0) {
        return { hadCards: false, blockIDs: [], cardIDs: [], sourceIDs: [] };
    }

    const cardIDs: string[] = [];
    const sourceIDs: string[] = [];
    const matchedBlockIDs: string[] = [];
    for (const raw of matched as any[]) {
        const card = raw?.card ?? raw;
        const cid = String(card?.id ?? raw?.cardID ?? "").trim();
        const sid = String(card?.sourceID ?? raw?.sourceID ?? "").trim();
        const bid = (resolveV2BlockID(raw) || sid || cid).trim();
        if (cid && !cardIDs.includes(cid)) cardIDs.push(cid);
        if (sid && !sourceIDs.includes(sid)) sourceIDs.push(sid);
        if (bid && !matchedBlockIDs.includes(bid)) matchedBlockIDs.push(bid);
    }

    if (params.deckID) {
        let mode: "automatic" | "exclude" | undefined = params.mode;
        if (!mode) {
            if (typeof params.isDynamicDeck === "boolean") {
                mode = params.isDynamicDeck ? "exclude" : "automatic";
            } else {
                const entityRes = await getFlashcardEntity({ entityType: "reviewSet", entityID: params.deckID }).catch(() => null);
                mode = entityRes?.revision?.payload?.queryAST ? "exclude" : "automatic";
            }
        }
        await setV2ReviewSetMembershipsSafe(params.deckID, cardIDs, mode);
    } else {
        let deletedViaSource = false;
        if (sourceIDs.length > 0) {
            try {
                for (const sourceID of sourceIDs) {
                    await manageFlashcardSourceLifecycle({
                        operationID: makeOpId(),
                        sourceID,
                        action: "delete",
                        changedAt: Date.now(),
                    });
                }
                deletedViaSource = true;
            } catch {
                deletedViaSource = false;
            }
        }
        if (!deletedViaSource && cardIDs.length > 0) {
            await manageV2CardsSafe("remove", cardIDs);
        }
    }

    const returnedBlocks = matchedBlockIDs.length > 0 ? matchedBlockIDs : cleanIDs;
    return { hadCards: true, blockIDs: returnedBlocks, cardIDs, sourceIDs };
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
