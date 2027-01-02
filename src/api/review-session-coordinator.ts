/**
 * R57/R56 共享正常复习会话协调器：
 * 同一时刻只允许一个活跃 normal 复习会话（主复习页 owner="main"、文档内微复习 owner="doc-micro"
 * 或思源原生复习页 owner="native"）。
 * 状态挂在 canonical Symbol 上，主包 / review chunk / doc-micro chunk / bridge-read chunk
 * 各自打包本模块时仍共享同一份活跃会话表，禁止并发 startSession 导致同卡双评。
 */
export type CoordinatedReviewSessionOwner = "main" | "doc-micro" | "native";

export interface CoordinatedReviewSessionSnapshot {
    scopeKey?: string;
    /** 原生/插件会话的真实 sessionID（T-NC-02：区分 API 会话与原生会话、跨 chunk 互斥） */
    sessionID?: string;
    reviewedIDs: string[];
    skippedIDs: string[];
    remainingCards?: any[];
}

const STATE_KEY = Symbol.for("xiaolv.runtime.review-session-coordinator.v1");
const shared = ((globalThis as any)[STATE_KEY] ??= {
    activeSessions: new Map(),
    listeners: new Set(),
});
const activeSessions = shared.activeSessions as Map<CoordinatedReviewSessionOwner, CoordinatedReviewSessionSnapshot>;
const listeners = shared.listeners as Set<() => void>;

function notifyChange(): void {
    for (const listener of [...listeners]) {
        try {
            listener();
        } catch { /* ignore */ }
    }
}

export function registerReviewSession(owner: CoordinatedReviewSessionOwner, snapshot: CoordinatedReviewSessionSnapshot | null): void {
    const prev = activeSessions.get(owner);
    if (snapshot) {
        activeSessions.set(owner, {
            ...snapshot,
            reviewedIDs: Array.isArray(snapshot.reviewedIDs) ? [...snapshot.reviewedIDs] : [],
            skippedIDs: Array.isArray(snapshot.skippedIDs) ? [...snapshot.skippedIDs] : [],
        });
    } else {
        if (!prev) return;
        activeSessions.delete(owner);
    }
    notifyChange();
}

export function getActiveReviewSession(owner: CoordinatedReviewSessionOwner): CoordinatedReviewSessionSnapshot | null {
    return activeSessions.get(owner) ?? null;
}

export function getOtherActiveReviewSession(owner: CoordinatedReviewSessionOwner): { owner: CoordinatedReviewSessionOwner; session: CoordinatedReviewSessionSnapshot } | null {
    for (const [key, session] of activeSessions.entries()) {
        if (key !== owner) return { owner: key, session };
    }
    return null;
}

/** 订阅会话占用变化（徽章/主复习拦截可即时刷新；返回取消函数）。 */
export function subscribeReviewSessionChange(listener: () => void): () => void {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function resetReviewSessionCoordinatorForTests(): void {
    activeSessions.clear();
    listeners.clear();
}
