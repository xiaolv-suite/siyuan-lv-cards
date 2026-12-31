<script lang="ts">
    import LvIcon from "../kit/LvIcon.svelte";
    import type { ReviewBreadcrumbChain } from "@/core/review-breadcrumbs";

    interface Props {
        breadcrumbs?: ReviewBreadcrumbChain | null;
        hpath?: string;
        hideParentPath?: boolean;
        t: any;
        onToggleContext?: () => void;
        onToggleParentPath?: () => void;
        onOpenInEditor?: (targetId?: string) => void;
        onLocateHeading?: (headingId: string) => void;
        /** 默认点击：在右侧分屏打开整篇并定位（生产入口）。缺省回退 onPreviewSource。 */
        onOpenBeside?: (targetId: string, trigger: HTMLElement) => void;
        /** 眼睛按钮：插件内只读预览面板（整篇 + 定位）；targetId 为空时由宿主回退当前卡片块 */
        onPreviewSource?: (targetId: string, trigger: HTMLElement) => void;
        onContextMenu?: (e: MouseEvent) => void;
    }

    let {
        breadcrumbs = null,
        hpath = "",
        hideParentPath = $bindable(false),
        t,
        onToggleContext = () => {},
        onToggleParentPath = () => {},
        onOpenInEditor = () => {},
        onLocateHeading,
        onOpenBeside,
        onPreviewSource,
        onContextMenu,
    }: Props = $props();

    function handleToggleParent(e: MouseEvent | KeyboardEvent) {
        e.stopPropagation();
        hideParentPath = !hideParentPath;
        onToggleParentPath();
    }

    function handleNodeClick(e: Event, targetId: string) {
        if (!targetId) return;
        e.stopPropagation();
        const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
        // msg#11097：默认点击在右侧分屏打开整篇并定位；只读预览由眼睛按钮进入。
        if (onOpenBeside && trigger) {
            onOpenBeside(targetId, trigger);
        } else if (onPreviewSource && trigger) {
            onPreviewSource(targetId, trigger);
        } else if (onOpenInEditor) {
            onOpenInEditor(targetId);
        } else if (onLocateHeading) {
            onLocateHeading(targetId);
        }
    }

    function handleNodeKeydown(e: KeyboardEvent, targetId: string) {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        handleNodeClick(e, targetId);
    }

    function handleOpenInEditor(e: MouseEvent) {
        e.stopPropagation();
        const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
        const modifier = e.altKey || e.metaKey || e.ctrlKey;
        // 定位按钮默认整篇打开；Alt/Cmd/Ctrl+点击才打开块预览
        if (modifier && onPreviewSource && trigger) {
            onPreviewSource("", trigger);
        } else if (onOpenInEditor) {
            onOpenInEditor();
        } else if (onPreviewSource && trigger) {
            onPreviewSource("", trigger);
        }
    }

    /** 眼睛按钮：只读预览入口（与 Alt/Cmd+点击等价） */
    function handlePreview(e: MouseEvent) {
        e.stopPropagation();
        const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
        if (!onPreviewSource || !trigger) return;
        onPreviewSource("", trigger);
    }
</script>

{#if breadcrumbs && breadcrumbs.nodes.length > 0}
    <!-- 汲取自闪卡小助手 ZY 与 RemNote：卡面来源文档知识语境层级面包屑 -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-card-source-breadcrumb"
        title={(breadcrumbs.formattedText || hpath) + " · " + (t.review?.breadcrumbHint ?? "点击查阅来源文档上下文")}
        onclick={onToggleContext}
        data-testid="review-breadcrumbs-btn"
    >
        <div
            class="lv-breadcrumb-btn"
            title={(breadcrumbs.formattedText || hpath) + " · " + (t.review?.breadcrumbHint ?? "点击查阅来源文档上下文")}
            data-testid="review-breadcrumb-locate-btn"
        >
            <span class="lv-breadcrumb-icon"><LvIcon name="book" size={14} /></span>
            <span class="lv-breadcrumb-text">
                {#each (hideParentPath && breadcrumbs.nodes.length > 1 ? [breadcrumbs.nodes[breadcrumbs.nodes.length - 1]] : breadcrumbs.nodes) as node, idx (node.id + ":" + idx)}
                    {#if idx > 0}<span class="lv-breadcrumb-sep" aria-hidden="true">❯</span>{/if}
                    {#if node.targetId}
                        <span
                            class="lv-breadcrumb-node is-clickable"
                            role="button"
                            tabindex="0"
                            title="{node.fullTitle} · {t.review?.openSourceHint ?? '点击在右侧打开整篇并定位该段'}"
                            onclick={(e) => handleNodeClick(e, node.targetId)}
                            onkeydown={(e) => handleNodeKeydown(e, node.targetId)}
                        >{node.displayTitle}</span>
                    {:else}
                        <span class="lv-breadcrumb-node" title={node.fullTitle}>{node.displayTitle}</span>
                    {/if}
                {/each}
            </span>
        </div>
        {#if breadcrumbs.nodes.length > 1}
            <button
                type="button"
                class="lv-breadcrumb-toggle"
                title={hideParentPath ? (t.review?.breadcrumbShowParent ?? "显示完整父路径") : (t.review?.breadcrumbHideParent ?? "隐藏父路径（仅保留末级文档）")}
                aria-label={hideParentPath ? (t.review?.breadcrumbShowParent ?? "显示完整父路径") : (t.review?.breadcrumbHideParent ?? "隐藏父路径（仅保留末级文档）")}
                onclick={handleToggleParent}
            >
                <LvIcon name={hideParentPath ? "chevron-right" : "chevron-left"} size={11} />
            </button>
        {/if}
        {#if onPreviewSource}
            <button
                type="button"
                class="lv-breadcrumb-locate-btn"
                title={t.review?.previewHint ?? "只读预览 · 上下文"}
                aria-label={t.review?.previewHint ?? "只读预览 · 上下文"}
                onclick={handlePreview}
                data-testid="review-preview-source-btn"
            >
                <LvIcon name="eye" size={12} />
            </button>
        {/if}
        <button
            type="button"
            class="lv-breadcrumb-locate-btn"
            title={(t.review?.locateInSiYuan ?? "在思源中定位原块") + "（" + (t.review?.previewHint ?? "Alt/Cmd+点击预览") + "）"}
            aria-label={t.review?.locateInSiYuan ?? "在思源中定位原块"}
            onclick={handleOpenInEditor}
            oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenu?.(e); }}
            data-testid="review-locate-source-btn"
        >
            <LvIcon name="edit" size={12} />
        </button>
    </div>
{:else if hpath}
    <!-- 汲取自闪卡小助手 ZY 与 RemNote：卡面来源文档知识语境面包屑 -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-card-source-breadcrumb"
        title={t.review?.breadcrumbHint ?? "点击查阅来源文档上下文"}
        onclick={onToggleContext}
        data-testid="review-breadcrumbs-btn"
    >
        <div
            class="lv-breadcrumb-btn"
            title={t.review?.breadcrumbHint ?? "点击查阅来源文档上下文"}
            data-testid="review-breadcrumb-locate-btn"
        >
            <span class="lv-breadcrumb-icon"><LvIcon name="book" size={14} /></span>
            <span class="lv-breadcrumb-text">{hpath}</span>
        </div>
        {#if onPreviewSource}
            <button
                type="button"
                class="lv-breadcrumb-locate-btn"
                title={t.review?.previewHint ?? "只读预览 · 上下文"}
                aria-label={t.review?.previewHint ?? "只读预览 · 上下文"}
                onclick={handlePreview}
                data-testid="review-preview-source-btn"
            >
                <LvIcon name="eye" size={12} />
            </button>
        {/if}
        <button
            type="button"
            class="lv-breadcrumb-locate-btn"
            title={(t.review?.locateInSiYuan ?? "在思源中定位原块") + "（" + (t.review?.previewHint ?? "Alt/Cmd+点击预览") + "）"}
            aria-label={t.review?.locateInSiYuan ?? "在思源中定位原块"}
            onclick={handleOpenInEditor}
            oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); onContextMenu?.(e); }}
            data-testid="review-locate-source-btn"
        >
            <LvIcon name="edit" size={12} />
        </button>
    </div>
{/if}

<style lang="scss">
    .lv-card-source-breadcrumb {
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 1);
        max-width: min(calc(100% - var(--lv-sp-2)), 560px);
        min-height: 28px;
        box-sizing: border-box;
        padding: 2px 10px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill);
        background: color-mix(in srgb, var(--lv-color-canvas) 85%, transparent);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        margin-bottom: 4px;
        margin-right: var(--lv-sp-2);
        box-shadow: var(--lv-shadow-1);
        user-select: none;
        -webkit-user-select: none;
        transition: background var(--lv-dur-1) var(--lv-ease),
            color var(--lv-dur-1) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease);

        &:hover {
            border-color: var(--lv-primary-border);
        }

        @media (max-width: 680px) {
            max-width: min(calc(100% - 8px), 340px);
            margin-bottom: 6px;
            padding: 2px 8px;
            .lv-breadcrumb-node {
                max-width: 85px;
                font-size: var(--lv-type-meta-size);
            }
        }

        .lv-breadcrumb-btn {
            background: transparent;
            border: none;
            padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 2);
            margin: 0;
            font: inherit;
            color: inherit;
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 2);
            overflow: hidden;
            min-width: 0;

            &:hover {
                color: var(--lv-color-brand);
            }

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-radius: var(--lv-r-pill);
            }
        }

        .lv-breadcrumb-icon {
            font-size: var(--lv-type-control-size);
            flex-shrink: 0;
            color: var(--lv-color-brand);
            opacity: 0.85;
            display: inline-flex;
            align-items: center;
        }
        .lv-breadcrumb-text {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
            min-width: 0;
        }
        .lv-breadcrumb-node {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-width: 150px;
            transition: color var(--lv-dur-1) var(--lv-ease);

            &.is-clickable {
                cursor: pointer;
                border-radius: 4px;
                padding: 1px 4px;
                margin: -1px -4px;

                &:hover {
                    color: var(--lv-color-brand);
                    background: color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
                    text-decoration: underline;
                    text-underline-offset: 2px;
                }

                &:focus-visible {
                    outline: none;
                    box-shadow: var(--lv-focus-ring);
                }
            }
        }
        .lv-breadcrumb-sep {
            opacity: 0.45;
            font-size: var(--lv-type-caption-size);
            font-weight: var(--lv-fw-regular, 400);
            padding: 0 var(--lv-space-hairline);
        }
        .lv-breadcrumb-toggle {
            background: transparent;
            border: none;
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            min-width: 28px;
            min-height: 28px;
            box-sizing: border-box;
            opacity: 0.6;
            padding: calc(var(--lv-space-unit) * 1);
            border-radius: var(--lv-r-circle);
            color: inherit;
            transition: opacity var(--lv-dur-1) var(--lv-ease), background-color var(--lv-dur-1) var(--lv-ease);

            &:hover {
                opacity: 1;
                background-color: color-mix(in srgb, var(--lv-color-brand) 15%, transparent);
                color: var(--lv-color-brand);
            }

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                opacity: 1;
            }
        }
        .lv-breadcrumb-locate-btn {
            background: transparent;
            border: none;
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            opacity: 0.6;
            min-width: 28px;
            min-height: 28px;
            box-sizing: border-box;
            padding: calc(var(--lv-space-unit) * 1);
            border-radius: var(--lv-r-circle);
            color: inherit;
            transition: opacity var(--lv-dur-1) var(--lv-ease), background-color var(--lv-dur-1) var(--lv-ease);

            &:hover {
                opacity: 1;
                background-color: color-mix(in srgb, var(--lv-color-brand) 15%, transparent);
                color: var(--lv-color-brand);
            }

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                opacity: 1;
            }
        }
    }
    @media (max-width: 680px), (pointer: coarse) {
        .lv-card-source-breadcrumb :is(.lv-breadcrumb-btn, .lv-breadcrumb-toggle, .lv-breadcrumb-locate-btn) {
            min-width: 44px !important;
            min-height: 44px !important;
        }
        /* topic#149：可点面包屑节点（如“示例卡”）真实盒模型 ≥44×44，借用外层已 44px 的行高不撑大头部 */
        .lv-card-source-breadcrumb .lv-breadcrumb-node.is-clickable {
            display: inline-block;
            box-sizing: border-box;
            min-width: 44px;
            height: 44px;
            line-height: 44px;
            padding: 0 6px;
            margin: -11px -6px;
            max-width: calc(85px + 12px);
            text-align: center;
            vertical-align: middle;
        }
    }
    :global(.lv-mobile) .lv-card-source-breadcrumb :is(.lv-breadcrumb-toggle, .lv-breadcrumb-locate-btn),
    :global([data-mobile="true"]) .lv-card-source-breadcrumb :is(.lv-breadcrumb-toggle, .lv-breadcrumb-locate-btn) {
        min-width: 44px !important;
        min-height: 44px !important;
    }
</style>
