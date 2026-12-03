<script lang="ts">
    import LvSection from "./kit/LvSection.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import type { MisconceptionCluster } from "../core/misconception-cluster";
    import { exportMisconceptionReportMarkdown } from "../core/misconception-cluster";
    import { showMessage } from "@/libs/notice";

    let {
        clusters = [],
        i18n = {},
        onOpenCard,
        onCreateCounterExample,
        onExportReport,
    }: {
        clusters?: MisconceptionCluster[];
        i18n?: Record<string, any>;
        onOpenCard?: (cardId: string) => void;
        onCreateCounterExample?: (conceptA: string, conceptB?: string) => void;
        onExportReport?: (markdown: string) => void;
    } = $props();

    const t = $derived(i18n.misconceptionCluster ?? {});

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
            const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "misconception-report.md";
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            showMessage(t.downloaded ?? "剪贴板不可用，已下载误解报告 (.md)", 2400, "info");
        } catch (err) {
            showMessage((t.exportFailed ?? "导出误解报告失败：") + (err instanceof Error ? err.message : String(err)), 3000, "error");
        }
    }

    function exportMarkdown() {
        const md = exportMisconceptionReportMarkdown(clusters, t.title ?? "误解复盘报告");
        if (onExportReport) {
            onExportReport(md);
            return;
        }
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(md).then(
                () => showMessage(t.copied ?? "报告已复制到剪贴板", 2000, "info"),
                () => downloadMarkdownFallback(md),
            );
        } else {
            downloadMarkdownFallback(md);
        }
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
                                        {comp.conceptA} 与 {comp.conceptB}：建议对比 {comp.dimensions.map(d => t.dimensions?.[d] ?? d).join("、")}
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
                                        测试场景：{t.scenario?.[ce.boundaryScenario.split('.').pop() ?? ''] ?? ce.boundaryScenario}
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
</style>
