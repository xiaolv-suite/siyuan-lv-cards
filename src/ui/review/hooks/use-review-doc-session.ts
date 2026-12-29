/**
 * 复习页文档温故会话 Hook（从 review.svelte 拆出，T-W3-05）
 *
 * 接入共享 `LvRequestScope` 与 `LvTimerScope`：
 * - `loadDocReviewQueue` 走 `requestScope`，快速连点/卸载自动丢弃过期响应；
 * - 8s 评分短撤销条走 `timerScope`，面板卸载自动清理无悬挂定时器。
 */

import * as siyuanApi from "@/api/siyuan";
import { showMessage } from "@/libs/notice";
import { friendlyError } from "@/api/errors";
import {
    buildDocReadingResume,
    buildDocRemoveAttrs,
    buildDocReviewAttrs,
    buildDocSnoozeAttrs,
    parseDocReviewItem,
    queryDocReviewRowsWithClosedFallback,
    type DocReadingResume,
    type DocReviewItem,
} from "@/core/document-review";
import { type DocReviewResume } from "@/core/doc-review-intent";
import { readReadingPosition, type ReadingPosition } from "@/core/incremental-learning";
import type { LvRequestScope, LvTimerHandle, LvTimerScope } from "@/libs/core/lv-async-scope";

export interface DocRatingUndoSnapshot {
    item: DocReviewItem;
    rating: 1 | 2 | 3 | 4;
    prevAttrs: Record<string, string | null>;
}

const DOC_RATING_LABELS: Record<1 | 2 | 3 | 4, string> = {
    1: "重读",
    2: "需加强",
    3: "顺畅",
    4: "精通",
};

export function resolveDocRatingLabel(i18n: any, rating: 1 | 2 | 3 | 4): string {
    const label = i18n?.review?.docRatingLabels?.[String(rating)];
    return typeof label === "string" && label.trim() ? label : DOC_RATING_LABELS[rating];
}

export function formatDocRatingUndoBarText(i18n: any, title: string, rating: 1 | 2 | 3 | 4): string {
    const label = resolveDocRatingLabel(i18n, rating);
    const tpl = i18n?.review?.docReviewRatedAs;
    if (typeof tpl === "string" && tpl.trim()) {
        return tpl.replace(/\$\{title\}/g, title).replace(/\$\{rating\}/g, label);
    }
    return `已将《${title}》评为「${label}」`;
}

export function buildMergedDocReadingResume(
    item: DocReviewItem | null,
    hint?: DocReviewResume | null,
): DocReadingResume | null {
    if (!item) return null;
    const stored = readReadingPosition(item.docId);
    const fallback: ReadingPosition | null = hint
        ? {
            docId: item.docId,
            kind: hint.kind ?? "scroll",
            scrollRatio: hint.scrollRatio ?? 0,
            ...(hint.page ? { page: hint.page } : {}),
            ...(hint.blockId ? { blockId: hint.blockId } : {}),
            updatedAt: Date.now(),
        }
        : null;
    return buildDocReadingResume(item, stored ?? fallback);
}

export interface ReviewDocSessionDeps {
    docReviewScope: LvRequestScope;
    timers: LvTimerScope;
    getI18n: () => any;
    tx: (key: string, fallback: string, params?: Record<string, string | number>) => string;
    checkEncryptedBlocks?: (blockIDs: readonly string[]) => Promise<{ ok: boolean }>;
    encryptedNotebookBlockedText?: (result: { ok: boolean }) => string;
    getQueue: () => DocReviewItem[];
    setQueue: (items: DocReviewItem[]) => void;
    getCurrentItem: () => DocReviewItem | null;
    setCurrentItem: (item: DocReviewItem | null) => void;
    setReadingResume: (resume: DocReadingResume | null) => void;
    setIsDocumentReview: (active: boolean) => void;
    setSessionDone: (done: boolean) => void;
    getRateBusy: () => boolean;
    setRateBusy: (busy: boolean) => void;
    getLastUndo: () => DocRatingUndoSnapshot | null;
    setLastUndo: (snap: DocRatingUndoSnapshot | null) => void;
}

export function createReviewDocSessionController(deps: ReviewDocSessionDeps) {
    let undoTimerHandle: LvTimerHandle = null;

    const clearDocRatingUndo = (): void => {
        if (undoTimerHandle !== null && undoTimerHandle !== undefined) {
            deps.timers.clearTimeout(undoTimerHandle);
            undoTimerHandle = null;
        }
        deps.setLastUndo(null);
    };

    const syncDocReadingResume = (item: DocReviewItem | null, hint?: DocReviewResume | null): void => {
        deps.setReadingResume(buildMergedDocReadingResume(item, hint));
    };

    const loadDocReviewQueue = async (targetDocId?: string, resumeHint?: DocReviewResume | null): Promise<void> => {
        if (!siyuanApi.sqlQuery || deps.docReviewScope.disposed) return;
        const outcome = await deps.docReviewScope.run(async () =>
            queryDocReviewRowsWithClosedFallback({
                sqlQuery: siyuanApi.sqlQuery,
                listAllNotebooks: siyuanApi.listAllNotebooks,
                openNotebook: siyuanApi.openNotebook,
                targetDocId,
            }),
        );
        if (!outcome.ok) {
            if (outcome.reason === "error" && !deps.docReviewScope.disposed) {
                showMessage(
                    deps.tx("c1254_cards_0142", "加载文档温故队列失败：") + friendlyError(outcome.error, deps.getI18n()),
                    3000,
                    "error",
                );
            }
            return;
        }
        const rows = outcome.value;
        const items = (Array.isArray(rows) ? rows : []).map((r) => parseDocReviewItem(r));
        if (targetDocId) {
            const idx = items.findIndex((it) => it.docId === targetDocId);
            if (idx > 0) {
                const [target] = items.splice(idx, 1);
                items.unshift(target);
            }
        }
        deps.setQueue(items);
        const head = items[0] ?? null;
        deps.setCurrentItem(head);
        syncDocReadingResume(head, head?.docId === targetDocId ? resumeHint : null);
        if (items.length > 0) {
            deps.setIsDocumentReview(true);
            deps.setSessionDone(false);
        } else {
            showMessage(deps.getI18n().docReviewNone, 2000, "info");
        }
    };

    const handleDocRate = async (rating: 1 | 2 | 3 | 4): Promise<void> => {
        const item = deps.getCurrentItem();
        if (!item || !siyuanApi.setBlockAttrs || deps.getRateBusy()) return;
        deps.setRateBusy(true);
        try {
            let encrypted: { ok: boolean } | null = null;
            try {
                encrypted = (await deps.checkEncryptedBlocks?.([item.docId])) ?? null;
            } catch {
                encrypted = null;
            }
            if (encrypted && !encrypted.ok) {
                showMessage(
                    deps.encryptedNotebookBlockedText?.(encrypted)
                        ?? deps.tx("c1254_cards_0118", "加密笔记本暂不支持闪卡复习，请改用普通笔记本。"),
                    3600,
                    "error",
                );
                return;
            }
            const nextAttrs = buildDocReviewAttrs(rating, item);
            const prevAttrs: Record<string, string | null> = {};
            const existingAttrs = await siyuanApi.getBlockAttrs?.(item.docId).catch(() => null);
            for (const key of Object.keys(nextAttrs)) {
                prevAttrs[key] = existingAttrs && Object.prototype.hasOwnProperty.call(existingAttrs, key)
                    ? existingAttrs[key]
                    : null;
            }
            await siyuanApi.setBlockAttrs(item.docId, nextAttrs);
            clearDocRatingUndo();
            deps.setLastUndo({ item, rating, prevAttrs });
            undoTimerHandle = deps.timers.setTimeout(() => {
                undoTimerHandle = null;
                deps.setLastUndo(null);
            }, 8000);
            showMessage(deps.tx("c1254_cards_0143", "文档温故进度已更新（8 秒内可撤销）"), 2200, "info");
            const nextQueue = deps.getQueue().filter((d) => d.docId !== item.docId);
            const nextHead = nextQueue[0] ?? null;
            deps.setQueue(nextQueue);
            deps.setCurrentItem(nextHead);
            syncDocReadingResume(nextHead);
            if (!nextHead) {
                deps.setIsDocumentReview(false);
                deps.setSessionDone(true);
            }
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 3000, "error");
        } finally {
            deps.setRateBusy(false);
        }
    };

    const undoLastDocRate = async (): Promise<void> => {
        const snap = deps.getLastUndo();
        if (!snap || !siyuanApi.setBlockAttrs || deps.getRateBusy()) return;
        deps.setRateBusy(true);
        clearDocRatingUndo();
        try {
            await siyuanApi.setBlockAttrs(snap.item.docId, snap.prevAttrs as Record<string, string>);
            const nextQueue = [snap.item, ...deps.getQueue().filter((d) => d.docId !== snap.item.docId)];
            deps.setQueue(nextQueue);
            deps.setCurrentItem(snap.item);
            deps.setIsDocumentReview(true);
            deps.setSessionDone(false);
            syncDocReadingResume(snap.item);
            const t = deps.getI18n();
            showMessage(t?.review?.docReviewUndoDoneToast ?? t?.review?.undoDone ?? "", 2000, "info");
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 3000, "error");
        } finally {
            deps.setRateBusy(false);
        }
    };

    const handleDocSnooze = async (days: number): Promise<void> => {
        const item = deps.getCurrentItem();
        if (!item || !siyuanApi.setBlockAttrs) return;
        try {
            await siyuanApi.setBlockAttrs(item.docId, buildDocSnoozeAttrs(item, days));
            showMessage(deps.tx("c1254_cards_0144", "已延期 ${days} 天", { days }), 2000, "info");
            const nextQueue = deps.getQueue().filter((d) => d.docId !== item.docId);
            const nextHead = nextQueue[0] ?? null;
            deps.setQueue(nextQueue);
            deps.setCurrentItem(nextHead);
            syncDocReadingResume(nextHead);
            if (!nextHead) {
                deps.setIsDocumentReview(false);
            }
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 3000, "error");
        }
    };

    const handleDocRemove = async (): Promise<void> => {
        const item = deps.getCurrentItem();
        if (!item || !siyuanApi.setBlockAttrs) return;
        try {
            await siyuanApi.setBlockAttrs(item.docId, buildDocRemoveAttrs());
            showMessage(deps.tx("c1254_cards_0145", "已移出文档温故排期"), 2000, "info");
            const nextQueue = deps.getQueue().filter((d) => d.docId !== item.docId);
            const nextHead = nextQueue[0] ?? null;
            deps.setQueue(nextQueue);
            deps.setCurrentItem(nextHead);
            syncDocReadingResume(nextHead);
            if (!nextHead) {
                deps.setIsDocumentReview(false);
            }
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 3000, "error");
        }
    };

    return {
        clearDocRatingUndo,
        syncDocReadingResume,
        loadDocReviewQueue,
        handleDocRate,
        undoLastDocRate,
        handleDocSnooze,
        handleDocRemove,
    };
}
