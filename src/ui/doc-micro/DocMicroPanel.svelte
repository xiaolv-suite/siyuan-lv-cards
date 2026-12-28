<script lang="ts">
    import { onMount, onDestroy } from "svelte";
    import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";
    import ReviewRatingBar from "@/ui/review/ReviewRatingBar.svelte";
    import { lvSurfaceStack } from "@/libs/lv-notice-kit";
    import { tx as translate } from "@/libs/i18n-tx";
    import { isReceiptUnknownLocked, resolveUnknownReceiptCardIDAfterRefresh } from "@/core/review-rate-lock";
    import { classifyRatingWriteError } from "@/core/rating-state-machine";
    import { computeAnswerDuration } from "@/core/card-actions";
    import {
        previewDocDueCountDualTrack,
        loadDocMicroQueue,
        rateDocMicroCard,
        skipDocMicroCard,
        finishDocMicroSession,
        fetchDocMicroFace,
        type DocMicroFace,
    } from "@/api/doc-micro-adapter";
    import { getOtherActiveReviewSession, registerReviewSession } from "@/api/review-session-coordinator";

    let { ctx }: { ctx: any } = $props();

    const SURFACE_ID = "lv-doc-micro-panel";
    const SURFACE_PRIORITY = 300;

    const t = $derived(ctx.i18n || {});
    const tx = (key: string, fallback: string, params?: Record<string, string | number>): string =>
        translate(ctx.i18n || {}, key, fallback, params);
    const settings = $derived(ctx.settings() || {});

    let phase = $state<string>("loading");
    let errorMsg = $state("");
    let cards = $state<any[]>([]);
    let total = $state(0);
    let actualCount = $state(0);
    let eligibleCount = $state(0);
    let conflictCount = $state(0);
    let conflictBlocked = $state(false);
    let presetDailyLimited = $state(false);
    let migrationLimitConflict = $state(false);
    let ratedCount = $state(0);
    let skippedCount = $state(0);
    let reviewedIDs = $state<string[]>([]);
    let skippedIDs = $state<string[]>([]);
    let skippedBanner = $state(false);
    let sessionID = "";
    let sessionFinished = false;
    let showAnswer = $state(false);
    let face = $state<DocMicroFace | null>(null);
    let faceLoading = $state(false);
    let faceReady = $state(false);
    let interactiveCard = $state(false);
    let faceFailed = $state(false);
    let unknownReceiptCardID = $state("");
    let actionBusy = $state(false);
    let closing = $state(false);
    let closed = false;
    let loadSeq = 0;
    let faceSeq = 0;
    let actionInFlight: Promise<void> | null = null;
    let popSurface: (() => void) | null = null;
    let closeBtnEl: HTMLButtonElement | null = null;
    let skippedTimer: ReturnType<typeof setTimeout> | null = null;
    let cardShownAt = 0;

    const current = $derived(cards.length > 0 ? cards[0] : null);
    const unknownLocked = $derived(isReceiptUnknownLocked(unknownReceiptCardID, current?.cardID ?? ""));
    const positionLabel = $derived(
        total > 0
            ? tx("docMicro.progress", "${current} / ${total}", {
                  current: Math.min(total, ratedCount + skippedCount + 1),
                  total,
              })
            : "",
    );
    const ratingStyle = $derived(settings.ratingStyle === "three" ? "three" : "four");
    const ratingKeyScheme = $derived(
        settings.ratingKeyScheme === "jkl" || settings.ratingKeyScheme === "number" ? settings.ratingKeyScheme : "both",
    );

    function makeOpId(): string {
        return `lvdm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function syncActiveSession(): void {
        if (!sessionID || sessionFinished) {
            registerReviewSession("doc-micro", null);
            return;
        }
        registerReviewSession("doc-micro", {
            scopeKey: `doc:${ctx.rootID}`,
            reviewedIDs: [...reviewedIDs],
            skippedIDs: [...skippedIDs],
            remainingCards: cards.map((c) => c?.cardID).filter(Boolean),
        });
    }

    function popSurfaceOnce(): void {
        const pop = popSurface;
        popSurface = null;
        try {
            pop?.();
        } catch { /* ignore */ }
    }

    async function finishActiveSession(status: "completed" | "abandoned"): Promise<void> {
        if (!sessionID || sessionFinished) return;
        const id = sessionID;
        sessionFinished = true;
        sessionID = "";
        registerReviewSession("doc-micro", null);
        try {
            await finishDocMicroSession({ v2State: ctx.v2State?.() ?? null, sessionID: id, status });
        } catch { /* ignore */ }
    }

    function resetFace(): void {
        faceSeq += 1;
        face = null;
        faceLoading = false;
        faceReady = false;
        interactiveCard = false;
        faceFailed = false;
        showAnswer = false;
    }

    async function loadFaceForCurrent(): Promise<void> {
        const card = current;
        const seq = ++faceSeq;
        face = null;
        faceReady = false;
        faceLoading = true;
        interactiveCard = false;
        faceFailed = false;
        showAnswer = false;
        cardShownAt = Date.now();
        if (!card) {
            faceLoading = false;
            return;
        }
        try {
            const res = await fetchDocMicroFace(card);
            if (seq !== faceSeq) return;
            if (!res) {
                faceFailed = true;
                faceLoading = false;
                return;
            }
            face = res;
            interactiveCard = Boolean(res.interactive);
            faceReady = true;
            faceLoading = false;
        } catch {
            if (seq !== faceSeq) return;
            faceFailed = true;
            faceLoading = false;
        }
    }

    function revealAnswer(): void {
        if (!faceReady || faceLoading || interactiveCard || faceFailed || unknownLocked || closing) return;
        if (phase !== "question") return;
        showAnswer = true;
        phase = "revealed";
    }

    async function loadQueue(reset = false): Promise<boolean> {
        const seq = ++loadSeq;
        if (reset) {
            await finishActiveSession("abandoned");
            resetFace();
            cards = [];
            total = 0;
            actualCount = 0;
            eligibleCount = 0;
            conflictCount = 0;
            conflictBlocked = false;
            presetDailyLimited = false;
            migrationLimitConflict = false;
            ratedCount = 0;
            skippedCount = 0;
            reviewedIDs = [];
            skippedIDs = [];
            errorMsg = "";
            skippedBanner = false;
            phase = "loading";
        }
        if (getOtherActiveReviewSession("doc-micro")) {
            phase = "blocked";
            return false;
        }
        const v2State = ctx.v2State?.() ?? null;
        if (v2State !== "Active") {
            errorMsg = tx("docMicro.unsupported", "文档微复习需要思源 3.9+ 闪卡 V2 引擎");
            phase = "error";
            return false;
        }
        try {
            const preview = await previewDocDueCountDualTrack({
                v2State,
                rootID: ctx.rootID,
                latestKey: `doc-micro:panel:${ctx.rootID}`,
            });
            if (seq !== loadSeq) return false;
            const res = await loadDocMicroQueue({ v2State, rootID: ctx.rootID });
            if (seq !== loadSeq) {
                if (res.v2SessionID) {
                    void finishDocMicroSession({ v2State, sessionID: res.v2SessionID, status: "abandoned" });
                }
                return false;
            }
            if (!res.supported) {
                errorMsg = tx("docMicro.unsupported", "文档微复习需要思源 3.9+ 闪卡 V2 引擎");
                phase = "error";
                return false;
            }
            unknownReceiptCardID = resolveUnknownReceiptCardIDAfterRefresh(unknownReceiptCardID, true);
            eligibleCount = preview.eligibleCount;
            conflictCount = preview.conflictCount;
            conflictBlocked = res.conflictBlocked === true;
            presetDailyLimited = res.presetDailyLimited === true;
            migrationLimitConflict = res.migrationLimitConflict === true;
            const list = Array.isArray(res.cards) ? res.cards : [];
            actualCount = list.length;
            if (list.length === 0) {
                if (res.v2SessionID) {
                    await finishDocMicroSession({ v2State, sessionID: res.v2SessionID, status: "abandoned" });
                }
                phase = conflictBlocked || (eligibleCount === 0 && conflictCount > 0) ? "conflict" : "empty";
                return true;
            }
            sessionID = String(res.v2SessionID || "");
            sessionFinished = false;
            cards = list;
            total = list.length;
            phase = "question";
            syncActiveSession();
            void loadFaceForCurrent();
            return true;
        } catch (e: any) {
            if (seq !== loadSeq) return false;
            errorMsg = tx("docMicro.loadFailed", "加载文档微复习失败：${error}", {
                error: String(e?.message || e || ""),
            });
            phase = "error";
            return false;
        }
    }

    async function refreshQueueAfterUnknown(): Promise<void> {
        if (actionBusy || closing) return;
        const prevUnknown = unknownReceiptCardID;
        const ok = await loadQueue(true);
        unknownReceiptCardID = resolveUnknownReceiptCardIDAfterRefresh(prevUnknown, ok);
        if (ok) errorMsg = "";
    }

    async function advanceOrFinish(): Promise<void> {
        resetFace();
        if (cards.length === 0) {
            await finishActiveSession("completed");
            phase = "done";
            ctx.onMutated?.();
            return;
        }
        phase = "question";
        syncActiveSession();
        ctx.onMutated?.();
        void loadFaceForCurrent();
    }

    async function rate(rating: any): Promise<void> {
        if (!current || actionBusy || unknownLocked || closing || !showAnswer) return;
        if (interactiveCard || faceFailed || phase !== "revealed") return;
        const card = current;
        const countBefore = ratedCount;
        const run = (async () => {
            actionBusy = true;
            phase = "submitting";
            errorMsg = "";
            const opId = makeOpId();
            const duration = computeAnswerDuration(cardShownAt, Number(settings.answerTimeCapSec) || 60);
            let writeSucceeded = false;
            try {
                ctx.markNativeEventHandled?.([opId], card.cardID);
                const res = await rateDocMicroCard({
                    v2State: ctx.v2State?.() ?? null,
                    card,
                    rating,
                    reviewedIDs: [...reviewedIDs],
                    durationMs: duration ?? 0,
                    operationID: opId,
                });
                if (res.eventID) ctx.markNativeEventHandled?.([opId, res.eventID], card.cardID);
                writeSucceeded = true;
                reviewedIDs = [...reviewedIDs, card.cardID];
                ratedCount = countBefore + 1;
                const qid = face?.attrs?.["custom-exam-card-qid"] || face?.attrs?.["custom-exam-qid"];
                try {
                    ctx.appendRevlog?.({
                        cardID: card.cardID,
                        deckID: card.deckID,
                        blockID: card.blockID,
                        rating,
                        source: "plugin",
                        operationID: opId,
                        ...(res.eventID ? { eventID: res.eventID } : {}),
                        ...(duration !== undefined ? { dur: duration } : {}),
                        ...(qid ? { qid } : {}),
                    });
                } catch { /* local revlog failure must not double-rate */ }
                try {
                    ctx.syncCheckin?.(opId);
                } catch { /* ignore */ }
                const buried = new Set<string>(Array.isArray(res.buriedSiblingIDs) ? res.buriedSiblingIDs : []);
                cards = cards.filter((c) => c.cardID !== card.cardID && !buried.has(c.cardID));
                await advanceOrFinish();
            } catch (e: any) {
                if (!writeSucceeded) {
                    const outcome = classifyRatingWriteError(e);
                    if (outcome === "unknown") {
                        unknownReceiptCardID = card.cardID;
                        errorMsg = tx(
                            "docMicro.unknown",
                            "评分回执未知：本卡已锁定，请先刷新队列核对状态后再评",
                        );
                    } else {
                        errorMsg = tx("docMicro.rateFailed", "评分失败：${error}", {
                            error: String(e?.message || e || ""),
                        });
                    }
                    phase = "revealed";
                } else {
                    phase = "question";
                }
            } finally {
                actionBusy = false;
            }
        })();
        actionInFlight = run;
        try {
            await run;
        } finally {
            if (actionInFlight === run) actionInFlight = null;
        }
    }

    function showSkippedBanner(): void {
        skippedBanner = true;
        if (skippedTimer) clearTimeout(skippedTimer);
        skippedTimer = setTimeout(() => {
            skippedBanner = false;
            skippedTimer = null;
        }, 5000);
    }

    async function skip(): Promise<void> {
        if (!current || actionBusy || unknownLocked || closing) return;
        const card = current;
        const run = (async () => {
            actionBusy = true;
            errorMsg = "";
            try {
                await skipDocMicroCard({
                    v2State: ctx.v2State?.() ?? null,
                    card,
                    sessionID,
                });
                skippedIDs = [...skippedIDs, card.cardID];
                skippedCount += 1;
                cards = cards.filter((c) => c.cardID !== card.cardID);
                showSkippedBanner();
                await advanceOrFinish();
            } catch (e: any) {
                errorMsg = tx("docMicro.skipFailed", "跳过失败：${error}", {
                    error: String(e?.message || e || ""),
                });
                ctx.notify?.(errorMsg, 3600, "error");
            } finally {
                actionBusy = false;
            }
        })();
        actionInFlight = run;
        try {
            await run;
        } finally {
            if (actionInFlight === run) actionInFlight = null;
        }
    }

    function isEditorOrInputFocused(): boolean {
        if (typeof document === "undefined") return false;
        const ae = document.activeElement as HTMLElement | null;
        if (!ae) return false;
        const tag = ae.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        if (ae.isContentEditable) return true;
        if (ae.closest?.("[contenteditable='true'], .protyle-wysiwyg, .protyle-input, input, textarea, select")) return true;
        return false;
    }

    async function requestClose(opts: { focusTrigger?: boolean } = {}): Promise<void> {
        if (closed) return;
        if (closing) return;
        closing = true;
        try {
            if (actionInFlight) {
                try {
                    await actionInFlight;
                } catch { /* ignore */ }
            }
            await finishActiveSession("abandoned");
            popSurfaceOnce();
            closed = true;
            phase = "closed";
            ctx.onClosed?.({ focusTrigger: opts.focusTrigger === true });
        } catch {
            popSurfaceOnce();
            closed = true;
            phase = "closed";
            ctx.onClosed?.({ focusTrigger: opts.focusTrigger === true });
        }
    }

    async function openFullReview(): Promise<void> {
        await requestClose({ focusTrigger: false });
        ctx.openFullReview?.(`doc:${ctx.rootID}`);
    }

    function dismissFromStack(): boolean {
        if (closed) return false;
        if (isEditorOrInputFocused()) return false;
        void requestClose({ focusTrigger: true });
        return true;
    }

    onMount(() => {
        popSurface = lvSurfaceStack.push({
            id: SURFACE_ID,
            type: "drawer",
            layer: "sheet",
            priority: SURFACE_PRIORITY,
            dismiss: dismissFromStack,
        });
        ctx.registerCloseRequest?.((() => requestClose({ focusTrigger: false })) as () => Promise<void>);
        setTimeout(() => {
            try {
                closeBtnEl?.focus({ preventScroll: true });
            } catch { /* ignore */ }
        }, 0);
        void loadQueue(false);
    });

    onDestroy(() => {
        if (skippedTimer) {
            clearTimeout(skippedTimer);
            skippedTimer = null;
        }
        ctx.registerCloseRequest?.(null);
        popSurfaceOnce();
        if (!closed) {
            closed = true;
            if (sessionID && !sessionFinished) {
                const id = sessionID;
                sessionID = "";
                sessionFinished = true;
                registerReviewSession("doc-micro", null);
                void finishDocMicroSession({ v2State: ctx.v2State?.() ?? null, sessionID: id, status: "abandoned" });
            } else {
                registerReviewSession("doc-micro", null);
            }
        }
    });
</script>

<div
    class="lv-dm-panel{closing ? ' lv-dm-closing' : ''}"
    role="dialog"
    aria-modal="false"
    aria-label={tx("docMicro.title", "文档微复习")}
    data-testid="doc-micro-panel"
>
    <header class="lv-dm-head">
        <div class="lv-dm-head-main">
            <div class="lv-dm-eyebrow">✦ {tx("docMicro.title", "文档微复习")}</div>
            <div class="lv-dm-doc" title={ctx.docTitle || ctx.rootID}>{ctx.docTitle || ctx.rootID}</div>
        </div>
        {#if total > 0 && current && (phase === "question" || phase === "revealed" || phase === "submitting")}
            <span class="lv-dm-progress" data-testid="doc-micro-progress">{positionLabel}</span>
        {/if}
        <button
            type="button"
            class="lv-dm-icon-btn"
            bind:this={closeBtnEl}
            onclick={() => requestClose({ focusTrigger: true })}
            aria-label={tx("docMicro.close", "关闭")}
            title={tx("docMicro.close", "关闭")}
            data-testid="doc-micro-close"
        >✕</button>
    </header>

    {#if (presetDailyLimited || migrationLimitConflict || (eligibleCount > 0 && actualCount > 0 && actualCount < eligibleCount)) && (phase === "question" || phase === "revealed" || phase === "submitting")}
        <div class="lv-dm-note lv-dm-note--warn" role="status" data-testid="doc-micro-limited-notice">
            {tx("docMicro.limitedNotice", "受各卡组今日新卡/复习上限限制，本场实际可复习 ${actual} 张（文档可复习 ${eligible} 张）", {
                actual: total,
                eligible: eligibleCount,
            })}
        </div>
    {/if}

    {#if (conflictBlocked || conflictCount > 0) && (phase === "question" || phase === "revealed" || phase === "submitting")}
        <div class="lv-dm-note lv-dm-note--warn" role="status" data-testid="doc-micro-conflict-notice">
            {tx("docMicro.conflictBanner", "本文档另有 ${n} 张卡片存在未解决冲突，暂未计入本场复习", { n: conflictCount || eligibleCount || 1 })}
        </div>
    {/if}

    {#if skippedBanner}
        <div class="lv-dm-note" role="status" data-testid="doc-micro-skipped-notice">
            {tx("docMicro.skippedNotice", "本场跳过：排期不变，本场不再出现")}
        </div>
    {/if}

    {#if unknownLocked || unknownReceiptCardID}
        <div class="lv-dm-note lv-dm-note--danger" role="alert" data-testid="doc-micro-unknown-notice">
            <span>{tx("docMicro.unknown", "评分回执未知：本卡已锁定，请先刷新队列核对状态后再评")}</span>
            <button
                type="button"
                class="b3-button b3-button--small lv-dm-inline-btn"
                disabled={actionBusy || closing}
                onclick={() => void refreshQueueAfterUnknown()}
                data-testid="doc-micro-refresh-after-unknown"
            >{tx("docMicro.refreshAfterUnknown", "刷新队列核对")}</button>
        </div>
    {:else if errorMsg && phase !== "error"}
        <div class="lv-dm-note lv-dm-note--danger" role="alert" data-testid="doc-micro-error-notice">{errorMsg}</div>
    {/if}

    <div class="lv-dm-body">
        {#if phase === "loading"}
            <div class="lv-dm-state" role="status" data-testid="doc-micro-loading">
                <div class="lv-dm-spinner" aria-hidden="true"></div>
                <p>{tx("docMicro.loading", "正在加载本文档的到期卡片…")}</p>
            </div>
        {:else if phase === "error"}
            <div class="lv-dm-state" role="alert" data-testid="doc-micro-error">
                <div class="lv-dm-state-icon" aria-hidden="true">⚠</div>
                <p class="lv-dm-state-title">{errorMsg || tx("docMicro.unsupported", "文档微复习需要思源 3.9+ 闪卡 V2 引擎")}</p>
                <div class="lv-dm-row">
                    <button type="button" class="b3-button lv-dm-primary" onclick={() => void (unknownReceiptCardID ? refreshQueueAfterUnknown() : loadQueue(true))} data-testid="doc-micro-retry">
                        {tx("docMicro.retry", "重试")}
                    </button>
                    <button type="button" class="b3-button b3-button--outline" onclick={() => requestClose({ focusTrigger: true })}>
                        {tx("docMicro.close", "关闭")}
                    </button>
                </div>
            </div>
        {:else if phase === "blocked"}
            <div class="lv-dm-state" role="alert" data-testid="doc-micro-blocked">
                <div class="lv-dm-state-icon" aria-hidden="true">⏳</div>
                <p class="lv-dm-state-title">{tx("docMicro.mainActiveTitle", "主复习进行中")}</p>
                <p class="lv-dm-state-desc">{tx("docMicro.mainActiveDesc", "请先完成或结束主复习，再打开文档微复习。")}</p>
                <div class="lv-dm-row">
                    <button type="button" class="b3-button b3-button--outline" onclick={() => requestClose({ focusTrigger: true })}>
                        {tx("docMicro.close", "关闭")}
                    </button>
                </div>
            </div>
        {:else if phase === "empty"}
            <div class="lv-dm-state" data-testid="doc-micro-empty">
                <div class="lv-dm-state-icon" aria-hidden="true">🌿</div>
                <p class="lv-dm-state-title">{tx("docMicro.emptyTitle", "本文档暂无到期卡片")}</p>
                <p class="lv-dm-state-desc">{tx("docMicro.emptyDesc", "本文档的卡片都已复习或未到期；到期后可再次打开。")}</p>
                <div class="lv-dm-row">
                    <button type="button" class="b3-button lv-dm-primary" onclick={() => void loadQueue(true)} data-testid="doc-micro-refresh">
                        {tx("docMicro.refresh", "刷新队列")}
                    </button>
                    <button type="button" class="b3-button b3-button--outline" onclick={() => requestClose({ focusTrigger: true })}>
                        {tx("docMicro.close", "关闭")}
                    </button>
                </div>
            </div>
        {:else if phase === "conflict"}
            <div class="lv-dm-state" role="alert" data-testid="doc-micro-conflict">
                <div class="lv-dm-state-icon" aria-hidden="true">⚠</div>
                <p class="lv-dm-state-title">{tx("docMicro.conflictTitle", "本文档卡片存在未解决冲突，暂不能复习")}</p>
                <p class="lv-dm-state-desc">{tx("docMicro.conflictDesc", "未解决冲突的卡片不会被思源闪卡排入复习队列；请在思源「管理闪卡 → 冲突」处理后再刷新。")}</p>
                <div class="lv-dm-row">
                    <button type="button" class="b3-button lv-dm-primary" onclick={() => ctx.openMaintenance?.()} data-testid="doc-micro-open-maintenance">
                        {tx("docMicro.openMaintenance", "打开闪卡管理")}
                    </button>
                    <button type="button" class="b3-button b3-button--outline" onclick={() => void loadQueue(true)}>
                        {tx("docMicro.refresh", "刷新队列")}
                    </button>
                    <button type="button" class="b3-button b3-button--outline" onclick={() => requestClose({ focusTrigger: true })}>
                        {tx("docMicro.close", "关闭")}
                    </button>
                </div>
            </div>
        {:else if phase === "done"}
            <div class="lv-dm-state" data-testid="doc-micro-done">
                <div class="lv-dm-state-icon lv-dm-state-icon--ok" aria-hidden="true">✦</div>
                <p class="lv-dm-state-title">{tx("docMicro.doneTitle", "文档微复习完成")}</p>
                <p class="lv-dm-state-desc">
                    {tx("docMicro.doneDesc", "已评 ${reviewed} 张 · 跳过 ${skipped} 张", { reviewed: ratedCount, skipped: skippedCount })}
                </p>
                <div class="lv-dm-row">
                    <button type="button" class="b3-button lv-dm-primary" onclick={() => requestClose({ focusTrigger: true })} data-testid="doc-micro-done-close">
                        {tx("docMicro.doneClose", "关闭")}
                    </button>
                </div>
            </div>
        {:else if current}
            <div class="lv-dm-card-wrap">
                {#if faceLoading}
                    <div class="lv-dm-face-loading" role="status">
                        <span class="lv-dm-spinner" aria-hidden="true"></span>
                    </div>
                {:else if faceFailed || !face}
                    <div class="lv-dm-state lv-dm-state--inline" data-testid="doc-micro-source-missing">
                        <p class="lv-dm-state-desc">{tx("docMicro.sourceMissing", "卡片来源内容不可用，请在完整复习中打开")}</p>
                        <div class="lv-dm-row">
                            <button
                                type="button"
                                class="b3-button lv-dm-primary"
                                onclick={() => void openFullReview()}
                                data-testid="doc-micro-open-full"
                            >{tx("docMicro.openFullReview", "在完整复习中打开")}</button>
                            <button
                                type="button"
                                class="b3-button b3-button--outline"
                                disabled={actionBusy || unknownLocked || closing}
                                onclick={() => void skip()}
                            >{tx("docMicro.skipButton", "跳过（本场）")}</button>
                        </div>
                    </div>
                {:else if interactiveCard}
                    <div class="lv-dm-state lv-dm-state--inline" data-testid="doc-micro-interactive-unsupported">
                        <p class="lv-dm-state-desc">{tx("docMicro.interactiveUnsupported", "该卡片为交互题型，请到完整复习中作答。")}</p>
                        <div class="lv-dm-row">
                            <button
                                type="button"
                                class="b3-button lv-dm-primary"
                                onclick={() => void openFullReview()}
                                data-testid="doc-micro-open-full"
                            >{tx("docMicro.openFullReview", "在完整复习中打开")}</button>
                            <button
                                type="button"
                                class="b3-button b3-button--outline"
                                disabled={actionBusy || unknownLocked || closing}
                                onclick={() => void skip()}
                            >{tx("docMicro.skipButton", "跳过（本场）")}</button>
                        </div>
                    </div>
                {:else}
                    <div class="lv-dm-card{showAnswer ? ' lv-dm-card--revealed' : ''}">
                        <ReviewCardBody
                            cardHtml={face.fullHtml}
                            maskedCardHtml={face.frontHtml}
                            currentCardID={current.cardID}
                            {showAnswer}
                            cardAttrs={face.attrs}
                            customRiffTitle={face.attrs?.["custom-riff-title"] ?? ""}
                            customRiffAnswer={face.attrs?.["custom-riff-answer"] ?? ""}
                            cardFontScale={Number(settings.cardFontScale) || 1}
                            customCardCss={String(settings.customCardCss ?? "")}
                            {t}
                            onRetryFace={() => void loadFaceForCurrent()}
                        />
                    </div>
                    <div class="lv-dm-rating">
                        <ReviewRatingBar
                            {showAnswer}
                            faceReady={faceReady && !faceLoading}
                            {ratingStyle}
                            ratingKeyScheme={ratingKeyScheme}
                            actionBusy={actionBusy || closing}
                            receiptUnknown={unknownLocked}
                            compact={settings.ratingDensity === "compact"}
                            canUndo={false}
                            dueText={() => ""}
                            {t}
                            onRevealAnswer={revealAnswer}
                            onRate={rate}
                        />
                    </div>
                    <div class="lv-dm-skip-row">
                        <button
                            type="button"
                            class="b3-button b3-button--outline lv-dm-skip-btn"
                            disabled={actionBusy || unknownLocked || closing}
                            title={tx("docMicro.skipHint", "跳过（仅本场，不改排期）")}
                            onclick={() => void skip()}
                            data-testid="doc-micro-skip"
                        >{tx("docMicro.skipButton", "跳过（本场）")}</button>
                    </div>
                {/if}
            </div>
        {/if}
    </div>
</div>

<style lang="scss">
    .lv-dm-panel {
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        width: 360px;
        max-width: 100vw;
        display: flex;
        flex-direction: column;
        background: var(--lv-color-surface, #fff);
        color: var(--lv-color-text, #272635);
        border-left: 1px solid var(--lv-border, rgba(39, 38, 53, 0.12));
        box-shadow: -18px 0 48px -20px rgba(20, 18, 40, 0.32);
        z-index: 2;
        pointer-events: auto;
        font-size: 14px;
        line-height: 1.5;
        box-sizing: border-box;
        animation: lv-dm-slide-in 180ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    @keyframes lv-dm-slide-in {
        from {
            opacity: 0;
            transform: translateX(16px);
        }
        to {
            opacity: 1;
            transform: translateX(0);
        }
    }

    .lv-dm-head {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 14px 12px 12px 16px;
        border-bottom: 1px solid var(--lv-border, rgba(39, 38, 53, 0.1));
        background: var(--lv-color-surface, #fff);
    }
    .lv-dm-head-main {
        flex: 1 1 auto;
        min-width: 0;
    }
    .lv-dm-eyebrow {
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.02em;
        color: var(--lv-color-brand, #5e59cb);
    }
    .lv-dm-doc {
        margin-top: 2px;
        font-size: 13px;
        color: var(--lv-color-text-muted, #6c6a7b);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .lv-dm-progress {
        flex: 0 0 auto;
        font-size: 12px;
        font-variant-numeric: tabular-nums;
        color: var(--lv-color-text-muted, #6c6a7b);
        white-space: nowrap;
    }
    .lv-dm-icon-btn {
        flex: 0 0 auto;
        width: 44px;
        height: 44px;
        min-width: 44px;
        min-height: 44px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid transparent;
        border-radius: 10px;
        background: transparent;
        color: var(--lv-color-text-muted, #6c6a7b);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
        touch-action: manipulation;
    }
    .lv-dm-icon-btn:hover {
        background: var(--lv-color-surface-subtle, #f1f1f8);
        color: var(--lv-color-text, #272635);
    }
    .lv-dm-icon-btn:focus-visible,
    .lv-dm-panel button:focus-visible {
        outline: 2px solid var(--lv-color-brand, #5e59cb);
        outline-offset: 2px;
    }

    .lv-dm-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 14px 16px calc(16px + env(safe-area-inset-bottom, 0px));
        box-sizing: border-box;
    }

    .lv-dm-note {
        flex: 0 0 auto;
        margin: 8px 16px 0;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12px;
        line-height: 1.5;
        background: var(--lv-color-surface-subtle, #f1f1f8);
        color: var(--lv-color-text, #272635);
        border: 1px solid var(--lv-border, rgba(39, 38, 53, 0.08));
    }
    .lv-dm-note--warn {
        background: color-mix(in srgb, var(--lv-color-warning, #945a17) 10%, var(--lv-color-surface, #fff));
        border-color: color-mix(in srgb, var(--lv-color-warning, #945a17) 34%, transparent);
    }
    .lv-dm-note--danger {
        background: color-mix(in srgb, var(--lv-color-danger, #c0394b) 10%, var(--lv-color-surface, #fff));
        border-color: color-mix(in srgb, var(--lv-color-danger, #c0394b) 34%, transparent);
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
    }
    .lv-dm-inline-btn {
        margin-left: auto;
        min-height: 32px;
    }

    .lv-dm-state {
        min-height: 240px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        text-align: center;
        padding: 12px 4px;
    }
    .lv-dm-state--inline {
        min-height: 160px;
    }
    .lv-dm-state-icon {
        width: 44px;
        height: 44px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
        background: var(--lv-color-surface-subtle, #f1f1f8);
        font-size: 20px;
        color: var(--lv-color-brand, #5e59cb);
    }
    .lv-dm-state-icon--ok {
        background: color-mix(in srgb, var(--lv-color-success, #2e7d5b) 14%, var(--lv-color-surface, #fff));
        color: var(--lv-color-success, #2e7d5b);
    }
    .lv-dm-state-title {
        margin: 0;
        font-size: 15px;
        font-weight: 650;
        color: var(--lv-color-text, #272635);
    }
    .lv-dm-state-desc {
        margin: 0;
        font-size: 13px;
        line-height: 1.6;
        color: var(--lv-color-text-muted, #6c6a7b);
        max-width: 30em;
        text-wrap: pretty;
    }
    .lv-dm-row {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-top: 4px;
    }
    .lv-dm-row button,
    .lv-dm-skip-btn {
        min-height: 44px;
    }
    .lv-dm-primary {
        background: var(--lv-color-brand, #5e59cb) !important;
        color: var(--lv-color-on-brand, #fff) !important;
        border-color: transparent !important;
    }
    .lv-dm-spinner {
        width: 22px;
        height: 22px;
        border-radius: 50%;
        border: 2px solid color-mix(in srgb, var(--lv-color-brand, #5e59cb) 26%, transparent);
        border-top-color: var(--lv-color-brand, #5e59cb);
        animation: lv-dm-spin 0.8s linear infinite;
    }
    @keyframes lv-dm-spin {
        to { transform: rotate(360deg); }
    }
    .lv-dm-face-loading {
        min-height: 180px;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .lv-dm-card-wrap {
        display: flex;
        flex-direction: column;
        gap: 12px;
    }
    .lv-dm-card {
        border: 1px solid var(--lv-border, rgba(39, 38, 53, 0.1));
        border-radius: 14px;
        background: var(--lv-color-surface, #fff);
        box-shadow: var(--lv-shadow-1, 0 1px 2px rgba(20, 18, 40, 0.06));
        padding: 14px 14px 12px;
        min-height: 140px;
        max-height: 46dvh;
        overflow-y: auto;
        box-sizing: border-box;
        overflow-wrap: anywhere;
    }
    .lv-dm-card :global(.lv-card-content) {
        font-size: 1em;
    }
    .lv-dm-rating {
        min-width: 0;
    }
    /* 桌面 360px 抽屉：四档自评改为 2×2 网格，避免四个按钮挤成一行截断成单字。 */
    @media (min-width: 641px) {
        .lv-dm-rating :global(.lv-actions) {
            display: grid !important;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px !important;
        }
        .lv-dm-rating :global(.lv-actions .lv-btn-rate) {
            width: 100%;
            max-width: none !important;
            min-height: 48px;
            padding: 8px 12px !important;
            text-align: left;
        }
        .lv-dm-rating :global(.lv-actions .lv-btn-wide) {
            grid-column: 1 / -1;
        }
    }
    .lv-dm-skip-row {
        display: flex;
        justify-content: center;
        padding-top: 2px;
    }
    .lv-dm-skip-btn {
        color: var(--lv-color-text-muted, #6c6a7b) !important;
        background: transparent !important;
        border-color: var(--lv-border, rgba(39, 38, 53, 0.18)) !important;
    }

    @media (hover: none) {
        .lv-dm-icon-btn:hover {
            background: transparent;
            color: var(--lv-color-text-muted, #6c6a7b);
        }
        .lv-dm-panel button:hover {
            transform: none;
        }
    }

    @media (max-width: 640px) {
        .lv-dm-panel {
            top: auto;
            left: 0;
            right: 0;
            bottom: 0;
            width: 100%;
            max-width: 100%;
            height: 72dvh;
            max-height: 72dvh;
            border-left: none;
            border-top: 1px solid var(--lv-border, rgba(39, 38, 53, 0.12));
            border-radius: 16px 16px 0 0;
            box-shadow: 0 -16px 40px -18px rgba(20, 18, 40, 0.34);
            animation: lv-dm-sheet-in 200ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        @keyframes lv-dm-sheet-in {
            from {
                opacity: 0;
                transform: translateY(20px);
            }
            to {
                opacity: 1;
                transform: translateY(0);
            }
        }
        .lv-dm-head {
            padding: 10px 8px 8px 14px;
        }
        .lv-dm-body {
            padding: 12px 14px calc(14px + env(safe-area-inset-bottom, 0px));
        }
        .lv-dm-note {
            margin: 8px 14px 0;
        }
        .lv-dm-card {
            max-height: 34dvh;
        }
        .lv-dm-row button,
        .lv-dm-skip-btn,
        .lv-dm-icon-btn {
            min-height: 44px;
        }
        .lv-dm-rating :global(.lv-btn-rate) {
            min-height: 48px;
        }
        .lv-dm-rating :global(.lv-btn-wide) {
            min-height: 46px;
        }
    }
</style>
