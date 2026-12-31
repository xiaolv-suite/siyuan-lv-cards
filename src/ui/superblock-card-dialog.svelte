<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { onMount } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreePicker from "./deck-tree-picker.svelte";
    import { showMessage } from "@/libs/notice";
    import type { RiffDeck } from "@/api/riff";
    import type { DeckOrderMap, DeckParentMap } from "@/core/deck-tree";
    import { tx } from "@/libs/i18n-tx";

    export interface SuperblockNextSiblingInfo {
        id: string;
        preview: string;
        markdown?: string;
        excluded?: boolean;
    }

    interface Props {
        blockID: string;
        frontPreview: string;
        nextSibling?: SuperblockNextSiblingInfo | null;
        decks?: RiffDeck[];
        decksLoading?: boolean;
        /** 卡组树层级（只读）；缺省时选择器按平铺列表工作 */
        deckParentMap?: DeckParentMap;
        /** 同级排序（只读）；缺省时按卡组默认顺序 */
        deckOrderMap?: DeckOrderMap;
        t?: any;
        onWrapWithAnswer: (payload: { frontText: string; backAnswer: string; deckID?: string }) => Promise<boolean | void>;
        onMergeNext: (payload: { frontText: string; deckID?: string }) => Promise<boolean | void>;
        onClose: () => void;
    }

    let {
        blockID,
        frontPreview = "",
        nextSibling = null,
        decks: initialDecks = [],
        decksLoading = false,
        deckParentMap,
        deckOrderMap,
        t = {},
        onWrapWithAnswer,
        onMergeNext,
        onClose,
    }: Props = $props();

    const hasUsableNextSibling = $derived(Boolean(nextSibling?.id && !nextSibling?.excluded && (nextSibling?.preview || nextSibling?.markdown || "").trim()));
    // 默认：有可用下一相邻块时仍提供一键切换，优先默认到「输入背面答案」或允许随时一键并入
    // svelte-ignore state_referenced_locally
    let mode = $state<"answer" | "merge-next">("answer");
    // svelte-ignore state_referenced_locally
    let frontText = $state(frontPreview);
    let backAnswer = $state("");
    let currentDecks = $state<RiffDeck[]>([]);
    let selectedDeckID = $state("");
    let userSelectedDeck = $state(false);
    // svelte-ignore state_referenced_locally
    let isDecksLoading = $state(Boolean(decksLoading) && (!Array.isArray(initialDecks) || initialDecks.length === 0));
    let isSubmitting = $state(false);
    let errorMsg = $state("");
    let answerTextarea: HTMLTextAreaElement | null = $state(null);

    let safeDecks = $derived(Array.isArray(currentDecks) ? currentDecks : []);
    const isMac = typeof navigator !== "undefined" && /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent || navigator.platform || "");

    $effect(() => {
        if (Array.isArray(initialDecks) && initialDecks.length > 0) {
            currentDecks = initialDecks;
            isDecksLoading = false;
            if (!userSelectedDeck && !selectedDeckID) {
                selectedDeckID = initialDecks[0]?.id || "";
            }
        }
    });

    onMount(() => {
        frontText = frontPreview;
        if (safeDecks.length > 0 && !selectedDeckID) {
            selectedDeckID = safeDecks[0].id;
        }
        setTimeout(() => {
            answerTextarea?.focus();
        }, 50);

        const onDecksUpdate = (e: Event) => {
            const detail = (e as CustomEvent)?.detail;
            if (detail?.blockID === blockID && Array.isArray(detail?.decks)) {
                currentDecks = detail.decks;
                isDecksLoading = false;
                if (!userSelectedDeck && !selectedDeckID && detail.decks.length > 0) {
                    selectedDeckID = detail.decks[0]?.id || "";
                }
            }
        };
        document.addEventListener("lv-cards:decks-updated", onDecksUpdate);
        return () => {
            document.removeEventListener("lv-cards:decks-updated", onDecksUpdate);
        };
    });

    async function handleSubmit(explicitMode?: "answer" | "merge-next") {
        if (isSubmitting) return;
        const activeMode = explicitMode ?? mode;
        const cleanFront = frontText.trim();
        if (!cleanFront) {
            errorMsg = "正面题干内容不能为空";
            return;
        }
        if (activeMode === "answer" && !backAnswer.trim()) {
            errorMsg = "请输入背面答案，或切换为「并入下一相邻块」";
            answerTextarea?.focus();
            return;
        }
        if (activeMode === "merge-next" && !hasUsableNextSibling) {
            errorMsg = nextSibling?.excluded
                ? "下一相邻块已标记为非闪卡来源，无法合并"
                : "下方没有可合并的相邻内容块";
            return;
        }

        errorMsg = "";
        isSubmitting = true;
        try {
            const res = activeMode === "merge-next"
                ? await onMergeNext({
                    frontText: cleanFront,
                    deckID: selectedDeckID || undefined,
                })
                : await onWrapWithAnswer({
                    frontText: cleanFront,
                    backAnswer: backAnswer.trim(),
                    deckID: selectedDeckID || undefined,
                });
            if (res !== false) {
                onClose();
            }
        } catch (err: any) {
            const msg = err?.message || "超级块制卡失败";
            errorMsg = msg;
            showMessage(msg, 3000, "error");
        } finally {
            isSubmitting = false;
        }
    }

    function handleKeydown(e: KeyboardEvent) {
        if (isImeComposing(e)) return;
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void handleSubmit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
        }
    }
</script>

<div
    class="lv-sb-dialog b3-typography"
    data-prevent-swipe="true"
    data-block-id={blockID}
    tabindex="-1"
    onkeydown={handleKeydown}
    role="dialog"
    aria-label="超级块制卡"
>
    <div class="lv-sb-header-banner">
        <span class="lv-sb-badge">{tx(t, "c1254_cards_0170", "🧱 一键超级块闪卡")}</span>
        <span class="lv-sb-sub">{tx(t, "c1254_cards_0171", "第 1 子块为正面题干 · 后续子块为背面答案")}</span>
    </div>

    <div class="lv-sb-body">
        <div class="lv-sb-mode-tabs" role="tablist" aria-label="超级块构建方式">
            <button
                type="button"
                role="tab"
                class="lv-sb-mode-tab"
                class:is-active={mode === "answer"}
                aria-selected={mode === "answer"}
                onclick={() => { mode = "answer"; errorMsg = ""; }}
            >
                <strong>{tx(t, "c1254_cards_0172", "✍️ 输入背面答案包裹")}</strong>
                <span>{tx(t, "c1254_cards_0173", "保留原块为正面，直接填入背面要点")}</span>
            </button>
            <button
                type="button"
                role="tab"
                class="lv-sb-mode-tab"
                class:is-active={mode === "merge-next"}
                aria-selected={mode === "merge-next"}
                disabled={!hasUsableNextSibling}
                onclick={() => { mode = "merge-next"; errorMsg = ""; }}
            >
                <strong>{tx(t, "c1254_cards_0174", "🔗 一键并入下一相邻块")}</strong>
                <span>{hasUsableNextSibling ? "合并下方相邻块为背面答案" : (nextSibling?.excluded ? "下一块已排除闪卡来源" : "下方暂无可用相邻块")}</span>
            </button>
        </div>

        <section class="lv-sb-section">
            <label class="lv-sb-label" for="lv-sb-front-input">
                <LvIcon name="book" size={13} />
                <span>{tx(t, "c1254_cards_0175", "正面题干（超级块第 1 块）")}</span>
            </label>
            <textarea
                id="lv-sb-front-input"
                bind:value={frontText}
                class="b3-text-field lv-sb-textarea"
                rows="3"
                placeholder="输入超级块正面题干..."
            ></textarea>
        </section>

        {#if mode === "merge-next"}
            <section class="lv-sb-section lv-sb-next-preview" aria-label="下一相邻块预览">
                <div class="lv-sb-label">
                    <LvIcon name="cards" size={13} />
                    <span>{tx(t, "c1254_cards_0176", "背面答案（将并入的下一相邻块）")}</span>
                </div>
                <div class="lv-sb-preview-box">
                    {nextSibling?.preview || "(空内容块)"}
                </div>
            </section>
        {:else}
            <section class="lv-sb-section">
                <div class="lv-sb-label-row">
                    <label class="lv-sb-label" for="lv-sb-back-input">
                        <LvIcon name="message" size={13} />
                        <span>{tx(t, "c1254_cards_0177", "背面答案（超级块第 2 块）")}</span>
                    </label>
                    {#if hasUsableNextSibling}
                        <button
                            type="button"
                            class="lv-sb-quick-merge-link"
                            disabled={isSubmitting}
                            onclick={() => void handleSubmit("merge-next")}
                        >
                            {tx(t, "c1254_cards_0178", "⚡ 直接并入下一相邻块并入组")}
                        </button>
                    {/if}
                </div>
                <textarea
                    id="lv-sb-back-input"
                    bind:this={answerTextarea}
                    bind:value={backAnswer}
                    class="b3-text-field lv-sb-textarea lv-sb-textarea--back"
                    rows="4"
                    placeholder="输入答案、解析或核心要点，将与正面一起包裹为超级块闪卡..."
                ></textarea>
            </section>
        {/if}

        <section class="lv-sb-deck-row">
            <span class="lv-sb-label">
                <LvIcon name="cards" size={13} />
                <span>{tx(t, "c1254_cards_0179", "加入卡组")}</span>
            </span>
            {#if isDecksLoading && safeDecks.length === 0}
                <span class="lv-sb-deck-status" role="status" aria-busy="true">{tx(t, "c1254_cards_0180", "正在加载卡组列表…")}</span>
            {:else if safeDecks.length > 0}
                <div class="lv-sb-deck-picker">
                    <DeckTreePicker
                        decks={safeDecks}
                        value={selectedDeckID}
                        onSelect={(deckID) => {
                            userSelectedDeck = true;
                            selectedDeckID = deckID;
                        }}
                        deckParentMap={deckParentMap}
                        deckOrderMap={deckOrderMap}
                        i18n={t}
                        disabled={isSubmitting}
                        ariaLabel={t?.deckPickerTitle ?? "选择卡组"}
                        placeholder={t?.quickCardNeedDeck ?? "请选择卡组"}
                        testid="lv-sb-deck-picker"
                    />
                </div>
            {:else}
                <span class="lv-sb-deck-status">{tx(t, "c1254_cards_0181", "默认卡组（自动创建「小驴闪卡」）")}</span>
            {/if}
        </section>

        {#if errorMsg}
            <div class="lv-sb-error" role="alert" aria-live="assertive">{errorMsg}</div>
        {/if}
    </div>

    <footer class="lv-sb-footer">
        <span class="lv-sb-kbd-hint">
            <kbd>{isMac ? "⌘" : "Ctrl"}+Enter</kbd> {tx(t, "c1254_cards_0182", "合成并入组 ·")} <kbd>Esc</kbd> {tx(t, "c1254_cards_0167", "取消")}
        </span>
        <div class="lv-sb-footer-btns">
            <button
                type="button"
                class="b3-button b3-button--cancel"
                disabled={isSubmitting}
                onclick={onClose}
            >
                {t?.cancel ?? "取消"}
            </button>
            <button
                type="button"
                class="b3-button lv-btn-primary"
                disabled={isSubmitting}
                onclick={() => void handleSubmit()}
            >
                {#if isSubmitting}
                    <span>{tx(t, "c1254_cards_0183", "合成入组中…")}</span>
                {:else if mode === "merge-next"}
                    <span>{tx(t, "c1254_cards_0184", "合并相邻块并制卡")}</span>
                {:else}
                    <span>{tx(t, "c1254_cards_0185", "包裹超级块并入组")}</span>
                {/if}
            </button>
        </div>
    </footer>
</div>

<style lang="scss">
    .lv-sb-dialog {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        padding: var(--lv-sp-1) var(--lv-sp-2);
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
        color: var(--lv-color-text);
        font-family: var(--b3-font-family);
    }

    .lv-sb-body {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        min-height: 0;
    }

    .lv-sb-header-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-space-3) var(--lv-space-5);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface-subtle);
        border: 1px solid var(--lv-border);
    }

    .lv-sb-badge {
        font-size: var(--lv-type-small-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-brand);
    }

    .lv-sb-sub {
        font-size: var(--lv-type-meta-size);
        opacity: 0.72;
    }

    .lv-sb-mode-tabs {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--lv-sp-2);
    }

    .lv-sb-mode-tab {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: var(--lv-space-1);
        padding: var(--lv-sp-2) var(--lv-space-5);
        border-radius: var(--lv-r-m);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        cursor: pointer;
        text-align: left;
        font-size: var(--lv-type-meta-size);
        transition: border-color var(--lv-dur-2) var(--lv-ease), background var(--lv-dur-2) var(--lv-ease);

        strong {
            font-size: var(--lv-type-small-size);
            font-weight: var(--lv-fw-semibold);
        }
        span {
            opacity: 0.72;
        }

        &.is-active {
            border-color: var(--lv-color-brand);
            background: color-mix(in srgb, var(--lv-color-brand) 10%, var(--lv-color-surface));
            color: var(--lv-color-brand);
        }

        &:disabled {
            opacity: 0.45;
            cursor: not-allowed;
        }
    }

    .lv-sb-section {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-3);
    }

    .lv-sb-label-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-space-3);
    }

    .lv-sb-label {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-space-3);
        font-size: var(--lv-type-small-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-text);
    }

    .lv-sb-quick-merge-link {
        border: 1px solid var(--lv-primary-border);
        background: var(--lv-primary-softer);
        color: var(--lv-color-brand);
        border-radius: var(--lv-r-tag);
        padding: var(--lv-space-1) var(--lv-sp-2);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-medium);
        cursor: pointer;

        &:hover:not(:disabled) {
            background: var(--lv-primary-soft);
        }
    }

    .lv-sb-textarea {
        width: 100%;
        box-sizing: border-box;
        resize: vertical;
        min-height: 4rem;
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-type-body-line);
    }

    .lv-sb-preview-box {
        padding: var(--lv-space-5) var(--lv-sp-3);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-canvas);
        border: 1px solid var(--lv-border);
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-type-body-line);
        max-height: 9rem;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
    }

    .lv-sb-deck-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-space-5);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
    }

    .lv-sb-deck-picker {
        flex: 1 1 auto;
        min-width: 0;
    }

    .lv-sb-deck-status {
        font-size: var(--lv-type-small-size);
        color: var(--lv-color-text-muted);
    }

    .lv-sb-error {
        padding: var(--lv-sp-2) var(--lv-space-5);
        border-radius: var(--lv-r-tag);
        font-size: var(--lv-type-small-size);
        color: var(--lv-color-danger);
        background: var(--lv-danger-soft);
        border: 1px solid var(--lv-danger-border);
    }

    .lv-sb-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-2) var(--lv-sp-3);
        padding-top: var(--lv-sp-1);
    }

    .lv-sb-kbd-hint {
        font-size: var(--lv-type-meta-size);
        opacity: 0.65;

        kbd {
            padding: var(--lv-space-hairline) var(--lv-space-3);
            border-radius: var(--lv-r-xs);
            background: color-mix(in srgb, var(--lv-color-text) 8%, transparent);
            border: 1px solid color-mix(in srgb, var(--lv-color-text) 15%, transparent);
            font-family: var(--b3-font-family-code, monospace);
            font-size: var(--lv-type-caption-size);
        }
    }

    .lv-sb-footer-btns {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-left: auto;
    }

    @media (max-width: 600px) {
        .lv-sb-mode-tabs {
            grid-template-columns: 1fr;
        }
        .lv-sb-deck-row {
            flex-direction: column;
            align-items: stretch;
            gap: var(--lv-sp-1);
        }
        .lv-sb-deck-picker {
            width: 100%;
        }
        .lv-sb-kbd-hint {
            display: none;
        }
        .lv-sb-footer-btns {
            width: 100%;
            justify-content: flex-end;
        }
        .lv-sb-footer-btns .b3-button {
            min-height: var(--lv-control-height);
        }
    }

    @media (max-width: 480px) {
        .lv-sb-dialog {
            width: 100%;
            max-width: 100%;
            max-height: min(86dvh, 100%);
            padding: 0 var(--lv-sp-2) var(--lv-sp-2);
            overflow: hidden;
        }
        .lv-sb-body {
            flex: 1 1 auto;
            overflow-y: auto;
            overscroll-behavior: contain;
            padding-bottom: var(--lv-sp-1);
        }
        .lv-sb-footer {
            flex: 0 0 auto;
            padding-top: var(--lv-sp-2);
        }
        .lv-sb-footer-btns .b3-button {
            flex: 1 1 auto;
            min-width: 0;
            min-height: 44px;
        }
    }
</style>
