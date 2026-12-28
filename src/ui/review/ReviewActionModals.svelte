<script lang="ts">
    import LvIcon from "@/ui/kit/LvIcon.svelte";
    import { trapFocus } from "@/libs/focus-trap";

    let {
        t,
        showPauseModal = false,
        showSessionOptionsModal = false,
        showMemoEditor = false,
        showRetireModal = false,
        showDeleteModal = false,
        zoomedImage = null,
        reviewedCount = 0,
        skippedCount = 0,
        tempAnswerVariant = "normal",
        memoDraft = "",
        memoSaving = false,
        retireBusy = false,
        dismissBusy = false,
        deleteBusy = false,
        externalExamSource = false,
        onClosePause,
        onConfirmPause,
        onCloseSessionOptions,
        onApplySessionOptions,
        onCloseMemoEditor,
        onSaveMemo,
        onCloseRetireModal,
        onConfirmRetire,
        onUnmakeCard,
        onSuspendToday,
        onDismissCard,
        onCloseDeleteModal,
        onConfirmDeleteBlock,
        onCloseZoomedImage,
    }: {
        t: any;
        showPauseModal?: boolean;
        showSessionOptionsModal?: boolean;
        showMemoEditor?: boolean;
        showRetireModal?: boolean;
        showDeleteModal?: boolean;
        zoomedImage?: { src: string; alt?: string } | null;
        reviewedCount?: number;
        skippedCount?: number;
        tempAnswerVariant?: "normal" | "choice" | "typing";
        memoDraft?: string;
        memoSaving?: boolean;
        retireBusy?: boolean;
        dismissBusy?: boolean;
        deleteBusy?: boolean;
        /** 当前卡片是小驴考试题库题块（零拷贝推送）：取消制卡需保留题目数据且禁止物理删除。 */
        externalExamSource?: boolean;
        onClosePause: () => void;
        onConfirmPause: () => void;
        onCloseSessionOptions: () => void;
        onApplySessionOptions: (variant: "normal" | "choice" | "typing") => void;
        onCloseMemoEditor: () => void;
        onSaveMemo: (memo: string) => void;
        onCloseRetireModal: () => void;
        onConfirmRetire: () => void;
        onUnmakeCard?: () => void;
        onSuspendToday?: () => void;
        onDismissCard?: () => void;
        onCloseDeleteModal?: () => void;
        onConfirmDeleteBlock?: () => void;
        onCloseZoomedImage: () => void;
    } = $props();
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = t;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    let confirmingDeleteBlock = $state(false);
    let backdropPointerDownTarget: EventTarget | null = null;

    function handleBackdropPointerDown(e: PointerEvent) {
        backdropPointerDownTarget = e.target;
    }

    function handleBackdropPointerEnd() {
        setTimeout(() => {
            backdropPointerDownTarget = null;
        }, 0);
    }

    function shouldCloseBackdrop(e: MouseEvent): boolean {
        const target = backdropPointerDownTarget;
        backdropPointerDownTarget = null;
        if (e.target !== e.currentTarget) return false;
        return target === null || target === e.currentTarget;
    }

    // 灯箱缩放与平移状态
    let imgScale = $state(1);
    let imgPanX = $state(0);
    let imgPanY = $state(0);
    let isDraggingImg = $state(false);
    let dragStartX = 0;
    let dragStartY = 0;
    let lightboxEl = $state<HTMLElement | null>(null);

    const cancelLabel = $derived(
        (typeof window !== "undefined" && (window as any).siyuan?.languages?.cancel)
            ? (window as any).siyuan.languages.cancel
            : "Cancel"
    );

    $effect(() => {
        if (!zoomedImage || !lightboxEl) return;
        const trap = trapFocus(lightboxEl, { onEscape: onCloseZoomedImage, restoreOnRelease: false, surfaceId: "lv-review-lightbox" });
        return () => trap.release();
    });

    $effect(() => {
        if (zoomedImage) {
            imgScale = 1;
            imgPanX = 0;
            imgPanY = 0;
        }
    });

    function onLightboxWheel(e: WheelEvent) {
        e.preventDefault();
        const delta = e.deltaY > 0 ? -0.15 : 0.15;
        imgScale = Math.min(4, Math.max(0.5, Math.round((imgScale + delta) * 100) / 100));
    }

    function onLightboxPointerDown(e: PointerEvent) {
        if (e.button !== 0) return;
        isDraggingImg = true;
        dragStartX = e.clientX - imgPanX;
        dragStartY = e.clientY - imgPanY;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    }

    function onLightboxPointerMove(e: PointerEvent) {
        if (!isDraggingImg) return;
        imgPanX = e.clientX - dragStartX;
        imgPanY = e.clientY - dragStartY;
    }

    function onLightboxPointerUp() {
        isDraggingImg = false;
    }

    function onImageDblClick() {
        imgScale = 1;
        imgPanX = 0;
        imgPanY = 0;
    }
</script>

{#if showPauseModal}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop lv-glass"
        tabindex="-1"
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e)) onClosePause();
        }}
    >
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="lv-pause-dialog lv-card2" role="dialog" aria-modal="true" aria-label={t.review?.pauseTitle ?? "暂停这场复习"} tabindex="-1" use:trapFocus={{ onEscape: onClosePause, surfaceId: "lv-review-pause" }} onclick={(e) => e.stopPropagation()}>
            <div class="lv-help-head">
                <span style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-title-size)">{t.review?.pauseTitle ?? "暂停这场复习"}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" aria-label={cancelLabel} onclick={onClosePause}><LvIcon name="close" size={13} /></button>
            </div>
            <div style="padding: var(--lv-sp-3) 0">
                <p class="ft__smaller ft__on-surface" style="line-height: var(--lv-lh-reading)">{t.review?.pauseDesc ?? "当前范围、进度与本场偏好已安全保留。"}</p>
                <div style="margin-top: var(--lv-sp-2); font-size: var(--lv-type-control-size); color: var(--lv-color-brand); font-variant-numeric: tabular-nums;">
                    {t.review?.doneConfirm ?? "已正式评分"}: <strong>{reviewedCount}</strong> · {t.review?.skipNotRated ?? "跳过"}: <strong>{skippedCount}</strong>
                </div>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button type="button" class="b3-button b3-button--text" onclick={onClosePause}>{t.review?.pauseContinue ?? "继续本场"}</button>
                <button type="button" class="b3-button lv-btn-primary" onclick={onConfirmPause}>{t.review?.pauseConfirm ?? "暂停并返回今日"}</button>
            </div>
        </div>
    </div>
{/if}

{#if showSessionOptionsModal}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop lv-glass"
        tabindex="-1"
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e)) onCloseSessionOptions();
        }}
    >
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="lv-pause-dialog lv-card2" role="dialog" aria-modal="true" aria-label={t.review?.sessionOptionsTitle ?? "本场偏好"} tabindex="-1" use:trapFocus={{ onEscape: onCloseSessionOptions, surfaceId: "lv-review-session-opts" }} onclick={(e) => e.stopPropagation()}>
            <div class="lv-help-head">
                <span style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-title-size)">{t.review?.sessionOptionsTitle ?? "本场偏好与出题形态"}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" aria-label={cancelLabel} onclick={onCloseSessionOptions}><LvIcon name="close" size={13} /></button>
            </div>
            <div style="padding: var(--lv-sp-3) 0; display: flex; flex-direction: column; gap: var(--lv-sp-2)">
                <p class="ft__smaller ft__on-surface">{t.review?.sessionOptionsHint ?? "仅当前复习面板生效，切页后还原全局设置。"}</p>
                <label class="ft__smaller ft__on-surface" style="display: flex; align-items: center; gap: var(--lv-sp-2); margin-top: var(--lv-sp-1)">
                    <span>{t.review?.answerModeLabel ?? "作答方式"}</span>
                    <select class="b3-select fn__flex-1" bind:value={tempAnswerVariant}>
                        <option value="normal">{t.review?.modeRecall ?? "自由回忆"}</option>
                        <option value="choice">{t.review?.modeChoice ?? "选择题"}</option>
                        <option value="typing">{t.review?.modeTyping ?? "打字练习"}</option>
                    </select>
                </label>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button type="button" class="b3-button b3-button--text" onclick={onCloseSessionOptions}>{tx("c1252_cards_0085", "取消")}</button>
                <button type="button" class="b3-button lv-btn-primary" onclick={() => onApplySessionOptions(tempAnswerVariant)}>{t.review?.applySessionOptions ?? "应用到本场"}</button>
            </div>
        </div>
    </div>
{/if}

{#if showMemoEditor}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop lv-glass"
        tabindex="-1"
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e) && !memoSaving) onCloseMemoEditor();
        }}
    >
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="lv-pause-dialog lv-card2" role="dialog" aria-modal="true" aria-label={t.review?.memoModalTitle ?? "助记便签"} tabindex="-1" use:trapFocus={{ onEscape: () => { if (memoSaving) return "keep"; onCloseMemoEditor(); }, surfaceId: "lv-review-memo" }} onclick={(e) => e.stopPropagation()}>
            <div class="lv-help-head">
                <span style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-title-size)"><LvIcon name="lightbulb" size={17} /> {t.review?.memoModalTitle ?? "给未来的自己留助记线索"}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={memoSaving} aria-label={cancelLabel} onclick={onCloseMemoEditor}><LvIcon name="close" size={13} /></button>
            </div>
            <div style="padding: var(--lv-sp-3) 0">
                <p class="ft__smaller ft__on-surface" style="line-height: var(--lv-lh-reading)">{t.review?.memoModalDesc ?? "写下一句巧记口诀、易错陷阱或关键关联。下次复习此卡时将直接呈现。"}</p>
                <textarea
                    class="b3-text-field fn__block"
                    rows="3"
                    style="margin-top: var(--lv-sp-2)"
                    placeholder={t.review?.memoPlaceholder ?? "例如：谐音记忆口诀、与某定理的对比..."}
                    aria-label="助记便签"
                    bind:value={memoDraft}
                    disabled={memoSaving}
                ></textarea>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button type="button" class="b3-button b3-button--text" disabled={memoSaving} onclick={onCloseMemoEditor}>{tx("c1252_cards_0085", "取消")}</button>
                <button type="button" class="b3-button lv-btn-primary" disabled={memoSaving} onclick={() => onSaveMemo(memoDraft)}>
                    {memoSaving ? "保存中…" : (t.review?.memoSave ?? "保存便签")}
                </button>
            </div>
        </div>
    </div>
{/if}

{#if showRetireModal}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop lv-glass"
        tabindex="-1"
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e) && !retireBusy && !dismissBusy && !deleteBusy) { confirmingDeleteBlock = false; onCloseRetireModal(); }
        }}
    >
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="lv-pause-dialog lv-card2" role="dialog" aria-modal="true" aria-label={t.review?.retireCardTitle ?? "卡片处置与移出"} tabindex="-1" use:trapFocus={{ onEscape: () => { if (retireBusy || dismissBusy || deleteBusy) return "keep"; confirmingDeleteBlock = false; onCloseRetireModal(); }, surfaceId: "lv-review-retire" }} onclick={(e) => e.stopPropagation()}>
            <div class="lv-help-head">
                <span style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-title-size)"><LvIcon name="ban" size={17} /> {tx("c1252_cards_0086", "卡片处置与移出（删卡/删块）")}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={retireBusy || dismissBusy || deleteBusy} aria-label={cancelLabel} onclick={() => { confirmingDeleteBlock = false; onCloseRetireModal(); }}><LvIcon name="close" size={13} /></button>
            </div>
            <div style="padding: var(--lv-sp-3) 0; display: flex; flex-direction: column; gap: var(--lv-sp-2)">
                {#if onSuspendToday}
                    <div class="lv-remove-choice-row" style="display: flex; align-items: center; gap: var(--lv-sp-3); padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid var(--lv-border); border-radius: var(--lv-r-s);">
                        <div style="flex: 1; min-width: 0;">
                            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-control-size);">
                                <span>{t.review?.suspendToday ?? "今天不学"}</span>
                                <span class="lv-scope-badge lv-scope-badge--today">{tx("c1252_cards_0087", "仅今日")}</span>
                                <span class="ft__smaller ft__on-surface lv-desktop-kbd-hint">(S)</span>
                            </div>
                            <div class="ft__smaller ft__on-surface" style="margin-top: 3px;">{tx("c1252_cards_0088", "仅今日暂缓出题，明日自动回到到期队列，保留全部记忆排期进度（5 秒内可点撤销")}<span class="lv-desktop-kbd-hint">{tx("c1252_cards_0089", "，或按 Ctrl+Z / P / Q 恢复")}</span>）。</div>
                        </div>
                        <button type="button" class="b3-button b3-button--outline b3-button--small" disabled={retireBusy || dismissBusy || deleteBusy} onclick={() => { onSuspendToday(); onCloseRetireModal(); }}>{t.review?.suspendToday ?? "今天不学"}</button>
                    </div>
                {/if}
                {#if onDismissCard}
                    <div class="lv-remove-choice-row" style="display: flex; align-items: center; gap: var(--lv-sp-3); padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid var(--lv-border); border-radius: var(--lv-r-s);">
                        <div style="flex: 1; min-width: 0;">
                            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-control-size);">
                                <span>{tx("c1252_cards_0090", "归档隐藏")}</span>
                                <span class="lv-scope-badge lv-scope-badge--archive">{tx("c1252_cards_0091", "长期隐藏")}</span>
                                <span class="ft__smaller ft__on-surface lv-desktop-kbd-hint">(Ctrl+D)</span>
                            </div>
                            <div class="ft__smaller ft__on-surface" style="margin-top: 3px;">{tx("c1252_cards_0092", "保留已有记忆排期进度，在本插件日常复习中不再出题；")}<span class="lv-desktop-kbd-hint">{tx("c1252_cards_0093", "可按 Ctrl+Z / P / Q 撤销，或")}</span>{tx("c1252_cards_0094", "在「卡组 → 闪卡明细 → 状态：已暂停」恢复（思源原生闪卡面板仍可见）。")}</div>
                        </div>
                        <button type="button" class="b3-button b3-button--outline b3-button--small" disabled={retireBusy || dismissBusy || deleteBusy} onclick={() => { onDismissCard(); onCloseRetireModal(); }}>{tx("c1252_cards_0090", "归档隐藏")}</button>
                    </div>
                {/if}
                <div class="lv-remove-choice-row" style="display: flex; align-items: center; gap: var(--lv-sp-3); padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid color-mix(in srgb, var(--lv-color-brand) 30%, var(--lv-border)); border-radius: var(--lv-r-s); background: color-mix(in srgb, var(--lv-color-brand) 4%, transparent);">
                    <div style="flex: 1; min-width: 0;">
                        <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-control-size); color: var(--lv-color-brand);">
                            <span>{tx("c1252_cards_0095", "取消制卡（清空排期进度）")}</span>
                            <span class="lv-scope-badge lv-scope-badge--today">{tx("c1252_cards_0096", "解定制卡")}</span>
                            <span class="lv-scope-badge lv-scope-badge--danger">{tx("c1252_cards_0097", "不可撤销")}</span>
                        </div>
                        <div class="ft__smaller ft__on-surface" style="margin-top: 3px;">
                            {externalExamSource
                                ? "仅解除闪卡的卡组归属与排期进度；考试题目、答案与解析完整保留，仍可在小驴考试题库继续使用。"
                                : "从闪卡卡组中彻底移出并解定制卡属性，清空内核排期进度。原笔记正文 100% 完整保留不受任何影响。"}
                        </div>
                    </div>
                    <button type="button" class="b3-button lv-btn-primary b3-button--small" disabled={retireBusy || dismissBusy || deleteBusy} onclick={() => { (onUnmakeCard || onConfirmRetire)(); }}>
                        {retireBusy ? "处理中…" : (t.review?.retireCardConfirm ?? "取消制卡")}
                    </button>
                </div>
                {#if externalExamSource}
                    <div class="lv-remove-choice-row" style="display: flex; align-items: center; gap: var(--lv-sp-3); padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid var(--lv-border); border-radius: var(--lv-r-s);">
                        <div style="flex: 1; min-width: 0;">
                            <div style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-control-size);">{tx("c1252_cards_0098", "考试题目块（外部来源）")}</div>
                            <div class="ft__smaller ft__on-surface" style="margin-top: 3px;">{tx("c1252_cards_0099", "该题块由小驴考试题库管理，闪卡不提供物理删除，避免误删题目；如需删除题目请在考试题库中操作。")}</div>
                        </div>
                    </div>
                {/if}
                {#if onConfirmDeleteBlock && !externalExamSource}
                    <div class="lv-remove-choice-row" style="display: flex; align-items: center; gap: var(--lv-sp-3); padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid color-mix(in srgb, var(--lv-color-danger) 30%, var(--lv-border)); border-radius: var(--lv-r-s); background: color-mix(in srgb, var(--lv-color-danger) 4%, transparent);">
                        <div style="flex: 1; min-width: 0;">
                            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-control-size); color: var(--lv-color-danger);">
                                <span>{tx("c1252_cards_0100", "删除原笔记块（物理删除）")}</span>
                                <span class="lv-scope-badge lv-scope-badge--danger">{tx("c1252_cards_0101", "高危不可逆")}</span>
                            </div>
                            <div class="ft__smaller ft__on-surface" style="margin-top: 3px;">{tx("c1252_cards_0102", "从思源笔记中永久物理删除原笔记块及全部正文（若误删可在思源回收站还原）。")}</div>
                        </div>
                        <button type="button" class="b3-button lv-btn-danger b3-button--small" disabled={retireBusy || dismissBusy || deleteBusy} onclick={() => (confirmingDeleteBlock = true)}>
                            {tx("c1252_cards_0103", "物理删块…")}
                        </button>
                    </div>
                {/if}
                {#if confirmingDeleteBlock}
                    <div class="lv-delete-confirm-box" style="margin-top: var(--lv-sp-2); padding: var(--lv-sp-3); border: 1.5px solid var(--lv-color-danger); border-radius: var(--lv-r-s); background: color-mix(in srgb, var(--lv-color-danger) 8%, var(--lv-color-surface));">
                        <div style="display: flex; align-items: center; gap: 8px; font-weight: var(--lv-fw-bold); font-size: 14px; color: var(--lv-color-danger);">
                            <LvIcon name="close" size={16} />
                            <span>{tx("c1252_cards_0104", "⚠️ 确定物理删除原笔记块？")}</span>
                        </div>
                        <div class="ft__smaller" style="margin: 8px 0; color: var(--lv-color-text); line-height: 1.6;">
                            {tx("c1252_cards_0105", "此操作将")}<strong>{tx("c1252_cards_0106", "永久删除思源笔记中的原笔记块与全部正文")}</strong>！<br>
                            {tx("c1252_cards_0107", "删除后该卡片将自动移出复习并切换到下一张。（若误删可在思源回收站中找回）")}
                        </div>
                        <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2); margin-top: 10px;">
                            <button type="button" class="b3-button b3-button--text b3-button--small" disabled={deleteBusy} onclick={() => (confirmingDeleteBlock = false)}>{tx("c1252_cards_0085", "取消")}</button>
                            <button type="button" class="b3-button lv-btn-danger b3-button--small" disabled={deleteBusy} onclick={onConfirmDeleteBlock}>
                                {deleteBusy ? "删除中…" : "确认永久删除原块"}
                            </button>
                        </div>
                    </div>
                {/if}
            </div>
            <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-1)">
                <button type="button" class="b3-button b3-button--text" disabled={retireBusy || dismissBusy || deleteBusy} onclick={() => { confirmingDeleteBlock = false; onCloseRetireModal(); }}>{tx("c1252_cards_0108", "取消（保留此卡）")}</button>
            </div>
        </div>
    </div>
{/if}

{#if showDeleteModal && !externalExamSource}
    <!-- 物理删除原块独立快捷二次确认对话框 -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop lv-glass"
        tabindex="-1"
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e) && !deleteBusy) onCloseDeleteModal?.();
        }}
    >
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="lv-pause-dialog lv-card2" role="dialog" aria-modal="true" aria-label="物理删除原笔记块" tabindex="-1" use:trapFocus={{ onEscape: () => { if (deleteBusy) return "keep"; onCloseDeleteModal?.(); }, surfaceId: "lv-review-delete" }} onclick={(e) => e.stopPropagation()}>
            <div class="lv-help-head">
                <span style="font-weight: var(--lv-fw-semibold); font-size: var(--lv-type-title-size); color: var(--lv-color-danger);"><LvIcon name="close" size={17} /> {tx("c1252_cards_0109", "⚠️ 物理删除原笔记块确认")}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={deleteBusy} aria-label={cancelLabel} onclick={onCloseDeleteModal}><LvIcon name="close" size={13} /></button>
            </div>
            <div style="padding: var(--lv-sp-3) 0;">
                <p style="margin: 0 0 var(--lv-sp-3) 0; font-size: 13px; line-height: 1.6; color: var(--lv-color-text);">
                    {tx("c1252_cards_0110", "您正在对当前卡片执行")}<strong>{tx("c1252_cards_0111", "物理删除原笔记块")}</strong>{tx("c1252_cards_0112", "操作。")}<br>
                    <span style="color: var(--lv-color-danger); font-weight: var(--lv-fw-semibold);">{tx("c1252_cards_0113", "该笔记块及其正文内容将在思源中被直接删除！")}</span><br>
                    {tx("c1252_cards_0114", "删除后该卡片将自动移出复习队列并切换至下一张。（若误删可在思源回收站找回）")}
                </p>
                <div style="display: flex; justify-content: flex-end; gap: var(--lv-sp-2);">
                    <button type="button" class="b3-button b3-button--text" disabled={deleteBusy} onclick={onCloseDeleteModal}>{tx("c1252_cards_0115", "取消（保留原块）")}</button>
                    <button type="button" class="b3-button lv-btn-danger" disabled={deleteBusy} onclick={onConfirmDeleteBlock}>
                        {deleteBusy ? "正在删除…" : "确认永久删除原块"}
                    </button>
                </div>
            </div>
        </div>
    </div>
{/if}

{#if zoomedImage}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-img-lightbox lv-glass"
        role="dialog"
        aria-modal="true"
        aria-label="图片全屏聚焦预览"
        tabindex="-1"
        bind:this={lightboxEl}
        onpointerdown={handleBackdropPointerDown}
        onpointerup={handleBackdropPointerEnd}
        onpointercancel={handleBackdropPointerEnd}
        onclick={(e) => {
            if (shouldCloseBackdrop(e)) onCloseZoomedImage();
        }}
        onwheel={onLightboxWheel}
    >
        <div class="lv-lightbox-toolbar" onclick={(e) => e.stopPropagation()} tabindex="-1">
            <button type="button" tabindex="-1" class="b3-button b3-button--small b3-button--text" title="缩小" aria-label="缩小图片" onclick={() => (imgScale = Math.max(0.5, Math.round((imgScale - 0.2) * 100) / 100))}>−</button>
            <span class="lv-lightbox-scale-num" title="双击图片还原">{Math.round(imgScale * 100)}%</span>
            <button type="button" tabindex="-1" class="b3-button b3-button--small b3-button--text" title="放大" aria-label="放大图片" onclick={() => (imgScale = Math.min(4, Math.round((imgScale + 0.2) * 100) / 100))}>+</button>
            <button type="button" tabindex="-1" class="b3-button b3-button--small b3-button--outline lv-lightbox-reset" title="还原 1:1" aria-label="还原图片原始比例 1:1" onclick={onImageDblClick}>1:1</button>
            <button type="button" class="b3-button b3-button--small lv-img-lightbox-close" aria-label={cancelLabel} onclick={onCloseZoomedImage}><LvIcon name="close" size={14} /></button>
        </div>

        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
            class="lv-img-lightbox-content"
            style={`transform: translate(${imgPanX}px, ${imgPanY}px) scale(${imgScale}); cursor: ${imgScale > 1 ? (isDraggingImg ? 'grabbing' : 'grab') : 'zoom-in'};`}
            onclick={(e) => e.stopPropagation()}
            ondblclick={onImageDblClick}
            onpointerdown={onLightboxPointerDown}
            onpointermove={onLightboxPointerMove}
            onpointerup={onLightboxPointerUp}
            onpointercancel={onLightboxPointerUp}
        >
            <img src={zoomedImage.src} alt={zoomedImage.alt ?? "Flashcard image preview"} draggable="false" />
        </div>
    </div>
{/if}

<style lang="scss">
    .lv-pause-dialog {
        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .b3-select,
        .b3-text-field {
            touch-action: manipulation;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-color: var(--lv-color-brand);
            }
        }

        .lv-help-head span {
            text-wrap: balance;
        }

        p {
            max-width: 48em;
            text-wrap: pretty;
            line-height: var(--lv-lh-reading, 1.65);
        }

        .lv-scope-badge {
            display: inline-flex;
            align-items: center;
            padding: 1px 7px;
            border-radius: var(--lv-r-pill, 999px);
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-semibold);
            line-height: 1.5;

            &--today {
                background: color-mix(in srgb, var(--lv-color-brand) 14%, transparent);
                color: var(--lv-color-brand);
            }

            &--archive {
                background: color-mix(in srgb, var(--lv-color-warn, var(--b3-theme-warning, #d97706)) 15%, transparent);
                color: var(--b3-theme-warning, var(--lv-color-warn, #d97706));
            }

            &--danger {
                background: color-mix(in srgb, var(--lv-color-danger) 14%, transparent);
                color: var(--lv-color-danger);
            }
        }
    }

    .lv-lightbox-toolbar {
        position: absolute;
        top: 20px;
        right: 24px;
        z-index: var(--lv-z-popover);
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 3);
        padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 5);
        background: color-mix(in srgb, var(--lv-color-surface) 88%, black 12%);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill);
        box-shadow: var(--lv-shadow-float);

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .lv-lightbox-scale-num {
            font-size: var(--lv-type-control-size);
            font-weight: var(--lv-fw-semibold);
            color: var(--lv-color-text);
            min-width: 44px;
            text-align: center;
            user-select: none;
            font-variant-numeric: tabular-nums;
        }

        .lv-lightbox-reset {
            font-size: var(--lv-type-meta-size);
            padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 3 + var(--lv-space-hairline));
            border-radius: var(--lv-r-pill);
        }
    }

    .lv-img-lightbox {
        position: fixed;
        inset: 0;
        z-index: var(--lv-z-modal-backdrop, 1000);
        background: rgba(0, 0, 0, 0.82);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--lv-sp-4);
        cursor: zoom-out;
        animation: lv-modal-pop var(--lv-dur-2) var(--lv-ease);

        .lv-img-lightbox-content {
            position: relative;
            max-width: 95vw;
            max-height: 92vh;
            max-height: 92dvh;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: default;

            img {
                max-width: 100%;
                max-height: 90vh;
                max-height: 90dvh;
                object-fit: contain;
                border-radius: var(--lv-r-m);
                box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45);
                user-select: none;
            }
        }

        .lv-img-lightbox-close {
            width: 28px;
            height: 28px;
            border-radius: var(--lv-r-circle);
            background: var(--lv-color-surface);
            color: var(--lv-color-text);
            display: grid;
            place-items: center;
            cursor: pointer;
            border: 1px solid var(--lv-border);
            touch-action: manipulation;
            &:hover {
                background: var(--lv-surface-hover);
                color: var(--lv-color-brand);
            }
            @media (max-width: 640px) {
                width: 44px;
                height: 44px;
                font-size: 16px;
            }
        }
    }
</style>
