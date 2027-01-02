<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    /** BX-2 W2（v0.162.0）：卡片人工编辑 + 写前差异预览（Kit 级，props 注入可测）。
     * 单字段=块 markdown 整体（三字段级 diff 待字段↔块映射设计定稿后接入 BX-9）。
     * 验收硬性要求：差异先于写入可见；取消/拒绝保留原卡；纯前端流转，不产生评分/外发。 */
    import { charDiff } from "@/core/field-diff";
    import { checkMinimumInformationPrinciple } from "@/core/incremental-learning";
    import { tx } from "@/libs/i18n-tx";
    import { onDestroy, onMount } from "svelte";

    let { t, original, onsave, oncancel }: {
        t: any;
        /** 原始块内容（markdown） */
        original: string;
        /** 保存回调（宿主 updateBlock）；resolve(false)=保存失败，面板保持打开可重试 */
        onsave: (md: string) => Promise<boolean | string>;
        oncancel: () => void;
    } = $props();

    // svelte-ignore state_referenced_locally -- 编辑器以打开时的原文为基准（对比锚点刻意固化）；切换详情块时组件随 drawer 重建
    let text = $state(original);
    let saving = $state(false);
    let errMsg = $state("");
    let textareaEl = $state<HTMLTextAreaElement | null>(null);

    /** T-P1-05（R-闪卡-05）：390×844 小屏操作栏吸底，并用 visualViewport 抬起软键盘，保证保存/取消始终可达。 */
    let keyboardInset = $state(0);
    function measureViewport() {
        if (typeof window === "undefined" || !window.visualViewport) {
            keyboardInset = 0;
            return;
        }
        const vv = window.visualViewport;
        const hidden = Math.max(0, window.innerHeight - vv.height - (vv.offsetTop || 0));
        keyboardInset = hidden > 100 ? Math.round(hidden) : 0;
    }
    function onViewportChange() {
        measureViewport();
        if (keyboardInset > 0) {
            const active = document.activeElement as HTMLElement | null;
            if (active && active === textareaEl) {
                active.scrollIntoView?.({ block: "nearest" });
            }
        }
    }
    onMount(() => {
        measureViewport();
        window.visualViewport?.addEventListener("resize", onViewportChange);
        window.visualViewport?.addEventListener("scroll", onViewportChange, { passive: true });
        window.addEventListener("resize", onViewportChange);
        return () => {
            window.visualViewport?.removeEventListener("resize", onViewportChange);
            window.visualViewport?.removeEventListener("scroll", onViewportChange);
            window.removeEventListener("resize", onViewportChange);
        };
    });
    onDestroy(() => {
        window.visualViewport?.removeEventListener("resize", onViewportChange);
        window.visualViewport?.removeEventListener("scroll", onViewportChange);
        window.removeEventListener("resize", onViewportChange);
    });

    function wrapSelectionWithCloze() {
        if (!textareaEl) return;
        const start = textareaEl.selectionStart;
        const end = textareaEl.selectionEnd;
        const selected = text.slice(start, end);
        if (selected) {
            text = text.slice(0, start) + `==${selected}==` + text.slice(end);
            setTimeout(() => {
                textareaEl?.focus();
                textareaEl?.setSelectionRange(start + 2, end + 2);
            }, 0);
        } else {
            text = text.slice(0, start) + `==答案==` + text.slice(end);
            setTimeout(() => {
                textareaEl?.focus();
                textareaEl?.setSelectionRange(start + 2, start + 4);
            }, 0);
        }
    }
    // 差异重算防抖（AQ-548 同款 200ms）：长文输入不逐键跑 diff
    // svelte-ignore state_referenced_locally -- 同上：diff 基准=打开时原文
    let deferred = $state(original);
    let timer: ReturnType<typeof setTimeout> | null = null;
    $effect(() => {
        text;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { deferred = text; }, 200);
        return () => { if (timer) clearTimeout(timer); };
    });

    const segments = $derived(charDiff(original, deferred));
    const changed = $derived(deferred !== original);
    const overloadNotice = $derived(checkMinimumInformationPrinciple(text));

    async function save() {
        if (!changed || saving) return;
        saving = true;
        errMsg = "";
        try {
            const ok = await onsave(text);
            if (typeof ok === "string") errMsg = ok;
            else if (!ok) errMsg = t.editor.saveFail;
        } catch (error) {
            // 宿主写入回调可能直接抛出网络/内核错误；保持编辑现场并给出可重试的同一保存入口。
            const reason = sanitizeLvUserError(error);
            errMsg = reason ? `${t.editor.saveFail}：${reason}` : t.editor.saveFail;
        } finally {
            saving = false;
        }
    }
</script>

<section class="lv-editor" aria-label={t.editor.title}>
    <div class="lv-editor-head ft__smaller ft__on-surface">
        <span>{t.editor.title}</span>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-editor-cloze-btn"
            title="为选中内容快速添加 ==答案== 挖空（快捷键：Ctrl+H）"
            aria-keyshortcuts="Control+h Meta+h"
            onclick={wrapSelectionWithCloze}
        >
            {tx(t, "c1254_cards_0242", "== 挖空 ==")}
        </button>
    </div>
    <div class="lv-editor-body">
        <textarea
            bind:this={textareaEl}
            class="b3-text-field lv-editor-input"
            bind:value={text}
            aria-label={t.editor.inputLabel}
            rows={4}
            disabled={saving}
            spellcheck="false"
            onkeydown={(e: KeyboardEvent) => {
                if (isImeComposing(e)) return;
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "h") {
                    e.preventDefault();
                    e.stopPropagation();
                    wrapSelectionWithCloze();
                } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && changed && !saving) {
                    e.preventDefault();
                    e.stopPropagation();
                    save();
                } else if (e.key === "Escape" && !saving) {
                    e.preventDefault();
                    e.stopPropagation();
                    oncancel();
                }
            }}
        ></textarea>
        <div class="lv-editor-diff" aria-label={t.editor.diffLabel}>
            {#if !changed}
                <span class="ft__smaller ft__on-surface">{t.editor.noChange}</span>
            {:else}
                {#each segments as seg, i (i)}
                    {#if seg.kind === "same"}<span>{seg.text}</span>
                    {:else if seg.kind === "del"}<del class="lv-editor-del">{seg.text}</del>
                    {:else}<ins class="lv-editor-add">{seg.text}</ins>
                    {/if}
                {/each}
            {/if}
        </div>
    </div>
    {#if overloadNotice.overloaded}
        <div class="lv-editor-overload-tip ft__smaller" role="status">
            {overloadNotice.suggestion}
        </div>
    {/if}
    {#if errMsg}<div class="lv-editor-err ft__smaller" role="alert" aria-live="assertive">{errMsg}</div>{/if}
    <div
        class="lv-editor-actions"
        class:lv-editor-actions--raised={keyboardInset > 0}
        data-lv="card-editor-actions"
        style={keyboardInset > 0 ? `bottom: calc(${keyboardInset}px + env(safe-area-inset-bottom, 0px));` : undefined}
    >
        <button
            class="b3-button lv-btn-primary b3-button--small"
            disabled={!changed || saving}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            title={`${t.editor.save} (Ctrl+Enter)`}
            onclick={save}
        >
            {saving ? t.editor.saving : t.editor.save}
        </button>
        <button
            class="b3-button b3-button--small"
            disabled={saving}
            aria-keyshortcuts="Escape"
            title={`${t.editor.cancel} (Esc)`}
            onclick={oncancel}
        >
            {t.editor.cancel}
        </button>
        <span class="ft__smaller ft__on-surface lv-editor-hint">{t.editor.hint}</span>
    </div>
</section>

<style>
    .lv-editor {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-4);
        padding: var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-card), var(--lv-inset-shine);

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
    .lv-editor-overload-tip {
        margin: var(--lv-sp-1) 0;
        padding: calc(var(--lv-space-unit) * 3) calc(var(--lv-space-unit) * 6);
        border-radius: var(--lv-r-m);
        background: var(--lv-warn-soft);
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 28%, transparent);
        color: var(--lv-color-on-warning-soft);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-editor-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
    }
    .lv-editor-body {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);

        @media (min-width: 760px) {
            @container (min-width: 640px) {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: var(--lv-sp-3);
                align-items: stretch;

                .lv-editor-input,
                .lv-editor-diff {
                    height: 100%;
                    min-height: 130px;
                    max-height: 220px;
                    box-sizing: border-box;
                }
            }
        }
    }
    .lv-editor-cloze-btn {
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 5);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-brand);
        border-color: var(--lv-primary-border);
        background: var(--lv-primary-soft);
    }
    .lv-editor-input {
        width: 100%;
        resize: vertical;
        font-size: var(--lv-type-body-size);
        touch-action: manipulation;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
            border-color: var(--lv-color-brand);
        }
    }
    .lv-editor-diff {
        max-height: 160px;
        overflow: auto;
        padding: var(--lv-sp-2);
        background: var(--lv-color-canvas);
        border-radius: var(--lv-r-s);
        font-size: var(--lv-type-body-size);
        white-space: pre-wrap;
        word-break: break-word;
    }
    .lv-editor-del { color: var(--lv-color-danger); text-decoration: line-through; }
    .lv-editor-add {
        color: var(--lv-color-success);
        text-decoration: none;
        background: color-mix(in srgb, var(--lv-color-success) 12%, transparent);
        border-radius: var(--lv-r-track);
    }
    .lv-editor-err {
        color: var(--lv-color-danger);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-editor-actions {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
    }
    .lv-editor-hint {
        flex: 1;
        text-align: right;
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    @media (max-width: 640px) {
        .lv-editor {
            padding-bottom: 0;
            padding-left: calc(var(--lv-sp-3) + env(safe-area-inset-left, 0px));
            padding-right: calc(var(--lv-sp-3) + env(safe-area-inset-right, 0px));
        }
        .lv-editor-input,
        .lv-editor-diff {
            scroll-margin-bottom: 104px;
        }
        .lv-editor-actions {
            position: sticky;
            bottom: 0;
            z-index: 4;
            flex-wrap: wrap;
            gap: var(--lv-sp-2);
            margin: 0 calc(var(--lv-sp-3) * -1);
            padding: var(--lv-sp-2) var(--lv-sp-3) calc(var(--lv-sp-2) + env(safe-area-inset-bottom, 0px));
            background: color-mix(in srgb, var(--lv-color-surface) 96%, transparent);
            border-top: 1px solid var(--lv-border);
            box-shadow: 0 -4px 12px color-mix(in srgb, var(--lv-color-text) 8%, transparent);
            backdrop-filter: blur(6px);
        }
        .lv-editor-actions .b3-button {
            min-height: 40px;
            min-width: 72px;
        }
        .lv-editor-actions--raised {
            box-shadow: 0 -6px 18px color-mix(in srgb, var(--lv-color-text) 14%, transparent);
        }
        .lv-editor-hint { flex: 1 1 100%; text-align: left; }
    }
</style>
