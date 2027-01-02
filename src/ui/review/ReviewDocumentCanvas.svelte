<script lang="ts">
    import { onDestroy } from "svelte";
    import { createSiYuanProtyle } from "@/api/siyuan";
    import LvIcon from "../kit/LvIcon.svelte";
    import type { DocReadingResume, DocReviewItem } from "@/core/document-review";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";

    interface Props {
        docItem: DocReviewItem;
        t: any;
        onRate: (rating: 1 | 2 | 3 | 4) => void;
        onSnooze: (days: number) => void;
        onRemove: () => void;
        onClose?: () => void;
        /** WO-09：阅读断点恢复计划（滚动比例 / 块锚点 / PDF 页码） */
        resume?: DocReadingResume | null;
        /** WO-09：滚动进度回传，由宿主写进独立断点文件（绝不写用户 Markdown） */
        onReadingProgress?: (position: { docId: string; kind: "scroll"; scrollRatio: number }) => void;
        /** WO-09：选中正文摘录回调；未注入时回落到生态既有 incremental-extract 事件桥 */
        onExtract?: (payload: { text: string; sourceBlockId?: string; sourceDocId: string; sourceTitle: string }) => void;
    }

    let {
        docItem,
        t,
        onRate = () => {},
        onSnooze = () => {},
        onRemove = () => {},
        onClose = () => {},
        resume = null,
        onReadingProgress = () => {},
        onExtract = undefined,
    }: Props = $props();
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = t;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    let protyleContainer = $state<HTMLElement | null>(null);
    let rootEl = $state<HTMLElement | null>(null);
    let hostEl = $state<HTMLElement | null>(null);
    let protyleInstance: any = null;
    let isProtyleLoaded = $state(false);

    // ---- WO-09 阅读断点：恢复一次、滚动节流回传 ----
    let readingRatio = $state(0);
    let restoredKey = "";
    let pendingRatio = 0;
    let progressDirty = false;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    let restoreTimers: ReturnType<typeof setTimeout>[] = [];

    // ---- WO-09 边读边摘录 ----
    let extractPending = $state(false);
    let extractNotice = $state("");

    function initProtyle(targetDocId: string) {
        if (!targetDocId || !protyleContainer) return;

        // 若已有实例，先销毁
        if (protyleInstance) {
            try {
                protyleInstance.destroy?.();
            } catch {}
            protyleInstance = null;
        }

        const app = (window as any).siyuan?.ws?.app || (window as any).siyuan?.app || (window as any).app;
        if (app) {
            try {
                protyleInstance = createSiYuanProtyle(app, protyleContainer, {
                    blockId: targetDocId,
                    render: {
                        background: false,
                        title: true,
                        gutter: true,
                        scroll: true,
                        breadcrumb: true,
                    },
                    action: ["cb-get-hl"],
                });
                isProtyleLoaded = Boolean(protyleInstance);
            } catch (err) {
                console.warn("[siyuan-lv-cards] 初始化 Protyle 失败，降级展示", err);
                isProtyleLoaded = false;
            }
        } else {
            isProtyleLoaded = false;
        }
    }

    function resumeKey(plan: DocReadingResume | null): string {
        if (!plan) return "";
        return [docItem.docId, plan.kind, plan.scrollRatio, plan.page ?? "", plan.blockId ?? ""].join("|");
    }

    /** 断点恢复：块锚点优先 > 滚动比例；滚动容器不可用时不报错，直接保持开头 */
    function applyResume() {
        const host = hostEl;
        const plan = resume;
        if (!host || !plan) return;
        const key = resumeKey(plan);
        if (!key || restoredKey === key) return;

        if (plan.kind === "block" && plan.blockId) {
            const anchor = protyleContainer?.querySelector(`[data-node-id="${plan.blockId}"]`) as HTMLElement | null;
            if (anchor) {
                try {
                    anchor.scrollIntoView({ block: "start" });
                } catch {
                    host.scrollTop = Math.round(Math.max(0, host.scrollHeight - host.clientHeight) * plan.scrollRatio);
                }
                restoredKey = key;
                readingRatio = plan.scrollRatio;
                return;
            }
        }

        const max = Math.max(0, host.scrollHeight - host.clientHeight);
        if (max > 0 && plan.scrollRatio > 0) {
            host.scrollTop = Math.round(max * plan.scrollRatio);
        }
        readingRatio = plan.scrollRatio;
        restoredKey = key;
    }

    function clearRestoreTimers() {
        for (const timer of restoreTimers) clearTimeout(timer);
        restoreTimers = [];
    }

    // Protyle 正文是异步渲染的：在若干时间点重试恢复，恢复成功后自动不再重复。
    function scheduleResume() {
        clearRestoreTimers();
        restoreTimers.push(
            setTimeout(applyResume, 0),
            setTimeout(applyResume, 150),
            setTimeout(applyResume, 520),
            setTimeout(applyResume, 1200),
        );
    }

    function flushReadingProgress() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        // 既没滚动过、也没有历史断点时不要凭空写入 0，避免把「没读过」写成「读到开头」
        if (!progressDirty && !resume) return;
        onReadingProgress({ docId: docItem.docId, kind: "scroll", scrollRatio: pendingRatio });
    }

    function onHostScroll() {
        const host = hostEl;
        if (!host) return;
        const max = Math.max(0, host.scrollHeight - host.clientHeight);
        pendingRatio = max <= 0 ? 0 : Math.min(1, Math.max(0, host.scrollTop / max));
        progressDirty = true;
        readingRatio = Math.round(pendingRatio * 1000) / 1000;
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            onReadingProgress({ docId: docItem.docId, kind: "scroll", scrollRatio: pendingRatio });
        }, 400);
    }

    function selectionBlockId(): string {
        const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
        const anchor = selection?.anchorNode ?? null;
        const element = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
        const blockEl = element?.closest?.("[data-node-id]") as HTMLElement | null;
        return blockEl?.getAttribute("data-node-id") ?? "";
    }

    /** 选区 → 粗摘录：只进渐进阅读队列（0 到期、0 FSRS），确认后才转标准卡 */
    function extractSelection() {
        if (extractPending) return;
        const text = String(typeof window !== "undefined" ? window.getSelection?.()?.toString() ?? "" : "").trim();
        if (!text) {
            extractNotice = "先在正文里选中要摘录的文字，再点「摘录选中」。";
            return;
        }
        extractPending = true;
        const sourceBlockId = selectionBlockId();
        try {
            if (onExtract) {
                onExtract({
                    text,
                    ...(sourceBlockId ? { sourceBlockId } : {}),
                    sourceDocId: docItem.docId,
                    sourceTitle: docItem.title,
                });
            } else if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
                // 复用既有生态事件桥：宿主按 extract 类型收口，不生成 V2 卡、不占到期。
                window.dispatchEvent(new CustomEvent("lv-cards:incremental-extract", {
                    detail: {
                        text,
                        ...(sourceBlockId ? { sourceBlockId } : {}),
                        sourceDocId: docItem.docId,
                        sourceTitle: docItem.title,
                        requestId: `read:${docItem.docId}:${text.length}:${Date.now()}`,
                    },
                }));
            }
            extractNotice = "已摘录，进入渐进阅读队列（不占到期，确认后才生成复习卡）。";
            try {
                window.getSelection?.()?.removeAllRanges?.();
            } catch {}
        } catch (e) {
            extractNotice = "摘录失败，请重试。";
        } finally {
            extractPending = false;
        }
    }

    $effect(() => {
        if (docItem.docId && protyleContainer) {
            initProtyle(docItem.docId);
        }
    });

    // 文档/断点/Protyle 就绪变化时重新尝试恢复（收集依赖，避免恢复时机丢失）
    $effect(() => {
        void docItem.docId;
        void isProtyleLoaded;
        void hostEl;
        const plan = resume;
        if (!hostEl) return;
        // 徽标先按断点原值展示，滚动期间再由 onHostScroll 实时刷新
        if (plan) {
            readingRatio = plan.scrollRatio;
            if (!progressDirty) pendingRatio = plan.scrollRatio;
        }
        scheduleResume();
        return clearRestoreTimers;
    });

    function handleKeyDown(e: KeyboardEvent) {
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
        if (!shouldHandleWindowShortcut(e, rootEl)) return;

        if (e.key === "1") {
            e.preventDefault();
            onRate(1);
        } else if (e.key === "2") {
            e.preventDefault();
            onRate(2);
        } else if (e.key === "3") {
            e.preventDefault();
            onRate(3);
        } else if (e.key === "4") {
            e.preventDefault();
            onRate(4);
        } else if (e.code === "Space" || e.key === " ") {
            if (protyleContainer) {
                e.preventDefault();
                const scrollEl = protyleContainer.querySelector(".protyle-content") || protyleContainer;
                const scrollDelta = window.innerHeight * 0.7;
                scrollEl.scrollBy({ top: e.shiftKey ? -scrollDelta : scrollDelta, behavior: "smooth" });
            }
        }
    }

    onDestroy(() => {
        clearRestoreTimers();
        // 离开文档前把最后阅读位置交还给宿主（宿主负责写入独立断点文件）
        flushReadingProgress();
        if (protyleInstance) {
            try {
                protyleInstance.destroy?.();
            } catch {}
            protyleInstance = null;
        }
    });
</script>

<svelte:window onkeydown={handleKeyDown} />

<div class="lv-doc-canvas-wrapper" bind:this={rootEl} data-prevent-swipe="true">
    <!-- 玻璃拟态顶部悬浮复习控制台 (Desktop Sticky / Mobile Fixed) -->
    <header class="lv-doc-floating-bar" data-prevent-swipe="true">
        <div class="lv-doc-meta-info">
            <span class="lv-doc-tag">
                <LvIcon name="book" size={13} />
                <span>{t.docReviewBadge ?? "文档温故"}</span>
            </span>
            <span class="lv-doc-title-text" title={docItem.title}>{docItem.title}</span>
            <span class="lv-doc-interval-badge">
                {tx("c1252_cards_0202", "已温故")} {docItem.reps} {tx("c1252_cards_0203", "次 · 当前间隔")} {docItem.intervalDays} {tx("c1252_cards_0173", "天")}
            </span>
            {#if resume && resume.kind !== "pdf-page" && (resume.kind !== "start" || resume.reason === "corrupt")}
                <span class="lv-doc-resume-badge" title="上次阅读断点">
                    <LvIcon name="flag" size={11} />
                    <span>
                        {resume.degraded
                            ? "已回到开头"
                            : `续读 ${Math.round(readingRatio * 100)}%`}
                    </span>
                </span>
            {/if}
        </div>

        <div class="lv-doc-actions-cluster">
            <div class="lv-doc-rate-buttons">
                <button
                    type="button"
                    class="lv-doc-btn is-rate is-again"
                    onclick={() => onRate(1)}
                    title="重读 (1)"
                >
                    <span class="lv-rate-kbd">1</span>
                    <span>{tx("c1252_cards_0204", "重读")}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-rate is-hard"
                    onclick={() => onRate(2)}
                    title="需加强 (2)"
                >
                    <span class="lv-rate-kbd">2</span>
                    <span>{tx("c1252_cards_0205", "需加强")}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-rate is-good"
                    onclick={() => onRate(3)}
                    title="顺畅 (3)"
                >
                    <span class="lv-rate-kbd">3</span>
                    <span>{tx("c1252_cards_0206", "顺畅")}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-rate is-easy"
                    onclick={() => onRate(4)}
                    title="精通 (4)"
                >
                    <span class="lv-rate-kbd">4</span>
                    <span>{tx("c1252_cards_0207", "精通")}</span>
                </button>
            </div>

            <div class="lv-doc-aux-buttons">
                <button
                    type="button"
                    class="lv-doc-btn is-aux is-extract"
                    title="选中正文后摘录：只进渐进阅读队列，不占到期"
                    disabled={extractPending}
                    onclick={extractSelection}
                >
                    <LvIcon name="edit" size={12} />
                    <span>{extractPending ? "摘录中…" : "摘录选中"}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-aux"
                    onclick={() => onSnooze(7)}
                    title={t.docReviewSnooze ?? "延期 7 天"}
                >
                    <LvIcon name="timer" size={12} />
                    <span>{t.docReviewSnooze ?? "延期 7 天"}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-aux is-remove"
                    onclick={onRemove}
                    title={t.menuRemoveDocReview ?? "移出温故"}
                >
                    <LvIcon name="ban" size={12} />
                    <span>{tx("c1252_cards_0164", "移出")}</span>
                </button>
                <button
                    type="button"
                    class="lv-doc-btn is-aux"
                    onclick={onClose}
                    title="返回卡片复习"
                >
                    <LvIcon name="close" size={12} />
                    <span>{tx("c1252_cards_0208", "返回")}</span>
                </button>
            </div>
        </div>
    </header>

    {#if extractNotice}
        <div class="lv-doc-extract-note" role="status" aria-live="polite">{extractNotice}</div>
    {/if}

    <!-- 原生 Protyle 容器长文阅读画布 -->
    <main class="lv-doc-protyle-host" bind:this={hostEl} onscroll={onHostScroll}>
        <div bind:this={protyleContainer} class="lv-doc-protyle-container">
            {#if !isProtyleLoaded}
                <!-- 纯 Node 单测或未初始化 Protyle 时的降级阅读面板 -->
                <div class="lv-doc-fallback-view">
                    <div class="lv-doc-fallback-header">
                        <h2>{docItem.title}</h2>
                        <div class="lv-doc-fallback-path">{docItem.hpath}</div>
                    </div>
                    <div class="lv-doc-fallback-body">
                        <p class="lv-fallback-tip">
                            {tx("c1252_cards_0209", "（整篇文档温故模式：已连接思源原生编辑器；若需修改正文或选中文字按")} <code>==</code> / <code>/qa</code> {tx("c1252_cards_0210", "制卡，可直接在长文内操作）")}
                        </p>
                    </div>
                </div>
            {/if}
        </div>
    </main>
</div>

<style lang="scss">
    .lv-doc-canvas-wrapper {
        position: relative;
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-height: 500px;
        box-sizing: border-box;
        overflow: hidden;
        background: var(--b3-theme-background, var(--lv-color-canvas));
    }

    .lv-doc-floating-bar {
        position: sticky;
        top: 0;
        z-index: var(--lv-z-sticky, 100);
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 8px;
        padding: 10px 20px;
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        background: color-mix(in srgb, var(--b3-theme-background, var(--lv-color-surface)) 88%, transparent);
        border-bottom: 1px solid var(--lv-border);
        box-shadow: var(--lv-shadow-1);
        box-sizing: border-box;
    }

    .lv-doc-meta-info {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
        width: 100%;
        flex: none;
        overflow: hidden;
    }

    .lv-doc-tag {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 12px;
        font-weight: 600;
        color: var(--lv-color-brand);
        background: color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 25%, transparent);
        padding: 3px 10px;
        border-radius: var(--lv-r-tag);
        flex-shrink: 0;
    }

    .lv-doc-title-text {
        font-size: 14px;
        font-weight: 600;
        color: var(--lv-color-text);
        min-width: 0;
        flex: 0 1 auto;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 260px;
    }

    .lv-doc-interval-badge {
        font-size: 12px;
        color: var(--lv-color-text-muted);
        flex-shrink: 0;
        white-space: nowrap;
    }

    /* WO-09 阅读断点徽标：只提示「从哪继续」，不暴露存储键等内部信息 */
    .lv-doc-resume-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
        padding: 2px 8px;
        border-radius: 999px;
        border: 1px solid var(--lv-border);
        background: color-mix(in srgb, var(--lv-color-text-muted) 8%, transparent);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        font-variant-numeric: tabular-nums;
    }

    /* WO-09 摘录回执：轻量状态行，不抢正文视线 */
    .lv-doc-extract-note {
        margin: 0;
        padding: 6px 20px;
        border-bottom: 1px solid var(--lv-border);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: 12px;
        line-height: 1.5;
        text-wrap: pretty;
    }

    .lv-doc-actions-cluster {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px 12px;
        width: 100%;
        flex-shrink: 1;
    }

    .lv-doc-rate-buttons {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
    }

    .lv-doc-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 14px;
        border-radius: 6px;
        border: 1px solid var(--lv-border);
        background: color-mix(in srgb, var(--lv-color-canvas) 90%, transparent);
        color: var(--lv-color-text);
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        touch-action: manipulation;
        transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;

        &:active {
            transform: scale(0.96);
        }

        &.is-again {
            &:hover {
                color: var(--b3-theme-error, var(--lv-color-danger, #ef4444));
                border-color: var(--b3-theme-error, var(--lv-color-danger, #ef4444));
                background: color-mix(in srgb, var(--b3-theme-error, var(--lv-color-danger, #ef4444)) 10%, transparent);
            }
        }

        &.is-hard {
            &:hover {
                color: var(--b3-theme-warning, var(--lv-color-warning, #f59e0b));
                border-color: var(--b3-theme-warning, var(--lv-color-warning, #f59e0b));
                background: color-mix(in srgb, var(--b3-theme-warning, var(--lv-color-warning, #f59e0b)) 10%, transparent);
            }
        }

        &.is-good {
            &:hover {
                color: var(--b3-theme-success, var(--lv-color-success, #10b981));
                border-color: var(--b3-theme-success, var(--lv-color-success, #10b981));
                background: color-mix(in srgb, var(--b3-theme-success, var(--lv-color-success, #10b981)) 10%, transparent);
            }
        }

        &.is-easy {
            &:hover {
                color: var(--b3-theme-primary, var(--lv-color-brand, #3b82f6));
                border-color: var(--b3-theme-primary, var(--lv-color-brand, #3b82f6));
                background: color-mix(in srgb, var(--b3-theme-primary, var(--lv-color-brand, #3b82f6)) 10%, transparent);
            }
        }

        &.is-aux {
            color: var(--lv-color-text-muted, #666);
            font-size: 12px;
            padding: 6px 10px;

            &:hover {
                color: var(--lv-color-brand, var(--b3-theme-primary, #6366f1));
                background: color-mix(in srgb, var(--lv-color-brand, var(--b3-theme-primary, #6366f1)) 8%, transparent);
            }

            &.is-remove:hover {
                color: var(--lv-color-danger, #ef4444);
                background: color-mix(in srgb, var(--lv-color-danger, #ef4444) 10%, transparent);
            }

            /* 摘录是正向动作：悬停用品牌色，与破坏性的「移出」区分开 */
            &.is-extract {
                color: var(--lv-color-brand, var(--b3-theme-primary, #6366f1));
                border-color: color-mix(in srgb, var(--lv-color-brand, var(--b3-theme-primary, #6366f1)) 35%, transparent);
            }

            &:disabled {
                cursor: not-allowed;
                opacity: 0.6;
            }
        }
    }

    .lv-rate-kbd {
        display: inline-block;
        padding: 1px 5px;
        font-size: var(--lv-type-caption-size);
        font-family: var(--b3-font-family-code, monospace);
        font-weight: 700;
        border-radius: 3px;
        background: color-mix(in srgb, var(--lv-color-canvas, #fff) 80%, rgba(0,0,0,0.06));
        border: 1px solid var(--lv-border, rgba(0, 0, 0, 0.15));
    }

    .lv-doc-aux-buttons {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        border-left: 1px solid var(--lv-border, rgba(0, 0, 0, 0.1));
        padding-left: 10px;
    }

    .lv-doc-protyle-host {
        flex: 1;
        width: 100%;
        overflow-y: auto;
        display: flex;
        justify-content: center;
        box-sizing: border-box;
    }

    .lv-doc-protyle-container {
        width: 100%;
        max-width: 920px;
        min-height: 100%;
        box-sizing: border-box;
        padding: 16px 24px 80px;
    }

    .lv-doc-fallback-view {
        padding: 24px;
        max-width: 800px;
        margin: 40px auto;
        border: 1px solid var(--lv-border, rgba(0, 0, 0, 0.1));
        border-radius: 8px;
        background: color-mix(in srgb, var(--lv-color-canvas, #fff) 95%, transparent);
    }

    .lv-doc-fallback-header h2 {
        margin: 0 0 8px;
        font-size: 1.4rem;
    }

    .lv-doc-fallback-path {
        color: var(--lv-color-text-muted, #777);
        font-size: 13px;
        margin-bottom: 20px;
    }

    .lv-fallback-tip {
        line-height: 1.6;
        color: var(--lv-color-text-muted, #666);
    }

    @media (max-width: 768px) {
        .lv-doc-floating-bar {
            position: fixed;
            top: auto;
            bottom: 0;
            left: 0;
            right: 0;
            /* Q-01：浮层令牌 960，低于模态 1300 与确认框 1350 */
            z-index: var(--lv-z-float, 960);
            padding: 10px 12px calc(10px + env(safe-area-inset-bottom));
            flex-direction: column;
            gap: 8px;
            box-shadow: 0 -4px 16px color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        }

        .lv-doc-meta-info {
            width: 100%;
            justify-content: flex-start;
            flex-wrap: wrap;
            row-gap: 4px;
        }

        .lv-doc-title-text {
            flex: 1 1 90px;
            min-width: 90px;
            max-width: 100%;
        }

        .lv-doc-actions-cluster {
            width: 100%;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 6px;
        }

        .lv-doc-rate-buttons {
            flex: 1 1 100%;
            flex-wrap: wrap;
            min-width: 0;
            justify-content: space-between;
        }

        .lv-doc-aux-buttons {
            width: 100%;
            border-left: none;
            padding-left: 0;
            justify-content: flex-end;
            flex-wrap: wrap;
        }

        .lv-doc-btn {
            min-height: 44px;
            padding: 8px 10px;
        }

        .lv-doc-protyle-container {
            max-width: 100%;
            padding: 12px 10px 140px;
        }
    }
</style>
