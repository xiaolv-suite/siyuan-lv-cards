/**
 * SiYuan v3.9+ Flashcard V2 API 客户端（仅允许在 lazy chunks / adapter 中加载，严禁进入主包 index.ts）。
 * 对所有响应字段做防御性可选链与类型守卫，兼容 Alpha 演进与旧版本缺失字段。
 */
import * as siyuanMod from "siyuan";
import { requestWithPolicy, type RequestOptions } from "../libs/request";
import { unwrapKernelData } from "../libs/kernel-response";
import { summarizeStatistics } from "./v2-contract";
import { V2_TIMEOUT_MS } from "./v2-detect";

export { summarizeStatistics };

export function hasV2TransportAvailable(): boolean {
    try {
        return typeof (siyuanMod as any)?.fetchSyncPost === "function";
    } catch {
        return false;
    }
}

async function v2Post<T>(endpoint: string, payload: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<T> {
    const isRead = endpoint.startsWith("get") || endpoint.startsWith("query") || endpoint.startsWith("list") || endpoint === "summarizeReviewSets" || endpoint === "previewReviewSet" || endpoint === "inspectInvalidSources";
    const postFn = (siyuanMod as any).fetchSyncPost;
    const resp: any = await requestWithPolicy(
        () => postFn(`/api/flashcard/${endpoint}`, payload),
        {
            ...options,
            timeoutMs: options.timeoutMs ?? V2_TIMEOUT_MS,
            readOnly: options.readOnly ?? isRead,
            retries: options.retries ?? (isRead ? 1 : 0),
            dedupeKey: options.dedupeKey ?? (isRead ? `v2:${endpoint}:${JSON.stringify(payload)}` : undefined),
            // topic#150 LV-B-01：默认不启用 latestKey（旧默认 v2:${endpoint} 让同端点不同载荷的并发读互相取消）。
            // 需要「同键最新者胜」的调用方必须显式传入 latestKey。
            latestKey: options.latestKey,
        },
    );
    return unwrapKernelData<T>(resp);
}

export interface FlashcardV2ReviewState {
    cardID: string;
    state: string;
    due: number;
    lastReview?: number;
    stability: number;
    difficulty: number;
    elapsedDays: number;
    scheduledDays: number;
    reps: number;
    lapses: number;
    suspended: boolean;
    buriedReason?: string;
    buriedUntil?: number;
    stateRevisionID?: string;
}

export interface FlashcardV2Card {
    id: string;
    sourceID: string;
    templateID: string;
    variantKey?: string;
    variantData?: Record<string, unknown>;
    generationStatus?: string;
    flag?: number;
    presetOverrideID?: string;
    priorityOverride?: string;
    editLater?: { note: string; updatedAt: number };
    createdAt: number;
    updatedAt: number;
}

export interface FlashcardV2SearchResult {
    card: FlashcardV2Card;
    reviewState?: FlashcardV2ReviewState;
    sourceType?: string;
    sourceStatus?: string;
    sourceAvailable?: boolean;
    sourceNotebookID?: string;
    sourceRootID?: string;
    sourcePath?: string;
    cardTagIDs?: string[] | null;
    sourceTagIDs?: string[] | null;
    effectiveTagIDs?: string[] | null;
    effectivePriority?: string;
    references?: Array<{ entityID?: string; entityType?: string; role?: string; sort?: number }>;
    [key: string]: unknown;
}

export interface FlashcardV2SessionQueueCard {
    card: FlashcardV2Card;
    reviewState: FlashcardV2ReviewState;
    sessionCard: {
        id: string;
        cardID: string;
        sessionID: string;
        status: string;
        sort?: number;
        stateRevisionID?: string;
        optionOrder?: string[];
        dynamicOptions?: Array<{ id: string; entityID: string; entityType: string }>;
        stepResults?: unknown;
    };
    repeatDue?: number;
    /** 已评分卡片在本轮被明确移出卡包：保留评分与完成计数，但无法从当前会话撤销。 */
    undoBlocked?: boolean;
}

export interface FlashcardV2RenderModel {
    ratingIntervals?: Record<string, string>;
    card: FlashcardV2Card;
    source: {
        id?: string;
        primaryRefID?: string;
        sourceType: string;
        generationConfig?: Record<string, unknown>;
        pluginNamespace?: string;
        pluginData?: Record<string, unknown>;
    };
    references?: Array<{
        id?: string;
        sourceID?: string;
        fieldID?: string;
        entityType: string;
        entityID: string;
        role: string;
        sort: number;
    }>;
    reviewState?: FlashcardV2ReviewState;
    template?: {
        answerMode?: string;
        frontSpec?: Record<string, unknown>;
        backSpec?: Record<string, unknown>;
        style?: string;
    };
    schema?: {
        builtinType?: string;
        fields?: Array<{ id: string; name: string }>;
    };
}

// ---- 复习会话 ----

export const startFlashcardSession = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("startSession", payload);

export const getFlashcardSessionQueue = (payload: Record<string, unknown>) =>
    v2Post<{ cards?: FlashcardV2SessionQueueCard[] }>("getSessionQueue", payload);

export const updateFlashcardSessionCard = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("updateSessionCard", payload);

export const reviewFlashcardV2 = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("reviewCard", payload);

export const undoFlashcardReview = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("undoReview", payload);

export const finishFlashcardSession = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("finishSession", payload);

export const getFlashcardRenderModel = (payload: { cardID: string; includeRatingIntervals?: boolean }) =>
    v2Post<FlashcardV2RenderModel>("getRenderModel", payload);

// ---- 查询与管理 ----

export const previewFlashcardReviewSet = (payload: Record<string, unknown>, options: RequestOptions = {}) =>
    v2Post<{ cardIDs?: string[]; cards?: Array<FlashcardV2SearchResult | FlashcardV2Card>; reviewStates?: FlashcardV2ReviewState[]; total?: number }>("previewReviewSet", payload, options);

export interface FlashcardV2QueryResponse {
    cards?: Array<FlashcardV2SearchResult | FlashcardV2Card>;
    reviewStates?: FlashcardV2ReviewState[];
    total?: number;
    [key: string]: unknown;
}

/**
 * 构造 queryCards 的 blockID / primaryBlockID 精确谓词（读路径统一探针共用）。
 * 单块用 comparator:equal，多块用 comparator:in；空输入返回 null（调用方不得发空查询）。
 */
export function buildFlashcardV2BlockPredicate(
    blockIDs: readonly string[],
    field: "blockID" | "primaryBlockID" = "blockID",
): Record<string, unknown> | null {
    const ids = [...new Set(blockIDs.map(id => String(id ?? "").trim()).filter(Boolean))];
    if (ids.length === 0) return null;
    return {
        version: 1,
        root: ids.length === 1
            ? { operator: "predicate", field, comparator: "equal", value: ids[0] }
            : { operator: "predicate", field, comparator: "in", value: ids },
    };
}

export const queryFlashcards = (payload: Record<string, unknown>, options: RequestOptions = {}) =>
    v2Post<FlashcardV2QueryResponse>("queryCards", payload, options);

export const manageFlashcards = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("manageCards", payload);

export const manageFlashcardSourceLifecycle = (payload: {
    operationID: string;
    sourceID: string;
    action: "delete" | "restore";
    expectedRevision?: string;
    changedAt: number;
}) => v2Post<Record<string, unknown>>("manageSourceLifecycle", payload as unknown as Record<string, unknown>);

/**
 * 列实体（读）。
 * 默认不启用 latestKey：不同 entityType / 载荷的并发读互不取消；只有显式传入
 * `options.latestKey` 才启用「同一逻辑键最新者胜」的取消语义。
 */
export const listFlashcardEntities = (payload: Record<string, unknown>, options: RequestOptions = {}) =>
    v2Post<{ entities?: Array<{ entityID: string; entityType: string; deleted?: boolean; revisionID?: string; updatedAt?: number; payload?: Record<string, unknown> }>; total?: number; defaultPresetID?: string }>("listEntities", payload, options);

export const getFlashcardEntity = (payload: { entityType: string; entityID: string }, options: RequestOptions = {}) =>
    v2Post<{ found?: boolean; revision?: { entityID: string; entityType: string; revisionID?: string; updatedAt?: number; deleted?: boolean; payload?: Record<string, unknown> } }>("getEntity", payload, options);

export const mutateFlashcardEntities = (payload: {
    operationID: string;
    mutations: Array<{
        entityType: string;
        entityID: string;
        expectedRevisionID?: string;
        requireAbsent?: boolean;
        updatedAt: number;
        deleted?: boolean;
        payload?: Record<string, unknown>;
    }>;
}) => v2Post<{ batch?: Record<string, unknown>; revisions?: Array<{ entityID: string; entityType: string; revisionID?: string; payload?: Record<string, unknown> }> }>("mutateEntities", payload as unknown as Record<string, unknown>);

export const deleteFlashcardReviewSet = (payload: {
    operationID: string;
    reviewSetID: string;
    expectedRevisionID?: string;
    deletedAt: number;
}) => v2Post<Record<string, unknown>>("deleteReviewSet", payload as unknown as Record<string, unknown>);

export const summarizeFlashcardReviewSets = (payload: { reviewSetIDs: string[]; now?: number }) =>
    v2Post<{ summaries?: Record<string, { reviewSetID: string; cards: number; due: number; included?: number; excluded?: number }> }>("summarizeReviewSets", payload);

// ---- 制卡 / 标记 / 策略 ----

export const createQuickFlashcardSources = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("createQuickSources", payload);

export const createBasicFlashcardSource = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("createBasicSource", payload);

export interface FlashcardV2ReconcileResult {
    batch?: Record<string, unknown>;
    created?: string[];
    updated?: string[];
    unchanged?: string[];
}

export interface FlashcardV2AdvancedSourceResult {
    sourceRevision?: { entityID?: string; revisionID?: string };
    cards?: FlashcardV2ReconcileResult;
    memberships?: string[];
}

/** 3.9 createAdvancedSource：分组挖空 / 有序 / 图片遮挡 / 选择题 / 多行 / 打字卡统一入口。 */
export const createAdvancedFlashcardSource = (
    payload: Record<string, unknown>,
    options: RequestOptions = {},
) => v2Post<FlashcardV2AdvancedSourceResult>("createAdvancedSource", payload, options);

/**
 * 3.9 reconcileSource：按卡源当前启用的 static 模板生成/回收卡片。
 * 插件卡源（`plugin:*`）不能走 mutateEntities 建卡（内核："flashcard entity type [card] must
 * use its dedicated API"），必须由本接口落卡：一条 static 模板 → 一张卡。
 */
export const reconcileFlashcardSource = (
    payload: { operationID: string; sourceID: string; expectedRevisionID?: string; updatedAt: number },
    options: RequestOptions = {},
) => v2Post<{
    batch?: { changes?: Array<{ revision?: { entityType?: string; entityID?: string; revisionID?: string } }> };
    created?: string[];
    updated?: string[];
    unchanged?: string[];
}>("reconcileSource", payload as unknown as Record<string, unknown>, options);

/** 3.9 updateAdvancedSource：按 expectedRevisionID 原子更新内置高级卡源（保留稳定卡排期）。 */
export const updateAdvancedFlashcardSource = (
    payload: Record<string, unknown>,
    options: RequestOptions = {},
) => v2Post<FlashcardV2AdvancedSourceResult>("updateAdvancedSource", payload, options);

export const setFlashcardEditLater = (payload: {
    operationID?: string;
    cardID: string;
    enabled: boolean;
    note?: string;
    changedAt: number;
}) => v2Post<Record<string, unknown>>("setCardEditLater", payload);

export const setFlashcardReviewSetMemberships = (payload: Record<string, unknown>, options: RequestOptions = {}) =>
    v2Post<Record<string, unknown>>("setReviewSetMemberships", payload, options);

export const saveFlashcardTag = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("saveTag", payload);

export const setFlashcardTagAssignments = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("setTagAssignments", payload);

export const getFlashcardStudyPolicy = (payload: { scopeType: string; scopeID: string }) =>
    v2Post<Record<string, unknown>>("getStudyPolicy", payload);

// ---- 来源历史 / 恢复（12.41 Phase 3；3.9+ V2 专属，3.8.x 由 adapter 降级不发请求） ----

export interface FlashcardV2SourceHistoryPayload {
    sourceID: string;
    revisionID?: string;
    limit?: number;
    offset?: number;
}

export const getFlashcardSourceHistory = (
    payload: FlashcardV2SourceHistoryPayload,
    options: RequestOptions = {},
) => v2Post<Record<string, unknown>>("getSourceHistory", payload as unknown as Record<string, unknown>, options);

export interface FlashcardV2RestoreSourceHistoryPayload {
    operationID: string;
    sourceID: string;
    revisionID: string;
    expectedRevisionID: string;
    updatedAt: number;
}

export const restoreFlashcardSourceHistory = (
    payload: FlashcardV2RestoreSourceHistoryPayload,
    options: RequestOptions = {},
) => v2Post<Record<string, unknown>>("restoreSourceHistory", payload as unknown as Record<string, unknown>, options);

export const getFlashcardCardHistory = (
    payload: { cardID: string; limit?: number; offset?: number },
    options: RequestOptions = {},
) => v2Post<Record<string, unknown>>("getCardHistory", payload as unknown as Record<string, unknown>, options);

export interface FlashcardV2InvalidSource {
    sourceID: string;
    revisionID: string;
    blockIDs: string[];
    cardCount: number;
    reason: string;
}

export interface FlashcardV2InvalidSourcesReport {
    sources?: FlashcardV2InvalidSource[];
    [key: string]: unknown;
}

export const inspectFlashcardInvalidSources = (
    payload: { limit?: number; offset?: number } = {},
    options: RequestOptions = {},
) => v2Post<FlashcardV2InvalidSourcesReport>("inspectInvalidSources", payload as unknown as Record<string, unknown>, options);

export const deleteFlashcardInvalidSources = (payload: {
    operationID: string;
    sources: FlashcardV2InvalidSource[];
    changedAt: number;
}) => v2Post<{ deleted?: string[]; skipped?: string[] }>("deleteInvalidSources", payload as unknown as Record<string, unknown>);

export const listFlashcardConflicts = (
    payload: { limit?: number; reviewSetID?: string; offset?: number } = {},
    options: RequestOptions = {},
) => v2Post<unknown>("listConflicts", payload as unknown as Record<string, unknown>, options);

export const resolveFlashcardConflict = (payload: {
    operationID: string;
    entityType: string;
    entityID: string;
    selectedRevisionID: string;
    resolvedAt: number;
}) => v2Post<Record<string, unknown>>("resolveConflict", payload as unknown as Record<string, unknown>);

export const saveFlashcardStudyPolicy = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("saveStudyPolicy", payload);

// ---- 统计与 Anki ----

export const getFlashcardStatistics = (payload: Record<string, unknown>) =>
    v2Post<Record<string, unknown>>("getStatistics", payload);

export const ankiConnect = (payload: { action: string; version?: number; params?: Record<string, unknown>; key?: string }) =>
    v2Post<{ result: unknown; error: string }>("ankiConnect", payload as unknown as Record<string, unknown>);
