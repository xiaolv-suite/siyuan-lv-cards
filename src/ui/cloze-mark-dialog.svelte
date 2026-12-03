<script lang="ts">
    import { onMount } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { showMessage } from "@/libs/notice";
    import { hasMarkedAnswer, hasQuestionContent } from "@/core/flashcard-quality";
    import type { RiffDeck } from "@/api/riff";

    interface Props {
        blockID: string;
        initialBlocks: string[];
        isMultiBlock?: boolean;
        decks?: RiffDeck[];
        decksLoading?: boolean;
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
            const msg = err?.message ?? String(err) ?? "挖空制卡失败";
            errorMsg = msg;
            showMessage(msg, 3200, "error");
        } finally {
            isSubmitting = false;
        }
    }

    function handleKeydown(e: KeyboardEvent) {
        if ((e as any).isComposing || e.keyCode === 229) return;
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
            <span>将选中文字标为 ==挖空==</span>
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
        <label class="lv-cm-label" for="lv-cm-deck">目标卡组</label>
        {#if isDecksLoading}
            <span class="lv-cm-muted">正在加载卡组…</span>
        {:else if safeDecks.length > 0}
            <select
                id="lv-cm-deck"
                class="b3-select lv-cm-select"
                bind:value={selectedDeckID}
                disabled={isSubmitting}
                onchange={() => (userSelectedDeck = true)}
            >
                {#each safeDecks as d (d.id)}
                    <option value={d.id}>{d.name} ({d.size})</option>
                {/each}
            </select>
        {:else}
            <span class="lv-cm-muted">将自动加入默认卡组「小驴闪卡」</span>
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
        gap: 12px;
        padding: 4px 2px;
        color: var(--b3-theme-on-background);
    }
    .lv-cm-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
    }
    .lv-cm-mark-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-height: 36px;
    }
    .lv-cm-badge {
        font-size: 12px;
        padding: 3px 10px;
        border-radius: 999px;
        background: var(--b3-theme-surface);
        color: var(--b3-theme-on-surface-light);
        border: 1px solid var(--b3-border-color);
    }
    .lv-cm-badge.is-ready {
        background: color-mix(in srgb, var(--b3-theme-primary) 14%, var(--b3-theme-surface));
        color: var(--b3-theme-primary);
        border-color: color-mix(in srgb, var(--b3-theme-primary) 40%, transparent);
    }
    .lv-cm-hint {
        font-size: 12px;
        line-height: 1.5;
        color: var(--b3-theme-on-surface-light);
    }
    .lv-cm-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
        max-height: min(46dvh, 340px);
        overflow-y: auto;
    }
    .lv-cm-block {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }
    .lv-cm-label {
        font-size: 12px;
        font-weight: 600;
        color: var(--b3-theme-on-surface);
    }
    .lv-cm-ta {
        width: 100%;
        box-sizing: border-box;
        font-family: inherit;
        line-height: 1.5;
        resize: vertical;
        padding: 8px 10px;
    }
    .lv-cm-deck-row {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
    }
    .lv-cm-select {
        flex: 1;
        min-width: 180px;
    }
    .lv-cm-muted {
        font-size: 12px;
        color: var(--b3-theme-on-surface-light);
    }
    .lv-cm-err {
        font-size: 12px;
        color: var(--b3-card-error-color, #d93025);
        background: color-mix(in srgb, var(--b3-card-error-color, #d93025) 10%, var(--b3-theme-surface));
        padding: 8px 10px;
        border-radius: 6px;
    }
    .lv-cm-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        padding-top: 4px;
    }
    @media (max-width: 520px) {
        .lv-cm-mark-btn,
        .lv-cm-actions .b3-button {
            min-height: 44px;
        }
    }
</style>
