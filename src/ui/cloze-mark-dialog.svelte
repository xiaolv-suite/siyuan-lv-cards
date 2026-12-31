<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onMount } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreePicker from "./deck-tree-picker.svelte";
    import { showMessage } from "@/libs/notice";
    import { tx } from "@/libs/i18n-tx";
    import { hasMarkedAnswer, hasQuestionContent } from "@/core/flashcard-quality";
    import type { RiffDeck } from "@/api/riff";
    import type { DeckOrderMap, DeckParentMap } from "@/core/deck-tree";

    interface Props {
        blockID: string;
        initialBlocks: string[];
        isMultiBlock?: boolean;
        decks?: RiffDeck[];
        decksLoading?: boolean;
        /** 卡组树层级（只读）；缺省时选择器按平铺列表工作 */
        deckParentMap?: DeckParentMap;
        /** 同级排序（只读）；缺省时按卡组默认顺序 */
        deckOrderMap?: DeckOrderMap;
        t?: any;
        onConfirm: (payload: { blocks: string[]; deckID?: string }) => Promise<boolean | void>;
        onClose: () => void;
    }

    let {
        blockID,
        initialBlocks = [],
        isMultiBlock = false,
        decks: initialDecks = [],
        decksLoading = false,
        deckParentMap,
        deckOrderMap,
        t = {},
        onConfirm,
        onClose,
    }: Props = $props();

    // svelte-ignore state_referenced_locally
    let blockDrafts = $state<string[]>([...initialBlocks]);
    let activeIndex = $state(0);
    let textareaRefs = $state<Array<HTMLTextAreaElement | null>>([]);
    let currentDecks = $state<RiffDeck[]>([]);
    let selectedDeckID = $state("");
    let userSelectedDeck = $state(false);
    // svelte-ignore state_referenced_locally
    let isDecksLoading = $state(Boolean(decksLoading) && (!Array.isArray(initialDecks) || initialDecks.length === 0));
    let isSubmitting = $state(false);
    let errorMsg = $state("");

    let safeDecks = $derived(Array.isArray(currentDecks) ? currentDecks : []);
    const clozeCount = $derived.by(() => {
        const joined = blockDrafts.join("\n\n");
        const matches = joined.match(/(?<!=)==(?!=)[\s\S]*?(?<!=)==(?!=)/g);
        return matches ? matches.filter((m) => m.slice(2, -2).trim().length > 0).length : 0;
    });
    const combinedValid = $derived.by(() => {
        const cleaned = blockDrafts.map((s) => s.trim()).filter(Boolean);
        if (isMultiBlock && cleaned.length < 2) return false;
        if (!isMultiBlock && cleaned.length < 1) return false;
        const joined = cleaned.join("\n\n");
        return hasMarkedAnswer(joined) && hasQuestionContent(joined);
    });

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
        blockDrafts = [...initialBlocks];
        if (safeDecks.length > 0 && !selectedDeckID) {
            selectedDeckID = safeDecks[0].id;
        }
        setTimeout(() => {
            textareaRefs[0]?.focus();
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

    function wrapSelectionAsCloze() {
        const idx = Math.max(0, Math.min(activeIndex, blockDrafts.length - 1));
        const ta = textareaRefs[idx];
        const raw = blockDrafts[idx] ?? "";
        if (!ta) return;
        const start = ta.selectionStart ?? 0;
        const end = ta.selectionEnd ?? 0;
        if (end <= start) {
            errorMsg = "请先在下方文本框中用鼠标拖选需要挖空的词句，再点「标为 ==挖空==」";
            ta.focus();
            return;
        }
        const selected = raw.slice(start, end);
        const trimmed = selected.trim();
        if (!trimmed) {
            errorMsg = "不能将纯空白标为挖空";
            return;
        }
        const leadSpace = selected.slice(0, selected.indexOf(trimmed));
        const trailSpace = selected.slice(selected.indexOf(trimmed) + trimmed.length);
        const wrapped = `${leadSpace}==${trimmed}==${trailSpace}`;
        blockDrafts[idx] = raw.slice(0, start) + wrapped + raw.slice(end);
        errorMsg = "";
        setTimeout(() => {
            ta.focus();
            const pos = start + wrapped.length;
            ta.setSelectionRange(pos, pos);
        }, 0);
    }

    async function handleSubmit() {
        if (isSubmitting) return;
        const cleaned = blockDrafts.map((s) => s.trim()).filter(Boolean);
        const joined = cleaned.join("\n\n");
        if (!hasMarkedAnswer(joined)) {
            errorMsg = "请至少用 ==答案== 标出一处有效挖空（可拖选文字后点上方「标为 ==挖空==」）";
            return;
        }
        if (!hasQuestionContent(joined)) {
            errorMsg = "除挖空内容外，还需保留至少一处可见题干文本";
            return;
        }
        if (isMultiBlock && cleaned.length < 2) {
            errorMsg = "多块合并挖空至少保留 2 个非空内容块";
            return;
        }
        errorMsg = "";
        isSubmitting = true;
        try {
            const ok = await onConfirm({
                blocks: cleaned,
                deckID: selectedDeckID || undefined,
            });
            if (ok !== false) {
                onClose();
            }
        } catch (err: any) {
            const msg = sanitizeLvUserError(err) ?? "挖空制卡失败";
            errorMsg = msg;
            showMessage(msg, 3200, "error");
        } finally {
            isSubmitting = false;
        }
    }

    function handleKeydown(e: KeyboardEvent) {
        if (isImeComposing(e)) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
            return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void handleSubmit();
        }
    }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="lv-cm-wrap" onkeydown={handleKeydown}>
    <div class="lv-cm-toolbar">
        <button
            type="button"
            class="b3-button b3-button--outline lv-cm-mark-btn"
            disabled={isSubmitting}
            onclick={wrapSelectionAsCloze}
        >
            <LvIcon name="target" size={14} />
            <span>{tx(t, "c1254_cards_0228", "将选中文字标为 ==挖空==")}</span>
        </button>
        <span class="lv-cm-badge" class:is-ready={clozeCount > 0}>
            {clozeCount > 0 ? `已标 ${clozeCount} 处挖空` : "尚未标记挖空"}
        </span>
    </div>

    <div class="lv-cm-hint">
        {isMultiBlock
            ? `已按页面序载入 ${blockDrafts.length} 个块（确认后合并为垂直超级块，取消不改动原文）。拖选文字后点「标为 ==挖空==」或手写 ==答案==。`
            : "在下方拖选要考察的词句并点击「标为 ==挖空==」（或直接输入 ==答案==），取消不改动原文。"}
    </div>

    <div class="lv-cm-list">
        {#each blockDrafts as _, idx (idx)}
            <div class="lv-cm-block">
                <label class="lv-cm-label" for={`lv-cm-ta-${idx}`}>
                    {isMultiBlock ? `第 ${idx + 1} 块` : "卡片正文"}
                </label>
                <textarea
                    id={`lv-cm-ta-${idx}`}
                    bind:this={textareaRefs[idx]}
                    bind:value={blockDrafts[idx]}
                    rows={Math.min(6, Math.max(2, (blockDrafts[idx] ?? "").split("\n").length + 1))}
                    class="b3-text-field lv-cm-ta"
                    disabled={isSubmitting}
                    onfocus={() => (activeIndex = idx)}
                ></textarea>
            </div>
        {/each}
    </div>

    <div class="lv-cm-deck-row">
        <span class="lv-cm-label">{tx(t, "c1254_cards_0229", "目标卡组")}</span>
        {#if isDecksLoading}
            <span class="lv-cm-muted" role="status" aria-busy="true">{tx(t, "c1254_cards_0230", "正在加载卡组…")}</span>
        {:else if safeDecks.length > 0}
            <div class="lv-cm-deck-picker">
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
                    testid="lv-cm-deck-picker"
                />
            </div>
        {:else}
            <span class="lv-cm-muted">{tx(t, "c1254_cards_0231", "将自动加入默认卡组「小驴闪卡」")}</span>
        {/if}
    </div>

    {#if errorMsg}
        <div class="lv-cm-err" role="alert">{errorMsg}</div>
    {/if}

    <div class="lv-cm-actions">
        <button type="button" class="b3-button b3-button--cancel" disabled={isSubmitting} onclick={onClose}>
            {t?.common?.cancel ?? "取消"}
        </button>
        <button
            type="button"
            class="b3-button b3-button--text lv-cm-submit"
            disabled={isSubmitting || !combinedValid}
            onclick={() => void handleSubmit()}
        >
            {isSubmitting ? "正在制卡…" : isMultiBlock ? "合并为垂直挖空卡并入组" : "生成挖空卡并入组"}
        </button>
    </div>
</div>

<style>
    .lv-cm-wrap {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        padding: var(--lv-sp-1) 0;
        color: var(--lv-color-text);
    }
    .lv-cm-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
    }
    .lv-cm-mark-btn {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-space-3);
        min-height: var(--lv-control-height-compact);
    }
    .lv-cm-badge {
        font-size: var(--lv-type-small-size);
        padding: var(--lv-space-1) var(--lv-space-5);
        border-radius: var(--lv-r-pill);
        background: var(--lv-color-surface-subtle);
        color: var(--lv-color-text-muted);
        border: 1px solid var(--lv-border);
    }
    .lv-cm-badge.is-ready {
        background: color-mix(in srgb, var(--lv-color-brand) 14%, var(--lv-color-surface));
        color: var(--lv-color-brand-strong);
        border-color: var(--lv-primary-border);
    }
    .lv-cm-hint {
        font-size: var(--lv-type-small-size);
        line-height: var(--lv-type-meta-line);
        color: var(--lv-color-text-muted);
    }
    .lv-cm-list {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-5);
        max-height: min(46dvh, 340px);
        overflow-y: auto;
        overscroll-behavior: contain;
    }
    .lv-cm-block {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
    }
    .lv-cm-label {
        font-size: var(--lv-type-small-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-text);
    }
    .lv-cm-ta {
        width: 100%;
        box-sizing: border-box;
        font-family: inherit;
        line-height: var(--lv-lh-meta);
        resize: vertical;
        padding: var(--lv-sp-2) var(--lv-space-5);
    }
    .lv-cm-deck-row {
        display: flex;
        align-items: center;
        gap: var(--lv-space-5);
        flex-wrap: wrap;
    }
    .lv-cm-deck-picker {
        flex: 1 1 auto;
        min-width: 0;
    }
    .lv-cm-muted {
        font-size: var(--lv-type-small-size);
        color: var(--lv-color-text-muted);
    }
    .lv-cm-err {
        font-size: var(--lv-type-small-size);
        color: var(--lv-color-danger);
        background: var(--lv-danger-soft);
        border: 1px solid var(--lv-danger-border);
        padding: var(--lv-sp-2) var(--lv-space-5);
        border-radius: var(--lv-r-tag);
    }
    .lv-cm-actions {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        padding-top: var(--lv-sp-1);
    }
    @media (max-width: 480px) {
        .lv-cm-wrap {
            width: 100%;
            max-width: 100%;
            max-height: min(86dvh, 100%);
            padding: 0;
            overflow: hidden;
        }
        .lv-cm-list {
            flex: 1 1 auto;
            min-height: 0;
            max-height: none;
        }
        .lv-cm-deck-row {
            flex-direction: column;
            align-items: stretch;
            gap: var(--lv-sp-1);
        }
        .lv-cm-mark-btn,
        .lv-cm-actions .b3-button {
            min-height: 44px;
        }
        .lv-cm-actions .b3-button {
            flex: 1 1 auto;
            min-width: 0;
        }
    }
</style>
