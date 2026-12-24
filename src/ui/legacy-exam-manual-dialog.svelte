<script lang="ts">
    import { onMount, tick } from "svelte";
    import type {
        LegacyManualExamFields,
        LegacyManualPortalActions,
        LegacyManualPortalSnapshot,
        LegacyManualPreviewResult,
        LegacyManualRepairInput,
        LegacyManualRepairRequest,
        LegacyManualSourceSummary,
        LegacyManualUnmatchedItem,
    } from "@/core/legacy-exam-manual";

    let {
        i18n = {},
        focusBlockId = "",
        actions,
    }: {
        i18n: Record<string, any>;
        focusBlockId: string;
        actions: LegacyManualPortalActions;
    } = $props();

    const ERROR_FALLBACK: Record<string, string> = {
        "missing-block-id": "缺少卡片块 ID",
        "missing-block": "未找到该卡片或卡片已删除",
        "not-legacy-exam-card": "该卡片已不是旧版降级卡（可能已修复），不会重复写入",
        "source-required": "请先选择题源或切到手工填写",
        "source-not-found": "题源已变化或不存在，请重新扫描/搜索",
        "invalid-mode": "无效的修正模式",
        "missing-stem": "请填写题干",
        "invalid-exam-type": "请选择题型",
        "choice-options-required": "选择题至少需要 2 个非空选项",
        "choice-options-too-many": "选择题最多支持 10 个选项（A-J）",
        "invalid-choice-answer": "选择题答案不合法",
        "single-choice-needs-one-key": "单选题只能填写 1 个选项字母",
        "answer-key-out-of-range": "答案超出选项范围",
        "invalid-judge-answer": "判断题只能填写「对」或「错」",
        "missing-answer": "请填写答案",
        "already-repaired": "该卡片已是修复后状态",
        "invalid-source": "题源或字段校验未通过",
        "snapshot-required": "缺少预检快照；请先点击预检修复前后再确认写入",
        "preview-failed": "预检失败，请检查字段后重试",
        "apply-failed": "写入失败，已自动尝试恢复原状；请查看详情",
        "conflict": "卡片在预检后已被修改，未覆盖；请重新扫描",
        "rollback-backup-cleanup-failed": "卡片已恢复，但手动备份记录清理失败；备份已保留，可稍后重试撤销以清理",
        "save-failed": "保留标记保存失败",
        "no-manual-backup": "没有可撤销的手动修正备份",
        "source-search-failed": "题源搜索失败，请稍后重试",
    };

    function tx(key: string, fallback: string, params?: Record<string, string | number>): string {
        const raw = i18n?.[key];
        let value = typeof raw === "string" && raw ? raw : fallback;
        if (params) {
            for (const [name, val] of Object.entries(params)) {
                value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
            }
        }
        return value;
    }

    function errText(code: string | undefined): string {
        const clean = String(code ?? "").trim() || "unknown-error";
        const fallback = ERROR_FALLBACK[clean] || clean;
        return tx(`legacyManualErr_${clean}`, fallback);
    }

    let snapshot = $state<LegacyManualPortalSnapshot | null>(null);
    let loading = $state(true);
    let busy = $state("");
    let banner = $state<{ kind: "info" | "ok" | "error"; text: string } | null>(null);
    let selectedId = $state("");
    let mode = $state<"source" | "manual">("source");
    let sourceQuery = $state("");
    let sourceList = $state<LegacyManualSourceSummary[]>([]);
    let sourceSearched = $state(false);
    let selectedSourceId = $state("");
    let formExamType = $state("single");
    let formStem = $state("");
    let formOptions = $state("");
    let formAnswer = $state("");
    let formAnalysis = $state("");
    let preview = $state<LegacyManualPreviewResult | null>(null);

    const selectedItem = $derived(snapshot?.items.find((item) => item.blockId === selectedId) ?? null);
    const isChoice = $derived(formExamType === "single" || formExamType === "multiple");
    const anyBusy = $derived(Boolean(busy) || loading);
    const selectedSource = $derived(sourceList.find((source) => source.blockId === selectedSourceId) ?? null);

    function setBanner(kind: "info" | "ok" | "error", text: string): void {
        banner = { kind, text };
    }

    function examTypeLabel(type: string): string {
        if (type === "single") return tx("legacyManualTypeSingle", "单选题");
        if (type === "multiple") return tx("legacyManualTypeMultiple", "多选题");
        if (type === "judge") return tx("legacyManualTypeJudge", "判断题");
        if (type === "fill") return tx("legacyManualTypeFill", "填空题");
        return type || tx("legacyManualUnknownType", "未知题型");
    }

    function guessType(item: LegacyManualUnmatchedItem): string {
        if (item.oldTypeHint.includes("判断")) return "judge";
        if (item.oldTypeHint.includes("多选")) return "multiple";
        if (item.oldTypeHint.includes("填空")) return "fill";
        if (item.oldTypeHint.includes("单选")) return "single";
        return "single";
    }

    async function scan(): Promise<void> {
        loading = true;
        try {
            snapshot = await actions.scan();
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            loading = false;
        }
    }

    async function chooseItem(item: LegacyManualUnmatchedItem): Promise<void> {
        selectedId = item.blockId;
        preview = null;
        banner = null;
        mode = "source";
        selectedSourceId = "";
        sourceQuery = item.qid || item.stem || "";
        sourceList = [];
        sourceSearched = false;
        formExamType = guessType(item);
        formStem = item.fullStem || item.stem || "";
        formOptions = (item.optionsPrefill ?? []).join("\n");
        formAnswer = "";
        formAnalysis = "";
        await tick();
        if (item.qid || item.stem) await searchSources();
    }

    async function toggleKeep(item: LegacyManualUnmatchedItem): Promise<void> {
        if (busy) return;
        busy = `keep:${item.blockId}`;
        try {
            const result = await actions.toggleKeep(item.blockId, !item.kept);
            if (!result.ok) {
                setBanner("error", errText(result.error));
                return;
            }
            if (snapshot) {
                const nextItems = snapshot.items.map((entry) => entry.blockId === item.blockId ? { ...entry, kept: Boolean(result.kept) } : entry);
                snapshot = { ...snapshot, items: nextItems, keptCount: nextItems.filter((entry) => entry.kept).length };
            }
            setBanner("ok", result.kept
                ? tx("legacyManualKeepSaved", "已标记保留原样（仅本地标记，未写入笔记）")
                : tx("legacyManualUnkeepSaved", "已撤销保留标记"));
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    async function searchSources(): Promise<void> {
        if (busy) return;
        busy = "search";
        try {
            const result = await actions.searchSources(sourceQuery);
            sourceSearched = true;
            if (!result.ok) {
                sourceList = [];
                setBanner("error", errText(result.error));
                return;
            }
            sourceList = result.sources;
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    function pickSource(source: LegacyManualSourceSummary): void {
        selectedSourceId = source.blockId;
        preview = null;
        banner = null;
    }

    function changeMode(next: "source" | "manual"): void {
        mode = next;
        preview = null;
        banner = null;
    }

    function onFieldInput(): void {
        preview = null;
        banner = null;
    }

    function buildInput(): LegacyManualRepairRequest {
        if (mode === "source") {
            return { blockId: selectedId, mode: "source", sourceBlockId: selectedSourceId };
        }
        const manual: LegacyManualExamFields = {
            examType: formExamType,
            stem: formStem,
            options: formOptions,
            answer: formAnswer,
            analysis: formAnalysis,
        };
        return { blockId: selectedId, mode: "manual", manual };
    }

    async function doPreview(): Promise<void> {
        if (!selectedId || busy) return;
        if (mode === "source" && !selectedSourceId) {
            setBanner("error", errText("source-required"));
            return;
        }
        busy = "preview";
        preview = null;
        try {
            const result = await actions.preview(buildInput());
            if (!result.ok) {
                setBanner("error", errText(result.error));
                return;
            }
            preview = result;
            setBanner("info", tx("legacyManualPreviewReady", "预检通过：确认下方修复前后内容后再点击确认修复（尚未写入）"));
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    async function doApply(): Promise<void> {
        if (!preview?.ok || !preview.item || busy) return;
        const expectedBefore = {
            markdown: preview.item.beforeMarkdown,
            attrs: { ...(preview.item.beforeAttrs ?? {}) },
        };
        const input = { ...buildInput(), expectedBefore } as LegacyManualRepairInput;
        busy = "apply";
        try {
            const result = await actions.apply(input);
            if (!result.ok || !result.applied) {
                const detail = result.failed?.[0]?.message || result.conflicts?.[0]?.reason || "";
                setBanner("error", `${errText(result.error)}${detail ? `：${detail}` : ""}`);
                return;
            }
            setBanner("ok", tx("legacyManualApplyDone", "已按预检结果修复该卡（独立备份已保存，可撤销；题源文档未改动）"));
            preview = null;
            selectedId = "";
            await scan();
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    async function rollbackManual(): Promise<void> {
        if (busy) return;
        busy = "rollback-manual";
        try {
            const result = await actions.rollbackManual();
            if (result.cancelled) return;
            if (!result.ok) {
                const restored = result.result?.restoredBlockIds.length ?? 0;
                const failed = result.result?.failed.length ?? 0;
                const conflicts = result.result?.conflicts.length ?? 0;
                const detail = result.error === "rollback-backup-cleanup-failed"
                    ? tx("legacyManualRollbackCleanupFailed", "卡片已恢复，但手动备份记录清理失败；备份已保留，可稍后重试撤销以清理。")
                    : result.result
                        ? tx("legacyManualRollbackPartial", "已恢复 ${restored} 张，冲突 ${conflicts}，失败 ${failed}；备份已保留，可排查后重试", { restored, conflicts, failed })
                        : errText(result.error) || tx("legacyManualRollbackFailed", "撤销失败");
                setBanner("error", detail);
                return;
            }
            const restored = result.result?.restoredBlockIds.length ?? 0;
            const failed = result.result?.failed.length ?? 0;
            const conflicts = result.result?.conflicts.length ?? 0;
            setBanner("ok", tx("legacyManualRollbackDone", "已撤销上次手动修正：恢复 ${restored} 张，冲突 ${conflicts}，失败 ${failed}", { restored, conflicts, failed }));
            preview = null;
            await scan();
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    async function rollbackBatch(): Promise<void> {
        if (busy) return;
        busy = "rollback-batch";
        try {
            const result = await actions.rollbackBatch();
            if (result.cancelled) return;
            if (!result.ok) {
                setBanner("error", errText(result.error) || tx("legacyManualRollbackFailed", "撤销失败"));
                return;
            }
            setBanner("ok", tx("legacyManualBatchRollbackDone", "已撤销上次批量旧卡修复（默认备份轮转）"));
            preview = null;
            await scan();
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    async function batchRepair(): Promise<void> {
        if (busy) return;
        busy = "batch-repair";
        try {
            const result = await actions.batchRepair();
            if (result.cancelled) return;
            setBanner("ok", tx("legacyManualBatchRepairDone", "批量修复完成：应用 ${applied} 张（沿用原备份与撤销入口）", { applied: result.applied ?? 0 }));
            preview = null;
            await scan();
        } catch (error) {
            setBanner("error", error instanceof Error ? error.message : String(error));
        } finally {
            busy = "";
        }
    }

    function scrollToBlock(blockId: string): void {
        const rows = document.querySelectorAll<HTMLElement>("[data-block-id]");
        for (const row of rows) {
            if (row.getAttribute("data-block-id") === blockId) {
                row.scrollIntoView?.({ block: "nearest" });
                break;
            }
        }
    }

    onMount(async () => {
        await scan();
        const focus = String(focusBlockId || "").trim();
        if (!focus) return;
        const item = snapshot?.items.find((entry) => entry.blockId === focus);
        if (!item) return;
        await chooseItem(item);
        await tick();
        scrollToBlock(focus);
    });
</script>

<div class="lv-legacy-manual" data-testid="legacy-manual-entry">
    <header class="lvm-head">
        <div class="lvm-head-copy">
            <h2 class="lvm-title">{tx("legacyManualHeading", "未匹配旧版考试卡 · 人工确认与重同步")}</h2>
            <p class="lvm-sub">{tx("legacyManualSubheading", "只列出未匹配旧卡；默认保持原样不写入。保留标记只存本地，手动修正会先预检、独立备份，再写入并回读校验。")}</p>
        </div>
        {#if snapshot}
            <div class="lvm-summary" aria-label={tx("legacyManualSummaryAria", "扫描摘要")}>
                <span class="lvm-chip">{tx("legacyManualRepairable", "可自动修复")} {snapshot.summary.repairable}</span>
                <span class="lvm-chip lvm-chip--warn">{tx("legacyManualUnmatched", "未匹配")} {snapshot.summary.unmatched}</span>
                <span class="lvm-chip">{tx("legacyManualAlreadyOk", "已修复")} {snapshot.summary.alreadyOk}</span>
                <span class="lvm-chip">{tx("legacyManualKept", "已保留")} {snapshot.keptCount}</span>
                <span class="lvm-chip">{tx("legacyManualSources", "题源")} {snapshot.sourceCount}</span>
            </div>
        {/if}
    </header>

    <div class="lvm-toolbar">
        <button type="button" class="lvm-btn" onclick={scan} disabled={anyBusy} data-testid="legacy-manual-rescan">
            {loading ? tx("legacyManualLoading", "扫描中…") : tx("legacyManualRescan", "重新扫描")}
        </button>
        {#if snapshot && snapshot.batchBackupCount > 0}
            <button type="button" class="lvm-btn" onclick={rollbackBatch} disabled={anyBusy} data-testid="legacy-manual-rollback-batch">
                {tx("legacyManualRollbackBatch", "撤销批量修复")}（{snapshot.batchBackupCount}）
            </button>
        {/if}
        {#if snapshot && snapshot.manualBackupCount > 0}
            <button type="button" class="lvm-btn" onclick={rollbackManual} disabled={anyBusy} data-testid="legacy-manual-rollback">
                {tx("legacyManualRollbackManual", "撤销上次手动修正")}（{snapshot.manualBackupCount}）
            </button>
        {/if}
        <span class="lvm-grow"></span>
        {#if snapshot && snapshot.summary.repairable > 0}
            <button type="button" class="lvm-btn lvm-btn--primary" onclick={batchRepair} disabled={anyBusy} data-testid="legacy-manual-batch-repair">
                {tx("legacyManualBatchRepair", "修复可修卡")}（{snapshot.summary.repairable}）
            </button>
        {/if}
        <button type="button" class="lvm-btn" onclick={() => actions.close()} data-testid="legacy-manual-close">
            {tx("legacyManualClose", "关闭")}
        </button>
    </div>

    {#if banner}
        <div class="lvm-banner" class:lvm-banner--error={banner.kind === "error"} class:lvm-banner--ok={banner.kind === "ok"} role={banner.kind === "error" ? "alert" : "status"}>
            {banner.text}
        </div>
    {/if}

    {#if loading && !snapshot}
        <div class="lvm-empty">{tx("legacyManualLoadingDetail", "正在只读扫描旧卡与题源，不会写入任何笔记…")}</div>
    {:else if snapshot}
        {#if snapshot.warnings.length > 0}
            <ul class="lvm-warnings">
                {#each snapshot.warnings as warning}
                    <li>{warning}</li>
                {/each}
            </ul>
        {/if}
        <div class="lvm-body">
            <section class="lvm-list" aria-label={tx("legacyManualListAria", "未匹配旧卡列表")}>
                <div class="lvm-section-head">
                    <h3>{tx("legacyManualUnmatchedList", "未匹配旧卡")}（{snapshot.items.length}）</h3>
                    <span class="lvm-hint">{tx("legacyManualListHint", "默认保持原样；点击「手动修正」再选择或填写")}</span>
                </div>
                {#if snapshot.items.length === 0}
                    <div class="lvm-empty">{tx("legacyManualEmpty", "当前没有未匹配的旧版考试联动卡。")}</div>
                {/if}
                {#each snapshot.items as item (item.blockId)}
                    <article class="lvm-item" class:lvm-item--kept={item.kept} class:lvm-item--active={selectedId === item.blockId} data-block-id={item.blockId}>
                        <div class="lvm-item-main">
                            <div class="lvm-item-top">
                                <span class="lvm-badge">{item.oldTypeHint}</span>
                                {#if item.qid}<span class="lvm-qid">{item.qid}</span>{/if}
                                {#if item.kept}<span class="lvm-badge lvm-badge--kept">{tx("legacyManualKeptBadge", "已保留原样")}</span>{/if}
                                <code class="lvm-blockid">{item.blockId}</code>
                            </div>
                            <p class="lvm-stem">{item.stem}</p>
                            <p class="lvm-reason">{item.reason}</p>
                        </div>
                        <div class="lvm-item-actions">
                            <button type="button" class="lvm-btn lvm-btn--small" onclick={() => toggleKeep(item)} disabled={anyBusy} data-testid={`legacy-manual-keep-${item.blockId}`}>
                                {item.kept ? tx("legacyManualUnkeep", "撤销保留") : tx("legacyManualKeep", "保留原样")}
                            </button>
                            <button type="button" class="lvm-btn lvm-btn--primary" onclick={() => chooseItem(item)} disabled={anyBusy} data-testid={`legacy-manual-fix-${item.blockId}`}>
                                {tx("legacyManualFix", "手动修正")}
                            </button>
                        </div>
                    </article>
                {/each}
            </section>

            <section class="lvm-editor" aria-label={tx("legacyManualEditorAria", "人工修正面板")}>
                {#if !selectedItem}
                    <div class="lvm-empty lvm-empty--editor">
                        {tx("legacyManualSelectPrompt", "从左侧选择一张未匹配旧卡，或直接保留原样；也可点击右上角「重新扫描」。")}
                    </div>
                {:else}
                    <div class="lvm-editor-head">
                        <div>
                            <h3>{tx("legacyManualSelectedTitle", "手动修正")}</h3>
                            <code class="lvm-blockid">{selectedItem.blockId}</code>
                        </div>
                        <div class="lvm-tabs" role="tablist" aria-label={tx("legacyManualModeAria", "修正方式")}>
                            <button type="button" role="tab" aria-selected={mode === "source"} class="lvm-tab" class:lvm-tab--active={mode === "source"} onclick={() => changeMode("source")}>
                                {tx("legacyManualTabSource", "选择题库已有题源")}
                            </button>
                            <button type="button" role="tab" aria-selected={mode === "manual"} class="lvm-tab" class:lvm-tab--active={mode === "manual"} onclick={() => changeMode("manual")}>
                                {tx("legacyManualTabManual", "手工填写题型/答案")}
                            </button>
                        </div>
                    </div>

                    {#if mode === "source"}
                        <div class="lvm-search-row">
                            <input
                                type="search"
                                class="lvm-input"
                                placeholder={tx("legacyManualSearchPlaceholder", "按题号 qid 或题干搜索已有题目")}
                                bind:value={sourceQuery}
                                oninput={onFieldInput}
                            />
                            <button type="button" class="lvm-btn" onclick={searchSources} disabled={anyBusy} data-testid="legacy-manual-search-btn">
                                {busy === "search" ? tx("legacyManualSearching", "搜索中…") : tx("legacyManualSearch", "搜索题源")}
                            </button>
                        </div>
                        {#if sourceSearched && sourceList.length === 0}
                            <div class="lvm-empty">{tx("legacyManualSearchEmpty", "没有找到匹配题源；可换关键词，或切到「手工填写题型/答案」。")}</div>
                        {/if}
                        {#if sourceList.length > 0}
                            <ul class="lvm-source-list" aria-label={tx("legacyManualSourceListAria", "可选考试题源")}>
                                {#each sourceList as source (source.blockId)}
                                    <li class="lvm-source" class:lvm-source--selected={selectedSourceId === source.blockId}>
                                        <button type="button" class="lvm-source-btn" onclick={() => pickSource(source)} aria-pressed={selectedSourceId === source.blockId}>
                                            <span class="lvm-item-top">
                                                <span class="lvm-badge">{examTypeLabel(source.examType)}</span>
                                                <span class="lvm-qid">{source.qid}</span>
                                            </span>
                                            <span class="lvm-source-stem">{source.stem}</span>
                                            <span class="lvm-source-meta">{tx("legacyManualSourceAnswer", "答案")}：{source.answer || "（空）"}{#if source.options.length} · {source.options.length} {tx("legacyManualOptionsCount", "个选项")}{/if}</span>
                                        </button>
                                    </li>
                                {/each}
                            </ul>
                        {/if}
                        {#if selectedSource}
                            <div class="lvm-selected-source">
                                <strong>{tx("legacyManualSelectedSource", "已选题源")}</strong>：{selectedSource.qid} · {examTypeLabel(selectedSource.examType)} · {tx("legacyManualSourceAnswer", "答案")} {selectedSource.answer}
                            </div>
                        {/if}
                    {:else}
                        <div class="lvm-form-grid">
                            <label class="lvm-field">
                                <span>{tx("legacyManualExamType", "题型")}</span>
                                <select
                                    class="lvm-input"
                                    value={formExamType}
                                    onchange={(event) => {
                                        formExamType = (event.currentTarget as HTMLSelectElement).value;
                                        onFieldInput();
                                    }}
                                    data-testid="legacy-manual-type"
                                >
                                    <option value="single">{tx("legacyManualTypeSingle", "单选题")}</option>
                                    <option value="multiple">{tx("legacyManualTypeMultiple", "多选题")}</option>
                                    <option value="judge">{tx("legacyManualTypeJudge", "判断题")}</option>
                                    <option value="fill">{tx("legacyManualTypeFill", "填空题")}</option>
                                </select>
                            </label>
                            <label class="lvm-field lvm-field--full">
                                <span>{tx("legacyManualStem", "题干（可编辑）")}</span>
                                <textarea class="lvm-input" rows="2" bind:value={formStem} oninput={onFieldInput}></textarea>
                            </label>
                            {#if isChoice}
                                <label class="lvm-field lvm-field--full">
                                    <span>{tx("legacyManualOptions", "选项（每行一个，最多 10 个 A-J）")}</span>
                                    <textarea class="lvm-input" rows="4" placeholder={tx("legacyManualOptionsPlaceholder", "每行一个选项文本，例如：\n3.14\n3.15")} bind:value={formOptions} oninput={onFieldInput}></textarea>
                                </label>
                            {/if}
                            <label class="lvm-field">
                                <span>{tx("legacyManualAnswerLabel", "答案")}</span>
                                <input
                                    type="text"
                                    class="lvm-input"
                                    placeholder={formExamType === "single" ? tx("legacyManualAnswerSinglePh", "单个字母，如 A") : formExamType === "multiple" ? tx("legacyManualAnswerMultiplePh", "字母组合，如 A,B 或 ABD") : formExamType === "judge" ? tx("legacyManualAnswerJudgePh", "对 或 错") : tx("legacyManualAnswerFillPh", "填空答案文本")}
                                    bind:value={formAnswer}
                                    oninput={onFieldInput}
                                    data-testid="legacy-manual-answer"
                                />
                            </label>
                            <label class="lvm-field lvm-field--full">
                                <span>{tx("legacyManualAnalysis", "解析（可选）")}</span>
                                <textarea class="lvm-input" rows="2" bind:value={formAnalysis} oninput={onFieldInput}></textarea>
                            </label>
                        </div>
                    {/if}

                    <div class="lvm-preview-actions">
                        <button type="button" class="lvm-btn" onclick={doPreview} disabled={anyBusy} data-testid="legacy-manual-preview-btn">
                            {busy === "preview" ? tx("legacyManualPreviewing", "预检中…") : tx("legacyManualPreviewBtn", "预检修复前后")}
                        </button>
                        {#if preview?.ok}
                            <button type="button" class="lvm-btn lvm-btn--primary" onclick={doApply} disabled={anyBusy} data-testid="legacy-manual-apply-btn">
                                {busy === "apply" ? tx("legacyManualApplying", "写入中…") : tx("legacyManualApplyBtn", "确认修复（先备份）")}
                            </button>
                        {/if}
                        <span class="lvm-hint">{tx("legacyManualBeforeApplyHint", "确认前不会写入笔记；写入走完整属性保留 + 回读校验")}</span>
                    </div>

                    {#if preview?.ok && preview.item}
                        <div class="lvm-preview" data-testid="legacy-manual-preview-panel">
                            <h4>{tx("legacyManualPreviewTitle", "修复预览")}</h4>
                            <div class="lvm-preview-meta">
                                <span class="lvm-badge">{examTypeLabel(String(preview.item.afterAttrs?.["custom-exam-type"] ?? ""))}</span>
                                <span>{tx("legacyManualSourceAnswer", "答案")}：<strong>{preview.item.afterAttrs?.["custom-exam-answer"] || "（空）"}</strong></span>
                                {#if preview.item.qid}<span class="lvm-qid">{preview.item.qid}</span>{/if}
                            </div>
                            <div class="lvm-preview-grid">
                                <div class="lvm-preview-pane">
                                    <span class="lvm-preview-label">{tx("legacyManualBefore", "修复前（原样备份）")}</span>
                                    <pre class="lvm-preview-text">{preview.item.beforeMarkdown}</pre>
                                </div>
                                <div class="lvm-preview-pane">
                                    <span class="lvm-preview-label">{tx("legacyManualAfter", "修复后（确认后写入）")}</span>
                                    <pre class="lvm-preview-text">{preview.item.afterMarkdown ?? ""}</pre>
                                </div>
                            </div>
                            {#if preview.item.afterAttrs?.["custom-exam-analysis"]}
                                <p class="lvm-analysis"><strong>{tx("legacyManualAnalysis", "解析（可选）")}：</strong>{preview.item.afterAttrs["custom-exam-analysis"]}</p>
                            {/if}
                        </div>
                    {/if}
                {/if}
            </section>
        </div>
    {:else}
        <div class="lvm-empty">{tx("legacyManualLoadFailed", "扫描失败，请重试。")}</div>
    {/if}
</div>

<style>
    .lv-legacy-manual {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2, 10px);
        min-width: 0;
        max-height: min(78vh, 720px);
        overflow: auto;
        padding: var(--lv-sp-3, 12px) var(--lv-sp-4, 16px) var(--lv-sp-4, 16px);
        box-sizing: border-box;
        color: var(--lv-color-text, var(--b3-theme-on-background, inherit));
        font-size: var(--lv-type-body-size, 13px);
        line-height: var(--lv-lh-reading, 1.55);
    }
    .lvm-head {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: var(--lv-sp-2, 10px);
        flex-wrap: wrap;
    }
    .lvm-title { margin: 0; font-size: var(--lv-type-section-size, 16px); font-weight: 700; }
    .lvm-sub { margin: 4px 0 0; color: var(--lv-color-text-muted, #6b7280); font-size: var(--lv-type-meta-size, 12px); }
    .lvm-summary { display: flex; flex-wrap: wrap; gap: 6px; }
    .lvm-chip { padding: 2px 9px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .25)); border-radius: 999px; font-size: var(--lv-type-meta-size, 12px); white-space: nowrap; }
    .lvm-chip--warn { border-color: var(--lv-warn-border, color-mix(in srgb, #d97706 40%, transparent)); }
    .lvm-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .lvm-grow { flex: 1 1 auto; }
    .lvm-btn {
        min-height: 32px;
        padding: 0 12px;
        border: 1px solid var(--lv-border, rgba(127, 127, 127, .28));
        border-radius: var(--lv-r-s, 8px);
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
        touch-action: manipulation;
        white-space: nowrap;
    }
    .lvm-btn:hover:not(:disabled) { border-color: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); }
    .lvm-btn:disabled { opacity: .55; cursor: not-allowed; }
    .lvm-btn--small { min-height: 30px; padding: 0 10px; font-size: var(--lv-type-meta-size, 12px); }
    .lvm-btn--primary { background: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); border-color: transparent; color: var(--lv-color-on-accent, #fff); font-weight: 600; }
    .lvm-btn:focus-visible, .lvm-input:focus-visible, .lvm-tab:focus-visible, .lvm-source-btn:focus-visible {
        outline: 2px solid var(--lv-color-accent, var(--b3-theme-primary, #4756bc));
        outline-offset: 2px;
    }
    .lvm-banner { padding: 8px 12px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .25)); border-radius: var(--lv-r-s, 8px); background: var(--lv-color-surface-subtle, rgba(127, 127, 127, .08)); font-size: var(--lv-type-control-size, 12px); white-space: pre-line; }
    .lvm-banner--error { border-color: var(--lv-danger-border, color-mix(in srgb, #c62828 45%, transparent)); background: var(--lv-danger-soft, color-mix(in srgb, #c62828 9%, transparent)); color: var(--lv-color-on-danger-soft, #b91c1c); }
    .lvm-banner--ok { border-color: var(--lv-ok-border, color-mix(in srgb, #15803d 40%, transparent)); background: var(--lv-ok-soft, color-mix(in srgb, #15803d 9%, transparent)); }
    .lvm-warnings { margin: 0; padding: 8px 12px 8px 28px; border: 1px dashed var(--lv-border, rgba(127, 127, 127, .35)); border-radius: var(--lv-r-s, 8px); font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); }
    .lvm-body { display: grid; grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.2fr); gap: var(--lv-sp-3, 12px); align-items: start; min-width: 0; }
    .lvm-list, .lvm-editor { min-width: 0; border: 1px solid var(--lv-border, rgba(127, 127, 127, .22)); border-radius: var(--lv-r-s, 8px); padding: var(--lv-sp-2, 10px); box-sizing: border-box; background: var(--lv-color-surface-subtle, rgba(127, 127, 127, .04)); }
    .lvm-section-head, .lvm-editor-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
    .lvm-section-head h3, .lvm-editor-head h3 { margin: 0; font-size: var(--lv-type-card-title-size, 14px); }
    .lvm-hint { font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); }
    .lvm-item { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 9px 10px; margin-bottom: 8px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .22)); border-radius: var(--lv-r-s, 8px); background: var(--lv-color-surface, var(--b3-theme-background, transparent)); }
    .lvm-item--active { border-color: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); box-shadow: 0 0 0 1px var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); }
    .lvm-item--kept { opacity: .78; }
    .lvm-item-main { min-width: 0; flex: 1 1 auto; }
    .lvm-item-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .lvm-badge { padding: 1px 7px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .28)); border-radius: 999px; font-size: var(--lv-type-meta-size, 11px); white-space: nowrap; }
    .lvm-badge--kept { border-color: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); }
    .lvm-qid, .lvm-blockid { font-size: var(--lv-type-meta-size, 11px); color: var(--lv-color-text-muted, #6b7280); overflow-wrap: anywhere; }
    .lvm-blockid { font-family: var(--lv-font-mono, ui-monospace, monospace); }
    .lvm-stem { margin: 5px 0 2px; font-weight: 600; overflow-wrap: anywhere; }
    .lvm-reason { margin: 0; font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); overflow-wrap: anywhere; }
    .lvm-item-actions { display: flex; flex-direction: column; gap: 6px; flex: 0 0 auto; }
    .lvm-tabs { display: inline-flex; gap: 4px; padding: 2px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .25)); border-radius: var(--lv-r-s, 8px); }
    .lvm-tab { min-height: 28px; padding: 0 9px; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; font-size: var(--lv-type-meta-size, 12px); cursor: pointer; }
    .lvm-tab--active { background: var(--lv-color-accent-soft, color-mix(in srgb, #4756bc 14%, transparent)); color: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); font-weight: 600; }
    .lvm-search-row { display: flex; gap: 8px; margin-bottom: 8px; }
    .lvm-search-row .lvm-input { flex: 1 1 auto; }
    .lvm-input {
        width: 100%;
        box-sizing: border-box;
        padding: 6px 8px;
        border: 1px solid var(--lv-border, rgba(127, 127, 127, .3));
        border-radius: var(--lv-r-xs, 6px);
        background: var(--lv-color-surface, var(--b3-theme-background, transparent));
        color: inherit;
        font: inherit;
    }
    textarea.lvm-input { resize: vertical; }
    .lvm-source-list { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow: auto; }
    .lvm-source { margin: 0; }
    .lvm-source-btn { width: 100%; display: flex; flex-direction: column; gap: 3px; align-items: flex-start; text-align: left; padding: 7px 9px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .22)); border-radius: var(--lv-r-s, 8px); background: transparent; color: inherit; font: inherit; cursor: pointer; }
    .lvm-source--selected .lvm-source-btn { border-color: var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); box-shadow: 0 0 0 1px var(--lv-color-accent, var(--b3-theme-primary, #4756bc)); }
    .lvm-source-stem { font-weight: 600; overflow-wrap: anywhere; }
    .lvm-source-meta { font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); }
    .lvm-selected-source { padding: 6px 9px; margin-bottom: 8px; border-radius: var(--lv-r-s, 8px); background: var(--lv-color-accent-soft, color-mix(in srgb, #4756bc 10%, transparent)); font-size: var(--lv-type-meta-size, 12px); overflow-wrap: anywhere; }
    .lvm-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .lvm-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); }
    .lvm-field--full { grid-column: 1 / -1; }
    .lvm-preview-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
    .lvm-preview { margin-top: 10px; padding: 9px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .25)); border-radius: var(--lv-r-s, 8px); background: var(--lv-color-surface, transparent); }
    .lvm-preview h4 { margin: 0 0 6px; font-size: var(--lv-type-card-title-size, 13px); }
    .lvm-preview-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px; font-size: var(--lv-type-meta-size, 12px); }
    .lvm-preview-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .lvm-preview-pane { min-width: 0; }
    .lvm-preview-label { display: block; font-size: var(--lv-type-meta-size, 12px); color: var(--lv-color-text-muted, #6b7280); margin-bottom: 3px; }
    .lvm-preview-text { margin: 0; padding: 7px 8px; border: 1px solid var(--lv-border, rgba(127, 127, 127, .22)); border-radius: 6px; background: var(--lv-color-surface-subtle, rgba(127, 127, 127, .05)); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 160px; overflow: auto; }
    .lvm-analysis { margin: 7px 0 0; font-size: var(--lv-type-meta-size, 12px); overflow-wrap: anywhere; }
    .lvm-empty { padding: 18px 12px; text-align: center; color: var(--lv-color-text-muted, #6b7280); font-size: var(--lv-type-meta-size, 12px); }
    .lvm-empty--editor { display: flex; align-items: center; justify-content: center; min-height: 160px; }

    @media (max-width: 760px) {
        .lvm-body { grid-template-columns: minmax(0, 1fr); }
        .lvm-preview-grid { grid-template-columns: minmax(0, 1fr); }
        .lvm-item { flex-direction: column; }
        .lvm-item-actions { flex-direction: row; width: 100%; }
        .lvm-item-actions .lvm-btn { flex: 1 1 0; }
    }
    @media (max-width: 640px), (pointer: coarse) {
        .lv-legacy-manual { max-height: 82vh; padding: 10px; }
        .lvm-btn, .lvm-btn--small, .lvm-tab, .lvm-input, .lvm-source-btn { min-height: 44px; }
        .lvm-btn--small { padding: 0 12px; font-size: var(--lv-type-control-size, 12px); }
        .lvm-search-row { flex-wrap: wrap; }
        .lvm-search-row .lvm-btn { flex: 1 1 100%; }
        .lvm-form-grid { grid-template-columns: minmax(0, 1fr); }
    }
</style>
