<script lang="ts">
    import LvIcon from "./kit/LvIcon.svelte";
    import { weekdayLabelForDate, type TodayLoadSummary, type WeekLoadDay, type WeekLoadPlan } from "@/core/weekly-load-plan";

    let {
        i18n,
        summary,
        forecast,
        loading = false,
        forecastLoading = false,
        weekdays = [],
        canReview = false,
        onStartReview,
    }: {
        i18n: any;
        summary: TodayLoadSummary;
        forecast: WeekLoadPlan | null;
        loading?: boolean;
        forecastLoading?: boolean;
        weekdays?: string[];
        canReview?: boolean;
        onStartReview: () => void;
    } = $props();

    const copy = $derived(i18n?.dashboardLoad ?? {});

    const decisionTitle = $derived.by(() => {
        if (summary.paceKind === "overdue") return String(copy.decisionTitleOverdue ?? "");
        if (summary.paceKind === "due") return String(copy.decisionTitleDue ?? "");
        return String(copy.decisionTitleClear ?? "");
    });

    const paceText = $derived.by(() => {
        if (summary.paceKind === "overdue") {
            const template = summary.todayDueCount > 0 ? copy.paceOverdue : copy.paceOverdueOnly;
            return String(template ?? "")
                .replace("${overdue}", String(summary.overdueCount))
                .replace("${todayDue}", String(summary.todayDueCount))
                .replace("${newLimit}", String(summary.dailyNewTarget));
        }
        if (summary.paceKind === "due") {
            return String(copy.paceDue ?? "")
                .replace("${due}", String(summary.todayDueCount))
                .replace("${newLimit}", String(summary.dailyNewTarget));
        }
        return String(copy.paceClear ?? "");
    });

    function barHeight(day: WeekLoadDay, maxCount: number): number {
        if (!day.total) return 0;
        return Math.max(8, Math.min(100, Math.round((day.total / Math.max(1, maxCount)) * 100)));
    }

    function barLabel(day: WeekLoadDay): string {
        return String(copy.barAria ?? "")
            .replace("${date}", day.date)
            .replace("${count}", String(day.total));
    }
</script>

<section class="lv-today-plan" aria-label={copy.regionLabel} data-testid="today-load-plan">
    <div class="lv-today-plan-card lv-today-plan-decision" data-testid="today-decision-panel">
        <header class="lv-today-plan-head">
            <span class="lv-today-plan-eyebrow"><LvIcon name="target" size={13} /> {copy.decisionEyebrow}</span>
            <h2 class="lv-today-plan-title">{decisionTitle}</h2>
            <p class="lv-today-plan-hint">{copy.decisionHint}</p>
        </header>

        <div class="lv-today-plan-metrics" role="group" aria-label={decisionTitle}>
            <div class="lv-today-plan-metric lv-today-plan-metric--overdue" data-testid="today-load-overdue">
                <span class="lv-today-plan-metric-label">{copy.metricOverdue}</span>
                <strong class="lv-today-plan-metric-value">{summary.overdueCount}</strong>
            </div>
            <div class="lv-today-plan-metric" data-testid="today-load-due">
                <span class="lv-today-plan-metric-label">{copy.metricDue}</span>
                <strong class="lv-today-plan-metric-value">{summary.todayDueCount}</strong>
            </div>
            <div class="lv-today-plan-metric" data-testid="today-load-new">
                <span class="lv-today-plan-metric-label">{copy.metricNew}</span>
                <strong class="lv-today-plan-metric-value">{summary.newCount}</strong>
            </div>
            <div class="lv-today-plan-metric" data-testid="today-load-review">
                <span class="lv-today-plan-metric-label">{copy.metricReview}</span>
                <strong class="lv-today-plan-metric-value">{summary.reviewCount}</strong>
            </div>
        </div>

        <div class="lv-today-plan-pace" role="status" data-testid="today-load-pace">
            <span class="lv-today-plan-pace-title"><LvIcon name="timer" size={13} /> {copy.paceTitle}</span>
            <p>{paceText}</p>
        </div>

        <button
            type="button"
            class="b3-button lv-btn-primary lv-today-plan-cta"
            disabled={!canReview || loading}
            aria-label={copy.startReviewAria}
            onclick={onStartReview}
            data-testid="today-decision-review-cta"
        >
            <LvIcon name="cards" size={14} />
            <span>{copy.startReviewCta}</span>
        </button>
    </div>

    <div class="lv-today-plan-card lv-today-plan-forecast" data-testid="week-load-forecast">
        <header class="lv-today-plan-head">
            <span class="lv-today-plan-eyebrow"><LvIcon name="chart" size={13} /> {copy.forecastEyebrow}</span>
            <h2 class="lv-today-plan-title">{copy.forecastTitle}</h2>
            <p class="lv-today-plan-hint">{copy.forecastHint}</p>
        </header>

        {#if forecast && forecast.hasData}
            <div class="lv-load-bars" role="group" aria-label={copy.forecastTitle}>
                {#each forecast.days as day (day.date)}
                    {@const isPeak = day.total > 0 && day.date === forecast.peakDate}
                    <div
                        class="lv-load-bar-col"
                        role="img"
                        class:is-peak={isPeak}
                       
                        aria-label={barLabel(day)}
                        title={barLabel(day)}
                        data-testid={`week-load-day-${day.date}`}
                    >
                        <span class="lv-load-bar-count">{day.total}</span>
                        <div class="lv-load-bar-track" aria-hidden="true">
                            {#if day.total > 0}<i style={`height:${barHeight(day, forecast.maxCount)}%`}></i>{/if}
                        </div>
                        <span class="lv-load-bar-day">{weekdayLabelForDate(day.date, weekdays)}</span>
                    </div>
                {/each}
            </div>
            <div class="lv-today-plan-foot">
                <span class="lv-today-plan-peak">
                    <LvIcon name="flame" size={12} />
                    {String(copy.forecastPeak ?? "").replace("${date}", forecast.peakDate).replace("${count}", String(forecast.peakCount))}
                </span>
                <span>{String(copy.forecastTotal ?? "").replace("${total}", String(forecast.totalDue))}</span>
                <span class="lv-today-plan-readonly">{copy.readonlyBadge}</span>
            </div>
        {:else}
            <div class="lv-today-plan-empty" role="status">
                {forecastLoading || loading ? copy.forecastLoading : copy.forecastEmpty}
            </div>
        {/if}
    </div>
</section>

<style lang="scss">
    .lv-today-plan {
        display: grid;
        grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
        gap: var(--lv-sp-3);
        margin-bottom: var(--lv-sp-4);
    }
    .lv-today-plan-card {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        min-width: 0;
        padding: var(--lv-sp-4);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
    }
    .lv-today-plan-head {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
    }
    .lv-today-plan-eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-brand);
    }
    .lv-today-plan-title {
        margin: 0;
        font-size: var(--lv-type-heading-size);
        line-height: var(--lv-lh-body);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-text);
    }
    .lv-today-plan-hint {
        margin: 0;
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-body);
        color: var(--lv-color-text-muted);
    }
    .lv-today-plan-metrics {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: var(--lv-sp-2);
    }
    .lv-today-plan-metric {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        padding: 8px 10px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-canvas) 62%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
    }
    .lv-today-plan-metric--overdue {
        border-color: color-mix(in srgb, var(--lv-color-warning) 38%, var(--lv-border));
        background: color-mix(in srgb, var(--lv-color-warning) 9%, var(--lv-color-surface));
    }
    .lv-today-plan-metric-label {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .lv-today-plan-metric-value {
        font-size: var(--lv-type-heading-size);
        line-height: 1.1;
        font-weight: var(--lv-fw-bold);
        font-variant-numeric: tabular-nums;
        color: var(--lv-color-text);
    }
    .lv-today-plan-metric--overdue .lv-today-plan-metric-value {
        color: var(--lv-color-warning);
    }
    .lv-today-plan-pace {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 10px 12px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-primary-soft, var(--lv-color-brand)) 58%, var(--lv-color-surface));
        border: 1px solid var(--lv-primary-border, var(--lv-border));
        min-width: 0;

        p {
            margin: 0;
            font-size: var(--lv-type-control-size);
            line-height: var(--lv-lh-relaxed);
            color: var(--lv-color-text);
            overflow-wrap: anywhere;
        }
    }
    .lv-today-plan-pace-title {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-brand);
    }
    .lv-today-plan-cta {
        align-self: flex-start;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-height: 36px;
        margin-top: auto;
        font-weight: var(--lv-fw-semibold);
        border-radius: var(--lv-r-pill);
    }
    .lv-load-bars {
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        align-items: end;
        gap: 6px;
        min-height: 132px;
        padding: 4px 2px 0;
    }
    .lv-load-bar-col {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 4px;
        min-width: 0;
    }
    .lv-load-bar-count {
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        font-variant-numeric: tabular-nums;
        color: var(--lv-color-text-muted);
    }
    .lv-load-bar-col.is-peak .lv-load-bar-count {
        color: var(--lv-color-warning);
    }
    .lv-load-bar-track {
        display: flex;
        align-items: flex-end;
        justify-content: center;
        width: 100%;
        height: 74px;
        border-radius: var(--lv-r-s);
        background: color-mix(in srgb, var(--lv-color-canvas) 72%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        overflow: hidden;

        i {
            display: block;
            width: 62%;
            border-radius: var(--lv-r-xs) var(--lv-r-xs) 0 0;
            background: color-mix(in srgb, var(--lv-color-brand) 74%, var(--lv-color-surface));
            transition: height var(--lv-dur-2) var(--lv-ease);
        }
    }
    .lv-load-bar-col.is-peak .lv-load-bar-track i {
        background: var(--lv-color-warning);
    }
    .lv-load-bar-day {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
    }
    .lv-today-plan-foot {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px 10px;
        margin-top: auto;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-today-plan-peak {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: var(--lv-color-text);
        font-weight: var(--lv-fw-medium);
        min-width: 0;
        overflow-wrap: anywhere;
    }
    .lv-today-plan-readonly {
        margin-left: auto;
        padding: 1px 8px;
        border-radius: var(--lv-r-pill);
        border: 1px solid var(--lv-border);
        background: color-mix(in srgb, var(--lv-color-canvas) 64%, var(--lv-color-surface));
    }
    .lv-today-plan-empty {
        flex: 1;
        display: grid;
        place-items: center;
        min-height: 132px;
        padding: var(--lv-sp-3);
        text-align: center;
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        border-radius: var(--lv-r-m);
        border: 1px dashed var(--lv-border);
    }

    @container lv-hub (max-width: 860px) {
        .lv-today-plan {
            grid-template-columns: 1fr;
        }
    }
    @media (max-width: 780px) {
        .lv-today-plan {
            grid-template-columns: 1fr;
        }
        .lv-today-plan-card {
            padding: 12px;
        }
        .lv-today-plan-metrics {
            grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        .lv-today-plan-cta {
            width: 100%;
            min-height: 44px;
            justify-content: center;
        }
    }
    @media (max-width: 780px), (pointer: coarse) {
        .lv-today-plan-cta {
            min-height: 44px;
            min-width: 44px;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-load-bar-track i {
            transition: none;
        }
    }
</style>
