<script lang="ts">
    import LvIcon from "../kit/LvIcon.svelte";

    interface Props {
        headScopeLabel?: string;
        requeueWaitSeconds?: number;
        historyLength?: number;
        actionBusy?: boolean;
        newCount?: number;
        reviewCount?: number;
        forgetCount?: number;
        skipCount?: number;
        quizTotal?: number;
        quizCorrect?: number;
        t: any;
        onRefresh?: () => void;
        onUndo?: () => void;
        /** 消费内核 repeatDue：等候期间可提前作答最早到期的学习/重学卡（reviewCard 带 learnAhead） */
        onLearnAhead?: () => void;
        canLearnAhead?: boolean;
    }

    let {
        headScopeLabel = "",
        requeueWaitSeconds = 0,
        historyLength = 0,
        actionBusy = false,
        newCount = 0,
        reviewCount = 0,
        forgetCount = 0,
        skipCount = 0,
        quizTotal = 0,
        quizCorrect = 0,
        t,
        onRefresh = () => {},
        onUndo = () => {},
        onLearnAhead = undefined,
        canLearnAhead = false,
    }: Props = $props();

    const ratedCount = $derived(newCount + reviewCount + forgetCount);
    const quizRate = $derived(quizTotal > 0 ? Math.round((quizCorrect / quizTotal) * 100) : null);
</script>

<div class="lv-center lv-done" data-testid="review-requeue-waiting">
    <div class="lv-done-panel lv-empty-queue" role="status" aria-live="polite">
        <div class="lv-eyebrow">{t?.review?.panelTitle ?? "复习"} · {headScopeLabel}</div>
        <div class="lv-empty-queue-title">{t?.review?.requeueWaitingTitle ?? "等待重考中"}</div>
        <p class="ft__smaller ft__on-surface" style="margin: calc(var(--lv-space-unit) * 3) 0 0">
            {t?.review?.requeueWaitingSub?.replace("${n}", String(requeueWaitSeconds)) ?? `还有 ${requeueWaitSeconds} 秒重试`}
        </p>
        <div class="lv-requeue-summary" data-testid="review-requeue-summary" aria-label={t?.review?.requeueSummary ?? "本轮小结"}>
            <div class="lv-requeue-summary-title">{t?.review?.requeueSummary ?? "本轮小结"}</div>
            <div class="lv-requeue-summary-grid">
                <span><strong>{newCount}</strong>{t?.review?.doneNew ?? "新卡"}</span>
                <span><strong>{reviewCount}</strong>{t?.review?.doneReview ?? "复习"}</span>
                <span><strong>{forgetCount}</strong>{t?.review?.doneForget ?? "遗忘"}</span>
                <span><strong>{skipCount}</strong>{t?.review?.doneSkip ?? "跳过"}</span>
            </div>
            <div class="lv-requeue-summary-foot">
                <span>{t?.review?.doneAnsweredLabel ?? "本场作答"} {ratedCount}</span>
                {#if quizRate !== null}
                    <span data-testid="review-requeue-accuracy">
                        {(t?.review?.doneQuizAccuracy ?? "实战命中率 ${rate}% (${correct}/${total})")
                            .replace("${rate}", String(quizRate))
                            .replace("${correct}", String(quizCorrect))
                            .replace("${total}", String(quizTotal))}
                    </span>
                {/if}
            </div>
        </div>
        <div class="fn__flex lv-done-actions" style="justify-content: center; margin-top: var(--lv-sp-4)">
            {#if canLearnAhead && onLearnAhead}
                <button
                    type="button"
                    class="b3-button lv-btn-primary lv-btn-tool lv-requeue-action"
                    disabled={actionBusy}
                    onclick={onLearnAhead}
                    data-testid="review-requeue-learn-ahead-btn"
                >
                    <LvIcon name="learn" size={13} />
                    <span>{t?.review?.learnAheadBtn ?? "提前作答"}</span>
                </button>
            {/if}
            <button
                type="button"
                class="b3-button b3-button--outline lv-btn-tool lv-requeue-action"
                onclick={onRefresh}
                data-testid="review-requeue-refresh-btn"
            >
                <LvIcon name="refresh" size={13} />
                <span>{t?.dashboard?.refresh ?? "刷新"}</span>
            </button>
            <button
                type="button"
                class="b3-button b3-button--outline lv-btn-tool lv-requeue-action"
                disabled={historyLength === 0 || actionBusy}
                onclick={onUndo}
                data-testid="review-requeue-undo-btn"
            >
                <LvIcon name="chevron-left" size={13} />
                <span>{t?.review?.undoLast ?? "撤销上一张"}</span>
            </button>
        </div>
    </div>
</div>

<style lang="scss">
    .lv-requeue-action {
        min-height: 36px;
    }
    @media (max-width: 680px) {
        .lv-requeue-action {
            min-height: 44px;
        }
    }

    .lv-empty-queue {
        text-align: center;
        .lv-empty-queue-title {
            margin-top: var(--lv-sp-3);
            font-size: var(--lv-type-title-lg-size);
            font-weight: var(--lv-fw-heading);
            letter-spacing: -0.02em;
            text-wrap: balance;
        }

        p {
            max-width: 48em;
            text-wrap: pretty;
            line-height: var(--lv-lh-reading, 1.65);
            font-variant-numeric: tabular-nums;
        }

        .lv-requeue-summary {
            margin: var(--lv-sp-4) auto 0;
            max-width: 420px;
            padding: var(--lv-sp-3) var(--lv-sp-4);
            border: 1px solid var(--lv-border);
            border-radius: var(--lv-r-m);
            background: var(--lv-color-surface-subtle, color-mix(in srgb, var(--lv-color-text) 4%, transparent));
            text-align: left;
        }
        .lv-requeue-summary-title {
            margin-bottom: var(--lv-sp-2);
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-semibold);
            color: var(--lv-color-text-muted);
            letter-spacing: 0.02em;
        }
        .lv-requeue-summary-grid {
            display: grid;
            grid-template-columns: repeat(4, minmax(0, 1fr));
            gap: var(--lv-sp-2);
            font-variant-numeric: tabular-nums;

            span {
                display: flex;
                flex-direction: column;
                gap: 2px;
                font-size: var(--lv-type-meta-size);
                color: var(--lv-color-text-muted);
            }
            strong {
                font-size: var(--lv-type-title-md-size, 18px);
                line-height: 1.1;
                color: var(--lv-color-text);
            }
        }
        .lv-requeue-summary-foot {
            display: flex;
            flex-wrap: wrap;
            justify-content: space-between;
            gap: var(--lv-sp-2);
            margin-top: var(--lv-sp-3);
            padding-top: var(--lv-sp-2);
            border-top: 1px dashed var(--lv-border);
            font-size: var(--lv-type-meta-size);
            color: var(--lv-color-text-muted);
            font-variant-numeric: tabular-nums;
        }
        @media (max-width: 420px) {
            .lv-requeue-summary-grid {
                grid-template-columns: repeat(2, minmax(0, 1fr));
            }
        }

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }
</style>
