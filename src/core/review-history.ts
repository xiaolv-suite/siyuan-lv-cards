/**
 * 复习撤销历史栈控制器（Review History Stack Controller）
 *
 * 管理单次复习会话内的作答撤销历史快照栈：
 * - 记录每次评分前的全量队列状态、延迟重现卡列表、已复习/已跳过卡片 ID 集合、当前卡片内容、卡面 HTML、遮挡数据与统计计数器
 * - 维护最大撤销深度限制（MAX_REVIEW_HISTORY_DEPTH = 50），防止大库无限快照耗尽内存
 * - 提供深拷贝快照生成与安全弹出恢复能力
 */

import type { DelayedRequeue } from "./delayed-requeue";
import type { OcclusionData } from "./occlusion";

export interface ReviewCounters {
    new: number;
    review: number;
    forget: number;
    skip: number;
}

export interface ReviewHistorySnapshot<TCard = any> {
    queue: TCard[];
    pendingRequeues: DelayedRequeue<TCard>[];
    reviewedIDs: string[];
    skippedIDs: string[];
    current: TCard;
    showAnswer: boolean;
    cardHtml: string;
    expectedText: string;
    faceError: string;
    occlusion: OcclusionData | null;
    counters: ReviewCounters;
    /** 闪卡属性题面标题（custom-riff-title / custom-lv-question），供撤销时即时无缝还原题面 */
    customRiffTitle?: string;
    /** 免侵入问答卡自定义答案（custom-riff-answer） */
    customRiffAnswer?: string;
    /** 块备注答案 */
    cardMemo?: string;
    /** 块属性集合（选择题/判断题等题型属性快照） */
    cardAttrs?: Record<string, string> | null;
    /** 当前会话选择题/判断题/填空题作答总数（撤销时同步还原） */
    quizTotal?: number;
    /** 当前会话答对数量（撤销时同步还原） */
    quizCorrect?: number;
    /** 仅当本次操作实际写入了正式 revlog 时为 true；跳过、重现卡与 Cram 模式均为 false，防止撤销时误删历史记录 */
    revlogAppended?: boolean;
    /** 若本次操作为 Ctrl+D 归档隐藏卡片，记录被归档的 blockID 以供撤销时恢复 */
    dismissedBlockID?: string;
    /** 若本次操作为 S 今天不学（仅今日暂缓），记录被暂缓的 cardID 以供撤销时恢复 */
    suspendedCardID?: string;
    /** V2 Active 模式下的内核评分事件 ID，供 undoReviewDualTrack 真撤销 */
    v2EventID?: string;
    /**
     * 旧轨（3.8.x）评分前这张卡的内核到期时间。
     * 内核没有 /api/riff/undo，撤销时靠它回写 due（拿不到时只能提示用户排期未恢复）。
     */
    preDue?: string;
    /** C1 状态机评分操作 ID（供 rate_undo(targetOpId) 靶向撤销） */
    rateOpId?: string;
    /** 遮挡 2.0 当前分组快照，撤销时原样还原不丢失 */
    occlusionActiveGroup?: number;
    /** 单调递增快照序号（标量值，避免 Svelte 5 $state Proxy === 比对失配） */
    snapshotSeq?: number;
}

export const MAX_REVIEW_HISTORY_DEPTH = 50;

/**
 * 创建单条复习历史快照（数组与嵌套对象均安全浅克隆，避免后续变更污染历史状态）
 */
export function createReviewHistorySnapshot<TCard>(input: {
    queue: readonly TCard[];
    pendingRequeues: readonly DelayedRequeue<TCard>[];
    reviewedIDs: readonly string[];
    skippedIDs: readonly string[];
    current: TCard;
    showAnswer: boolean;
    cardHtml: string;
    expectedText: string;
    faceError: string;
    occlusion: OcclusionData | null;
    counters: ReviewCounters;
    customRiffTitle?: string;
    customRiffAnswer?: string;
    cardMemo?: string;
    cardAttrs?: Record<string, string> | null;
    quizTotal?: number;
    quizCorrect?: number;
    revlogAppended?: boolean;
    dismissedBlockID?: string;
    suspendedCardID?: string;
    v2EventID?: string;
    preDue?: string;
    rateOpId?: string;
    occlusionActiveGroup?: number;
    snapshotSeq?: number;
}): ReviewHistorySnapshot<TCard> {
    return {
        queue: [...input.queue],
        pendingRequeues: input.pendingRequeues.map(item => ({ ...item })),
        reviewedIDs: [...input.reviewedIDs],
        skippedIDs: [...input.skippedIDs],
        current: input.current,
        showAnswer: input.showAnswer,
        cardHtml: input.cardHtml,
        expectedText: input.expectedText,
        faceError: input.faceError,
        occlusion: input.occlusion
            ? {
                  ...input.occlusion,
                  rects: input.occlusion.rects.map(r => ({ ...r })),
              }
            : null,
        counters: { ...input.counters },
        ...(input.customRiffTitle !== undefined ? { customRiffTitle: input.customRiffTitle } : {}),
        ...(input.customRiffAnswer !== undefined ? { customRiffAnswer: input.customRiffAnswer } : {}),
        ...(input.cardMemo !== undefined ? { cardMemo: input.cardMemo } : {}),
        ...(input.cardAttrs !== undefined ? { cardAttrs: input.cardAttrs ? { ...input.cardAttrs } : null } : {}),
        ...(input.quizTotal !== undefined ? { quizTotal: input.quizTotal } : {}),
        ...(input.quizCorrect !== undefined ? { quizCorrect: input.quizCorrect } : {}),
        ...(input.revlogAppended !== undefined ? { revlogAppended: input.revlogAppended } : {}),
        ...(input.dismissedBlockID ? { dismissedBlockID: input.dismissedBlockID } : {}),
        ...(input.suspendedCardID ? { suspendedCardID: input.suspendedCardID } : {}),
        ...(input.v2EventID ? { v2EventID: input.v2EventID } : {}),
        ...(input.preDue ? { preDue: input.preDue } : {}),
        ...(input.rateOpId ? { rateOpId: input.rateOpId } : {}),
        ...(input.occlusionActiveGroup !== undefined ? { occlusionActiveGroup: input.occlusionActiveGroup } : {}),
        ...(input.snapshotSeq !== undefined ? { snapshotSeq: input.snapshotSeq } : {}),
    };
}

/**
 * 压入一条复习快照，并保持最大深度约束（超限时丢弃最旧快照）
 */
export function pushReviewHistory<TCard>(
    stack: ReviewHistorySnapshot<TCard>[],
    snapshot: ReviewHistorySnapshot<TCard>,
    maxDepth = MAX_REVIEW_HISTORY_DEPTH
): void {
    stack.push(snapshot);
    if (stack.length > maxDepth) {
        stack.shift();
    }
}

/**
 * 弹出最近一条复习快照
 */
export function popReviewHistory<TCard>(
    stack: ReviewHistorySnapshot<TCard>[]
): ReviewHistorySnapshot<TCard> | null {
    return stack.pop() ?? null;
}

/**
 * 取消制卡或物理删除原块时，同步清洗撤销栈中对该卡片的全部引用，防止 Ctrl+Z 复活废卡报错。
 */
export function purgeCardFromReviewHistory<TCard extends { cardID?: string; blockID?: string }>(
    stack: readonly ReviewHistorySnapshot<TCard>[],
    cardID: string,
    blockID?: string,
): ReviewHistorySnapshot<TCard>[] {
    const matches = (c: TCard | null | undefined): boolean =>
        Boolean(c && ((cardID && c.cardID === cardID) || (blockID && c.blockID === blockID)));
    return stack
        .filter((snap) => !matches(snap.current))
        .map((snap) => ({
            ...snap,
            queue: snap.queue.filter((c) => !matches(c)),
            pendingRequeues: snap.pendingRequeues.filter((item) => !matches(item.card)),
        }));
}
