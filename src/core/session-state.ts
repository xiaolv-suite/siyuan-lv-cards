/**
 * 复习会话中断恢复（M3，M 组 P1）：评分进度落盘，插件重载后可继续且不重复评分。
 * AQ-2：计数与 skip 集合在每次动作后即时落盘；重载恢复后跳过的卡不再被拉回。
 */

export interface SessionState {
    date: string;
    reviewedIDs: string[];
    /** 本场已跳过的 cardID（AJ9 落盘版）：恢复会话后不再重复出现 */
    skippedIDs: string[];
    counters: { new: number; review: number; forget: number; skip: number };
    /** 实战选择题进度（quiz 累计/答对）；随快照落盘，旧快照缺省 0（F-03） */
    quizTotal?: number;
    quizCorrect?: number;
    /** BI-8：收工原因（目标完成/时间到/精力不足/疑问待解决/手动结束）；未收集为空 */
    endReason?: EndReason | null;
    /** 队列自然清空后标记为已完成；旧快照缺省为未完成 */
    completed?: boolean;
}

export interface SessionProgressSnapshot {
    date?: string;
    reviewedIDs?: readonly string[];
    skippedIDs?: readonly string[];
    counters?: Partial<SessionState["counters"]>;
    quizTotal?: number;
    quizCorrect?: number;
    endReason?: EndReason | null;
    completed?: boolean;
}

/** BI-8：收工原因白名单（「验收：按目标完成、时间到、精力不足、疑问待解决等原因收工」） */
export const END_REASONS = ["goal-done", "time-up", "energy", "question", "manual"] as const;
export type EndReason = (typeof END_REASONS)[number];

function asEndReason(v: unknown): EndReason | null {
    return typeof v === "string" && (END_REASONS as readonly string[]).includes(v) ? (v as EndReason) : null;
}

/** BI-8：记录收工原因（不可变更新；跨天/空场拒绝返回 null） */
export function withEndReason(s: SessionState, reason: EndReason): SessionState | null {
    if (!s.date) return null;
    return { ...s, endReason: asEndReason(reason) };
}

export function hasSessionProgress(s: SessionProgressSnapshot | null | undefined): boolean {
    if (!s) return false;
    const c = s.counters;
    return (s.reviewedIDs?.length ?? 0) > 0
        || (s.skippedIDs?.length ?? 0) > 0
        || (c?.new ?? 0) + (c?.review ?? 0) + (c?.forget ?? 0) + (c?.skip ?? 0) > 0
        || (s.quizTotal ?? 0) > 0;
}

export function isSessionLive(s: SessionProgressSnapshot | null | undefined, today: string): boolean {
    return !!s && s.date === today && s.completed !== true && !s.endReason && hasSessionProgress(s);
}

export function markSessionCompleted(s: SessionState): SessionState {
    return { ...s, completed: true };
}

export function emptySessionState(): SessionState {
    return { date: "", reviewedIDs: [], skippedIDs: [], counters: { new: 0, review: 0, forget: 0, skip: 0 }, quizTotal: 0, quizCorrect: 0, completed: false };
}

const ID_LIST_MAX = 10000;

/** 字符串 ID 列表清洗：非字符串剔除、去重、限量 */
function cleanIDs(raw: unknown): string[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const seen = new Set<string>();
    for (const x of raw) {
        if (typeof x === "string" && x && seen.size < ID_LIST_MAX) {
            seen.add(x);
        }
    }
    return [...seen];
}

/** 计数收敛：非负安全整数，其余（NaN/负数/小数）回 0（AQ-2） */
function cleanCount(v: unknown): number {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function normalizeSessionState(raw: unknown, today: string): SessionState {
    const d = raw && typeof raw === "object" ? (raw as Partial<SessionState>) : null;
    if (!d || d.date !== today || !Array.isArray(d.reviewedIDs)) {
        return emptySessionState();
    }
    const quizTotal = cleanCount((d as Partial<SessionState>).quizTotal);
    return {
        date: today,
        reviewedIDs: cleanIDs(d.reviewedIDs),
        skippedIDs: cleanIDs((d as Partial<SessionState>).skippedIDs),
        counters: {
            new: cleanCount(d.counters?.new),
            review: cleanCount(d.counters?.review),
            forget: cleanCount(d.counters?.forget),
            skip: cleanCount(d.counters?.skip),
        },
        quizTotal,
        quizCorrect: Math.min(cleanCount((d as Partial<SessionState>).quizCorrect), quizTotal),
        endReason: asEndReason((d as Partial<SessionState>).endReason),
        completed: (d as Partial<SessionState>).completed === true,
    };
}

/** 创建标准进行中会话快照对象（含 quiz 计数，旧调用缺省为 0） */
export function createSessionSnapshot(
    date: string,
    reviewedIDs: readonly string[],
    skippedIDs: readonly string[],
    counters: SessionState["counters"],
    quizTotal = 0,
    quizCorrect = 0
): SessionState {
    const total = cleanCount(quizTotal);
    return {
        date,
        reviewedIDs: [...reviewedIDs],
        skippedIDs: [...skippedIDs],
        counters: { ...counters },
        quizTotal: total,
        quizCorrect: Math.min(cleanCount(quizCorrect), total),
        completed: false,
    };
}

export interface RestoredSessionState {
    reviewedIDs: string[];
    skippedIDs: string[];
    counters: SessionState["counters"];
    quizTotal: number;
    quizCorrect: number;
    recoverySnap: {
        date: string;
        today: string;
        counters: SessionState["counters"];
        queueRemaining: number;
    };
}

/**
 * 尝试从存储的快照恢复会话进度
 */
export function restoreSessionProgress(
    savedState: SessionState | null | undefined,
    today: string
): RestoredSessionState | null {
    if (!savedState || savedState.completed === true || !hasSessionProgress(savedState)) {
        return null;
    }
    // 跨天恢复必须校验日期：昨天的已复习 ID/计数不能当成今天的进度，
    // 否则会在今天的 session-state 里写进昨天的计数并虚高打卡。
    if (savedState.date !== today) {
        return null;
    }
    const quizTotal = cleanCount(savedState.quizTotal);
    return {
        reviewedIDs: [...savedState.reviewedIDs],
        skippedIDs: [...(savedState.skippedIDs ?? [])],
        counters: { ...savedState.counters },
        quizTotal,
        quizCorrect: Math.min(cleanCount(savedState.quizCorrect), quizTotal),
        recoverySnap: {
            date: savedState.date,
            today,
            counters: { ...savedState.counters },
            queueRemaining: 0,
        },
    };
}

/**
 * 记录收工原因并执行存储落盘
 */
export function recordSessionEndReason(
    currentState: SessionState | null | undefined,
    reason: EndReason,
    saveFn: (state: SessionState) => void
): SessionState | null {
    if (!currentState) return null;
    const next = withEndReason(currentState, reason);
    if (next) {
        saveFn(next);
        return next;
    }
    return null;
}

export interface ResetSessionProgress {
    reviewedIDs: string[];
    skippedIDs: string[];
    counters: SessionState["counters"];
    quizTotal: number;
    quizCorrect: number;
}

/**
 * 构造用于清空重置的会话进度对象
 */
export function createResetSessionProgress(): ResetSessionProgress {
    return {
        reviewedIDs: [],
        skippedIDs: [],
        counters: { new: 0, review: 0, forget: 0, skip: 0 },
        quizTotal: 0,
        quizCorrect: 0,
    };
}


