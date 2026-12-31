<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onMount } from "svelte";
    import { type RiffDeck } from "@/api/riff";
    import { createReviewSetOrRiffDeck, listDecksDualTrack } from "@/api/v2-adapter";
    import * as dueSharedApi from "@/api/due-shared";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import { buildDeckTree, type DeckOrderMap, type DeckParentMap, type DeckTreeNode } from "@/core/deck-tree";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreeList, { type DeckTreeListItem } from "./kit/DeckTreeList.svelte";

    let { newNamePlaceholder = "", firstDeckNamePlaceholder = newNamePlaceholder, emptyDeckText = "", retryLabel = "Retry", confirmLabel = "OK", loadingLabel = "Loading…", busyLabel = "Saving…", decks: initialDecks = null, deckParentMap, deckOrderMap, i18n, getV2State, onBeforeConfirm = () => undefined, onConfirm, onClose }: {
        newNamePlaceholder?: string;
        firstDeckNamePlaceholder?: string;
        emptyDeckText?: string;
        retryLabel?: string;
        confirmLabel?: string;
        loadingLabel?: string;
        busyLabel?: string;
        getV2State?: () => FlashcardV2State | null;
        /** 调用方已持有卡组列表时直传，避免重复请求 */
        decks?: RiffDeck[] | null;
        /** 卡组树父子映射；缺省时全部平铺。 */
        deckParentMap?: DeckParentMap;
        /** 卡组树同级排序；缺省时按卡组列表顺序。 */
        deckOrderMap?: DeckOrderMap;
        /** 可选 i18n；用于树搜索/展开/折叠文案。 */
        i18n?: any;
        /** AR-2：支持 Promise——成功后才关闭，失败保留选择与输入 */
        onBeforeConfirm?: () => void | boolean | Promise<void | boolean>;
        onConfirm: (deckID: string, deckName: string) => void | boolean | Promise<void | boolean>;
        onClose: () => void;
    } = $props();

    // 初值语义：调用方可直传卡组列表避免重复请求，挂载后不更新
    // svelte-ignore state_referenced_locally
    let decks: RiffDeck[] = $state(initialDecks ?? []);
    // svelte-ignore state_referenced_locally
    const initialTree = buildDeckTree(initialDecks ?? [], deckParentMap, deckOrderMap);
    // svelte-ignore state_referenced_locally
    let selected = $state(initialTree.order[0]?.id ?? "");
    let expandedIDs = $state<Set<string>>(new Set());
    let query = $state("");
    let newName = $state("");
    let busy = $state(false);
    // svelte-ignore state_referenced_locally
    let loading = $state(!initialDecks);
    let errorMsg = $state("");
    let loadError = $state("");
    // 创建卡组成功但后续加卡失败时保留创建结果；重试不能再创建一个同名卡组。
    const createdDraftDecks = new Map<string, RiffDeck>();

    interface DeckRow {
        id: string;
        node: DeckTreeNode<RiffDeck>;
        depth: number;
        hasChildren: boolean;
        expanded: boolean;
    }
    const tree = $derived(buildDeckTree(decks, deckParentMap, deckOrderMap));

    const labels = $derived({
        treeLabel: i18n?.deckTree?.treeLabel ?? "卡组树",
        filterLabel: i18n?.deckTree?.filterLabel ?? "筛选卡组",
        filterPlaceholder: i18n?.deckTree?.filterPlaceholder ?? "筛选卡组…",
        clearFilter: i18n?.deckTree?.clearFilter ?? "清空筛选",
        noMatch: i18n?.deckTree?.noMatch ?? "没有匹配的卡组",
        expand: i18n?.deckTree?.expand ?? "展开",
        collapse: i18n?.deckTree?.collapse ?? "折叠",
    });

    let rows = $derived.by((): DeckRow[] => {
        const q = query.trim().toLowerCase();
        const keep = new Set<string>();
        if (q) {
            for (const node of tree.order) {
                if (node.deck.name.toLowerCase().includes(q)) {
                    for (const id of node.path) keep.add(id);
                }
            }
        }
        const out: DeckRow[] = [];
        const visit = (node: DeckTreeNode<RiffDeck>, depth: number): void => {
            if (q && !keep.has(node.id)) return;
            const expanded = q ? true : expandedIDs.has(node.id);
            out.push({
                id: node.id,
                node,
                depth,
                hasChildren: node.children.length > 0,
                expanded,
            });
            if (expanded) {
                for (const child of node.children) visit(child, depth + 1);
            }
        };
        for (const root of tree.roots) visit(root, 0);
        return out;
    });

    function expandPath(deckID: string): void {
        const node = tree.byID.get(deckID);
        if (!node) return;
        const next = new Set(expandedIDs);
        for (const id of node.path.slice(0, -1)) next.add(id);
        expandedIDs = next;
    }

    function selectDeck(deckID: string): void {
        selected = deckID;
        // 选中深层卡组后保留其祖先展开，清空搜索时仍能看到当前选择。
        expandPath(deckID);
    }

    function toggleRow(deckID: string): void {
        const next = new Set(expandedIDs);
        if (next.has(deckID)) next.delete(deckID);
        else next.add(deckID);
        expandedIDs = next;
    }

    /** 引擎消费的扁平行：数据仍由本选择器持有，引擎只渲染与交互。 */
    const items = $derived<DeckTreeListItem[]>(rows.map(row => ({
        id: row.id,
        name: row.node.deck.name,
        depth: row.depth,
        count: row.node.deck.size ?? 0,
        kind: "deck",
        hasChildren: row.hasChildren,
        expanded: row.expanded,
        selected: selected === row.id,
    })));

    function onSearchSubmit(): void {
        const first = rows[0];
        if (first) selectDeck(first.id);
    }

    function resolveV2(): FlashcardV2State | null {
        if (getV2State) return getV2State();
        if (Object.prototype.hasOwnProperty.call(dueSharedApi, "resolveDueV2State")) {
            return (dueSharedApi as any).resolveDueV2State();
        }
        return ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null) as FlashcardV2State | null;
    }

    async function loadDecks() {
        loading = true;
        loadError = "";
        try {
            const loaded = await listDecksDualTrack(resolveV2());
            decks = loaded;
            const nextTree = buildDeckTree(loaded, deckParentMap, deckOrderMap);
            selected = nextTree.order[0]?.id ?? "";
            const nextExpanded = new Set<string>();
            const selectedNode = nextTree.byID.get(selected);
            if (selectedNode) {
                for (const id of selectedNode.path.slice(0, -1)) nextExpanded.add(id);
            }
            expandedIDs = nextExpanded;
        } catch (e: any) {
            loadError = sanitizeLvUserError(e);
        } finally {
            loading = false;
        }
    }

    onMount(() => {
        if (initialDecks) {
            expandPath(selected);
            return;
        }
        void loadDecks();
    });

    async function confirm() {
        if (busy) {
            return;
        }
        busy = true;
        errorMsg = "";
        try {
            const proceed = await onBeforeConfirm?.();
            if (proceed === false) {
                return;
            }
            let deckID = selected;
            let deckName = decks.find(d => d.id === deckID)?.name ?? "";
            if (newName.trim()) {
                const name = newName.trim();
                let createdDeck = createdDraftDecks.get(name);
                if (!createdDeck) {
                    createdDeck = (await createReviewSetOrRiffDeck(resolveV2(), name)) ?? undefined;
                    if (createdDeck) createdDraftDecks.set(name, createdDeck);
                }
                if (createdDeck) {
                    deckID = createdDeck.id;
                    deckName = createdDeck.name;
                }
            }
            if (!deckID) {
                return;
            }
            // AR-2：等写入成功才关闭；失败/取消保留编辑内容与选择
            const result = await onConfirm(deckID, deckName);
            if (result !== false) {
                onClose();
            }
        } catch (e: any) {
            errorMsg = sanitizeLvUserError(e);
        } finally {
            busy = false;
        }
    }

    function onKeydown(e: KeyboardEvent) {
        if (busy) return;
        /* IME 合成期让路：Enter 属确认选字，误触会以未确认的名称建卡包。 */
        if (isImeComposing(e)) return;
        const target = e.target instanceof HTMLElement ? e.target : null;
        if (e.key !== "Escape" && target?.closest(".lv-dp-tree, .lv-dp-search")) return;
        if (e.key === "Escape") {
            e.preventDefault();
            onClose();
        } else if (e.key === "Enter" && (selected || newName.trim()) && !loadError) {
            e.preventDefault();
            void confirm();
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="lv-deckpicker b3-typography">
    {#if loading}
        <div class="ft__on-surface" role="status" aria-busy="true">{loadingLabel}</div>
    {:else}
        {#if loadError}
            <div class="lv-dp-error" role="alert" aria-live="assertive">{loadError}</div>
            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" aria-label={retryLabel} disabled={loading || busy} onclick={loadDecks}>
                <LvIcon name="refresh" size={12} />
                <span>{retryLabel}</span>
            </button>
        {:else if decks.length === 0}
            <div class="lv-dp-empty">{emptyDeckText}</div>
        {:else}
            <DeckTreeList
                class="lv-dp-tree"
                style="--lv-deck-tree-max-height: min(260px, 40vh); --lv-deck-tree-row-min-height: 34px; margin-bottom: var(--lv-sp-3); padding: 4px; border: 1px solid var(--lv-border); border-radius: var(--lv-r-m); background: var(--lv-color-surface)"
                ariaLabel={labels.treeLabel}
                items={items}
                indicator="radio"
                showSearch
                searchQuery={query}
                searchLabel={labels.filterLabel}
                searchPlaceholder={labels.filterPlaceholder}
                clearSearchLabel={labels.clearFilter}
                emptyText={labels.noMatch}
                expandLabel={labels.expand}
                collapseLabel={labels.collapse}
                onSearchChange={(value) => (query = value)}
                onSearchSubmit={onSearchSubmit}
                onSelect={(item) => selectDeck(item.id)}
                onToggleExpand={(item) => toggleRow(item.id)}
            />
        {/if}
        <div class="lv-dp-new">
            <input
                class="b3-text-field fn__block"
                placeholder={decks.length === 0 ? firstDeckNamePlaceholder : newNamePlaceholder}
                aria-label={decks.length === 0 ? firstDeckNamePlaceholder : newNamePlaceholder}
                spellcheck="false"
                autocomplete="off"
                bind:value={newName}
            />
        </div>
        {#if errorMsg}
            <div class="ft__smaller" style="color: var(--lv-color-danger); max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65);" role="alert" aria-live="assertive">{errorMsg}</div>
        {/if}
        <div class="b3-dialog__action">
            <button
                class="b3-button b3-button--cancel"
                aria-label={window.siyuan?.languages?.cancel ?? "取消"}
                aria-keyshortcuts="Escape"
                title={`${window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
                disabled={busy}
                onclick={onClose}
            >
                <LvIcon name="close" size={14} />
            </button>
            <div class="fn__space"></div>
            <button
                class="b3-button lv-btn-primary"
                disabled={busy || !!loadError || (!selected && !newName.trim())}
                aria-busy={busy}
                aria-keyshortcuts="Enter"
                onclick={confirm}
            >
                {busy ? busyLabel : `${confirmLabel} ↵`}
            </button>
        </div>
    {/if}
</div>

<style>
    .lv-deckpicker {
        width: 100%;
        box-sizing: border-box;
        padding: var(--lv-sp-4) var(--lv-sp-5);
    }
    .lv-deckpicker .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-deckpicker .b3-text-field {
        touch-action: manipulation;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
            border-color: var(--lv-color-brand);
        }
    }
    .lv-deckpicker .ft__smaller {
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-deckpicker .lv-dp-error {
        max-width: 48em;
        margin-bottom: var(--lv-sp-2);
        color: var(--lv-color-danger);
        font-size: 12px;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-deckpicker .lv-dp-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: var(--lv-sp-4);
        color: var(--lv-color-text-muted);
        font-size: 12px;
        text-align: center;
    }
    .lv-deckpicker .lv-dp-new { margin-bottom: var(--lv-sp-2); }
    .lv-deckpicker .b3-dialog__action { justify-content: flex-end; }
    /* 树行与搜索框的视觉由 DeckTreeList 统一承担（max-height 由 style 传入 min(260px,40vh)）。 */
</style>
