<script lang="ts">
    import { tick } from "svelte";
    import type { DeckTree, DeckTreeCardCountResult, DeckTreeDeck, DeckTreeNode } from "@/core/deck-tree";
    import { getDeckSubtreeIDs, resolveDeckDropZone, type DeckDropZone } from "@/core/deck-tree";
    import {
        CARD_DRAG_MIME,
        DECK_DRAG_MIME,
        buildDeckDragPayload,
        encodeDragPayload,
    } from "@/core/card-drag";
    import LvIcon from "./kit/LvIcon.svelte";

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
        onCardDrop,
        onDeckDrop,
        onRetry,
        onOpenDecks,
        onEscape,
    }: Props = $props();

    const t = $derived(i18n);
    const ALL_ID = "__all__";
    const MAX_TYPEAHEAD_MS = 500;

    let query = $state("");
    let focusedID = $state<string>(ALL_ID);
    let treeEl = $state<HTMLElement | null>(null);
    let typeahead = "";
    let typeaheadTimer: ReturnType<typeof setTimeout> | null = null;
    /** 拖拽悬停高亮：真实卡组行 id；根行用 dragOverRoot */
    let dragOverID = $state<string | null>(null);
    let dragOverRoot = $state(false);
    let dragCopy = $state(false);
    let dragForbiddenID = $state<string | null>(null);
    /** 卡组拖拽落点分区：行中部/上半=放入，底部 1/3=下方排序。 */
    let dragZone = $state<DeckDropZone>("inside");
    /** 本次拖拽是否为卡组节点（跨面板/宿主时 draggingDeckID 可能为空）。 */
    let dragDeckActive = $state(false);
    /** 正在拖动的卡组（同组件内可知），用于禁止高亮自身/子树 */
    let draggingDeckID = $state("");
    let expandTimer: ReturnType<typeof setTimeout> | null = null;
    let expandTargetID = "";

    function dataTransferHas(event: DragEvent, mime: string): boolean {
        const types = event.dataTransfer?.types;
        return Boolean(types && Array.from(types).includes(mime));
    }

    function clearExpandTimer(): void {
        if (expandTimer) clearTimeout(expandTimer);
        expandTimer = null;
        expandTargetID = "";
    }

    function scheduleExpand(deckID: string): void {
        if (expandTimer && expandTargetID === deckID) return;
        clearExpandTimer();
        expandTargetID = deckID;
        expandTimer = setTimeout(() => {
            expandTimer = null;
            const id = expandTargetID;
            expandTargetID = "";
            if (id) onToggle(id);
        }, 600);
    }

    function clearDragOver(): void {
        dragOverID = null;
        dragOverRoot = false;
        dragCopy = false;
        dragForbiddenID = null;
        dragZone = "inside";
        dragDeckActive = false;
        clearExpandTimer();
    }

    function endDrag(): void {
        draggingDeckID = "";
        dragDeckActive = false;
        clearDragOver();
    }

    function isForbiddenDeckTarget(targetID: string): boolean {
        if (!draggingDeckID) return false;
        if (targetID === draggingDeckID) return true;
        return getDeckSubtreeIDs(tree, draggingDeckID).includes(targetID);
    }

    /** 卡组拖拽落点：行底部 1/3 = 下方排序，其余 = 放入。 */
    function zoneForEvent(event: DragEvent): DeckDropZone {
        const el = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
        const rect = el?.getBoundingClientRect?.();
        return resolveDeckDropZone(event.clientY, rect);
    }

    function onRowDragStart(event: DragEvent, row: Row): void {
        if (!row.node || !event.dataTransfer) {
            event.preventDefault();
            return;
        }
        draggingDeckID = row.id;
        dragDeckActive = true;
        event.dataTransfer.setData(DECK_DRAG_MIME, encodeDragPayload(buildDeckDragPayload(row.id)));
        event.dataTransfer.effectAllowed = "move";
    }

    function onRowDragOver(event: DragEvent, row: Row): void {
        // 「全部卡组」是汇总视图，只接受卡组节点（回根层），不接受卡片
        if (!row.node) {
            if (dataTransferHas(event, DECK_DRAG_MIME)) {
                event.preventDefault();
                dragOverRoot = true;
                dragOverID = null;
                dragCopy = false;
                dragForbiddenID = null;
                dragZone = "inside";
                dragDeckActive = true;
                if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            }
            return;
        }
        if (dataTransferHas(event, CARD_DRAG_MIME)) {
            event.preventDefault();
            dragOverID = row.id;
            dragOverRoot = false;
            dragForbiddenID = null;
            dragCopy = Boolean(event.ctrlKey || event.metaKey);
            dragZone = "inside";
            dragDeckActive = false;
            if (event.dataTransfer) event.dataTransfer.dropEffect = dragCopy ? "copy" : "move";
            if (row.hasChildren && !row.expanded) scheduleExpand(row.id);
            return;
        }
        if (dataTransferHas(event, DECK_DRAG_MIME)) {
            dragDeckActive = true;
            if (isForbiddenDeckTarget(row.id)) {
                // 允许 drop 触发「不能移动到自己的子组」toast；行内显示红色禁止态（msg#10809 P1-5）
                event.preventDefault();
                dragOverID = null;
                dragOverRoot = false;
                dragCopy = false;
                dragForbiddenID = row.id;
                dragZone = "inside";
                clearExpandTimer();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
                return;
            }
            event.preventDefault();
            dragOverID = row.id;
            dragOverRoot = false;
            dragCopy = false;
            dragForbiddenID = null;
            dragZone = zoneForEvent(event);
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            if (dragZone === "inside" && row.hasChildren && !row.expanded) scheduleExpand(row.id);
        }
    }

    function onRowDragLeave(event: DragEvent, row: Row): void {
        const related = event.relatedTarget as Node | null;
        const current = event.currentTarget as HTMLElement | null;
        // 行内子元素（图标/计数）之间移动也会触发 dragleave，仍在行内时不熄灭高亮
        if (related && current?.contains(related)) return;
        if (row.node ? dragOverID === row.id || dragForbiddenID === row.id : dragOverRoot) clearDragOver();
    }

    function onRowDrop(event: DragEvent, row: Row): void {
        const transfer = event.dataTransfer;
        if (!transfer) return;
        const cardRaw = transfer.getData(CARD_DRAG_MIME);
        const deckRaw = transfer.getData(DECK_DRAG_MIME);
        clearDragOver();
        draggingDeckID = "";
        if (cardRaw) {
            if (!row.node) return; // 卡片不能落到「全部卡组」
            event.preventDefault();
            onCardDrop?.(row.id, event);
            return;
        }
        if (deckRaw) {
            event.preventDefault();
            const zone: DeckDropZone = row.node ? zoneForEvent(event) : "inside";
            onDeckDrop?.(row.node ? row.id : null, zone, event);
        }
    }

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

    const selectedRowID = $derived(selectedID ?? ALL_ID);
    const currentFocusID = $derived(rows.some(row => row.id === focusedID) ? focusedID : selectedRowID);

    $effect(() => {
        const id = selectedID ?? ALL_ID;
        if (rows.some(row => row.id === id)) focusedID = id;
    });

    $effect(() => {
        if (!rows.some(row => row.id === focusedID)) focusedID = rows[0]?.id ?? ALL_ID;
    });

    function formatCount(value: number | null): string {
        return value === null ? "…" : value.toLocaleString();
    }

    function isSelected(row: Row): boolean {
        return row.node ? selectedID === row.id : selectedID === null;
    }

    function selectRow(row: Row): void {
        focusedID = row.id;
        onSelect(row.node ? row.id : null);
    }

    async function focusRow(id: string): Promise<void> {
        if (!rows.some(row => row.id === id)) return;
        focusedID = id;
        await tick();
        const escaped = id.replace(/"/g, "");
        const el = treeEl?.querySelector<HTMLElement>(`[data-deck-tree-id="${escaped}"]`);
        el?.focus({ preventScroll: true });
        el?.scrollIntoView?.({ block: "nearest" });
    }

    function moveFocus(delta: number): void {
        const idx = rows.findIndex(row => row.id === currentFocusID);
        const next = Math.min(rows.length - 1, Math.max(0, (idx < 0 ? 0 : idx) + delta));
        if (rows[next]) void focusRow(rows[next].id);
    }

    function typeaheadJump(char: string): void {
        typeahead += char.toLowerCase();
        if (typeaheadTimer) clearTimeout(typeaheadTimer);
        typeaheadTimer = setTimeout(() => {
            typeahead = "";
            typeaheadTimer = null;
        }, MAX_TYPEAHEAD_MS);

        const start = Math.max(0, rows.findIndex(row => row.id === currentFocusID));
        const ordered = [...rows.slice(start + 1), ...rows.slice(0, start + 1)];
        const hit = ordered.find(row => row.label.toLowerCase().startsWith(typeahead));
        if (hit) void focusRow(hit.id);
    }

    function onTreeKeydown(event: KeyboardEvent): void {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        const idx = rows.findIndex(row => row.id === currentFocusID);
        const row = rows[idx];

        if (event.key === "ArrowDown") {
            event.preventDefault();
            moveFocus(1);
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            moveFocus(-1);
        } else if (event.key === "Home") {
            event.preventDefault();
            if (rows[0]) void focusRow(rows[0].id);
        } else if (event.key === "End") {
            event.preventDefault();
            if (rows.length > 0) void focusRow(rows[rows.length - 1].id);
        } else if (event.key === "ArrowRight") {
            if (!row) return;
            event.preventDefault();
            if (row.hasChildren && !row.expanded) {
                onToggle(row.id);
            } else if (row.hasChildren && row.expanded && rows[idx + 1]) {
                void focusRow(rows[idx + 1].id);
            }
        } else if (event.key === "ArrowLeft") {
            if (!row) return;
            event.preventDefault();
            if (row.hasChildren && row.expanded) {
                onToggle(row.id);
            } else if (row.depth > 0) {
                for (let i = idx - 1; i >= 0; i--) {
                    if (rows[i].depth === row.depth - 1) {
                        void focusRow(rows[i].id);
                        break;
                    }
                }
            }
        } else if (event.key === "Enter" || event.key === " ") {
            if (!row) return;
            event.preventDefault();
            selectRow(row);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onEscape?.();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            typeaheadJump(event.key);
        }
    }

    function toggleRow(event: MouseEvent, id: string): void {
        event.preventDefault();
        event.stopPropagation();
        focusedID = id;
        onToggle(id);
    }

    function requestMove(): void {
        if (selectedID) onMove(selectedID);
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
            aria-label={t.deckTree?.filterLabel ?? "筛选卡组"}
            placeholder={t.deckTree?.filterPlaceholder ?? "筛选卡组…"}
            bind:value={query}
            spellcheck="false"
            autocomplete="off"
        />
        {#if query}
            <button
                type="button"
                class="lv-tree-icon-btn lv-tree-clear"
                aria-label={t.deckTree?.clearFilter ?? "清空筛选"}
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
    </div>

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
        <div
            class="lv-deck-tree"
            role="tree"
            aria-label={t.deckTree?.treeLabel ?? "卡组树"}
            aria-busy={loading}
            tabindex="-1"
            bind:this={treeEl}
            onkeydown={onTreeKeydown}
        >
            {#each rows as row (row.id)}
                <div
                    class="lv-deck-tree-row"
                    class:is-selected={isSelected(row)}
                    class:is-root={!row.node}
                    class:is-drag-over={row.node ? dragOverID === row.id : dragOverRoot}
                    class:is-copy={row.node ? dragOverID === row.id && dragCopy : false}
                    class:is-drag-after={row.node ? dragOverID === row.id && dragDeckActive && dragZone === "after" : false}
                    class:is-drag-forbidden={row.node && dragForbiddenID === row.id}
                    role="treeitem"
                    aria-level={row.depth + 1}
                    aria-selected={isSelected(row)}
                    aria-expanded={row.hasChildren ? row.expanded : undefined}
                    tabindex={row.id === currentFocusID ? 0 : -1}
                    data-deck-tree-id={row.id}
                    draggable={row.node ? "true" : undefined}
                    onclick={() => selectRow(row)}
                    onfocus={() => (focusedID = row.id)}
                    onkeydown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            selectRow(row);
                        }
                    }}
                    ondragstart={(event) => onRowDragStart(event, row)}
                    ondragover={(event) => onRowDragOver(event, row)}
                    ondragleave={(event) => onRowDragLeave(event, row)}
                    ondrop={(event) => onRowDrop(event, row)}
                    ondragend={endDrag}
                    style={`--lv-tree-indent:${row.depth * 14}px`}
                >
                    <span class="lv-deck-tree-indent" aria-hidden="true"></span>
                    {#if row.hasChildren}
                        <button
                            type="button"
                            class="lv-deck-tree-twisty"
                            tabindex="-1"
                            aria-label={row.expanded ? (t.deckTree?.collapse ?? "折叠") : (t.deckTree?.expand ?? "展开")}
                            onclick={(event) => toggleRow(event, row.id)}
                            onkeydown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    onToggle(row.id);
                                }
                            }}
                        >
                            <LvIcon name={row.expanded ? "chevron-down" : "chevron-right"} size={12} />
                        </button>
                    {:else}
                        <span class="lv-deck-tree-twisty" aria-hidden="true"></span>
                    {/if}
                    <LvIcon name={row.node ? "book" : "cards"} size={14} />
                    <span class="lv-deck-tree-name" title={row.label}>{row.label}</span>
                    {#if row.node && dragOverID === row.id}
                        <span class="lv-deck-tree-drop-mode" class:is-copy={dragCopy} class:is-after={dragDeckActive && dragZone === "after"}>
                            {dragDeckActive ? (dragZone === "after" ? "下方" : "放入") : (dragCopy ? "加入" : "移动")}
                        </span>
                    {:else if row.node && dragForbiddenID === row.id}
                        <span class="lv-deck-tree-drop-mode is-forbidden">禁止</span>
                    {:else if !row.node && dragOverRoot}
                        <span class="lv-deck-tree-drop-mode">根层</span>
                    {/if}
                    <span class:is-pending={row.count === null} class="lv-deck-tree-count">{formatCount(row.count)}</span>
                </div>
            {/each}
        </div>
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
    .lv-tree-link-btn:focus-visible,
    .lv-deck-tree-row:focus-visible {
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
        padding: 0 var(--lv-sp-3) var(--lv-sp-2);
    }
    .lv-tree-move-btn {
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
    .lv-tree-move-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
    }
    .lv-deck-tree {
        flex: 1;
        min-height: 0;
        overflow: auto;
        padding: 2px 6px 6px;
    }
    .lv-deck-tree-row {
        display: flex;
        align-items: center;
        position: relative;
        gap: 5px;
        min-height: 32px;
        padding: 0 6px 0 calc(6px + var(--lv-tree-indent, 0px));
        border-radius: var(--lv-r-tag, 4px);
        color: var(--lv-color-text);
        cursor: pointer;
        user-select: none;
    }
    .lv-deck-tree-row:hover {
        background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
    }
    .lv-deck-tree-row.is-selected {
        background: color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
        box-shadow: inset 2px 0 0 var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-root {
        font-weight: var(--lv-fw-heading, 600);
    }
    .lv-deck-tree-row.is-drag-over {
        background: color-mix(in srgb, var(--lv-color-brand) 14%, transparent);
        box-shadow: inset 0 0 0 2px var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-drag-over.is-copy {
        background: color-mix(in srgb, var(--lv-color-brand) 20%, transparent);
        box-shadow: inset 0 0 0 2px var(--lv-color-brand);
    }
    /* 卡组拖到行底部 1/3：保留轻微行高亮，同时用底部插入线明确「移到该分组之后」。 */
    .lv-deck-tree-row.is-drag-after {
        background: color-mix(in srgb, var(--lv-color-brand) 8%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lv-color-brand) 45%, transparent),
            inset 0 -3px 0 var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-drag-after::after {
        content: "";
        position: absolute;
        left: var(--lv-tree-indent, 0);
        right: 8px;
        bottom: -2px;
        height: 3px;
        border-radius: var(--lv-r-pill);
        background: var(--lv-color-brand);
        pointer-events: none;
    }
    .lv-deck-tree-row.is-drag-forbidden {
        background: color-mix(in srgb, var(--lv-color-danger) 12%, transparent);
        box-shadow: inset 0 0 0 2px var(--lv-color-danger);
        cursor: not-allowed;
    }
    .lv-deck-tree-row[draggable="true"] {
        cursor: grab;
    }
    .lv-deck-tree-row[draggable="true"]:active {
        cursor: grabbing;
    }
    .lv-deck-tree-drop-mode {
        flex: 0 0 auto;
        padding: 0 6px;
        height: 18px;
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 45%, transparent);
        border-radius: var(--lv-r-pill);
        background: color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
        color: var(--lv-color-brand);
        font-size: 11px;
        line-height: 16px;
        white-space: nowrap;
    }
    .lv-deck-tree-drop-mode.is-copy {
        background: color-mix(in srgb, var(--lv-color-brand) 22%, transparent);
        font-weight: var(--lv-fw-heading, 600);
    }
    .lv-deck-tree-drop-mode.is-after {
        background: color-mix(in srgb, var(--lv-color-brand) 18%, transparent);
        font-weight: var(--lv-fw-heading, 600);
    }
    .lv-deck-tree-drop-mode.is-forbidden {
        border-color: color-mix(in srgb, var(--lv-color-danger) 50%, transparent);
        background: color-mix(in srgb, var(--lv-color-danger) 12%, transparent);
        color: var(--lv-color-danger);
    }
    .lv-deck-tree-indent {
        display: inline-block;
        width: 0;
    }
    .lv-deck-tree-twisty {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 22px;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: var(--lv-r-tag, 4px);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
    }
    .lv-deck-tree-twisty:hover {
        background: color-mix(in srgb, var(--lv-color-text) 8%, transparent);
    }
    .lv-deck-tree-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--lv-type-body-size, 13px);
    }
    .lv-deck-tree-count {
        flex: 0 0 auto;
        min-width: 24px;
        text-align: right;
        font-size: 11px;
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-deck-tree-count.is-pending {
        color: var(--lv-color-text-muted);
        opacity: 0.65;
    }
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
        font-size: 11px;
        line-height: 1.45;
    }
    @keyframes lv-deck-tree-shimmer {
        0% { background-position: 100% 0; }
        100% { background-position: 0 0; }
    }
    @media (max-width: 768px) {
        .lv-deck-tree-row {
            min-height: 44px;
        }
        .lv-deck-tree-twisty {
            flex-basis: 44px;
            width: 44px;
            height: 44px;
        }
        .lv-tree-icon-btn {
            width: 44px;
            height: 44px;
        }
        .lv-tree-move-btn {
            min-height: 44px;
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
