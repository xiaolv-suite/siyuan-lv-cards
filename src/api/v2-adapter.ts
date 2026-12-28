/**
 * SiYuan v3.9 Flashcard V2 与 v3.1~v3.8 Riff 双轨适配层（仅在 lazy chunks 中加载，严禁进入主包）。
 */
import type { FlashcardV2State } from "./v2-contract";
import { StaleRequestError, type RequestOptions } from "../libs/request";
const isStaleRequestError = (err: unknown): boolean =>
    err instanceof StaleRequestError || (err instanceof Error && err.name === "StaleRequestError");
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
    saveFlashcardTag,
    setFlashcardTagAssignments,
    getFlashcardStudyPolicy,
    saveFlashcardStudyPolicy,
    getFlashcardSourceHistory,
    restoreFlashcardSourceHistory,
    type FlashcardV2SourceHistoryPayload,
    type FlashcardV2RenderModel,
} from "./v2-client";
import { resolveV2BlockID } from "../core/v2-face-renderer";
import { readBlockQuestionTitle } from "../core/block-attributes";
import { parseRiffBlocksResponse } from "../core/superblock-card";
import { batchGetBlockAttrs } from "./siyuan";
import { SET_DUE_MANAGE_ACTION, buildSetDuePayload } from "../core/fsrs-helper";
import { openTab } from "siyuan";
import {
    buildSmartDeckPreview,
    compileSmartDeckQuery,
    compileSmartDeckUserQuery,
    expandSmartDeckDeckIDs,
    shuffleSmartDeckIDs,
    SMART_DECK_MAX_SCOPE_DECKS,
    type SmartDeckPreview,
    type SmartDeckRule,
} from "../core/smart-deck";

const V2_RATING_NAMES: Record<Rating, "again" | "hard" | "good" | "easy"> = {
    1: "again",
    2: "hard",
    3: "good",
    4: "easy",
};

/**
 * 3.9 V2 updateSessionCard 在 status="skipped" 时强制要求非空 skipReason，
 * 否则内核返回 `skipped flashcard requires a reason`。内核只校验非空，不限定枚举值。
 */
export const V2_SKIP_REASON = "user-skip";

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

/**
 * 卡组张数口径（3.9.0 线上修复）：
 * 内核 summarizeReviewSets 的 cards 会排除 hasUnresolvedConflict 的卡（迁移后冲突卡可能整组被算成 0），
 * 但 included/excluded 仍是真实的成员计数；cards 有效时优先用 cards，否则回退 included - excluded。
 */
function summaryCardCount(summary: any): number {
    if (!summary || typeof summary !== "object") return 0;
    const cards = Number(summary.cards);
    if (Number.isFinite(cards) && cards > 0) return cards;
    const included = Number(summary.included);
    if (Number.isFinite(included) && included > 0) {
        const excluded = Number(summary.excluded);
        return Math.max(0, included - (Number.isFinite(excluded) && excluded > 0 ? excluded : 0));
    }
    return Number.isFinite(cards) && cards >= 0 ? cards : 0;
}

function makeOpId(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {}
    return `lv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 3.9 listEntities 分页读取：内核单页上限 200/500，超过后必须 offset 翻页。
 * 用「整页返回 + 总数 + 首尾签名」三重终止条件，兼容内核返回/不返回 total 的实现差异。
 */
const V2_ENTITY_PAGE_SIZE = 200;
const V2_ENTITY_MAX_PAGES = 200;
async function listAllV2Entities(entityType: string, laneOptions?: RequestOptions): Promise<{
    entities: Array<{ entityID: string; entityType: string; deleted?: boolean; revisionID?: string; updatedAt?: number; payload?: Record<string, unknown> }>;
    defaultPresetID: string;
}> {
    const entities: Array<{ entityID: string; entityType: string; deleted?: boolean; revisionID?: string; updatedAt?: number; payload?: Record<string, unknown> }> = [];
    let defaultPresetID = "";
    let offset = 0;
    let prevSig = "";
    for (let page = 0; page < V2_ENTITY_MAX_PAGES; page++) {
        const res = await listFlashcardEntities({
            entityType,
            options: { limit: V2_ENTITY_PAGE_SIZE, offset },
        }, laneOptions);
        if (!defaultPresetID) defaultPresetID = String(res?.defaultPresetID ?? "").trim();
        const batch = Array.isArray(res?.entities) ? res.entities : [];
        if (batch.length === 0) break;
        entities.push(...batch);
        const total = Number(res?.total);
        if (Number.isFinite(total) && total >= 0 && entities.length >= total) break;
        if (batch.length < V2_ENTITY_PAGE_SIZE) break;
        const sig = `${batch.length}:${String(batch[0]?.entityID ?? "")}:${String(batch[batch.length - 1]?.entityID ?? "")}`;
        if (page > 0 && sig === prevSig) break; // 内核忽略 offset 时防死循环
        prevSig = sig;
        offset += batch.length;
    }
    return { entities, defaultPresetID };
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
    /** getSessionQueue.repeatDue（毫秒时间戳）：内核在当前会话安排的短期重学时间。 */
    v2RepeatDue?: number;
    /** getSessionQueue.undoBlocked：已评分卡本轮被移出卡包，保留评分但不可从当前会话撤销。 */
    v2UndoBlocked?: boolean;
    /** 用户从等候页提前作答（reviewCard 需带 learnAhead:true）。 */
    v2LearnAhead?: boolean;
    /** 显式 cardIDs 会话的真实作用域（为空串）：reviewCard 必须传它而不是 card.deckID，否则内核 scope 校验拒绝。 */
    v2SessionReviewSetID?: string;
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
        pick(vd?.stem) ??
        pick(vd?.title) ??
        pick(pluginData?.front) ??
        pick(pluginData?.question) ??
        pick(pluginData?.stem) ??
        pick(pluginData?.title);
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
                        // 与思源原生 3.9 前端一致：管理/明细查询带上冲突卡，否则冲突卡明细永远 enrichment 不到
                        includeConflicts: true,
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
    /** 已评分但内核仍在当前会话安排短期重学的卡片（repeatDue）；不计入当前待学队列。 */
    repeatDueCards?: DualTrackDueCard[];
    /** 内核标记 undoBlocked 的已评分卡 ID（本轮移出卡包/不可从当前会话撤销）。 */
    undoBlockedCardIDs?: string[];
    /**
     * 思源 3.9.1+ 权威信号：startSession 范围内匹配到的卡全部被未解决冲突排除时返回 true
     * （空队列 + conflictBlocked）。旧内核无此字段，调用方回退只读冲突摘要。
     */
    conflictBlocked?: boolean;
    /** 3.9 startSession.presetDailyLimited：今日各卡组预设新卡/复习额度已限制本场张数。 */
    presetDailyLimited?: boolean;
    /** 3.9 startSession.migrationLimitConflict：迁移限额冲突标记（只读透传）。 */
    migrationLimitConflict?: boolean;
    /** R56 智能牌组预览快照（仅 loadSmartDeckDualTrack 返回）。 */
    smartDeckPreview?: SmartDeckPreview;
    /** R56：当前宿主/V2 状态不支持智能牌组（不降级假写回）。 */
    smartDeckUnsupported?: boolean;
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
    /**
     * 多卡组混刷 / 父组子树：显式给出要并集复习的卡组 ID 列表。
     * 3.9 内核的 `startSession` 支持 `reviewSetIDs[]` 并集，旧实现只发单个
     * `reviewSetID`，导致「父组（子树）」与「同卡挂多组」的复习范围永远只有一组。
     */
    reviewSetIDs?: readonly string[];
    /** R56 临时虚拟集：显式有序 cardIDs（不传 reviewSetID(s)，normal 模式）。 */
    cardIDs?: readonly string[];
    /** 可选会话时间基准（测试/预览与启动共用同一 now/日边界/会话 ID）。 */
    now?: number;
    reviewDayStart?: number;
    reviewDayEnd?: number;
    sessionID?: string;
}): Promise<DualTrackDueResult> {
    const { v2State, scopeKey, reviewedIDs = [], isCram = false } = params;
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return riffMod.getRiffDueCardsForScope(scopeKey, reviewedIDs);
    }

    const now = params.now ?? Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const dayStartMs = params.reviewDayStart ?? startOfDay.getTime();
    const dayEndMs = params.reviewDayEnd ?? (dayStartMs + 86_400_000);
    const generatedSessionID = params.sessionID ?? makeOpId();
    const cleanCardIDs = [...new Set((params.cardIDs ?? []).map((id) => String(id ?? "").trim()).filter(Boolean))];

    const payload: Record<string, unknown> = {
        operationID: makeOpId(),
        sessionID: generatedSessionID,
        now,
        reviewDayStart: dayStartMs,
        reviewDayEnd: dayEndMs,
        reviewMode: isCram ? "reinforcement" : "normal",
        includeBuried: params.includeBuried ?? isCram,
        includeSuspended: params.includeSuspended ?? false,
        includePaused: params.includePaused ?? isCram,
    };
    if (cleanCardIDs.length > 0) {
        // R56：显式 cardIDs 临时会话（normal），不建卡包/不传 reviewSetID(s)
        payload.cardIDs = cleanCardIDs;
        payload.newLimit = params.newLimit ?? cleanCardIDs.length;
        payload.reviewLimit = params.reviewLimit ?? cleanCardIDs.length;
    } else if (scopeKey.startsWith("deck:") || (params.reviewSetIDs?.length ?? 0) > 0) {
        const scopeDeckID = scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "";
        const ids = [...new Set([
            ...(params.reviewSetIDs ?? []),
            scopeDeckID,
        ].map(id => String(id ?? "").trim()).filter(Boolean))];
        if (ids.length > 1) {
            // 父组子树 / 同卡多组混刷：内核按数组做并集，重复 cardID 自行去重；
            // 多值时绝不能同时发单值 reviewSetID（旧内核会只认单值）
            payload.reviewSetIDs = ids;
        } else if (ids.length === 1) {
            payload.reviewSetID = ids[0];
        }
        if (isCram || params.newLimit !== undefined || params.reviewLimit !== undefined) {
            payload.newLimit = params.newLimit ?? 1000;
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

    // 空预设兜底：legacy 映射出来的 reviewSet 没有 defaultPresetID 时，内核会直接抛
    // `scheduler preset []`。先补默认预设再重试一次；仍失败则给可读文案，不直出内核原文。
    const sessionReviewSetIDs = [
        ...(Array.isArray(payload.reviewSetIDs) ? payload.reviewSetIDs as string[] : []),
        ...(typeof payload.reviewSetID === "string" ? [payload.reviewSetID] : []),
    ];
    let sessionRes: Awaited<ReturnType<typeof startFlashcardSession>>;
    try {
        sessionRes = await startFlashcardSession(payload);
    } catch (err) {
        if (!isSchedulerPresetError(err) || sessionReviewSetIDs.length === 0) throw err;
        for (const reviewSetID of sessionReviewSetIDs) {
            await ensureV2ReviewSetPreset(reviewSetID);
        }
        try {
            sessionRes = await startFlashcardSession(payload);
        } catch (retryErr) {
            const friendly = new Error(
                "该卡组还没有可用的排期预设（内核返回 scheduler preset []）。已尝试自动补默认预设，"
                + "请在卡组的原生设置里选择一个排期预设后重试。",
            );
            (friendly as Error & { cause?: unknown }).cause = retryErr;
            throw friendly;
        }
    }
    const sessionID = String((sessionRes as any)?.session?.id ?? (sessionRes as any)?.sessionID ?? generatedSessionID);
    if (!sessionID) {
        return riffMod.getRiffDueCardsForScope(scopeKey, reviewedIDs);
    }
    const presetDailyLimited = (sessionRes as any)?.presetDailyLimited === true
        || (sessionRes as any)?.session?.presetDailyLimited === true;
    const migrationLimitConflict = (sessionRes as any)?.migrationLimitConflict === true
        || (sessionRes as any)?.session?.migrationLimitConflict === true;
    // 思源 3.9.1+：范围内匹配卡全被未解决冲突排除时，startSession 返回空队列 + conflictBlocked:true。
    // 这是权威信号，直接返回（不再多拉一次空 sessionQueue，也不回退 legacy riff）。
    const sessionConflictBlocked = (sessionRes as any)?.conflictBlocked === true
        || (sessionRes as any)?.session?.conflictBlocked === true;
    if (sessionConflictBlocked) {
        return {
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            v2SessionID: sessionID,
            conflictBlocked: true,
            ...(presetDailyLimited ? { presetDailyLimited: true } : {}),
            ...(migrationLimitConflict ? { migrationLimitConflict: true } : {}),
        };
    }

    const queueRes = await getFlashcardSessionQueue({
        sessionID,
        now,
        reviewDayStart: dayStartMs,
        reviewDayEnd: dayEndMs,
    });
    const reviewedSet = new Set(reviewedIDs);
    const rawCards = Array.isArray(queueRes?.cards) ? queueRes.cards : [];
    const pendingItems: Array<{ item: any; card: any; rs: any; sc: any; cardID: string }> = [];
    const repeatDueItems: Array<{ item: any; card: any; rs: any; sc: any; cardID: string; repeatDue: number }> = [];
    const undoBlockedCardIDs: string[] = [];
    for (const item of rawCards) {
        const card = item?.card;
        const rs = item?.reviewState;
        const sc = item?.sessionCard;
        const cardID = String(card?.id ?? sc?.cardID ?? "");
        if (!cardID) continue;
        const repeatDue = Number(item?.repeatDue ?? 0);
        const undoBlocked = item?.undoBlocked === true || (sc as any)?.undoBlocked === true;
        if (undoBlocked) undoBlockedCardIDs.push(cardID);
        if (sc?.status === "reviewed") {
            // 已评分卡片：内核仅通过 repeatDue 告知同会话短期重学时间；不作为当前待学队列返回。
            if (Number.isFinite(repeatDue) && repeatDue > 0) {
                repeatDueItems.push({ item, card, rs, sc, cardID, repeatDue });
            }
            continue;
        }
        if (reviewedSet.has(cardID)) continue;
        if (sc?.status === "skipped") continue;
        pendingItems.push({ item, card, rs, sc, cardID });
    }

    const missingDetailCardIDs = [...pendingItems, ...repeatDueItems]
        .filter(({ item }) => !resolveV2BlockID(item))
        .map(({ cardID }) => cardID);
    const detailByCardID = missingDetailCardIDs.length > 0
        ? await fetchV2CardDetailsMap(missingDetailCardIDs, now, {
            ...(params.detailEnrichDeadlineMs !== undefined ? { deadlineMs: params.detailEnrichDeadlineMs } : {}),
        })
        : new Map<string, any>();

    const toDualTrackCard = (
        item: any, card: any, rs: any, sc: any, cardID: string, repeatDue = 0,
    ): DualTrackDueCard => {
        const detail = detailByCardID.get(cardID);
        if (detail) {
            mergeV2DetailFields(item, detail);
        }
        const sourceID = String(card?.sourceID ?? (item as any)?.sourceID ?? "");
        const explicitBlockID = resolveV2BlockID(item);
        // 内部身份契约保持不变（无真实块引用的 V2 卡用卡源实体 ID 站位，v2HasBlockRef=false）；
        // 真正落库的 revlog.blockID 由 SessionLifecycleService.appendRevlog 的块身份写边界统一收口。
        const blockID = explicitBlockID || sourceID || cardID;
        const v2HasBlockRef = explicitBlockID ? true : (detail ? false : undefined);
        const v2SourceType = String((item as any)?.sourceType ?? (item as any)?.source?.sourceType ?? (card as any)?.sourceType ?? "").trim() || undefined;
        const v2SourceTitle = String((item as any)?.sourceTitle ?? "").trim() || undefined;
        const faceTexts = extractV2FrontBackText(item, card);
        return {
            cardID,
            // 多组混刷/父组子树时 scopeKey 可能是父组 ID 或空串，卡片所属关系以内核 memberships 为准
            deckID: String(
                (card as any)?.reviewSetID
                ?? (card as any)?.deckID
                ?? ((item as any)?.reviewSetID ?? (item as any)?.deckID)
                ?? (scopeKey.startsWith("deck:") && !Array.isArray(payload.reviewSetIDs) ? scopeKey.slice(5) : ""),
            ),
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
            ...(repeatDue > 0 ? { v2RepeatDue: repeatDue } : {}),
            ...(item?.undoBlocked === true || (sc as any)?.undoBlocked === true ? { v2UndoBlocked: true } : {}),
            // R57 探针：doc:<rootID> 会话的 session.ReviewSetID 为空；reviewCard 传卡片家卡组 / bogus 会被
            // "review scope does not match the study session" 拒绝，传 ""（adapter 归一为 omitted）才通过。
            ...(cleanCardIDs.length > 0 || scopeKey.startsWith("doc:") ? { v2SessionReviewSetID: "" } : {}),
        };
    };

    const cards: DualTrackDueCard[] = pendingItems.map(({ item, card, rs, sc, cardID }) => toDualTrackCard(item, card, rs, sc, cardID));
    const repeatDueCards: DualTrackDueCard[] = repeatDueItems.map(({ item, card, rs, sc, cardID, repeatDue }) => toDualTrackCard(item, card, rs, sc, cardID, repeatDue));
    // 兼容部分内核把 conflictBlocked 随 sessionQueue 响应一起返回的形态。
    const queueConflictBlocked = (queueRes as any)?.conflictBlocked === true
        || ((queueRes as any)?.session?.conflictBlocked === true && pendingItems.length === 0);
    const newCount = cards.filter(c => c.state === 0).length;
    const blockedIDs = [...new Set(undoBlockedCardIDs)];
    return {
        cards,
        unreviewedCount: cards.length,
        unreviewedNewCardCount: newCount,
        unreviewedOldCardCount: cards.length - newCount,
        v2SessionID: sessionID,
        ...(repeatDueCards.length > 0 ? { repeatDueCards } : {}),
        ...(blockedIDs.length > 0 ? { undoBlockedCardIDs: blockedIDs } : {}),
        ...(queueConflictBlocked ? { conflictBlocked: true } : {}),
        ...(presetDailyLimited ? { presetDailyLimited: true } : {}),
        ...(migrationLimitConflict ? { migrationLimitConflict: true } : {}),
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
    /** 提前作答本会话产生的当日学习/重学卡（内核要求同时传 stateRevisionID）。 */
    learnAhead?: boolean;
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
        // 显式 cardIDs 会话的 ReviewSetID 为空串：必须按会话作用域上报，不能拿卡片家卡组冒充（内核 scope 校验）。
        reviewSetID: card.v2SessionReviewSetID !== undefined
            ? (card.v2SessionReviewSetID || undefined)
            : (card.deckID || undefined),
        reviewMode: isCram ? "reinforcement" : "normal",
        ...(params.learnAhead ? { learnAhead: true } : {}),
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

export interface V2UndoReviewOutcome {
    undone: boolean;
    undoBlocked?: boolean;
    /** 补偿修订产生的新 stateRevisionID：撤销后再评必须使用它，否则内核报 schedule changed。 */
    nextStateRevisionID?: string;
}

export async function undoReviewDualTrackWithResult(params: {
    v2State?: FlashcardV2State | null;
    cardID: string;
    reviewEventID?: string;
}): Promise<V2UndoReviewOutcome> {
    if (!isV2Active(params.v2State) || !params.reviewEventID || !hasV2TransportAvailable()) return { undone: false };
    const res = await undoFlashcardReview({
        operationID: makeOpId(),
        reviewEventID: params.reviewEventID,
        cardID: params.cardID,
        undoneAt: Date.now(),
    });
    if ((res as any)?.undoBlocked === true) return { undone: false, undoBlocked: true };
    const nextStateRevisionID = String(
        (res as any)?.restoredState?.stateRevisionID
        ?? (res as any)?.reviewState?.stateRevisionID
        ?? (res as any)?.sessionCard?.stateRevisionID
        ?? (res as any)?.stateRevisionID
        ?? "",
    ).trim();
    return { undone: true, ...(nextStateRevisionID ? { nextStateRevisionID } : {}) };
}

export async function undoReviewDualTrack(params: {
    v2State?: FlashcardV2State | null;
    cardID: string;
    reviewEventID?: string;
}): Promise<boolean> {
    const outcome = await undoReviewDualTrackWithResult(params);
    return outcome.undone;
}

export interface SmartDeckPreviewOptions {
    v2State?: FlashcardV2State | null;
    rule: SmartDeckRule;
    now?: number;
    deckParentMap?: Record<string, string> | null;
    latestKey?: string;
}

/**
 * R56 智能牌组只读预览：把规则编译成 QueryAST，经 queryCards（全库）或 previewReviewSet（指定卡组）
 * 只读扫描；返回可复习/冲突/未到期拆分与有序 cardIDs。绝不调用 startSession，不写库。
 */
export async function previewSmartDeckDualTrack(params: SmartDeckPreviewOptions): Promise<SmartDeckPreview | null> {
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable()) return null;
    const now = params.now ?? Date.now();
    const rule = params.rule;
    const baseQuery = compileSmartDeckQuery(rule, now, { baseEligibility: true });
    const userQuery = compileSmartDeckUserQuery(rule);
    const scanLimit = 1000;
    const sortDescending = rule.order === "dueDesc";
    const lane = (suffix: string) => params.latestKey ? { latestKey: `${params.latestKey}:${suffix}`, retries: 0 } : undefined;
    const deckIDs = expandSmartDeckDeckIDs(rule.scope, params.deckParentMap).slice(0, SMART_DECK_MAX_SCOPE_DECKS);
    const candidates = new Map<string, { cardID: string; due: number; conflict: boolean }>();
    let baseTotal = 0;
    let userTotal = 0;
    let truncated = false;

    const collect = (rawItems: unknown) => {
        if (!Array.isArray(rawItems)) return;
        for (const raw of rawItems) {
            const item = raw as any;
            const card = item?.card ?? item;
            const cardID = String(card?.id ?? item?.cardID ?? item?.id ?? "").trim();
            if (!cardID) continue;
            const rs = item?.reviewState ?? card?.reviewState ?? {};
            const due = Number(rs?.due);
            const conflict = item?.hasUnresolvedConflict === true || card?.hasUnresolvedConflict === true;
            if (!candidates.has(cardID)) {
                candidates.set(cardID, { cardID, due: Number.isFinite(due) ? due : now, conflict });
            }
        }
    };

    try {
        if (deckIDs.length === 0) {
            const baseOptions = {
                now,
                includeInactive: false,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
                includeConflicts: true,
                groupBySource: false,
                limit: scanLimit,
                offset: 0,
                sortBy: "due",
                sortDescending,
                includeTotal: true,
            };
            const baseRes = await queryFlashcards({ query: baseQuery, options: baseOptions }, lane("base"));
            const baseItems = Array.isArray(baseRes?.cards) ? baseRes.cards : [];
            collect(baseItems);
            const baseReported = Number(baseRes?.total);
            baseTotal = Number.isFinite(baseReported) && baseReported >= 0 ? baseReported : baseItems.length;
            truncated = baseItems.length >= scanLimit;

            const userRes = await queryFlashcards({
                query: userQuery,
                options: {
                    now,
                    includeInactive: false,
                    includeSuspended: true,
                    includeBuried: true,
                    includePaused: true,
                    includeConflicts: true,
                    groupBySource: false,
                    limit: 1,
                    offset: 0,
                    includeTotal: true,
                },
            }, lane("total"));
            const userReported = Number(userRes?.total);
            userTotal = Number.isFinite(userReported) && userReported >= 0
                ? userReported
                : (Array.isArray(userRes?.cards) ? userRes.cards.length : 0);
        } else {
            for (const deckID of deckIDs) {
                const baseRes = await previewFlashcardReviewSet({
                    reviewSetID: deckID,
                    query: baseQuery,
                    options: {
                        now,
                        includeInactive: false,
                        includeSuspended: true,
                        includeBuried: true,
                        includePaused: true,
                        includeConflicts: true,
                        groupBySource: false,
                        limit: scanLimit,
                        offset: 0,
                        sortBy: "due",
                        sortDescending,
                        returnCards: true,
                        includeTotal: true,
                    },
                }, lane(`base:${deckID}`));
                const baseItems = Array.isArray(baseRes?.cards) ? baseRes.cards : [];
                collect(baseItems);
                const baseReported = Number(baseRes?.total);
                baseTotal += Number.isFinite(baseReported) && baseReported >= 0 ? baseReported : baseItems.length;
                if (baseItems.length >= scanLimit) truncated = true;

                const userRes = await previewFlashcardReviewSet({
                    reviewSetID: deckID,
                    query: userQuery,
                    options: {
                        now,
                        includeInactive: false,
                        includeSuspended: true,
                        includeBuried: true,
                        includePaused: true,
                        includeConflicts: true,
                        groupBySource: false,
                        limit: 1,
                        offset: 0,
                        returnCards: true,
                        includeTotal: true,
                    },
                }, lane(`total:${deckID}`));
                const userReported = Number(userRes?.total);
                userTotal += Number.isFinite(userReported) && userReported >= 0
                    ? userReported
                    : (Array.isArray(userRes?.cards) ? userRes.cards.length : 0);
            }
        }
    } catch (err) {
        if (isStaleRequestError(err)) return null;
        throw err;
    }

    return buildSmartDeckPreview({
        rule,
        now,
        matchedTotal: userTotal,
        baseTotal: Math.max(baseTotal, candidates.size),
        candidates: [...candidates.values()],
        truncated,
    });
}

/**
 * R56 智能牌组会话启动：重新预览 → 取有序 cardIDs（random 用会话 ID 作种子洗牌）→ 走
 * loadDueQueueDualTrack 的显式 cardIDs + normal 分支；不创建/不修改 ReviewSet/Membership。
 */
export async function loadSmartDeckDualTrack(params: {
    v2State?: FlashcardV2State | null;
    rule: SmartDeckRule;
    now?: number;
    deckParentMap?: Record<string, string> | null;
    sessionID?: string;
    latestKey?: string;
}): Promise<DualTrackDueResult> {
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable()) {
        return {
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            smartDeckUnsupported: true,
        };
    }
    const now = params.now ?? Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const dayStart = startOfDay.getTime();
    const dayEnd = dayStart + 86_400_000;
    const sessionID = params.sessionID ?? makeOpId();
    const preview = await previewSmartDeckDualTrack({
        v2State: params.v2State,
        rule: params.rule,
        now,
        deckParentMap: params.deckParentMap,
        latestKey: params.latestKey,
    });
    if (!preview) {
        return {
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            smartDeckUnsupported: true,
        };
    }
    let ids = preview.sessionCardIDs.slice(0, params.rule.limit);
    if (params.rule.order === "random" && ids.length > 1) {
        ids = shuffleSmartDeckIDs(ids, sessionID);
    }
    if (ids.length === 0) {
        return {
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            conflictBlocked: preview.eligibleCount === 0 && preview.conflictCount > 0,
            smartDeckPreview: preview,
        };
    }
    const res = await loadDueQueueDualTrack({
        v2State: params.v2State,
        scopeKey: `smart:${params.rule.id}`,
        reviewedIDs: [],
        isCram: false,
        cardIDs: ids,
        newLimit: ids.length,
        reviewLimit: ids.length,
        now,
        reviewDayStart: dayStart,
        reviewDayEnd: dayEnd,
        sessionID,
    });
    return { ...res, smartDeckPreview: preview };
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
    /**
     * 是否按「卡源」折叠（默认 true，与原行为一致：1 个源块 3 张卡 → 1 行）。
     * `false` 时按 cardID 平铺，1 源 3 卡 → 3 行（管理页「平铺单卡」视图、
     * .lvcards 导出与卡组合并需要按卡身份处理，不能被同源多卡吞掉）。
     */
    groupBySource?: boolean;
    /**
     * 请求通道键（`request.latestKey`）：同 key 的旧请求会被新请求取代并抛 StaleRequestError。
     * 默认按端点共享一条通道，管理页「列表 / 全库筛选 / 标签目录 / 卡组计数」并发时会互相误杀
     * （被杀的一方被当成空结果 → 首次进明细落 0 张假空态）。调用方应各给一条独立通道。
     */
    latestKey?: string;
}): Promise<RiffCardsData> {
    const deckID = params.deckID ?? "";
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.max(1, params.pageSize ?? 20);
    const flatByCard = params.groupBySource === false;
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable()) {
        return riffMod.getRiffCards(deckID, page, pageSize);
    }
    const laneOptions = params.latestKey ? { latestKey: params.latestKey } : undefined;

    const offset = (page - 1) * pageSize;
    const hasSortBy = Boolean(params.sortBy);
    const options: Record<string, unknown> = {
        now: Date.now(),
        includeInactive: false,
        includeSuspended: params.includeSuspended ?? true,
        includeBuried: true,
        includePaused: true,
        // 3.9.0 内核默认排除 hasUnresolvedConflict 的卡：不传 includeConflicts:true 时卡包/全局查询返回 0 条，
        // 界面就表现为「有卡组却 0 张卡」。原生前端管理列表始终传 includeConflicts:true，这里对齐。
        includeConflicts: true,
        groupBySource: flatByCard ? false : !hasSortBy,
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
    // 内核原生前端始终显式传 query AST；无筛选条件时用 matchAll（缺省时部分 3.9 构建会按空查询返回 0 条）
    const query = predicates.length === 0
        ? { version: 1, root: { operator: "matchAll" } }
        : predicates.length === 1
            ? { version: 1, root: predicates[0] }
            : { version: 1, root: { operator: "and", children: predicates } };

    let res: { cardIDs?: string[]; cards?: any[]; total?: number } | undefined;
    if (deckID) {
        res = await previewFlashcardReviewSet({
            reviewSetID: deckID,
            ...(query ? { query } : {}),
            options: {
                ...options,
                returnCards: true,
            },
        }, laneOptions);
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
        res = await queryFlashcards(payload, laneOptions);
    }

    const rawItems = Array.isArray(res?.cards) ? res.cards : [];
    const hasExplicitTotal = typeof res?.total === "number" && Number.isFinite(res.total) && res.total >= 0;
    const hasMore = hasExplicitTotal ? (offset + pageSize < res.total!) : (rawItems.length > pageSize);
    const items = rawItems.slice(0, pageSize);

    const seen = new Set<string>();
    const blocks: RiffCardsData["blocks"] = [];
    const titleCandidates: Array<{ row: RiffCardsData["blocks"][number]; blockID: string }> = [];
    for (const raw of items) {
        const item = raw as any;
        const card = item?.card ?? item;
        const rs = item?.reviewState;
        const explicitBlockID = resolveV2BlockID(item);
        const blockID = String(explicitBlockID || card?.sourceID || item?.sourceID || card?.id || "");
        const cardID = String(card?.id ?? blockID);
        // 平铺单卡：同一源块的多张卡各自成行，去重键换成 cardID；折叠模式仍在 blockID 上去重。
        const dedupeKey = flatByCard ? cardID : blockID;
        if (!blockID || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const tagIDs = Array.isArray(item?.effectiveTagIDs)
            ? item.effectiveTagIDs.map(String)
            : Array.isArray(item?.cardTagIDs)
                ? item.cardTagIDs.map(String)
                : [];
        const cardTagIDs = Array.isArray(item?.cardTagIDs) ? item.cardTagIDs.map(String) : [];
        const sourceTagIDs = Array.isArray(item?.sourceTagIDs) ? item.sourceTagIDs.map(String) : [];
        const faceTexts = extractV2FrontBackText(item, card);
        const row: RiffCardsData["blocks"][number] = {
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
                ...(typeof item?.sourceNotebookID === "string" ? { notebookID: item.sourceNotebookID } : {}),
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
                presetOverrideID: typeof card?.presetOverrideID === "string" ? card.presetOverrideID : undefined,
                editLater: card?.editLater,
                tags: tagIDs,
                cardTagIDs,
                sourceTagIDs,
            },
        };
        // V2 插件卡：front/back 可能只在 variantData / source.pluginData 里；先写回行，避免明细把答案当标题。
        if (faceTexts.v2Front) {
            row["custom-riff-title"] = faceTexts.v2Front;
            row.v2Front = faceTexts.v2Front;
        }
        if (faceTexts.v2Back) {
            row.v2Back = faceTexts.v2Back;
        }
        // 原生块卡（sourceType=block）的题干不在 queryCards 返回里，只在源块属性 custom-riff-title。
        if (!faceTexts.v2Front && explicitBlockID) {
            titleCandidates.push({ row, blockID: explicitBlockID });
        }
        blocks.push(row);
    }

    if (titleCandidates.length > 0) {
        const attrsByBlockID = await batchGetBlockAttrs(titleCandidates.map(c => c.blockID)).catch(() => ({}));
        for (const { row, blockID } of titleCandidates) {
            const attrs = attrsByBlockID[blockID];
            if (!attrs) continue;
            // 保留完整 IAL：管理器的属性问答标签、标签筛选也依赖它。
            row.ial = attrs;
            const question = readBlockQuestionTitle({ ial: attrs });
            if (question) row["custom-riff-title"] = question;
        }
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
        const listed = await listAllV2Entities("reviewSet");
        const entities = listed.entities.filter(e => !e?.deleted);
        if (entities.length === 0) {
            return riffMod.getRiffDecks();
        }
        const ids = entities.map(e => String(e.entityID || e.payload?.id || "")).filter(Boolean);
        const summaryAgg = ids.length > 0
            ? await summarizeReviewSetsAggregate(ids, { v2State: "Active", now: Date.now() })
            : { perSet: {}, totalCards: 0, totalDue: 0, degraded: false };
        const summaries = summaryAgg.degraded ? {} : summaryAgg.perSet;
        return entities.map(e => {
            const id = String(e.entityID || e.payload?.id || "");
            const sum = summaries[id];
            const legacyDeckID = typeof e.payload?.legacyDeckID === "string" ? e.payload.legacyDeckID.trim() : "";
            return {
                id,
                name: String(e.payload?.name ?? id),
                size: summaryCardCount(sum),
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
 * 3.9.0 冲突卡兜底统计：
 * 内核 summarizeReviewSets / getStatistics 会把 hasUnresolvedConflict 的卡从 cards/due/currentCards 中排除
 * （只保留 summaries.included），导致整库有卡却总览 currentCards=0。此时用带 includeConflicts:true 的
 * queryCards 扫一遍非删除卡，按 reviewState 计算总卡数/今日到期/新卡数，再用 reviewSetMembership 映射各卡组到期数。
 * 只读、不走 startSession；独立 latestKey 避免与同屏其他查询互相 supersede。
 */
async function summarizeV2ConflictCardsFallback(
    now: number,
    deckList: readonly RiffDeck[],
): Promise<{
    totalCards: number;
    dueCount: number;
    newCount: number;
    oldCount: number;
    perDeckDue: Record<string, number>;
    conflictCards: number;
    conflictDueCount: number;
} | null> {
    const PAGE = 200;
    const MAX_PAGES = 100;
    const rows: any[] = [];
    let reportedTotal: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
        let res: { cards?: any[]; total?: number } | null = null;
        try {
            res = await queryFlashcards({
                query: { version: 1, root: { operator: "matchAll" } },
                options: {
                    now,
                    includeInactive: true,
                    includeSuspended: true,
                    includeBuried: true,
                    includePaused: true,
                    includeConflicts: true,
                    groupBySource: false,
                    limit: PAGE,
                    offset: page * PAGE,
                    includeTotal: page === 0,
                },
            }, { latestKey: "v2:conflict-overview-cards", retries: 0 });
        } catch (err) {
            if (isStaleRequestError(err)) throw err;
            return null;
        }
        const batch = Array.isArray(res?.cards) ? res.cards : [];
        if (typeof res?.total === "number" && Number.isFinite(res.total) && res.total >= 0) {
            reportedTotal = res.total;
        }
        rows.push(...batch);
        if (batch.length === 0) break;
        if (reportedTotal !== undefined && rows.length >= reportedTotal) break;
        if (batch.length < PAGE) break;
    }
    const seen = new Set<string>();
    const cardDue = new Map<string, { due: boolean; isNew: boolean }>();
    const endOfDayAt = new Date(now);
    endOfDayAt.setHours(23, 59, 59, 999);
    let dueCount = 0;
    let newCount = 0;
    let totalCards = 0;
    let conflictCards = 0;
    let conflictDueCount = 0;
    for (const raw of rows) {
        const cardID = String(raw?.card?.id ?? raw?.id ?? "").trim();
        if (!cardID || seen.has(cardID)) continue;
        seen.add(cardID);
        totalCards += 1;
        const rs = raw?.reviewState;
        const stateStr = String(rs?.state ?? "").toLowerCase();
        const isNew = stateStr === "new" || rs?.state === 0;
        const dueMs = Number(rs?.due);
        const suspended = Boolean(rs?.suspended);
        const isDue = !suspended && (isNew || !Number.isFinite(dueMs) || dueMs <= endOfDayAt.getTime());
        // 3.9.1 冲突卡（hasUnresolvedConflict=true）可被总览计入待学，但内核 startSession
        // 不会把它们排入复习队列；单独计数供总览/复习页把「有待学却刷不到」解释清楚。
        if (raw?.hasUnresolvedConflict === true) {
            conflictCards += 1;
            if (isDue) conflictDueCount += 1;
        }
        if (isDue) {
            dueCount += 1;
            if (isNew) newCount += 1;
        }
        cardDue.set(cardID, { due: isDue, isNew });
    }
    if (totalCards === 0) return null;

    const perDeckDue: Record<string, number> = {};
    if (deckList.length > 0) {
        try {
            const memberships = await listAllV2Entities("reviewSetMembership", { latestKey: "v2:conflict-overview-membership", retries: 0 });
            const seenByDeck = new Map<string, Set<string>>();
            for (const e of memberships.entities) {
                if (e?.deleted) continue;
                const p: any = e.payload || {};
                if (String(p.mode || "include").toLowerCase() === "exclude") continue;
                const reviewSetID = String(p.reviewSetID || "").trim();
                const cardID = String(p.cardID || "").trim();
                if (!reviewSetID || !cardID) continue;
                if (!cardDue.get(cardID)?.due) continue;
                let set = seenByDeck.get(reviewSetID);
                if (!set) {
                    set = new Set<string>();
                    seenByDeck.set(reviewSetID, set);
                }
                set.add(cardID);
            }
            for (const [reviewSetID, set] of seenByDeck) {
                perDeckDue[reviewSetID] = set.size;
            }
        } catch {
            // 卡组级到期兜底失败不影响总览总数/到期数
        }
    }
    return { totalCards, dueCount, newCount, oldCount: Math.max(0, dueCount - newCount), perDeckDue, conflictCards, conflictDueCount };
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
    /** 到期数口径来源：statistics=思源每日限额统计；sum=统计缺失时的 Σ卡组回退；query=统计把冲突卡排成 0 时的冲突感知查询兜底 */
    dueSource: "statistics" | "sum" | "query";
    /** 存在未解决冲突的卡片总数（query 兜底口径；正常 statistics 口径下冲突卡被内核排除，恒为 0） */
    conflictCards: number;
    /** 上述冲突卡中按总览到期口径本应今日复习的张数（内核 startSession 不会排入复习队列） */
    conflictDueCount: number;
}> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return { dueCount: 0, newCount: 0, oldCount: 0, totalCards: 0, perDeckSummary: {}, dueSource: "sum", conflictCards: 0, conflictDueCount: 0 };
    }
    const now = Date.now();
    const deckList = decks ? [...decks] : await listDecksDualTrack(v2State);
    const ids = deckList.map(d => d.id).filter(Boolean);
    const [summaryAgg, statsRes] = await Promise.all([
        ids.length > 0
            ? summarizeReviewSetsAggregate(ids, { v2State: "Active", now })
            : Promise.resolve({ perSet: {}, totalCards: 0, totalDue: 0, degraded: false }),
        fetchV2StatisticsSafe(),
    ]);
    const summaries: ReviewSetSummaryAggregate["perSet"] = summaryAgg.degraded ? {} : summaryAgg.perSet;
    const perDeckSummary: Record<string, { cards: number; due: number }> = {};
    let sumDue = 0;
    let sumCards = 0;
    for (const d of deckList) {
        const s = summaries[d.id];
        // cards 为 0 而 included>0 时用 included/excluded 兜底（冲突卡被内核汇总排除）
        const cards = summaryCardCount(s) || Number(d.size ?? 0) || 0;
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
    // 3.9「今日到期」= 已过期(pastDue) + 今天桶(futureDue[0])。pastDue 只含今天之前，
    // 凌晨时今天稍后到期的卡都在 futureDue[0]，单看 pastDue 会把 24 张压成 0。
    const futureDueRaw: Array<{ start?: unknown; cards?: unknown }> = Array.isArray((statsRes as any)?.futureDue)
        ? (statsRes as any).futureDue
        : [];
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(todayStart.getDate() + 1);
    let statDueToday: number | undefined;
    if (futureDueRaw.length > 0) {
        let matched = false;
        let todayCards = 0;
        for (const point of futureDueRaw) {
            const start = Number(point?.start);
            const cards = Number(point?.cards);
            if (!Number.isFinite(start) || !Number.isFinite(cards) || cards < 0) continue;
            if (start >= todayStart.getTime() && start < tomorrowStart.getTime()) {
                matched = true;
                todayCards += cards;
            }
        }
        if (matched) {
            statDueToday = todayCards;
        } else {
            // 兼容内核把今天桶放在首位但不保证 start 精确为本地 00:00 的情况。
            const firstStart = Number(futureDueRaw[0]?.start);
            const firstCards = Number(futureDueRaw[0]?.cards);
            if (Number.isFinite(firstStart) && firstStart < tomorrowStart.getTime() && Number.isFinite(firstCards) && firstCards >= 0) {
                statDueToday = firstCards;
            }
        }
    }
    const statDueTotal = statDue !== undefined || statDueToday !== undefined
        ? (statDue ?? 0) + (statDueToday ?? 0)
        : undefined;
    const statNew = pickNonNeg(reviewStates, "new");
    const learningCnt = pickNonNeg(reviewStates, "learning");
    const reviewCnt = pickNonNeg(reviewStates, "review");
    const relearningCnt = pickNonNeg(reviewStates, "relearning");
    const hasNonNewStates = learningCnt !== undefined || reviewCnt !== undefined || relearningCnt !== undefined;
    const statReview = hasNonNewStates
        ? ((learningCnt ?? 0) + (reviewCnt ?? 0) + (relearningCnt ?? 0))
        : undefined;

    // WO-05 交接（四端对账）：到期数一律以「思源每日限额口径」为准。
    // 旧实现取 max(statDue, Σ各卡组 due)，同一张卡挂在 2 个自定义卡组时会被
    // summarizeReviewSets 重复求和，制造 Dashboard > 0、点进复习却落空态。
    // 现在：getStatistics 的 pastDue + futureDue 今天桶优先；统计缺失才回退 Σ due。
    let dueCount = statDueTotal !== undefined ? statDueTotal : sumDue;
    let dueSource: "statistics" | "sum" | "query" = statDueTotal !== undefined ? "statistics" : "sum";
    let newCount = statNew !== undefined ? Math.min(dueCount, statNew) : 0;
    let oldCount = statNew !== undefined
        ? Math.max(0, dueCount - newCount)
        : (statReview !== undefined ? Math.min(dueCount, statReview) : Math.max(0, dueCount - newCount));
    let totalCards = statTotal ?? sumCards;
    let conflictCards = 0;
    let conflictDueCount = 0;

    // 3.9.0 冲突卡兜底：内核 getStatistics.currentCards=0 / summarizeReviewSets.cards=0，
    // 但成员计数 included>0（迁移后卡片带 hasUnresolvedConflict 时整库会被算成 0 张 → 新手空态）。
    // 此时改用 includeConflicts:true 的只读 queryCards 统计真实总卡数/到期数，并回填各卡组到期数。
    if ((statTotal === undefined || statTotal === 0) && sumCards > 0) {
        const conflictTotals = await summarizeV2ConflictCardsFallback(now, deckList);
        if (conflictTotals && conflictTotals.totalCards > 0) {
            totalCards = conflictTotals.totalCards;
            dueCount = conflictTotals.dueCount;
            newCount = conflictTotals.newCount;
            oldCount = conflictTotals.oldCount;
            conflictCards = conflictTotals.conflictCards;
            conflictDueCount = conflictTotals.conflictDueCount;
            dueSource = "query";
            for (const d of deckList) {
                const deckDue = conflictTotals.perDeckDue[d.id];
                if (typeof deckDue === "number" && deckDue >= 0 && perDeckSummary[d.id]) {
                    perDeckSummary[d.id].due = deckDue;
                }
            }
        }
    }

    return { dueCount, newCount, oldCount, totalCards, perDeckSummary, dueSource, conflictCards, conflictDueCount };
}

/**
 * 只读冲突卡摘要：给复习页空态用——内核 startSession 不会把未解决冲突的卡片排入复习队列，
 * 当总览仍按冲突感知口径显示待学数时，用以解释「为什么有待学却取不到卡」。
 * 仅分页读 queryCards(includeConflicts:true)，不写库、不创建会话。
 */
export async function summarizeV2ConflictCardsSafe(
    v2State?: FlashcardV2State | null,
    now = Date.now(),
): Promise<{ totalCards: number; conflictCards: number; conflictDueCount: number } | null> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) return null;
    const PAGE = 200;
    const MAX_PAGES = 100;
    const endOfDayAt = new Date(now);
    endOfDayAt.setHours(23, 59, 59, 999);
    const seen = new Set<string>();
    let totalCards = 0;
    let conflictCards = 0;
    let conflictDueCount = 0;
    let reportedTotal: number | undefined;
    let fetched = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
        let res: { cards?: any[]; total?: number } | null = null;
        try {
            res = await queryFlashcards({
                query: { version: 1, root: { operator: "matchAll" } },
                options: {
                    now,
                    includeInactive: true,
                    includeSuspended: true,
                    includeBuried: true,
                    includePaused: true,
                    includeConflicts: true,
                    groupBySource: false,
                    limit: PAGE,
                    offset: page * PAGE,
                    includeTotal: page === 0,
                },
            }, { latestKey: "v2:review-conflict-summary", retries: 0 });
        } catch (err) {
            if (isStaleRequestError(err)) return null;
            return null;
        }
        const batch = Array.isArray(res?.cards) ? res.cards : [];
        if (typeof res?.total === "number" && Number.isFinite(res.total) && res.total >= 0) {
            reportedTotal = res.total;
        }
        fetched += batch.length;
        for (const raw of batch) {
            const cardID = String(raw?.card?.id ?? raw?.id ?? "").trim();
            if (!cardID || seen.has(cardID)) continue;
            seen.add(cardID);
            totalCards += 1;
            if (raw?.hasUnresolvedConflict !== true) continue;
            conflictCards += 1;
            const rs = raw?.reviewState;
            const stateStr = String(rs?.state ?? "").toLowerCase();
            const isNew = stateStr === "new" || rs?.state === 0;
            const dueMs = Number(rs?.due);
            const suspended = Boolean(rs?.suspended);
            if (!suspended && (isNew || !Number.isFinite(dueMs) || dueMs <= endOfDayAt.getTime())) {
                conflictDueCount += 1;
            }
        }
        if (batch.length === 0) break;
        if (reportedTotal !== undefined && fetched >= reportedTotal) break;
        if (batch.length < PAGE) break;
    }
    return { totalCards, conflictCards, conflictDueCount };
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
        skipReason: V2_SKIP_REASON,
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
        // topic#150 LV-B-02：读不到卡组现状时必须中止，绝不能用默认限额/模式/排序覆盖原有配置。
        const existing = await getFlashcardEntity({ entityType: "reviewSet", entityID: deckID }).catch(() => null);
        const revision = existing?.revision;
        if (
            !existing ||
            existing.found === false ||
            !revision ||
            revision.deleted === true ||
            typeof revision.revisionID !== "string" ||
            !revision.revisionID ||
            !revision.payload ||
            typeof revision.payload !== "object" ||
            Array.isArray(revision.payload)
        ) {
            throw new Error("读取卡组现状失败，已中止重命名以避免覆盖卡组限额与排序设置");
        }
        const existingPayload = revision.payload;
        const expectedRevisionID = revision.revisionID;
        const { newLimit, reviewLimit } = getDefaultReviewSetConfig();
        await mutateFlashcardEntities({
            operationID: makeOpId(),
            mutations: [{
                entityType: "reviewSet",
                entityID: deckID,
                expectedRevisionID,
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
        // topic#150 LV-B-02：删除前必须读到现状版本；读失败就中止，不带缺失版本条件地硬删。
        const existing = await getFlashcardEntity({ entityType: "reviewSet", entityID: deckID }).catch(() => null);
        const revision = existing?.revision;
        if (
            !existing ||
            existing.found === false ||
            !revision ||
            revision.deleted === true ||
            typeof revision.revisionID !== "string" ||
            !revision.revisionID
        ) {
            throw new Error("读取卡组现状失败，已中止删除以保留乐观并发版本条件");
        }
        await deleteFlashcardReviewSet({
            operationID: makeOpId(),
            reviewSetID: deckID,
            expectedRevisionID: revision.revisionID,
            deletedAt: Date.now(),
        });
        return;
    }
    await riffMod.removeRiffDeck(deckID);
}

/**
 * 删除后回读：确认这些块在 V2 索引里已不存在。
 * 返回 `true`=确认已删净，`false`=仍存在，`null`=查询不可用/无法验证（不得当已删净）。
 */
async function verifyV2CardBlocksGone(blockIDs: readonly string[]): Promise<boolean | null> {
    const clean = [...new Set(blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (clean.length === 0) return true;
    const remaining = await fetchV2CardBlockIDs(clean);
    if (remaining.size > 0) return false;
    // fetch 查询失败时也会返回空集合；用单块探针区分「确实没有」与「查询不可用」。
    const sentinel = await probeV2CardBlock(clean[0]);
    if (sentinel === null) return null;
    return sentinel === false;
}

interface V2ReviewSetRef {
    id: string;
    isDynamic: boolean;
}

async function listV2ReviewSetRefs(): Promise<V2ReviewSetRef[] | null> {
    try {
        const listed = await listAllV2Entities("reviewSet");
        return listed.entities
            .filter(e => !e?.deleted)
            .map(e => ({
                id: String(e.entityID || e.payload?.id || "").trim(),
                isDynamic: Boolean(e.payload?.queryAST),
            }))
            .filter(e => Boolean(e.id));
    } catch {
        return null;
    }
}

/** 回读一个 review set 里与这些块相关的卡片；查询不可用返回 null。 */
async function previewV2ReviewSetMembers(
    reviewSetID: string,
    blockIDs: readonly string[],
): Promise<{ blockIDs: Set<string>; cardIDs: Set<string> } | null> {
    const clean = [...new Set(blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (!reviewSetID || clean.length === 0) return { blockIDs: new Set(), cardIDs: new Set() };
    try {
        const res = await previewFlashcardReviewSet({
            reviewSetID,
            query: {
                version: 1,
                // previewReviewSet 不支持 comparator:"in"；单块用 predicate，多块用 or + equal。
                // 3.9 内核要求 or 至少两个子节点，单块传 or 会直接报错。
                root: clean.length === 1
                    ? { operator: "predicate", field: "blockID", comparator: "equal", value: clean[0] }
                    : {
                        operator: "or",
                        children: clean.map(blockID => ({
                            operator: "predicate",
                            field: "blockID",
                            comparator: "equal",
                            value: blockID,
                        })),
                    },
            },
            options: {
                now: Date.now(),
                includeInactive: false,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
                groupBySource: false,
                limit: Math.max(100, clean.length * 10),
                offset: 0,
                returnCards: true,
            },
        });
        const out = { blockIDs: new Set<string>(), cardIDs: new Set<string>() };
        for (const raw of (res?.cards ?? []) as any[]) {
            const card = raw?.card ?? raw;
            const cid = String(card?.id ?? raw?.cardID ?? "").trim();
            const bid = String(resolveV2BlockID(raw) || raw?.sourceBlockID || card?.sourceID || "").trim();
            if (cid) out.cardIDs.add(cid);
            if (bid) out.blockIDs.add(bid);
        }
        return out;
    } catch {
        return null;
    }
}

/** 无 deckID 时只解除所有 V2 review set 归属；不删卡、不删源。返回回读是否确认已清。 */
async function detachV2CardsFromAllReviewSets(blockIDs: readonly string[], cardIDs: readonly string[]): Promise<boolean> {
    const clean = [...new Set(blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    const knownCards = new Set(cardIDs.map(id => String(id || "").trim()).filter(Boolean));
    if (knownCards.size === 0) return true;
    const refs = await listV2ReviewSetRefs();
    if (refs === null) return false;
    for (const ref of refs) {
        const members = await previewV2ReviewSetMembers(ref.id, clean);
        if (!members) return false;
        // previewReviewSet 只返回 cardID（不保证带 sourceBlockID/references），用全局卡片 ID 交集判定归属。
        const hitCards = [...members.cardIDs].filter(id => knownCards.has(id));
        if (hitCards.length === 0) continue;
        try {
            await setV2ReviewSetMembershipsSafe(
                ref.id,
                hitCards,
                ref.isDynamic ? "exclude" : "automatic",
            );
        } catch {
            return false;
        }
        const after = await previewV2ReviewSetMembers(ref.id, clean);
        if (!after || [...after.cardIDs].some(id => knownCards.has(id))) return false;
    }
    return true;
}

export async function removeV2CardsByBlockIDs(params: {
    blockIDs: string[];
    deckID?: string;
    isDynamicDeck?: boolean;
    mode?: "automatic" | "exclude";
    /** 无 deckID 时只解除 review set 归属（“从卡组移除”菜单路径）；默认删源以兼容撤销/批量删除。 */
    detachOnly?: boolean;
}): Promise<{ hadCards: boolean; blockIDs: string[]; cardIDs: string[]; sourceIDs: string[]; verified: boolean }> {
    const cleanIDs = [...new Set(params.blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (cleanIDs.length === 0 || !hasV2TransportAvailable()) {
        return { hadCards: false, blockIDs: [], cardIDs: [], sourceIDs: [], verified: true };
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
        return { hadCards: false, blockIDs: [], cardIDs: [], sourceIDs: [], verified: true };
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

    const returnedBlocks = matchedBlockIDs.length > 0 ? matchedBlockIDs : cleanIDs;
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
        // 组内移除是成员关系变更，卡本身仍存在于库；必须回读该 review set 的成员关系，
        // 不能用全局 blockID 探针（卡片保留时会继续命中）。
        const after = await previewV2ReviewSetMembers(params.deckID, cleanIDs);
        const verified = Boolean(after) && ![...after!.cardIDs].some(id => cardIDs.includes(id));
        return { hadCards: true, blockIDs: returnedBlocks, cardIDs, sourceIDs, verified };
    }

    if (params.detachOnly) {
        // 孙堃 Ruling（msg#13855）：无 deckID 时只解除卡组归属、保留卡源与块。
        const verified = await detachV2CardsFromAllReviewSets(cleanIDs, cardIDs);
        return { hadCards: true, blockIDs: returnedBlocks, cardIDs, sourceIDs, verified };
    }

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
    // manageSourceLifecycle 没抛错 ≠ 已删除：必须回读确认，未删掉或无法验证（null）则回落 manageCards(remove)。
    if (deletedViaSource) {
        deletedViaSource = (await verifyV2CardBlocksGone([...cleanIDs, ...returnedBlocks])) === true;
    }
    if (!deletedViaSource && cardIDs.length > 0) {
        await manageV2CardsSafe("remove", cardIDs).catch(() => false);
    }
    // 只有明确回读到「已删净」才报 verified:true；null（查询不可用）按未验证处理。
    const verified = (await verifyV2CardBlocksGone([...cleanIDs, ...returnedBlocks])) === true;
    return { hadCards: true, blockIDs: returnedBlocks, cardIDs, sourceIDs, verified };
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

/**
 * 读路径统一卡片探针（12.41 Phase 1）：
 * - V2 Active：queryCards 按 blockID / primaryBlockID 精确谓词分页反查（默认 includeConflicts:true），
 *   返回 cardID/sourceID/sourceType/reviewSetIDs/stateRevisionID 等结构化信息；
 * - 其余状态（Legacy/Unknown/Preparing/LegacyDiverged 或 3.8.x 无 transport）：直接走 riff，0 次 V2 请求；
 * - V2 查询失败/部分失败：回退 riff（degraded=true），调用方无需自行分支。
 */
export interface ProbedBlockCard {
    cardID: string;
    sourceID: string;
    sourceType: string;
    reviewSetIDs: string[];
    stateRevisionID?: string;
    blockID: string;
    origin: "v2" | "riff";
    primaryBlockID?: string;
    reviewState?: string;
    due?: number;
    suspended?: boolean;
    conflict?: boolean;
    hasCardRecord?: boolean;
    riffCard?: any;
    raw?: any;
}

export interface ProbeV2CardsOptions {
    includeConflicts?: boolean;
    includeInactive?: boolean;
    now?: number;
    latestKey?: string;
    pageSize?: number;
    maxPages?: number;
}

export interface V2CardsProbeResult {
    byBlock: Map<string, ProbedBlockCard[]>;
    cards: ProbedBlockCard[];
    readable: boolean;
    complete: boolean;
    includeConflicts: boolean;
    fieldsSucceeded: string[];
    fieldsFailed: string[];
}

function cleanProbeBlockIDs(ids: readonly unknown[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of ids ?? []) {
        const value = typeof raw === "string" ? raw.trim() : "";
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}

function collectReviewSetIDsFromUnknown(value: unknown, out: Set<string>): void {
    if (typeof value === "string") {
        const clean = value.trim();
        if (clean) out.add(clean);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) collectReviewSetIDsFromUnknown(item, out);
        return;
    }
    if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        for (const key of ["reviewSetID", "reviewSetId", "id", "entityID", "reviewSet"]) {
            const candidate = obj[key];
            if (typeof candidate === "string" && candidate.trim()) {
                out.add(candidate.trim());
                return;
            }
        }
    }
}

function buildProbeBlockPredicate(blockIDs: readonly string[], field: "blockID" | "primaryBlockID"): Record<string, unknown> | null {
    const ids = cleanProbeBlockIDs(blockIDs);
    if (ids.length === 0) return null;
    return {
        version: 1,
        root: ids.length === 1
            ? { operator: "predicate", field, comparator: "equal", value: ids[0] }
            : { operator: "predicate", field, comparator: "in", value: ids },
    };
}

function extractProbeReviewSetIDs(raw: any, card: any): string[] {
    const out = new Set<string>();
    const sources = [
        raw?.reviewSetIDs, raw?.reviewSetIds, raw?.reviewSets, raw?.reviewSetMemberships, raw?.memberships,
        raw?.source?.reviewSetIDs, raw?.card?.reviewSetIDs, card?.reviewSetIDs,
        raw?.reviewSetID, raw?.reviewSetId, raw?.card?.reviewSetID, card?.reviewSetID,
    ];
    for (const source of sources) collectReviewSetIDsFromUnknown(source, out);
    return [...out];
}

function collectProbeBlockCandidates(raw: any, card: any): string[] {
    const out = new Set<string>();
    const push = (value: unknown) => {
        if (typeof value === "string" && value.trim()) out.add(value.trim());
    };
    push(resolveV2BlockID(raw));
    push(raw?.sourceBlockID);
    push(raw?.primaryRefID);
    push(raw?.source?.primaryRefID);
    push(raw?.blockID);
    push(card?.blockID);
    push(raw?.card?.blockID);
    push(card?.sourceID);
    push(raw?.sourceID);
    const refs = Array.isArray(raw?.references) ? raw.references : [];
    for (const ref of refs) {
        if (ref?.entityID && (!ref?.entityType || ref.entityType === "block")) push(ref.entityID);
    }
    return [...out];
}

/** 低层 V2-only 探针：只查 /api/flashcard/queryCards，供统一探针与测试直接校验协议细节。 */
export async function probeV2CardsByBlocks(
    blockIDs: readonly string[],
    options: ProbeV2CardsOptions = {},
): Promise<V2CardsProbeResult> {
    const clean = cleanProbeBlockIDs(blockIDs);
    const includeConflicts = options.includeConflicts !== false;
    if (clean.length === 0) {
        return { byBlock: new Map(), cards: [], readable: true, complete: true, includeConflicts, fieldsSucceeded: [], fieldsFailed: [] };
    }
    if (!hasV2TransportAvailable()) {
        return { byBlock: new Map(), cards: [], readable: false, complete: false, includeConflicts, fieldsSucceeded: [], fieldsFailed: ["blockID", "primaryBlockID"] };
    }
    const requested = new Set(clean);
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const pageSize = Math.max(1, Math.min(500, Number(options.pageSize ?? V2_ENTITY_PAGE_SIZE) || V2_ENTITY_PAGE_SIZE));
    const maxPages = Math.max(1, Number(options.maxPages ?? 50) || 50);
    const laneOptions = options.latestKey ? { latestKey: options.latestKey } : undefined;
    const collected = new Map<string, { record: ProbedBlockCard; blocks: Set<string> }>();
    const fieldsSucceeded: string[] = [];
    const fieldsFailed: string[] = [];
    let partialFailure = false;

    const register = (raw: any) => {
        const card = raw?.card ?? raw ?? {};
        const cardID = String(card?.id ?? raw?.cardID ?? raw?.id ?? "").trim();
        if (!cardID) return;
        const matchedBlocks = collectProbeBlockCandidates(raw, card).filter(id => requested.has(id));
        const sourceID = String(card?.sourceID ?? raw?.sourceID ?? "").trim();
        const sourceType = String(raw?.sourceType ?? raw?.source?.sourceType ?? card?.sourceType ?? "").trim() || "block";
        const reviewSetIDs = extractProbeReviewSetIDs(raw, card);
        const rs = raw?.reviewState ?? raw?.state ?? {};
        const stateRevisionID = String(rs?.stateRevisionID ?? raw?.stateRevisionID ?? card?.stateRevisionID ?? "").trim() || undefined;
        const primaryBlockID = [raw?.primaryRefID, raw?.source?.primaryRefID, card?.primaryBlockID, raw?.primaryBlockID]
            .map(v => (typeof v === "string" ? v.trim() : ""))
            .find(Boolean);
        const existing = collected.get(cardID);
        if (existing) {
            for (const bid of matchedBlocks) existing.blocks.add(bid);
            if (existing.record.reviewSetIDs.length === 0 && reviewSetIDs.length > 0) existing.record.reviewSetIDs = reviewSetIDs;
            if (!existing.record.stateRevisionID && stateRevisionID) existing.record.stateRevisionID = stateRevisionID;
            return;
        }
        const dueNum = Number(rs?.due);
        collected.set(cardID, {
            blocks: new Set(matchedBlocks),
            record: {
                cardID,
                sourceID,
                sourceType,
                reviewSetIDs,
                ...(stateRevisionID ? { stateRevisionID } : {}),
                blockID: matchedBlocks[0] ?? "",
                origin: "v2",
                ...(primaryBlockID ? { primaryBlockID } : {}),
                ...(typeof rs?.state === "string" && rs.state.trim() ? { reviewState: rs.state.trim().toLowerCase() } : {}),
                ...(Number.isFinite(dueNum) ? { due: dueNum } : {}),
                suspended: Boolean(rs?.suspended),
                conflict: Boolean(raw?.hasUnresolvedConflict),
                hasCardRecord: true,
            },
        });
    };

    const CHUNK = 100;
    for (const field of ["blockID", "primaryBlockID"] as const) {
        let fieldOk = false;
        for (let i = 0; i < clean.length; i += CHUNK) {
            const chunk = clean.slice(i, i + CHUNK);
            const query = buildProbeBlockPredicate(chunk, field);
            if (!query) continue;
            let offset = 0;
            let prevSig = "";
            try {
                let reachedEnd = false;
                for (let page = 0; page < maxPages; page++) {
                    const res = await queryFlashcards({
                        query,
                        options: {
                            now,
                            includeInactive: options.includeInactive === true,
                            includeSuspended: true,
                            includeBuried: true,
                            includePaused: true,
                            includeConflicts,
                            groupBySource: false,
                            limit: pageSize,
                            offset,
                        },
                    }, laneOptions);
                    const batch = Array.isArray(res?.cards) ? (res.cards as any[]) : [];
                    for (const raw of batch) register(raw);
                    fieldOk = true;
                    if (batch.length === 0) { reachedEnd = true; break; }
                    const total = Number(res?.total);
                    if (Number.isFinite(total) && total >= 0 && offset + batch.length >= total) { reachedEnd = true; break; }
                    if (batch.length < pageSize) { reachedEnd = true; break; }
                    const firstKey = String(batch[0]?.card?.id ?? batch[0]?.id ?? "");
                    const lastKey = String(batch[batch.length - 1]?.card?.id ?? batch[batch.length - 1]?.id ?? "");
                    const sig = `${firstKey}:${lastKey}:${batch.length}`;
                    if (sig === prevSig) { reachedEnd = true; break; } // 内核忽略 offset 时防死循环
                    prevSig = sig;
                    offset += batch.length;
                }
                // 翻页达到 maxPages 上限但尚未到末尾：结果不完整，标记 partialFailure 让双轨层保留 partial 并可回退 riff
                if (!reachedEnd) partialFailure = true;
            } catch (err) {
                if (isStaleRequestError(err)) throw err;
                partialFailure = true;
            }
        }
        if (fieldOk) fieldsSucceeded.push(field);
        else fieldsFailed.push(field);
    }

    const cards = [...collected.values()].map(entry => entry.record);
    const byBlock = new Map<string, ProbedBlockCard[]>();
    for (const entry of collected.values()) {
        for (const bid of entry.blocks) {
            const list = byBlock.get(bid) ?? [];
            list.push(entry.record);
            byBlock.set(bid, list);
        }
    }
    const complete = fieldsFailed.length === 0 && !partialFailure;
    return { byBlock, cards, readable: fieldsSucceeded.length > 0, complete, includeConflicts, fieldsSucceeded, fieldsFailed };
}

export interface CardsByBlocksProbeOptions extends ProbeV2CardsOptions {
    v2State?: FlashcardV2State | null;
    /** V2 查询成功但 0 命中时是否再走 riff（兼容历史查重口径：V2 索引延迟时避免漏判）。 */
    fallbackOnEmpty?: boolean;
}

export interface CardsByBlocksProbeResult {
    byBlock: Map<string, ProbedBlockCard[]>;
    cards: ProbedBlockCard[];
    track: "v2" | "riff";
    readable: boolean;
    degraded: boolean;
    riffBlocks?: any[];
}

function mapRiffProbeBlocks(rawBlocks: any[], cleanIDs: readonly string[]): { byBlock: Map<string, ProbedBlockCard[]>; cards: ProbedBlockCard[] } {
    const requested = new Set(cleanIDs);
    const byBlock = new Map<string, ProbedBlockCard[]>();
    const cards: ProbedBlockCard[] = [];
    for (const block of rawBlocks ?? []) {
        if (!block || typeof block !== "object") continue;
        const id = String(block.id ?? block.blockID ?? "").trim();
        if (!id) continue;
        const parsed = parseRiffBlocksResponse([block], id);
        const record: ProbedBlockCard = {
            cardID: id,
            sourceID: String(block.riffCard?.sourceID ?? block.sourceID ?? id).trim(),
            sourceType: "block",
            reviewSetIDs: parsed.deckIDs,
            blockID: id,
            origin: "riff",
            ...(block.riffCard ? { riffCard: block.riffCard } : {}),
            hasCardRecord: parsed.hasCardRecord,
            raw: block,
        };
        cards.push(record);
        if (requested.has(id)) {
            const list = byBlock.get(id) ?? [];
            list.push(record);
            byBlock.set(id, list);
        }
    }
    return { byBlock, cards };
}

/**
 * 双轨统一卡片探针：
 * - `v2State === "Active"` 且有 transport：走 `probeV2CardsByBlocks`（V2-first）；失败/部分失败回退 riff；
 * - 其余状态（Legacy/Unknown/Preparing/LegacyDiverged/未提供）：直接 riff，**0 次 V2 请求**（3.8.x 兼容）。
 */
export async function probeCardsByBlocks(
    blockIDs: readonly string[],
    options: CardsByBlocksProbeOptions = {},
): Promise<CardsByBlocksProbeResult> {
    const clean = cleanProbeBlockIDs(blockIDs);
    const v2Eligible = isV2Active(options.v2State) && hasV2TransportAvailable();
    if (clean.length === 0) {
        return { byBlock: new Map(), cards: [], track: v2Eligible ? "v2" : "riff", readable: true, degraded: false, riffBlocks: [] };
    }
    let v2Result: V2CardsProbeResult | null = null;
    let degraded = false;
    if (v2Eligible) {
        try {
            v2Result = await probeV2CardsByBlocks(clean, options);
        } catch (err) {
            if (isStaleRequestError(err)) throw err;
            v2Result = null;
        }
        if (v2Result?.complete) {
            if (options.fallbackOnEmpty && v2Result.cards.length === 0) {
                degraded = false; // 主动口径回落，不算降级
            } else {
                return {
                    byBlock: v2Result.byBlock,
                    cards: v2Result.cards,
                    track: "v2",
                    readable: true,
                    degraded: false,
                };
            }
        } else {
            degraded = true;
        }
    }
    let riffRawBlocks: any[] = [];
    try {
        const res = await riffMod.getRiffCardsByBlockIDs(clean);
        const rawBlocks = Array.isArray((res as any)?.blocks) ? ((res as any).blocks as any[]) : [];
        riffRawBlocks = rawBlocks;
        const mapped = mapRiffProbeBlocks(rawBlocks, clean);
        // V2 部分字段成功（complete=false 但 readable=true）：与 riff 结果合并，保留已命中的 V2 结果
        if (v2Result && !v2Result.complete && v2Result.readable) {
            const byBlock = new Map<string, ProbedBlockCard[]>();
            for (const [blockID, cards] of v2Result.byBlock) byBlock.set(blockID, [...cards]);
            for (const [blockID, cards] of mapped.byBlock) {
                const list = byBlock.get(blockID) ?? [];
                for (const card of cards) {
                    if (!list.some(existing => existing.origin === card.origin && existing.cardID === card.cardID)) list.push(card);
                }
                byBlock.set(blockID, list);
            }
            const cards: ProbedBlockCard[] = [...v2Result.cards];
            for (const card of mapped.cards) {
                if (!cards.some(existing => existing.origin === card.origin && existing.cardID === card.cardID)) cards.push(card);
            }
            return { byBlock, cards, track: "v2", readable: true, degraded: true, riffBlocks: rawBlocks };
        }
        return {
            byBlock: mapped.byBlock,
            cards: mapped.cards,
            track: "riff",
            readable: true,
            degraded,
            riffBlocks: rawBlocks,
        };
    } catch (err) {
        if (isStaleRequestError(err)) throw err;
        if (v2Result?.complete) {
            return { byBlock: v2Result.byBlock, cards: v2Result.cards, track: "v2", readable: true, degraded: false };
        }
        // riff 回退也失败：保留 partial V2 命中，避免丢失已成功字段；完全无 V2 结果才上抛
        if (v2Result?.readable) {
            return { byBlock: v2Result.byBlock, cards: v2Result.cards, track: "v2", readable: true, degraded: true, ...(riffRawBlocks.length ? { riffBlocks: riffRawBlocks } : {}) };
        }
        throw err;
    }
}

export interface ReviewSetSummaryAggregate {
    perSet: Record<string, { reviewSetID: string; cards: number; due: number; included?: number; excluded?: number }>;
    totalCards: number;
    totalDue: number;
    degraded: boolean;
}

/**
 * summarizeReviewSets 聚合封装（12.41）：dedupe + 分片请求（默认每片 100 个 reviewSet）+
 * 冲突卡 `cards=0` 时沿用 included-excluded 口径 + 汇总 totalCards/totalDue。
 * 非 Active / 无 transport 不发任何请求（degraded=true），由调用方决定回退。
 */
export async function summarizeReviewSetsAggregate(
    reviewSetIDs: readonly string[],
    options: { v2State?: FlashcardV2State | null; now?: number; chunkSize?: number } = {},
): Promise<ReviewSetSummaryAggregate> {
    const ids = cleanProbeBlockIDs(reviewSetIDs);
    if (ids.length === 0) return { perSet: {}, totalCards: 0, totalDue: 0, degraded: false };
    if (options.v2State !== undefined && !isV2Active(options.v2State)) {
        return { perSet: {}, totalCards: 0, totalDue: 0, degraded: true };
    }
    if (!hasV2TransportAvailable()) return { perSet: {}, totalCards: 0, totalDue: 0, degraded: true };
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const chunkSize = Math.max(1, Math.min(500, Number(options.chunkSize ?? 100) || 100));
    const perSet: ReviewSetSummaryAggregate["perSet"] = {};
    let degraded = false;
    for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        try {
            const res = await summarizeFlashcardReviewSets({ reviewSetIDs: chunk, now });
            const summaries = res?.summaries ?? {};
            for (const id of chunk) {
                const summary: any = (summaries as any)[id];
                if (!summary || typeof summary !== "object") {
                    perSet[id] = { reviewSetID: id, cards: 0, due: 0 };
                    continue;
                }
                const included = Number.isFinite(Number(summary.included)) && Number(summary.included) >= 0 ? Number(summary.included) : undefined;
                const excluded = Number.isFinite(Number(summary.excluded)) && Number(summary.excluded) >= 0 ? Number(summary.excluded) : undefined;
                const dueNum = Number(summary.due);
                perSet[id] = {
                    reviewSetID: id,
                    cards: summaryCardCount(summary),
                    due: Number.isFinite(dueNum) && dueNum > 0 ? dueNum : 0,
                    ...(included !== undefined ? { included } : {}),
                    ...(excluded !== undefined ? { excluded } : {}),
                };
            }
        } catch (err) {
            if (isStaleRequestError(err)) throw err;
            degraded = true;
        }
    }
    let totalCards = 0;
    let totalDue = 0;
    for (const id of ids) {
        const s = perSet[id];
        if (!s) continue;
        totalCards += s.cards;
        totalDue += s.due;
    }
    return { perSet, totalCards, totalDue, degraded };
}

// ---- 12.41 Phase 3：来源历史 / 恢复（3.9+ V2 专属；3.8.x/Legacy 0 请求优雅降级） ----

export interface SourceHistoryRevision {
    revisionID: string;
    updatedAt?: number;
    operationID?: string;
    sourceID?: string;
    sourceType?: string;
    primaryRefID?: string;
    title?: string;
    preview?: string;
    /** 上游 3.9 列表包含保留墓碑：归一化保留标记，fetchSourceHistoryDualTrack 列表会过滤 deleted===true。 */
    deleted?: boolean;
    raw?: Record<string, unknown>;
}

export interface SourceHistoryResult {
    supported: boolean;
    degraded: boolean;
    reason?: "invalid" | "v2-inactive" | "no-transport" | "not-found" | "unsupported" | "error";
    message?: string;
    sourceID: string;
    currentRevisionID: string;
    revisions: SourceHistoryRevision[];
    /** 仅当上游显式返回 total/count 时携带；上游 3.9 versions 列表无总数字段，不伪造。 */
    total?: number;
    hasMore: boolean;
    nextOffset?: number;
}

export interface SourceHistoryQueryOptions {
    v2State?: FlashcardV2State | null;
    sourceID: string;
    revisionID?: string;
    limit?: number;
    offset?: number;
}

export interface RestoreSourceHistoryOptions {
    v2State?: FlashcardV2State | null;
    sourceID: string;
    revisionID: string;
    /** 当前来源 revisionID（乐观锁）；缺省时先 getEntity(cardSource) 读取，读不到即中止，绝不裸写 */
    expectedRevisionID?: string;
    /** 幂等 operationID：同一确认动作重试必须复用同一值 */
    operationID?: string;
    updatedAt?: number;
}

export interface RestoreSourceHistoryResult {
    ok: boolean;
    code?: "invalid" | "not-supported" | "unsupported" | "not-found" | "conflict" | "error";
    message?: string;
    sourceID: string;
    revisionID?: string;
    operationID?: string;
    currentRevisionID?: string;
    raw?: Record<string, unknown>;
}

function kernelErrorCodeValue(err: unknown): number | null {
    const direct = Number((err as any)?.code);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const msg = err instanceof Error ? err.message : String(err ?? "");
    const match = /code=(-?\d+)/.exec(msg);
    return match ? Number(match[1]) : null;
}

function kernelErrorMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    return String(err ?? "未知错误");
}

/** 上游业务失败是 HTTP 200 + code:-1；`flashcard entity was not found`（墓碑/不存在目标）单独归类 not-found。 */
function isEntityNotFoundHistoryError(err: unknown): boolean {
    const msg = kernelErrorMessage(err).toLowerCase();
    return /flashcard entity was not found|source entity was not found|flashcard source was not found/.test(msg);
}

function isUnsupportedHistoryError(err: unknown): boolean {
    if (isEntityNotFoundHistoryError(err)) return false;
    const code = kernelErrorCodeValue(err);
    if (code === 404 || code === 405 || code === 501) return true;
    const msg = kernelErrorMessage(err).toLowerCase();
    // 注意：不能使用裸 /not found/——上游 `flashcard entity was not found` 是业务性不存在，不是端点不支持。
    return /not supported|unsupported|unknown (endpoint|api|method|route)|(?:endpoint|route|api|method|handler)[^\n]{0,30}not found|\b404\b|不支持/.test(msg);
}

function isConflictHistoryError(err: unknown): boolean {
    const code = kernelErrorCodeValue(err);
    if (code === 409) return true;
    const msg = kernelErrorMessage(err).toLowerCase();
    return /conflict|stale|expectedrevision|revision.*(mismatch|changed|conflict)|version mismatch|版本冲突|已被修改|冲突/.test(msg);
}

function extractSourceHistoryEntries(res: any): any[] {
    if (Array.isArray(res)) return res;
    for (const key of ["revisions", "history", "items", "entries", "records", "versions"]) {
        if (Array.isArray(res?.[key])) return res[key];
    }
    if (Array.isArray(res?.history?.revisions)) return res.history.revisions;
    if (Array.isArray(res?.history?.items)) return res.history.items;
    if (Array.isArray(res?.source?.revisions)) return res.source.revisions;
    if (Array.isArray(res?.data?.revisions)) return res.data.revisions;
    return [];
}

function normalizeSourceHistoryEntry(raw: any, sourceID: string): SourceHistoryRevision | null {
    if (!raw || typeof raw !== "object") return null;
    const payload = (raw.payload && typeof raw.payload === "object"
        ? raw.payload
        : raw.revision?.payload && typeof raw.revision.payload === "object"
            ? raw.revision.payload
            : raw.snapshot && typeof raw.snapshot === "object"
                ? raw.snapshot
                : {}) as Record<string, any>;
    const revisionID = String(
        raw.revisionID ?? raw.revisionId ?? raw.revision?.revisionID ?? raw.id ?? raw.entityRevisionID ?? raw.stateRevisionID ?? "",
    ).trim();
    if (!revisionID) return null;
    const pick = (...values: unknown[]): string => {
        for (const value of values) {
            if (typeof value === "string" && value.trim()) return value.trim();
        }
        return "";
    };
    const updatedAtNum = Number(raw.updatedAt ?? raw.changedAt ?? raw.createdAt ?? raw.timestamp ?? raw.revision?.updatedAt ?? payload.updatedAt);
    const operationID = pick(raw.operationID, raw.operationId, raw.opID, raw.revision?.operationID, payload.operationID);
    const sourceType = pick(raw.sourceType, payload.sourceType, raw.source?.sourceType);
    const primaryRefID = pick(raw.primaryRefID, raw.primaryBlockID, raw.sourceBlockID, raw.blockID, payload.primaryRefID, payload.primaryBlockID, payload.sourceBlockID);
    const title = pick(raw.sourceTitle, raw.title, raw.name, payload.sourceTitle, payload.title, payload.name);
    const preview = pick(raw.preview, raw.previewText, raw.excerpt, raw.summary, payload.preview, payload.excerpt, payload.summary, payload.title, raw.sourceTitle, title);
    const deleted = (raw.deleted ?? raw.revision?.deleted ?? payload.deleted) === true;
    return {
        revisionID,
        ...(Number.isFinite(updatedAtNum) && updatedAtNum > 0 ? { updatedAt: updatedAtNum } : {}),
        ...(operationID ? { operationID } : {}),
        ...(sourceID ? { sourceID } : {}),
        ...(sourceType ? { sourceType } : {}),
        ...(primaryRefID ? { primaryRefID } : {}),
        ...(title ? { title } : {}),
        ...(preview ? { preview } : {}),
        ...(deleted ? { deleted: true } : {}),
        raw: raw as Record<string, unknown>,
    };
}

/** 读取 V2 来源历史（双轨降级；非 Active / 无 transport 时 0 次网络请求）。 */
export async function fetchSourceHistoryDualTrack(options: SourceHistoryQueryOptions): Promise<SourceHistoryResult> {
    const sourceID = String(options?.sourceID ?? "").trim();
    const base: SourceHistoryResult = {
        supported: false,
        degraded: true,
        sourceID,
        currentRevisionID: "",
        revisions: [],
        hasMore: false,
    };
    if (!sourceID) return { ...base, reason: "invalid", message: "缺少来源 ID" };
    if (!isV2Active(options.v2State)) {
        return { ...base, reason: "v2-inactive", message: "仅思源 3.9+ 闪卡 V2 支持来源历史" };
    }
    if (!hasV2TransportAvailable()) {
        return { ...base, reason: "no-transport", message: "当前环境无法连接思源 V2 接口" };
    }
    const limit = Math.max(1, Math.min(100, Number(options.limit ?? 20) || 20));
    const offset = Math.max(0, Number(options.offset ?? 0) || 0);
    let currentRevisionID = "";

    // 先取 cardSource 当前 revisionID（页面展示“当前版本”+ 恢复时作为 expectedRevisionID 基准）
    // 契约：expectedRevisionID 必须来自 cardSource 实体 revision；history 返回的 currentRevisionID 仅作兜底，不覆盖实体值。
    try {
        const entity = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
        if (entity?.found === false) {
            return { ...base, reason: "not-found", message: "来源不存在或已被删除" };
        }
        currentRevisionID = String(
            entity?.revision?.revisionID ?? entity?.revision?.payload?.revisionID ?? "",
        ).trim();
    } catch (err) {
        if (isStaleRequestError(err)) throw err;
        if (isEntityNotFoundHistoryError(err)) {
            return { ...base, currentRevisionID, reason: "not-found", message: "来源不存在或已被删除" };
        }
        if (isUnsupportedHistoryError(err)) {
            return { ...base, currentRevisionID, reason: "unsupported", message: "当前思源版本不支持来源历史" };
        }
        // getEntity 其他失败：继续尝试 getSourceHistory（它可能仍可用），失败时在下方统一报错
    }

    try {
        // P0（上游 3.9 契约）：列表请求必须 RevisionID == "" 才返回 { versions: [...] }；
        // 显式 revisionID 才走单版本详情（返回 { revision, references, modes, documents }）。
        // 绝不把 getEntity 当前 revisionID 默认塞进列表请求，否则真实 3.9 列表恒空。
        const requestedRevision = String(options.revisionID ?? "").trim();
        // P2：上游列表无 total/hasMore，用 limit+1 探测是否有下一页（上限 100），不伪造 total。
        const probeLimit = Math.min(limit + 1, 100);
        const payload: FlashcardV2SourceHistoryPayload = { sourceID, limit: probeLimit, offset };
        if (requestedRevision) payload.revisionID = requestedRevision;
        const res = await getFlashcardSourceHistory(payload);
        const source = res as any;
        const rawEntries: any[] = requestedRevision && source?.revision && typeof source.revision === "object"
            ? [source.revision]
            : extractSourceHistoryEntries(source);
        // P2 边界：先按原始页切片再归一/过滤墓碑。nextOffset 按原始行数（offset + limit）推进，
        // 若先过滤墓碑再切片，探测行（第 limit+1 行）可能被补进本页并被下一页重取，导致重复 revisionID/key。
        const pageEntries = rawEntries.slice(0, limit);
        const normalized = pageEntries
            .map((raw) => normalizeSourceHistoryEntry(raw, sourceID))
            .filter((item): item is SourceHistoryRevision => Boolean(item));
        // P1：上游列表 SQL 含保留墓碑（deleted:true），过滤掉不可恢复的墓碑版本
        const liveRevisions = normalized.filter(item => item.deleted !== true);
        // 优先保留实体 revision（expectedRevisionID 基准）；仅实体未给出 revisionID 时才用 history 返回值兜底
        const resCurrent = String(
            source?.currentRevisionID ?? source?.currentStateRevisionID ?? source?.headRevisionID
            ?? source?.revision?.revisionID ?? source?.entity?.revisionID ?? source?.revisionID ?? "",
        ).trim();
        if (!currentRevisionID && resCurrent) currentRevisionID = resCurrent;
        const totalRaw = Number(source?.total ?? source?.count);
        const totalKnown = Number.isFinite(totalRaw) && totalRaw >= 0;
        const rawCount = rawEntries.length;
        const hasMoreRaw = source?.hasMore ?? source?.hasNext ?? source?.has_more;
        let hasMore = false;
        if (requestedRevision) {
            hasMore = false; // 单版本详情无下一页
        } else if (typeof hasMoreRaw === "boolean") {
            hasMore = hasMoreRaw;
        } else if (totalKnown) {
            hasMore = offset + Math.min(rawCount, limit) < totalRaw;
        } else {
            // limit+1 探测：返回超过 limit 条说明还有下一页；恰好 limit 条不算“还有更多”
            hasMore = rawCount > limit;
        }
        const revisions = liveRevisions;
        return {
            supported: true,
            degraded: false,
            sourceID,
            currentRevisionID,
            revisions,
            ...(totalKnown ? { total: totalRaw } : {}),
            hasMore,
            ...(hasMore ? { nextOffset: offset + limit } : {}),
        };
    } catch (err) {
        if (isStaleRequestError(err)) throw err;
        if (isEntityNotFoundHistoryError(err)) {
            return { ...base, currentRevisionID, reason: "not-found", message: "来源不存在或已被删除" };
        }
        if (isUnsupportedHistoryError(err)) {
            return { ...base, currentRevisionID, reason: "unsupported", message: "当前思源版本不支持来源历史" };
        }
        return { ...base, currentRevisionID, supported: true, reason: "error", message: kernelErrorMessage(err) };
    }
}

/** 恢复 V2 来源到指定历史版本：显式 expectedRevisionID 乐观锁 + 幂等 operationID；冲突/不支持均返回结构化结果不静默。 */
export async function restoreSourceHistoryDualTrack(options: RestoreSourceHistoryOptions): Promise<RestoreSourceHistoryResult> {
    const sourceID = String(options?.sourceID ?? "").trim();
    const revisionID = String(options?.revisionID ?? "").trim();
    if (!sourceID || !revisionID) {
        return { ok: false, code: "invalid", message: "缺少来源或版本 ID", sourceID, revisionID };
    }
    if (!isV2Active(options.v2State)) {
        return { ok: false, code: "not-supported", message: "仅思源 3.9+ 闪卡 V2 支持来源历史恢复", sourceID, revisionID };
    }
    if (!hasV2TransportAvailable()) {
        return { ok: false, code: "not-supported", message: "当前环境无法连接思源 V2 接口", sourceID, revisionID };
    }
    const operationID = String(options.operationID ?? "").trim() || makeOpId();
    let expectedRevisionID = String(options.expectedRevisionID ?? "").trim();
    if (!expectedRevisionID) {
        try {
            const entity = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
            if (entity?.found === false) {
                return { ok: false, code: "conflict", message: "来源不存在或已被修改，请刷新来源历史后重试", sourceID, revisionID, operationID };
            }
            expectedRevisionID = String(entity?.revision?.revisionID ?? entity?.revision?.payload?.revisionID ?? "").trim();
        } catch (err) {
            if (isStaleRequestError(err)) throw err;
            if (isEntityNotFoundHistoryError(err)) {
                return { ok: false, code: "not-found", message: "来源不存在或已被删除", sourceID, revisionID, operationID };
            }
            if (isUnsupportedHistoryError(err)) {
                return { ok: false, code: "unsupported", message: "当前思源版本不支持来源历史恢复", sourceID, revisionID, operationID };
            }
            return { ok: false, code: "error", message: `读取来源当前版本失败：${kernelErrorMessage(err)}`, sourceID, revisionID, operationID };
        }
    }
    if (!expectedRevisionID) {
        return { ok: false, code: "conflict", message: "无法确认来源当前版本，已中止恢复；请刷新历史后重试", sourceID, revisionID, operationID };
    }
    const updatedAt = Number.isFinite(Number(options.updatedAt)) ? Number(options.updatedAt) : Date.now();
    try {
        const res = await restoreFlashcardSourceHistory({
            operationID,
            sourceID,
            revisionID,
            expectedRevisionID,
            updatedAt,
        });
        const source = res as any;
        const nextRevisionID = String(
            source?.revision?.revisionID ?? source?.revisionID ?? source?.newRevisionID
            ?? source?.currentRevisionID ?? source?.stateRevisionID ?? "",
        ).trim();
        return {
            ok: true,
            sourceID,
            revisionID,
            operationID,
            currentRevisionID: nextRevisionID || expectedRevisionID,
            raw: source && typeof source === "object" ? source : {},
        };
    } catch (err) {
        if (isStaleRequestError(err)) throw err;
        if (isEntityNotFoundHistoryError(err)) {
            return { ok: false, code: "not-found", message: "来源不存在或已被删除", sourceID, revisionID, operationID };
        }
        if (isUnsupportedHistoryError(err)) {
            return { ok: false, code: "unsupported", message: "当前思源版本不支持来源历史恢复", sourceID, revisionID, operationID };
        }
        if (isConflictHistoryError(err)) {
            return { ok: false, code: "conflict", message: "来源已被其他操作更新（版本冲突），已中止恢复；请刷新来源历史后重试", sourceID, revisionID, operationID };
        }
        return { ok: false, code: "error", message: `恢复失败：${kernelErrorMessage(err)}`, sourceID, revisionID, operationID };
    }
}

/** 统一卡源探测：V2 Active 下用 queryCards 的 blockID → primaryBlockID 精确判断。 */
export async function probeV2CardBlock(blockID: string): Promise<boolean | null> {
    const clean = String(blockID || "").trim();
    if (!clean || !hasV2TransportAvailable()) return null;
    const now = Date.now();
    const options = {
        now,
        includeInactive: false,
        includeSuspended: true,
        includeBuried: true,
        includePaused: true,
        includeConflicts: true,
        groupBySource: false,
        limit: 5,
        offset: 0,
    };
    const predicate = (field: string) => ({
        version: 1,
        root: { operator: "predicate", field, comparator: "equal", value: clean },
    });
    let byBlock: Awaited<ReturnType<typeof queryFlashcards>>;
    try {
        byBlock = await queryFlashcards({ query: predicate("blockID"), options });
    } catch {
        return null;
    }
    if (Array.isArray(byBlock?.cards) && byBlock.cards.length > 0) return true;
    let byPrimary: Awaited<ReturnType<typeof queryFlashcards>>;
    try {
        byPrimary = await queryFlashcards({ query: predicate("primaryBlockID"), options });
    } catch {
        return null;
    }
    if (!byPrimary || !Array.isArray(byPrimary.cards)) return null;
    return byPrimary.cards.length > 0;
}

/**
 * 批量探测块 ID 是否已存在于 V2 卡源（blockID + primaryBlockID 双字段），
 * 供存量/孤儿扫描、标签目录、迁移判断一次性对齐，避免逐块 N 次请求。
 */
export async function fetchV2CardBlockIDs(blockIDs: readonly string[]): Promise<Set<string>> {
    const cleanIDs = [...new Set(blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    const out = new Set<string>();
    if (cleanIDs.length === 0 || !hasV2TransportAvailable()) return out;
    const now = Date.now();
    const options = {
        now,
        includeInactive: false,
        includeSuspended: true,
        includeBuried: true,
        includePaused: true,
        includeConflicts: true,
        groupBySource: false,
        limit: 200,
        offset: 0,
    };
    const collect = (items: any[]) => {
        for (const raw of items) {
            const card = raw?.card ?? raw;
            const resolved = resolveV2BlockID(raw);
            if (resolved) out.add(resolved);
            for (const candidate of [card?.blockID, card?.sourceID, raw?.sourceID]) {
                const value = String(candidate || "").trim();
                if (value) out.add(value);
            }
            const refs = Array.isArray(raw?.references) ? raw.references : [];
            for (const ref of refs) {
                if (ref?.entityID && (!ref?.entityType || ref.entityType === "block")) {
                    out.add(String(ref.entityID).trim());
                }
            }
        }
    };
    const CHUNK = 100;
    for (let i = 0; i < cleanIDs.length; i += CHUNK) {
        const chunk = cleanIDs.slice(i, i + CHUNK);
        const predicate = (field: string) => ({
            version: 1,
            root: {
                operator: "predicate",
                field,
                comparator: chunk.length === 1 ? "equal" : "in",
                value: chunk.length === 1 ? chunk[0] : chunk,
            },
        });
        for (const field of ["blockID", "primaryBlockID"] as const) {
            try {
                // 单块可对应多张卡（多模板/多语言），100 个块很容易超过单页 200；必须翻页收全。
                let offset = 0;
                for (let page = 0; page < 50; page++) {
                    const res = await queryFlashcards({
                        query: predicate(field),
                        options: { ...options, limit: V2_ENTITY_PAGE_SIZE, offset },
                    });
                    const batch = Array.isArray(res?.cards) ? res.cards : [];
                    if (batch.length === 0) break;
                    collect(batch);
                    const total = Number(res?.total);
                    if (Number.isFinite(total) && total >= 0 && offset + batch.length >= total) break;
                    if (batch.length < V2_ENTITY_PAGE_SIZE) break;
                    offset += batch.length;
                }
            } catch (err) {
                // 显式 latestKey 触发的取消不属于「字段不支持」，必须上抛而非吞成空结果。
                if (isStaleRequestError(err)) throw err;
                // 字段不被旧内核支持时跳过；调用方按 IAL 兜底。
            }
        }
    }
    return out;
}

// ---- 3.9 原生管理（暂停/旗标/预设/标签） ----

export type V2NativeFlag = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** 原生旗标：manageCards setFlag（0 表示清除）。 */
export async function setV2CardFlag(cardIDs: string[], flag: V2NativeFlag): Promise<boolean> {
    const value = Number(flag);
    if (!Number.isInteger(value) || value < 0 || value > 7) {
        throw new Error("原生旗标必须是 0–7 的整数");
    }
    return manageV2CardsSafe("setFlag", cardIDs, { flag: value });
}

/** 原生排期预设覆盖：manageCards setPreset。 */
export async function setV2CardPreset(cardIDs: string[], presetID: string): Promise<boolean> {
    const clean = String(presetID || "").trim();
    if (!clean) throw new Error("未选择排期预设");
    return manageV2CardsSafe("setPreset", cardIDs, { presetID: clean });
}

/**
 * 清除卡片级原生排期预设覆盖：回落到卡组/笔记本预设。
 * 3.9 用 `manageCards setPreset` + 空 presetID 表示「删掉这张卡的覆盖」。
 */
export async function clearV2CardPreset(cardIDs: string[]): Promise<boolean> {
    if (!cardIDs.length) return false;
    return manageV2CardsSafe("setPreset", cardIDs, { presetID: "" });
}

/**
 * 解除原生埋藏（buried）：复习页「今天不学」/兄弟卡埋藏后，管理页需要能把卡放回队列。
 * 内核没有 unbury 动作时返回 false（保持静默，由调用方回落）。
 */
export async function unburyV2Cards(cardIDs: string[]): Promise<boolean> {
    if (!cardIDs.length || !hasV2TransportAvailable()) return false;
    try {
        return await manageV2CardsSafe("unbury", cardIDs);
    } catch {
        return false;
    }
}

export interface V2NativePreset {
    id: string;
    name: string;
}

/** 列出内核 schedulerPreset 实体（含旧版默认预设）。 */
export async function listV2SchedulerPresets(v2State?: FlashcardV2State | null): Promise<V2NativePreset[]> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) return [];
    const listed = await listAllV2Entities("schedulerPreset");
    const entities = listed.entities;
    const presets = entities
        .filter(e => !e?.deleted)
        .map(e => ({
            id: String(e.entityID || e.payload?.id || ""),
            name: String(e.payload?.name || e.payload?.title || e.entityID || "").trim(),
        }))
        .filter(p => p.id && p.name);
    const defaultPresetID = listed.defaultPresetID;
    if (defaultPresetID && !presets.some(p => p.id === defaultPresetID)) {
        presets.unshift({ id: defaultPresetID, name: "默认预设" });
    }
    return presets;
}

/**
/**
 * WO-07 P1-2：确保卡组里的卡有可用排期预设（修 `kernel error: scheduler preset []`）。
 *
 * 真机结论（6807）：该错误**不是** reviewSet 缺字段——内核直接拒绝
 * `reviewSet.defaultPresetID`（"json: unknown field \"defaultPresetID\""）；
 * 真正的载体是 **cardSource.defaultPresetID**（实测 mutate 成功）。
 * legacy riff 卡组自动映射成 V2 卡源时该字段为空，内核解析出空预设数组才报错。
 * 所以这里按卡组里的卡反查卡源，只补「空预设」的源（已有值/跟随文档默认的一律不动）。
 */
async function resolveDefaultSchedulerPresetID(): Promise<string> {
    try {
        const listed = await listAllV2Entities("schedulerPreset");
        const globalDefault = listed.defaultPresetID;
        if (globalDefault) return globalDefault;
        const entities = listed.entities.filter(item => !item?.deleted);
        const named = entities.find(item => /^(default|默认预设|默认)$/i.test(String(item?.payload?.name ?? "").trim()));
        return String(named?.entityID ?? entities[0]?.entityID ?? "").trim();
    } catch {
        return "";
    }
}

export async function ensureV2ReviewSetPreset(reviewSetID: string): Promise<string> {
    const clean = String(reviewSetID ?? "").trim();
    if (!clean || !hasV2TransportAvailable()) return "";
    const presetID = await resolveDefaultSchedulerPresetID();
    if (!presetID) return "";

    // 1) 取该卡组的卡 → 2) 反查卡源 → 3) 只给「预设为空」的源补默认预设
    const sourceIDs = new Set<string>();
    try {
        const preview = await previewFlashcardReviewSet({
            reviewSetID: clean,
            now: Date.now(),
            options: { limit: 200 },
        });
        const cardIDs = Array.isArray((preview as any)?.cardIDs) ? (preview as any).cardIDs.slice(0, 200) : [];
        if (cardIDs.length > 0) {
            let offset = 0;
            for (let page = 0; page < 10; page++) {
                const cards = await queryFlashcards({
                    query: { version: 1, root: { operator: "predicate", field: "cardID", comparator: "in", value: cardIDs } },
                    options: { now: Date.now(), includeInactive: true, limit: V2_ENTITY_PAGE_SIZE, offset },
                });
                const batch = Array.isArray(cards?.cards) ? cards.cards : [];
                if (batch.length === 0) break;
                for (const item of batch as any[]) {
                    const sourceID = String(item?.card?.sourceID ?? item?.sourceID ?? "").trim();
                    if (sourceID) sourceIDs.add(sourceID);
                }
                const total = Number(cards?.total);
                if (Number.isFinite(total) && total >= 0 && offset + batch.length >= total) break;
                if (batch.length < V2_ENTITY_PAGE_SIZE) break;
                offset += batch.length;
            }
        }
    } catch {
        // 取不到卡就放弃本次修复：会话启动处会给可读文案
        return "";
    }
    if (sourceIDs.size === 0) return "";

    let repaired = 0;
    for (const sourceID of [...sourceIDs].slice(0, 200)) {
        try {
            const entity = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
            const revision = entity?.revision;
            const payload = (revision?.payload ?? {}) as Record<string, unknown>;
            if (!entity?.found || !revision || revision.deleted) continue;
            if (String(payload.defaultPresetID ?? "").trim()) continue;
            await mutateFlashcardEntities({
                operationID: makeOpId(),
                mutations: [{
                    entityType: "cardSource",
                    entityID: sourceID,
                    expectedRevisionID: revision.revisionID,
                    updatedAt: Date.now(),
                    deleted: false,
                    payload: { ...payload, defaultPresetID: presetID },
                }],
            });
            repaired += 1;
        } catch {
            // 单个源修复失败不阻断：继续修其余源
        }
    }
    return repaired > 0 ? presetID : "";
}
function isSchedulerPresetError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err ?? "");
    return /scheduler preset|预设/i.test(message) && /\[\]|empty|空/i.test(message);
}

export interface V2NativeTag {
    id: string;
    name: string;
    parentID?: string;
}

/** 列出内核原生闪卡标签。 */
export async function listV2CardTags(v2State?: FlashcardV2State | null): Promise<V2NativeTag[]> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) return [];
    const listed = await listAllV2Entities("tag");
    const entities = listed.entities;
    return entities
        .filter(e => !e?.deleted)
        .map(e => ({
            id: String(e.entityID || e.payload?.id || ""),
            name: String(e.payload?.name || e.payload?.title || e.entityID || "").trim(),
            ...(typeof e.payload?.parentID === "string" && e.payload.parentID ? { parentID: e.payload.parentID } : {}),
        }))
        .filter(t => t.id && t.name);
}

/** 新建/复用原生闪卡标签；返回 tagID。 */
export async function saveV2CardTag(name: string, parentID = ""): Promise<V2NativeTag> {
    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("标签名称不能为空");
    if (!hasV2TransportAvailable()) throw new Error("当前环境不支持原生闪卡标签");
    const tagID = `lv-tag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await saveFlashcardTag({
        operationID: makeOpId(),
        tagID,
        name: cleanName,
        ...(parentID ? { parentID } : {}),
        updatedAt: Date.now(),
    });
    const id = String((res as any)?.entityID ?? (res as any)?.revision?.entityID ?? tagID);
    return { id, name: cleanName, ...(parentID ? { parentID } : {}) };
}

/** 原子替换卡片原生标签集合（会覆盖传入卡片的旧标签，调用方须传完整目标集合）。 */
export async function assignV2CardTags(cardIDs: string[], tagIDs: string[]): Promise<boolean> {
    const targets = [...new Set(cardIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (targets.length === 0) return false;
    if (!hasV2TransportAvailable()) throw new Error("当前环境不支持原生闪卡标签");
    await setFlashcardTagAssignments({
        operationID: makeOpId(),
        targetType: "card",
        targetIDs: targets,
        tagIDs: [...new Set(tagIDs.map(id => String(id || "").trim()).filter(Boolean))],
        changedAt: Date.now(),
    });
    return true;
}

/**
 * 为笔记本范围写入默认排期预设（3.9 saveStudyPolicy 仅接受 document/notebook 作用域）。
 * 会读取当前策略修订号，避免覆盖他人并发修改。
 */
export async function saveV2NotebookStudyPolicy(
    v2State: FlashcardV2State | null | undefined,
    notebookID: string,
    defaultPresetID: string,
): Promise<boolean> {
    const scopeID = String(notebookID || "").trim();
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) return false;
    if (!scopeID) throw new Error("缺少笔记本 ID");
    const current = await getFlashcardStudyPolicy({ scopeType: "notebook", scopeID }).catch(() => null);
    const revision = (current as any)?.revision ?? (current as any)?.data?.revision;
    const payload = (revision?.payload && typeof revision.payload === "object") ? revision.payload : {};
    const expectedRevisionID = String(revision?.revisionID ?? "").trim();
    // 保留已有优先级与目标日期，仅替换默认预设。
    await saveFlashcardStudyPolicy({
        operationID: makeOpId(),
        scopeType: "notebook",
        scopeID,
        priority: String(payload.priority ?? ""),
        defaultPresetID: String(defaultPresetID || "").trim(),
        ...(typeof payload.targetDate === "number" ? { targetDate: payload.targetDate } : {}),
        ...(expectedRevisionID ? { expectedRevisionID } : {}),
        updatedAt: Date.now(),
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

// ---- WO-10 FSRS Helper：批量改期回执核对 + 原生 StudyPolicy 读写 ----

/**
 * 3.9 实测确认的管理动作名（6807 / 3.9.0，2026-12-11）：
 * - `manageCards {action:"setDue", cardIDs, due:<ms int64>, changedAt}` → code 0，data.states 回执改后 due；
 * - 非法动作 → `unsupported flashcard management action [x]`（不静默成功）。
 * 内核一次调用只接受一个 due（同一批卡共用），不同目标值必须分组调用。
 * 动作名与载荷构造来自 core/fsrs-helper（单测锁定），此处不再手写字符串。
 */
export const V2_SET_DUE_ACTION = SET_DUE_MANAGE_ACTION;

export interface V2DueWriteResult {
    /** 内核回执确认落定的卡 */
    applied: string[];
    /** 调用失败或回执 due 不匹配的卡（不假装成功） */
    failed: string[];
    /** cardID → 回执落定 due（ms） */
    afterDue: Record<string, number>;
}

/**
 * 批量改期（按目标 due 分组，每组一次内核调用）。
 * 只用回执 `data.states[cardID].due` 判定成功：没有回执就算失败。
 */
export async function setV2CardsDueSafe(params: {
    v2State?: FlashcardV2State | null;
    changes: Array<{ cardID: string; dueMs: number }>;
}): Promise<V2DueWriteResult> {
    const result: V2DueWriteResult = { applied: [], failed: [], afterDue: {} };
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable()) {
        return result;
    }
    const byDue = new Map<number, string[]>();
    for (const change of params.changes ?? []) {
        const cardID = String(change?.cardID ?? "").trim();
        const dueMs = Math.round(Number(change?.dueMs));
        if (!cardID || !Number.isFinite(dueMs) || dueMs <= 0) {
            if (cardID) result.failed.push(cardID);
            continue;
        }
        const list = byDue.get(dueMs) ?? [];
        if (!list.includes(cardID)) list.push(cardID);
        byDue.set(dueMs, list);
    }
    for (const [dueMs, cardIDs] of [...byDue.entries()].sort((a, b) => a[0] - b[0])) {
        for (let i = 0; i < cardIDs.length; i += 200) {
            const chunk = cardIDs.slice(i, i + 200);
            try {
                const res = await manageFlashcards(buildSetDuePayload({
                    operationID: makeOpId(),
                    cardIDs: chunk,
                    dueMs,
                    changedAt: Date.now(),
                })) as any;
                for (const cardID of chunk) {
                    const stateDue = Math.round(Number(res?.states?.[cardID]?.due));
                    if (Number.isFinite(stateDue) && stateDue === dueMs) {
                        result.applied.push(cardID);
                        result.afterDue[cardID] = stateDue;
                    } else {
                        result.failed.push(cardID);
                    }
                }
            } catch {
                result.failed.push(...chunk);
            }
        }
    }
    return result;
}

export interface V2HelperCard {
    cardID: string;
    /** 同源块 ID（姐妹卡分组用） */
    sourceBlockID: string;
    /** 到期毫秒（3.9 reviewState.due） */
    dueMs: number;
    /** 生效优先级（effectivePriority：exam / high / normal / low / unset） */
    priority: string;
    /** 暂停 / 埋藏 / 稍后编辑：不参与自动重排 */
    locked: boolean;
}

/**
 * WO-10 FSRS Helper 专用卡片快照（只读）：一次拿到 cardID / 同源块 / due(ms) / 优先级 / 锁定态。
 * 上限 5000 张（10 页 × 500），超过即截断并如实标记 truncated。
 */
export async function listV2HelperCards(
    v2State?: FlashcardV2State | null,
    opts: { maxCards?: number } = {},
): Promise<{ cards: V2HelperCard[]; truncated: boolean }> {
    if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
        return { cards: [], truncated: false };
    }
    const limit = 500;
    const maxCards = Math.max(limit, Math.min(5000, Math.floor(Number(opts.maxCards) || 5000)));
    const cards: V2HelperCard[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let fetched = 0;
    let more = false;
    for (let page = 0; page * limit < maxCards; page++) {
        const res = await queryFlashcards({
            options: {
                now: Date.now(),
                includeInactive: false,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
                groupBySource: false,
                limit,
                offset,
            },
        }).catch((err) => {
            if (isStaleRequestError(err)) throw err;
            return null;
        });
        const items = Array.isArray((res as any)?.cards) ? (res as any).cards as any[] : [];
        if (items.length === 0) {
            more = false;
            break;
        }
        for (const item of items) {
            const card = item?.card ?? item;
            const cardID = String(card?.id ?? "").trim();
            const dueMs = Math.round(Number(item?.reviewState?.due ?? 0));
            if (!cardID || seen.has(cardID)) continue;
            seen.add(cardID);
            const sourceBlockID = String(
                resolveV2BlockID(item) || item?.sourceBlockID || card?.sourceID || "",
            ).trim();
            const buriedUntil = Math.round(Number(item?.reviewState?.buriedUntil ?? 0));
            const editLater = card?.editLater;
            const editLaterOn = Boolean(editLater && editLater.enabled !== false && (editLater.note || editLater.updatedAt));
            cards.push({
                cardID,
                sourceBlockID,
                dueMs,
                priority: String(item?.effectivePriority ?? item?.sourcePriority ?? "").trim() || "unset",
                locked: Boolean(item?.reviewState?.suspended) || buriedUntil > Date.now() || editLaterOn,
            });
        }
        fetched += items.length;
        more = items.length >= limit;
        if (!more) break;
        offset += limit;
    }
    return { cards, truncated: more && fetched >= maxCards };
}

export interface V2StudyPolicySnapshot {
    found: boolean;
    priority: string;
    targetDate: number | null;
    revisionID: string;
}

/** 读原生 StudyPolicy（3.9 只接受 document / notebook 作用域；其他作用域返回 null）。 */
export async function readV2StudyPolicySafe(
    v2State: FlashcardV2State | null | undefined,
    scopeType: "document" | "notebook",
    scopeID: string,
): Promise<V2StudyPolicySnapshot | null> {
    const id = String(scopeID || "").trim();
    if (!isV2Active(v2State) || !hasV2TransportAvailable() || !id) return null;
    try {
        const res = await getFlashcardStudyPolicy({ scopeType, scopeID: id }) as any;
        const revision = res?.revision ?? res?.data?.revision;
        if (!revision || typeof revision !== "object") return null;
        const payload = (revision.payload && typeof revision.payload === "object") ? revision.payload : null;
        const revisionID = String(revision.revisionID ?? "").trim();
        return {
            found: Boolean(revisionID) && res?.found !== false,
            priority: String(payload?.priority ?? "").trim(),
            targetDate: Number.isFinite(Number(payload?.targetDate)) ? Number(payload.targetDate) : null,
            revisionID,
        };
    } catch {
        return null;
    }
}

export type V2StudyPolicyWriteOutcome = "written" | "skipped" | "conflict" | "unsupported" | "failed";

/**
 * 幂等写原生 StudyPolicy：先读现状，值相同 → skipped（3.9 即使同值也会产生新 revision，必须客户端拦截）；
 * 有 revision 时带 expectedRevisionID 乐观并发；冲突直接返回 conflict，不重试（防循环写）。
 */
export async function writeV2StudyPolicySafe(params: {
    v2State?: FlashcardV2State | null;
    scopeType: "document" | "notebook";
    scopeID: string;
    priority: string;
    targetDate: number;
}): Promise<{ outcome: V2StudyPolicyWriteOutcome; revisionID?: string; detail?: string }> {
    const scopeID = String(params.scopeID || "").trim();
    const targetDate = Math.round(Number(params.targetDate));
    if (!isV2Active(params.v2State) || !hasV2TransportAvailable() || !scopeID || !Number.isFinite(targetDate)) {
        return { outcome: "unsupported" };
    }
    const current = await readV2StudyPolicySafe(params.v2State, params.scopeType, scopeID);
    if (!current) {
        return { outcome: "unsupported", detail: "当前版本无法读取该范围的原生学习策略" };
    }
    const desired = { priority: String(params.priority || "").trim(), targetDate };
    const same = current.found
        && current.priority === desired.priority
        && Math.round(Number(current.targetDate) || 0) === targetDate;
    if (same) {
        return { outcome: "skipped", revisionID: current.revisionID };
    }
    try {
        const res = await saveFlashcardStudyPolicy({
            operationID: makeOpId(),
            scopeType: params.scopeType,
            scopeID,
            priority: desired.priority,
            targetDate,
            ...(current.revisionID ? { expectedRevisionID: current.revisionID } : {}),
            updatedAt: Date.now(),
        }) as any;
        const revisionID = String(res?.revisionID ?? res?.revision?.revisionID ?? "").trim() || undefined;
        return { outcome: "written", revisionID };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? "");
        if (/revision conflict/i.test(message)) {
            return { outcome: "conflict", detail: message };
        }
        return { outcome: "failed", detail: message };
    }
}
