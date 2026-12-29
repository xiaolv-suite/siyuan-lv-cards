<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount } from "svelte";
    import { getBlockAttrs, getBlockDOM, setBlockAttrs } from "@/api/siyuan";
    import { rafThrottle } from "@/libs/throttle";
    import {
        buildOcclusionFromImageConfig,
        createOcclusionV2,
        DEFAULT_OCCLUSION_MODE,
        getOcclusionRectGroup,
        parseOcclusion,
        serializeOcclusion,
        LEGACY_ATTR_LV_OCCLUSION,
        type OcclusionData,
        type OcclusionMode,
        type OcclusionRect,
    } from "@/core/occlusion";
    import { getFlashcardRenderModel, hasV2TransportAvailable, queryFlashcards } from "@/api/v2-client";
    import { sanitizeReviewCardDomHtml } from "@/core/card-face";
    import LvKbd from "./kit/LvKbd.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { lvConfirm } from "./kit/lvConfirm";
    import { tx } from "@/libs/i18n-tx";

    /**
     * 3.9 反向读回：原生面板/OCR 建的遮挡卡几何只存在于 `generationConfig.imageConfig`，
     * 块属性里没有 `custom-lv-occlusion`。只读块属性会让编辑器打开就是空画布，
     * 用户二次保存等于把原生框全部覆盖掉。这里按块找到原生遮挡卡，取回它的遮挡几何。
     */
    async function readNativeOcclusion(blockIDToRead: string): Promise<OcclusionData | null> {
        const clean = String(blockIDToRead || "").trim();
        if (!clean || !hasV2TransportAvailable()) return null;
        try {
            const res = await queryFlashcards({
                query: {
                    version: 1,
                    root: { operator: "predicate", field: "primaryBlockID", comparator: "equal", value: clean },
                },
                options: {
                    now: Date.now(),
                    includeInactive: true,
                    includeSuspended: true,
                    includeBuried: true,
                    includePaused: true,
                    groupBySource: false,
                    limit: 20,
                    offset: 0,
                },
            });
            const items = Array.isArray(res?.cards) ? res.cards : [];
            for (const item of items as any[]) {
                if (String(item?.sourceType ?? "").trim() !== "image-occlusion") continue;
                if (String(item?.sourceStatus ?? "").trim() === "deleted") continue;
                const cardID = String(item?.card?.id ?? "").trim();
                if (!cardID) continue;
                const renderModel = await getFlashcardRenderModel({ cardID });
                const face = buildOcclusionFromImageConfig(
                    (renderModel?.source as any)?.generationConfig,
                    renderModel?.card?.variantData,
                );
                if (face?.data && Array.isArray(face.data.rects) && face.data.rects.length > 0) {
                    return face.data;
                }
            }
        } catch {
            // 读不到原生几何就按无遮挡打开，绝不因反向读失败让编辑器打不开
        }
        return null;
    }

    let { blockID, i18n, onSave, onClose }: {
        blockID: string;
        i18n: any;
        /** AR-2：支持 Promise——入组成功才关闭，失败保留已画的遮挡 */
        onSave: () => void | Promise<void>;
        onClose: () => void;
    } = $props();
    const t = $derived(i18n);

    let preview: HTMLDivElement | null = $state(null);
    let content: HTMLDivElement | null = $state(null);
    let overlay: SVGSVGElement | null = $state(null);
    let rects = $state<OcclusionRect[]>([]);
    let mode = $state<OcclusionMode>(DEFAULT_OCCLUSION_MODE);
    let currentDrawGroup = $state<number>(1);
    let selectedIndex = $state<number | null>(null);
    /** 打开时块上已保存的遮挡状态（JSON），用于判断退出前是否有未保存改动 */
    let savedStateJson = "[]";
    /** 块上是否残留旧版本裸键 lv-occlusion（保存时同步以 null 清尾迁移） */
    let hadLegacyOcclusion = false;
    let drawing = $state<OcclusionRect | null>(null);
    let errorMsg = $state("");
    /** 保存/入组失败：独立于加载错误，显示在画布上方但不隐藏画布（保留已画框） */
    let saveError = $state("");
    let loading = $state(true);
    let busy = $state(false);
    let disposed = false;
    let loadSeq = 0;
    let image: HTMLElement | SVGElement | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let activePointerId: number | null = null;
    let cachedOverlayBox: DOMRect | null = null;

    const selectedRect = $derived(selectedIndex !== null ? (rects[selectedIndex] ?? null) : null);
    const activeGroup = $derived(
        selectedRect ? getOcclusionRectGroup(selectedRect, selectedIndex!) : currentDrawGroup,
    );

    function snapshotEditorState(): string {
        return JSON.stringify({ mode, rects });
    }

    function findEditorOcclusionTarget(root: HTMLElement): HTMLElement | SVGElement | null {
        return root.querySelector<HTMLElement>("img")
            ?? root.querySelector<HTMLElement>("canvas")
            ?? root.querySelector<SVGElement>("svg:not(.lv-occed-overlay):not(.lv-icon)");
    }

    function positionOverlay() {
        if (disposed || !preview || !overlay || !content) return;
        const img = findEditorOcclusionTarget(content);
        if (!img) return;
        const previewRect = preview.getBoundingClientRect();
        const targetRect = img.getBoundingClientRect();
        const box = {
            left: targetRect.left - previewRect.left + preview.scrollLeft,
            top: targetRect.top - previewRect.top + preview.scrollTop,
            width: targetRect.width,
            height: targetRect.height,
        };
        // 坐标相对图片/画布包围盒：覆盖层精确贴在目标上
        overlay.style.left = `${box.left}px`;
        overlay.style.top = `${box.top}px`;
        overlay.style.width = `${box.width}px`;
        overlay.style.height = `${box.height}px`;
    }

    const throttledPositionOverlay = rafThrottle(() => {
        positionOverlay();
    });

    function svgPoint(e: PointerEvent): { x: number; y: number } | null {
        if (!overlay) return null;
        const box = cachedOverlayBox ?? overlay.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        const x = (e.clientX - box.left) / box.width;
        const y = (e.clientY - box.top) / box.height;
        return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
    }

    const throttledMoveUpdate = rafThrottle((q: { x: number; y: number }) => {
        if (disposed || !drawing) return;
        drawing = { ...drawing, w: q.x - drawing.x, h: q.y - drawing.y };
    });

    function onMove(e: PointerEvent) {
        if (e.pointerId !== activePointerId || !drawing) return;
        const q = svgPoint(e);
        if (!q) return;
        throttledMoveUpdate(q);
    }

    function finishDrawing(e: PointerEvent, commit: boolean) {
        if (e.pointerId !== activePointerId) return;
        throttledMoveUpdate.flush();
        cachedOverlayBox = null;
        activePointerId = null;
        if (commit && drawing && Math.abs(drawing.w) > 0.01 && Math.abs(drawing.h) > 0.01) {
            const r = drawing;
            const nextRect: OcclusionRect = {
                x: Math.min(r.x, r.x + r.w),
                y: Math.min(r.y, r.y + r.h),
                w: Math.abs(r.w),
                h: Math.abs(r.h),
                group: currentDrawGroup,
            };
            rects = [...rects, nextRect];
            selectedIndex = rects.length - 1;
        }
        drawing = null;
    }

    function onPointerUp(e: PointerEvent) {
        finishDrawing(e, true);
    }

    function onPointerCancel(e: PointerEvent) {
        finishDrawing(e, false);
    }

    function onDown(e: PointerEvent) {
        // 加载中/错误态不接受绘图：此时 rects 仍会被载入结果覆盖，先画等于白画。
        if (!overlay || activePointerId !== null || loading || errorMsg) return;
        cachedOverlayBox = overlay.getBoundingClientRect();
        const p = svgPoint(e);
        if (!p) return;
        e.preventDefault();
        activePointerId = e.pointerId;
        drawing = { x: p.x, y: p.y, w: 0, h: 0 };
    }

    function cleanupObservers() {
        resizeObserver?.disconnect();
        resizeObserver = null;
        if (image) image.removeEventListener("load", throttledPositionOverlay);
        window.removeEventListener("resize", throttledPositionOverlay);
        window.removeEventListener("orientationchange", throttledPositionOverlay);
        resizeListening = false;
    }

    async function loadPreview() {
        const seq = ++loadSeq;
        loading = true;
        errorMsg = "";
        cleanupObservers();
        image = null;
        if (content) content.innerHTML = "";
        try {
            // AQ-20：统一内核响应校验，非 0/缺字段直接进错误态。
            // 原生 V2 遮挡几何与块 DOM/属性并行读取：反向读回不能多压一个往返，
            // 否则编辑器首帧会晚一拍、用户在 loading 期间画的框被丢弃。
            const [dom, attrs, nativeOccl] = await Promise.all([
                getBlockDOM(blockID),
                getBlockAttrs(blockID),
                readNativeOcclusion(blockID).catch(() => null),
            ]);
            if (disposed || seq !== loadSeq) return;
            // 编辑已有遮挡卡：先读回已存的遮挡框、模式与分组，保存时在其基础上增删
            let savedOccl = parseOcclusion(attrs ?? {});
            // 3.9：原生面板/OCR 建的遮挡卡只在 imageConfig 里有几何，块属性是空的——
            // 必须反向读回，否则打开是空画布、二次保存把原生框全部覆盖。
            if ((!savedOccl || savedOccl.rects.length === 0) && nativeOccl) {
                savedOccl = nativeOccl;
            }
            const saved = savedOccl?.rects ?? [];
            mode = savedOccl?.mode ?? DEFAULT_OCCLUSION_MODE;
            rects = saved.map((r) => ({ ...r }));
            selectedIndex = rects.length > 0 ? 0 : null;
            currentDrawGroup = rects.length > 0 ? getOcclusionRectGroup(rects[rects.length - 1], rects.length - 1) : 1;
            savedStateJson = snapshotEditorState();
            // 记录旧裸键残留：读取侧 parseOcclusion 兼容旧数据，但保存时须清尾迁移
            hadLegacyOcclusion = Boolean((attrs as Record<string, string> | null)?.[LEGACY_ATTR_LV_OCCLUSION]);
            if (content) {
                // 宿主块 DOM 来自内核但可能含用户 HTML 块/嵌入：先剥离脚本、事件属性与可编辑装饰，
                // 再挂到编辑器预览，阻断 `onerror`/`javascript:` 等注入面。
                content.innerHTML = sanitizeReviewCardDomHtml(dom);
                image = findEditorOcclusionTarget(content);
                if (!image) {
                    errorMsg = t.occlusion?.noImage ?? t.occlusionNoImage ?? "块内没有图片";
                    loading = false;
                    return;
                }
                // 宿主块 HTML 通常只有源尺寸，没有宽高属性；读取后先声明固有比例，
                // 避免图片解码前占位高度为 0 导致遮挡画布跳动。
                if (image instanceof HTMLImageElement) {
                    if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
                        image.width = image.naturalWidth;
                        image.height = image.naturalHeight;
                    } else {
                        image.addEventListener("load", () => {
                            if (disposed || seq !== loadSeq) return;
                            if (image instanceof HTMLImageElement && image.naturalWidth && image.naturalHeight) {
                                image.width = image.naturalWidth;
                                image.height = image.naturalHeight;
                                positionOverlay();
                            }
                        }, { once: true });
                    }
                }
                positionOverlay();
                if (typeof ResizeObserver !== "undefined") {
                    resizeObserver = new ResizeObserver(() => throttledPositionOverlay());
                    if (preview) resizeObserver.observe(preview);
                    if (image) resizeObserver.observe(image);
                }
                if (image) {
                    image.removeEventListener("load", throttledPositionOverlay);
                    image.addEventListener("load", throttledPositionOverlay);
                }
                if (!resizeListening) {
                    window.addEventListener("resize", throttledPositionOverlay);
                    window.addEventListener("orientationchange", throttledPositionOverlay);
                    resizeListening = true;
                }
            }
        } catch (e: any) {
            if (!disposed && seq === loadSeq) errorMsg = sanitizeLvUserError(e);
        } finally {
            if (!disposed && seq === loadSeq) loading = false;
        }
    }

    let resizeListening = false;
    onMount(loadPreview);

    onMount(() => {
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onPointerUp);
            window.removeEventListener("pointercancel", onPointerCancel);
        };
    });

    onDestroy(() => {
        disposed = true;
        activePointerId = null;
        drawing = null;
        cachedOverlayBox = null;
        throttledMoveUpdate.cancel();
        throttledPositionOverlay.cancel();
        cleanupObservers();
        image = null;
    });

    function assignGroup(groupNum: number) {
        const clean = Math.max(1, Math.min(9, Math.round(groupNum)));
        currentDrawGroup = clean;
        if (selectedIndex !== null && rects[selectedIndex]) {
            rects = rects.map((r, i) => (i === selectedIndex ? { ...r, group: clean } : r));
        }
    }

    function updateSelectedLabel(labelVal: string) {
        if (selectedIndex === null || !rects[selectedIndex]) return;
        const next = labelVal.trim();
        rects = rects.map((r, i) => {
            if (i !== selectedIndex) return r;
            if (!next) {
                const { label: _ignored, ...rest } = r;
                return rest;
            }
            return { ...r, label: next };
        });
    }

    async function save() {
        if (busy || loading || errorMsg || rects.length === 0) return;
        busy = true;
        saveError = "";
        try {
            const firstGroup = getOcclusionRectGroup(rects[0], 0);
            const data = createOcclusionV2(rects, mode, firstGroup);
            const attrs: Record<string, string | null> = serializeOcclusion(data);
            // 迁移清尾：旧版本把遮挡 JSON 落在裸键 lv-occlusion 上（不被内核 attributes 表索引）。
            // 本次保存标准键的同时，若读回时发现块上仍残留旧键，则显式传 null 将其从 IAL 中删除，
            // 避免遮挡 JSON 永久双份占据块属性（数据零污染红线）。
            if (hadLegacyOcclusion) attrs[LEGACY_ATTR_LV_OCCLUSION] = null;
            await setBlockAttrs(blockID, attrs as Record<string, string>);
            await onSave();
            onClose();
        } catch (e: any) {
            // 入组/V2 原生卡源失败：不关窗、不清框，就地在画布上方提示后重试
            saveError = sanitizeLvUserError(e);
        } finally {
            busy = false;
        }
    }

    async function clearRects() {
        if (rects.length === 0) return;
        if (await lvConfirm({ title: t.occlusion.clearTitle ?? tx(t, "c1254_cards_0213", "清空遮挡区域"), content: t.occlusion.clearConfirm ?? tx(t, "c1254_cards_0214", "确定清空已绘制的遮挡区域吗？") })) {
            rects = [];
            selectedIndex = null;
        }
    }

    async function removeRect(index: number) {
        if (!await lvConfirm({ title: t.occlusion.removeTitle ?? tx(t, "c1254_cards_0215", "删除遮挡区域"), content: t.occlusion.removeConfirm ?? tx(t, "c1254_cards_0216", "确定删除这个遮挡区域吗？") })) return;
        removeRectDirect(index);
    }

    function removeRectDirect(index: number) {
        if (busy) return;
        rects = rects.filter((_, j) => j !== index);
        if (selectedIndex !== null) {
            if (rects.length === 0) selectedIndex = null;
            else if (selectedIndex === index) selectedIndex = Math.min(index, rects.length - 1);
            else if (selectedIndex > index) selectedIndex = selectedIndex - 1;
        }
    }

    /** 键盘与触屏免拖拽替代路径（docs/53 TODO-11）：一键插入居中标准遮挡框 */
    function addPresetRect() {
        if (busy || loading || !!errorMsg) return;
        const offset = (rects.length % 5) * 0.06;
        const x = Math.min(0.64, Math.round((0.28 + offset) * 1000) / 1000);
        const y = Math.min(0.68, Math.round((0.32 + offset) * 1000) / 1000);
        rects = [...rects, { x, y, w: 0.32, h: 0.2, group: currentDrawGroup }];
        selectedIndex = rects.length - 1;
    }

    async function close() {
        if (busy) return;
        const changed = snapshotEditorState() !== savedStateJson;
        if (changed && rects.length > 0 && !await lvConfirm({
            title: t.occlusion.discardTitle ?? tx(t, "c1254_cards_0217", "放弃未保存的遮挡区域"),
            content: t.occlusion.discardConfirm ?? tx(t, "c1254_cards_0218", "已绘制的遮挡区域尚未保存，确定退出吗？"),
        })) return;
        onClose();
    }

    const isMac = typeof navigator !== "undefined" && /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent || navigator.platform || "");

    function onKeydown(e: KeyboardEvent) {
        if (busy) return;
        const target = e.target as HTMLElement | null;
        const isTyping = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA");
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey && !isTyping) {
            if (rects.length > 0) {
                e.preventDefault();
                removeRectDirect(rects.length - 1);
            }
        } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            if (rects.length > 0 && !loading && !errorMsg) {
                e.preventDefault();
                void save();
            }
        } else if (e.key === "Escape") {
            e.preventDefault();
            void close();
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="lv-occed b3-typography" role="dialog" aria-modal="true" aria-label={t.occlusion?.title ?? "图片遮挡制卡"}>
    <div class="lv-ob-head">
        <span class="lv-ob-step">{t.occlusion.title}</span>
        <span class="ft__smaller ft__on-surface">{t.occlusion.drawHint}</span>
        <div class="fn__flex-1"></div>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            onclick={addPresetRect}
            disabled={loading || !!errorMsg || busy}
            title={t.occlusion?.addPreset ?? "添加标准遮挡框"}
            data-testid="occlusion-add-preset"
        >
            <LvIcon name="plus" size={12} />
            <span>{t.occlusion?.addPreset ?? "标准框"}</span>
        </button>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            onclick={() => removeRectDirect(rects.length - 1)}
            disabled={rects.length === 0}
            title={`${t.occlusion?.undo ?? "撤销"} (Ctrl+Z)`}
            aria-keyshortcuts="Control+z Meta+z"
        >
            <LvIcon name="chevron-left" size={12} />
            <span>{t.occlusion.undo}</span>
        </button>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            onclick={clearRects}
            disabled={rects.length === 0 || busy}
            title={t.occlusion?.clear ?? "清空"}
        >
            <LvIcon name="trash" size={12} />
            <span>{t.occlusion.clear}</span>
        </button>
    </div>

    <!-- 图片遮挡 2.0：模式切换 + 组别编号快捷切换 -->
    <div class="lv-occed-v2-bar" role="toolbar" aria-label="图片遮挡 2.0 模式与分组">
        <div class="lv-occed-mode-group" role="radiogroup" aria-label="遮挡模式">
            <button
                type="button"
                class="lv-occed-mode-btn"
                class:is-active={mode === "hide-all-guess-one"}
                aria-checked={mode === "hide-all-guess-one"}
                role="radio"
                data-testid="occlusion-mode-hide-all"
                onclick={() => { mode = "hide-all-guess-one"; }}
            >
                {tx(t, "c1254_cards_0219", "全遮猜一（防剧透）")}
            </button>
            <button
                type="button"
                class="lv-occed-mode-btn"
                class:is-active={mode === "hide-one-guess-one"}
                aria-checked={mode === "hide-one-guess-one"}
                role="radio"
                data-testid="occlusion-mode-hide-one"
                onclick={() => { mode = "hide-one-guess-one"; }}
            >
                {tx(t, "c1254_cards_0220", "仅遮当前")}
            </button>
        </div>

        <div class="lv-occed-group-pills" role="group" aria-label="遮挡组别编号">
            <span class="lv-occed-bar-label">{tx(t, "c1254_cards_0221", "组别")}</span>
            {#each [1, 2, 3, 4, 5] as g (g)}
                <button
                    type="button"
                    class="lv-occed-group-btn"
                    class:is-active={activeGroup === g}
                    data-testid={`occlusion-group-btn-${g}`}
                    onclick={() => assignGroup(g)}
                    title={`设为第 ${g} 组（同组在全遮猜一模式下同步高亮）`}
                >
                    G{g}
                </button>
            {/each}
        </div>
    </div>

    {#if loading}
        <div class="lv-occed-state" aria-busy="true" role="status">
            <div class="lv-occed-state-icon"><LvIcon name="timer" size={28} /></div>
            <div>{t.occlusion.loading ?? "正在读取图片…"}</div>
        </div>
    {:else if errorMsg}
        <div class="lv-occed-state" role="alert" aria-live="assertive">
            <div class="lv-occed-state-icon"><LvIcon name="warning" size={28} /></div>
            <div>{errorMsg}</div>
            <button class="b3-button b3-button--outline lv-btn-tool" disabled={loading} onclick={loadPreview}><LvIcon name="refresh" size={13} /> <span>{t.occlusion.retry ?? "重试"}</span></button>
        </div>
    {/if}

    <!-- 保存/入组失败：就地提示并保留已画的遮挡框，绝不用错误态盖掉画布 -->
    {#if saveError && !errorMsg}
        <div class="lv-occed-save-error" role="alert" aria-live="assertive">
            <LvIcon name="warning" size={13} />
            <span>{saveError}</span>
            <button class="b3-button b3-button--text lv-btn-tool" onclick={() => (saveError = "")}><span>{t.occlusion.dismissError ?? "知道了"}</span></button>
        </div>
    {/if}

    <div class="lv-occed-stage lv-card2" class:lv-occed-hidden={loading || !!errorMsg} bind:this={preview}>
        <div class="lv-occed-content" bind:this={content}></div>
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <svg
            bind:this={overlay}
            class="lv-occed-overlay"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={t.occlusion.editorAria}
            onpointerdown={onDown}
        >
            {#each rects as r, i (i)}
                {@const g = getOcclusionRectGroup(r, i)}
                {@const isSelected = selectedIndex === i}
                {@const sameGroup = g === activeGroup}
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <rect
                    x={r.x * 100}
                    y={r.y * 100}
                    width={r.w * 100}
                    height={r.h * 100}
                    class:lv-occed-rect--selected={isSelected}
                    class:lv-occed-rect--same-group={!isSelected && sameGroup}
                    fill={sameGroup ? "var(--lv-color-brand)" : "var(--lv-color-text-muted)"}
                    opacity={isSelected ? "0.62" : sameGroup ? "0.48" : "0.34"}
                    stroke={isSelected ? "var(--lv-color-on-brand)" : sameGroup ? "var(--lv-color-brand)" : "var(--lv-border)"}
                    stroke-width={isSelected ? "1.5" : "1.25"}
                    vector-effect="non-scaling-stroke"
                    onclick={(e: MouseEvent) => { e.stopPropagation(); selectedIndex = i; currentDrawGroup = g; }}
                    ondblclick={() => void removeRect(i)}
                />
                <text
                    x={(r.x + 0.01) * 100}
                    y={Math.min(98, (r.y + 0.04) * 100)}
                    font-size="3.2"
                    fill="var(--lv-color-on-brand)"
                    pointer-events="none"
                >#{i + 1}·G{g}{r.label ? ` ${r.label}` : ""}</text>
            {/each}
            {#if drawing}
                <rect
                    x={Math.min(drawing.x, drawing.x + drawing.w) * 100}
                    y={Math.min(drawing.y, drawing.y + drawing.h) * 100}
                    width={Math.abs(drawing.w) * 100}
                    height={Math.abs(drawing.h) * 100}
                    fill="var(--lv-color-brand)"
                    opacity="0.3"
                    stroke="var(--lv-color-brand)"
                    stroke-width="1.25"
                    vector-effect="non-scaling-stroke"
                />
            {/if}
        </svg>
    </div>

    {#if rects.length > 0 && !loading && !errorMsg}
        <div class="lv-occed-chips" role="group" aria-label={t.occlusion?.rectListAria ?? "已绘遮挡区域"}>
            {#each rects as r, i (i)}
                {@const g = getOcclusionRectGroup(r, i)}
                <div class="lv-occed-chip-wrap" class:is-selected={selectedIndex === i}>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-occed-chip-select"
                        disabled={busy}
                        onclick={() => { selectedIndex = i; currentDrawGroup = g; }}
                        title="点击选中并编辑组别/提示"
                    >
                        <span style="font-variant-numeric: tabular-nums;">#{i + 1} · G{g}</span>
                        {#if r.label}
                            <span class="lv-occed-chip-lbl">{r.label}</span>
                        {/if}
                    </button>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-occed-chip"
                        disabled={busy}
                        aria-label={`${t.occlusion?.removeRectAria ?? "删除遮挡框"} #${i + 1}`}
                        data-testid={`occlusion-rect-chip-${i}`}
                        onclick={() => removeRectDirect(i)}
                    >
                        <LvIcon name="close" size={11} />
                    </button>
                </div>
            {/each}
        </div>

        {#if selectedRect !== null && selectedIndex !== null}
            <div class="lv-occed-inspector">
                <span class="lv-occed-bar-label">{tx(t, "c1254_cards_0222", "框 #{n} 提示/自检答案", { n: selectedIndex + 1 })}</span>
                <input
                    type="text"
                    class="b3-text-field lv-occed-label-input"
                    value={selectedRect.label ?? ""}
                    placeholder="可选：如“左心室”，复习时支持框上打字核对"
                    data-testid="occlusion-rect-label-input"
                    oninput={(e: Event) => updateSelectedLabel((e.currentTarget as HTMLInputElement).value)}
                />
            </div>
        {/if}
    {/if}

    <div class="fn__flex lv-occed-footer" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
        <button
            class="b3-button b3-button--cancel"
            disabled={busy}
            title={`${window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
            aria-keyshortcuts="Escape"
            onclick={close}
        >{window.siyuan?.languages?.cancel ?? "取消"}</button>
        <div class="fn__space"></div>
        <button
            class="b3-button lv-btn-primary"
            disabled={busy || loading || !!errorMsg || rects.length === 0}
            aria-busy={busy}
            title={isMac ? `${t.occlusion.save} (⌘+Enter)` : `${t.occlusion.save} (Ctrl+Enter)`}
            aria-keyshortcuts={isMac ? "Meta+Enter" : "Control+Enter"}
            onclick={save}
        >
            {t.occlusion.save} <span style="font-variant-numeric: tabular-nums;">({rects.length})</span> <LvKbd k={isMac ? "⌘ ↵" : "Ctrl ↵"} />
        </button>
    </div>
</div>

<style>
    .lv-occed {
        padding: var(--lv-sp-4);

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
    .lv-occed .ft__smaller { max-width: 48em; text-wrap: pretty; }
    .lv-occed-state {
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        gap: var(--lv-sp-2); min-height: 160px; padding: var(--lv-sp-5);
        color: var(--lv-color-text-muted);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-occed-state-icon { font-size: var(--lv-type-hero-size); }
    .lv-occed-save-error {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        margin-bottom: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-radius: var(--lv-r-m);
        border: 1px solid var(--lv-danger-border);
        background: var(--lv-danger-soft);
        color: var(--lv-color-danger);
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-body);
        text-wrap: pretty;
    }
    .lv-occed-save-error > span { flex: 1 1 12em; min-width: 0; }
    .lv-occed-hidden { display: none; }
    .lv-occed .lv-ob-head {
        display: flex; align-items: center; gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-occed .lv-ob-step { font-weight: var(--lv-fw-bold); text-wrap: balance; }
    .lv-occed-v2-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-canvas);
        border: 1px solid var(--lv-border);
    }
    .lv-occed-mode-group {
        display: inline-flex;
        gap: 2px;
        padding: 2px;
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
    }
    .lv-occed-mode-btn {
        border: none;
        background: transparent;
        color: var(--lv-color-text-muted);
        padding: 4px 10px;
        border-radius: var(--lv-r-xs);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-medium);
        cursor: pointer;
        touch-action: manipulation;
        transition: background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);

        &.is-active {
            background: var(--lv-color-brand);
            color: var(--lv-color-on-brand);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-occed-group-pills {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
    }
    .lv-occed-bar-label {
        font-size: var(--lv-type-caption-size);
        color: var(--lv-color-text-muted);
        white-space: nowrap;
    }
    .lv-occed-group-btn {
        min-width: 28px;
        height: 26px;
        padding: 0 7px;
        border-radius: var(--lv-r-pill, 999px);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold);
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        touch-action: manipulation;

        &.is-active {
            background: var(--lv-color-brand);
            border-color: var(--lv-color-brand);
            color: var(--lv-color-on-brand);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-occed-chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-1);
        margin-top: var(--lv-sp-2);
    }
    .lv-occed-chip-wrap {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        border-radius: var(--lv-r-s);

        &.is-selected .lv-occed-chip-select {
            border-color: var(--lv-color-brand);
            color: var(--lv-color-brand);
        }
    }
    .lv-occed-chip-lbl {
        max-width: 96px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        opacity: 0.85;
    }
    .lv-occed-inspector {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-top: var(--lv-sp-2);
    }
    .lv-occed-label-input {
        flex: 1 1 200px;
        min-width: 0;
        font-size: var(--lv-type-control-size);
    }
    .lv-occed-stage {
        position: relative;
        width: 100%;
        max-width: 700px;
        margin: 0 auto;
        overflow: auto;
        min-height: 120px;
        user-select: none;
        -webkit-user-select: none;
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--lv-color-text) 18%, transparent) transparent;
        overscroll-behavior: contain;
    }
    .lv-occed-content :global(img) {
        display: block;
        max-width: 100%;
        height: auto;
    }
    .lv-occed-overlay {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        cursor: crosshair;
        touch-action: none;
    }
    .lv-occed-rect--selected {
        filter: drop-shadow(0 0 3px var(--lv-color-brand));
    }
    @media (max-width: 560px) {
        .lv-occed .lv-ob-head { flex-wrap: wrap; gap: 8px; }
        .lv-occed .lv-ob-step { flex: 1 0 100%; }
        .lv-occed .lv-ob-head > .ft__smaller { flex: 1 0 100%; }
        .lv-occed .lv-ob-head > .fn__flex-1 { display: none; }
        .lv-occed .lv-ob-head :global(button),
        .lv-occed .lv-occed-footer :global(button) { min-height: 44px; flex: 1 1 auto; white-space: nowrap; }
        .lv-occed-mode-group { width: 100%; display: grid; grid-template-columns: 1fr 1fr; }
        .lv-occed-mode-btn { min-height: 40px; }
        .lv-occed-group-btn { min-width: 38px; height: 38px; }
        .lv-occed-label-input { min-height: 40px; width: 100%; }
    }
</style>
