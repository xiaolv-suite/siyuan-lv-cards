import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 小驴闪卡对外服务桥 v1（window.xiaolvCards / window.lvCards）
 * 遵循小驴生态跨插件契约：
 * - 协议版本：CARDS_BRIDGE_PROTOCOL = 1
 * - 能力协商：["whenReady", "stats", "due", "openHub", "openReview"]
 * - 结果包装：ActionResult<T> 信封（ok: true/false）
 * - 只读安全边界：外部桥仅暴露只读统计与导航方法，不提供破坏性删卡/删组方法
 * - 生态事件总线：通过 window.dispatchEvent 派发 lv-cards:reviewed 自定义事件（带幂等键），供快门、打卡等消费
 */

import type { IntakeReceipt, IntakeInput } from "@/core/external-card-intake";
import type { ExtractEnvelope } from "@/core/incremental-learning";
import { loadHubServices } from "@/bootstrap/chunk-loaders";
import { loadChunk } from "@/libs/chunk-loader";

export const CARDS_BRIDGE_PROTOCOL = 1;
export const CARDS_BRIDGE_NAME = "xiaolv-cards" as const;
export const CARDS_BRIDGE_CAPABILITIES = [
    "whenReady",
    "stats",
    "due",
    "openHub",
    "openReview",
    "hasCapability",
    "getOverview",
    "receiveExtract",
    "createCard",
    "daily-task-export",
    "today-summary",
    "queryCards",
    "getSessionResult",
    "subscribe",
] as const;

export const CARDS_BRIDGE_ALIASES = [
    "xiaolvCards",
    "lvCards",
    "LvCards",
    "siyuanCards",
] as const;

export interface ActionSuccess<T> {
    ok: true;
    protocol?: number;
    data: T;
}

export interface ActionFailure {
    ok: false;
    protocol?: number;
    code: string;
    message: string;
    details?: unknown;
    error?: { code: string; message: string };
}

export type ActionResult<T> = ActionSuccess<T> | ActionFailure;

export type BridgeCardStatus = "new" | "learning" | "review" | "relearning" | "suspended";
export type CardsBridgeEventName = "cards-changed" | "session-ended";

export interface BridgeCardsQuery {
    /** 按来源文档（rootID）过滤 */
    docID?: string;
    /** 按原生标签 ID 过滤 */
    tagID?: string;
    status?: BridgeCardStatus;
    page?: number;
    pageSize?: number;
}

export interface BridgeCardSummary {
    id: string;
    front: string;
    state: BridgeCardStatus;
    due: number | null;
}

export interface BridgeCardsQueryResult {
    items: BridgeCardSummary[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
}

export interface BridgeSessionResult {
    sessionID: string;
    reviewed: number;
    again: number;
    hard: number;
    good: number;
    easy: number;
    durationMs: number;
}

export interface FlashcardStats {
    todayReviews: number;
    todayNew: number;
    todayForget: number;
    streak: number;
    dueCount: number;
    historyDays: number;
}

export interface FlashcardDueSummary {
    unreviewedCount: number;
    unreviewedNewCardCount: number;
    unreviewedOldCardCount: number;
    todayReviewedCount?: number;
    updatedAt: string;
}

export interface ReviewOpenOptions {
    scope?: string;
    cram?: boolean;
    entry?: string;
}

export interface CardsBridgeApi {
    readonly protocol: number;
    readonly protocolName: string;
    readonly capabilities: readonly string[];
    whenReady(): Promise<boolean>;
    hasCapability(name: string): boolean;
    getOverview(): unknown;
    getStats(): Promise<ActionResult<FlashcardStats>>;
    getDueSummary(): Promise<ActionResult<FlashcardDueSummary>>;
    openHub(tab?: string): Promise<ActionResult<boolean>>;
    openReview(options?: ReviewOpenOptions): Promise<ActionResult<boolean>>;
    receiveExtract(envelope: ExtractEnvelope): Promise<ActionResult<IntakeReceipt>>;
    createCard?(options: {
        front: string;
        back?: string;
        tags?: string[];
        deckName?: string;
        sourceDocId?: string;
        sourceBlockId?: string;
        requestId?: string;
        qid?: string;
        /** 小驴考试结构化题型：single | multiple | judge | fill（缺省时保持普通问答/挖空卡兼容路径） */
        examType?: string;
        options?: string[];
        answerKeys?: string;
        judgeAnswer?: string | boolean;
        analysis?: string;
    }): Promise<ActionResult<IntakeReceipt>>;
    generateDailyTaskMarkdown(options?: { customPrefix?: string }): Promise<ActionResult<{ markdown: string; dueCount: number }>>;
    getTodaySummaryText(options?: { customPrefix?: string }): Promise<ActionResult<{ text: string; dueCount: number }>>;
    queryCards(options?: BridgeCardsQuery): Promise<ActionResult<BridgeCardsQueryResult>>;
    getSessionResult(sessionID: string): Promise<ActionResult<BridgeSessionResult>>;
    subscribe(event: CardsBridgeEventName, listener: (detail: Record<string, any>) => void): () => void;
    openCardQuestionDialog?(blockID?: string): void;
    openBlockActionCenter?(blockID: string, anchor?: HTMLElement): void;
    openDeckPicker?(blockIDs: string[]): void;
    makeClozeCard?(blockID: string, range?: Range | null, text?: string, batchIDs?: string[]): Promise<any> | void;
    openOcclusionFlow?(blockID: string): void;
    makeSuperblockCard?(blockID: string, batchIDs?: string[]): Promise<any> | void;
    removeCardsFromDeck?(blockIDs: string[]): Promise<any> | void;
}

export interface CardsBridgeHost {
    getStats(): Promise<FlashcardStats> | FlashcardStats;
    getDueSummary(): Promise<FlashcardDueSummary>;
    openHub(tab?: string): void;
    openReview(options?: ReviewOpenOptions): void;
    plugin?: any;
    receiveExtract?(envelope: ExtractEnvelope): Promise<ActionResult<IntakeReceipt>>;
    createCard?(input: IntakeInput): Promise<ActionResult<IntakeReceipt>>;
    openCardQuestionDialog?(blockID?: string): void;
    openBlockActionCenter?(blockID: string, anchor?: HTMLElement): void;
    openDeckPicker?(blockIDs: string[]): void;
    makeClozeCard?(blockID: string, range?: Range | null, text?: string, batchIDs?: string[]): Promise<any> | void;
    openOcclusionFlow?(blockID: string): void;
    makeSuperblockCard?(blockID: string, batchIDs?: string[]): Promise<any> | void;
    removeCardsFromDeck?(blockIDs: string[]): Promise<any> | void;
}

export interface CardReviewedEventDetail {
    plugin: "lv-cards";
    v: 1;
    ts: number;
    cardID: string;
    deckID: string;
    blockID: string;
    rating: number;
    source: "plugin" | "native";
    occurredAt: string;
    idempotencyKey: string;
    qid?: string;
    /** 兼容旧消费方：等于 operationID || eventID（无稳定键时缺省） */
    opId?: string;
    /** A-E-01 跨仓契约：稳定操作 ID / 评分事件 ID，用于考试侧幂等去重 */
    operationID?: string;
    eventID?: string;
}

export function dispatchCardReviewedEvent(detail: {
    cardID: string;
    deckID: string;
    blockID: string;
    rating: number;
    source: "plugin" | "native";
    ts?: number;
    qid?: string;
    opId?: string;
    operationID?: string;
    eventID?: string;
}): void {
    if (typeof window === "undefined" || !window.dispatchEvent) return;
    try {
        const ts = detail.ts ?? Date.now();
        const { qid, opId, operationID, eventID, ...rest } = detail;
        const stableOperationID = (operationID ?? opId ?? "").trim();
        const stableEventID = (eventID ?? "").trim();
        const stableOpId = stableOperationID || stableEventID;
        window.dispatchEvent(new CustomEvent("lv-cards:reviewed", {
            detail: {
                ...rest,
                plugin: "lv-cards",
                v: 1,
                ts,
                occurredAt: new Date(ts).toISOString(),
                // A-E-01：优先稳定 operationID/eventID 作幂等键，缺失时才回退 cardID:ts
                idempotencyKey: stableOpId || `${detail.cardID}:${ts}`,
                ...(qid ? { qid } : {}),
                ...(stableOpId ? { opId: stableOpId } : {}),
                ...(stableOperationID ? { operationID: stableOperationID } : {}),
                ...(stableEventID ? { eventID: stableEventID } : {}),
            },
        }));
    } catch {}
}

const fail = (code: string, message: string, details?: unknown): ActionFailure => ({
    ok: false,
    protocol: CARDS_BRIDGE_PROTOCOL,
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    error: { code, message },
});

const wrap = async <T>(code: string, fn: () => Promise<T> | T): Promise<ActionResult<T>> => {
    try {
        return { ok: true, protocol: CARDS_BRIDGE_PROTOCOL, data: await fn() };
    } catch (e: any) {
        const resolvedCode = typeof e?.bridgeCode === "string" && e.bridgeCode ? e.bridgeCode : code;
        return fail(resolvedCode, sanitizeLvUserError(e));
    }
};

export function buildCardsBridge(host: CardsBridgeHost, win?: Record<string, unknown>): CardsBridgeApi {
    const capabilities = CARDS_BRIDGE_CAPABILITIES;
    const eventWin = (win ?? (typeof window !== "undefined" ? window : undefined)) as any;
    return {
        protocol: CARDS_BRIDGE_PROTOCOL,
        protocolName: CARDS_BRIDGE_NAME,
        capabilities,
        whenReady: async () => true,
        hasCapability: (name: string) => capabilities.includes(name as any) || name === "cards" || name === "siyuan-lv-cards",
        getOverview: () => ({
            name: "siyuan-lv-cards",
            title: "小驴闪卡",
            maturity: "stable",
            protocol: CARDS_BRIDGE_PROTOCOL,
            protocolName: CARDS_BRIDGE_NAME,
            capabilities,
        }),
        getStats: () => wrap("stats-error", () => host.getStats()),
        getDueSummary: () => wrap("due-error", () => host.getDueSummary()),
        openHub: (tab?: string) => wrap("open-hub-failed", () => (host.openHub(tab), true)),
        openReview: (opts?: ReviewOpenOptions) => wrap("open-review-failed", () => (host.openReview(opts), true)),
        receiveExtract: async (envelope: ExtractEnvelope) => {
            if (!host.receiveExtract) return fail("not-supported", "receiveExtract unsupported");
            try {
                const svc: any = await loadHubServices();
                return (await svc.receiveBridgeExtract?.(host, envelope)) ?? fail("write-unknown", "Extract receipt unverifiable");
            } catch (error) { return fail("write-unknown", sanitizeLvUserError(error)); }
        },
        createCard: async (options) => {
            if (!host.createCard) return fail("not-supported", "createCard unsupported");
            try {
                const svc: any = await loadHubServices();
                return (await svc.createBridgeCard?.(host, options)) ?? fail("write-unknown", "createCard unavailable");
            } catch (error) { return fail("write-unknown", sanitizeLvUserError(error)); }
        },
        generateDailyTaskMarkdown: (opts?: { customPrefix?: string }) =>
            loadChunk("bridge-read").then((m: any) => m.generateBridgeDailyTask(host, opts)),
        getTodaySummaryText: (opts?: { customPrefix?: string }) =>
            loadChunk("bridge-read").then((m: any) => m.getBridgeTodaySummary(host, opts)),
        queryCards: async (options?: BridgeCardsQuery) => {
            try {
                const mod: any = await loadChunk("bridge-read");
                return await wrap("query-cards-failed", () => mod.queryBridgeCards(host.plugin?.flashcardV2?.state ?? null, options ?? {}));
            } catch (error) {
                return fail("query-cards-failed", sanitizeLvUserError(error));
            }
        },
        getSessionResult: async (sessionID: string) => {
            const cleanID = typeof sessionID === "string" ? sessionID.trim() : "";
            if (!cleanID) return fail("invalid-argument", "sessionID required");
            try {
                const mod: any = await loadChunk("bridge-read");
                const result = mod.getBridgeSessionResult(cleanID);
                if (!result) return fail("session-not-found", "Session result not found");
                return { ok: true as const, protocol: CARDS_BRIDGE_PROTOCOL, data: result };
            } catch (error) {
                return fail("session-result-failed", sanitizeLvUserError(error));
            }
        },
        subscribe: (event: CardsBridgeEventName, listener: (detail: Record<string, any>) => void) => {
            if ((event !== "cards-changed" && event !== "session-ended") || typeof listener !== "function" || typeof eventWin?.addEventListener !== "function") return () => {};
            const eventName = "lv-cards:" + event;
            const handler = (ev: Event) => {
                try { listener((ev as CustomEvent).detail ?? {}); } catch {}
            };
            eventWin.addEventListener(eventName, handler);
            return () => {
                try { eventWin.removeEventListener?.(eventName, handler); } catch {}
            };
        },
        openCardQuestionDialog: (blockID?: string) => host.openCardQuestionDialog?.(blockID),
        openBlockActionCenter: (blockID: string, anchor?: HTMLElement) => host.openBlockActionCenter?.(blockID, anchor),
        openDeckPicker: (blockIDs: string[]) => host.openDeckPicker?.(blockIDs),
        makeClozeCard: (blockID: string, range?: Range | null, text?: string, batchIDs?: string[]) => host.makeClozeCard?.(blockID, range, text, batchIDs),
        openOcclusionFlow: (blockID: string) => host.openOcclusionFlow?.(blockID),
        makeSuperblockCard: (blockID: string, batchIDs?: string[]) => host.makeSuperblockCard?.(blockID, batchIDs),
        removeCardsFromDeck: (blockIDs: string[]) => host.removeCardsFromDeck?.(blockIDs),
    };
}

export function mountCardsBridge(
    host: CardsBridgeHost,
    win: Record<string, unknown> = typeof window !== "undefined" ? (window as any) : undefined
): () => void {
    if (!win) return () => undefined;
    const bridge = buildCardsBridge(host, win);

    for (const alias of CARDS_BRIDGE_ALIASES) {
        if (!win[alias]) {
            win[alias] = bridge;
        }
    }
    if (host.plugin) {
        void loadChunk("bridge-read").then((m: any) => m.setupBridgeRead?.(host.plugin)).catch(() => undefined);
    }

    return () => {
        for (const alias of CARDS_BRIDGE_ALIASES) {
            if (win[alias] === bridge) {
                delete win[alias];
            }
        }
    };
}
