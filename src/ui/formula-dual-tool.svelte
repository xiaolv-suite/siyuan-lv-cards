<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    /**
     * WO-12 ① 制卡增强工具面板（维护页入口 → svelteDialog）。
     *
     * 为什么独立成弹窗组件：维护页内的行内展开在真机上「点了没反应」（状态切换被宿主重渲染吞掉/折叠不可见），
     * 改成由 svelteDialog 打开的独立面板（body 级浮层、自带 Esc/焦点归还），点击入口必有可见响应。
     *
     * 两个模式：
     *  - 公式局部挖空：选中公式内部片段 → 预览正反面（正面绝不出现答案）→ 生成 3.9 原生 cloze / typedAnswer；
     *  - 双向双卡：写 `正面 ::: 背面`（或多行 `??`）→ 预览镜像两张 → 一次生成两张独立排期的原生卡。
     * 派生块只写进插件自有文档 `/小驴闪卡/挖空与双卡派生源`，绝不改动用户原笔记。
     */
    import LvIcon from "./kit/LvIcon.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import { appendBlock, createDocWithMd, deleteBlock, listAllNotebooks, sqlQuery } from "@/api/siyuan";
    import { createNativeAdvancedSource } from "@/api/native-source-create";
    import { manageFlashcardSourceLifecycle } from "@/api/v2-client";
    import {
        commitFormulaCloze,
        describeFormulaCloze,
        planFormulaCloze,
        type FormulaClozePlan,
    } from "@/core/formula-cloze";
    import { commitDualCards, describeDualCardPlan, planDualCards, type DualCardPlan } from "@/core/dual-cards";
    import { tx } from "@/libs/i18n-tx";

    let { initialMode = "formula", t = {} }: { initialMode?: "formula" | "dual"; t?: any } = $props();

    const DERIVED_DOC_HPATH = "/小驴闪卡/挖空与双卡派生源";

    // 初始模式只取首次值：弹窗打开期间父组件不会重设它
    // svelte-ignore state_referenced_locally
    let mode = $state<"formula" | "dual">(initialMode === "dual" ? "dual" : "formula");
    let busy = $state(false);
    let errorMsg = $state("");
    let infoMsg = $state("");
    let draft = $state("");
    let textarea = $state<HTMLTextAreaElement | null>(null);
    let formulaPlan = $state<FormulaClozePlan | null>(null);
    let dualPlan = $state<DualCardPlan | null>(null);
    let derivedDocID = $state("");

    function resetPreview() {
        formulaPlan = null;
        dualPlan = null;
        errorMsg = "";
        infoMsg = "";
    }

    function switchMode(next: "formula" | "dual") {
        mode = next;
        resetPreview();
    }

    function preview() {
        resetPreview();
        const md = String(draft ?? "");
        if (!md.trim()) {
            errorMsg = mode === "formula" ? "先把含公式的 Markdown 贴进来" : "先写一条双向卡语法";
            return;
        }
        try {
            if (mode === "formula") {
                const el = textarea;
                const start = el?.selectionStart ?? 0;
                const end = el?.selectionEnd ?? 0;
                if (end <= start) {
                    errorMsg = "请先在输入框里选中公式内的片段（只选公式体内部，不要带 $ 定界符）";
                    return;
                }
                formulaPlan = planFormulaCloze(md, { start, end });
                infoMsg = describeFormulaCloze(formulaPlan);
            } else {
                dualPlan = planDualCards(md);
                infoMsg = describeDualCardPlan(dualPlan);
            }
        } catch (e) {
            errorMsg = sanitizeLvUserError(e);
        }
    }

    /** 派生块落在插件自有文档里（绝不写用户原文档） */
    async function ensureDerivedDoc(): Promise<string> {
        if (derivedDocID) return derivedDocID;
        const escapedPath = DERIVED_DOC_HPATH.replace(/'/g, "''");
        const rows = await sqlQuery(`SELECT id FROM blocks WHERE type = 'doc' AND hpath = '${escapedPath}' LIMIT 1`).catch(() => []);
        const existing = String((rows?.[0] as Record<string, unknown>)?.id ?? "").trim();
        if (existing) {
            derivedDocID = existing;
            return derivedDocID;
        }
        const notebooks = await listAllNotebooks();
        const notebook = notebooks.find((nb) => !nb.closed && !nb.encrypted) ?? notebooks.find((nb) => !nb.closed);
        if (!notebook) throw new Error("找不到可用笔记本，无法创建派生卡文档");
        const created = await createDocWithMd(notebook.id, DERIVED_DOC_HPATH, "");
        if (!created) throw new Error("创建派生卡文档失败");
        derivedDocID = created;
        return derivedDocID;
    }

    function makeCreateSource() {
        return async (input: { blockIDs: string[]; mode: "cloze" | "typedAnswer"; sourceID?: string; reviewSetIDs?: string[] }) => {
            const created = await createNativeAdvancedSource({
                sourceID: input.sourceID || `lv-wo12-${Date.now().toString(36)}`,
                blockIDs: input.blockIDs,
                mode: input.mode,
                reviewSetIDs: input.reviewSetIDs ?? [],
            });
            return { sourceID: created.sourceID, cardIDs: created.cardIDs };
        };
    }

    function makeBaseIO() {
        return {
            appendBlock: async (markdown: string, docID: string) => {
                const ids = await appendBlock("markdown", markdown, docID);
                return String(ids?.[0] ?? "");
            },
            removeBlock: async (blockID: string) => {
                await deleteBlock(blockID).catch(() => {});
            },
            removeSource: async (sourceID: string) => {
                await manageFlashcardSourceLifecycle({
                    operationID: `lv-wo12-del-${Date.now().toString(36)}`,
                    sourceID,
                    action: "delete",
                    changedAt: Date.now(),
                }).catch(() => {});
            },
        };
    }

    async function createFormulaCard() {
        if (!formulaPlan || busy) return;
        busy = true;
        errorMsg = "";
        infoMsg = "";
        try {
            const parentID = await ensureDerivedDoc();
            const io = { ...makeBaseIO(), createSource: makeCreateSource() };
            const result = await commitFormulaCloze(io, formulaPlan, { parentID });
            if (!result.created) {
                errorMsg = `制卡失败${result.rolledBack ? "（已回滚，未留下残留）" : ""}：${result.error ?? "未知错误"}`;
                return;
            }
            infoMsg = `已生成原生${formulaPlan.mode === "cloze" ? "挖空" : "打字"}卡：${result.cardIDs.length} 张（派生块在「${DERIVED_DOC_HPATH}」）`;
            formulaPlan = null;
        } catch (e) {
            errorMsg = sanitizeLvUserError(e);
        } finally {
            busy = false;
        }
    }

    async function createDualCards() {
        if (!dualPlan || busy) return;
        busy = true;
        errorMsg = "";
        infoMsg = "";
        try {
            const parentID = await ensureDerivedDoc();
            const createSource = makeCreateSource();
            const io = {
                ...makeBaseIO(),
                createSource: async (input: { blockID: string; sourceID: string; reviewSetIDs: string[] }) =>
                    createSource({
                        blockIDs: [input.blockID],
                        mode: "cloze",
                        sourceID: input.sourceID,
                        reviewSetIDs: input.reviewSetIDs,
                    }),
            };
            const result = await commitDualCards(io, dualPlan, { parentID });
            if (!result.created) {
                errorMsg = `双卡生成失败${result.rolledBack ? "（已回滚，未留下残留）" : ""}：${result.error ?? "未知错误"}`;
                return;
            }
            infoMsg = `已生成 ${result.cards.length} 张独立排期的原生卡（正/反各一，派生块在「${DERIVED_DOC_HPATH}」）`;
            dualPlan = null;
        } catch (e) {
            errorMsg = sanitizeLvUserError(e);
        } finally {
            busy = false;
        }
    }
</script>

<div class="lv-tool" data-testid="formula-dual-tool" data-mode={mode}>
    <div class="lv-tool-head">
        <div class="lv-tool-tabs" role="tablist" aria-label="制卡增强模式">
            <button
                type="button"
                role="tab"
                aria-selected={mode === "formula"}
                class="b3-button b3-button--small lv-tool-tab {mode === "formula" ? "lv-btn-primary" : "b3-button--outline"}"
                onclick={() => switchMode("formula")}
            >{tx(t, "c1254_cards_0198", "公式局部挖空")}</button>
            <button
                type="button"
                role="tab"
                aria-selected={mode === "dual"}
                class="b3-button b3-button--small lv-tool-tab {mode === "dual" ? "lv-btn-primary" : "b3-button--outline"}"
                onclick={() => switchMode("dual")}
            >{tx(t, "c1254_cards_0199", "双向双卡")}</button>
        </div>
        <LvChip tone="default">{mode === "formula" ? "只挖公式内片段" : "一次两张独立卡"}</LvChip>
    </div>

    <p class="lv-tool-note ft__smaller ft__on-surface">
        {#if mode === "formula"}
            {tx(t, "c1254_cards_0200", "粘贴含公式的 Markdown，选中公式内部的片段（不要带")} <code>$</code> {tx(t, "c1254_cards_0201", "定界符）再点预览：正面只留空孔，答案不会提前出现。")}
        {:else}
            {tx(t, "c1254_cards_0202", "写")} <code>{tx(t, "c1254_cards_0203", "正面 ::: 背面")}</code>{tx(t, "c1254_cards_0204", "，或多行")} <code>{tx(t, "c1254_cards_0205", "正面")}</code> / <code>??</code> / <code>{tx(t, "c1254_cards_0206", "背面")}</code>{tx(t, "c1254_cards_0207", "；文档里写同样语法后跑命令「扫描本文档标记符制卡」也会一次出两张独立卡。")}
        {/if}
        {tx(t, "c1254_cards_0208", "派生块只写进插件自有文档，原笔记一个字都不改。")}
    </p>

    <textarea
        bind:this={textarea}
        class="b3-text-field fn__block lv-tool-textarea"
        rows="5"
        bind:value={draft}
        aria-label={mode === "formula" ? "含 LaTeX 公式的 Markdown" : "双向卡语法内容"}
        data-testid="tool-draft"
        placeholder={mode === "formula"
            ? "例如：能量方程 $E = mc^2$ 描述了质能关系（选中 mc^2 再点预览）"
            : "例如：扩容 ::: 增加副本数"}
    ></textarea>

    <div class="lv-tool-row">
        <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" data-testid="tool-preview" onclick={preview}>
            <LvIcon name="eye" size={13} />
            <span>{mode === "formula" ? "预览选区" : "预览两张卡"}</span>
        </button>
        {#if formulaPlan}
            <button type="button" class="b3-button b3-button--small lv-btn-primary lv-btn-tool" disabled={busy} onclick={createFormulaCard}>
                <LvIcon name="plus" size={13} />
                <span>{busy ? "生成中…" : "生成原生卡"}</span>
            </button>
        {/if}
        {#if dualPlan}
            <button type="button" class="b3-button b3-button--small lv-btn-primary lv-btn-tool" disabled={busy} onclick={createDualCards}>
                <LvIcon name="plus" size={13} />
                <span>{busy ? "生成中…" : "一次生成正反两张"}</span>
            </button>
        {/if}
    </div>

    {#if formulaPlan}
        <div class="lv-tool-preview" data-testid="formula-preview">
            <div><span>{tx(t, "c1254_cards_0209", "正面（无答案）")}</span><code class="lv-tool-front">{formulaPlan.frontText}</code></div>
            <div><span>{tx(t, "c1254_cards_0210", "背面")}</span><code>{formulaPlan.backText}</code></div>
            <div><span>{tx(t, "c1254_cards_0211", "派生块")}</span><code>{formulaPlan.questionMarkdown}</code></div>
            {#if formulaPlan.answerMarkdown !== formulaPlan.questionMarkdown}
                <div><span>{tx(t, "c1254_cards_0212", "答案块")}</span><code>{formulaPlan.answerMarkdown}</code></div>
            {/if}
            {#each formulaPlan.warnings as warning, i (warning + ":" + i)}
                <div class="lv-tool-warn">{warning}</div>
            {/each}
        </div>
    {/if}

    {#if dualPlan}
        <div class="lv-tool-preview" data-testid="dual-preview">
            {#each dualPlan.cards as card (card.direction)}
                <div>
                    <span>{card.direction === "forward" ? "正向卡" : "反向卡"}</span>
                    <code>{card.questionMarkdown}</code>
                </div>
            {/each}
            {#each dualPlan.warnings as warning, i (warning + ":" + i)}
                <div class="lv-tool-warn">{warning}</div>
            {/each}
        </div>
    {/if}

    {#if infoMsg}<div class="lv-notice lv-notice--good" role="status">{infoMsg}</div>{/if}
    {#if errorMsg}<div class="lv-notice lv-notice--warn" role="alert">{errorMsg}</div>{/if}
</div>

<style>
    .lv-tool { display: flex; flex-direction: column; gap: var(--lv-sp-2); min-width: 0; }
    .lv-tool-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
    }
    .lv-tool-tabs { display: inline-flex; gap: var(--lv-sp-1); flex-wrap: wrap; }
    .lv-tool-tab { white-space: nowrap; }
    .lv-tool-note { margin: 0; max-width: 52em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65); }
    .lv-tool-note code { font-size: var(--lv-type-caption-size); }
    .lv-tool-textarea { min-height: 110px; resize: vertical; }
    .lv-tool-row { display: flex; flex-wrap: wrap; gap: var(--lv-sp-2); }
    .lv-tool-preview {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-canvas);
        max-height: 40vh;
        max-height: 40dvh;
        overflow: auto;
    }
    .lv-tool-preview > div { display: flex; flex-wrap: wrap; gap: var(--lv-sp-2); align-items: baseline; }
    .lv-tool-preview span { flex: 0 0 5.5em; font-size: var(--lv-type-caption-size); color: var(--lv-color-text-muted); }
    .lv-tool-preview code { flex: 1 1 12em; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
    .lv-tool-warn { color: var(--lv-color-warning); font-size: var(--lv-type-caption-size); }
    @media (max-width: 480px) {
        .lv-tool-row .b3-button { flex: 1 1 100%; }
        .lv-tool-preview span { flex: 1 1 100%; }
    }
</style>
