/**
 * 公开只读桥 queryCards 实现（T-P2-01 / T-NC-01）。
 * 运行在 hub 懒分包，调用思源 3.9 原生 /api/flashcard/queryCards 只读查询；
 * 只返回最小卡片摘要（id、正面摘要、状态、到期时间），不写库、不创建会话。
 */
import type {
    BridgeCardStatus,
    BridgeCardSummary,
    BridgeCardsQuery,
    BridgeCardsQueryResult,
    BridgeSessionResult,
} from "@/api/external-bridge";
import { hasV2TransportAvailable, queryFlashcards } from "@/api/v2-client";
import type { FlashcardV2State } from "@/api/v2-contract";
import { SessionResultLedger } from "@/core/session-result-ledger";
import { sanitizeLvUserError } from "@/libs/lv-notice-kit";

function bridgeFail(code: string, message: string) {
    return { ok: false as const, protocol: 1, code, message, error: { code, message } };
}

export async function generateBridgeDailyTask(host: any, opts?: { customPrefix?: string }) {
    try {
        const dueSummary = await host.getDueSummary();
        const totalDue = dueSummary.unreviewedCount;
        const prefix = opts?.customPrefix ?? "记忆复习";
        const markdown = totalDue === 0
            ? `- [x] ${prefix}：今日已无待复习闪卡`
            : `- [ ] ${prefix}：今日待复习 ${totalDue} 张闪卡`;
        return { ok: true as const, protocol: 1, data: { markdown, dueCount: totalDue } };
    } catch (error) {
        return bridgeFail("daily-task-failed", sanitizeLvUserError(error));
    }
}

export async function getBridgeTodaySummary(host: any, opts?: { customPrefix?: string }) {
    try {
        const dueSummary = await host.getDueSummary();
        const totalDue = dueSummary.unreviewedCount;
        const prefix = opts?.customPrefix ?? "闪卡复习";
        const text = totalDue === 0
            ? `【${prefix}】今日已无待复习闪卡（全部完成 🎉）`
            : `【${prefix}】今日待复习 ${totalDue} 张闪卡`;
        return { ok: true as const, protocol: 1, data: { text, dueCount: totalDue } };
    } catch (error) {
        return bridgeFail("summary-failed", sanitizeLvUserError(error));
    }
}

const sessionLedger = new SessionResultLedger();
const SESSION_RESULTS_FILE = "session-results.json";
let cardsPlugin: any = null;

function persistSessionResults(): void {
    try {
        const target = cardsPlugin?.storageCoordinator?.save
            ? cardsPlugin.storageCoordinator
            : cardsPlugin?.persist;
        if (!target || typeof target.save !== "function") return;
        void target.save(SESSION_RESULTS_FILE, {
            version: 1,
            updatedAt: Date.now(),
            sessions: sessionLedger.recent(),
        }).catch(() => undefined);
    } catch { // redline-ok: empty-catch-risky（会话结果缓存写失败不影响复习/只读桥）
    }
}

export function recordBridgeSessionStart(sessionID: string, ts = Date.now()): void {
    sessionLedger.recordStart(sessionID, ts);
}

export function recordBridgeSessionRating(sessionID: string, rating: number, ts = Date.now()): void {
    sessionLedger.recordRating(sessionID, rating, ts);
    persistSessionResults();
}

export function getBridgeSessionResult(sessionID: string): BridgeSessionResult | null {
    return sessionLedger.get(sessionID);
}

export function endBridgeSession(sessionID: string, source: "plugin" | "native" = "plugin", ts = Date.now()): BridgeSessionResult | null {
    const result = sessionLedger.recordEnd(sessionID, ts);
    if (!result) return null;
    persistSessionResults();
    dispatchSessionEndedEvent({ ...result, source });
    return result;
}

/** 向窗口总线派发单次有效评分事件 lv-cards:reviewed（优先稳定 operationID/eventID 作幂等键）。 */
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
                idempotencyKey: stableOpId || `${detail.cardID}:${ts}`,
                ...(qid ? { qid } : {}),
                ...(stableOpId ? { opId: stableOpId } : {}),
                ...(stableOperationID ? { operationID: stableOperationID } : {}),
                ...(stableEventID ? { eventID: stableEventID } : {}),
            },
        }));
    } catch {}
}

/** 向窗口总线派发 cards-changed（只带轻量元数据，不含卡片正文）。 */
export function dispatchCardsChangedEvent(detail: { reason?: string; cardIDs?: string[]; deckID?: string; source?: string } = {}): void {
    if (typeof window === "undefined" || !window.dispatchEvent) return;
    try {
        const { cardIDs, deckID, ...rest } = detail;
        window.dispatchEvent(new CustomEvent("lv-cards:cards-changed", {
            detail: {
                plugin: "lv-cards",
                v: 1,
                ts: Date.now(),
                ...rest,
                ...(cardIDs?.length ? { cardIDs: cardIDs.filter(Boolean).slice(0, 50) } : {}),
                ...(deckID ? { deckID } : {}),
            },
        }));
    } catch {}
}

/** 向窗口总线派发 session-ended（T-NC-02 跨仓统一消费）。 */
export function dispatchSessionEndedEvent(result: BridgeSessionResult & { source?: string }): void {
    if (typeof window === "undefined" || !window.dispatchEvent) return;
    try {
        window.dispatchEvent(new CustomEvent("lv-cards:session-ended", {
            detail: { plugin: "lv-cards", v: 1, ts: Date.now(), ...result },
        }));
    } catch {}
}

/** 由主包在桥挂载后调用：把闪卡存储/评分事件转成窗口 cards-changed，卸载时注销。 */
export function setupBridgeRead(plugin: any): () => void {
    cardsPlugin = plugin;
    const events = ["lv-cards:reviewed", "lv-cards:stores-changed", "lv-cards:cards-created"];
    const handler = () => dispatchCardsChangedEvent({ reason: "stores-changed", source: "plugin" });
    for (const event of events) plugin.eventBus?.on?.(event, handler);
    const dispose = () => {
        for (const event of events) plugin.eventBus?.off?.(event, handler);
        if (cardsPlugin === plugin) cardsPlugin = null;
    };
    try { plugin.disposerRegistry?.register?.(dispose); } catch {}
    return dispose;
}

const STATUSES: readonly BridgeCardStatus[] = ["new", "learning", "review", "relearning", "suspended"];
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const FRONT_EXCERPT_LENGTH = 120;

type BridgeQueryImpl = (
    payload: Record<string, unknown>,
    options?: Record<string, unknown>,
) => Promise<{ cards?: unknown[]; total?: number }>;

export function bridgeReadError(code: string, message: string): Error {
    const error = new Error(message);
    (error as Error & { bridgeCode?: string }).bridgeCode = code;
    return error;
}

function cleanOptionalId(value: unknown, field: string): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw bridgeReadError("invalid-argument", `${field} must be a string`);
    return value.trim().slice(0, 128);
}

export function normalizeBridgeCardsQuery(raw: unknown): {
    docID: string;
    tagID: string;
    status: BridgeCardStatus | undefined;
    page: number;
    pageSize: number;
} {
    if (raw === undefined || raw === null) {
        return { docID: "", tagID: "", status: undefined, page: 1, pageSize: DEFAULT_PAGE_SIZE };
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw bridgeReadError("invalid-argument", "options must be an object");
    }
    const input = raw as Record<string, unknown>;
    const page = input.page === undefined ? 1 : Number(input.page);
    if (!Number.isInteger(page) || page < 1) {
        throw bridgeReadError("invalid-argument", "page must be a positive integer");
    }
    const pageSize = input.pageSize === undefined ? DEFAULT_PAGE_SIZE : Number(input.pageSize);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        throw bridgeReadError("invalid-argument", `pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    let status: BridgeCardStatus | undefined;
    if (input.status !== undefined && input.status !== null && input.status !== "") {
        if (typeof input.status !== "string" || !STATUSES.includes(input.status as BridgeCardStatus)) {
            throw bridgeReadError("invalid-argument", `status must be one of ${STATUSES.join(", ")}`);
        }
        status = input.status as BridgeCardStatus;
    }
    return {
        docID: cleanOptionalId(input.docID, "docID"),
        tagID: cleanOptionalId(input.tagID, "tagID"),
        status,
        page,
        pageSize,
    };
}

function pickFrontText(raw: any): string {
    const card = raw?.card && typeof raw.card === "object" ? raw.card : {};
    const variant = card?.variantData && typeof card.variantData === "object" ? card.variantData : {};
    const candidates = [
        variant.front,
        variant.question,
        variant.stem,
        raw?.front,
        raw?.preview,
        raw?.sourceTitle,
        card?.preview,
        card?.front,
    ];
    for (const value of candidates) {
        if (typeof value === "string" && value.trim()) return value;
    }
    return "";
}

/** 去掉常见 Markdown/HTML 标记并压成单行摘要（只读展示，不修改原文）。 */
export function bridgeFrontExcerpt(value: unknown, limit = FRONT_EXCERPT_LENGTH): string {
    const text = String(value ?? "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\{\{\{[^}]*\}\}\}/g, " ")
        .replace(/==([^=]+)==/g, "$1")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[#>*_`~]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return text.slice(0, Math.max(1, limit));
}

function stateOfRow(raw: any): BridgeCardStatus {
    const rs = raw?.reviewState && typeof raw.reviewState === "object" ? raw.reviewState : {};
    if (rs.suspended === true || raw?.suspended === true) return "suspended";
    const state = String(rs.state ?? raw?.state ?? "").trim().toLowerCase();
    if (state === "learning" || state === "review" || state === "relearning") return state;
    if (state === "1") return "learning";
    if (state === "2") return "review";
    return "new";
}

export function mapBridgeCardsResult(
    rawResponse: { cards?: unknown[]; total?: number } | null | undefined,
    page: number,
    pageSize: number,
): BridgeCardsQueryResult {
    const rows = Array.isArray(rawResponse?.cards) ? rawResponse.cards : [];
    const items: BridgeCardSummary[] = [];
    const seen = new Set<string>();
    for (const raw of rows) {
        const card = raw && typeof raw === "object" && (raw as any).card ? (raw as any).card : raw;
        const id = typeof card?.id === "string" ? card.id.trim() : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const rs = raw && typeof raw === "object" ? (raw as any).reviewState : undefined;
        const dueRaw = rs && rs.due !== undefined && rs.due !== null && rs.due !== "" ? Number(rs.due) : NaN;
        items.push({
            id,
            front: bridgeFrontExcerpt(pickFrontText(raw)),
            state: stateOfRow(raw),
            due: Number.isFinite(dueRaw) ? dueRaw : null,
        });
    }
    const totalRaw = Number(rawResponse?.total);
    const total = Number.isFinite(totalRaw) && totalRaw >= 0 ? totalRaw : (page - 1) * pageSize + items.length;
    return {
        items,
        total,
        page,
        pageSize,
        hasMore: page * pageSize < total || (rawResponse?.total === undefined && items.length >= pageSize),
    };
}

export async function queryBridgeCards(
    v2State: FlashcardV2State | null | undefined,
    rawOptions?: BridgeCardsQuery,
    queryImpl: BridgeQueryImpl = queryFlashcards as BridgeQueryImpl,
): Promise<BridgeCardsQueryResult> {
    const { docID, tagID, status, page, pageSize } = normalizeBridgeCardsQuery(rawOptions);
    if (v2State !== "Active" || !hasV2TransportAvailable()) {
        return { items: [], total: 0, page, pageSize, hasMore: false };
    }
    const predicates: Array<Record<string, unknown>> = [];
    if (docID) predicates.push({ operator: "predicate", field: "rootID", comparator: "equal", value: docID });
    if (tagID) predicates.push({ operator: "predicate", field: "tagID", comparator: "equal", value: tagID });
    if (status === "suspended") {
        predicates.push({ operator: "predicate", field: "suspended", comparator: "equal", value: true });
    } else if (status) {
        predicates.push({ operator: "predicate", field: "reviewState", comparator: "equal", value: status });
    }
    const query = predicates.length === 0
        ? { version: 1, root: { operator: "matchAll" } }
        : predicates.length === 1
            ? { version: 1, root: predicates[0] }
            : { version: 1, root: { operator: "and", children: predicates } };
    const res = await queryImpl({
        query,
        options: {
            now: Date.now(),
            includeInactive: false,
            includeSuspended: true,
            includeBuried: true,
            includePaused: true,
            includeConflicts: true,
            groupBySource: false,
            limit: pageSize,
            offset: (page - 1) * pageSize,
        },
    }, { latestKey: "bridge:query-cards" });
    return mapBridgeCardsResult(res, page, pageSize);
}
