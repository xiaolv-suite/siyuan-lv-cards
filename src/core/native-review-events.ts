/**
 * 思源原生复习页 4 个补充事件（T-P2-01 / T-NC-02）的宽容归一化与会话互斥/结果接线。
 * 仅在 bridge-read 懒 chunk 中加载；字段全部做缺失保护，不假设 detail 结构已冻结。
 */
import {
    getActiveReviewSession,
    registerReviewSession,
} from "@/api/review-session-coordinator";
import {
    dispatchSessionEndedEvent,
    endBridgeSession,
    getBridgeSessionResult,
    recordBridgeSessionRating,
    recordBridgeSessionStart,
} from "@/core/bridge-read-service";

export interface NativeSessionStartedEvent {
    sessionID: string;
    reviewMode: string;
    reviewSetID: string;
    ts: number;
}

export interface NativeAnswerRevealedEvent {
    sessionID: string;
    cardID: string;
    ts: number;
}

export interface NativeRatingSubmittedEvent {
    sessionID: string;
    cardID: string;
    rating: 1 | 2 | 3 | 4 | null;
    eventID: string;
    operationID: string;
    ts: number;
}

export interface NativeSessionEndedEvent {
    sessionID: string;
    reviewed: number;
    again: number;
    hard: number;
    good: number;
    easy: number;
    durationMs: number;
    ts: number;
}

const RATING_MAP: Record<string, 1 | 2 | 3 | 4> = {
    again: 1,
    hard: 2,
    good: 3,
    easy: 4,
};

function asRecord(value: unknown): Record<string, any> {
    return value && typeof value === "object" ? value as Record<string, any> : {};
}

function pickText(obj: Record<string, any>, keys: readonly string[]): string {
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === "string" && value.trim()) return value.trim().slice(0, 128);
    }
    return "";
}

function pickSessionID(detail: Record<string, any>): string {
    const direct = pickText(detail, ["sessionID", "sessionId", "reviewSessionID", "reviewSessionId"]);
    if (direct) return direct;
    const session = asRecord(detail.session);
    return pickText(session, ["id", "sessionID", "sessionId"]);
}

function pickTime(detail: Record<string, any>, now: number, keys: readonly string[] = ["ts", "time", "occurredAt"]): number {
    for (const key of keys) {
        const value = Number(detail[key]);
        if (Number.isFinite(value) && value > 0) return value;
    }
    return now;
}

function pickCount(obj: Record<string, any>, keys: readonly string[]): number {
    for (const key of keys) {
        const value = Number(obj[key]);
        if (Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
    return 0;
}

function normalizeRating(value: unknown): 1 | 2 | 3 | 4 | null {
    if (typeof value === "string") {
        const mapped = RATING_MAP[value.trim().toLowerCase()];
        if (mapped) return mapped;
        const numeric = Number(value);
        if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 4) return numeric as 1 | 2 | 3 | 4;
        return null;
    }
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 4) {
        return value as 1 | 2 | 3 | 4;
    }
    return null;
}

export function normalizeNativeSessionStarted(detail: unknown, now = Date.now()): NativeSessionStartedEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = asRecord(detail);
    return {
        sessionID: pickSessionID(d),
        reviewMode: pickText(d, ["reviewMode", "mode"]) || "normal",
        reviewSetID: pickText(d, ["reviewSetID", "reviewSetId", "deckID", "deckId"]),
        ts: pickTime(d, now, ["ts", "time", "startedAt", "occurredAt"]),
    };
}

export function normalizeNativeAnswerRevealed(detail: unknown, now = Date.now()): NativeAnswerRevealedEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = asRecord(detail);
    const card = asRecord(d.card);
    return {
        sessionID: pickSessionID(d),
        cardID: pickText(d, ["cardID", "cardId", "id"]) || pickText(card, ["id", "cardID"]),
        ts: pickTime(d, now, ["ts", "time", "revealedAt", "occurredAt"]),
    };
}

export function normalizeNativeRatingSubmitted(detail: unknown, now = Date.now()): NativeRatingSubmittedEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = asRecord(detail);
    const card = asRecord(d.card);
    return {
        sessionID: pickSessionID(d),
        cardID: pickText(d, ["cardID", "cardId"]) || pickText(card, ["id", "cardID"]),
        rating: normalizeRating(d.rating ?? d.level),
        eventID: pickText(d, ["eventID", "eventId", "reviewEventID"]),
        operationID: pickText(d, ["operationID", "operationId", "opId"]),
        ts: pickTime(d, now, ["ts", "time", "submittedAt", "occurredAt"]),
    };
}

export function normalizeNativeSessionEnded(detail: unknown, now = Date.now()): NativeSessionEndedEvent | null {
    if (!detail || typeof detail !== "object") return null;
    const d = asRecord(detail);
    const summary = asRecord(d.summary);
    const pick = (keys: readonly string[]) => pickCount(summary, keys) || pickCount(d, keys);
    return {
        sessionID: pickSessionID(d),
        reviewed: pick(["reviewed", "reviewedCount", "total"]),
        again: pick(["again"]),
        hard: pick(["hard"]),
        good: pick(["good"]),
        easy: pick(["easy"]),
        durationMs: pick(["durationMs", "durationMS", "duration"]),
        ts: pickTime(d, now, ["ts", "time", "endedAt", "occurredAt"]),
    };
}

function eventDetail(event: any): Record<string, any> {
    const raw = event && typeof event === "object" && "detail" in event ? event.detail : event;
    return asRecord(raw);
}

function pluginOwnedSessionIDs(): string[] {
    const ids: string[] = [];
    for (const owner of ["main", "doc-micro"] as const) {
        const sid = getActiveReviewSession(owner)?.sessionID;
        if (sid) ids.push(sid);
    }
    return ids;
}

export function setupNativeReviewEvents(plugin: any): () => void {
    const onStarted = (event: any) => {
        const ev = normalizeNativeSessionStarted(eventDetail(event));
        if (!ev) return;
        const sid = ev.sessionID || "native";
        if (ev.sessionID && pluginOwnedSessionIDs().includes(ev.sessionID)) return;
        registerReviewSession("native", {
            scopeKey: sid,
            sessionID: sid,
            reviewedIDs: [],
            skippedIDs: [],
        });
        if (ev.sessionID) recordBridgeSessionStart(ev.sessionID, ev.ts);
    };

    const onRevealed = (event: any) => {
        normalizeNativeAnswerRevealed(eventDetail(event));
    };

    const onSubmitted = (event: any) => {
        normalizeNativeRatingSubmitted(eventDetail(event));
    };

    const onRatingCompleted = (event: any) => {
        const d = eventDetail(event);
        const ev = normalizeNativeRatingSubmitted(d);
        if (!ev?.rating) return;
        const native = getActiveReviewSession("native");
        if (!native) return;
        const sid = ev.sessionID || native.sessionID || "";
        if (!sid || pluginOwnedSessionIDs().includes(sid)) return;
        recordBridgeSessionRating(sid, ev.rating, ev.ts);
    };

    const onEnded = (event: any) => {
        const native = getActiveReviewSession("native");
        if (!native) return;
        const ev = normalizeNativeSessionEnded(eventDetail(event));
        if (!ev) return;
        const sid = ev.sessionID || native.sessionID || "";
        if (sid && pluginOwnedSessionIDs().includes(sid)) return;
        registerReviewSession("native", null);
        if (!sid) return;
        const ledger = getBridgeSessionResult(sid);
        if (ev.reviewed > 0 && (!ledger || ledger.reviewed === 0)) {
            dispatchSessionEndedEvent({
                sessionID: sid,
                reviewed: ev.reviewed,
                again: ev.again,
                hard: ev.hard,
                good: ev.good,
                easy: ev.easy,
                durationMs: ev.durationMs,
                source: "native",
            });
            return;
        }
        const ended = endBridgeSession(sid, "native", ev.ts);
        if (!ended) {
            dispatchSessionEndedEvent({
                sessionID: sid,
                reviewed: ev.reviewed,
                again: ev.again,
                hard: ev.hard,
                good: ev.good,
                easy: ev.easy,
                durationMs: ev.durationMs,
                source: "native",
            });
        }
    };

    const subscriptions: Array<[string, (event: any) => void]> = [
        ["flashcard-review-session-started", onStarted],
        ["flashcard-review-answer-revealed", onRevealed],
        ["flashcard-review-rating-submitted", onSubmitted],
        ["flashcard-review-session-ended", onEnded],
        ["flashcard-review-rating-completed", onRatingCompleted],
    ];
    for (const [name, handler] of subscriptions) plugin.eventBus?.on?.(name, handler);
    const dispose = () => {
        for (const [name, handler] of subscriptions) plugin.eventBus?.off?.(name, handler);
        registerReviewSession("native", null);
    };
    try { plugin.disposerRegistry?.register?.(dispose); } catch {}
    return dispose;
}
