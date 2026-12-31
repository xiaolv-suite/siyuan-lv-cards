<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { tick } from "svelte";
    import type { DeckTree, DeckTreeCardCountResult, DeckTreeDeck, DeckTreeNode } from "@/core/deck-tree";
    import { getDeckSubtreeIDs, type DeckDropZone } from "@/core/deck-tree";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreeList, { type DeckTreeDropDetail, type DeckTreeListItem, type DeckTreeReorderDetail } from "./kit/DeckTreeList.svelte";

    interface Props {
        i18n: any;
        tree: DeckTree<DeckTreeDeck>;
        counts: DeckTreeCardCountResult | null;
        selectedID: string | null;
        expandedIDs: Set<string>;
        loading?: boolean;
        error?: string;
        onSelect: (deckID: string | null) => void;
        onToggle: (deckID: string) => void;
        onMove: (deckID: string) => void;
        /** 新建根级卡组；返回新卡组 ID 表示成功，null/undefined 表示失败或取消。 */
        onCreate?: (name: string) => Promise<string | null | void> | string | null | void;
        /** 拖拽卡片到真实卡组；event 由宿主解析 payload 与 Ctrl/Cmd */
        onCardDrop?: (deckID: string, event: DragEvent) => void;
        /** 拖拽卡组节点到目标卡组；null=根层（全部卡组/空白） */
        onDeckDrop?: (targetDeckID: string | null, zone: DeckDropZone, event: DragEvent) => void;
        onRetry?: () => void;
        onOpenDecks?: () => void;
        onEscape?: () => void;
    }

    let {
        i18n,
        tree,
        counts,
        selectedID,
        expandedIDs,
        loading = false,
        error = "",
        onSelect,
        onToggle,
        onMove,
        onCreate,
        onCardDrop,
        onDeckDrop,
        onRetry,
        onOpenDecks,
        onEscape,
    }: Props = $props();

    const t = $derived(i18n);
    const ALL_ID = "__all__";

    let query = $state("");
    let creating = $state(false);
    let createName = $state("");
    let createBusy = $state(false);
    let createError = $state("");
    let createInputEl = $state<HTMLInputElement | null>(null);

    interface Row {
        id: string;
        node: DeckTreeNode<DeckTreeDeck> | null;
        depth: number;
        hasChildren: boolean;
        expanded: boolean;
        label: string;
        count: number | null;
    }

    let rows = $derived.by((): Row[] => {
        const out: Row[] = [{
            id: ALL_ID,
            node: null,
            depth: 0,
            hasChildren: false,
            expanded: false,
            label: t.deckTree?.all ?? "全部卡组",
            count: counts?.allCards ?? null,
        }];

        const q = query.trim().toLowerCase();
        const keep = new Set<string>();
        if (q) {
            for (const node of tree.order) {
                if (node.deck.name.toLowerCase().includes(q)) {
                    for (const id of node.path) keep.add(id);
                }
            }
        }

        const visit = (node: DeckTreeNode<DeckTreeDeck>, depth: number): void => {
            if (q && !keep.has(node.id)) return;
            // 搜索时展开匹配节点的整条路径，让命中项可见；平时尊重用户的展开状态。
            const expanded = q ? true : expandedIDs.has(node.id);
            const count = counts?.byDeckID.get(node.id)?.subtree
                ?? (node.children.length === 0 ? (node.deck.size ?? 0) : null);
            out.push({
                id: node.id,
                node,
                depth: depth + 1,
                hasChildren: node.children.length > 0,
                expanded,
                label: node.deck.name,
                count,
            });
            if (expanded) {
                for (const child of node.children) visit(child, depth + 1);
            }
        };
        for (const root of tree.roots) visit(root, 0);
        return out;
    });

    /** 引擎消费的扁平行：只带渲染/交互所需字段，数据仍由本面板持有。 */
    const items = $derived<DeckTreeListItem[]>(rows.map(row => ({
        id: row.id,
        name: row.label,
        depth: row.depth,
        count: row.count,
        kind: row.node ? "deck" : "all",
        hasChildren: row.hasChildren,
        expanded: row.expanded,
        selected: row.node ? selectedID === row.id : selectedID === null,
        icon: row.node ? "book" : "cards",
        title: row.label,
    })));

    const treeLabels = $derived({
        tree: t.deckTree?.treeLabel ?? "卡组树",
        filterLabel: t.deckTree?.filterLabel ?? "筛选卡组",
        filterPlaceholder: t.deckTree?.filterPlaceholder ?? "筛选卡组…",
        clearFilter: t.deckTree?.clearFilter ?? "清除筛选",
        expand: t.deckTree?.expand ?? "展开",
        collapse: t.deckTree?.collapse ?? "折叠",
    });

    function selectRow(item: DeckTreeListItem): void {
        onSelect(item.kind === "all" ? null : item.id);
    }

    function forbiddenTargets(draggedID: string): string[] {
        return getDeckSubtreeIDs(tree, draggedID);
    }

    /**
     * 引擎支持 before/after/inside 三段落点，面板对外只有 inside/after（旧契约不变）。
     * 面板未开启 allowBeforeZone，before 不会出现；这里做类型收敛，防止未来误开时把
     * 未约定值透给上层。
     */
    function toDeckDropZone(zone: DeckTreeReorderDetail["zone"]): "inside" | "after" {
        if (zone === "inside") return "inside";
        return "after";
    }

    function handleReorder(detail: DeckTreeReorderDetail, event: DragEvent): void {
        onDeckDrop?.(detail.targetID, toDeckDropZone(detail.zone), event);
    }

    function handleItemDrop(detail: DeckTreeDropDetail): void {
        if (detail.kind === "card") {
            if (detail.targetID) onCardDrop?.(detail.targetID, detail.event);
            return;
        }
        onDeckDrop?.(detail.targetID, toDeckDropZone(detail.zone), detail.event);
    }

    function requestMove(): void {
        if (selectedID) onMove(selectedID);
    }

    function openCreate(): void {
        if (!onCreate || createBusy) return;
        creating = true;
        createName = "";
        createError = "";
        void tick().then(() => createInputEl?.focus());
    }

    function closeCreate(): void {
        if (createBusy) return;
        creating = false;
        createName = "";
        createError = "";
    }

    async function submitCreate(): Promise<void> {
        const name = createName.trim();
        if (!onCreate || !name || createBusy) return;
        createBusy = true;
        createError = "";
        try {
            const result = await onCreate(name);
            if (result === null) {
                createError = t.deckTree?.createFailed ?? "新建卡组失败，请重试";
                return;
            }
            creating = false;
            createName = "";
            query = "";
        } catch (e: any) {
            createError = e?.message ?? (t.deckTree?.createFailed ?? "新建卡组失败，请重试");
        } finally {
            createBusy = false;
        }
    }

    function onCreateKeydown(event: KeyboardEvent): void {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") {
            event.preventDefault();
            void submitCreate();
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeCreate();
        }
    }
</script>

<div class="lv-deck-tree-panel" class:is-loading={loading} aria-busy={loading}>
    <div class="lv-deck-tree-head">
        <div class="lv-deck-tree-title">
            <LvIcon name="cards" size={15} />
            <span>{t.deckTree?.title ?? "卡组"}</span>
        </div>
        <div class="lv-deck-tree-head-actions">
            <button
                type="button"
                class="lv-tree-icon-btn"
                aria-label={t.deckTree?.reload ?? "重载卡组目录"}
                title={t.deckTree?.reload ?? "重载卡组目录"}
                onclick={() => onRetry?.()}
            >
                <LvIcon name="refresh" size={13} />
            </button>
        </div>
    </div>

    <div class="lv-deck-tree-search">
        <LvIcon name="search" size={13} />
        <input
            type="search"
            aria-label={treeLabels.filterLabel}
            placeholder={treeLabels.filterPlaceholder}
            bind:value={query}
            spellcheck="false"
            autocomplete="off"
        />
        {#if query}
            <button
                type="button"
                class="lv-tree-icon-btn lv-tree-clear"
                aria-label={treeLabels.clearFilter}
                onclick={() => (query = "")}
            ><LvIcon name="close" size={12} /></button>
        {/if}
    </div>

    <div class="lv-deck-tree-move">
        <button
            type="button"
            class="lv-tree-move-btn"
            disabled={!selectedID}
            title={selectedID ? (t.deckTree?.move ?? "移动到分组") : (t.deckTree?.moveHint ?? "先选择一个卡组")}
            onclick={requestMove}
        >
            <LvIcon name="swap" size={13} />
            <span>{t.deckTree?.move ?? "移动到分组"}</span>
        </button>
        {#if onCreate}
            <button
                type="button"
                class="lv-tree-create-btn"
                disabled={createBusy}
                title={t.deckTree?.createHint ?? "在根层新建一个卡组"}
                onclick={openCreate}
            >
                <LvIcon name="plus" size={13} />
                <span>{t.deckTree?.create ?? "新建卡组"}</span>
            </button>
        {/if}
    </div>

    {#if creating}
        <div class="lv-deck-tree-create">
            <input
                class="lv-deck-tree-create-input"
                bind:this={createInputEl}
                bind:value={createName}
                placeholder={t.deckTree?.createPlaceholder ?? "新卡组名称"}
                aria-label={t.deckTree?.createPlaceholder ?? "新卡组名称"}
                disabled={createBusy}
                onkeydown={onCreateKeydown}
                spellcheck="false"
                autocomplete="off"
            />
            <div class="lv-deck-tree-create-actions">
                <button
                    type="button"
                    class="lv-tree-create-submit"
                    disabled={createBusy || !createName.trim()}
                    onclick={submitCreate}
                >{createBusy ? "…" : (t.deckTree?.createAction ?? "创建")}</button>
                <button
                    type="button"
                    class="lv-tree-create-cancel"
                    disabled={createBusy}
                    onclick={closeCreate}
                >{t.deckTree?.createCancel ?? "取消"}</button>
            </div>
            {#if createError}
                <span class="lv-deck-tree-create-error" role="alert">{createError}</span>
            {/if}
        </div>
    {/if}

    {#if error}
        <div class="lv-deck-tree-error" role="alert">
            <LvIcon name="warning" size={13} />
            <span>{error}</span>
            {#if onRetry}
                <button type="button" class="lv-tree-link-btn" onclick={() => onRetry?.()}>{t.deckTree?.retry ?? "重试"}</button>
            {/if}
        </div>
    {/if}

    {#if loading && rows.length <= 1}
        <div class="lv-deck-tree-skeleton" role="status" aria-label={t.deckTree?.loading ?? "正在加载卡组"}>
            {#each [1, 2, 3, 4] as row (row)}
                <span class="lv-deck-tree-skeleton-row"></span>
            {/each}
        </div>
    {:else if rows.length <= 1}
        <div class="lv-deck-tree-empty">
            <LvIcon name="cards" size={22} />
            {#if query.trim() && tree.order.length > 0}
                <p>{t.deckTree?.noMatch ?? "没有匹配的卡组"}</p>
                <button type="button" class="lv-tree-link-btn" onclick={() => (query = "")}>
                    {t.deckTree?.clearFilter ?? "清除筛选"}
                </button>
            {:else}
                <p>{t.deckTree?.empty ?? "还没有卡组"}</p>
                {#if onOpenDecks}
                    <button type="button" class="lv-tree-link-btn" onclick={() => onOpenDecks?.()}>
                        {t.deckTree?.emptyAction ?? "去卡组页新建"}
                    </button>
                {/if}
            {/if}
        </div>
    {:else}
        <DeckTreeList
            class="lv-deck-tree-surface"
            style="padding: 2px 6px 6px; --lv-deck-tree-row-min-height: 32px"
            ariaLabel={treeLabels.tree}
            items={items}
            fill
            draggable
            role="tree"
            expandLabel={treeLabels.expand}
            collapseLabel={treeLabels.collapse}
            forbiddenFor={forbiddenTargets}
            onSelect={selectRow}
            onToggleExpand={(item) => onToggle(item.id)}
            onReorder={handleReorder}
            onItemDrop={handleItemDrop}
            onEscape={() => onEscape?.()}
        />
    {/if}

    <div class="lv-deck-tree-foot">
        <LvIcon name="question" size={12} />
        <span>{t.deckTree?.footHint ?? "树里只放分类与卡组；卡片在右侧列表管理，一张卡可属于多个卡组。"}</span>
    </div>
</div>

<style lang="scss">
    .lv-deck-tree-panel {
        display: flex;
        flex-direction: column;
        min-height: 0;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-card, 10px);
        background: var(--lv-color-surface);
        overflow: hidden;
    }
    .lv-deck-tree-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-bottom: 1px solid var(--lv-border);
    }
    .lv-deck-tree-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: var(--lv-type-label-size, 13px);
        font-weight: var(--lv-fw-heading, 600);
        color: var(--lv-color-text);
    }
    .lv-deck-tree-head-actions {
        display: inline-flex;
        align-items: center;
        gap: 2px;
    }
    .lv-tree-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: var(--lv-r-tag, 4px);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
    }
    .lv-tree-icon-btn:hover {
        background: var(--lv-color-surface-2, color-mix(in srgb, var(--lv-color-text) 6%, transparent));
        color: var(--lv-color-text);
    }
    .lv-tree-icon-btn:focus-visible,
    .lv-tree-move-btn:focus-visible,
    .lv-tree-create-btn:focus-visible,
    .lv-tree-create-submit:focus-visible,
    .lv-tree-create-cancel:focus-visible,
    .lv-tree-link-btn:focus-visible {
        outline: 2px solid var(--lv-color-brand);
        outline-offset: -2px;
    }
    .lv-deck-tree-search {
        display: flex;
        align-items: center;
        gap: 6px;
        margin: var(--lv-sp-2) var(--lv-sp-3);
        padding: 0 8px;
        min-height: 32px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-tag, 4px);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
    }
    .lv-deck-tree-search input {
        flex: 1;
        min-width: 0;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size, 13px);
    }
    .lv-tree-clear {
        width: 22px;
        height: 22px;
    }
    .lv-deck-tree-move {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        padding: 0 var(--lv-sp-3) var(--lv-sp-2);
    }
    .lv-tree-move-btn,
    .lv-tree-create-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-height: 30px;
        padding: 0 10px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-tag, 4px);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size, 13px);
        cursor: pointer;
    }
    .lv-tree-create-btn {
        border-color: var(--lv-primary-border, var(--lv-border));
        color: var(--lv-color-brand);
        background: var(--lv-primary-softer, var(--lv-color-surface));
    }
    .lv-tree-move-btn:disabled,
    .lv-tree-create-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
    }
    .lv-deck-tree-create {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        margin: 0 var(--lv-sp-3) var(--lv-sp-2);
        padding: 6px;
        border: 1px solid var(--lv-primary-border, var(--lv-border));
        border-radius: var(--lv-r-tag, 4px);
        background: var(--lv-primary-softer, var(--lv-color-surface));
    }
    .lv-deck-tree-create-input {
        flex: 1 1 140px;
        min-width: 0;
        height: 30px;
        padding: 0 8px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-tag, 4px);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size, 13px);
    }
    .lv-deck-tree-create-input:focus-visible {
        outline: none;
        border-color: var(--lv-color-brand);
        box-shadow: var(--lv-focus-ring);
    }
    .lv-deck-tree-create-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
    }
    .lv-tree-create-submit,
    .lv-tree-create-cancel {
        min-height: 30px;
        padding: 0 10px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-tag, 4px);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        font-size: 12px;
        cursor: pointer;
    }
    .lv-tree-create-submit {
        border-color: var(--lv-color-brand);
        background: var(--lv-color-brand);
        color: var(--lv-color-on-brand);
    }
    .lv-tree-create-submit:disabled,
    .lv-tree-create-cancel:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
    .lv-deck-tree-create-error {
        flex: 1 1 100%;
        color: var(--lv-color-danger);
        font-size: 12px;
        line-height: 1.4;
    }
    /* 引擎负责树根滚动区与行内边距（见 DeckTreeList style 传参），面板不再叠一层滚动。 */
    .lv-deck-tree-error {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        margin: 0 var(--lv-sp-3) var(--lv-sp-2);
        padding: 6px 8px;
        border-radius: var(--lv-r-tag, 4px);
        background: color-mix(in srgb, var(--lv-color-error, #d44) 10%, transparent);
        color: var(--lv-color-error, #b42318);
        font-size: 12px;
        line-height: 1.45;
    }
    .lv-deck-tree-error span {
        flex: 1;
        min-width: 0;
    }
    .lv-tree-link-btn {
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--lv-color-brand);
        font-size: 12px;
        cursor: pointer;
        text-decoration: underline;
        text-underline-offset: 2px;
    }
    .lv-deck-tree-skeleton {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 6px var(--lv-sp-3);
    }
    .lv-deck-tree-skeleton-row {
        display: block;
        height: 28px;
        border-radius: var(--lv-r-tag, 4px);
        background: linear-gradient(90deg, var(--lv-color-surface-2, #eee) 25%, color-mix(in srgb, var(--lv-color-text) 7%, transparent) 37%, var(--lv-color-surface-2, #eee) 63%);
        background-size: 400% 100%;
        animation: lv-deck-tree-shimmer 1.4s ease infinite;
    }
    .lv-deck-tree-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: var(--lv-sp-4) var(--lv-sp-3);
        color: var(--lv-color-text-muted);
        text-align: center;
        font-size: 12px;
    }
    .lv-deck-tree-empty p {
        margin: 0;
    }
    .lv-deck-tree-foot {
        display: flex;
        align-items: flex-start;
        gap: 5px;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-top: 1px solid var(--lv-border);
        color: var(--lv-color-text-muted);
        font-size: 12px;
        line-height: 1.45;
    }
    @keyframes lv-deck-tree-shimmer {
        0% { background-position: 100% 0; }
        100% { background-position: 0 0; }
    }
    @media (max-width: 768px) {
        .lv-tree-icon-btn {
            width: 44px;
            height: 44px;
        }
        .lv-tree-move-btn {
            min-height: 44px;
        }
        .lv-tree-create-btn,
        .lv-tree-create-submit,
        .lv-tree-create-cancel {
            min-height: 44px;
        }
        .lv-deck-tree-create-input {
            height: 44px;
            flex-basis: 100%;
        }
        .lv-deck-tree-search {
            min-height: 44px;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-deck-tree-skeleton-row {
            animation: none;
        }
    }
</style>
