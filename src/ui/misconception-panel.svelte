<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { resolvePortalRoot, safeCopyText } from "@/libs/core/lv-window-bus";
    import { onMount } from "svelte";
    import LvSection from "./kit/LvSection.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import type { MisconceptionCluster } from "../core/misconception-cluster";
    import { exportMisconceptionReportMarkdown } from "../core/misconception-cluster";
    import { ERROR_REASONS, type ErrorReason } from "../core/error-reasons";
    import {
        CAMP_DEFAULT_BATCH_SIZE,
        buildCampFromClusters,
        campStats,
        createLocalStorageCampStore,
        deleteCampEntries,
        emptyCamp,
        filterCamp,
        loadCamp,
        planCampTrainingBatches,
        removeCampEntries,
        saveCamp,
        type CampEntry,
        type CampState,
        type CampStore,
    } from "../core/misconception-camp";
    import { openNativeV2ReviewTab } from "../api/v2-adapter";
    import { showMessage } from "@/libs/notice";

    let {
        clusters = [],
        i18n = {},
        onOpenCard,
        onCreateCounterExample,
        onExportReport,
        onTrainCampCards,
    }: {
        clusters?: MisconceptionCluster[];
        i18n?: Record<string, any>;
        onOpenCard?: (cardId: string) => void;
        onCreateCounterExample?: (conceptA: string, conceptB?: string) => void;
        onExportReport?: (markdown: string) => void;
        /** WO-12 ③ 工作台按错题营批次复习（未接线时退回 3.9 原生复习窗） */
        onTrainCampCards?: (cardIDs: string[], batchIndex: number) => void | Promise<void>;
    } = $props();

    const t = $derived(i18n.misconceptionCluster ?? {});
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    function severityTone(sev: string): "error" | "warn" | "primary" | "default" {
        if (sev === "critical") return "error";
        if (sev === "high") return "warn";
        if (sev === "medium") return "primary";
        return "default";
    }

    function severityLabel(sev: string): string {
        return t.severity?.[sev] ?? sev;
    }

    function downloadMarkdownFallback(md: string) {
        try {
            const portalRoot = resolvePortalRoot(typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null);
            const ownerDoc = portalRoot.ownerDocument ?? document;
            const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const a = ownerDoc.createElement("a");
            a.href = url;
            a.download = "misconception-report.md";
            portalRoot.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            showMessage(t.downloaded ?? tx("c1252_cards_0240", "剪贴板不可用，已下载误解报告 (.md)"), 2400, "info");
        } catch (err) {
            showMessage((t.exportFailed ?? tx("c1252_cards_0241", "导出误解报告失败：")) + (sanitizeLvUserError(err)), 3000, "error");
        }
    }

    function exportMarkdown() {
        const md = exportMisconceptionReportMarkdown(clusters, t.title ?? "误解复盘报告");
        if (onExportReport) {
            onExportReport(md);
            return;
        }
        void safeCopyText(md, typeof document !== "undefined" ? document : null).then((ok) => {
            if (ok) showMessage(t.copied ?? tx("c1252_cards_0242", "报告已复制到剪贴板"), 2000, "info");
            else downloadMarkdownFallback(md);
        });
    }

    // -----------------------------------------------------------------------
    // WO-12 ③ 持久错题训练营：跨会话台账（独立存储键，不碰 revlog/FSRS）
    // -----------------------------------------------------------------------
    let campStore = $state<CampStore | null>(null);
    let campState = $state<CampState>(emptyCamp());
    let campReady = $state(false);
    let campError = $state("");
    let campInfo = $state("");
    let campReason = $state<ErrorReason | "">("");
    let campMinCount = $state(1);
    let campQuery = $state("");
    let campIncludeRemoved = $state(false);
    let campBatchSize = $state(CAMP_DEFAULT_BATCH_SIZE);
    let campBusy = $state(false);

    const campEntries = $derived(filterCamp(campState, {
        reasons: campReason ? [campReason] : [],
        minCount: campMinCount,
        query: campQuery,
        includeRemoved: campIncludeRemoved,
    }, Date.now()));
    const campBatches = $derived(planCampTrainingBatches(campEntries, { batchSize: campBatchSize, order: "count-desc" }));
    const campSummary = $derived(campStats(campState));

    function reasonLabel(reason: string): string {
        return i18n.review?.ko?.errReasons?.[reason] ?? reason;
    }

    onMount(() => {
        void (async () => {
            campStore = createLocalStorageCampStore();
            if (!campStore) {
                campError = "本机无法持久化错题营（存储不可用），本轮记录只在页内有效";
                campReady = true;
                return;
            }
            try {
                const loaded = await loadCamp(campStore, Date.now());
                campState = loaded.state;
                if (loaded.issues.length > 0) campError = loaded.issues.join("；");
            } catch (e) {
                campError = sanitizeLvUserError(e);
            } finally {
                campReady = true;
            }
        })();
    });

    async function persistCamp(next: CampState, message?: string) {
        campState = next;
        campError = "";
        if (!campStore) {
            if (message) campInfo = message;
            return;
        }
        try {
            campState = await saveCamp(campStore, next);
            if (message) campInfo = message;
        } catch (e) {
            campError = `错题营写盘失败：${sanitizeLvUserError(e)}`;
        }
    }

    /** 把当前误解簇并入跨会话台账（只增不减，已有累计次数保留） */
    async function syncClustersToCamp() {
        if (clusters.length === 0) {
            campInfo = "当前没有误解簇可同步";
            return;
        }
        await persistCamp(
            buildCampFromClusters(clusters, campState, Date.now()),
            `已把 ${clusters.length} 个误解簇并入训练营（累计次数只增不减，跨会话保留）`,
        );
    }

    async function trainBatch(batch: CampEntry[], batchIndex: number) {
        if (campBusy) return;
        campBusy = true;
        campError = "";
        try {
            const cardIDs = batch.map((entry) => entry.cardID);
            if (onTrainCampCards) {
                await onTrainCampCards(cardIDs, batchIndex);
                campInfo = `已把第 ${batchIndex + 1} 批（${cardIDs.length} 张）交给工作台复习`;
            } else if (openNativeV2ReviewTab({ cardIDs })) {
                campInfo = `已按第 ${batchIndex + 1} 批（${cardIDs.length} 张）打开 3.9 原生复习（排期仍由内核独立管理）`;
            } else {
                campError = "打开原生复习窗失败：需要 SiYuan 3.9 原生闪卡（V2）";
            }
        } catch (e) {
            campError = sanitizeLvUserError(e);
        } finally {
            campBusy = false;
        }
    }

    async function removeFromCamp(cardID: string) {
        await persistCamp(removeCampEntries(campState, [cardID], Date.now()), "已移出该卡；它再次答错会自动回到训练营");
    }

    async function clearCamp() {
        if (campSummary.cards === 0) return;
        await persistCamp(deleteCampEntries(campState, campState.entries.map((entry) => entry.cardID), Date.now()), "训练营台账已清空（不影响 revlog 与调度）");
    }
</script>

<div class="lv-misconception-panel" data-testid="misconception-panel">
    <LvSection
        title={t.title ?? "误解簇地图"}
        sub={t.subtitle ?? "按错误原因与混淆概念聚类"}
    >
        {#snippet actions()}
            {#if clusters.length > 0}
                <button
                    type="button"
                    class="b3-button b3-button--text"
                    onclick={exportMarkdown}
                    data-testid="export-misconception-btn"
                >
                    {i18n.export ?? "导出报告"}
                </button>
            {/if}
        {/snippet}

        {#if clusters.length === 0}
            <LvEmpty
                text={i18n.noData ?? "暂无误解聚类数据"}
            />
        {:else}
            <div class="lv-cluster-list">
                {#each clusters as cluster (cluster.id)}
                    <div class="lv-cluster-card" data-testid={`cluster-${cluster.id}`}>
                        <div class="lv-cluster-header">
                            <div class="lv-cluster-title">
                                <span class="lv-cluster-name">
                                    {#if cluster.clusterType === "confusion-pair"}
                                        {cluster.concepts.join(" ⚡ ")}
                                    {:else if cluster.concepts.length > 0}
                                        {cluster.concepts.join(", ")}
                                    {:else}
                                        {cluster.primaryReason}
                                    {/if}
                                </span>
                                <LvChip tone={severityTone(cluster.severity)}>
                                    {severityLabel(cluster.severity)}
                                </LvChip>
                            </div>
                            <span class="lv-cluster-count">
                                {(i18n.occurrences ?? "发生 ${n} 次").replace("${n}", String(cluster.totalOccurrences))}
                            </span>
                        </div>

                        <!-- 介入建议卡片群 -->
                        <div class="lv-interventions">
                            <!-- 1. 概念对比辨析 -->
                            {#if cluster.interventions.comparisonTable}
                                {@const comp = cluster.interventions.comparisonTable}
                                <div class="lv-advice-block lv-advice-block--compare">
                                    <div class="lv-advice-header">
                                        <span class="lv-advice-tag"><LvIcon name="swap" size={13} /> <span>{t.advice?.buildComparisonTable ?? "对比辨析"}</span></span>
                                        {#if comp.conceptA && comp.conceptB}
                                            <button
                                                type="button"
                                                class="b3-button b3-button--text b3-button--cancel"
                                                title={i18n.createComparisonCard ?? "做辨析卡"}
                                                aria-label={i18n.createComparisonCard ?? "做辨析卡"}
                                                data-testid="create-compare-card-btn"
                                                onclick={() => onCreateCounterExample?.(comp.conceptA, comp.conceptB)}
                                            >
                                                {i18n.createComparisonCard ?? "做辨析卡"}
                                            </button>
                                        {/if}
                                    </div>
                                    <div class="lv-advice-desc">
                                        {comp.conceptA} {tx("c1252_cards_0142", "与")} {comp.conceptB}{tx("c1252_cards_0143", "：建议对比")} {comp.dimensions.map(d => t.dimensions?.[d] ?? d).join("、")}
                                    </div>
                                </div>
                            {/if}

                            <!-- 2. 反例与边界测试 -->
                            {#if cluster.interventions.counterExample}
                                {@const ce = cluster.interventions.counterExample}
                                <div class="lv-advice-block lv-advice-block--counter">
                                    <div class="lv-advice-header">
                                        <span class="lv-advice-tag"><LvIcon name="target" size={13} /> <span>{t.advice?.createCounterExample ?? "反例辨析"}</span></span>
                                        <button
                                            type="button"
                                            class="b3-button b3-button--text b3-button--cancel"
                                            title={i18n.createCard ?? "出反例题"}
                                            aria-label={i18n.createCard ?? "出反例题"}
                                            onclick={() => onCreateCounterExample?.(ce.targetConcepts[0], ce.targetConcepts[1])}
                                        >
                                            {i18n.createCard ?? "出反例题"}
                                        </button>
                                    </div>
                                    <div class="lv-advice-desc">
                                        {tx("c1252_cards_0144", "测试场景：")}{t.scenario?.[ce.boundaryScenario.split('.').pop() ?? ''] ?? ce.boundaryScenario}
                                    </div>
                                </div>
                            {/if}

                            <!-- 3. 来源拆卡与修订建议 -->
                            {#if cluster.interventions.sourceRevision}
                                {@const rev = cluster.interventions.sourceRevision}
                                <div class="lv-advice-block lv-advice-block--revision">
                                    <div class="lv-advice-header">
                                        <span class="lv-advice-tag"><LvIcon name="edit" size={13} /> <span>{rev.splitRecommended ? (t.advice?.splitCardAndAddDistinction ?? "拆分卡片") : (t.advice?.enrichSourceSummary ?? "扩充笔记")}</span></span>
                                        {#if rev.affectedCards.length > 0}
                                            <button
                                                type="button"
                                                class="b3-button b3-button--text b3-button--cancel"
                                                title={i18n.openCard ?? "查看卡片"}
                                                aria-label={i18n.openCard ?? "查看卡片"}
                                                onclick={() => onOpenCard?.(rev.affectedCards[0])}
                                            >
                                                {i18n.openCard ?? "查看卡片"}
                                            </button>
                                        {/if}
                                    </div>
                                    <div class="lv-advice-desc">
                                        {rev.splitRecommended ? "复合概念题干过重，建议拆解为原子单选或问答" : "建议在来源笔记补充概念区别小结"}
                                    </div>
                                </div>
                            {/if}
                        </div>
                    </div>
                {/each}
            </div>
        {/if}
    </LvSection>

    <LvSection
        title="持久错题训练营"
        sub="跨会话保存的错题台账：按卡 / 错误类型 / 次数筛选，分批训练，随时移出"
    >
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--text"
                disabled={clusters.length === 0}
                title={clusters.length === 0 ? "当前没有误解簇可同步" : "把当前误解簇并入跨会话台账"}
                onclick={syncClustersToCamp}
            >
                {tx("c1252_cards_0145", "同步误解簇")}
            </button>
            {#if campSummary.cards > 0}
                <button type="button" class="b3-button b3-button--text" onclick={clearCamp}>{tx("c1252_cards_0146", "清空")}</button>
            {/if}
        {/snippet}

        {#if !campReady}
            <div class="lv-camp-note ft__smaller">{tx("c1252_cards_0147", "正在读取本机错题台账…")}</div>
        {:else}
            <div class="lv-camp-summary">
                <LvChip tone="default">{tx("c1252_cards_0148", "营内")} {campSummary.cards} {tx("c1252_cards_0012", "张")}</LvChip>
                <LvChip tone="primary">{tx("c1252_cards_0149", "累计错题")} {campSummary.totalErrors} {tx("c1252_cards_0150", "次")}</LvChip>
                {#if campSummary.removed > 0}<LvChip tone="warn">{tx("c1252_cards_0151", "已移出")} {campSummary.removed} {tx("c1252_cards_0012", "张")}</LvChip>{/if}
                <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0152", "独立台账：不写 revlog、不改 FSRS 排期、不改笔记")}</span>
            </div>

            <div class="lv-camp-filters">
                <select
                    class="b3-select lv-camp-select"
                    aria-label="按错误类型筛选"
                    value={campReason}
                    onchange={(event) => (campReason = (event.currentTarget as HTMLSelectElement).value as ErrorReason | "")}
                >
                    <option value="">{tx("c1252_cards_0153", "全部错误类型")}</option>
                    {#each ERROR_REASONS as reason (reason)}
                        <option value={reason}>{reasonLabel(reason)}</option>
                    {/each}
                </select>
                <select
                    class="b3-select lv-camp-select"
                    aria-label="最少错题次数"
                    value={String(campMinCount)}
                    onchange={(event) => (campMinCount = Number((event.currentTarget as HTMLSelectElement).value) || 1)}
                >
                    {#each [1, 2, 3, 5] as count (count)}
                        <option value={String(count)}>≥ {count} {tx("c1252_cards_0150", "次")}</option>
                    {/each}
                </select>
                <select
                    class="b3-select lv-camp-select"
                    aria-label="每批训练张数"
                    value={String(campBatchSize)}
                    onchange={(event) => (campBatchSize = Number((event.currentTarget as HTMLSelectElement).value) || CAMP_DEFAULT_BATCH_SIZE)}
                >
                    {#each [5, 10, 20] as size (size)}
                        <option value={String(size)}>{tx("c1252_cards_0154", "每批")} {size} {tx("c1252_cards_0012", "张")}</option>
                    {/each}
                </select>
                <input
                    class="b3-text-field lv-camp-search"
                    type="search"
                    bind:value={campQuery}
                    placeholder="搜索标题 / 卡片 ID"
                    aria-label="搜索错题卡"
                />
                <label class="lv-camp-check">
                    <input type="checkbox" bind:checked={campIncludeRemoved} />
                    {tx("c1252_cards_0155", "含已移出")}
                </label>
            </div>

            {#if campError}<div class="lv-camp-error" role="alert">{campError}</div>{/if}
            {#if campInfo}<div class="lv-camp-info" role="status">{campInfo}</div>{/if}

            {#if campEntries.length === 0}
                <LvEmpty text="训练营还是空的：点「同步误解簇」，或答错后在复习页标注错误原因，就会跨会话累积" />
            {:else}
                <div class="lv-camp-batches">
                    {#each campBatches.slice(0, 4) as batch, index (index)}
                        <button
                            type="button"
                            class="lv-camp-batch"
                            disabled={campBusy}
                            onclick={() => trainBatch(batch, index)}
                        >
                            <span class="lv-camp-batch-title">{tx("c1252_cards_0156", "第")} {index + 1} {tx("c1252_cards_0157", "批")}</span>
                            <span class="ft__smaller">
                                {batch.length} {tx("c1252_cards_0158", "张 ·")} {batch.slice(0, 3).map((entry) => entry.title ?? entry.cardID).join("、")}{batch.length > 3 ? "…" : ""}
                            </span>
                        </button>
                    {/each}
                    {#if campBatches.length > 4}
                        <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0159", "…共")} {campBatches.length} {tx("c1252_cards_0160", "批（按批训练，避免一次刷爆）")}</span>
                    {/if}
                </div>

                <ul class="lv-camp-list">
                    {#each campEntries.slice(0, 20) as entry (entry.cardID)}
                        <li class="lv-camp-item">
                            <div class="lv-camp-item-main">
                                <span class="lv-camp-title">{entry.title ?? entry.cardID}</span>
                                <span class="ft__smaller ft__on-surface lv-camp-meta">
                                    {entry.totalCount} {tx("c1252_cards_0161", "次 ·")}
                                    {ERROR_REASONS.filter((reason) => (entry.reasons[reason] ?? 0) > 0)
                                        .map((reason) => `${reasonLabel(reason)} ${entry.reasons[reason]}`)
                                        .join(" / ") || "未标注原因"}
                                    {tx("c1252_cards_0162", "· 最近")} {entry.lastDate || "—"}
                                </span>
                            </div>
                            <div class="lv-camp-item-actions">
                                {#if entry.removedAt}<LvChip tone="warn">{tx("c1252_cards_0151", "已移出")}</LvChip>{/if}
                                {#if onOpenCard}
                                    <button type="button" class="b3-button b3-button--text" onclick={() => onOpenCard?.(entry.cardID)}>{tx("c1252_cards_0163", "查看")}</button>
                                {/if}
                                {#if !entry.removedAt}
                                    <button type="button" class="b3-button b3-button--text" onclick={() => removeFromCamp(entry.cardID)}>{tx("c1252_cards_0164", "移出")}</button>
                                {/if}
                            </div>
                        </li>
                    {/each}
                    {#if campEntries.length > 20}
                        <li class="ft__smaller ft__on-surface">{tx("c1252_cards_0034", "…另有")} {campEntries.length - 20} {tx("c1252_cards_0165", "张，先用筛选缩小范围")}</li>
                    {/if}
                </ul>
            {/if}
        {/if}
    </LvSection>
</div>

<style>
    .lv-misconception-panel .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-cluster-list {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
    }
    .lv-cluster-card {
        padding: var(--lv-sp-4);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        box-shadow: var(--lv-shadow-card), var(--lv-inset-shine);
        content-visibility: auto;
        contain-intrinsic-size: 0 120px;
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);
    }
    .lv-cluster-card:hover {
        border-color: var(--lv-border-strong);
        box-shadow: var(--lv-shadow-card-hover), var(--lv-inset-shine);
    }
    .lv-cluster-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: var(--lv-sp-3);
    }
    .lv-cluster-title {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
    }
    .lv-cluster-name {
        font-weight: var(--lv-fw-semibold);
        font-size: var(--lv-type-label-size);
        color: var(--lv-color-text);
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 3);
        text-wrap: balance;
    }
    .lv-cluster-count {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-interventions {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: var(--lv-sp-3);
        margin-top: var(--lv-sp-3);
    }
    .lv-advice-block {
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        background: color-mix(in srgb, var(--lv-color-canvas) 60%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        transition: transform var(--lv-dur-1) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);
    }
    .lv-advice-block:hover {
        transform: translateY(-1px);
        border-color: var(--lv-primary-border);
        box-shadow: var(--lv-shadow-1);
    }
    .lv-advice-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: var(--lv-sp-2);
    }
    .lv-advice-tag {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-1);
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-emphasis);
        color: var(--lv-color-text);
    }
    .lv-advice-desc {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        line-height: var(--lv-lh-relaxed);
        text-wrap: pretty;
        max-width: 48em;
    }
    .lv-camp-note { color: var(--lv-color-text-muted); }
    .lv-camp-summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-camp-filters {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
        gap: var(--lv-sp-2);
        align-items: center;
        margin-bottom: var(--lv-sp-2);
    }
    .lv-camp-select { width: 100%; min-width: 0; }
    .lv-camp-search { width: 100%; min-width: 0; }
    .lv-camp-check {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-1);
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        white-space: nowrap;
    }
    .lv-camp-error {
        margin-bottom: var(--lv-sp-2);
        color: var(--lv-color-danger);
        font-size: var(--lv-type-meta-size);
        overflow-wrap: anywhere;
    }
    .lv-camp-info {
        margin-bottom: var(--lv-sp-2);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-meta-size);
        overflow-wrap: anywhere;
    }
    .lv-camp-batches {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-camp-batch {
        display: inline-flex;
        flex-direction: column;
        align-items: flex-start;
        gap: var(--lv-space-hairline, 1px);
        max-width: 100%;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        cursor: pointer;
        text-align: left;
        transition: border-color var(--lv-dur-1) var(--lv-ease),
            background var(--lv-dur-1) var(--lv-ease);

        &:hover {
            border-color: var(--lv-primary-border);
            background: var(--lv-primary-soft);
        }

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }

        &:disabled {
            opacity: 0.6;
            cursor: default;
        }
    }
    .lv-camp-batch-title {
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-emphasis);
    }
    .lv-camp-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
    }
    .lv-camp-item {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        content-visibility: auto;
        contain-intrinsic-size: 0 44px;
    }
    .lv-camp-item-main {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-hairline, 1px);
        min-width: 0;
        flex: 1 1 14em;
    }
    .lv-camp-title {
        font-size: var(--lv-type-label-size);
        font-weight: var(--lv-fw-medium, 500);
        color: var(--lv-color-text);
        overflow-wrap: anywhere;
    }
    .lv-camp-meta { overflow-wrap: anywhere; }
    .lv-camp-item-actions {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-1);
        flex: 0 0 auto;
    }
    @media (max-width: 480px) {
        .lv-camp-filters { grid-template-columns: 1fr 1fr; }
        .lv-camp-item { align-items: flex-start; }
        .lv-camp-item-actions { width: 100%; justify-content: flex-end; }
    }
</style>
