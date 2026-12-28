<script lang="ts">
    import LvIcon from "@/ui/kit/LvIcon.svelte";
    import { lvSurfaceStack } from "@/libs/notice";
    import type { RiffDeck } from "@/api/riff";
    import type { SessionPurpose } from "@/core/session-purpose";

    let {
        scopeKey = $bindable("all"),
        purpose = $bindable("review" as SessionPurpose),
        decks = [],
        notebooks = [],
        current = null,
        hasSvgCanvas = false,
        isStarred = false,
        isMarkedIssue = false,
        isCramMode = false,
        actionBusy = false,
        externalExamSource = false,
        lastAnswered = null,
        reversedRecall = $bindable(false),
        canReverseRecall = true,
        zenMode = $bindable(false),
        ctxOpen = false,
        prefsOpen = false,
        hasOverrides = false,
        showMoreToolbar = $bindable(false),
        t,
        onOpenCramModal = () => {},
        onAdjustFontScale,
        onOpenCanvasInEditor,
        onToggleStar,
        onToggleMarkIssue,
        onPause,
        onUndo,
        onSkip,
        onToggleContext,
        onTogglePrefs,
        onTogglePeek,
        onOpenInEditor,
        onOpenInlineEditor,
        onRefreshCard,
        onOpenMemoEditor,
        onOpenRetireModal,
        onOpenDeleteModal,
        onOpenHelp,
        onFocusScope,
        onOpenContextMenu,
        onToggleNativeFlag,
        nativeFlagActive = false,
        onMarkEditLater,
        nativeFlagBusy = false,
        onMoveToDeck,
    }: {
        scopeKey?: string;
        purpose?: SessionPurpose;
        decks?: RiffDeck[];
        notebooks?: { id: string; name: string }[];
        current?: any;
        hasSvgCanvas?: boolean;
        isStarred?: boolean;
        isMarkedIssue?: boolean;
        isCramMode?: boolean;
        actionBusy?: boolean;
        /** 当前卡片是小驴考试题库题块：不提供物理删除入口。 */
        externalExamSource?: boolean;
        dismissBusy?: boolean;
        lastAnswered?: any;
        reversedRecall?: boolean;
        canReverseRecall?: boolean;
        zenMode?: boolean;
        ctxOpen?: boolean;
        prefsOpen?: boolean;
        hasOverrides?: boolean;
        showMoreToolbar?: boolean;
        t: any;
        onOpenCramModal?: () => void;
        onScopeChange?: () => void;
        onAdjustFontScale: (delta: number) => void;
        onOpenSessionOptions?: () => void;
        onOpenCanvasInEditor?: () => void;
        onToggleStar: () => void;
        onToggleMarkIssue: () => void;
        onPause: () => void;
        onUndo: () => void;
        onSkip: () => void;
        onToggleContext: () => void;
        onTogglePrefs: () => void;
        onTogglePeek: () => void;
        onOpenInEditor: () => void;
        onOpenInlineEditor?: () => void;
        onRefreshCard: () => void;
        onSuspendToday?: () => void;
        onOpenMemoEditor: () => void;
        onDismissCard?: () => void;
        onOpenRetireModal: () => void;
        onOpenDeleteModal?: () => void;
        onOpenHelp: () => void;
        onFocusScope?: () => void;
        onOpenContextMenu?: (e: MouseEvent) => void;
        /** 原生旗标（3.9 manageCards setFlag）：复习页直接给当前卡打/清旗标 */
        onToggleNativeFlag?: () => void;
        nativeFlagActive?: boolean;
        nativeFlagBusy?: boolean;
        /** 原生日程「稍后编辑」（setCardEditLater）：标记本卡稍后回原文修订 */
        onMarkEditLater?: () => void;
        /** V2 复习中调整当前卡片所属卡组（目标卡组 include + 来源移出）；返回 false 表示失败保持菜单 */
        onMoveToDeck?: (deckID: string) => Promise<boolean | void> | boolean | void;
    } = $props();
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = t;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    let moreMenuEl = $state<HTMLDivElement | null>(null);
    let adjustDeckOpen = $state(false);
    let deckMoveBusy = $state(false);

    $effect(() => {
        if (!showMoreToolbar) return;
        const pop = lvSurfaceStack.push({
            id: "lv-review-toolbar-more",
            type: "menu",
            dismiss: () => {
                if (!showMoreToolbar) return false;
                showMoreToolbar = false;
                return true;
            },
        });
        return () => pop();
    });

    const scopeSummaryLabel = $derived.by(() => {
        if (scopeKey === "new") return t.review?.scopeNew ?? "仅新卡";
        if (scopeKey === "old") return t.review?.scopeOld ?? "仅旧卡";
        if (scopeKey.startsWith("deck:")) {
            const id = scopeKey.slice(5);
            return decks.find(d => d.id === id)?.name ?? (t.dashboard?.decks ?? "卡组");
        }
        if (scopeKey.startsWith("notebook:")) {
            const id = scopeKey.slice(9);
            return notebooks.find(n => n.id === id)?.name ?? (t.review?.scopeNotebooks ?? "笔记本");
        }
        return t.review?.scopeAll ?? "全部卡片";
    });

    const purposeLabel = $derived(t.purpose?.[purpose]?.name ?? "");

    function handleWindowKeydown(e: KeyboardEvent) {
        if (showMoreToolbar && e.key === "Escape") {
            showMoreToolbar = false;
            e.preventDefault();
        }
    }

    function handleMoreMenuKeydown(e: KeyboardEvent) {
        if (!moreMenuEl) return;
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        const items = [...moreMenuEl.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = items.length - 1;
        else if (e.key === "ArrowDown") nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
        else if (e.key === "ArrowUp") nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
        items[nextIdx]?.focus();
    }

    export function focusScope() {
        if (onFocusScope) onFocusScope();
        else onTogglePrefs();
    }

    function handleEditClick() {
        if (hasSvgCanvas && onOpenCanvasInEditor) onOpenCanvasInEditor();
        else onOpenInEditor();
    }

    const currentDeckID = $derived.by(() => {
        const deckID = String((current as any)?.deckID ?? "").trim();
        if (deckID) return deckID;
        return scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "";
    });

    async function pickTargetDeck(deckID: string) {
        if (!onMoveToDeck || deckMoveBusy || !current) return;
        deckMoveBusy = true;
        try {
            const res = await onMoveToDeck(deckID);
            if (res !== false) {
                adjustDeckOpen = false;
                showMoreToolbar = false;
            }
        } finally {
            deckMoveBusy = false;
        }
    }

    $effect(() => {
        if (!showMoreToolbar) adjustDeckOpen = false;
    });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="lv-head-row lv-head-tools" data-prevent-swipe="true">
    <div class="lv-head-tools-scroll" data-prevent-swipe="true">
    <!-- 左侧安静的范围/目的胶囊：点击直接展开统一的“本场偏好”切换范围或目的，避免顶栏常驻两个下拉框 -->
    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-scope-summary"
        class:lv-active={prefsOpen || hasOverrides}
        title={`${t.review?.scopeTitle ?? "复习范围"}：${scopeSummaryLabel}${purposeLabel ? ` · ${purposeLabel}` : ""}（点击调整本场偏好）`}
        aria-label={t.review?.prefsTitle ?? "本场偏好"}
        aria-expanded={prefsOpen}
        onclick={onTogglePrefs}
    >
        <LvIcon name="book" size={13} />
        <span class="lv-scope-summary-text">{scopeSummaryLabel}{#if purposeLabel && purpose !== "review"} · {purposeLabel}{/if}</span>
        {#if hasOverrides}<span aria-hidden="true">●</span>{/if}
    </button>

    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-tool-btn lv-cram-btn"
        class:lv-cram-btn-active={isCramMode}
        title={isCramMode ? "⚡ 突击快刷模式中（排期保护）" : "⚡ 考前突击快刷"}
        aria-label="考前突击快刷"
        disabled={actionBusy}
        onclick={onOpenCramModal}
        data-testid="review-tb-cram-btn"
    >
        <LvIcon name="zap" size={13} />
        <span class="lv-tool-btn-label">
            {#if isCramMode}
                {tx("c1252_cards_0211", "突击中")}
            {:else}
                <span class="lv-cram-label-full">{tx("c1252_cards_0178", "考前突击快刷")}</span>
                <span class="lv-cram-label-short">{tx("c1252_cards_0212", "快刷")}</span>
            {/if}
        </span>
    </button>

    <div class="fn__flex-1"></div>

    <!-- 阶段 B · I2：顶栏右侧严格只常驻 5 个高频按钮（撤销、跳过、编辑、星标、更多） -->
    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-tool-btn"
        title={t.review?.undoTitle ?? "撤销上一张评分 (Ctrl+Z / P / Q)"}
        aria-label={t.review?.undoTitle ?? "撤销上一张评分 (Ctrl+Z / P / Q)"}
        aria-keyshortcuts="ctrl+z p q"
        disabled={actionBusy}
        onclick={onUndo}
    >
        <LvIcon name="refresh" size={13} />
        <span class="lv-tool-btn-label">{t.review?.tbUndo ?? "撤销"}</span>
    </button>

    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-tool-btn"
        title={`${t.review?.skip ?? "跳过"} (X) · 仅本场顺延，不影响智能记忆算法排期`}
        aria-label={t.review?.skip ?? "跳过"}
        aria-keyshortcuts="x 0"
        disabled={actionBusy}
        onclick={onSkip}
    >
        <LvIcon name="chevron-right" size={13} />
        <span class="lv-tool-btn-label">{t.review?.skip ?? "跳过"}</span>
    </button>

    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-tool-btn lv-edit-btn"
        title={hasSvgCanvas && onOpenCanvasInEditor
            ? (t.review?.canvasDoubleClickTip ?? "编辑画布 (E)")
            : `${t.review?.openInEditor ?? "在编辑器中打开"} (E)`}
        aria-label={hasSvgCanvas && onOpenCanvasInEditor
            ? "编辑画布"
            : (t.review?.openInEditor ?? "在编辑器中打开")}
        aria-keyshortcuts="e"
        disabled={!current || actionBusy}
        onclick={handleEditClick}
        oncontextmenu={(e) => onOpenContextMenu?.(e)}
    >
        <LvIcon name="edit" size={13} />
        <span class="lv-tool-btn-label">{hasSvgCanvas && onOpenCanvasInEditor ? (t.review?.tbEditCanvas ?? "画布") : (t.review?.tbEdit ?? "编辑")}</span>
    </button>
    </div>

    <button
        type="button"
        class="b3-button b3-button--small lv-btn-ghost lv-tool-btn lv-tool-btn--pinned"
        class:lv-btn-starred={isStarred}
        title={`${t.review?.tbStarTitle ?? "星标重点卡片"} (*)`}
        aria-label={t.review?.tbStarTitle ?? "星标重点卡片"}
        aria-keyshortcuts="*"
        aria-pressed={isStarred}
        disabled={!current || actionBusy}
        onclick={onToggleStar}
    >
        <LvIcon name="star" size={14} />
        <span class="lv-tool-btn-label">{isStarred ? (t.review?.tbStarred ?? "已星标") : (t.review?.tbStar ?? "星标")}</span>
    </button>

    <div class="lv-toolbar-more-wrap">
        <button
            type="button"
            class="b3-button b3-button--small lv-btn-ghost lv-tool-btn"
            class:lv-btn-primary={showMoreToolbar}
            title={t.review?.tbMoreDesc ?? (t.review?.tbMore ?? "更多动作")}
            aria-label={t.review?.tbMoreDesc ?? (t.review?.tbMore ?? "更多动作")}
            aria-expanded={showMoreToolbar}
            onclick={() => (showMoreToolbar = !showMoreToolbar)}
        >
            ··· <span class="lv-tool-btn-label">{t.review?.tbMore ?? "更多"}</span>
        </button>

        {#if showMoreToolbar}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div class="lv-toolbar-more-scrim" onclick={() => (showMoreToolbar = false)}></div>
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
            <div
                class="lv-toolbar-more-menu"
                role="group"
                aria-label={t.review?.tbMoreDesc ?? "更多动作"}
                bind:this={moreMenuEl}
                onkeydown={handleMoreMenuKeydown}
            >
                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    class:lv-active={prefsOpen || hasOverrides}
                    title={t.review?.prefsTitle ?? "本场偏好"}
                    onclick={() => { onTogglePrefs(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="settings" size={16} /></span>
                    <span>{t.review?.tbPrefs ?? "本场偏好"}{hasOverrides ? " ●" : ""}</span>
                </button>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    disabled={!current || actionBusy}
                    title={`${hasSvgCanvas && onOpenCanvasInEditor ? (t.review?.tbEditCanvas ?? "画布") : (t.review?.openInEditor ?? "在编辑器中打开")} (E)`}
                    aria-keyshortcuts="e"
                    data-testid="review-menu-edit-card-btn"
                    onclick={() => { handleEditClick(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="edit" size={16} /></span>
                    <span>{t.review?.tbEditCard ?? "编辑卡片"}</span>
                    <span class="lv-menu-scope">{hasSvgCanvas && onOpenCanvasInEditor ? (t.review?.tbEditCanvas ?? "画布") : (t.review?.tbEdit ?? "编辑")}</span>
                </button>

                {#if onMoveToDeck}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item"
                        class:lv-active={adjustDeckOpen}
                        disabled={!current || actionBusy || deckMoveBusy || decks.length === 0}
                        title={t.review?.tbAdjustDeckDesc ?? "把当前卡片移入其他卡组（保留其他所属卡组）"}
                        aria-expanded={adjustDeckOpen}
                        onclick={() => { adjustDeckOpen = !adjustDeckOpen; }}
                        data-testid="review-menu-adjust-deck-btn"
                    >
                        <span class="lv-menu-icon"><LvIcon name="cards" size={16} /></span>
                        <span>{t.review?.tbAdjustDeck ?? "调整所属卡组…"}</span>
                        <span class="lv-menu-scope">{adjustDeckOpen ? "▾" : "▸"}</span>
                    </button>
                    {#if adjustDeckOpen}
                        <div class="lv-toolbar-deck-picker" role="group" aria-label={t.review?.tbAdjustDeckPick ?? "选择目标卡组"} data-testid="review-deck-picker">
                            {#if decks.length === 0}
                                <span class="lv-toolbar-deck-empty">{t.review?.tbAdjustDeckEmpty ?? "暂无其他卡组"}</span>
                            {:else}
                                {#each decks as deck (deck.id)}
                                    {@const isCurrent = currentDeckID === deck.id}
                                    <button
                                        type="button"
                                        class="lv-toolbar-deck-option"
                                        class:lv-active={isCurrent}
                                        disabled={deckMoveBusy || isCurrent}
                                        onclick={() => void pickTargetDeck(deck.id)}
                                        data-testid={`review-deck-option-${deck.id}`}
                                    >
                                        <span class="lv-toolbar-deck-name">{deck.name}</span>
                                        {#if isCurrent}<span class="lv-menu-scope">{t.review?.tbAdjustDeckCurrent ?? "当前"}</span>{/if}
                                    </button>
                                {/each}
                            {/if}
                        </div>
                    {/if}
                {/if}

                {#if onToggleNativeFlag}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item"
                        class:lv-active={nativeFlagActive}
                        disabled={!current || actionBusy || nativeFlagBusy}
                        title={nativeFlagActive ? (t.review?.tbNativeFlagClear ?? "清除思源原生旗标（3.9 manageCards setFlag=0）") : (t.review?.tbNativeFlagSet ?? "给当前卡打思源原生旗标 1（与原生复习界面互通）")}
                        aria-pressed={nativeFlagActive}
                        onclick={() => { onToggleNativeFlag?.(); showMoreToolbar = false; }}
                        data-testid="review-menu-native-flag-btn"
                    >
                        <span class="lv-menu-icon"><LvIcon name="flag" size={16} /></span>
                        <span>{nativeFlagActive ? (t.review?.tbNativeFlagOn ?? "已打原生旗标") : (t.review?.tbNativeFlagOff ?? "打原生旗标")}</span>
                        <span class="lv-menu-scope">{t.review?.tbNativeFlagScope ?? "原生同步"}</span>
                    </button>
                {/if}

                {#if onMarkEditLater}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item"
                        disabled={!current || actionBusy}
                        title={t.review?.tbEditLaterDesc ?? "标记「稍后编辑」：原生 3.9 会把这张卡放进稍后修订清单，不影响排期"}
                        onclick={() => { onMarkEditLater?.(); showMoreToolbar = false; }}
                        data-testid="review-menu-edit-later-btn"
                    >
                        <span class="lv-menu-icon"><LvIcon name="edit" size={16} /></span>
                        <span>{t.review?.tbEditLater ?? "标记稍后编辑"}</span>
                    </button>
                {/if}

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    class:lv-active={isCramMode}
                    disabled={actionBusy}
                    title={t.review?.tbCramTitle ?? "考前突击快刷"}
                    onclick={() => { onOpenCramModal(); showMoreToolbar = false; }}
                    data-testid="review-menu-cram-btn"
                >
                    <span class="lv-menu-icon"><LvIcon name="zap" size={16} /></span>
                    <span>{isCramMode ? (t.review?.tbCramActive ?? "突击快刷中（排期保护）") : (t.review?.tbCram ?? "考前突击快刷…")}</span>
                </button>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    disabled={actionBusy}
                    title={t.review?.pauseTitle ?? "暂停这场复习（保留当前进度与队列返回今日）"}
                    aria-label={t.review?.pauseTitle ?? "暂停这场复习"}
                    onclick={() => { onPause(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="moon" size={16} /></span>
                    <span>{t.review?.tbPause ?? "暂停本场"}</span>
                    <span class="lv-menu-scope">{tx("c1252_cards_0213", "保留进度")}</span>
                </button>

                <!-- 20261117-03：复习界面快捷删卡与删块操作 -->
                <button
                    type="button"
                    class="lv-toolbar-menu-item lv-menu-danger"
                    disabled={!current || actionBusy}
                    title={externalExamSource
                        ? "卡片处置与移出：今天不学 / 归档隐藏 / 取消闪卡（保留考试题目）"
                        : "卡片处置与移出：今天不学 / 归档隐藏 / 取消制卡（保留正文） / 物理删除原块"}
                    onclick={() => { onOpenRetireModal(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="ban" size={16} /></span>
                    <span>{t.review?.retireCard ?? "卡片处置（删卡/删块）…"}</span>
                    <span class="lv-menu-scope">{externalExamSource ? "取消/隐藏" : "取消/删块/隐藏"}</span>
                </button>

                {#if onOpenDeleteModal && !externalExamSource}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item lv-menu-danger"
                        disabled={!current || actionBusy}
                        title="从思源笔记中永久物理删除原笔记块及全部正文（二次确认）"
                        onclick={() => { onOpenDeleteModal(); showMoreToolbar = false; }}
                    >
                        <span class="lv-menu-icon"><LvIcon name="close" size={16} /></span>
                        <span>{tx("c1252_cards_0214", "物理删除原笔记块…")}</span>
                        <span class="lv-menu-scope">{tx("c1252_cards_0215", "高危")}</span>
                    </button>
                {/if}

                <div class="lv-toolbar-menu-divider"></div>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    class:lv-active={isMarkedIssue}
                    disabled={!current || actionBusy || isMarkedIssue}
                    title={isMarkedIssue ? (t.review?.issueMarked ?? "已标记疑问") : (t.review?.tbMarkIssue ?? "标记疑问")}
                    aria-label={t.review?.tbMarkIssue ?? "标记疑问"}
                    aria-pressed={isMarkedIssue}
                    onclick={() => { onToggleMarkIssue(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="flag" size={16} /></span>
                    <span>{isMarkedIssue ? (t.review?.issueMarked ?? "已标记疑问") : (t.review?.tbMarkIssue ?? "标记疑问")}</span>
                </button>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    disabled={!current || actionBusy}
                    title={`${t.review?.tbMemo ?? "助记便签"} (M)`}
                    aria-keyshortcuts="m"
                    onclick={() => { onOpenMemoEditor(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="lightbulb" size={16} /></span>
                    <span>{t.review?.tbMemo ?? "助记便签"}</span>
                </button>

                {#if onOpenInlineEditor}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item"
                        disabled={!current || actionBusy}
                        title="原地快捷修卡 / 划词转挖空 (Shift+E)"
                        aria-keyshortcuts="Shift+E"
                        data-testid="review-inline-edit-btn"
                        onclick={() => { onOpenInlineEditor(); showMoreToolbar = false; }}
                    >
                        <span class="lv-menu-icon"><LvIcon name="edit" size={16} /></span>
                        <span>{tx("c1252_cards_0216", "原地快捷修卡 (Shift+E)")}</span>
                        <span class="lv-menu-scope">{tx("c1252_cards_0217", "不离场")}</span>
                    </button>
                {/if}

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    class:lv-active={ctxOpen}
                    title={t.review?.ctxToggle ?? "查看来源上下文"}
                    onclick={() => { onToggleContext(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="book" size={16} /></span>
                    <span>{t.review?.tbCtx ?? "来源上下文"}</span>
                </button>

                {#if canReverseRecall}
                    <button
                        type="button"
                        class="lv-toolbar-menu-item"
                        class:lv-active={reversedRecall}
                        title={t.review?.enableReversed ?? "翻转问答自测 (R)"}
                        aria-keyshortcuts="r"
                        onclick={() => { if (!canReverseRecall) return; reversedRecall = !reversedRecall; showMoreToolbar = false; }}
                    >
                        <span class="lv-menu-icon"><LvIcon name="refresh" size={16} /></span>
                        <span>{reversedRecall ? (t.review?.cancelReversed ?? "恢复正常顺序") : (t.review?.enableReversed ?? "翻转问答自测 (R)")}</span>
                    </button>
                {/if}

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    class:lv-active={zenMode}
                    title="沉浸专注模式 (Z)"
                    aria-keyshortcuts="z"
                    onclick={() => { zenMode = !zenMode; showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="eye" size={16} /></span>
                    <span>{zenMode ? "退出专注模式 (Z)" : "沉浸专注模式 (Z)"}</span>
                </button>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    disabled={!lastAnswered}
                    title={`${t.review?.peekPrev ?? "回看上一张"} ([)`}
                    aria-keyshortcuts="["
                    onclick={() => { onTogglePeek(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="eye" size={16} /></span>
                    <span>{t.review?.peekPrev ?? "回看上一张"}</span>
                </button>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    title={t.review?.refreshCard ?? "刷新当前卡面"}
                    onclick={() => { onRefreshCard(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="refresh" size={16} /></span>
                    <span>{t.review?.tbRefresh ?? "刷新卡面"}</span>
                </button>

                <div class="lv-toolbar-font-row" role="group" aria-label={t.review?.fontScaleTitle ?? "调整卡面字号"}>
                    <span class="lv-toolbar-font-label">{t.review?.fontScaleTitle ?? "卡面字号"}</span>
                    <div class="fn__flex-1"></div>
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-font-btn" title="缩小卡面字号" aria-label="缩小卡面字号" onclick={() => onAdjustFontScale(-0.1)}>A−</button>
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-font-btn" title="放大卡面字号" aria-label="放大卡面字号" onclick={() => onAdjustFontScale(0.1)}>A+</button>
                </div>

                <div class="lv-toolbar-menu-divider"></div>

                <button
                    type="button"
                    class="lv-toolbar-menu-item"
                    title={t.review?.helpTitle ?? "快捷键帮助"}
                    aria-keyshortcuts="?"
                    onclick={() => { onOpenHelp(); showMoreToolbar = false; }}
                >
                    <span class="lv-menu-icon"><LvIcon name="question" size={16} /></span>
                    <span>{t.review?.tbHelp ?? "快捷键帮助 (?)"}</span>
                </button>
            </div>
        {/if}
    </div>
</div>

<style lang="scss">
    .lv-head-tools {
        display: flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        min-width: 0;
        width: 100%;
        flex-wrap: nowrap;

        .lv-head-tools-scroll {
            display: flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 2);
            flex: 1 1 0;
            min-width: 0;
            flex-wrap: nowrap;
            overflow-x: auto;
            scrollbar-width: none;
            -webkit-overflow-scrolling: touch;

            &::-webkit-scrollbar {
                display: none;
            }
        }

        .b3-button,
        .lv-tool-btn,
        .lv-scope-summary,
        .lv-font-btn,
        .lv-toolbar-menu-item {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .lv-scope-summary {
            height: 28px;
            min-height: 28px;
            max-width: 220px;
            box-sizing: border-box;
            padding: 0 calc(var(--lv-space-unit) * 3 + var(--lv-space-hairline));
            border-radius: var(--lv-r-pill);
            background: color-mix(in srgb, var(--lv-color-surface) 92%, transparent);
            border: 1px solid var(--lv-border);
            color: var(--lv-color-text-muted);
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1.5);
            font-size: var(--lv-type-meta-size);
            white-space: nowrap;
            flex-shrink: 0;
            box-shadow: 0 1px 2px color-mix(in srgb, black 3%, transparent);
            transition: background-color var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), transform var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

            .lv-scope-summary-text {
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            &:hover,
            &.lv-active {
                border-color: var(--lv-color-brand);
                color: var(--lv-color-brand);
                background: color-mix(in srgb, var(--lv-color-brand) 6%, var(--lv-color-surface));
            }
        }

        .lv-tool-btn {
            height: 28px;
            box-sizing: border-box;
            padding: 0 calc(var(--lv-space-unit) * 3 + var(--lv-space-hairline));
            border-radius: var(--lv-r-pill);
            background: var(--lv-color-surface);
            border: 1px solid var(--lv-border);
            color: var(--lv-color-text-muted);
            white-space: nowrap;
            flex-shrink: 0;
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
            font-size: var(--lv-type-meta-size);
            box-shadow: 0 1px 2px color-mix(in srgb, black 3%, transparent);
            transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

            &:hover:not(:disabled) {
                border-color: var(--lv-color-brand);
                color: var(--lv-color-brand);
                background: color-mix(in srgb, var(--lv-color-brand) 6%, var(--lv-color-surface));
            }

            &.lv-cram-btn {
                color: var(--lv-color-warning);
                :global(svg) {
                    color: var(--lv-color-warning);
                }

                .lv-cram-label-short {
                    display: none;
                }

                @media (max-width: 900px) {
                    .lv-cram-label-full { display: none; }
                    .lv-cram-label-short { display: inline; }
                }
                @container (max-width: 900px) {
                    .lv-cram-label-full { display: none; }
                    .lv-cram-label-short { display: inline; }
                }

                &:hover:not(:disabled) {
                    border-color: var(--lv-color-warning);
                    color: var(--lv-color-on-warning-soft);
                    background: var(--lv-warn-soft);
                }

                &.lv-cram-btn-active {
                    border-color: var(--lv-color-warning);
                    background: var(--lv-warn-soft);
                    color: var(--lv-color-on-warning-soft);
                    font-weight: var(--lv-fw-semibold, 600);
                }
            }
        }

        .lv-toolbar-more-wrap {
            position: relative;
            flex-shrink: 0;
        }

        .lv-toolbar-more-scrim {
            position: fixed;
            inset: 0;
            z-index: var(--lv-z-popover);
            background: transparent;
        }

        .lv-toolbar-more-menu {
            position: absolute;
            top: calc(100% + var(--lv-sp-2));
            right: 0;
            z-index: calc(var(--lv-z-popover) + 1);
            min-width: 200px;
            max-width: min(260px, calc(100vw - 24px));
            max-height: min(68vh, 420px);
            max-height: min(68dvh, 420px);
            overflow-y: auto;
            padding: var(--lv-sp-2);
            border: 1px solid var(--lv-border);
            border-radius: var(--lv-r-m);
            background: var(--lv-color-surface);
            box-shadow: var(--lv-shadow-float);
            display: flex;
            flex-direction: column;
            gap: calc(var(--lv-space-unit) * 1);
            animation: lv-modal-pop var(--lv-dur-1) var(--lv-ease);
        }

        .lv-toolbar-menu-item {
            display: flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 2);
            padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 3);
            border: none;
            background: transparent;
            color: var(--lv-color-text);
            font-size: var(--lv-type-control-size);
            border-radius: var(--lv-r-s);
            cursor: pointer;
            text-align: left;
            width: 100%;
            transition: background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);

            &:hover:not(:disabled) {
                background: var(--lv-surface-hover);
                color: var(--lv-color-brand);
            }
            &:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }
            &.lv-active {
                color: var(--lv-color-brand);
                font-weight: var(--lv-fw-semibold);
                background: var(--lv-primary-soft);
            }

            .lv-menu-scope {
                margin-left: auto;
                font-size: var(--lv-type-meta-size);
                color: var(--lv-color-text-muted);
                font-weight: var(--lv-fw-normal, 400);
                white-space: nowrap;
            }
        }

        .lv-toolbar-font-row {
            display: flex;
            align-items: center;
            gap: var(--lv-sp-1);
            padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 3);
            font-size: var(--lv-type-control-size);
            color: var(--lv-color-text-muted);

            .lv-font-btn {
                min-width: 30px;
                height: 24px;
                padding: 0 calc(var(--lv-space-unit) * 2);
            }
        }

        .lv-toolbar-menu-divider {
            height: 1px;
            background: var(--lv-border);
            margin: calc(var(--lv-space-unit) * 1) 0;
        }

        .lv-toolbar-deck-picker {
            display: flex;
            flex-direction: column;
            gap: calc(var(--lv-space-unit) * 0.5);
            margin: 0 0 calc(var(--lv-space-unit) * 1);
            padding: calc(var(--lv-space-unit) * 1);
            border-radius: var(--lv-r-s);
            background: color-mix(in srgb, var(--lv-color-text) 3%, transparent);
            max-height: 200px;
            overflow-y: auto;
        }

        .lv-toolbar-deck-option {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: var(--lv-sp-2);
            width: 100%;
            min-height: 36px;
            padding: calc(var(--lv-space-unit) * 1.5) calc(var(--lv-space-unit) * 2);
            border: none;
            border-radius: var(--lv-r-s);
            background: transparent;
            color: var(--lv-color-text);
            font-size: var(--lv-type-control-size);
            text-align: left;
            cursor: pointer;
            transition: background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);

            &:hover:not(:disabled) {
                background: var(--lv-surface-hover);
                color: var(--lv-color-brand);
            }
            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
            &:disabled {
                opacity: 0.55;
                cursor: not-allowed;
            }
            &.lv-active {
                color: var(--lv-color-brand);
                font-weight: var(--lv-fw-semibold);
            }
        }

        .lv-toolbar-deck-name {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .lv-toolbar-deck-empty {
            padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 3);
            font-size: var(--lv-type-meta-size);
            color: var(--lv-color-text-muted);
        }

        .lv-menu-icon {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            opacity: 0.75;
        }

        .lv-menu-danger {
            color: var(--lv-color-danger) !important;
            &:hover:not(:disabled) {
                background: var(--lv-danger-soft) !important;
                color: var(--lv-color-danger) !important;
            }
        }
    }

    @media (max-width: 680px) {
        .lv-head-tools {
            position: relative;
            z-index: 2;
            gap: 8px;
            flex-wrap: nowrap;
            justify-content: flex-start;
            .lv-head-tools-scroll {
                gap: 8px;
                flex: 1 1 auto;
                min-width: 0;
                overflow: visible;
            }
            .lv-scope-summary {
                position: relative;
                max-width: 132px;
                min-width: 0;
                flex: 0 1 auto;
                height: 36px !important;
                min-height: 36px !important;
                padding: 0 6px;
                overflow: visible;
                .lv-scope-summary-text {
                    display: block;
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }
                &::after {
                    content: "";
                    position: absolute;
                    left: 0;
                    top: 50%;
                    width: 100%;
                    height: 44px;
                    transform: translateY(-50%);
                }
            }
            /* 闪卡-M 返修：36px 视觉 + 8px 间距 = 44px 节距（热区边界零重叠），overflow 放开避免 ::after 被裁 */
            .lv-tool-btn-label { display: inline; }
            .lv-tool-btn {
                position: relative;
                overflow: visible !important;
                box-sizing: border-box;
                min-width: 36px !important;
                min-height: 36px !important;
                height: 36px !important;
                padding: 0 6px !important;
                justify-content: center;
                gap: calc(var(--lv-space-unit) * 1);
                flex-shrink: 0;
                &::after {
                    content: "";
                    position: absolute;
                    left: 50%;
                    top: 50%;
                    width: 44px;
                    height: 44px;
                    transform: translate(-50%, -50%);
                }
            }
            .lv-tool-btn:not(.lv-cram-btn) {
                width: 36px;
                padding: 0 !important;
            }
            .lv-tool-btn:not(.lv-cram-btn) .lv-tool-btn-label { display: none; }
            .lv-cram-btn {
                width: auto;
                padding: 0 6px !important;
                gap: 2px;
            }
            /* 窄屏把低频「编辑」收进更多菜单（review-menu-edit-card-btn 常驻可达） */
            .lv-edit-btn { display: none !important; }
            .lv-toolbar-menu-item { min-height: 44px; }
            .lv-toolbar-deck-option { min-height: 44px; }
        }
    }
    @container (max-width: 680px) {
        .lv-head-tools {
            position: relative;
            z-index: 2;
            gap: 8px;
            flex-wrap: nowrap;
            justify-content: flex-start;
            .lv-head-tools-scroll {
                gap: 8px;
                flex: 1 1 auto;
                min-width: 0;
                overflow: visible;
            }
            .lv-scope-summary {
                position: relative;
                max-width: 132px;
                min-width: 0;
                flex: 0 1 auto;
                height: 36px !important;
                min-height: 36px !important;
                padding: 0 6px;
                overflow: visible;
                .lv-scope-summary-text {
                    display: block;
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }
                &::after {
                    content: "";
                    position: absolute;
                    left: 0;
                    top: 50%;
                    width: 100%;
                    height: 44px;
                    transform: translateY(-50%);
                }
            }
            /* 闪卡-M 返修：36px 视觉 + 8px 间距 = 44px 节距（热区边界零重叠），overflow 放开避免 ::after 被裁 */
            .lv-tool-btn-label { display: inline; }
            .lv-tool-btn {
                position: relative;
                overflow: visible !important;
                box-sizing: border-box;
                min-width: 36px !important;
                min-height: 36px !important;
                height: 36px !important;
                padding: 0 6px !important;
                justify-content: center;
                gap: calc(var(--lv-space-unit) * 1);
                flex-shrink: 0;
                &::after {
                    content: "";
                    position: absolute;
                    left: 50%;
                    top: 50%;
                    width: 44px;
                    height: 44px;
                    transform: translate(-50%, -50%);
                }
            }
            .lv-tool-btn:not(.lv-cram-btn) {
                width: 36px;
                padding: 0 !important;
            }
            .lv-tool-btn:not(.lv-cram-btn) .lv-tool-btn-label { display: none; }
            .lv-cram-btn {
                width: auto;
                padding: 0 6px !important;
                gap: 2px;
            }
            /* 窄屏把低频「编辑」收进更多菜单（review-menu-edit-card-btn 常驻可达） */
            .lv-edit-btn { display: none !important; }
            .lv-toolbar-menu-item { min-height: 44px; }
            .lv-toolbar-deck-option { min-height: 44px; }
        }
    }
    @media (max-width: 340px) {
        .lv-head-tools {
            gap: 8px;
            .lv-cram-btn {
                min-width: 36px !important;
                width: 36px;
                padding: 0 !important;
                .lv-tool-btn-label { display: none; }
            }
        }
    }
    @container (max-width: 340px) {
        .lv-head-tools {
            gap: 8px;
            .lv-cram-btn {
                min-width: 36px !important;
                width: 36px;
                padding: 0 !important;
                .lv-tool-btn-label { display: none; }
            }
        }
    }
</style>
