<script module lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
  import { resolvePortalRoot } from "@/libs/core/lv-window-bus";
    let pickerUID = 0;
</script>

<script lang="ts">
    import { onMount, tick } from "svelte";
    import type { RiffDeck } from "@/api/riff";
    import { buildDeckTree, type DeckOrderMap, type DeckParentMap, type DeckTreeNode } from "@/core/deck-tree";
    import { lvSurfaceStack } from "@/libs/notice";
    import { nextSurfacePriority } from "@/libs/focus-trap";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreeList, { type DeckTreeListItem } from "./kit/DeckTreeList.svelte";

    /**
     * 卡组树选择器（WAI-ARIA Tree View）。
     *
     * - 桌面：锚定在触发器下方的弹层；空间不足时向上展开。
     * - ≤780px：固定底部 sheet（含遮罩、安全区），不写死宽度。
     * - 只读 `deckParentMap/deckOrderMap` 展示层级；不写任何卡组数据。
     */
    let {
        decks,
        value = "",
        onSelect,
        deckParentMap,
        deckOrderMap,
        i18n,
        disabled = false,
        ariaLabel = "",
        placeholder = "",
        testid = "lv-deck-tree-picker",
        /** 外部锚点元素：遮挡制卡等「无自带触发器」的入口用它定位弹层（优先于内部触发按钮）。 */
        anchorEl = null,
        /** 虚拟锚点矩形（小锚点优先于整块元素）：遮挡入口用块图标附近的 24~28px 小 rect，避免翻上出屏。 */
        anchorRect = null,
        /** 只渲染弹层（供 shell 以浮层方式挂载）：隐藏触发按钮、挂载即展开、无触发焦点回填。 */
        panelOnly = false,
        /** 挂载即展开（panelOnly 场景配合 anchorEl 使用）。 */
        initialOpen = false,
        /** 关闭（选中/点外部/Esc）时回调，供浮层宿主卸载组件。 */
        onClose,
        /** 打开弹层时回调：宿主可在此刷新卡组快照（新建卡组后仍显示旧列表）。 */
        onOpen,
        /** 行内状态徽标（如「已在组」），按卡组 ID 读取；不传则不渲染。 */
        deckBadges,
    }: {
        decks: RiffDeck[];
        value?: string;
        onSelect?: (deckID: string, deckName: string) => void;
        deckParentMap?: DeckParentMap;
        deckOrderMap?: DeckOrderMap;
        i18n?: any;
        disabled?: boolean;
        ariaLabel?: string;
        placeholder?: string;
        testid?: string;
        anchorEl?: HTMLElement | null;
        anchorRect?: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null;
        panelOnly?: boolean;
        initialOpen?: boolean;
        onClose?: () => void;
        onOpen?: () => void;
        deckBadges?: Record<string, string>;
    } = $props();

    interface DeckRow {
        id: string;
        node: DeckTreeNode<RiffDeck>;
        depth: number;
        hasChildren: boolean;
        expanded: boolean;
    }

    const panelId = `lv-dtp-panel-${++pickerUID}`;
    const treeId = `${panelId}-tree`;

    const tree = $derived(buildDeckTree(decks, deckParentMap, deckOrderMap));
    const selectedNode = $derived(tree.byID.get(value) ?? null);
    const breadcrumb = $derived.by(() => {
        if (!selectedNode || selectedNode.path.length <= 1) return "";
        return selectedNode.path
            .slice(0, -1)
            .map(id => tree.byID.get(id)?.deck.name ?? "")
            .filter(Boolean)
            .join(" / ");
    });

    const labels = $derived({
        treeLabel: i18n?.deckTree?.treeLabel ?? ariaLabel ?? "卡组树",
        filterLabel: i18n?.deckTree?.filterLabel ?? "筛选卡组",
        filterPlaceholder: i18n?.deckTree?.filterPlaceholder ?? "筛选卡组…",
        clearFilter: i18n?.deckTree?.clearFilter ?? "清空筛选",
        noMatch: i18n?.deckTree?.noMatch ?? "没有匹配的卡组",
        noDecks: i18n?.deckTree?.noDecks ?? "当前还没有卡组",
        expand: i18n?.deckTree?.expand ?? "展开",
        collapse: i18n?.deckTree?.collapse ?? "折叠",
        selectDeck: ariaLabel || (i18n?.deckPickerTitle ?? "选择卡组"),
        close: i18n?.deckTree?.close ?? "关闭",
    });

    let open = $state(false);
    let query = $state("");
    let expandedIDs = $state<Set<string>>(new Set());
    let panelAbove = $state(false);
    let panelStyle = $state("");
    /** 弹层/遮罩层级：必须写进 panelStyle（style 属性整体由 Svelte 接管，直接改 node.style 会被覆盖） */
    let panelZ = $state(0);
    let scrimZ = $state(0);
    /** 树弹层打开时压入 lvSurfaceStack，Esc 先由栈顶消费，避免连带关闭外层 dialog。 */
    let surfacePop: (() => void) | null = null;
    let triggerEl = $state<HTMLButtonElement | null>(null);
    let panelEl = $state<HTMLElement | null>(null);
    let scrimEl = $state<HTMLElement | null>(null);
    /** 弹层/遮罩的 body 级 portal 宿主：祖先若有 transform，fixed 会被当成相对祖先定位（实测偏移 411/431px）。 */
    let portalEl: HTMLElement | null = null;
    let treeListEl = $state<{ focusItem: (id: string) => Promise<void>; focusCurrent: () => Promise<void> } | null>(null);
    /** ≤780px 走底部 sheet：与面板 CSS 断点一致，供树引擎切换 44px/安全区表现。 */
    const SHEET_MEDIA_QUERY = "(max-width: 780px)";
    let sheetMode = $state(false);
    onMount(() => {
        const win = typeof window !== "undefined" ? window : undefined;
        if (!win || typeof win.matchMedia !== "function") return;
        const mql = win.matchMedia(SHEET_MEDIA_QUERY);
        const sync = () => (sheetMode = Boolean(mql.matches));
        sync();
        if (typeof mql.addEventListener === "function") {
            mql.addEventListener("change", sync);
            return () => mql.removeEventListener("change", sync);
        }
        // 旧宿主：addListener 回退，保持与既有移动端断点判定一致
        (mql as MediaQueryList & { addListener?: (cb: () => void) => void }).addListener?.(sync);
        return () => (mql as MediaQueryList & { removeListener?: (cb: () => void) => void }).removeListener?.(sync);
    });

    const rows = $derived.by((): DeckRow[] => {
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

    function toggleRow(deckID: string): void {
        const next = new Set(expandedIDs);
        if (next.has(deckID)) next.delete(deckID);
        else next.add(deckID);
        expandedIDs = next;
    }

    /** 引擎消费的扁平行：数据/展开态仍由本选择器持有。 */
    const items = $derived<DeckTreeListItem[]>(rows.map(row => ({
        id: row.id,
        name: row.node.deck.name,
        depth: row.depth,
        count: row.node.deck.size ?? 0,
        kind: "deck",
        hasChildren: row.hasChildren,
        expanded: row.expanded,
        selected: value === row.id,
        badge: deckBadges?.[row.id],
    })));
    const VIEWPORT_GUTTER = 8;

    /**
     * 弹层定位 + 视口夹边。
     *
     * 真机 P1-B：遮挡入口若用 608px 高图片块当锚点，翻上方会算出 y=−232（大半出屏）。
     * 所以上下两个分支都按面板实测高度把 top 夹在 [gutter, innerHeight − panelH − gutter]，
     * 锚点自身也先夹进视口（块可能被滚动到屏幕外）。
     */
    function positionPanel(): void {
        const rawRect = anchorRect ?? (anchorEl ?? triggerEl)?.getBoundingClientRect();
        const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
        const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
        if (!rawRect || viewportWidth <= 0 || viewportHeight <= 0) return;
        const gutter = VIEWPORT_GUTTER;

        const width = Math.min(
            Math.max(rawRect.width, 280),
            Math.min(420, Math.max(240, viewportWidth - gutter * 2)),
        );
        const left = Math.min(Math.max(gutter, rawRect.left), Math.max(gutter, viewportWidth - width - gutter));

        const measured = panelEl?.getBoundingClientRect().height || 0;
        const panelHeight = Math.min(
            Math.max(measured, 240),
            Math.max(200, viewportHeight - gutter * 2),
        );

        const anchorTop = Math.min(Math.max(rawRect.top, gutter), Math.max(gutter, viewportHeight - gutter));
        const anchorBottom = Math.min(Math.max(rawRect.bottom, anchorTop), viewportHeight - gutter);
        const spaceBelow = viewportHeight - anchorBottom;
        const spaceAbove = anchorTop;
        // 下方放不下且上方更宽裕时才上翻（且必须真的放得下）
        panelAbove = spaceBelow < panelHeight + 4 && spaceAbove > spaceBelow;
        if (panelAbove) {
            // --lv-dtp-bottom = 面板底边距视口底；面板顶 = vh − bottom − panelH ≥ gutter
            const bottom = Math.min(
                viewportHeight - anchorTop + 4,
                viewportHeight - gutter - panelHeight,
            );
            panelStyle = `--lv-dtp-left:${left}px;--lv-dtp-width:${width}px;--lv-dtp-bottom:${Math.max(gutter, bottom)}px;z-index:${panelZ};`;
        } else {
            const top = Math.min(
                anchorBottom + 4,
                Math.max(gutter, viewportHeight - gutter - panelHeight),
            );
            panelStyle = `--lv-dtp-left:${left}px;--lv-dtp-width:${width}px;--lv-dtp-top:${Math.max(gutter, top)}px;z-index:${panelZ};`;
        }
    }
    async function openPanel(): Promise<void> {
        if (disabled || open) return;
        open = true;
        query = "";
        // 必须先于外层 dialog 的焦点陷阱接管 Esc：lvSurfaceStack 按优先级只关最上层。
        surfacePop?.();
        surfacePop = lvSurfaceStack.push({
            id: `${panelId}-surface`,
            type: "menu",
            priority: nextSurfacePriority(),
            dismiss: () => {
                if (!open) return false;
                closePanel(true);
                return true;
            },
        });
        try {
            onOpen?.();
        } catch {
            // 宿主刷新失败不应阻断打开：继续用当前快照展示。
        }
        const start = value || tree.order[0]?.id || "";
        expandPath(start);
        await tick();
        positionPanel();
        // 焦点落回当前选中行；没有选中时由引擎聚焦第一行。
        if (start) await treeListEl?.focusItem(start);
        else await treeListEl?.focusCurrent();
    }

    function closePanel(refocus: boolean): void {
        if (!open) return;
        surfacePop?.();
        surfacePop = null;
        open = false;
        query = "";
        onClose?.();
        if (refocus && !panelOnly) void tick().then(() => triggerEl?.focus());
    }

    function toggleOpen(): void {
        if (disabled) return;
        if (open) closePanel(false);
        else void openPanel();
    }

    function choose(deckID: string): void {
        const name = tree.byID.get(deckID)?.deck.name ?? "";
        onSelect?.(deckID, name);
        closePanel(true);
    }

    function onSearchKeydown(event: KeyboardEvent): void {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            const first = rows[0];
            if (first) choose(first.id);
        } else if (event.key === "ArrowDown") {
            event.preventDefault();
            const first = rows[0];
            if (first) void treeListEl?.focusItem(first.id);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closePanel(true);
        }
    }

    function onPanelKeydown(event: KeyboardEvent): void {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        closePanel(true);
    }

    function onTriggerKeydown(event: KeyboardEvent): void {
        if (isImeComposing(event)) return;
        if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            closePanel(true);
        } else if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            void openPanel();
        }
    }

    function onPanelFocusOut(event: FocusEvent): void {
        const next = event.relatedTarget as Node | null;
        // 触控点击产生的 relatedTarget 可能为 null；交给 pointerdown 外部关闭。
        if (!next) return;
        if (panelEl?.contains(next) || triggerEl?.contains(next)) return;
        closePanel(false);
    }

    function onWindowPointerDown(event: PointerEvent): void {
        if (!open) return;
        const target = event.target as Node | null;
        if (!target) return;
        if (panelEl?.contains(target) || triggerEl?.contains(target)) return;
        closePanel(false);
    }

    function onWindowResize(): void {
        if (open) positionPanel();
    }

    function onWindowScroll(): void {
        if (open) positionPanel();
    }

    /** 搜索输入只更新受控词（过滤由 rows 派生）；引擎自行收敛失焦的行。 */
    function onQueryInput(): void {
        void tick();
    }

    /**
     * 计算弹层应有的层级基准（遮罩用它，弹层用 +1）。
     *
     * 真机 P1-A：portal 到 body 后，组件 CSS 的 z-index:60（以及 window.siyuan.zIndex+11 得到的
     * 23/60）远低于 `.b3-dialog` 的 computed 1100，弹层整体被弹窗盖住、elementFromPoint 命中的
     * 是弹窗里的 textarea。所以这里读**所在弹窗容器**的实测 z-index，与 siyuan 计数器取 max 后再 +1。
     */
    function resolveHostZIndex(base: Element | null): number {
        const ownerDoc = base?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
        const ownerWin = ownerDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
        const siyuanZ = Number((ownerWin as unknown as { siyuan?: { zIndex?: number } })?.siyuan?.zIndex ?? 0);
        let maxZ = Number.isFinite(siyuanZ) && siyuanZ > 0 ? siyuanZ : 0;
        let cur: Element | null = base;
        while (cur && cur !== ownerDoc?.body) {
            const raw = getComputedStyle(cur).zIndex;
            const parsed = Number.parseInt(raw, 10);
            if (Number.isFinite(parsed) && parsed > maxZ) maxZ = parsed;
            cur = cur.parentElement;
        }
        // 兜底：所在弹窗可能不在 anchor 祖先链上（例如 shell 直接把浮层挂到 body），
        // 此时按当前文档上所有已打开的弹窗/菜单实测层级再兜一次。
        if (ownerDoc) {
            const contenders = ownerDoc.querySelectorAll<HTMLElement>(".b3-dialog, .b3-dialog__container, .b3-menu");
            contenders.forEach(node => {
                const parsed = Number.parseInt(getComputedStyle(node).zIndex, 10);
                if (Number.isFinite(parsed) && parsed > maxZ) maxZ = parsed;
            });
        }
        return Math.max(maxZ + 10, 60);
    }

    function ensurePortal(anchor?: HTMLElement | null): HTMLElement | null {
        if (typeof document === "undefined") return null;
        const targetHost = resolvePortalRoot(anchor);
        const ownerDoc = targetHost.ownerDocument ?? document;
        if (!portalEl || !portalEl.isConnected || portalEl.parentElement !== targetHost) {
            portalEl?.remove();
            portalEl = ownerDoc.createElement("div");
            portalEl.className = "lv-dtp-portal";
            targetHost.append(portalEl);
        }
        return portalEl;
    }

    /**
     * 打开后把弹层与遮罩搬到 ownerDocument.body 级 portal。
     * 原因（真机实测）：快速弹窗/超级块/挖空弹窗的祖先 `.b3-dialog__container` 带 transform，
     * 使 `position:fixed` 退化为相对该容器定位，实测偏移 dx+411~431 / dy+45~303。
     */
    $effect(() => {
        if (!open || !panelEl) return;
        const host = ensurePortal(anchorEl ?? triggerEl ?? panelEl);
        if (!host) return;
        // 必须在搬迁前量层级：搬迁后祖先链只剩 body，量不到所在弹窗
        const hostZ = resolveHostZIndex(anchorEl ?? triggerEl);
        if (scrimEl && scrimEl.parentElement !== host) host.append(scrimEl);
        if (panelEl.parentElement !== host) host.append(panelEl);
        panelZ = hostZ + 1;
        scrimZ = hostZ;
        positionPanel();
    });

    $effect(() => () => {
        surfacePop?.();
        surfacePop = null;
        portalEl?.remove();
        portalEl = null;
    });

    // 浮层宿主（panelOnly）：挂载即展开，锚点由 anchorEl 提供
    onMount(() => {
        if (initialOpen) void openPanel();
    });
</script>

<svelte:window
    onpointerdown={onWindowPointerDown}
    onresize={onWindowResize}
    onscroll={onWindowScroll}
/>

<button
    type="button"
    class="lv-dtp-trigger"
    class:lv-dtp-trigger--open={open}
    class:lv-dtp-trigger--hidden={panelOnly}
    bind:this={triggerEl}
    role="combobox"
    aria-haspopup="tree"
    aria-expanded={open}
    aria-controls={treeId}
    aria-label={labels.selectDeck}
    data-deck-id={value}
    data-testid={testid}
    {disabled}
    onclick={toggleOpen}
    onkeydown={onTriggerKeydown}
>
    <span class="lv-dtp-trigger-main">
        {#if selectedNode}
            <span class="lv-dtp-trigger-name" title={selectedNode.deck.name}>{selectedNode.deck.name}</span>
            {#if breadcrumb}
                <span class="lv-dtp-trigger-path" title={breadcrumb}>{breadcrumb}</span>
            {/if}
        {:else}
            <span class="lv-dtp-trigger-placeholder">{placeholder || labels.selectDeck}</span>
        {/if}
    </span>
    <span class="lv-dtp-trigger-caret" aria-hidden="true">
        <LvIcon name="chevron-down" size={12} />
    </span>
</button>

{#if open}
    <button
        type="button"
        class="lv-dtp-scrim"
        tabindex="-1"
        bind:this={scrimEl}
        style={`z-index:${scrimZ};`}
        aria-label={labels.close}
        onclick={() => closePanel(false)}
    ></button>
    <div
        class="lv-dtp-panel"
        class:lv-dtp-panel--above={panelAbove}
        id={panelId}
        bind:this={panelEl}
        role="dialog"
        aria-modal="false"
        aria-label={labels.selectDeck}
        tabindex="-1"
        style={panelStyle}
        onkeydown={onPanelKeydown}
        onfocusout={onPanelFocusOut}
    >
        <div class="lv-dtp-sheet-handle" aria-hidden="true"></div>
        <div class="lv-dtp-search">
            <LvIcon name="search" size={13} />
            <input
                type="search"
                aria-label={labels.filterLabel}
                placeholder={labels.filterPlaceholder}
                bind:value={query}
                oninput={onQueryInput}
                onkeydown={onSearchKeydown}
                spellcheck="false"
                autocomplete="off"
            />
            {#if query}
                <button
                    type="button"
                    class="lv-dtp-icon-btn"
                    aria-label={labels.clearFilter}
                    title={labels.clearFilter}
                    onclick={() => { query = ""; onQueryInput(); }}
                ><LvIcon name="close" size={12} /></button>
            {/if}
            <button
                type="button"
                class="lv-dtp-icon-btn lv-dtp-close"
                aria-label={labels.close}
                title={labels.close}
                onclick={() => closePanel(false)}
            ><LvIcon name="close" size={12} /></button>
        </div>
        {#if decks.length === 0}
            <div class="lv-dtp-empty">{labels.noDecks}</div>
        {:else if rows.length === 0}
            <div class="lv-dtp-empty">
                <span>{labels.noMatch}</span>
                <button type="button" class="lv-dtp-link" onclick={() => { query = ""; onQueryInput(); }}>{labels.clearFilter}</button>
            </div>
        {:else}
            <DeckTreeList
                class="lv-dtp-tree"
                id={treeId}
                style="padding: 4px; border-radius: var(--lv-r-s); --lv-deck-tree-row-min-height: 34px"
                ariaLabel={labels.treeLabel}
                items={items}
                fill
                mobileSheet={sheetMode}
                indicator="check"
                rowDataAttrName="data-dtp-row"
                expandLabel={labels.expand}
                collapseLabel={labels.collapse}
                onSelect={(item) => choose(item.id)}
                onToggleExpand={(item) => toggleRow(item.id)}
                onEscape={() => closePanel(true)}
                bind:this={treeListEl}
            />
        {/if}
    </div>
{/if}

<style>
    /* 浮层宿主挂载时隐藏触发器：只保留弹层（triggerEl 仍存在，用于定位回退与焦点基准） */
    .lv-dtp-trigger--hidden { display: none; }

    .lv-dtp-trigger {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
        min-height: 34px;
        padding: 4px 10px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-control);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        font-size: var(--lv-type-control-size);
        text-align: start;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease);

        &:hover:not(:disabled) { border-color: var(--lv-primary-border); }
        &:focus-visible {
            outline: none;
            border-color: var(--lv-color-brand);
            box-shadow: var(--lv-focus-ring);
        }
        &:disabled { opacity: 0.55; cursor: not-allowed; }
    }
    .lv-dtp-trigger--open {
        border-color: var(--lv-color-brand);
        box-shadow: var(--lv-focus-ring);
    }
    .lv-dtp-trigger-main {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-width: 0;
        line-height: var(--lv-lh-control, 1.35);
    }
    .lv-dtp-trigger-name,
    .lv-dtp-trigger-placeholder {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-dtp-trigger-placeholder { color: var(--lv-color-text-muted); }
    .lv-dtp-trigger-path {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--lv-color-text-muted);
        font-size: 12px;
    }
    .lv-dtp-trigger-caret {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--lv-color-text-muted);
        transition: transform var(--lv-dur-1) var(--lv-ease);
    }
    .lv-dtp-trigger--open .lv-dtp-trigger-caret { transform: rotate(180deg); }

    .lv-dtp-scrim { display: none; }

    .lv-dtp-panel {
        position: fixed;
        z-index: 60;
        box-sizing: border-box;
        top: var(--lv-dtp-top, 0);
        left: var(--lv-dtp-left, 0);
        width: var(--lv-dtp-width, 18rem);
        max-width: calc(100vw - 24px);
        max-height: min(62vh, 440px);
        max-height: min(62dvh, 440px);
        display: flex;
        flex-direction: column;
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        box-shadow: 0 12px 32px -8px color-mix(in srgb, black 24%, transparent), 0 2px 8px color-mix(in srgb, black 8%, transparent);
        animation: lvDtpPop 0.14s var(--lv-ease, ease) both;
    }
    .lv-dtp-panel--above {
        top: auto;
        bottom: var(--lv-dtp-bottom, 8px);
    }
    .lv-dtp-sheet-handle { display: none; }
    .lv-dtp-search {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
        min-height: 34px;
        padding: 0 8px;
        margin-bottom: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-control);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);

        input {
            flex: 1;
            min-width: 0;
            height: 30px;
            border: 0;
            outline: 0;
            background: transparent;
            color: var(--lv-color-text);
            font-size: var(--lv-type-control-size);
        }
        &:focus-within {
            border-color: var(--lv-color-brand);
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-dtp-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        flex: 0 0 auto;
        padding: 0;
        border: 0;
        border-radius: var(--lv-r-s);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;

        &:hover { background: var(--lv-primary-softer); color: var(--lv-color-text); }
        &:focus-visible { outline: none; box-shadow: var(--lv-focus-ring); }
    }
    .lv-dtp-close { display: none; }
    .lv-dtp-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: var(--lv-sp-4);
        color: var(--lv-color-text-muted);
        font-size: 12px;
        text-align: center;
    }
    .lv-dtp-link {
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--lv-color-brand);
        font-size: 12px;
        cursor: pointer;
    }
    @keyframes lvDtpPop {
        from { opacity: 0; transform: translateY(-3px); }
        to { opacity: 1; transform: translateY(0); }
    }
    @media (max-width: 780px) {
        .lv-dtp-scrim {
            display: block;
            position: fixed;
            inset: 0;
            z-index: 59;
            background: color-mix(in srgb, black 34%, transparent);
        }
        .lv-dtp-panel,
        .lv-dtp-panel--above {
            top: auto;
            left: 0;
            right: 0;
            bottom: 0;
            width: 100%;
            max-width: none;
            max-height: min(74dvh, 640px);
            padding: var(--lv-sp-2) var(--lv-sp-3) max(var(--lv-sp-3), env(safe-area-inset-bottom));
            border-radius: var(--lv-r-l, 14px) var(--lv-r-l, 14px) 0 0;
            border-bottom: 0;
            animation: lvDtpSheetUp 0.2s var(--lv-ease, ease) both;
        }
        .lv-dtp-sheet-handle {
            display: block;
            width: 40px;
            height: 4px;
            flex: 0 0 auto;
            margin: 2px auto var(--lv-sp-2);
            border-radius: var(--lv-r-pill);
            background: color-mix(in srgb, var(--lv-color-text) 20%, transparent);
        }
        .lv-dtp-close { display: inline-flex; }
        .lv-dtp-search {
            min-height: 44px;
            padding: 0 6px;
        }
        .lv-dtp-search input { height: 40px; }
        .lv-dtp-icon-btn {
            width: 44px;
            height: 44px;
        }
        .lv-dtp-trigger { min-height: 44px; }
    }
    @keyframes lvDtpSheetUp {
        from { transform: translateY(14px); opacity: 0.6; }
        to { transform: translateY(0); opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-dtp-panel,
        .lv-dtp-panel--above { animation: none; }
        .lv-dtp-trigger-caret { transition: none; }
    }
</style>
