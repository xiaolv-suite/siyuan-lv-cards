<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    /**
     * DeckTreeList · 卡组树渲染/交互引擎（受控组件）
     *
     * 只负责「把已展开的扁平行渲染成树/列表 + 键盘/拖拽/多选交互」，不自带数据获取、
     * 不读全局 store。数据、展开态、选中态、搜索过滤仍由各页面持有（四套调用方：
     * deck-manager / deck-picker / deck-tree-panel / deck-tree-picker 共用同一引擎）。
     *
     * 语义契约（src/core/deck-tree.ts · DECK_TREE_INTERACTION_CONTRACT）：
     * - WAI-ARIA Tree View + roving tabindex（整棵树一个 Tab 停靠点）；
     * - ArrowUp/Down 在可见行间移动焦点；ArrowRight 展开/进入子项；ArrowLeft 折叠/回父项；
     *   Home/End 首尾；Enter/Space 选中；Escape 交给调用方；
     * - 连续可打印字符 500ms 内做名称前缀 typeahead；
     * - 移动端 44px 触控热区（390×844 参考视口），行列不挤压；
     * - 「全部卡组」这类汇总行不接受卡片投放，只接受卡组节点回根层。
     *
     * 调用方可用 snippets 承载各自的差异（deck-manager 的卡组卡片行、行内编辑区等），
     * 引擎只提供行容器/缩进/箭头/指示器/计数/落点反馈。
     */
    import { onMount, tick } from "svelte";
    import type { Snippet } from "svelte";
    import LvIcon, { type LvIconName } from "./LvIcon.svelte";
    import { CARD_DRAG_MIME, DECK_DRAG_MIME, buildDeckDragPayload, encodeDragPayload } from "@/core/card-drag";
    import { resolveDeckDropZone } from "@/core/deck-tree";

    /** 拖拽落点：inside=放入目标；after=排在目标之后；before=排在目标之前（需显式开启）。 */
    export type DeckTreeDropZone = "inside" | "after" | "before";

    /** 一行可渲染数据。树结构（父子/展开）已由调用方展开成扁平先序列表。 */
    export interface DeckTreeListItem {
        id: string;
        name: string;
        /** 缩进层级，0 = 根层。 */
        depth: number;
        /** 行尾计数；null = 待统计（渲染为 …），undefined = 不显示。 */
        count?: number | null;
        /** all=「全部卡组」这类汇总行（不收卡片）；其余由调用方自定。 */
        kind?: string;
        expanded?: boolean;
        hasChildren?: boolean;
        selected?: boolean;
        /** 多选态（multiSelect 时参与渲染）。 */
        checked?: boolean;
        disabled?: boolean;
        /** 悬浮标题，缺省用 name。 */
        title?: string;
        /** 行内状态徽标（如「已在组」「动态」），不传则不渲染。 */
        badge?: string;
        icon?: LvIconName;
    }

    export interface DeckTreeReorderDetail {
        id: string;
        targetID: string | null;
        zone: DeckTreeDropZone;
    }

    export interface DeckTreeDropDetail {
        kind: "card" | "deck";
        targetID: string | null;
        item: DeckTreeListItem | null;
        zone: DeckTreeDropZone;
        event: DragEvent;
    }

    export interface DeckTreeDragLabels {
        /** 卡组放入目标分组 */
        inside?: string;
        /** 卡组排到目标之后 */
        after?: string;
        /** 卡组排到目标之前 */
        before?: string;
        /** 回根层 */
        root?: string;
        /** 禁止落点 */
        forbidden?: string;
        /** 卡片移动入组 */
        move?: string;
        /** 卡片复制入组（Ctrl/Cmd） */
        copy?: string;
    }

    interface Props {
        /** 已展开成扁平可渲染行（先序）。 */
        items?: DeckTreeListItem[];
        /** 受控搜索词：引擎只渲染输入框与清空按钮，过滤仍由调用方完成。 */
        searchQuery?: string;
        /** 是否渲染引擎自带的搜索框（页面已自有搜索时可关）。 */
        showSearch?: boolean;
        searchLabel?: string;
        searchPlaceholder?: string;
        clearSearchLabel?: string;
        onSearchChange?: (query: string) => void;
        /** 搜索框里按 Enter（调用方决定是否选中首行）。 */
        onSearchSubmit?: () => void;
        onToggleExpand?: (item: DeckTreeListItem) => void;
        onSelect?: (item: DeckTreeListItem) => void;
        /** 多选：勾选/取消勾选。 */
        onToggleCheck?: (item: DeckTreeListItem) => void;
        /** 列表内拖拽排序/改层级。 */
        onReorder?: (detail: DeckTreeReorderDetail, event: DragEvent) => void;
        /** 来自列表外的投放（卡片入组、跨面板卡组拖拽）。 */
        onItemDrop?: (detail: DeckTreeDropDetail) => void;
        onEscape?: () => void;
        multiSelect?: boolean;
        /** 整行点击是否触发选中（行内含大量操作按钮时关掉，避免误触）。 */
        selectOnRowClick?: boolean;
        draggable?: boolean;
        /** 390 宽以下的底部 sheet 表现（行高/安全区/滚动高度）。 */
        mobileSheet?: boolean;
        emptyText?: string;
        loading?: boolean;
        loadingLabel?: string;
        ariaLabel?: string;
        /** 根节点 ARIA role：树=tree（默认），列表=list（deck-manager 目录）。 */
        role?: "tree" | "list";
        /** 根节点 id（供触发器的 aria-controls 关联）。 */
        id?: string;
        /** 行 ARIA role：默认跟随根（tree→treeitem，list→listitem）。 */
        rowRole?: "treeitem" | "listitem";
        /**
         * 额外行落点属性名（如 "data-dtp-row"）：抽取后调用方/测试仍可按既有 DOM 契约
         * 定位行，值统一为 item.id。默认不渲染，避免给引擎强加业务命名。
         */
        rowDataAttrName?: string;
        /** 选中指示器样式。 */
        indicator?: "none" | "radio" | "check";
        expandLabel?: string;
        collapseLabel?: string;
        /** 逐行箭头按钮的可访问名（deck-manager 需要「折叠 <名称>」）。 */
        twistyLabel?: (item: DeckTreeListItem) => string;
        /** 多选框的可访问名。 */
        checkLabel?: (item: DeckTreeListItem) => string;
        rowClass?: string;
        twistyClass?: string;
        class?: string;
        style?: string;
        /** 自适应父容器高度（面板内滚动区）。 */
        fill?: boolean;
        /** 每层缩进像素。 */
        indentPx?: number;
        /** 禁止落点的目标集合（拖拽子树时由调用方按被拖 ID 计算）。 */
        forbiddenFor?: (draggedID: string) => readonly string[] | ReadonlySet<string>;
        /** 启用 before 落点（默认仅 inside/after，与既有面板行为一致）。 */
        allowBeforeZone?: boolean;
        dragLabels?: DeckTreeDragLabels;
        /** 行内容（替换默认的图标+名称+计数）。 */
        rowContent?: Snippet<[DeckTreeListItem]>;
        /** 行尾操作区。 */
        rowActions?: Snippet<[DeckTreeListItem]>;
        /** 行下方附加区（行内编辑/说明）。 */
        rowBelow?: Snippet<[DeckTreeListItem]>;
        onEmptyAction?: () => void;
        emptyActionLabel?: string;
    }

    let {
        items = [],
        searchQuery = "",
        showSearch = false,
        searchLabel = "筛选",
        searchPlaceholder = "筛选…",
        clearSearchLabel = "清空筛选",
        onSearchChange,
        onSearchSubmit,
        onToggleExpand,
        onSelect,
        onToggleCheck,
        onReorder,
        onItemDrop,
        onEscape,
        multiSelect = false,
        selectOnRowClick = true,
        draggable = false,
        mobileSheet = false,
        emptyText = "",
        loading = false,
        loadingLabel = "正在加载…",
        ariaLabel = "",
        role = "tree",
        rowRole,
        rowDataAttrName,
        id,
        indicator = "none",
        expandLabel = "展开",
        collapseLabel = "折叠",
        twistyLabel,
        checkLabel,
        rowClass = "",
        twistyClass = "",
        class: klass = "",
        style = "",
        fill = false,
        indentPx = 14,
        forbiddenFor,
        allowBeforeZone = false,
        dragLabels = {},
        rowContent,
        rowActions,
        rowBelow,
        onEmptyAction,
        emptyActionLabel = "",
    }: Props = $props();

    const MAX_TYPEAHEAD_MS = 500;
    const EXPAND_HOVER_MS = 600;

    const effectiveRowRole = $derived(rowRole ?? (role === "list" ? "listitem" : "treeitem"));
    const isTreeRole = $derived(effectiveRowRole === "treeitem");
    const badges = $derived({
        inside: dragLabels.inside ?? "放入",
        after: dragLabels.after ?? "下方",
        before: dragLabels.before ?? "上方",
        root: dragLabels.root ?? "根层",
        forbidden: dragLabels.forbidden ?? "禁止",
        move: dragLabels.move ?? "移动",
        copy: dragLabels.copy ?? "加入",
    });

    let focusedID = $state("");
    let treeEl = $state<HTMLElement | null>(null);
    let mobileFrontend = $state(false);
    let typeahead = "";
    let typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

    /** 拖拽悬停高亮：真实卡组行 id；汇总根行用 dragOverRoot。 */
    let dragOverID = $state<string | null>(null);
    let dragOverRoot = $state(false);
    let dragCopy = $state(false);
    let dragForbiddenID = $state<string | null>(null);
    let dragZone = $state<DeckTreeDropZone>("inside");
    /** 本次拖拽是否为卡组节点（跨面板时没有内部 draggingID，只靠 MIME 判定）。 */
    let dragDeckActive = $state(false);
    /** 本组件内正在拖动的卡组 ID，用于禁止高亮自身/子树。 */
    let draggingID = "";
    let dragForbiddenCache: { draggedID: string; ids: Set<string> } | null = null;
    let expandTimer: ReturnType<typeof setTimeout> | null = null;
    let expandTargetID = "";

    const currentFocusID = $derived.by(() => {
        if (items.some(item => item.id === focusedID)) return focusedID;
        const selected = items.find(item => item.selected);
        return selected?.id ?? items[0]?.id ?? "";
    });

    $effect(() => {
        if (items.some(item => item.id === focusedID)) return;
        const next = items.find(item => item.selected)?.id ?? items[0]?.id ?? "";
        if (next !== focusedID) focusedID = next;
    });

    onMount(() => {
        mobileFrontend = detectMobileFrontend();
    });

    /**
     * 移动端判定：与 lv-kit `lvLaunchpad.isMobileFrontend()` 同一组信号
     * （移动端构建路径 / #mobileTopBar / siyuan.mobile / config.system.container）。
     * 这里内联实现以免把整套 notice kit 拖进 dialogs chunk。
     */
    function detectMobileFrontend(): boolean {
        try {
            const doc = typeof document !== "undefined" ? document : undefined;
            if (doc && typeof doc.getElementById === "function") {
                if (doc.getElementById("mobileTopBar")) return true;
            }
            if (typeof location !== "undefined" && location.pathname.includes("/stage/build/mobile/")) return true;
            const sy = (globalThis as { siyuan?: any }).siyuan;
            const mobile = sy?.mobile;
            if (mobile === true || (typeof mobile === "object" && mobile !== null)) return true;
            const system = sy?.config?.system;
            if (system?.container === "mobile" || system?.isMobile) return true;
        } catch {
            // ignore：环境不可判定时按桌面处理
        }
        return false;
    }

    function isRootItem(item: DeckTreeListItem | null | undefined): boolean {
        return item?.kind === "all";
    }

    function itemLabel(item: DeckTreeListItem): string {
        return item.name || item.id;
    }

    function formatCount(value: number | null | undefined): string {
        if (value === undefined) return "";
        return value === null ? "…" : value.toLocaleString();
    }

    function transferHas(event: DragEvent, mime: string): boolean {
        const types = event.dataTransfer?.types;
        return Boolean(types && Array.from(types).includes(mime));
    }

    function resolvedTwistyLabel(item: DeckTreeListItem): string {
        if (twistyLabel) return twistyLabel(item);
        return item.expanded ? collapseLabel : expandLabel;
    }

    function resolvedCheckLabel(item: DeckTreeListItem): string {
        return checkLabel ? checkLabel(item) : itemLabel(item);
    }

    function clearExpandTimer(): void {
        if (expandTimer) clearTimeout(expandTimer);
        expandTimer = null;
        expandTargetID = "";
    }

    function scheduleExpand(item: DeckTreeListItem): void {
        if (expandTimer && expandTargetID === item.id) return;
        clearExpandTimer();
        expandTargetID = item.id;
        expandTimer = setTimeout(() => {
            expandTimer = null;
            const id = expandTargetID;
            expandTargetID = "";
            if (id) onToggleExpand?.({ ...item, id });
        }, EXPAND_HOVER_MS);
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
        draggingID = "";
        dragForbiddenCache = null;
        clearDragOver();
    }

    function forbiddenIDsFor(draggedID: string): Set<string> {
        if (!draggedID || !forbiddenFor) return new Set();
        if (dragForbiddenCache && dragForbiddenCache.draggedID === draggedID) return dragForbiddenCache.ids;
        let raw: readonly string[] | ReadonlySet<string> = [];
        try {
            raw = forbiddenFor(draggedID) ?? [];
        } catch {
            raw = [];
        }
        const ids = raw instanceof Set ? new Set(raw) : new Set(raw as readonly string[]);
        ids.add(draggedID);
        dragForbiddenCache = { draggedID, ids };
        return ids;
    }

    function isForbiddenTarget(targetID: string): boolean {
        if (!draggingID) return false;
        return forbiddenIDsFor(draggingID).has(targetID);
    }

    /** 落点分区：默认行底 1/3 = after（与既有面板一致）；开启 allowBeforeZone 后行顶 1/4 = before。 */
    function zoneForEvent(event: DragEvent): DeckTreeDropZone {
        const el = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
        const rect = el?.getBoundingClientRect?.();
        if (allowBeforeZone && rect && Number.isFinite(event.clientY) && rect.height > 0) {
            const ratio = (event.clientY - rect.top) / rect.height;
            if (ratio < 0.25) return "before";
        }
        return resolveDeckDropZone(event.clientY, rect);
    }

    function selectItem(item: DeckTreeListItem): void {
        if (item.disabled) return;
        focusedID = item.id;
        onSelect?.(item);
    }

    function onRowClick(event: MouseEvent, item: DeckTreeListItem): void {
        if (!selectOnRowClick || !onSelect) return;
        const target = event.target instanceof HTMLElement ? event.target : null;
        // 行内按钮/输入/菜单自己处理交互，点它们不应触发整行选择。
        if (target?.closest?.("button, a, input, select, textarea, [role='menuitem'], [role='checkbox']")) return;
        selectItem(item);
    }

    function toggleExpand(event: Event, item: DeckTreeListItem): void {
        event.preventDefault();
        event.stopPropagation();
        focusedID = item.id;
        onToggleExpand?.(item);
    }

    function toggleCheck(event: Event, item: DeckTreeListItem): void {
        event.preventDefault();
        event.stopPropagation();
        focusedID = item.id;
        onToggleCheck?.(item);
    }

    /** 供调用方在打开面板/程序化导航后聚焦某一行。 */
    export async function focusItem(id: string): Promise<void> {
        if (!items.some(item => item.id === id)) return;
        focusedID = id;
        await tick();
        const escaped = id.replace(/"/g, "");
        const el = treeEl?.querySelector<HTMLElement>(`[data-deck-tree-id="${escaped}"]`);
        el?.focus?.({ preventScroll: true });
        el?.scrollIntoView?.({ block: "nearest" });
    }

    /** 聚焦当前 roving 行（无行时落到树容器）。 */
    export async function focusCurrent(): Promise<void> {
        if (currentFocusID) {
            await focusItem(currentFocusID);
            return;
        }
        treeEl?.focus?.();
    }

    function moveFocus(delta: number): void {
        if (items.length === 0) return;
        const index = items.findIndex(item => item.id === currentFocusID);
        const next = Math.min(items.length - 1, Math.max(0, (index < 0 ? 0 : index) + delta));
        const target = items[next];
        if (target) void focusItem(target.id);
    }

    function typeaheadJump(char: string): void {
        typeahead += char.toLowerCase();
        if (typeaheadTimer) clearTimeout(typeaheadTimer);
        typeaheadTimer = setTimeout(() => {
            typeahead = "";
            typeaheadTimer = null;
        }, MAX_TYPEAHEAD_MS);

        const start = Math.max(0, items.findIndex(item => item.id === currentFocusID));
        const ordered = [...items.slice(start + 1), ...items.slice(0, start + 1)];
        const hit = ordered.find(item => itemLabel(item).toLowerCase().startsWith(typeahead));
        if (hit) void focusItem(hit.id);
    }

    function onTreeKeydown(event: KeyboardEvent): void {
        if (event.defaultPrevented || isImeComposing(event)) return;
        const index = items.findIndex(item => item.id === currentFocusID);
        const item = items[index];

        if (event.key === "ArrowDown") {
            event.preventDefault();
            moveFocus(1);
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            moveFocus(-1);
        } else if (event.key === "Home") {
            event.preventDefault();
            const first = items[0];
            if (first) void focusItem(first.id);
        } else if (event.key === "End") {
            event.preventDefault();
            const last = items[items.length - 1];
            if (last) void focusItem(last.id);
        } else if (event.key === "ArrowRight") {
            if (!item) return;
            event.preventDefault();
            if (item.hasChildren && !item.expanded) {
                focusedID = item.id;
                onToggleExpand?.(item);
            } else if (item.hasChildren && item.expanded && items[index + 1]) {
                void focusItem(items[index + 1].id);
            }
        } else if (event.key === "ArrowLeft") {
            if (!item) return;
            event.preventDefault();
            if (item.hasChildren && item.expanded) {
                focusedID = item.id;
                onToggleExpand?.(item);
            } else if (item.depth > 0) {
                for (let i = index - 1; i >= 0; i--) {
                    if (items[i].depth === item.depth - 1) {
                        void focusItem(items[i].id);
                        break;
                    }
                }
            }
        } else if (event.key === "Enter" || event.key === " ") {
            if (!item) return;
            event.preventDefault();
            event.stopPropagation();
            selectItem(item);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onEscape?.();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            typeaheadJump(event.key);
        }
    }

    function onSearchKeydown(event: KeyboardEvent): void {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            onSearchSubmit?.();
        } else if (event.key === "ArrowDown") {
            event.preventDefault();
            if (items[0]) void focusItem(items[0].id);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onEscape?.();
        }
    }

    function onSearchInput(event: Event): void {
        const value = (event.currentTarget as HTMLInputElement | null)?.value ?? "";
        onSearchChange?.(value);
    }

    function clearSearch(): void {
        onSearchChange?.("");
    }

    function onRowDragStart(event: DragEvent, item: DeckTreeListItem): void {
        if (!draggable || isRootItem(item) || !event.dataTransfer) {
            event.preventDefault();
            return;
        }
        draggingID = item.id;
        dragForbiddenCache = null;
        dragDeckActive = true;
        event.dataTransfer.setData(DECK_DRAG_MIME, encodeDragPayload(buildDeckDragPayload(item.id)));
        event.dataTransfer.effectAllowed = "move";
    }

    function onRowDragOver(event: DragEvent, item: DeckTreeListItem): void {
        // 汇总根行只接受卡组节点（回根层），不接受卡片。
        if (isRootItem(item)) {
            if (transferHas(event, DECK_DRAG_MIME)) {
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
        if (transferHas(event, CARD_DRAG_MIME)) {
            event.preventDefault();
            dragOverID = item.id;
            dragOverRoot = false;
            dragForbiddenID = null;
            dragCopy = Boolean(event.ctrlKey || event.metaKey);
            dragZone = "inside";
            dragDeckActive = false;
            if (event.dataTransfer) event.dataTransfer.dropEffect = dragCopy ? "copy" : "move";
            if (item.hasChildren && !item.expanded) scheduleExpand(item);
            return;
        }
        if (transferHas(event, DECK_DRAG_MIME)) {
            dragDeckActive = true;
            if (isForbiddenTarget(item.id)) {
                // 允许 drop 触发「不能移动到自己的子组」toast；行内显示红色禁止态。
                event.preventDefault();
                dragOverID = null;
                dragOverRoot = false;
                dragCopy = false;
                dragForbiddenID = item.id;
                dragZone = "inside";
                clearExpandTimer();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
                return;
            }
            event.preventDefault();
            dragOverID = item.id;
            dragOverRoot = false;
            dragCopy = false;
            dragForbiddenID = null;
            dragZone = zoneForEvent(event);
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            if (dragZone === "inside" && item.hasChildren && !item.expanded) scheduleExpand(item);
        }
    }

    function onRowDragLeave(event: DragEvent, item: DeckTreeListItem): void {
        const related = event.relatedTarget as Node | null;
        const current = event.currentTarget as HTMLElement | null;
        // 行内子元素（图标/计数）之间移动也会触发 dragleave，仍在行内时不熄灭高亮。
        if (related && current?.contains(related)) return;
        if (isRootItem(item) ? dragOverRoot : dragOverID === item.id || dragForbiddenID === item.id) clearDragOver();
    }

    function onRowDrop(event: DragEvent, item: DeckTreeListItem): void {
        const transfer = event.dataTransfer;
        if (!transfer) return;
        const cardRaw = transfer.getData(CARD_DRAG_MIME);
        const deckRaw = transfer.getData(DECK_DRAG_MIME);
        const targetID = isRootItem(item) ? null : item.id;
        const zone: DeckTreeDropZone = isRootItem(item) ? "inside" : zoneForEvent(event);
        const internalID = draggingID;
        clearDragOver();
        if (cardRaw) {
            if (targetID === null) return; // 卡片不能落到「全部卡组」
            event.preventDefault();
            onItemDrop?.({ kind: "card", targetID, item, zone: "inside", event });
            return;
        }
        if (deckRaw) {
            event.preventDefault();
            draggingID = "";
            dragForbiddenCache = null;
            if (internalID && onReorder) {
                onReorder({ id: internalID, targetID, zone }, event);
            } else {
                onItemDrop?.({ kind: "deck", targetID, item, zone, event });
            }
        }
    }

    function onRowKeydown(event: KeyboardEvent, item: DeckTreeListItem): void {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            selectItem(item);
        }
    }
</script>

<div
    {id}
    class="lv-deck-tree {klass}"
    class:lv-deck-tree--fill={fill}
    class:lv-deck-tree--sheet={mobileSheet}
    class:lv-deck-tree--loading={loading}
    {style}
    role={role}
    aria-label={ariaLabel || undefined}
    aria-busy={loading ? "true" : undefined}
    tabindex="-1"
    bind:this={treeEl}
    data-mobile-frontend={mobileFrontend ? "1" : undefined}
    data-mobile-sheet={mobileSheet ? "1" : undefined}
    onkeydown={onTreeKeydown}
>
    {#if showSearch}
        <div class="lv-deck-tree-search">
            <LvIcon name="search" size={13} />
            <input
                type="search"
                aria-label={searchLabel}
                placeholder={searchPlaceholder}
                value={searchQuery}
                oninput={onSearchInput}
                onkeydown={onSearchKeydown}
                spellcheck="false"
                autocomplete="off"
            />
            {#if searchQuery}
                <button
                    type="button"
                    class="lv-deck-tree-search-clear"
                    aria-label={clearSearchLabel}
                    title={clearSearchLabel}
                    onclick={clearSearch}
                ><LvIcon name="close" size={12} /></button>
            {/if}
        </div>
    {/if}

    {#if loading && items.length === 0}
        <div class="lv-deck-tree-skeleton" role="status" aria-label={loadingLabel}>
            {#each [1, 2, 3, 4] as row (row)}
                <span class="lv-deck-tree-skeleton-row"></span>
            {/each}
        </div>
    {:else if items.length === 0}
        <div class="lv-deck-tree-empty" role="status">
            {#if searchQuery}
                <span>{emptyText || "没有匹配的项"}</span>
                <button type="button" class="lv-deck-tree-link" onclick={clearSearch}>{clearSearchLabel}</button>
            {:else}
                <span>{emptyText}</span>
                {#if onEmptyAction && emptyActionLabel}
                    <button type="button" class="lv-deck-tree-link" onclick={() => onEmptyAction?.()}>{emptyActionLabel}</button>
                {/if}
            {/if}
        </div>
    {:else}
        {#each items as item (item.id)}
            {@const root = isRootItem(item)}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -- 行角色由 role/rowRole 受控传入（treeitem/listitem）+ roving tabindex -->
            <div
                class="lv-deck-tree-row {rowClass}"
                class:is-root={root}
                class:is-nested={item.depth > 0}
                class:is-selected={Boolean(item.selected)}
                class:is-checked={Boolean(item.checked)}
                class:is-disabled={Boolean(item.disabled)}
                class:is-drag-over={root ? dragOverRoot : dragOverID === item.id}
                class:is-copy={!root && dragOverID === item.id && dragCopy}
                class:is-drag-after={!root && dragOverID === item.id && dragDeckActive && dragZone === "after"}
                class:is-drag-before={!root && dragOverID === item.id && dragDeckActive && dragZone === "before"}
                class:is-drag-forbidden={!root && dragForbiddenID === item.id}
                role={effectiveRowRole}
                aria-level={isTreeRole ? item.depth + 1 : undefined}
                aria-selected={isTreeRole ? Boolean(item.selected) : undefined}
                aria-expanded={isTreeRole && item.hasChildren ? Boolean(item.expanded) : undefined}
                aria-disabled={item.disabled ? "true" : undefined}
                tabindex={item.id === currentFocusID ? 0 : -1}
                data-deck-tree-id={item.id}
                {...(rowDataAttrName ? { [rowDataAttrName]: item.id } : {})}
                data-depth={item.depth}
                draggable={draggable && !root && !item.disabled ? "true" : undefined}
                style={`--lv-deck-tree-indent:${item.depth * indentPx}px`}
                onclick={(event) => onRowClick(event, item)}
                onfocus={() => (focusedID = item.id)}
                onkeydown={(event) => onRowKeydown(event, item)}
                ondragstart={(event) => onRowDragStart(event, item)}
                ondragover={(event) => onRowDragOver(event, item)}
                ondragleave={(event) => onRowDragLeave(event, item)}
                ondrop={(event) => onRowDrop(event, item)}
                ondragend={endDrag}
            >
                <span class="lv-deck-tree-indent" aria-hidden="true"></span>
                {#if item.hasChildren}
                    <button
                        type="button"
                        class="lv-deck-tree-twisty {twistyClass}"
                        tabindex="-1"
                        aria-label={resolvedTwistyLabel(item)}
                        title={resolvedTwistyLabel(item)}
                        aria-expanded={isTreeRole ? undefined : Boolean(item.expanded)}
                        onclick={(event) => toggleExpand(event, item)}
                        onkeydown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                event.stopPropagation();
                                toggleExpand(event, item);
                            }
                        }}
                    >
                        <LvIcon name={item.expanded ? "chevron-down" : "chevron-right"} size={12} />
                    </button>
                {:else}
                    <span class="lv-deck-tree-twisty" aria-hidden="true"></span>
                {/if}
                {#if multiSelect}
                    <button
                        type="button"
                        class="lv-deck-tree-check"
                        role="checkbox"
                        aria-checked={Boolean(item.checked)}
                        aria-label={resolvedCheckLabel(item)}
                        tabindex="-1"
                        onclick={(event) => toggleCheck(event, item)}
                    >
                        {#if item.checked}<LvIcon name="check" size={11} />{/if}
                    </button>
                {/if}
                {#if indicator === "radio"}
                    <span class="lv-deck-tree-indicator is-radio" aria-hidden="true"></span>
                {:else if indicator === "check"}
                    <span class="lv-deck-tree-indicator is-check" aria-hidden="true">
                        {#if item.selected}<LvIcon name="check" size={11} />{/if}
                    </span>
                {/if}
                {#if rowContent}
                    {@render rowContent(item)}
                {:else}
                    {#if item.icon}<LvIcon name={item.icon} size={14} />{/if}
                    <span class="lv-deck-tree-name" title={item.title ?? item.name}>{item.name}</span>
                    {#if item.badge}
                        <span class="lv-deck-tree-badge">{item.badge}</span>
                    {/if}
                    {#if item.count !== undefined}
                        <span class="lv-deck-tree-count" class:is-pending={item.count === null}>{formatCount(item.count)}</span>
                    {/if}
                {/if}
                {#if rowActions}{@render rowActions(item)}{/if}
                {#if !root && dragOverID === item.id}
                    <span
                        class="lv-deck-tree-drop-mode"
                        class:is-copy={dragCopy}
                        class:is-after={dragDeckActive && dragZone === "after"}
                        class:is-before={dragDeckActive && dragZone === "before"}
                    >
                        {dragDeckActive
                            ? (dragZone === "after" ? badges.after : dragZone === "before" ? badges.before : badges.inside)
                            : (dragCopy ? badges.copy : badges.move)}
                    </span>
                {:else if !root && dragForbiddenID === item.id}
                    <span class="lv-deck-tree-drop-mode is-forbidden">{badges.forbidden}</span>
                {:else if root && dragOverRoot}
                    <span class="lv-deck-tree-drop-mode">{badges.root}</span>
                {/if}
            </div>
            {#if rowBelow}{@render rowBelow(item)}{/if}
        {/each}
    {/if}
</div>

<style>
    .lv-deck-tree {
        position: relative;
        display: flex;
        flex-direction: column;
        min-height: 0;
        box-sizing: border-box;
        max-height: var(--lv-deck-tree-max-height, none);
        overflow: auto;
        padding: var(--lv-deck-tree-padding, 4px);
        border: var(--lv-deck-tree-border, 0);
        border-radius: var(--lv-deck-tree-radius, 0);
        background: var(--lv-deck-tree-bg, transparent);
        color: var(--lv-color-text);
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--lv-color-text) 18%, transparent) transparent;
        overscroll-behavior: contain;

        &:focus-visible {
            outline: 2px solid var(--lv-color-brand);
            outline-offset: -2px;
        }
    }
    .lv-deck-tree--fill {
        flex: 1 1 auto;
        min-height: 0;
        max-height: 100%;
        overflow: auto;
    }

    .lv-deck-tree-search {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
        min-height: 34px;
        margin-bottom: var(--lv-sp-2, 8px);
        padding: 0 8px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-control, 6px);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);

        &:focus-within {
            border-color: var(--lv-color-brand);
            box-shadow: var(--lv-focus-ring);
        }

        input {
            flex: 1;
            min-width: 0;
            height: 30px;
            border: 0;
            outline: 0;
            background: transparent;
            color: var(--lv-color-text);
            font-size: var(--lv-type-control-size, 13px);
        }
    }
    .lv-deck-tree-search-clear {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: var(--lv-r-s, 4px);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;

        &:hover {
            background: var(--lv-primary-softer);
            color: var(--lv-color-text);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    .lv-deck-tree-row {
        display: flex;
        flex-wrap: var(--lv-deck-tree-row-wrap, nowrap);
        align-items: center;
        position: relative;
        gap: 5px;
        box-sizing: border-box;
        min-height: var(--lv-deck-tree-row-min-height, 32px);
        padding: 0 var(--lv-deck-tree-row-padding-right, 6px) 0 calc(var(--lv-deck-tree-row-padding-left, 6px) + var(--lv-deck-tree-indent, 0px));
        border-radius: var(--lv-r-tag, 4px);
        color: var(--lv-color-text);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: background var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

        &:hover {
            background: var(--lv-deck-tree-row-hover-bg, color-mix(in srgb, var(--lv-color-text) 6%, transparent));
        }
        &:focus-visible {
            outline: 2px solid var(--lv-color-brand);
            outline-offset: -2px;
        }
    }
    .lv-deck-tree-row.is-nested {
        background-image: var(--lv-deck-tree-guide-lines, none);
        background-position: 8px 0;
    }
    .lv-deck-tree-row.is-selected {
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        box-shadow: inset 2px 0 0 var(--lv-color-brand);
        font-weight: var(--lv-fw-semibold, 600);
    }
    .lv-deck-tree-row.is-root {
        font-weight: var(--lv-fw-heading, 600);
    }
    .lv-deck-tree-row.is-disabled {
        opacity: 0.55;
        cursor: not-allowed;
    }
    .lv-deck-tree-row.is-drag-over {
        background: color-mix(in srgb, var(--lv-color-brand) 14%, transparent);
        box-shadow: inset 0 0 0 2px var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-drag-over.is-copy {
        background: color-mix(in srgb, var(--lv-color-brand) 20%, transparent);
    }
    /* 卡组拖到行底部 1/3：保留轻高亮，同时用插入线明确「移到该分组之后」。 */
    .lv-deck-tree-row.is-drag-after {
        background: color-mix(in srgb, var(--lv-color-brand) 8%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lv-color-brand) 45%, transparent),
            inset 0 -3px 0 var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-drag-after::after {
        content: "";
        position: absolute;
        left: var(--lv-deck-tree-indent, 0);
        right: 8px;
        bottom: -2px;
        height: 3px;
        border-radius: var(--lv-r-pill, 999px);
        background: var(--lv-color-brand);
        pointer-events: none;
    }
    .lv-deck-tree-row.is-drag-before {
        background: color-mix(in srgb, var(--lv-color-brand) 8%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lv-color-brand) 45%, transparent),
            inset 0 3px 0 var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-drag-forbidden {
        background: color-mix(in srgb, var(--lv-color-danger) 12%, transparent);
        box-shadow: inset 0 0 0 2px var(--lv-color-danger);
        cursor: not-allowed;
    }
    .lv-deck-tree-row[draggable="true"] {
        cursor: grab;

        &:active {
            cursor: grabbing;
        }
    }

    .lv-deck-tree-indent {
        display: inline-block;
        flex: 0 0 auto;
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

        &:hover {
            background: color-mix(in srgb, var(--lv-color-text) 8%, transparent);
            color: var(--lv-color-text);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-deck-tree-check {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        width: 18px;
        height: 18px;
        box-sizing: border-box;
        padding: 0;
        border: 1.5px solid var(--lv-border-strong);
        border-radius: var(--lv-r-s, 4px);
        background: var(--lv-color-surface);
        color: var(--lv-color-brand);
        cursor: pointer;

        &[aria-checked="true"] {
            border-color: var(--lv-color-brand);
            background: var(--lv-primary-soft);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-deck-tree-indicator {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        color: var(--lv-color-brand);
    }
    .lv-deck-tree-indicator.is-radio {
        position: relative;
        width: 14px;
        height: 14px;
        border: 1.5px solid var(--lv-border-strong);
        border-radius: 50%;
        box-sizing: border-box;
    }
    .lv-deck-tree-row.is-selected .lv-deck-tree-indicator.is-radio {
        border-color: var(--lv-color-brand);
    }
    .lv-deck-tree-row.is-selected .lv-deck-tree-indicator.is-radio::after {
        content: "";
        position: absolute;
        inset: 2.5px;
        border-radius: 50%;
        background: var(--lv-color-brand);
    }
    .lv-deck-tree-indicator.is-check {
        width: 14px;
        min-height: 14px;
    }
    .lv-deck-tree-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--lv-type-body-size, 13px);
    }
    .lv-deck-tree-badge {
        flex: 0 0 auto;
        padding: 0 6px;
        border-radius: var(--lv-r-pill, 999px);
        background: var(--lv-primary-softer, color-mix(in srgb, var(--lv-color-brand) 10%, transparent));
        color: var(--lv-color-brand);
        font-size: 12px;
        font-weight: var(--lv-fw-heading, 600);
        line-height: 18px;
        white-space: nowrap;
    }
    .lv-deck-tree-count {
        flex: 0 0 auto;
        min-width: 20px;
        text-align: right;
        font-size: 12px;
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-deck-tree-count.is-pending {
        opacity: 0.65;
    }
    .lv-deck-tree-row.is-selected .lv-deck-tree-count {
        color: var(--lv-color-brand);
    }
    .lv-deck-tree-drop-mode {
        flex: 0 0 auto;
        padding: 0 6px;
        height: 18px;
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 45%, transparent);
        border-radius: var(--lv-r-pill, 999px);
        background: color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
        color: var(--lv-color-brand);
        font-size: 12px;
        line-height: 16px;
        white-space: nowrap;
    }
    .lv-deck-tree-drop-mode.is-copy,
    .lv-deck-tree-drop-mode.is-after,
    .lv-deck-tree-drop-mode.is-before {
        background: color-mix(in srgb, var(--lv-color-brand) 18%, transparent);
        font-weight: var(--lv-fw-heading, 600);
    }
    .lv-deck-tree-drop-mode.is-forbidden {
        border-color: color-mix(in srgb, var(--lv-color-danger) 50%, transparent);
        background: color-mix(in srgb, var(--lv-color-danger) 12%, transparent);
        color: var(--lv-color-danger);
    }

    .lv-deck-tree-skeleton {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 6px var(--lv-sp-3, 12px);
    }
    .lv-deck-tree-skeleton-row {
        display: block;
        height: 28px;
        border-radius: var(--lv-r-tag, 4px);
        background: linear-gradient(
            90deg,
            var(--lv-color-surface-subtle, var(--b3-theme-surface-light, #f5f5f5)) 25%,
            color-mix(in srgb, var(--lv-color-text) 7%, transparent) 37%,
            var(--lv-color-surface-subtle, var(--b3-theme-surface-light, #f5f5f5)) 63%
        );
        background-size: 400% 100%;
        animation: lv-deck-tree-shimmer 1.4s ease infinite;
    }
    .lv-deck-tree-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: var(--lv-sp-4, 16px) var(--lv-sp-3, 12px);
        color: var(--lv-color-text-muted);
        text-align: center;
        font-size: 12px;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-deck-tree-link {
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--lv-color-brand);
        font-size: 12px;
        text-decoration: underline;
        text-underline-offset: 2px;
        cursor: pointer;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    /* 390×844 移动端：44px 触控热区；sheet 表现加安全区与滚动上限。 */
    @media (max-width: 768px) {
        .lv-deck-tree-row {
            min-height: var(--lv-deck-tree-row-min-height-mobile, 44px);
        }
        .lv-deck-tree-twisty {
            flex-basis: 44px;
            width: 44px;
            height: 44px;
        }
        .lv-deck-tree-check {
            width: 44px;
            height: 44px;
            border: 0;
            background: transparent;
        }
        .lv-deck-tree-search {
            min-height: 44px;
        }
        .lv-deck-tree-search-clear {
            width: 32px;
            height: 32px;
        }
    }
    @media (max-width: 390px) {
        .lv-deck-tree {
            max-height: var(--lv-deck-tree-max-height-mobile, var(--lv-deck-tree-max-height, none));
        }
    }
    .lv-deck-tree--sheet {
        max-height: var(--lv-deck-tree-max-height-sheet, min(74dvh, 640px));
        padding-bottom: max(var(--lv-sp-2, 8px), env(safe-area-inset-bottom));
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-deck-tree-skeleton-row {
            animation: none;
        }
        .lv-deck-tree-row {
            transition: none;
        }
    }
</style>
