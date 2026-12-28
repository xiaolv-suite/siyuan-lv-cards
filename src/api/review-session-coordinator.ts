/**
 * R57/R56 共享正常复习会话协调器：
 * 同一时刻只允许一个活跃 normal 复习会话（主复习页 owner="main" 或文档内微复习 owner="doc-micro"）。
 * 微复习入口/主复习加载通过本模块做互斥拦截，禁止两个 startSession 并发导致同卡双评。
 */
export type CoordinatedReviewSessionOwner = "main" | "doc-micro";

export interface CoordinatedReviewSessionSnapshot {
    scopeKey?: string;
    reviewedIDs: string[];
    skippedIDs: string[];
    remainingCards?: any[];
}

const activeSessions = new Map<CoordinatedReviewSessionOwner, CoordinatedReviewSessionSnapshot>();
const listeners = new Set<() => void>();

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
