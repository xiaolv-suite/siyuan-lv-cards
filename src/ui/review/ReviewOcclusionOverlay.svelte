<script lang="ts">
    import {
        checkOcclusionTypedGuess,
        getOcclusionRectGroup,
        getOcclusionRectRole,
        getOcclusionTargetGroups,
        isOcclusionV2,
        resolveActiveOcclusionGroup,
        resolveOcclusionMode,
        type OcclusionData,
    } from "@/core/occlusion";

    interface Props {
        occl?: OcclusionData | null;
        occlBox?: { l: number; t: number; w: number; h: number } | null;
        occlHidden?: number[];
        activeGroup?: number;
        showAnswer?: boolean;
        onToggleRect?: (index: number) => void;
        tx?: (key: string, fallback: string, params?: Record<string, string | number>) => string;
    }

    let {
        occl = null,
        occlBox = null,
        occlHidden = $bindable([]),
        activeGroup = $bindable(undefined),
        showAnswer = false,
        onToggleRect = () => {},
        tx = (_key: string, fallback: string) => fallback,
    }: Props = $props();

    let guessInput = $state("");
    let guessResult = $state<{ submitted: boolean; hasExpectedLabel: boolean; matched: boolean; expectedLabels: string[] }>({
        submitted: false,
        hasExpectedLabel: false,
        matched: false,
        expectedLabels: [],
    });

    const isV2 = $derived(isOcclusionV2(occl));
    const occlMode = $derived(resolveOcclusionMode(occl));
    const targetGroups = $derived(getOcclusionTargetGroups(occl));
    const currentGroup = $derived(resolveActiveOcclusionGroup(occl, activeGroup));

    /**
     * 3.9 原生 visibleRegion（裁剪/局部显示）：形状坐标已按可视子区归一化，
     * 遮罩定位盒也必须收缩到同一子区，否则遮罩会整体偏移、盖不住答案。
     */
    const effectiveBox = $derived.by(() => {
        if (!occlBox) return null;
        const region = occl?.visibleRegion;
        if (!region || !(region.w > 0) || !(region.h > 0)) return occlBox;
        return {
            l: occlBox.l + region.x * occlBox.w,
            t: occlBox.t + region.y * occlBox.h,
            w: occlBox.w * region.w,
            h: occlBox.h * region.h,
        };
    });

    // 切卡时复位遮挡 2.0 组别，防止上一张卡停留的 G2 串到下一张卡。
    // 注意：只有当父级传入的组别在新卡数据里不存在时才清空——原生卡 variantData.groupID
    // 映射出的考核组（如 G2）就在新数据里，无条件清空会把考核组错置成 G1，提前揭晓别的组。
    let lastOcclRef: OcclusionData | null | undefined = undefined;
    $effect(() => {
        if (occl !== lastOcclRef) {
            lastOcclRef = occl;
            if (activeGroup !== undefined && activeGroup !== null && !targetGroups.includes(activeGroup)) {
                activeGroup = undefined;
            }
        }
    });

    // 切卡或切组时重置本地打字自检状态
    $effect(() => {
        void occl;
        void currentGroup;
        guessInput = "";
        guessResult = {
            submitted: false,
            hasExpectedLabel: false,
            matched: false,
            expectedLabels: [],
        };
    });

    function toggleIndex(index: number) {
        if (occlHidden.includes(index)) {
            occlHidden = occlHidden.filter((x) => x !== index);
        } else {
            occlHidden = [...occlHidden, index];
        }
        onToggleRect(index);
    }

    function handleRectClick(e: MouseEvent, index: number) {
        if (showAnswer) return;
        const role = getOcclusionRectRole(occl, index, currentGroup ?? undefined);
        if (isV2 && role === "other-open") return;
        e.stopPropagation();
        toggleIndex(index);
    }

    function handleKeyDown(e: KeyboardEvent, index: number) {
        if (showAnswer) return;
        const role = getOcclusionRectRole(occl, index, currentGroup ?? undefined);
        if (isV2 && role === "other-open") return;
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            toggleIndex(index);
        }
    }

    function submitGuess(e?: Event) {
        e?.stopPropagation();
        if (!occl || showAnswer) return;
        const check = checkOcclusionTypedGuess(occl, currentGroup ?? undefined, guessInput);
        guessResult = {
            submitted: true,
            ...check,
        };
        // 若答对或无预设标签，自动揭晓当前考核组遮挡框以供对照自检
        if ((check.matched || !check.hasExpectedLabel) && currentGroup !== null) {
            const targetIndices = occl.rects
                .map((r, idx) => (getOcclusionRectGroup(r, idx) === currentGroup ? idx : -1))
                .filter((idx) => idx >= 0);
            const nextHidden = new Set(occlHidden);
            for (const idx of targetIndices) nextHidden.add(idx);
            occlHidden = [...nextHidden];
        }
    }

    function switchGroup(g: number, e: MouseEvent) {
        e.stopPropagation();
        activeGroup = g;
    }
</script>

<!-- 未揭晓的遮挡框必须完全不透明：半透明会让框下的文字/标注透出来，等于提前看到答案 -->
{#if occl && effectiveBox}
    <svg
        class="lv-occl-overlay"
        style={`left:${effectiveBox.l}px;top:${effectiveBox.t}px;width:${effectiveBox.w}px;height:${effectiveBox.h}px;pointer-events:${showAnswer ? "none" : "auto"};`}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        data-testid="review-occl-overlay"
        data-occl-mode={isV2 ? occlMode : "legacy"}
    >
        {#each occl.rects as r, i (i)}
            {@const role = getOcclusionRectRole(occl, i, currentGroup ?? undefined)}
            {@const revealed = showAnswer || occlHidden.includes(i)}
            {@const isTarget = role === "target"}
            {@const isOtherOpen = isV2 && role === "other-open"}
            {@const isNeutral = isV2 && role === "other"}
            {@const shapeKind = r.shape === "polygon" && (r.points?.length ?? 0) >= 3
                ? "polygon"
                : r.shape === "ellipse"
                    ? "ellipse"
                    : "rect"}
            {@const shapeAttrs = shapeKind === "polygon"
                ? { points: (r.points ?? []).map(p => `${(p.x * 100).toFixed(3)},${(p.y * 100).toFixed(3)}`).join(" ") }
                : shapeKind === "ellipse"
                    ? {
                        cx: (r.x + r.w / 2) * 100,
                        cy: (r.y + r.h / 2) * 100,
                        rx: (r.w / 2) * 100,
                        ry: (r.h / 2) * 100,
                    }
                    : { x: r.x * 100, y: r.y * 100, width: r.w * 100, height: r.h * 100 }}
            {@const rectOpacity = showAnswer
                ? (!isV2 ? 0.12 : isTarget ? 0.12 : 0.04)
                : isOtherOpen
                    ? 0
                    : revealed
                        ? 0.05
                        : 1}
            {@const rectFill = isNeutral && !showAnswer ? "var(--lv-occl-neutral-fill, var(--b3-theme-surface-lighter, var(--lv-color-surface)))" : "var(--lv-color-brand)"}
            {@const rectStroke = isV2 && !isTarget
                ? "var(--lv-color-text-muted)"
                : isV2 && isTarget
                    ? (showAnswer ? "var(--lv-color-success, var(--lv-color-brand))" : "var(--lv-color-on-brand)")
                    : "var(--lv-primary-border)"}
            {@const shapeClass = [
                isV2 && isTarget ? "lv-occl-rect--target" : "",
                isNeutral ? "lv-occl-rect--neutral" : "",
                isOtherOpen ? "lv-occl-rect--open" : "",
                revealed ? "lv-occl-rect--revealed" : "",
            ].filter(Boolean).join(" ")}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <svelte:element
                this={shapeKind}
                {...(shapeAttrs as any)}
                class={shapeClass}
                fill={rectFill}
                opacity={rectOpacity}
                stroke={rectStroke}
                stroke-width={isV2 && isTarget ? "1.5" : "1.25"}
                vector-effect="non-scaling-stroke"
                stroke-dasharray={isV2 && !isTarget && showAnswer ? "1.4 1" : undefined}
                role={isOtherOpen ? undefined : "button"}
                tabindex={showAnswer || isOtherOpen ? -1 : 0}
                aria-label={`遮挡框 ${i + 1}${isV2 ? ` (第 ${getOcclusionRectGroup(r, i)} 组)` : ""}`}
                style={`cursor:${showAnswer || isOtherOpen ? "default" : "pointer"};pointer-events:${showAnswer || isOtherOpen ? "none" : "auto"}`}
                onclick={(e: MouseEvent) => handleRectClick(e, i)}
                onkeydown={(e: KeyboardEvent) => handleKeyDown(e, i)}
                data-testid={`review-occl-rect-${i}`}
                data-revealed={revealed}
                data-occl-role={isV2 ? role : undefined}
                data-occl-shape={shapeKind}
            />
            {#if isV2 && isTarget && !revealed && !showAnswer}
                <text
                    x={(r.x + r.w / 2) * 100}
                    y={(r.y + r.h / 2) * 100}
                    text-anchor="middle"
                    dominant-baseline="central"
                    font-size={Math.max(2.4, Math.min(4.2, r.h * 45))}
                    font-weight="700"
                    fill="var(--lv-color-on-brand)"
                    pointer-events="none"
                >?</text>
            {/if}
        {/each}
    </svg>

    {#if isV2}
        <!-- 图片遮挡 2.0 悬浮自检回忆条：支持组别切换与考核框直接打字回忆核对 -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
            class="lv-occl-v2-hud"
            data-prevent-swipe="true"
            data-testid="review-occl-recall-bar"
            onclick={(e: MouseEvent) => e.stopPropagation()}
        >
            <div class="lv-occl-v2-meta">
                <span class="lv-occl-v2-mode-badge">
                    {occlMode === "hide-all-guess-one" ? "全遮猜一" : "仅遮当前"}
                </span>
                {#if targetGroups.length > 1}
                    <div class="lv-occl-v2-groups" role="group" aria-label="切换考核组别">
                        {#each targetGroups as g (g)}
                            <button
                                type="button"
                                class="lv-occl-v2-group-pill"
                                class:is-active={currentGroup === g}
                                onclick={(e) => switchGroup(g, e)}
                                data-testid={`review-occl-group-${g}`}
                            >G{g}</button>
                        {/each}
                    </div>
                {/if}
            </div>

            {#if !showAnswer}
                <div class="lv-occl-v2-type-row">
                    <input
                        type="text"
                        class="b3-text-field lv-occl-v2-input"
                        bind:value={guessInput}
                        placeholder="输入高亮遮挡框内容自检回忆，回车核对…"
                        data-testid="review-occl-type-input"
                        onkeydown={(e: KeyboardEvent) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                                e.preventDefault();
                                submitGuess(e);
                            }
                        }}
                    />
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        onclick={submitGuess}
                        data-testid="review-occl-type-check"
                    >{tx("c1254_cards_0157", "核对")}</button>
                </div>
                {#if guessResult.submitted}
                    <div
                        class="lv-occl-v2-feedback"
                        class:is-matched={guessResult.hasExpectedLabel && guessResult.matched}
                        class:is-missed={guessResult.hasExpectedLabel && !guessResult.matched}
                        data-testid="review-occl-type-feedback"
                        data-matched={guessResult.hasExpectedLabel ? String(guessResult.matched) : "self-check"}
                        role="status"
                    >
                        {#if guessResult.hasExpectedLabel}
                            {guessResult.matched
                                ? `✓ 回忆命中：${guessResult.expectedLabels.join(" / ")}`
                                : `✗ 待巩固 · 参考标签：${guessResult.expectedLabels.join(" / ")}`}
                        {:else}
                            {tx("c1254_cards_0158", "已揭晓高亮考核区，请对照原图自检回忆")}{guessInput.trim() ? `（你的作答：${guessInput.trim()}）` : ""}
                        {/if}
                    </div>
                {/if}
            {:else}
                <div class="lv-occl-v2-answer-legend" data-testid="review-occl-answer-legend">
                    <span class="lv-occl-legend-target">{tx("c1254_cards_0159", "● 当前考核组 G{group}", { group: currentGroup ?? 1 })}</span>
                    {#if targetGroups.length > 1}
                        <span class="lv-occl-legend-other">{tx("c1254_cards_0160", "◌ 其余遮挡组")}</span>
                    {/if}
                </div>
            {/if}
        </div>
    {/if}
{/if}

<style lang="scss">
    @keyframes lv-occl-pulse {
        0%, 100% {
            stroke-opacity: 1;
            filter: drop-shadow(0 0 2px var(--lv-color-brand));
        }
        50% {
            stroke-opacity: 0.65;
            filter: drop-shadow(0 0 6px var(--lv-color-brand));
        }
    }

    .lv-occl-overlay {
        position: absolute;
        z-index: var(--lv-z-card-control);
        overflow: hidden;
        border-radius: var(--lv-r-s);

        rect,
        ellipse,
        polygon {
            touch-action: manipulation;
            transition: opacity var(--lv-dur-1) var(--lv-ease), stroke var(--lv-dur-1) var(--lv-ease), stroke-width var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                stroke: var(--lv-color-brand);
                stroke-width: 0.8;
            }
        }

        .lv-occl-rect--target:not(.lv-occl-rect--revealed) {
            animation: lv-occl-pulse 1.8s ease-in-out infinite;
        }

        .lv-occl-rect--neutral:not(.lv-occl-rect--revealed) {
            fill: var(--b3-theme-surface-lighter, var(--lv-color-surface));
            stroke: var(--lv-border);
        }
    }

    .lv-occl-v2-hud {
        margin-top: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-canvas);
        border: 1px solid var(--lv-border);
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }

    .lv-occl-v2-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
    }

    .lv-occl-v2-mode-badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: var(--lv-r-pill, 999px);
        background: color-mix(in srgb, var(--lv-color-brand) 14%, var(--lv-color-surface));
        color: var(--lv-color-brand);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold);
    }

    .lv-occl-v2-groups {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
    }

    .lv-occl-v2-group-pill {
        min-width: 28px;
        height: 24px;
        padding: 0 7px;
        border-radius: var(--lv-r-pill, 999px);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold);
        cursor: pointer;
        touch-action: manipulation;

        &.is-active {
            background: var(--lv-color-brand);
            border-color: var(--lv-color-brand);
            color: var(--lv-color-on-brand);
        }
    }

    .lv-occl-v2-type-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
    }

    .lv-occl-v2-input {
        flex: 1 1 auto;
        min-width: 0;
        font-size: var(--lv-type-control-size);
    }

    .lv-occl-v2-feedback {
        font-size: var(--lv-type-caption-size);
        padding: 4px 8px;
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);

        &.is-matched {
            color: var(--lv-color-success);
            border: 1px solid color-mix(in srgb, var(--lv-color-success) 40%, transparent);
        }

        &.is-missed {
            color: var(--lv-color-danger);
            border: 1px solid color-mix(in srgb, var(--lv-color-danger) 40%, transparent);
        }
    }

    .lv-occl-v2-answer-legend {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-3);
        font-size: var(--lv-type-caption-size);
    }

    .lv-occl-legend-target {
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-semibold);
    }

    .lv-occl-legend-other {
        color: var(--lv-color-text-muted);
    }

    @media (max-width: 560px) {
        .lv-occl-v2-hud {
            padding: var(--lv-sp-2);
        }
        .lv-occl-v2-group-pill {
            min-width: 34px;
            height: 34px;
        }
        .lv-occl-v2-input {
            min-height: 40px;
        }
        .lv-occl-v2-type-row :global(button) {
            min-height: 40px;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .lv-occl-overlay .lv-occl-rect--target:not(.lv-occl-rect--revealed) {
            animation: none;
        }
    }
</style>
