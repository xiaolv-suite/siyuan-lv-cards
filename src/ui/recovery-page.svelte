<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount } from "svelte";
    import LvPage from "./kit/LvPage.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvError from "./kit/LvError.svelte";
    import LvSkeleton from "./kit/LvSkeleton.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";

    type RecoverySnapshot = {
        aiJobs: {
            id: string; status: string; pending: number; failed: number; created: number; source: string;
            canReview: boolean; needsWriteCheck: boolean; deckID: string;
        }[];
        inboxCount: number;
        suspendedCount: number;
        session: { date: string; reviewed: number; skipped: number } | null;
    };

    let {
        i18n,
        load,
        openAI,
        openDeck,
        openInbox,
        openMaintenance,
        openReview,
        openOnboarding,
        restoreSuspendedToday,
    }: {
        i18n: any;
        load: () => Promise<RecoverySnapshot>;
        openAI: (jobId?: string) => void;
        openDeck: (deckID: string) => void;
        openInbox: () => void;
        openMaintenance: () => void;
        openReview: () => void;
        openOnboarding: () => void;
        restoreSuspendedToday?: () => Promise<number | void>;
    } = $props();

    const t = $derived(i18n.recoveryCenter);
    let snapshot = $state<RecoverySnapshot | null>(null);
    let loading = $state(true);
    let error = $state("");
    let restoringSuspended = $state(false);
    let restoreSuspendedError = $state("");
    let disposed = false;
    let requestSeq = 0;
    let rootEl = $state<HTMLElement | null>(null);

    async function handleRestoreSuspended() {
        if (!restoreSuspendedToday || restoringSuspended) return;
        restoringSuspended = true;
        restoreSuspendedError = "";
        try {
            const left = await restoreSuspendedToday();
            if (disposed) return;
            if (snapshot) {
                snapshot = { ...snapshot, suspendedCount: typeof left === "number" ? left : 0 };
            }
            if (typeof left !== "number") await refresh();
        } catch (e) {
            if (!disposed) {
                const detail = sanitizeLvUserError(e);
                restoreSuspendedError = (t.restoreSuspendedFailed ?? "恢复失败：${error}").replace("${error}", detail);
            }
        } finally {
            if (!disposed) restoringSuspended = false;
        }
    }

    onMount(() => { void refresh(); });
    onDestroy(() => { disposed = true; requestSeq++; });

    async function refresh() {
        if (loading && snapshot) return;
        const seq = ++requestSeq;
        loading = true;
        error = "";
        try {
            const next = await load();
            if (disposed || seq !== requestSeq) return;
            snapshot = next;
        } catch (e) {
            if (!disposed && seq === requestSeq) error = sanitizeLvUserError(e);
        } finally {
            if (!disposed && seq === requestSeq) loading = false;
        }
    }

    const hasItems = $derived(Boolean(snapshot && (
        snapshot.aiJobs.length > 0 || snapshot.inboxCount > 0 || snapshot.suspendedCount > 0 || snapshot.session
    )));

    function statusLabel(status: string): string {
        const labels: Record<string, string> = {
            drafting: t.statusDrafting,
            generating: t.statusGenerating,
            reviewing: t.statusReviewing,
            committing: t.statusCommitting,
            failed: t.statusFailed,
            canceled: t.statusCanceled,
            done: t.statusDone,
        };
        return labels[status] ?? status;
    }

    function dateLabel(date: string): string {
        const match = date.match(/^(\d{4})(\d{2})(\d{2})$/);
        return match ? `${match[1]}-${match[2]}-${match[3]}` : date || t.unknownDate;
    }

    function onKeydown(e: KeyboardEvent) {
        if (!shouldHandleWindowShortcut(e, rootEl)) return;
        if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            void refresh();
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="lv-recovery-root" bind:this={rootEl}>
<LvPage eyebrow="学习现场恢复" title={t.title} subtitle={t.subtitle}>
    {#snippet actions()}
        <button
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            disabled={loading}
            aria-busy={loading}
            aria-keyshortcuts="r"
            title={`${loading ? t.refreshing : t.refresh} (r)`}
            onclick={refresh}
        >
            <LvIcon name="refresh" size={13} />
            <span>{loading ? t.refreshing : t.refresh}</span>
        </button>
    {/snippet}

    {#if loading && !snapshot}
        <section class="lv-recovery-loading" aria-busy="true" aria-label={t.loading}>
            <LvSkeleton height={76} count={3} />
        </section>
    {:else if error && !snapshot}
        <LvError message={t.loadFailed.replace("${error}", error)} onretry={refresh} retryLabel={t.retry} />
    {:else if snapshot && !hasItems}
        <LvEmpty text={t.empty} actionLabel={t.startLearning} onaction={openOnboarding} />
    {:else if snapshot}
        {#if error}<LvError message={t.refreshFailed.replace("${error}", error)} onretry={refresh} retryLabel={t.retry} />{/if}

        {#if snapshot.session}
            <section class="lv-card2 lv-recovery-section" aria-labelledby="lv-recovery-session-title">
                <div class="lv-recovery-head">
                    <div><h3 id="lv-recovery-session-title">{t.sessionTitle}</h3><p>{t.sessionDate.replace("${date}", dateLabel(snapshot.session.date))}</p></div>
                    <LvChip tone="primary">{t.sessionProgress.replace("${reviewed}", String(snapshot.session.reviewed)).replace("${skipped}", String(snapshot.session.skipped))}</LvChip>
                </div>
                <p class="lv-recovery-copy">{t.sessionDescription}</p>
                <button class="b3-button lv-btn-primary" onclick={openReview}>
                    <LvIcon name="cards" size={14} />
                    <span>{t.continueReview}</span>
                </button>
            </section>
        {/if}

        {#if snapshot.aiJobs.length > 0}
            <section class="lv-card2 lv-recovery-section" aria-labelledby="lv-recovery-ai-title">
                <div class="lv-recovery-head">
                    <div><h3 id="lv-recovery-ai-title">{t.aiTitle}</h3><p>{t.aiCount.replace("${count}", String(snapshot.aiJobs.length))}</p></div>
                    <LvChip tone={snapshot.aiJobs.some(job => job.status === "failed" || job.failed > 0) ? "warn" : "primary"}>{t.needsReview}</LvChip>
                </div>
                <ul class="lv-recovery-jobs">
                    {#each snapshot.aiJobs as job (job.id)}
                        <li>
                            <div class="lv-recovery-job-head">
                                <span class="lv-recovery-job-source">{job.source || t.unknownSource}</span>
                                <span class="lv-recovery-job-state">{statusLabel(job.status)}</span>
                            </div>
                            <span class="lv-recovery-job-counts">{t.aiJobCounts.replace("${pending}", String(job.pending)).replace("${failed}", String(job.failed)).replace("${created}", String(job.created))}</span>
                            <p class="lv-recovery-copy">
                                {job.canReview ? t.aiReviewDescription
                                    : job.needsWriteCheck ? t.aiWriteCheckDescription
                                        : t.aiMaterialUnavailable}
                            </p>
                            <button
                                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                aria-label={job.canReview
                                    ? `${t.resumeReview}：${job.source || t.unknownSource}`
                                    : job.needsWriteCheck && job.deckID
                                        ? `${t.openTargetDeck}：${job.source || t.unknownSource}`
                                        : `${t.openAI}：${job.source || t.unknownSource}`}
                                onclick={() => job.canReview
                                    ? openAI(job.id)
                                    : job.needsWriteCheck && job.deckID
                                        ? openDeck(job.deckID)
                                        : openAI()}
                            >
                                <LvIcon name={job.canReview ? "cards" : job.needsWriteCheck && job.deckID ? "book" : "zap"} size={12} />
                                <span>{job.canReview ? t.resumeReview : job.needsWriteCheck && job.deckID ? t.openTargetDeck : t.openAI}</span>
                            </button>
                        </li>
                    {/each}
                </ul>
                <p class="lv-recovery-copy">{t.aiDescription}</p>
            </section>
        {/if}

        {#if snapshot.inboxCount > 0}
            <section class="lv-card2 lv-recovery-section" aria-labelledby="lv-recovery-inbox-title">
                <div class="lv-recovery-head"><div><h3 id="lv-recovery-inbox-title">{t.inboxTitle}</h3><p>{t.inboxCount.replace("${count}", String(snapshot.inboxCount))}</p></div><LvChip>{t.waiting}</LvChip></div>
                <p class="lv-recovery-copy">{t.inboxDescription}</p>
                <button class="b3-button b3-button--outline lv-btn-tool" onclick={openInbox}>
                    <LvIcon name="inbox" size={13} />
                    <span>{t.openInbox}</span>
                </button>
            </section>
        {/if}

        {#if snapshot.suspendedCount > 0}
            <section class="lv-card2 lv-recovery-section" aria-labelledby="lv-recovery-suspended-title">
                <div class="lv-recovery-head"><div><h3 id="lv-recovery-suspended-title">{t.suspendedTitle}</h3><p>{t.suspendedCount.replace("${count}", String(snapshot.suspendedCount))}</p></div><LvChip tone="warn">{t.todayOnly}</LvChip></div>
                <p class="lv-recovery-copy">{t.suspendedDescription}</p>
                <div class="lv-recovery-actions">
                    {#if restoreSuspendedToday}
                        <button type="button" class="b3-button lv-btn-primary lv-btn-tool" disabled={restoringSuspended} aria-busy={restoringSuspended} onclick={handleRestoreSuspended}>
                            <LvIcon name="refresh" size={13} />
                            <span>{restoringSuspended ? (t.restoringSuspendedToday ?? "恢复中…") : (t.restoreSuspendedToday ?? "一键恢复今日暂缓")}</span>
                        </button>
                    {/if}
                    <button type="button" class="b3-button b3-button--outline lv-btn-tool" onclick={openMaintenance}>
                        <LvIcon name="settings" size={13} />
                        <span>{t.openMaintenance}</span>
                    </button>
                </div>
                {#if restoreSuspendedError}
                    <LvError message={restoreSuspendedError} onretry={restoringSuspended ? undefined : handleRestoreSuspended} retryLabel={t.retry} />
                {/if}
            </section>
        {/if}

        <p class="lv-recovery-footnote">{t.noUnknownRating}</p>
    {/if}
</LvPage>
</div>

<style>
    .lv-recovery-loading { display: grid; gap: var(--lv-sp-3); }
    .lv-recovery-section {
        margin-bottom: var(--lv-sp-4);
        padding: calc(var(--lv-space-unit) * 9) calc(var(--lv-space-unit) * 10);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        border-radius: var(--lv-card-radius);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-1.5px);
            border-color: var(--lv-border-strong);
            box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        }
    }
    .lv-recovery-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--lv-sp-3); }
    .lv-recovery-head h3 {
        margin: 0;
        font-size: var(--lv-type-title-size);
        font-weight: var(--lv-fw-heading);
        letter-spacing: -0.02em;
        text-wrap: balance;
    }
    .lv-recovery-head p, .lv-recovery-copy {
        margin: calc(var(--lv-space-unit) * 2 + var(--lv-space-hairline)) 0 0;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-lh-reading, 1.65);
        max-width: 48em;
        text-wrap: pretty;
    }
    .lv-recovery-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-top: var(--lv-sp-3);
    }
    .lv-recovery-section > button,
    .lv-recovery-actions > button {
        min-height: 36px;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-recovery-section > button {
        margin-top: var(--lv-sp-3);
    }
    @media (max-width: 680px), (pointer: coarse) {
        .lv-recovery-actions > button {
            min-height: 44px;
        }
    }
    .lv-recovery-jobs { margin: var(--lv-sp-3) 0 0; padding: 0; list-style: none; }
    .lv-recovery-jobs li {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: calc(var(--lv-space-unit) * 2) var(--lv-sp-3);
        padding: var(--lv-sp-3) 0;
        border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        font-size: var(--lv-type-control-size);
        content-visibility: auto;
        contain-intrinsic-size: 0 110px;
    }
    .lv-recovery-job-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--lv-sp-2); min-width: 0; }
    .lv-recovery-job-source { min-width: 0; overflow-wrap: anywhere; font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-body-size); }
    .lv-recovery-job-state { color: var(--lv-color-brand); font-weight: var(--lv-fw-semibold); }
    .lv-recovery-job-counts, .lv-recovery-jobs li > p, .lv-recovery-jobs li > button { grid-column: 1 / -1; }
    .lv-recovery-job-counts { color: var(--lv-color-text-muted); font-variant-numeric: tabular-nums; }
    .lv-recovery-jobs li > button {
        justify-self: start;
        min-height: 32px;
        border-radius: var(--lv-r-m);
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    :global(.lv-pagehead-actions .b3-button) {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-recovery-footnote {
        margin: var(--lv-sp-4) 0 0;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-reading, 1.6);
        max-width: 48em;
        text-wrap: pretty;
    }
</style>
