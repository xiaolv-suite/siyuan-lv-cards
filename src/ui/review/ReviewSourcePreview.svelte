<script lang="ts">
    /**
     * 复习页来源文档临时预览（独立组件，暂不接入 review.svelte）。
     *
     * 契约：
     * - open 时用只读 Protyle 渲染 blockId 所在文档；桌面右侧 560px 抽屉，移动端约 72dvh 底部 sheet。
     * - 遮罩 / Esc / 关闭只触发 onClose，不翻面、不评分、不导航；焦点进入面板，关闭后由 focus-trap 归还触发元素。
     * - 预览内链接/引用点击被捕获并阻止默认导航；唯一外跳出口是「在思源中打开」回调。
     * - onIsolationChange 把 open 状态交给宿主，宿主可用它 gate review 的 click / touch / keydown（双保险）。
     */
    import { onDestroy } from "svelte";
    import { createSiYuanProtyle } from "@/api/siyuan";
    import { trapFocus } from "@/libs/focus-trap";
    import LvIcon from "@/ui/kit/LvIcon.svelte";

    interface Props {
        open?: boolean;
        /** 要预览的块（文档根块或标题块），Protyle 会高亮该块 */
        blockId?: string;
        /** 文档标题，仅用于头部展示 */
        title?: string;
        /** 完整 hPath，仅用于头部展示 */
        hPath?: string;
        /** 思源 App；缺省时回退 window.siyuan 全局 */
        app?: unknown;
        /** 插件 i18n；缺省时使用内联中文兜底 */
        t?: any;
        /** 宿主明确传入移动端；未传时由 CSS 媒体查询兜底为底部 sheet */
        isMobile?: boolean;
        /**
         * 关闭 / 遮罩 / Esc 后显式回焦的触发元素。
         * 面包屑可能是不可聚焦 span，接入时传可聚焦按钮或返回它们的函数；缺省时由 focus-trap 归还打开前焦点。
         */
        returnFocus?: HTMLElement | (() => HTMLElement | null) | null;
        /** returnFocus 的语义别名，便于宿主沿用 trigger 命名。 */
        trigger?: HTMLElement | (() => HTMLElement | null) | null;
        onClose?: () => void;
        /** 唯一显式导航出口；由宿主决定 openTab / openMobileFile */
        onOpenInSource?: (blockId: string) => void;
        /** true 表示预览占用前台，review 的 click/touch/keydown 应提前 return */
        onIsolationChange?: (isolated: boolean) => void;
    }

    let {
        open = false,
        blockId = "",
        title = "",
        hPath = "",
        app = null,
        t = null,
        isMobile = false,
        returnFocus = null,
        trigger = null,
        onClose = () => {},
        onOpenInSource,
        onIsolationChange,
    }: Props = $props();

    const uid = $props.id();
    const titleId = `${uid}-title`;

    let panelEl = $state<HTMLElement | null>(null);
    let bodyEl = $state<HTMLElement | null>(null);
    let protyleHostEl = $state<HTMLElement | null>(null);
    let protyleInstance: any = null;
    let loadState = $state<"idle" | "loading" | "ready" | "unavailable">("idle");

    const displayPath = $derived(
        String(hPath ?? "").replace(/^\//, "").split("/").filter(Boolean).join(" / "),
    );

    const copy = $derived({
        title: t?.review?.sourcePreviewTitle ?? "来源文档",
        openInSiYuan: t?.review?.sourcePreviewOpenInSiYuan ?? "在思源中打开",
        close: t?.review?.sourcePreviewClose ?? "关闭预览",
        readonly: t?.review?.sourcePreviewReadonly ?? "只读预览 · 不会修改文档",
        esc: t?.review?.sourcePreviewEsc ?? "Esc 关闭",
        tapMask: t?.review?.sourcePreviewTapMask ?? "点遮罩或关闭",
        loading: t?.review?.sourcePreviewLoading ?? "正在加载文档预览…",
        unavailable: t?.review?.sourcePreviewUnavailable ?? "当前环境无法加载文档预览",
        noPath: t?.review?.sourcePreviewNoPath ?? "来源路径未知",
    });

    function resolveApp(): unknown {
        return app
            ?? (globalThis as any).siyuan?.ws?.app
            ?? (globalThis as any).siyuan?.app
            ?? (globalThis as any).app
            ?? null;
    }

    function destroyProtyle(): void {
        if (!protyleInstance) return;
        try {
            protyleInstance.destroy?.();
        } catch { /* 实例销毁旁路 */ }
        protyleInstance = null;
    }

    function resolveReturnFocus(): HTMLElement | null {
        const target = returnFocus ?? trigger;
        if (typeof target === "function") {
            try {
                return target() ?? null;
            } catch {
                return null;
            }
        }
        return target instanceof HTMLElement ? target : null;
    }

    function focusReturnTarget(): void {
        const el = resolveReturnFocus();
        if (!el || !el.isConnected) return;
        try {
            el.focus({ preventScroll: true });
        } catch { /* 回焦旁路 */ }
    }

    function isPreviewLink(target: EventTarget | null): boolean {
        const el = target instanceof Element ? target : null;
        if (!el) return false;
        return Boolean(el.closest('a[href], [data-type="a"], [data-type="block-ref"]'));
    }

    function guardPreviewNavigation(e: Event): void {
        if (!isPreviewLink(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
    }

    function isolateReviewEvent(e: Event): void {
        e.stopPropagation();
    }

    /** 供宿主或外层组件查询的隔离状态。 */
    export function isIsolationActive(): boolean {
        return open;
    }

    $effect(() => {
        if (!open) return;
        onIsolationChange?.(true);
        return () => onIsolationChange?.(false);
    });

    $effect(() => {
        const el = panelEl;
        if (!open || !el) return;
        const trap = trapFocus(el, {
            onEscape: () => onClose(),
            surfaceId: `lv-source-preview-${uid}`,
            surfaceType: "dialog",
            // 初始焦点落在关闭按钮：键盘用户 Tab 前就能看到可见焦点环；缺省再退回面板。
            initialFocus: () => el.querySelector<HTMLElement>(".lv-source-preview-close") ?? el,
        });
        return () => {
            trap.release();
            focusReturnTarget();
        };
    });

    $effect(() => {
        const host = protyleHostEl;
        const target = String(blockId ?? "").trim();
        if (!open || !host || !target) {
            loadState = "idle";
            return;
        }

        destroyProtyle();
        loadState = "loading";
        const siyuanApp = resolveApp();
        if (!siyuanApp) {
            loadState = "unavailable";
            return;
        }

        try {
            protyleInstance = createSiYuanProtyle(siyuanApp, host, {
                blockId: target,
                mode: "preview",
                lite: true,
                action: ["cb-get-hl"],
                render: {
                    background: false,
                    title: true,
                    gutter: false,
                    scroll: true,
                    breadcrumb: false,
                    breadcrumbDocName: false,
                },
            });
            loadState = protyleInstance ? "ready" : "unavailable";
        } catch (e) {
            console.warn("[siyuan-lv-cards] 来源文档预览 Protyle 初始化失败", e);
            loadState = "unavailable";
        }

        return () => {
            destroyProtyle();
        };
    });

    $effect(() => {
        const el = bodyEl;
        if (!open || !el) return;
        el.addEventListener("click", guardPreviewNavigation, true);
        el.addEventListener("auxclick", guardPreviewNavigation, true);
        return () => {
            el.removeEventListener("click", guardPreviewNavigation, true);
            el.removeEventListener("auxclick", guardPreviewNavigation, true);
        };
    });

    onDestroy(() => {
        destroyProtyle();
    });
</script>

{#if open}
    <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
    <div
        class="lv-source-preview-layer"
        class:is-mobile={isMobile}
        role="presentation"
        data-testid="review-source-preview-layer"
        onclick={isolateReviewEvent}
        onkeydown={isolateReviewEvent}
        onpointerdown={isolateReviewEvent}
        ontouchstart={isolateReviewEvent}
        ontouchmove={isolateReviewEvent}
        ontouchend={isolateReviewEvent}
    >
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div
            class="lv-source-preview-mask"
            role="presentation"
            data-testid="review-source-preview-mask"
            onclick={onClose}
        ></div>

        <div
            class="lv-source-preview-panel b3-typography"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabindex="-1"
            data-testid="review-source-preview-panel"
            bind:this={panelEl}
        >
            <span class="lv-source-preview-handle" aria-hidden="true"></span>

            <header class="lv-source-preview-head">
                <span class="lv-source-preview-head-icon" aria-hidden="true"><LvIcon name="book" size={16} /></span>
                <div class="lv-source-preview-head-text">
                    <h2 id={titleId}>{copy.title}</h2>
                    <p title={hPath} data-hpath={hPath}>{displayPath || copy.noPath}</p>
                </div>
                <div class="lv-source-preview-head-actions">
                    {#if onOpenInSource && blockId}
                        <button
                            type="button"
                            class="lv-source-preview-open"
                            data-testid="review-source-preview-open"
                            onclick={() => onOpenInSource?.(blockId)}
                        >
                            <LvIcon name="target" size={13} />
                            <span>{copy.openInSiYuan}</span>
                        </button>
                    {/if}
                    <button
                        type="button"
                        class="lv-source-preview-close"
                        aria-label={`${copy.close} (Esc)`}
                        aria-keyshortcuts="Escape"
                        title={`${copy.close} (Esc)`}
                        data-testid="review-source-preview-close"
                        onclick={onClose}
                    >
                        <LvIcon name="close" size={15} />
                    </button>
                </div>
            </header>

            <div class="lv-source-preview-body" data-testid="review-source-preview-body" bind:this={bodyEl}>
                <div class="lv-source-preview-protyle" bind:this={protyleHostEl}></div>
                {#if loadState !== "ready"}
                    <div class="lv-source-preview-fallback" role="status" data-testid="review-source-preview-fallback">
                        <strong>{loadState === "unavailable" ? copy.unavailable : copy.loading}</strong>
                        <span>{title || blockId}</span>
                    </div>
                {/if}
            </div>

            <footer class="lv-source-preview-foot">
                <span class="lv-source-preview-readonly">{copy.readonly}</span>
                <span class="lv-source-preview-hint">{isMobile ? copy.tapMask : copy.esc}</span>
            </footer>
        </div>
    </div>
{/if}

<style>
    .lv-source-preview-layer {
        position: fixed;
        inset: 0;
        z-index: var(--lv-z-drawer, 300);
    }

    .lv-source-preview-mask {
        position: absolute;
        inset: 0;
        background: color-mix(in srgb, black 32%, transparent);

        @supports (backdrop-filter: blur(2px)) or (-webkit-backdrop-filter: blur(2px)) {
            backdrop-filter: blur(2px);
            -webkit-backdrop-filter: blur(2px);
        }
    }

    .lv-source-preview-panel {
        position: absolute;
        top: 14px;
        right: 14px;
        bottom: 14px;
        width: min(560px, 46vw);
        max-width: calc(100vw - 28px);
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        overflow: hidden;
        border: 1px solid var(--lv-border);
        border-radius: 16px;
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-3), var(--lv-inset-shine);
        outline: none;
    }

    .lv-source-preview-panel:focus-visible {
        box-shadow: var(--lv-focus-ring), var(--lv-shadow-3);
    }

    .lv-source-preview-handle {
        display: none;
    }

    .lv-source-preview-head {
        flex: 0 0 auto;
        display: flex;
        align-items: flex-start;
        gap: calc(var(--lv-space-unit) * 3);
        padding: calc(var(--lv-space-unit) * 7) calc(var(--lv-space-unit) * 7) calc(var(--lv-space-unit) * 6);
        border-bottom: 1px solid var(--lv-border);
    }

    .lv-source-preview-head-icon {
        width: 32px;
        height: 32px;
        flex: 0 0 32px;
        display: grid;
        place-items: center;
        border-radius: var(--lv-r-s);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
    }

    .lv-source-preview-head-text {
        min-width: 0;
        flex: 1 1 auto;

        h2 {
            margin: 0;
            font-size: var(--lv-type-control-size);
            font-weight: var(--lv-fw-bold);
            color: var(--lv-color-text);
        }

        p {
            margin: 3px 0 0;
            font-size: 10px;
            line-height: 1.45;
            color: var(--lv-color-text-muted);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    }

    .lv-source-preview-head-actions {
        display: flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        flex: 0 0 auto;
    }

    .lv-source-preview-open {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        min-height: 30px;
        padding: 0 calc(var(--lv-space-unit) * 4);
        border: 1px solid var(--lv-border-strong);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
        font: inherit;
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold);
        white-space: nowrap;
        cursor: pointer;
        touch-action: manipulation;

        &:hover {
            color: var(--lv-color-text);
            border-color: var(--lv-primary-border);
            background: var(--lv-surface-hover);
        }

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    .lv-source-preview-close {
        width: 30px;
        height: 30px;
        display: inline-grid;
        place-items: center;
        border: 1px solid transparent;
        border-radius: var(--lv-r-s);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
        touch-action: manipulation;

        &:hover {
            background: var(--lv-surface-hover);
            color: var(--lv-color-text);
        }

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    .lv-source-preview-body {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: calc(var(--lv-space-unit) * 6) calc(var(--lv-space-unit) * 7);
    }

    .lv-source-preview-protyle {
        width: 100%;
        min-height: 100%;
        box-sizing: border-box;
    }

    .lv-source-preview-fallback {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: var(--lv-sp-4);
        box-sizing: border-box;
        text-align: center;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        pointer-events: none;

        strong {
            color: var(--lv-color-text);
            font-weight: var(--lv-fw-semibold);
        }

        span {
            max-width: 36em;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    }

    .lv-source-preview-foot {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 7);
        border-top: 1px solid var(--lv-border);
        background: var(--lv-surface-hover);
        color: var(--lv-color-text-muted);
        font-size: 10px;
    }

    .lv-source-preview-readonly,
    .lv-source-preview-hint {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    @media (max-width: 760px) {
        .lv-source-preview-panel {
            top: auto;
            left: 0;
            right: 0;
            bottom: 0;
            width: 100%;
            max-width: none;
            height: 72dvh;
            height: min(72dvh, 100dvh - 12px);
            border-radius: 18px 18px 0 0;
            border-bottom: 0;
        }

        .lv-source-preview-handle {
            display: block;
            width: 38px;
            height: 4px;
            margin: 8px auto 0;
            flex: 0 0 4px;
            border-radius: var(--lv-r-pill);
            background: var(--lv-border-strong);
        }

        .lv-source-preview-head {
            padding: calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 4);
            gap: calc(var(--lv-space-unit) * 2);
        }

        .lv-source-preview-head-icon {
            width: 28px;
            height: 28px;
            flex-basis: 28px;
        }

        .lv-source-preview-open {
            min-height: 44px;
            padding: 0 calc(var(--lv-space-unit) * 5);
        }

        .lv-source-preview-close {
            width: 44px;
            height: 44px;
        }

        .lv-source-preview-body {
            padding: calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 5);
        }

        .lv-source-preview-foot {
            padding: calc(var(--lv-space-unit) * 3) calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 3 + env(safe-area-inset-bottom, 0px));
        }
    }

    .lv-source-preview-layer.is-mobile .lv-source-preview-panel {
        top: auto;
        left: 0;
        right: 0;
        bottom: 0;
        width: 100%;
        max-width: none;
        height: 72dvh;
        height: min(72dvh, 100dvh - 12px);
        border-radius: 18px 18px 0 0;
        border-bottom: 0;
    }

    .lv-source-preview-layer.is-mobile .lv-source-preview-handle {
        display: block;
        width: 38px;
        height: 4px;
        margin: 8px auto 0;
        flex: 0 0 4px;
        border-radius: var(--lv-r-pill);
        background: var(--lv-border-strong);
    }

    .lv-source-preview-layer.is-mobile .lv-source-preview-open,
    .lv-source-preview-layer.is-mobile .lv-source-preview-close {
        min-height: 44px;
    }

    .lv-source-preview-layer.is-mobile .lv-source-preview-close {
        width: 44px;
        height: 44px;
    }

    .lv-source-preview-layer.is-mobile .lv-source-preview-foot {
        padding-bottom: calc(var(--lv-space-unit) * 3 + env(safe-area-inset-bottom, 0px));
    }
</style>
