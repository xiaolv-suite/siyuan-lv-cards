<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onMount } from "svelte";
    import { showMessage } from "@/libs/notice";
    import { tx } from "@/libs/i18n-tx";
    import { getNotebooks } from "@/api/siyuan";
    import { annotateNotebookOptions, type AnnotatedNotebookOption } from "@/libs/lv-encrypted-notebook";
    import { kernel38WriteBanner } from "@/core/encrypted-notebook";
    import LvSection from "./kit/LvSection.svelte";
    import LvRow from "./kit/LvRow.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { formatRiffCardEntryError } from "@/api/due-shared";
    import { allTypeSampleCards } from "@/core/sample-cards";

    let { i18n, applyPersona, createSampleCards, openReview, openHelp, openSampleDoc, onClose }: {
        i18n: any;
        applyPersona: (id: "exam" | "notes" | "language") => void;
        createSampleCards: (notebookId: string) => Promise<string | null>;
        openReview: () => void;
        openHelp: () => void;
        openSampleDoc: (docId: string) => void;
        onClose: () => void;
    } = $props();
    const t = $derived(i18n);

    /** 示例库真实条数（单一事实源）：文案里的卡型数量一律按它归一，避免与示例库漂移。 */
    const SAMPLE_TOTAL = allTypeSampleCards().length;

    /**
     * 存量 i18n 文案仍写着「13 类卡面 / 13 类示例卡」：渲染时按示例库实际条数归一为
     * 「${N} 张全类型示例卡」。zh-CN/en 词典源文案已统一为实际张数（24 张全类型示例卡），
     * 此兼容映射只兜底旧版自定义词典，避免界面数字与示例卡清单对不上。
     */
    function sampleCopy(text: unknown, fallback: string): string {
        const base = String(text ?? "").trim() || fallback;
        return base
            .replace(/(\d+)\s*类卡面/g, `${SAMPLE_TOTAL} 张全类型示例卡`)
            .replace(/(\d+)\s*类示例卡/g, `${SAMPLE_TOTAL} 张全类型示例卡`)
            .replace(/(\d+)\s*张示例卡/g, `${SAMPLE_TOTAL} 张全类型示例卡`)
            .replace(/(\d+)\s*card faces/gi, `${SAMPLE_TOTAL} sample cards covering all types`)
            .replace(/(\d+)\s*card types/gi, `${SAMPLE_TOTAL} sample cards covering all types`);
    }

    let step = $state(1);
    let persona = $state<"exam" | "notes" | "language" | "">("");
    let notebooks: AnnotatedNotebookOption[] = $state([]);
    let nbId = $state("");
    let notebookLoading = $state(true);
    let notebookError = $state("");
    let busy = $state(false);
    let errorMsg = $state("");
    let sampleDocId = $state("");
    /** T-P1-05：60 秒首卡闭环——先做卡、再当场复习第一张卡，最后才谈画像/目标/高级设置。 */
    let reviewRevealed = $state(false);
    const firstCard = $derived.by(() => {
        const item = allTypeSampleCards().find((c) => c.kind === "qa") ?? allTypeSampleCards()[0];
        if (!item) return { q: "", a: "" };
        const [head, ...rest] = item.md.split(/\n==/);
        const answer = rest.join("\n==").replace(/==\s*$/, "").trim();
        return { q: head.trim(), a: answer };
    });
    const selectedNotebook = $derived(notebooks.find((n) => n.value === nbId));
    const writeBanner = $derived(kernel38WriteBanner({
        notebookName: selectedNotebook?.encrypted ? selectedNotebook.label : undefined,
        action: "创建示例卡",
    }, t.degraded38Notice));

    const personaKeys = [
        { id: "exam", nameKey: "personaExam" },
        { id: "notes", nameKey: "personaNotes" },
        { id: "language", nameKey: "personaLanguage" },
    ] as const;

    async function loadNotebooks() {
        notebookLoading = true;
        notebookError = "";
        try {
            const items = (await getNotebooks()).map((n) => ({
                id: n.id, name: n.name, encrypted: n.encrypted, unlocked: n.unlocked, state: n.state,
            }));
            notebooks = annotateNotebookOptions(items, { action: "创建示例卡" });
            const selectable = notebooks.filter((n) => !n.disabled);
            if (selectable.length > 0) {
                const preferred = selectable.find((n) => /(🐴\s*)?小驴(生态|空间|笔记本|闪卡)/.test(n.label)) ?? selectable[0];
                nbId = preferred.value;
            } else {
                nbId = "";
                notebookError = t.onboardingNoNotebook;
            }
        } catch (e: any) {
            nbId = "";
            notebookError = sanitizeLvUserError(e);
        } finally {
            notebookLoading = false;
        }
    }

    onMount(() => {
        void loadNotebooks();
    });

    function pickPersona(id: "exam" | "notes" | "language") {
        persona = id;
        applyPersona(id);
    }

    /** 跳过示例创建，直接完成引导进入应用 */
    function skipAllSamples() {
        finish();
    }

    function revealFirstCard() {
        reviewRevealed = true;
    }

    function rateFirstCard() {
        step = 3;
    }

    async function createSamples() {
        if (busy || !nbId) {
            errorMsg = notebooks.length === 0 ? t.onboardingNoNotebook : "";
            return;
        }
        if (selectedNotebook?.disabled) {
            errorMsg = selectedNotebook.disabledReason;
            return;
        }
        busy = true;
        errorMsg = "";
        try {
            sampleDocId = (await createSampleCards(nbId)) ?? "";
            reviewRevealed = false;
            step = 2;
        } catch (e: any) {
            errorMsg = formatRiffCardEntryError(e, t, sanitizeLvUserError(e));
        } finally {
            busy = false;
        }
    }

    function finish() {
        openReview();
        onClose();
    }

    function openSamples() {
        if (sampleDocId) openSampleDoc(sampleDocId);
        showMessage(t.onboardingSamplesTip ?? tx(t, "c1254_cards_0268", "已为您打开示例笔记！随时可点击顶栏小驴闪卡图标或按 Alt+K 开启复习"), 4000, "info");
        onClose();
    }

    function openHelpAndClose() {
        openHelp();
        onClose();
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (e.key === "Escape") {
            e.preventDefault();
            onClose();
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="lv-onboarding b3-typography">
    <div class="lv-ob-head">
        <span class="lv-ob-step">{t.onboardingStep} {step} / 3</span>
        <div class="fn__flex-1"></div>
        <button
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            style="min-height: 44px; min-width: 44px;"
            aria-keyshortcuts="Escape"
            title={`${t.onboardingSkip} (Esc)`}
            onclick={onClose}
        >
            <span>{t.onboardingSkip}</span>
        </button>
    </div>

    {#if step === 1}
        <!-- T-P1-05：首卡闭环优先——先选笔记本一键做卡，再当场复习第一张卡 -->
        <LvSection title={t.onboardingFirstCardTitle ?? "60 秒做成你的第一张卡"} sub={t.onboardingFirstCardHint ?? "选好笔记本，一键生成示例卡，马上进入第一张卡的复习闭环。"}>
            <div class="lv-ob-progress" data-lv="onboarding-progress">{t.onboardingFirstCardProgress ?? "① 做卡 → ② 复习 → ③ 完成"}</div>
            <div class="lv-ob-callout">{sampleCopy(t.onboardingOneClickHint, `点击按钮即可生成示例卡组（含 ${SAMPLE_TOTAL} 张全类型示例卡），并立即复习第一张卡。`)}</div>
            <LvRow label={t.onboardingNotebook}>
                {#snippet children()}
                    <select class="b3-select" style="min-width: 220px; flex: 1" bind:value={nbId} disabled={notebookLoading || notebooks.length === 0 || busy}>
                        {#each notebooks as n (n.value)}
                            <option value={n.value} disabled={n.disabled} title={n.disabledReason}>{n.label}{n.disabled ? ` · ${n.disabledReason}` : ""}</option>
                        {/each}
                    </select>
                {/snippet}
            </LvRow>
            {#if writeBanner.show}
                <div class="lv-notice lv-notice--warn" role="status" style="margin-top: var(--lv-sp-2)">{writeBanner.text}</div>
            {/if}
            {#if notebookLoading}
                <div class="ft__smaller ft__on-surface" role="status" style="margin-top: var(--lv-sp-2)">{t.dashboard.loading}</div>
            {:else if notebookError}
                <div class="lv-notice lv-notice--warn" role="alert" aria-live="assertive" style="margin-top: var(--lv-sp-2)">{notebookError}</div>
                <div class="fn__flex" style="justify-content: flex-end; margin-top: var(--lv-sp-1)">
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={busy} onclick={loadNotebooks}><LvIcon name="refresh" size={13} /> <span>{t.dashboard.refresh}</span></button>
                </div>
            {/if}
            {#if errorMsg}
                <div class="lv-notice lv-notice--warn" role="alert" aria-live="assertive" style="margin-top: var(--lv-sp-2); border-color: var(--lv-danger-border); background: var(--lv-danger-soft); color: var(--lv-color-danger)">{errorMsg}</div>
            {/if}
            <div class="fn__flex" style="justify-content: flex-end; align-items: center; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button class="b3-button b3-button--text" disabled={busy} onclick={skipAllSamples}>
                    <span>{t.onboardingSkipToApp ?? "跳过示例，直接开始使用"}</span> <LvIcon name="chevron-right" size={12} />
                </button>
                <button
                    class="b3-button lv-btn-primary"
                    disabled={busy || notebookLoading || !nbId || selectedNotebook?.disabled}
                    aria-busy={busy}
                    title={busy ? "…" : (t.onboardingFirstCardCta ?? "一键生成并开始第一张卡")}
                    onclick={createSamples}
                >
                    <LvIcon name="plus" size={13} />
                    <span>{busy ? (sampleCopy(t.onboardingCreatingSamples, "正在创建示例卡…")) : (t.onboardingFirstCardCta ?? "一键生成并开始第一张卡")}</span>
                </button>
            </div>
            <details class="lv-ob-advanced">
                <summary class="ft__smaller ft__on-surface">{t.onboardingTypesTitle}</summary>
                <div class="lv-ob-type-grid" style="margin-top: var(--lv-sp-2)">
                    <span><b><LvIcon name="message" size={14} /> {t.onboardingTypeQa}</b>{t.onboardingTypeQaDesc}</span>
                    <span><b><LvIcon name="edit" size={14} /> {t.onboardingTypeCloze}</b>{t.onboardingTypeClozeDesc}</span>
                    <span><b><LvIcon name="code" size={14} /> {t.onboardingTypeFormula}</b>{t.onboardingTypeFormulaDesc}</span>
                    <span><b><LvIcon name="book" size={14} /> {t.onboardingTypeList}</b>{t.onboardingTypeListDesc}</span>
                    <span><b><LvIcon name="target" size={14} /> {t.onboardingTypeConcept}</b>{t.onboardingTypeConceptDesc}</span>
                </div>
            </details>
        </LvSection>
    {:else if step === 2}
        <!-- 首卡已生成：当场翻卡复习，完成 60 秒闭环 -->
        <LvSection title={t.onboardingReviewTitle ?? "复习你的第一张卡"} sub={t.onboardingReviewHint ?? "先回忆，再翻面核对答案。"}>
            <div class="lv-ob-progress" data-lv="onboarding-progress">{t.onboardingFirstCardProgress ?? "① 做卡 → ② 复习 → ③ 完成"}</div>
            <div class="lv-card2 lv-ob-first-card" data-lv="onboarding-first-card">
                <div class="lv-eyebrow">{t.aiWizard?.previewQLabel ?? "问题"}</div>
                <div class="lv-ob-first-q">{firstCard.q}</div>
                {#if !reviewRevealed}
                    <div class="fn__flex" style="justify-content: flex-end; margin-top: var(--lv-sp-3)">
                        <button class="b3-button lv-btn-primary" onclick={revealFirstCard} data-lv="onboarding-reveal">
                            <LvIcon name="eye" size={13} /> <span>{t.onboardingReviewReveal ?? "显示答案"}</span>
                        </button>
                    </div>
                {:else}
                    <div class="lv-ob-first-a" data-lv="onboarding-first-answer">
                        <div class="lv-eyebrow">{t.aiWizard?.previewALabel ?? "答案"}</div>
                        <div>{firstCard.a}</div>
                    </div>
                    <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                        <button class="b3-button lv-btn-primary" onclick={rateFirstCard} data-lv="onboarding-rate">
                            <LvIcon name="check" size={13} /> <span>{t.onboardingReviewGood ?? "记住了，完成首卡"}</span>
                        </button>
                    </div>
                {/if}
            </div>
            {#if writeBanner.show}
                <div class="lv-notice lv-notice--warn" role="status" style="margin-top: var(--lv-sp-2)">{writeBanner.text}</div>
            {/if}
            <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                {#if sampleDocId}
                    <button class="b3-button b3-button--outline lv-btn-tool" onclick={openSamples}><LvIcon name="book" size={12} /> <span>{t.onboardingOpenSamples}</span></button>
                {/if}
                <button class="b3-button b3-button--outline lv-btn-tool" onclick={() => { reviewRevealed = false; step = 1; }}><LvIcon name="chevron-left" size={12} /> <span>{t.onboardingBack}</span></button>
            </div>
        </LvSection>
    {:else}
        <LvSection title={t.onboardingDoneTitle}>
            <div class="lv-ob-progress" data-lv="onboarding-progress">{t.onboardingFirstCardProgress ?? "① 做卡 → ② 复习 → ③ 完成"}</div>
            <div class="ft__on-surface lv-ob-done-desc">{t.onboardingDoneDesc}</div>
            <div class="lv-ob-callout lv-ob-goals-hint" data-lv="onboarding-goals-hint">{t.onboardingDoneGoalsHint ?? "每日目标、AI 与高级选项都可以在设置中随时调整。"}</div>
            <div class="lv-ob-persona-compact">
                <div class="ft__smaller ft__on-surface" style="margin-bottom: var(--lv-sp-2)">{t.onboardingPersonaOptional ?? "顺手选个使用画像（可选，稍后可在设置修改）"}</div>
                <div class="fn__flex fn__flex-wrap lv-ob-cards">
                    {#each personaKeys as p (p.id)}
                        <button type="button" class="lv-persona" class:lv-persona-active={persona === p.id} onclick={() => pickPersona(p.id)}>
                            <div class="lv-persona-name">{t[p.nameKey]}</div>
                            <div class="ft__smaller ft__on-surface">{t[p.nameKey + "_desc"]}</div>
                        </button>
                    {/each}
                </div>
            </div>
            <div class="ft__smaller ft__on-surface lv-ob-doc-micro-hint">{t.onboardingDocMicroHint}</div>
            <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button class="b3-button b3-button--outline lv-btn-tool" onclick={openHelpAndClose}><LvIcon name="question" size={12} /> <span>{t.onboardingHelp}</span></button>
                {#if sampleDocId}
                    <button class="b3-button b3-button--outline lv-btn-tool" onclick={openSamples}><LvIcon name="book" size={12} /> <span>{t.onboardingOpenSamples}</span></button>
                {/if}
                <button class="b3-button lv-btn-primary" onclick={finish}>
                    <span>{t.onboardingFinish}</span> <LvIcon name="chevron-right" size={13} />
                </button>
            </div>
        </LvSection>
    {/if}
</div>

<style>
    .lv-onboarding {
        padding: var(--lv-sp-4);
        max-width: 640px;
        margin: 0 auto;
        height: 100%;
        overflow: auto;
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--lv-color-text) 18%, transparent) transparent;
        overscroll-behavior: contain;
        box-sizing: border-box;

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .b3-select {
            touch-action: manipulation;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-color: var(--lv-color-brand);
            }
        }
    }
    .lv-ob-done-desc {
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-relaxed);
        margin: var(--lv-sp-2) 0;
    }
    .lv-ob-doc-micro-hint {
        max-width: 48em;
        line-height: var(--lv-lh-body);
        margin: 0 0 var(--lv-sp-2);
        opacity: 0.78;
    }
    .lv-ob-head {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-ob-step {
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-ob-progress {
        display: inline-flex;
        align-items: center;
        margin-bottom: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 3);
        border-radius: 999px;
        background: var(--lv-primary-soft);
        border: 1px solid var(--lv-primary-border);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
    }
    .lv-ob-first-card {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-4);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-ob-first-q {
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-semibold);
        line-height: var(--lv-lh-reading, 1.65);
        text-wrap: pretty;
    }
    .lv-ob-first-a {
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-left: 3px solid var(--lv-color-brand);
        background: var(--lv-color-canvas-subtle);
        border-radius: 0 var(--lv-r-s) var(--lv-r-s) 0;
        line-height: var(--lv-lh-reading, 1.65);
        text-wrap: pretty;
    }
    .lv-ob-goals-hint { margin-bottom: var(--lv-sp-3); }
    .lv-ob-persona-compact { margin-bottom: var(--lv-sp-3); }
    .lv-ob-cards {
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-ob-type-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--lv-sp-2); }
    .lv-ob-type-grid span { display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 1); font-size: var(--lv-type-control-size); }
    .lv-ob-type-grid b { display: inline-flex; align-items: center; gap: 6px; font-size: var(--lv-type-body-size); }
    .lv-ob-callout {
        margin-bottom: var(--lv-sp-3);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-left: 3px solid var(--lv-color-brand);
        background: var(--lv-color-canvas-subtle);
        border-radius: 0 var(--lv-r-s) var(--lv-r-s) 0;
        font-size: var(--lv-type-control-size);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-ob-advanced summary { cursor: pointer; user-select: none; -webkit-user-select: none; }
    .lv-persona:disabled { opacity: 0.72; cursor: progress; }
    .lv-persona {
        flex: 1 1 140px;
        padding: var(--lv-sp-3);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        text-align: left;
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        transition: border-color var(--lv-dur-2) var(--lv-ease), transform var(--lv-dur-2) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-persona:hover {
        transform: translateY(-2px);
        box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        border-color: var(--lv-border-strong);
    }
    .lv-persona-active {
        border-color: var(--lv-color-brand);
        background: var(--lv-primary-soft);
        box-shadow: 0 0 0 1.5px var(--lv-color-brand), var(--lv-shadow-1);
    }
    .lv-persona-name {
        font-weight: var(--lv-fw-semibold);
        margin-bottom: calc(var(--lv-space-unit) * 1);
        text-wrap: balance;
    }
    @media (max-width: 480px) {
        .lv-ob-type-grid { grid-template-columns: 1fr; }
    }
</style>
