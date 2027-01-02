<script lang="ts">
    /**
     * 12.41 Phase 3：卡源来源历史（V2 getSourceHistory / restoreSourceHistory）。
     * - 仅 V2 Active 可读/可恢复；Legacy/3.8.x 不发起任何 V2 请求，只显示清晰说明；
     * - 恢复必须显式二次确认，带 expectedRevisionID 乐观锁与幂等 operationID（失败重试复用同一 ID）；
     * - 冲突/不支持/失败全部显式提示，不静默写、不自动重试。
     */
    import { tick } from "svelte";
    import { probeCardsByBlocks, fetchSourceHistoryDualTrack, restoreSourceHistoryDualTrack, type SourceHistoryRevision } from "@/api/v2-adapter";

    let {
        blockID,
        v2State = null,
        t,
        onRestored,
    }: {
        blockID: string;
        v2State?: any;
        t: any;
        onRestored?: (blockID: string) => void | Promise<void>;
    } = $props();

    const st = $derived(t?.sourceHistory ?? {});
    let opened = $state(false);
    let loading = $state(false);
    let busy = $state(false);
    let sourceID = $state("");
    let currentRevisionID = $state("");
    let revisions = $state<SourceHistoryRevision[]>([]);
    let hasMore = $state(false);
    let nextOffset = $state<number | undefined>(undefined);
    let selectedRevisionID = $state("");
    let confirming = $state(false);
    let statusMsg = $state("");
    let errorMsg = $state("");
    let unsupportedMsg = $state("");
    let conflict = $state(false);
    let pendingOp = $state<{ key: string; operationID: string; updatedAt: number } | null>(null);
    let headActionBtn = $state<HTMLButtonElement | null>(null);
    let restoreTriggerBtn = $state<HTMLButtonElement | null>(null);
    let confirmBtn = $state<HTMLButtonElement | null>(null);

    function newOperationID(): string {
        try {
            if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
        } catch { /* 受限环境兜底 */ }
        return `lv-history-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function formatTime(value?: number): string {
        if (!value || !Number.isFinite(value)) return "";
        try {
            return new Date(value).toLocaleString();
        } catch {
            return String(value);
        }
    }

    function shortRevision(id: string): string {
        const clean = String(id ?? "");
        return clean.length > 14 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean;
    }

    async function loadHistory(append = false, offset = 0): Promise<void> {
        if (loading) return;
        statusMsg = "";
        errorMsg = "";
        conflict = false;
        if (v2State !== "Active") {
            unsupportedMsg = String(st.unsupported ?? "仅思源 3.9+ 闪卡 V2 支持来源历史");
            revisions = [];
            return;
        }
        unsupportedMsg = "";
        loading = true;
        try {
            let sid = sourceID;
            if (!sid) {
                const probe = await probeCardsByBlocks([blockID], { v2State, fallbackOnEmpty: false });
                const card = probe.cards.find(c => c.sourceID) ?? probe.cards[0];
                sid = String(card?.sourceID ?? "").trim();
                if (!sid) {
                    unsupportedMsg = String(st.notFound ?? "未找到该块对应的 V2 卡源");
                    revisions = [];
                    return;
                }
                sourceID = sid;
            }
            const res = await fetchSourceHistoryDualTrack({ v2State, sourceID: sid, limit: 20, offset });
            if (!res.supported) {
                unsupportedMsg = res.message ?? String(st.unsupported ?? "仅思源 3.9+ 闪卡 V2 支持来源历史");
                if (res.reason === "error") {
                    unsupportedMsg = "";
                    errorMsg = String(st.loadFailed ?? "读取来源历史失败：{error}").replace("{error}", res.message ?? "");
                }
                if (!append) revisions = [];
                return;
            }
            if (res.degraded) {
                errorMsg = String(st.loadFailed ?? "读取来源历史失败：{error}").replace("{error}", res.message ?? "");
                return;
            }
            if (res.currentRevisionID) currentRevisionID = res.currentRevisionID;
            if (append) {
                // 防御性去重：分页期间上游若插入新修订导致页边界偏移，已加载的 revisionID 不重复入列（防 each_key_duplicate）。
                const seen = new Set(revisions.map(r => r.revisionID));
                revisions = [...revisions, ...res.revisions.filter(r => !seen.has(r.revisionID))];
            } else {
                revisions = res.revisions;
            }
            hasMore = res.hasMore;
            nextOffset = res.nextOffset;
            if (selectedRevisionID && !revisions.some(r => r.revisionID === selectedRevisionID)) selectedRevisionID = "";
        } catch (error) {
            errorMsg = String(st.loadFailed ?? "读取来源历史失败：{error}").replace(
                "{error}",
                error instanceof Error ? error.message : String(error ?? ""),
            );
        } finally {
            loading = false;
        }
    }

    async function openOrReload(): Promise<void> {
        opened = true;
        selectedRevisionID = "";
        confirming = false;
        pendingOp = null;
        await loadHistory(false, 0);
    }

    function selectRevision(rev: SourceHistoryRevision): void {
        if (busy || rev.revisionID === currentRevisionID) return;
        selectedRevisionID = rev.revisionID;
        confirming = false;
        pendingOp = null;
        statusMsg = "";
        errorMsg = "";
        conflict = false;
    }

    function operationFor(key: string): { operationID: string; updatedAt: number } {
        if (pendingOp?.key === key) return { operationID: pendingOp.operationID, updatedAt: pendingOp.updatedAt };
        const next = { key, operationID: newOperationID(), updatedAt: Date.now() };
        pendingOp = next;
        return { operationID: next.operationID, updatedAt: next.updatedAt };
    }

    async function focusAfterTick(getEl: () => HTMLButtonElement | null): Promise<void> {
        await tick();
        try {
            const el = getEl();
            if (el && el.isConnected) el.focus();
        } catch { /* 元素已卸载则忽略 */ }
    }

    function requestRestore(): void {
        if (!selectedRevisionID || !sourceID || busy) return;
        confirming = true;
        statusMsg = "";
        errorMsg = "";
        conflict = false;
        // 打开确认区后原「恢复到此版本」按钮被移除：主动把焦点移交到「确认恢复」，避免焦点掉回 body
        void focusAfterTick(() => confirmBtn);
    }

    function cancelConfirm(): void {
        if (busy) return;
        confirming = false;
        pendingOp = null;
        errorMsg = "";
        void focusAfterTick(() => restoreTriggerBtn);
    }

    function onConfirmKeydown(event: KeyboardEvent): void {
        if (event.key === "Escape" && !busy) {
            event.preventDefault();
            event.stopPropagation();
            cancelConfirm();
        }
    }

    async function confirmRestore(): Promise<void> {
        if (busy || !selectedRevisionID || !sourceID) return;
        const key = `${sourceID}:${selectedRevisionID}:${currentRevisionID}`;
        const { operationID, updatedAt } = operationFor(key);
        busy = true;
        errorMsg = "";
        conflict = false;
        statusMsg = "";
        let focusTarget: (() => HTMLButtonElement | null) | null = null;
        try {
            const res = await restoreSourceHistoryDualTrack({
                v2State,
                sourceID,
                revisionID: selectedRevisionID,
                expectedRevisionID: currentRevisionID,
                operationID,
                updatedAt,
            });
            if (res.ok) {
                confirming = false;
                pendingOp = null;
                selectedRevisionID = "";
                await loadHistory(false, 0);
                // loadHistory 会清空旧状态提示；成功提示必须在刷新完成后写入，避免被覆盖
                statusMsg = String(st.restoreOk ?? "已恢复到所选版本");
                try { await onRestored?.(blockID); } catch { /* 宿主刷新失败不推翻已成功的恢复结果 */ }
                // 成功后恢复按钮已随选择态消失：回焦面板顶部刷新按钮，键盘用户不会丢焦点
                focusTarget = () => headActionBtn;
                return;
            }
            if (res.code === "conflict") {
                conflict = true;
                confirming = false;
                pendingOp = null;
                statusMsg = res.message ?? String(st.conflict ?? "来源已被更新（版本冲突），已中止恢复；请刷新历史后重试。");
                focusTarget = () => headActionBtn;
                return;
            }
            if (res.code === "error") {
                // 保留 confirming 与同一 operationID/updatedAt：用户点「重试」幂等重发，不生成新操作
                errorMsg = res.message ?? String(st.restoreFailed ?? "恢复失败：{error}").replace("{error}", "");
                focusTarget = () => confirmBtn;
                return;
            }
            confirming = false;
            pendingOp = null;
            errorMsg = res.message ?? String(st.restoreFailed ?? "恢复失败：{error}").replace("{error}", "");
            focusTarget = () => restoreTriggerBtn;
        } catch (error) {
            errorMsg = String(st.restoreFailed ?? "恢复失败：{error}").replace(
                "{error}",
                error instanceof Error ? error.message : String(error ?? ""),
            );
            focusTarget = () => confirmBtn;
        } finally {
            // 先解除 busy（按钮 disabled 绑定刷新后再聚焦，否则 disabled 元素无法接收焦点）
            busy = false;
            if (focusTarget) await focusAfterTick(focusTarget);
        }
    }

    const selectedPreview = $derived(revisions.find(r => r.revisionID === selectedRevisionID) ?? null);
    const restoreBtnLabel = $derived(busy
        ? String(st.restoring ?? "正在恢复…")
        : (pendingOp ? String(st.retry ?? "重试") : String(st.confirmOk ?? "确认恢复")));
</script>

<section class="lv-src-history" aria-labelledby={`lv-src-history-title-${blockID}`} data-testid="source-history-panel">
    <div class="lv-src-history__head">
        <div class="lv-src-history__titles">
            <div class="lv-src-history__title" id={`lv-src-history-title-${blockID}`}>{st.title ?? "来源历史（V2）"}</div>
            {#if currentRevisionID && opened}
                <div class="lv-src-history__current">{String(st.currentRevision ?? "当前版本：{id}").replace("{id}", shortRevision(currentRevisionID))}</div>
            {/if}
        </div>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-src-history__btn"
            bind:this={headActionBtn}
            disabled={loading || busy}
            aria-busy={loading}
            onclick={openOrReload}
        >{loading ? (st.loading ?? "正在读取来源历史…") : (opened ? (st.reload ?? "刷新历史") : (st.load ?? "查看来源历史"))}</button>
    </div>

    {#if unsupportedMsg}
        <div class="lv-src-history__note" role="status">{unsupportedMsg}</div>
    {/if}
    {#if errorMsg}
        <div class="lv-src-history__error" role="alert">{errorMsg}</div>
    {/if}
    {#if statusMsg}
        <div class="lv-src-history__status" class:lv-src-history__status--error={conflict} role="status" aria-live="polite">{statusMsg}</div>
    {/if}

    {#if opened && !unsupportedMsg}
        {#if loading && revisions.length === 0}
            <div class="lv-src-history__note" role="status" aria-busy="true">{st.loading ?? "正在读取来源历史…"}</div>
        {:else if revisions.length === 0 && !errorMsg}
            <div class="lv-src-history__note">{st.empty ?? "暂无来源历史版本"}</div>
        {:else if revisions.length > 0}
            <ul class="lv-src-history__list" aria-label={st.title ?? "来源历史（V2）"}>
                {#each revisions as rev (rev.revisionID)}
                    {@const isCurrent = rev.revisionID === currentRevisionID}
                    {@const isSelected = rev.revisionID === selectedRevisionID}
                    <li class="lv-src-history__item" class:is-current={isCurrent} class:is-selected={isSelected}>
                        <div class="lv-src-history__item-head">
                            <span class="lv-src-history__rid" title={rev.revisionID}>{shortRevision(rev.revisionID)}</span>
                            {#if isCurrent}
                                <span class="lv-chip2 lv-chip2--primary">{st.current ?? "当前"}</span>
                            {/if}
                            {#if rev.updatedAt}
                                <span class="lv-src-history__time">{formatTime(rev.updatedAt)}</span>
                            {/if}
                        </div>
                        {#if rev.sourceType || rev.primaryRefID}
                            <div class="lv-src-history__meta">{[rev.sourceType, rev.primaryRefID].filter(Boolean).join(" · ")}</div>
                        {/if}
                        <div class="lv-src-history__preview">{rev.preview || (st.previewEmpty ?? "（该版本无非文本预览）")}</div>
                        <div class="lv-src-history__item-actions">
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-src-history__btn"
                                aria-pressed={isSelected}
                                disabled={isCurrent || busy}
                                onclick={() => selectRevision(rev)}
                            >{isSelected ? (st.selected ?? "已选择") : (st.select ?? "选择")}</button>
                        </div>
                    </li>
                {/each}
            </ul>
            {#if hasMore}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-src-history__btn lv-src-history__more"
                    disabled={loading || busy}
                    onclick={() => loadHistory(true, nextOffset ?? revisions.length)}
                >{st.more ?? "加载更多"}</button>
            {/if}
            {#if selectedRevisionID && !confirming}
                <button
                    type="button"
                    class="b3-button b3-button--text lv-src-history__restore"
                    bind:this={restoreTriggerBtn}
                    disabled={busy || !currentRevisionID}
                    onclick={requestRestore}
                >{st.restore ?? "恢复到此版本"}</button>
            {/if}
            {#if confirming}
                <div
                    class="lv-src-history__confirm"
                    role="group"
                    aria-label={st.confirmTitle ?? "确认恢复来源版本？"}
                >
                    <div class="lv-src-history__confirm-title">{st.confirmTitle ?? "确认恢复来源版本？"}</div>
                    <div class="lv-src-history__confirm-body">{st.confirmBody ?? "将把来源恢复到所选版本；若当前来源已被其他窗口或操作修改，会中止并提示冲突。"}</div>
                    {#if selectedPreview}
                        <div class="lv-src-history__confirm-target">{st.revision ?? "版本"}：<span title={selectedRevisionID}>{shortRevision(selectedRevisionID)}</span></div>
                    {/if}
                    <div class="lv-src-history__confirm-actions">
                        <button
                            type="button"
                            class="b3-button b3-button--text lv-src-history__btn lv-src-history__btn--primary"
                            bind:this={confirmBtn}
                            disabled={busy}
                            aria-busy={busy}
                            onclick={confirmRestore}
                            onkeydown={onConfirmKeydown}
                        >{restoreBtnLabel}</button>
                        <button
                            type="button"
                            class="b3-button b3-button--cancel lv-src-history__btn"
                            disabled={busy}
                            onclick={cancelConfirm}
                            onkeydown={onConfirmKeydown}
                        >{st.confirmCancel ?? "取消"}</button>
                    </div>
                </div>
            {/if}
        {/if}
    {/if}
</section>

<style>
    .lv-src-history {
        margin-top: var(--lv-sp-3, 12px);
        padding: calc(var(--lv-space-unit, 4px) * 3);
        border: 1px solid var(--lv-color-border, var(--b3-border-color, rgba(128, 128, 128, 0.25)));
        border-radius: var(--lv-radius-md, 8px);
        background: var(--lv-color-surface, transparent);
        color: var(--lv-color-text, currentColor);
        display: flex;
        flex-direction: column;
        gap: calc(var(--lv-space-unit, 4px) * 2);
        min-width: 0;
    }
    .lv-src-history__head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: calc(var(--lv-space-unit, 4px) * 2);
        flex-wrap: wrap;
    }
    .lv-src-history__titles { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .lv-src-history__title { font-weight: 600; font-size: var(--lv-fs-13, 13px); }
    .lv-src-history__current, .lv-src-history__meta, .lv-src-history__time { font-size: 12px; opacity: 0.72; overflow-wrap: anywhere; }
    .lv-src-history__btn { min-height: 32px; }
    .lv-src-history__note { font-size: 12px; opacity: 0.78; overflow-wrap: anywhere; }
    .lv-src-history__error, .lv-src-history__status--error {
        font-size: 12px;
        color: var(--lv-color-danger, var(--b3-theme-error, #c0392b));
        overflow-wrap: anywhere;
    }
    .lv-src-history__status { font-size: 12px; color: var(--lv-color-primary, var(--b3-theme-primary, #3575f0)); overflow-wrap: anywhere; }
    .lv-src-history__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: calc(var(--lv-space-unit, 4px) * 2); }
    .lv-src-history__item {
        border: 1px solid var(--lv-color-border, var(--b3-border-color, rgba(128, 128, 128, 0.22)));
        border-radius: var(--lv-radius-sm, 6px);
        padding: calc(var(--lv-space-unit, 4px) * 2);
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
    }
    .lv-src-history__item.is-current { border-color: var(--lv-color-primary, var(--b3-theme-primary, #3575f0)); }
    .lv-src-history__item.is-selected { box-shadow: inset 0 0 0 1px var(--lv-color-primary, var(--b3-theme-primary, #3575f0)); }
    .lv-src-history__item-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .lv-src-history__rid { font-family: var(--b3-font-family-code, ui-monospace, monospace); font-size: 12px; }
    .lv-src-history__preview { font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 84px; overflow: auto; }
    .lv-src-history__item-actions { display: flex; justify-content: flex-end; }
    .lv-src-history__restore { align-self: flex-start; }
    .lv-src-history__confirm {
        border: 1px dashed var(--lv-color-border, var(--b3-border-color, rgba(128, 128, 128, 0.35)));
        border-radius: var(--lv-radius-sm, 6px);
        padding: calc(var(--lv-space-unit, 4px) * 2);
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
    }
    .lv-src-history__confirm-title { font-weight: 600; font-size: 13px; }
    .lv-src-history__confirm-body, .lv-src-history__confirm-target { font-size: 12px; opacity: 0.86; overflow-wrap: anywhere; }
    .lv-src-history__confirm-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
    @media (max-width: 480px), (pointer: coarse) {
        .lv-src-history__btn { min-height: 44px; }
        .lv-src-history__head { align-items: stretch; }
        .lv-src-history__btn:not(.lv-src-history__more) { width: auto; }
    }
</style>
