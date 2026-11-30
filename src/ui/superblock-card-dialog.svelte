<script lang="ts">
    import { onMount } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { showMessage } from "@/libs/notice";
    import type { RiffDeck } from "@/api/riff";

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
        if (e.isComposing || e.keyCode === 229) return;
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
        <span class="lv-sb-badge">🧱 一键超级块闪卡</span>
        <span class="lv-sb-sub">第 1 子块为正面题干 · 后续子块为背面答案</span>
    </div>

    <div class="lv-sb-mode-tabs" role="tablist" aria-label="超级块构建方式">
        <button
            type="button"
            role="tab"
            class="lv-sb-mode-tab"
            class:is-active={mode === "answer"}
            aria-selected={mode === "answer"}
            onclick={() => { mode = "answer"; errorMsg = ""; }}
        >
            <strong>✍️ 输入背面答案包裹</strong>
            <span>保留原块为正面，直接填入背面要点</span>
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
            <strong>🔗 一键并入下一相邻块</strong>
            <span>{hasUsableNextSibling ? "合并下方相邻块为背面答案" : (nextSibling?.excluded ? "下一块已排除闪卡来源" : "下方暂无可用相邻块")}</span>
        </button>
    </div>

    <section class="lv-sb-section">
        <label class="lv-sb-label" for="lv-sb-front-input">
            <LvIcon name="book" size={13} />
            <span>正面题干（超级块第 1 块）</span>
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
                <span>背面答案（将并入的下一相邻块）</span>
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
                    <span>背面答案（超级块第 2 块）</span>
                </label>
                {#if hasUsableNextSibling}
                    <button
                        type="button"
                        class="lv-sb-quick-merge-link"
                        disabled={isSubmitting}
                        onclick={() => void handleSubmit("merge-next")}
                    >
                        ⚡ 直接并入下一相邻块并入组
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
        <label class="lv-sb-label" for="lv-sb-deck-select">
            <LvIcon name="cards" size={13} />
            <span>加入卡组</span>
        </label>
        <select
            id="lv-sb-deck-select"
            value={selectedDeckID}
            onchange={(e) => {
                userSelectedDeck = true;
                selectedDeckID = (e.currentTarget as HTMLSelectElement).value;
            }}
            class="b3-select lv-sb-deck-select"
            aria-label="选择超级块闪卡加入的卡组"
        >
            {#if safeDecks.length === 0}
                <option value="">{isDecksLoading ? "正在加载卡组列表…" : "默认卡组（自动创建「小驴闪卡」）"}</option>
            {:else}
                {#each safeDecks as deck}
                    <option value={deck.id}>{deck.name} ({deck.size || 0} 张)</option>
                {/each}
            {/if}
        </select>
    </section>

    {#if errorMsg}
        <div class="lv-sb-error" role="alert" aria-live="assertive">{errorMsg}</div>
    {/if}

    <footer class="lv-sb-footer">
        <span class="lv-sb-kbd-hint">
            <kbd>{isMac ? "⌘" : "Ctrl"}+Enter</kbd> 合成并入组 · <kbd>Esc</kbd> 取消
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
                    <span>合成入组中…</span>
                {:else if mode === "merge-next"}
                    <span>合并相邻块并制卡</span>
                {:else}
                    <span>包裹超级块并入组</span>
                {/if}
            </button>
        </div>
    </footer>
</div>

<style lang="scss">
    .lv-sb-dialog {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 4px 6px;
        box-sizing: border-box;
        width: 100%;
        color: var(--b3-theme-on-surface);
        font-family: var(--b3-font-family);
    }

    .lv-sb-header-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 6px 10px;
        padding: 7px 12px;
        border-radius: var(--lv-r-m, 8px);
        background: color-mix(in srgb, var(--b3-theme-surface) 95%, transparent);
        border: 1px solid var(--lv-border, var(--b3-border-color));
    }

    .lv-sb-badge {
        font-size: 12px;
        font-weight: 600;
        color: var(--b3-theme-primary);
    }

    .lv-sb-sub {
        font-size: 11.5px;
        opacity: 0.72;
    }

    .lv-sb-mode-tabs {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px;
    }

    .lv-sb-mode-tab {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 2px;
        padding: 8px 11px;
        border-radius: var(--lv-r-m, 8px);
        border: 1px solid var(--lv-border, var(--b3-border-color));
        background: var(--b3-theme-surface);
        color: var(--b3-theme-on-surface);
        cursor: pointer;
        text-align: left;
        font-size: 11px;
        transition: border-color 0.15s ease, background 0.15s ease;

        strong {
            font-size: 12.5px;
            font-weight: 600;
        }
        span {
            opacity: 0.72;
        }

        &.is-active {
            border-color: var(--b3-theme-primary);
            background: color-mix(in srgb, var(--b3-theme-primary) 10%, var(--b3-theme-surface));
            color: var(--b3-theme-primary);
        }

        &:disabled {
            opacity: 0.45;
            cursor: not-allowed;
        }
    }

    .lv-sb-section {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }

    .lv-sb-label-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 6px;
    }

    .lv-sb-label {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 12px;
        font-weight: 600;
        color: var(--b3-theme-on-surface);
    }

    .lv-sb-quick-merge-link {
        border: 1px solid color-mix(in srgb, var(--b3-theme-primary) 35%, transparent);
        background: color-mix(in srgb, var(--b3-theme-primary) 8%, transparent);
        color: var(--b3-theme-primary);
        border-radius: 6px;
        padding: 3px 8px;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;

        &:hover:not(:disabled) {
            background: color-mix(in srgb, var(--b3-theme-primary) 14%, transparent);
        }
    }

    .lv-sb-textarea {
        width: 100%;
        box-sizing: border-box;
        resize: vertical;
        min-height: 64px;
        font-size: 13px;
        line-height: 1.55;
    }

    .lv-sb-preview-box {
        padding: 10px 12px;
        border-radius: var(--lv-r-m, 8px);
        background: var(--b3-theme-background);
        border: 1px solid var(--lv-border, var(--b3-border-color));
        font-size: 13px;
        line-height: 1.6;
        max-height: 140px;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
    }

    .lv-sb-deck-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 12px;
        border-radius: var(--lv-r-m, 8px);
        background: var(--b3-theme-surface);
        border: 1px solid var(--lv-border, var(--b3-border-color));
    }

    .lv-sb-deck-select {
        flex: 1;
        min-width: 0;
        max-width: 320px;
    }

    .lv-sb-error {
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 12px;
        color: var(--b3-theme-error, #ef4444);
        background: color-mix(in srgb, var(--b3-theme-error, #ef4444) 10%, transparent);
        border: 1px solid color-mix(in srgb, var(--b3-theme-error, #ef4444) 28%, transparent);
    }

    .lv-sb-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px 12px;
        padding-top: 4px;
    }

    .lv-sb-kbd-hint {
        font-size: 11px;
        opacity: 0.65;

        kbd {
            padding: 1px 5px;
            border-radius: 4px;
            background: color-mix(in srgb, var(--b3-theme-on-surface) 8%, transparent);
            border: 1px solid color-mix(in srgb, var(--b3-theme-on-surface) 15%, transparent);
            font-family: var(--b3-font-family-code, monospace);
            font-size: 10.5px;
        }
    }

    .lv-sb-footer-btns {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
    }

    @media (max-width: 600px) {
        .lv-sb-mode-tabs {
            grid-template-columns: 1fr;
        }
        .lv-sb-deck-row {
            flex-direction: column;
            align-items: stretch;
        }
        .lv-sb-deck-select {
            max-width: none;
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
            min-height: 40px;
        }
    }
</style>
