/**
 * 闪卡评分结果未知 / 撤销事件流状态机（C1 · 吸收 DecksMD `rate` + `rate_undo(targetOpId)` 范式）
 *
 * 设计目标：
 * 1. 隔离「内核写入已发出但回执超时/网络未知」与「写入明确被拒」：
 *    - 未知态（unknown）绝不盲目重放二次评分，保留挂起单号供对账或安全重试；
 * 2. 事件溯源式撤销（rate_undo）：
 *    - 每次评分记为 `rate` 事件（含 opId、cardID、rating、eventID），每次撤销记为 `rate_undo(targetOpId)`，
 *      派生有效作答集时自动抵消已被 `rate_undo` 靶向撤销的评分事件，绝不误删更早的历史评分；
 * 3. Track A（经典 Riff）与 Track C（V2）撤销边界显式建模：
 *    - Track A 无 `/api/riff/undo`，仅会话内重评同卡可覆盖进程级 `reviewCardCache`；跨同步/退出/改跳过时标记需 `batchSetRiffCardsDueTime` 修正。
 */

export type RatingWriteOutcomeState = "pending" | "applied" | "rejected" | "unknown";

export interface RatingOpEvent {
    opId: string;
    kind: "rate" | "rate_undo";
    cardID: string;
    blockID: string;
    deckID?: string;
    rating?: 1 | 2 | 3 | 4;
    /** `rate_undo` 指向被撤销的 `rate` 操作 ID */
    targetOpId?: string;
    /** V2 内核事件 ID（用于 undoReviewDualTrack） */
    v2EventID?: string;
    /** 状态机判定结果 */
    outcome: RatingWriteOutcomeState;
    ts: number;
    track: "track-a" | "track-c";
    errorMessage?: string;
}

export interface RatingOpStreamState {
    ops: RatingOpEvent[];
}

export function createRatingOpStream(): RatingOpStreamState {
    return { ops: [] };
}

export function classifyRatingWriteError(err: unknown): "unknown" | "rejected" {
    const msg = String((err as { message?: unknown })?.message ?? err ?? "").toLowerCase();
    const status = Number((err as { status?: unknown; code?: unknown })?.status ?? (err as { code?: unknown })?.code ?? NaN);
    if (
        status === 502 ||
        status === 503 ||
        status === 504 ||
        status === 408 ||
        msg.includes("timeout") ||
        msg.includes("timed out") ||
        msg.includes("abort") ||
        msg.includes("network") ||
        msg.includes("fetch") ||
        msg.includes("econnreset") ||
        msg.includes("504")
    ) {
        return "unknown";
    }
    if (status >= 400 && status < 500) {
        return "rejected";
    }
    if (msg.includes("invalid") || msg.includes("rejected") || msg.includes("legacydiverged") || msg.includes("preparing")) {
        return "rejected";
    }
    return "unknown";
}

export function beginPendingRateOp(
    stream: RatingOpStreamState,
    input: {
        opId: string;
        cardID: string;
        blockID: string;
        deckID?: string;
        rating: 1 | 2 | 3 | 4;
        track: "track-a" | "track-c";
        ts?: number;
    },
): RatingOpEvent {
    const ev: RatingOpEvent = {
        opId: input.opId,
        kind: "rate",
        cardID: input.cardID,
        blockID: input.blockID,
        deckID: input.deckID,
        rating: input.rating,
        outcome: "pending",
        ts: input.ts ?? Date.now(),
        track: input.track,
    };
    stream.ops.push(ev);
    return ev;
}

export function settleRateOp(
    stream: RatingOpStreamState,
    opId: string,
    outcome: "applied" | "rejected" | "unknown",
    extra?: { v2EventID?: string; errorMessage?: string },
): RatingOpEvent | null {
    const found = stream.ops.find(o => o.opId === opId && o.kind === "rate");
    if (!found) return null;
    found.outcome = outcome;
    if (extra?.v2EventID) found.v2EventID = extra.v2EventID;
    if (extra?.errorMessage) found.errorMessage = extra.errorMessage;
    return found;
}

export function appendRateUndoOp(
    stream: RatingOpStreamState,
    input: {
        opId: string;
        targetOpId: string;
        cardID: string;
        blockID: string;
        track: "track-a" | "track-c";
        outcome?: RatingWriteOutcomeState;
        ts?: number;
    },
): RatingOpEvent {
    const ev: RatingOpEvent = {
        opId: input.opId,
        kind: "rate_undo",
        targetOpId: input.targetOpId,
        cardID: input.cardID,
        blockID: input.blockID,
        outcome: input.outcome ?? "applied",
        ts: input.ts ?? Date.now(),
        track: input.track,
    };
    stream.ops.push(ev);
    return ev;
}

/**
 * 归约有效评分事件：过滤掉被 `rate_undo(targetOpId)` 撤销的与明确 `rejected` 的操作。
 */
export function resolveEffectiveRateOps(stream: RatingOpStreamState): RatingOpEvent[] {
    const undoneTargets = new Set<string>();
    for (const op of stream.ops) {
        if (op.kind === "rate_undo" && op.targetOpId && op.outcome !== "rejected") {
            undoneTargets.add(op.targetOpId);
        }
    }
    return stream.ops.filter(
        op => op.kind === "rate" && op.outcome !== "rejected" && !undoneTargets.has(op.opId),
    );
}

/**
 * 返回当前尚未落定（仍处于 pending / unknown）的挂起评分操作。
 */
export function listUnresolvedRateOps(stream: RatingOpStreamState): RatingOpEvent[] {
    const undoneTargets = new Set<string>();
    for (const op of stream.ops) {
        if (op.kind === "rate_undo" && op.targetOpId && op.outcome !== "rejected") {
            undoneTargets.add(op.targetOpId);
        }
    }
    return stream.ops.filter(
        op => op.kind === "rate" && (op.outcome === "pending" || op.outcome === "unknown") && !undoneTargets.has(op.opId),
    );
}
