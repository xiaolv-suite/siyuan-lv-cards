<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
  import { resolvePortalRoot } from "@/libs/core/lv-window-bus";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onMount } from "svelte";
    import { showMessage, lvSurfaceStack } from "@/libs/notice";
    import {
        getRiffDecks,
        createRiffDeck,
        renameRiffDeck,
        removeRiffDeck,
        getRiffCards,
        addRiffCards,
        type RiffDeck,
    } from "@/api/riff";
    import {
        listDecksDualTrack,
        queryCardsDualTrack,
        summarizeV2OverviewDualTrack,
        hasV2TransportAvailable,
        fetchV2CardBlockIDs,
        createReviewSetOrRiffDeck,
        renameReviewSetOrRiffDeck,
        removeReviewSetOrRiffDeck,
        getV2MigrationNotice,
        setV2ReviewSetMembershipsSafe,
    } from "@/api/v2-adapter";
    import { type FlashcardV2State } from "@/api/v2-contract";
    import { isBlockFlashcardExcluded } from "@/core/block-attributes";
    import { sqlQuery } from "@/api/siyuan";
    import * as dueSharedApi from "@/api/due-shared";
    import { dueCache } from "@/api/due-shared";
    import { lvConfirm } from "./kit/lvConfirm";
    import {
        discoverLegacyDecks,
        syncDiscoveredDeckToRiff,
        mergeRiffDecks,
        mergeV2ReviewSets,
        findEmptyDecks,
        loadPinnedDeckIds,
        togglePinnedDeckId,
        sortDecksWithPins,
        compareDecksBySortMode,
        getDeckEcosystemBadge,
        type DeckSortMode,
        type DiscoveredLegacyDeck,
        type RawScannedBlock,
    } from "@/core/deck-management";
    import { buildDeckDashboard, type DeckDashboardRow, type DeckDashDue } from "@/core/deck-dashboard";
    import {
        buildDeckTree,
        buildDeckTreeCardCounts,
        getDeckBreadcrumb,
        getDeckSubtreeIDs,
        normalizeDeckOrderMap,
        normalizeDeckParentMap,
        pruneDeckParentMap,
        replayDeckMoveOnLatest,
        type DeckCardMembership,
        type DeckOrderMap,
        type DeckParentMap,
        type DeckTreeNode,
    } from "@/core/deck-tree";
    import { deckCardRowsFromRiffBlocks, exportLvCardsDeckPackage, LvCardsExportError } from "@/core/lvcards-export";
    import { emitDeckListChanged } from "@/core/deck-list-events";
    import { downloadFile } from "@/core/data-transfer";
    import { localDate } from "@/core/revlog";
    import { friendlyError } from "@/api/errors";
    import { getBridgeSafely, openExamModuleSafely } from "@/libs/ecosystem-bridge-kit";
    import LvIcon from "./kit/LvIcon.svelte";
    import DeckTreeList, { type DeckTreeListItem } from "./kit/DeckTreeList.svelte";

    interface Props {
        i18n: any;
        openReviewScope?: (scope: string, cram?: boolean) => void;
        openManagerDeck?: (deckID: string, deckName: string) => void;
        getRevlog?: () => any;
        openQuickCard?: () => void;
        getV2State?: () => FlashcardV2State | null;
        /** 3.9 V2 卡源块 ID 集合：存量扫描时排除已入 V2 的卡，避免误报孤儿卡。 */
        getV2SourceBlockIDs?: () => ReadonlySet<string> | undefined;
        /** 卡组树父子映射；未提供时本页只做临时分组。 */
        deckParentMap?: DeckParentMap;
        /** 卡组树同级排序；未提供时按卡组列表顺序。 */
        deckOrderMap?: DeckOrderMap;
        /** 保存前读取宿主最新层级，避免跨窗口用挂载快照覆盖。 */
        getDeckTreeLayout?: () => { parentMap: DeckParentMap; orderMap: DeckOrderMap };
        /** 保存前读取磁盘最新层级；失败时回退到 getDeckTreeLayout。 */
        readLatestDeckTreeLayout?: () => Promise<{ parentMap: DeckParentMap; orderMap: DeckOrderMap }>;
        /** 持久化父子映射；失败时应抛错。 */
        saveDeckParentMap?: (map: DeckParentMap) => void | Promise<void>;
        /** 持久化同级排序；失败时应抛错。 */
        saveDeckOrderMap?: (map: DeckOrderMap) => void | Promise<void>;
        /** 原子持久化父子映射 + 同级排序。 */
        saveDeckTreeLayout?: (layout: { parentMap: DeckParentMap; orderMap: DeckOrderMap }) => void | Promise<void>;
    }

    let {
        i18n,
        openReviewScope,
        openManagerDeck,
        getRevlog,
        openQuickCard,
        getV2State,
        getV2SourceBlockIDs,
        deckParentMap,
        deckOrderMap,
        getDeckTreeLayout,
        readLatestDeckTreeLayout,
        saveDeckParentMap,
        saveDeckOrderMap,
        saveDeckTreeLayout,
    }: Props = $props();

    const t = $derived(i18n);
    const hasExamBridge = $derived(Boolean(getBridgeSafely("exam")));

    let loading = $state(true);
    let scanning = $state(false);
    let busy = $state(false);
    let errorMsg = $state("");
    let treeHintDismissed = $state(false);

    let decks = $state<RiffDeck[]>([]);
    let discoveredLegacy = $state<DiscoveredLegacyDeck[]>([]);
    let dashboardRows = $state<Map<string, DeckDashboardRow>>(new Map());
    // svelte-ignore state_referenced_locally -- 宿主 prop 只取初值，后续由本页 setDeckParent 更新。
    let parentMap = $state<DeckParentMap>(normalizeDeckParentMap(deckParentMap));
    // svelte-ignore state_referenced_locally -- 同上，仅取初值。
    let orderMap = $state<DeckOrderMap>(normalizeDeckOrderMap(deckOrderMap));
    let filterMode = $state<"all" | "active" | "empty" | "legacy">("all");
    let searchText = $state("");
    let pinnedDeckIds = $state<string[]>(loadPinnedDeckIds());
    let sortMode = $state<DeckSortMode>("default");

    /** deckID -> 最近一次正式评分时间，供「最近复习」排序使用。 */
    function lastReviewedOf(deckID: string): number | null {
        return dashboardRows.get(deckID)?.lastReviewedAt ?? null;
    }

    /**
     * 目录树排序模式比较器：只在同一父级的兄弟之间生效，父子层级与缩进不受影响。
     * 非「默认排序」时置顶卡组排在兄弟组前面（与网格视图的置顶口径一致）。
     */
    const deckSiblingComparator = $derived.by((): ((left: DeckTreeNode<RiffDeck>, right: DeckTreeNode<RiffDeck>) => number) | undefined => {
        if (sortMode === "default") return undefined;
        const pinSet = new Set(pinnedDeckIds);
        return (left, right) => {
            const leftPinned = pinSet.has(left.id);
            const rightPinned = pinSet.has(right.id);
            if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
            return compareDecksBySortMode(left.deck, right.deck, sortMode, lastReviewedOf);
        };
    });

    const deckTree = $derived(buildDeckTree(decks, parentMap, orderMap, deckSiblingComparator));
    let viewMode = $state<"tree" | "grid">("tree");
    let expandedDeckIds = $state<Set<string>>(new Set());
    let treeExpandedInitialized = false;
    let newChildParentId = $state("");
    let newChildName = $state("");
    let newChildBusy = $state(false);
    let movingDeckId = $state("");
    let targetParentId = $state("");
    let moveError = $state("");

    let deckMemberships = $state<DeckCardMembership[]>([]);
    let membershipState = $state<"idle" | "loading" | "ready" | "error">("idle");
    const subtreeCardCounts = $derived(buildDeckTreeCardCounts(deckTree, deckMemberships));
    const membershipReady = $derived(membershipState === "ready");

    const moveCandidates = $derived.by(() => {
        if (!movingDeckId) return [] as { id: string; name: string; depth: number }[];
        const blocked = new Set(getDeckSubtreeIDs(deckTree, movingDeckId));
        return deckTree.order
            .filter(node => !blocked.has(node.id))
            .map(node => ({ id: node.id, name: node.deck.name, depth: node.depth }));
    });

    function deckParentPath(deckID: string): string {
        return getDeckBreadcrumb(deckTree, deckID)
            .slice(0, -1)
            .map(node => node.deck.name)
            .join(" / ");
    }

    function openMoveDeck(deckID: string): void {
        if (!deckTree.byID.has(deckID)) return;
        movingDeckId = deckID;
        targetParentId = parentMap[deckID] ?? "";
        moveError = "";
        moreMenuDeckId = null;
    }

    async function latestDeckLayout(): Promise<{ parentMap: DeckParentMap; orderMap: DeckOrderMap }> {
        try {
            const latest = await readLatestDeckTreeLayout?.();
            if (latest) {
                return {
                    parentMap: normalizeDeckParentMap(latest.parentMap),
                    orderMap: normalizeDeckOrderMap(latest.orderMap),
                };
            }
        } catch {
            // 磁盘读取失败时回退到内存 getter。
        }
        const latest = getDeckTreeLayout?.() ?? { parentMap, orderMap };
        return {
            parentMap: normalizeDeckParentMap(latest.parentMap),
            orderMap: normalizeDeckOrderMap(latest.orderMap),
        };
    }

    async function persistDeckLayout(nextParent: DeckParentMap, nextOrder: DeckOrderMap): Promise<void> {
        if (saveDeckTreeLayout) {
            await saveDeckTreeLayout({ parentMap: nextParent, orderMap: nextOrder });
            return;
        }
        await saveDeckParentMap?.(nextParent);
        await saveDeckOrderMap?.(nextOrder);
    }

    async function submitMoveDeck(): Promise<void> {
        if (!movingDeckId || busy) return;
        const previousParent = parentMap;
        const previousOrder = orderMap;
        busy = true;
        try {
            const latest = await latestDeckLayout();
            const result = replayDeckMoveOnLatest({
                latestParentMap: latest.parentMap,
                latestOrderMap: latest.orderMap,
                decks,
                movedID: movingDeckId,
                targetID: targetParentId || null,
                zone: "inside",
            });
            if (result.ok === false) {
                moveError = result.message || "无法设置卡组分组。";
                return;
            }
            parentMap = result.parentMap;
            orderMap = result.orderMap;
            await persistDeckLayout(result.parentMap, result.orderMap);
            emitDeckListChanged("move", movingDeckId);
            movingDeckId = "";
            targetParentId = "";
            moveError = "";
            showMessage(t.manager?.treeMoved ?? "", 1800, "info");
        } catch (e: any) {
            parentMap = previousParent;
            orderMap = previousOrder;
            moveError = e?.message ?? "保存卡组分组失败";
        } finally {
            busy = false;
        }
    }

    async function syncParentMapToDecks(): Promise<void> {
        // 先合并宿主最新层级，再按当前卡组列表清理；避免清理时把其它窗口刚建的边覆盖掉。
        const latest = await latestDeckLayout();
        const merged = { ...normalizeDeckParentMap(parentMap), ...latest.parentMap };
        const next = pruneDeckParentMap(merged, decks.map(d => d.id));
        if (JSON.stringify(next) === JSON.stringify(parentMap)) return;
        parentMap = next;
        try {
            await saveDeckParentMap?.(next);
        } catch {
            // 清理失败不回滚树；下次保存会重试。
        }
    }

    interface DeckTreeRow {
        node: any;
        depth: number;
        hasChildren: boolean;
        expanded: boolean;
    }

    const treeRows = $derived.by((): DeckTreeRow[] => {
        const q = searchText.trim().toLowerCase();
        const filtering = filterMode !== "all" || Boolean(q);
        const matchSelf = (deck: RiffDeck): boolean => {
            const size = Number(deck.size) || 0;
            if (filterMode === "active" && size <= 0) return false;
            if (filterMode === "empty" && size !== 0) return false;
            return !q || deck.name.toLowerCase().includes(q);
        };
        const subtreeMatch = new Map<string, boolean>();
        const keep = new Set<string>();
        const compute = (node: any): boolean => {
            let matched = matchSelf(node.deck);
            for (const child of node.children) {
                if (compute(child)) matched = true;
            }
            subtreeMatch.set(node.id, matched);
            if (matched) {
                for (const pathID of node.path) keep.add(pathID);
            }
            return matched;
        };
        for (const root of deckTree.roots) compute(root);

        const rows: DeckTreeRow[] = [];
        const walk = (node: any, depth: number): void => {
            if (filtering && !keep.has(node.id)) return;
            const hasChildren = node.children.some((child: any) => !filtering || subtreeMatch.get(child.id) === true);
            const expanded = filtering ? true : expandedDeckIds.has(node.id);
            rows.push({node, depth, hasChildren, expanded});
            if (hasChildren && expanded) {
                for (const child of node.children) walk(child, depth + 1);
            }
        };
        for (const root of deckTree.roots) walk(root, 0);
        return rows;
    });

    const treeHasHierarchy = $derived(Object.keys(parentMap).length > 0);

    /** 引擎消费的扁平行：目录数据仍由本页 treeRows 派生（含筛选/展开语义）。 */
    const treeItems = $derived<DeckTreeListItem[]>(treeRows.map(row => ({
        id: row.node.id,
        name: row.node.deck.name,
        depth: row.depth,
        kind: "deck",
        hasChildren: row.hasChildren,
        expanded: row.expanded,
        title: row.node.deck.name,
    })));

    function handleTogglePin(deckId: string) {
        pinnedDeckIds = togglePinnedDeckId(pinnedDeckIds, deckId);
    }

    // 新建卡包状态
    let newDeckName = $state("");
    let showNewDeckInput = $state(false);

    // 重命名卡包状态
    let editingDeckId = $state("");
    let editingDeckName = $state("");

    // 合并卡包状态
    let mergingDeckId = $state("");
    let targetMergeDeckId = $state("");
    let deleteSourceAfterMerge = $state(true);

    // 卡片「更多 ▾」菜单与分享包导出状态
    let moreMenuDeckId = $state<string | null>(null);
    let moreMenuFlipUp = $state(false);
    let moreMenuTriggerEl = $state<HTMLElement | null>(null);
    let exportBusy = $state(false);

    function resolveMenuHostZIndex(el: HTMLElement | null): number {
        const ownerBody = el?.ownerDocument?.body ?? document.body;
        let maxZ = 70;
        let cur: HTMLElement | null = el;
        while (cur && cur !== ownerBody) {
            try {
                const parsed = Number.parseInt(getComputedStyle(cur).zIndex, 10);
                if (Number.isFinite(parsed) && parsed > maxZ) maxZ = parsed;
            } catch { /* ignore */ }
            cur = cur.parentElement;
        }
        return maxZ + 10;
    }

    function portalMoreMenu(node: HTMLElement, deckId: string) {
        if (typeof document === "undefined") return {};
        const trigger = moreMenuTriggerEl;
        const portalRoot = resolvePortalRoot(trigger ?? node);
        const ownerDoc = portalRoot.ownerDocument ?? document;
        const ownerWin = ownerDoc.defaultView ?? window;
        const hostZ = resolveMenuHostZIndex(trigger);
        const portal = ownerDoc.createElement("div");
        portal.className = "lv-dtp-portal";
        portal.setAttribute("data-dm-more-portal", deckId);
        portalRoot.appendChild(portal);
        portal.appendChild(node);

        const position = () => {
            if (!trigger || !trigger.isConnected) return;
            const margin = 8;
            const vw = ownerWin.innerWidth || 1024;
            const vh = ownerWin.innerHeight || 768;
            const rect = trigger.getBoundingClientRect();
            const menuW = Math.min(node.offsetWidth || 224, Math.max(160, vw - margin * 2));
            const estH = node.offsetHeight || 280;
            const spaceBelow = vh - rect.bottom - margin;
            const spaceAbove = rect.top - margin;
            const flipUp = spaceBelow < estH && spaceAbove > spaceBelow;
            moreMenuFlipUp = flipUp;
            const left = Math.max(margin, Math.min(rect.right - menuW, vw - menuW - margin));
            const rawTop = flipUp ? rect.top - estH - 6 : rect.bottom + 6;
            const top = Math.max(margin, Math.min(rawTop, Math.max(margin, vh - estH - margin)));
            const maxH = Math.max(120, vh - margin * 2);
            node.style.position = "fixed";
            node.style.left = `${Math.round(left)}px`;
            node.style.top = `${Math.round(top)}px`;
            node.style.right = "auto";
            node.style.bottom = "auto";
            node.style.zIndex = String(hostZ);
            node.style.maxHeight = `${Math.round(maxH)}px`;
            node.style.overflowY = "auto";
        };

        position();
        const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(position) : 0;
        window.addEventListener("resize", position);
        window.addEventListener("scroll", position, true);

        return {
            destroy() {
                if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
                window.removeEventListener("resize", position);
                window.removeEventListener("scroll", position, true);
                portal.remove();
            },
        };
    }

    $effect(() => {
        if (!moreMenuDeckId) return;
        const pop = lvSurfaceStack?.push?.({
            id: "lv-dm-more-menu",
            type: "menu",
            dismiss: () => {
                if (!moreMenuDeckId) return false;
                moreMenuDeckId = null;
                return true;
            },
        });
        return () => pop?.();
    });

    $effect(() => {
        const tree = deckTree;
        if (tree.byID.size === 0 || treeExpandedInitialized) return;
        const next = new Set(expandedDeckIds);
        for (const root of tree.roots) {
            if (root.children.length > 0) next.add(root.id);
        }
        expandedDeckIds = next;
        treeExpandedInitialized = true;
    });

    function toggleTreeExpanded(deckID: string): void {
        const next = new Set(expandedDeckIds);
        if (next.has(deckID)) next.delete(deckID);
        else next.add(deckID);
        expandedDeckIds = next;
    }

    function expandDeckPath(deckID: string): void {
        const node = deckTree.byID.get(deckID);
        if (!node) return;
        const next = new Set(expandedDeckIds);
        let changed = false;
        for (const id of node.path) {
            if (next.has(id)) continue;
            next.add(id);
            changed = true;
        }
        if (changed) expandedDeckIds = next;
    }

    function openNewChild(parentID: string): void {
        if (!deckTree.byID.has(parentID)) return;
        newChildParentId = parentID;
        newChildName = "";
        newChildBusy = false;
        editingDeckId = "";
        mergingDeckId = "";
        movingDeckId = "";
        moreMenuDeckId = null;
    }

    async function submitNewChild(): Promise<void> {
        const parentID = newChildParentId;
        const name = newChildName.trim();
        if (!parentID || !name || busy) return;
        busy = true;
        newChildBusy = true;
        let createdID = "";
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            const created: any = (v2State === "Active" && hasV2TransportAvailable())
                ? await createReviewSetOrRiffDeck(v2State, name)
                : await createRiffDeck(name);
            createdID = created?.id ?? created?.deck?.id ?? "";
            if (!createdID) throw new Error("创建卡组返回空");
            const latest = await latestDeckLayout();
            const result = replayDeckMoveOnLatest({
                latestParentMap: latest.parentMap,
                latestOrderMap: latest.orderMap,
                decks,
                movedID: createdID,
                targetID: parentID,
                zone: "inside",
            });
            if (result.ok === false) throw new Error(result.message || "无法设置父子关系");
            await persistDeckLayout(result.parentMap, result.orderMap);
            parentMap = result.parentMap;
            orderMap = result.orderMap;
            newChildParentId = "";
            newChildName = "";
            searchText = "";
            filterMode = "all";
            expandDeckPath(parentID);
            await loadDecks();
            emitDeckListChanged("create", createdID);
            showMessage((t.deckManagerUi?.childDeckCreated ?? "").replace("{name}", name), 2000, "info");
        } catch (e: any) {
            if (createdID) {
                newChildParentId = "";
                newChildName = "";
                await loadDecks();
                errorMsg = `子卡组「${name}」已创建，但分组保存失败：${sanitizeLvUserError(e)}`;
            } else {
                errorMsg = `新建子卡组失败：${sanitizeLvUserError(e)}`;
            }
        } finally {
            busy = false;
            newChildBusy = false;
        }
    }

    function toggleMoreMenu(deckId: string, e: MouseEvent) {
        e.stopPropagation();
        if (moreMenuDeckId === deckId) {
            moreMenuDeckId = null;
            moreMenuTriggerEl = null;
            return;
        }
        const btn = e.currentTarget as HTMLElement | null;
        moreMenuTriggerEl = btn;
        if (btn && typeof window !== "undefined") {
            const rect = btn.getBoundingClientRect();
            const container = btn.closest(".lv-hub-panel");
            const bottomBound = container ? Math.min(window.innerHeight, container.getBoundingClientRect().bottom) : window.innerHeight;
            const topBound = container ? Math.max(0, container.getBoundingClientRect().top) : 0;
            const spaceBelow = bottomBound - rect.bottom;
            const spaceAbove = rect.top - topBound;
            moreMenuFlipUp = spaceBelow < 210 && spaceAbove > spaceBelow;
        } else {
            moreMenuFlipUp = false;
        }
        moreMenuDeckId = deckId;
    }

    function onWindowClick(e: MouseEvent) {
        if (!moreMenuDeckId) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest?.(`[data-dm-more-root="${moreMenuDeckId}"]`)) return;
        if (target?.closest?.(`[data-dm-more-portal="${moreMenuDeckId}"]`)) return;
        moreMenuDeckId = null;
        moreMenuTriggerEl = null;
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (e.key === "Escape" && moreMenuDeckId && !e.defaultPrevented && !isImeComposing(e)) {
            e.preventDefault();
            e.stopPropagation();
            moreMenuDeckId = null;
        }
    }

    async function exportDeckShare(deckID: string, deckName: string) {
        if (exportBusy) return;
        exportBusy = true;
        moreMenuDeckId = null;
        try {
            const v2State = getV2State?.() ?? null;
            const { pkgJson, cards, skipped } = await exportLvCardsDeckPackage(
                { id: deckID, name: deckName },
                async (id, page, pageSize) => {
                    // V2 平铺单卡（groupBySource: false）：1 源 N 卡各自成行，
                    // 行身份取 riffCard.cardID、源块身份取 riffCard.sourceID，避免同源多卡被折叠丢失。
                    // 旧轨仍走块式数据，导出身份/结构保持字节级不变。
                    const isV2 = v2State === "Active" && hasV2TransportAvailable();
                    const pageData = await queryCardsDualTrack({
                        v2State, deckID: id, page, pageSize,
                        ...(isV2 ? { groupBySource: false } : {}),
                    });
                    if (!isV2) return pageData;
                    return {
                        rows: deckCardRowsFromRiffBlocks(pageData.blocks ?? []),
                        total: pageData.total,
                        pageCount: pageData.pageCount,
                    };
                },
                sqlQuery,
            );
            downloadFile(`${deckName}-${localDate(Date.now())}.lvcards`, pkgJson, "application/json");
            const qaCount = cards.filter(l => l.kind === "qa" || l.kind === "code" || l.kind === "list").length;
            const clozeCount = cards.filter(l => l.kind === "cloze").length;
            const doneMsg = (t.dashboard?.ddShareDone ?? "分享包已导出：问答 ${qa} · 挖空 ${c}")
                .replace("${qa}", String(qaCount))
                .replace("${c}", String(clozeCount));
            // 空源正文（纯媒体/空块）无法产出卡片：跳过并在完成提示中明说数量，不中止整包导出。
            const skippedMsg = skipped > 0
                ? (skipped === 1
                    ? (t.dashboard?.ddShareSkippedOne ?? "；1 张空源卡未导出")
                    : (t.dashboard?.ddShareSkipped ?? "；${n} 张空源卡未导出").replace("${n}", String(skipped)))
                : "";
            showMessage(doneMsg + skippedMsg, skipped > 0 ? 4000 : 2500, "info");
        } catch (e) {
            if (e instanceof LvCardsExportError) {
                if (e.code === "empty-deck") {
                    showMessage(t.dashboard?.ddShareEmpty ?? "", 2000, "info");
                } else if (e.code === "incomplete-deck") {
                    showMessage(t.dashboard?.ddShareIncomplete ?? "", 3500, "error");
                } else {
                    showMessage(t.dashboard?.ddShareQueryFailed ?? "", 3500, "error");
                }
            } else {
                showMessage(friendlyError(e, t), 3500, "error");
            }
        } finally {
            exportBusy = false;
        }
    }

    let loadDecksSeq = 0;
    let realCardsTotal = $state(0);
    async function loadDecks() {
        const seq = ++loadDecksSeq;
        loading = true;
        errorMsg = "";
        try {
            const v2State = getV2State?.() ?? null;
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            if (isV2) {
                const rawDecks = await listDecksDualTrack(v2State);
                if (seq !== loadDecksSeq) return;
                const overview = await summarizeV2OverviewDualTrack(v2State, rawDecks);
                if (seq !== loadDecksSeq) return;
                decks = rawDecks ?? [];
                realCardsTotal = overview.totalCards > 0
                    ? overview.totalCards
                    : decks.reduce((sum, d) => sum + (d.size ?? 0), 0);
                if (getRevlog) {
                    const revlog = getRevlog();
                    const entries = revlog?.entries ?? [];
                    const dueMap = new Map<string, DeckDashDue>();
                    for (const d of decks) {
                        const sumDue = overview.perDeckSummary[d.id]?.due ?? 0;
                        dueMap.set(d.id, { due: sumDue, newCards: 0 });
                    }
                    const rows = buildDeckDashboard(entries, decks.map(d => d.id), dueMap);
                    const map = new Map<string, DeckDashboardRow>();
                    for (const r of rows) map.set(r.deckID, r);
                    dashboardRows = map;
                }
            } else {
                const [rawDecks, cardsIndex, dueData] = await Promise.all([
                    getRiffDecks(),
                    // 2026-11-21 走查修复（候选⑫定案）：头部「{n} 张闪卡」改用内核卡片索引 total，
                    // 与桌面卡库/中心总览同口径（原 Σ卡包 size 重复计入组关系且恒含测试卡包）。
                    getRiffCards("", 1, 1),
                    getRevlog ? (dueCache?.get?.("")?.catch(() => null) ?? Promise.resolve(null)) : Promise.resolve(null),
                ]);
                if (seq !== loadDecksSeq) return;
                decks = rawDecks ?? [];
                realCardsTotal = (typeof cardsIndex?.total === "number" && cardsIndex.total > 0)
                    ? cardsIndex.total
                    : (decks.reduce((sum, d) => sum + (d.size ?? 0), 0) || (cardsIndex?.total ?? 0));

                // 聚合复习与保持率数据
                if (getRevlog) {
                    const revlog = getRevlog();
                    const entries = revlog?.entries ?? [];
                    const dueMap = new Map<string, DeckDashDue>();
                    for (const d of decks) {
                        dueMap.set(d.id, { due: 0, newCards: 0 });
                    }
                    for (const card of dueData?.cards ?? []) {
                        if (!card?.deckID) continue;
                        const dueEntry = dueMap.get(card.deckID) ?? { due: 0, newCards: 0 };
                        dueEntry.due += 1;
                        if (card.state === 0) dueEntry.newCards += 1;
                        dueMap.set(card.deckID, dueEntry);
                    }
                    const rows = buildDeckDashboard(entries, decks.map(d => d.id), dueMap);
                    const map = new Map<string, DeckDashboardRow>();
                    for (const r of rows) map.set(r.deckID, r);
                    dashboardRows = map;
                }
            }
        } catch (e: any) {
            if (seq !== loadDecksSeq) return;
            errorMsg = sanitizeLvUserError(e);
        } finally {
            if (seq === loadDecksSeq) {
                loading = false;
            }
        }
    }

    let membershipSeq = 0;
    async function loadDeckMemberships(deckList: RiffDeck[], v2State: FlashcardV2State | null): Promise<void> {
        const seq = ++membershipSeq;
        membershipState = "loading";
        deckMemberships = [];
        const isV2 = v2State === "Active" && hasV2TransportAvailable();
        const collected: DeckCardMembership[] = [];
        try {
            for (const deck of deckList) {
                if (!deck?.id) continue;
                let page = 1;
                let pageCount = 1;
                while (page <= pageCount && page <= 100) {
                    const res = isV2
                        ? await queryCardsDualTrack({ v2State, deckID: deck.id, page, pageSize: 100 })
                        : await getRiffCards(deck.id, page, 100);
                    if (seq !== membershipSeq) return;
                    const blocks = res?.blocks ?? [];
                    for (const block of blocks) {
                        const blockID = String(block?.id ?? "").trim();
                        if (blockID) collected.push({ deckID: deck.id, blockID });
                    }
                    pageCount = Math.max(1, Number(res?.pageCount) || 1);
                    if (pageCount > 100) throw new Error("卡组卡片过多，去重明细未完整加载");
                    if (blocks.length === 0) break;
                    page++;
                }
            }
            if (seq !== membershipSeq) return;
            deckMemberships = collected;
            membershipState = "ready";
        } catch {
            if (seq !== membershipSeq) return;
            deckMemberships = [];
            membershipState = "error";
        }
    }

    $effect(() => {
        const deckIDs = decks.map(deck => deck.id).join("|");
        const hasHierarchy = Object.keys(parentMap).length > 0;
        if (!hasHierarchy || !deckIDs) {
            membershipSeq++;
            deckMemberships = [];
            membershipState = "idle";
            return;
        }
        void loadDeckMemberships(decks, getV2State?.() ?? null);
    });

    /**
     * 智能扫描思源全库存量与第三方插件卡包
     */
    async function scanLegacyAndForeignDecks() {
        if (scanning) return;
        scanning = true;
        try {
            const query = `
                SELECT id, root_id, markdown, ial FROM blocks WHERE
                ial LIKE '%custom-riff-decks%' OR
                ial LIKE '%custom-flashcard-deck%' OR
                ial LIKE '%custom-deck%' OR
                ial LIKE '%custom-card-deck%' OR
                ial LIKE '%custom-card-pack%' OR
                ial LIKE '%custom-card-group%' OR
                markdown LIKE '%#deck/%' OR
                markdown LIKE '%#卡包/%' OR
                markdown LIKE '%#卡组/%'
                LIMIT 500
            `;
            const rows = await sqlQuery(query);
            if (Array.isArray(rows)) {
                const rawBlocks: RawScannedBlock[] = rows
                    .filter((r: any) => !isBlockFlashcardExcluded(r?.ial))
                    .map((r: any) => ({
                    id: String(r.id ?? ""),
                    root_id: r.root_id ? String(r.root_id) : undefined,
                    markdown: String(r.markdown ?? ""),
                    ial: String(r.ial ?? ""),
                }));
                const v2CardBlockIDs = await fetchV2CardBlockIDs(rawBlocks.map(b => b.id)).catch(() => new Set<string>());
                const knownV2BlockIDs = getV2SourceBlockIDs?.();
                if (knownV2BlockIDs) {
                    for (const id of knownV2BlockIDs) v2CardBlockIDs.add(id);
                }
                discoveredLegacy = discoverLegacyDecks(rawBlocks, decks, {
                    v2CardBlockIDs,
                });
                // 闪卡-23：扫描成功反馈改走自动消失的 toast（showMessage），不再常驻横幅占首屏高度；
                // 发现存量卡组时下方仍有可操作「待接入」区域，反馈不会丢失。
                if (discoveredLegacy.length > 0) {
                    showMessage((t.deckManagerUi?.scanFound ?? "").replace("{n}", String(discoveredLegacy.length)), 3500, "info");
                } else {
                    showMessage(t.deckManagerUi?.scanAllDone ?? "", 3000, "info");
                }
            }
        } catch (e: any) {
            errorMsg = `扫描存量卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            scanning = false;
        }
    }

    function assertDeckWritable(v2State: FlashcardV2State | null) {
        if (v2State === "Preparing" || v2State === "LegacyDiverged") {
            throw new Error(getV2MigrationNotice(v2State) ?? "V2 状态受保护，暂不允许修改卡组");
        }
    }

    async function enrollDeckCardsForTrack(v2State: FlashcardV2State | null, deckID: string, blockIDs: string[]) {
        assertDeckWritable(v2State);
        if (v2State === "Active" && Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack")) {
            return (dueSharedApi as any).enrollCardsDualTrack({ v2State, deckID, blockIDs, legacyAddFn: addRiffCards });
        }
        return addRiffCards(deckID, blockIDs);
    }

    /**
     * 一键同步单个发现的存量/第三方卡组到原生卡组（V2 Active 走双轨，Track A 直走 Classic Riff）
     */
    async function syncDeck(item: DiscoveredLegacyDeck) {
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            const res = await syncDiscoveredDeckToRiff(item, {
                getRiffDecks: isV2 ? () => listDecksDualTrack(v2State) : getRiffDecks,
                createRiffDeck: isV2
                    ? async (name) => {
                        const created = await createReviewSetOrRiffDeck(v2State, name);
                        if (!created) throw new Error("创建卡组返回空");
                        return created;
                    }
                    : createRiffDeck,
                addRiffCards: (deckID, blockIDs) => enrollDeckCardsForTrack(v2State, deckID, blockIDs) as Promise<any>,
            });
            showMessage((t.deckManagerUi?.importedOne ?? "").replace("{name}", res.deckName).replace("{count}", String(res.addedCount)), 3000, "info");
            discoveredLegacy = discoveredLegacy.filter(d => d.name !== item.name);
            await loadDecks();
            emitDeckListChanged("import", res.deckID ?? "");
        } catch (e: any) {
            errorMsg = `接入卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    /**
     * 一键全部接入所有发现的存量卡组
     */
    async function syncAllDiscovered() {
        if (discoveredLegacy.length === 0 || busy) return;
        busy = true;
        let totalCards = 0;
        let deckCount = 0;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            for (const item of [...discoveredLegacy]) {
                const res = await syncDiscoveredDeckToRiff(item, {
                    getRiffDecks: isV2 ? () => listDecksDualTrack(v2State) : getRiffDecks,
                    createRiffDeck: isV2
                        ? async (name) => {
                            const created = await createReviewSetOrRiffDeck(v2State, name);
                            if (!created) throw new Error("创建卡组返回空");
                            return created;
                        }
                        : createRiffDeck,
                    addRiffCards: (deckID, blockIDs) => enrollDeckCardsForTrack(v2State, deckID, blockIDs) as Promise<any>,
                });
                totalCards += res.addedCount;
                deckCount += 1;
            }
            showMessage((t.deckManagerUi?.importedAll ?? "").replace("{decks}", String(deckCount)).replace("{cards}", String(totalCards)), 3500, "info");
            discoveredLegacy = [];
            await loadDecks();
            emitDeckListChanged("import");
        } catch (e: any) {
            errorMsg = `批量接入失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }


    /**
     * 新建卡组
     */
    async function handleCreateDeck() {
        const name = newDeckName.trim();
        if (!name || busy) return;
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            if (v2State === "Active" && hasV2TransportAvailable()) {
                await createReviewSetOrRiffDeck(v2State, name);
            } else {
                await createRiffDeck(name);
            }
            newDeckName = "";
            showNewDeckInput = false;
            showMessage((t.deckManagerUi?.deckCreated ?? "").replace("{name}", name), 2000, "info");
            await loadDecks();
            emitDeckListChanged("create");
        } catch (e: any) {
            errorMsg = `创建卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    /**
     * 重命名卡组
     */
    async function handleRenameDeck(deckID: string) {
        const name = editingDeckName.trim();
        if (!name || !deckID || busy) return;
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            if (v2State === "Active" && hasV2TransportAvailable()) {
                await renameReviewSetOrRiffDeck(v2State, deckID, name);
            } else {
                await renameRiffDeck(deckID, name);
            }
            editingDeckId = "";
            editingDeckName = "";
            showMessage(t.deckManagerNameUpdated ?? "", 2000, "info");
            await loadDecks();
            emitDeckListChanged("rename", deckID);
        } catch (e: any) {
            errorMsg = `重命名失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    function escapeHtml(raw: string): string {
        return String(raw ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function askConfirm(title: string, content: string): Promise<boolean> {
        return lvConfirm({
            title: escapeHtml(title),
            content,
        });
    }

    /**
     * 解散卡组（安全确认：仅解除卡组关联，原笔记中的卡片块完整保留）
     */
    async function handleDeleteDeck(deck: RiffDeck) {
        if (busy) return;
        moreMenuDeckId = null;
        const confirmed = await askConfirm(
            (t.deckManagerDelete ?? "") + (t.deckManagerUi?.colon ?? ": ") + deck.name,
            (t.deckManagerDeletePrompt ?? "").replace("${name}", deck.name)
                + "\n\n" + (t.deckManagerDeleteSafeNote ?? ""),
        );
        if (!confirmed) return;
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            if (v2State === "Active" && hasV2TransportAvailable()) {
                await removeReviewSetOrRiffDeck(v2State, deck.id);
            } else {
                await removeRiffDeck(deck.id);
            }
            showMessage((t.deckManagerUi?.deckDeleted ?? "").replace("{name}", deck.name), 2000, "info");
            await loadDecks();
            await syncParentMapToDecks();
            emitDeckListChanged("delete", deck.id);
        } catch (e: any) {
            errorMsg = `解散卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    /**
     * 合并卡组
     */
    async function handleMergeDeck(sourceDeckId: string) {
        if (!sourceDeckId || !targetMergeDeckId || sourceDeckId === targetMergeDeckId || busy) return;
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            if (isV2) {
                // V2 合并直调原生成员关系：不经制卡网关（结构门禁会误拦遮挡/选择/属性问答卡，
                // 且按 blockID 建源会吞掉同源兄弟卡、有概率重建 cardID 丢排期）。
                const res = await mergeV2ReviewSets(sourceDeckId, targetMergeDeckId, {
                    readCardsPage: async (deckID, page, pageSize) => {
                        const pageData = await queryCardsDualTrack({
                            v2State,
                            deckID,
                            page,
                            pageSize,
                            groupBySource: false,
                        });
                        const cards = (pageData.blocks ?? []).map(b => ({
                            cardID: String((b as any)?.riffCard?.cardID ?? (b as any)?.riffCard?.id ?? b.id),
                            blockID: b.id,
                        }));
                        return { cards, total: pageData.total, pageCount: pageData.pageCount };
                    },
                    setMemberships: (deckID, cardIDs, mode) => setV2ReviewSetMembershipsSafe(deckID, cardIDs, mode),
                    removeDeck: (deckID) => removeReviewSetOrRiffDeck(v2State, deckID),
                }, { deleteSourceDeck: deleteSourceAfterMerge });
                const mergedMsg = (t.deckManagerMergedNotice ?? "已将 ${n} 张卡片合并至目标卡组")
                    .replace("${n}", String(res.mergedCount));
                showMessage(res.truncated ? mergedMsg + (t.deckManagerUi?.mergeTruncatedNote ?? "") : mergedMsg, 3000, "info");
            } else {
                const res = await mergeRiffDecks(sourceDeckId, targetMergeDeckId, {
                    getRiffCards,
                    addRiffCards: (deckID, blockIDs) => enrollDeckCardsForTrack(v2State, deckID, blockIDs) as Promise<any>,
                    removeRiffDeck,
                }, { deleteSourceDeck: deleteSourceAfterMerge });
                showMessage((t.deckManagerMergedNotice ?? "").replace("${n}", String(res.mergedCount)), 3000, "info");
            }
            mergingDeckId = "";
            targetMergeDeckId = "";
            await loadDecks();
            await syncParentMapToDecks();
            emitDeckListChanged("merge", sourceDeckId);
        } catch (e: any) {
            errorMsg = `合并卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    /**
     * 清理所有卡片数为 0 的冗余空卡组
     */
    async function handleCleanEmptyDecks() {
        const emptyDecks = findEmptyDecks(decks);
        if (emptyDecks.length === 0) {
            showMessage(t.deckManagerUi?.noEmptyDecks ?? "", 2000, "info");
            return;
        }
        const confirmed = await askConfirm(
            t.deckManagerCleanEmpty ?? "",
            (t.deckManagerUi?.cleanEmptyConfirm ?? "")
                .replace("{n}", String(emptyDecks.length))
                .replace("{names}", emptyDecks.map(d => d.name).join(t.deckManagerUi?.listSeparator ?? ", ")),
        );
        if (!confirmed) return;
        busy = true;
        try {
            const v2State = getV2State?.() ?? null;
            assertDeckWritable(v2State);
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            for (const d of emptyDecks) {
                if (isV2) {
                    await removeReviewSetOrRiffDeck(v2State, d.id);
                } else {
                    await removeRiffDeck(d.id);
                }
            }
            showMessage((t.deckManagerUi?.cleanedEmpty ?? "").replace("{n}", String(emptyDecks.length)), 2500, "info");
            await loadDecks();
            await syncParentMapToDecks();
            emitDeckListChanged("delete");
        } catch (e: any) {
            errorMsg = `清理空卡组失败：${sanitizeLvUserError(e)}`;
        } finally {
            busy = false;
        }
    }

    // 2026-11-21 走查修复：统计 pill 改用内核卡片索引 total（loadDecks 拉取），不再用 Σ卡包 size
    const totalCardsCount = $derived(realCardsTotal);
    const emptyDecksCount = $derived(findEmptyDecks(decks).length);

    const filteredDecks = $derived.by(() => {
        let list = decks;
        if (filterMode === "active") list = list.filter(d => (d.size ?? 0) > 0);
        else if (filterMode === "empty") list = list.filter(d => (d.size ?? 0) === 0);

        if (searchText.trim()) {
            const q = searchText.trim().toLowerCase();
            list = list.filter(d => d.name.toLowerCase().includes(q));
        }
        return sortDecksWithPins(list, pinnedDeckIds, sortMode, lastReviewedOf);
    });

    onMount(() => {
        // 2026-11-21 走查修复：存量扫描原先与 loadDecks 并发——discoverLegacyDecks 读到空 decks 列表
        // 会把已接入卡包误报为「待接入存量」。先等卡包列表就绪再扫描。
        void (async () => {
            await loadDecks();
            await scanLegacyAndForeignDecks();
        })();
    });
</script>

<svelte:window onclick={onWindowClick} onkeydown={onWindowKeydown} />

<div class="lv-deck-manager b3-typography" role="region" aria-label={t.deckManagerTitle ?? "卡组管理"}>
    <!-- 头部指标与操作区 -->
    <header class="lv-dm-header">
        <div class="lv-dm-header-main">
            <h2 class="lv-dm-title">
                <LvIcon name="cards" size={20} />
                <span>{t.deckManagerTitle ?? "卡组管理"}</span>
            </h2>
            <p class="lv-dm-subtitle">{t.deckManagerSubtitle ?? "统筹思源笔记全生态卡组资产：原生卡组、第三方插件卡组与标签卡组一键同步"}</p>
        </div>
        <div class="lv-dm-stats-pills">
            <span class="lv-dm-stat-pill">
                <strong>{decks.length}</strong> {t.deckManagerTotalDecks ?? "个卡组"}
            </span>
            <span class="lv-dm-stat-pill">
                <strong>{totalCardsCount}</strong> {t.deckManagerTotalCards ?? "张闪卡"}
            </span>
            {#if discoveredLegacy.length > 0}
                <span class="lv-dm-stat-pill lv-dm-stat-pill--warn">
                    <LvIcon name="zap" size={12} />
                    <strong>{discoveredLegacy.length}</strong> {t.deckManagerLegacyDiscovered ?? "待接入存量"}
                </span>
            {/if}
        </div>
    </header>

    <!-- 工具与操作栏 -->
    <div class="lv-dm-toolbar">
        <div class="lv-dm-actions">
            <div class="lv-dm-segmented lv-dm-view-switch" role="group" aria-label="卡组视图切换">
                <button
                    type="button"
                    class="lv-dm-segment-btn"
                    class:lv-dm-segment-btn-active={viewMode === "tree"}
                    aria-pressed={viewMode === "tree"}
                    onclick={() => (viewMode = "tree")}
                >
                    <LvIcon name="list" size={12} /> {t.deckManagerUi?.viewTree ?? "目录树"}
                </button>
                <button
                    type="button"
                    class="lv-dm-segment-btn"
                    class:lv-dm-segment-btn-active={viewMode === "grid"}
                    aria-pressed={viewMode === "grid"}
                    onclick={() => (viewMode = "grid")}
                >
                    <LvIcon name="cards" size={12} /> {t.deckManagerUi?.viewGrid ?? "卡片网格"}
                </button>
            </div>
            <button
                type="button"
                class="b3-button b3-button--small lv-btn-primary"
                disabled={busy}
                onclick={() => (showNewDeckInput = !showNewDeckInput)}
            >
                <LvIcon name="plus" size={13} /> <span>{t.deckManagerNewDeck ?? "新建卡组"}</span>
            </button>
            {#if openQuickCard}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline"
                    disabled={busy}
                    onclick={() => openQuickCard?.()}
                    title="快速新建闪卡并加入卡组"
                >
                    <LvIcon name="edit" size={13} /> <span>{t.deckManagerUi?.newCard ?? "新建闪卡"}</span>
                </button>
            {/if}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--outline"
                disabled={scanning || busy}
                onclick={scanLegacyAndForeignDecks}
                title="深度扫描思源正文中存量闪卡、第三方插件属性与 #deck 标签卡组"
            >
                {#if scanning}
                    <span aria-busy="true">…</span>
                {:else}
                    <LvIcon name="refresh" size={13} />
                {/if}
                <span>{scanning ? (t.deckManagerScanning ?? "正在扫描…") : (t.deckManagerScanLegacy ?? "扫描存量与第三方卡组")}</span>
            </button>
            {#if emptyDecksCount > 0}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--text"
                    disabled={busy}
                    onclick={handleCleanEmptyDecks}
                    title="批量解散 0 张卡片的空卡组（不影响任何笔记正文）"
                >
                    <LvIcon name="trash" size={13} /> <span>{t.deckManagerCleanEmpty ?? "清理空卡组"} ({emptyDecksCount})</span>
                </button>
            {/if}
        </div>

        <div class="lv-dm-filters">
            <div class="lv-dm-segmented" role="group" aria-label="筛选">
                <button
                    type="button"
                    class="lv-dm-segment-btn"
                    class:lv-dm-segment-btn-active={filterMode === "all"}
                    onclick={() => (filterMode = "all")}
                >{t.deckManagerFilterAll ?? "全部"}</button>
                <button
                    type="button"
                    class="lv-dm-segment-btn"
                    class:lv-dm-segment-btn-active={filterMode === "active"}
                    onclick={() => (filterMode = "active")}
                >{t.deckManagerFilterActive ?? "活跃卡组"}</button>
                <button
                    type="button"
                    class="lv-dm-segment-btn"
                    class:lv-dm-segment-btn-active={filterMode === "empty"}
                    onclick={() => (filterMode = "empty")}
                >{t.deckManagerFilterEmpty ?? "空卡组"}</button>
                {#if discoveredLegacy.length > 0}
                    <button
                        type="button"
                        class="lv-dm-segment-btn lv-dm-segment-btn--highlight"
                        class:lv-dm-segment-btn-active={filterMode === "legacy"}
                        onclick={() => (filterMode = "legacy")}
                    >{t.deckManagerFilterLegacy ?? "待接入存量"} ({discoveredLegacy.length})</button>
                {/if}
            </div>
            <input
                class="b3-text-field lv-dm-search-input"
                bind:value={searchText}
                placeholder="搜索卡组名称…"
                aria-label="搜索卡组"
            />
            <select
                class="b3-select lv-dm-sort-select"
                value={sortMode}
                aria-label="卡组排序方案"
                onchange={(e) => { sortMode = e.currentTarget.value as DeckSortMode; }}
            >
                <option value="default">{t.deckManagerUi?.sortDefault ?? "默认排序"}</option>
                <option value="size-desc">{t.deckManagerUi?.sortMostCards ?? "卡片最多"}</option>
                <option value="name-asc">{t.deckManagerUi?.sortNameAsc ?? "名称 A-Z"}</option>
                <option value="review-desc">{t.deckManagerUi?.sortRecentReview ?? "最近复习"}</option>
            </select>
        </div>
    </div>

    <!-- 新建卡组内联输入框 -->
    {#if showNewDeckInput}
        <div class="lv-dm-new-card-row">
            <input
                class="b3-text-field fn__flex-1"
                bind:value={newDeckName}
                placeholder="输入新卡组名称，例如「考研英语核心词」"
                aria-label="新卡组名称"
                onkeydown={(e) => { if (isImeComposing(e)) return; if (e.key === "Enter") handleCreateDeck(); }}
            />
            <button
                type="button"
                class="b3-button b3-button--small lv-btn-primary"
                disabled={!newDeckName.trim() || busy}
                onclick={handleCreateDeck}
            >{t.deckManagerUi?.create ?? "创建"}</button>
            <button
                type="button"
                class="b3-button b3-button--small b3-button--cancel"
                onclick={() => { showNewDeckInput = false; newDeckName = ""; }}
            >{t.deckManagerUi?.cancel ?? "取消"}</button>
        </div>
    {/if}

    <!-- 提示与错误通知 -->
    {#if errorMsg}
        <div class="lv-dm-error-banner" role="alert">
            <LvIcon name="warning" size={14} /> <span>{errorMsg}</span>
        </div>
    {/if}

    {#if viewMode === "tree" && filterMode !== "legacy" && !treeHasHierarchy && !treeHintDismissed}
        <div class="lv-dm-tree-hint" role="status">
            <LvIcon name="question" size={13} />
            <span class="lv-dm-tree-hint-text">{t.deckManagerUi?.treeHint ?? "当前卡组为平铺目录。可通过「更多 → 新建子卡组」或「移动到分组」建立层级；只调整目录，不改卡片正文与复习记录。"}</span>
            <button
                type="button"
                class="lv-dm-tree-hint-close"
                aria-label="关闭提示"
                title="关闭提示"
                onclick={() => (treeHintDismissed = true)}
            ><LvIcon name="close" size={12} /></button>
        </div>
    {/if}

    <!-- 扫描发现的存量与第三方插件卡组接入区 -->
    {#if discoveredLegacy.length > 0 && (filterMode === "all" || filterMode === "legacy")}
        <section class="lv-dm-discovered-section" aria-label="待接入存量卡组">
            <div class="lv-dm-discovered-head">
                <div class="lv-dm-discovered-title">
                    <LvIcon name="zap" size={15} />
                    <strong>{(t.deckManagerUi?.discoveredTitle ?? "发现 {n} 个思源存量 / 第三方插件卡组（可一键同步接入）").replace("{n}", String(discoveredLegacy.length))}</strong>
                </div>
                <button
                    type="button"
                    class="b3-button b3-button--small lv-btn-primary"
                    disabled={busy}
                    onclick={syncAllDiscovered}
                >
                    <LvIcon name="swap" size={13} /> <span>{t.deckManagerSyncAll ?? "一键全部接入"}</span>
                </button>
            </div>
            <div class="lv-dm-discovered-grid">
                {#each discoveredLegacy as item (item.name)}
                    <div class="lv-dm-discovered-card">
                        <div class="lv-dm-disc-main">
                            <div class="lv-dm-disc-name">
                                <strong>{item.name}</strong>
                                <span class="lv-chip-source">{item.sourcePlugin ?? "存量卡组"}</span>
                            </div>
                            <div class="ft__smaller ft__on-surface">
                                {(t.deckManagerUi?.containsCards ?? "包含 {n} 张闪卡").replace("{n}", String(item.blockIDs.length))}
                                {#if item.sampleBlockContent}
                                    <span class="lv-dm-disc-sample" title={item.sampleBlockContent}>{(t.deckManagerUi?.sample ?? "· 样例：{sample}").replace("{sample}", item.sampleBlockContent)}</span>
                                {/if}
                            </div>
                        </div>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline"
                            disabled={busy}
                            onclick={() => syncDeck(item)}
                        >
                            <LvIcon name="plus" size={12} /> <span>{t.deckManagerSyncSingle ?? "接入"}</span>
                        </button>
                    </div>
                {/each}
            </div>
        </section>
    {/if}

    <!-- 正式 Riff 卡组列表 -->
    {#if filterMode !== "legacy"}
        {#if loading}
            <div class="lv-dm-loading" role="status">
                <LvIcon name="refresh" size={18} /> <span>{t.deckManagerUi?.loadingDecks ?? "正在加载卡组列表…"}</span>
            </div>
        {:else if filteredDecks.length === 0}
            <div class="lv-dm-empty">
                <LvIcon name="cards" size={32} />
                <p>{t.deckManagerUi?.noMatchingDecks ?? "未找到符合条件的卡组"}</p>
                <button
                    type="button"
                    class="b3-button b3-button--small lv-btn-primary"
                    onclick={() => (showNewDeckInput = true)}
                >{t.deckManagerUi?.newFirstDeck ?? "新建第一个卡组"}</button>
            </div>
        {:else if viewMode === "tree"}
            <DeckTreeList
                class="lv-dm-tree"
                style="padding: 0; gap: 4px; --lv-deck-tree-row-min-height: 0; --lv-deck-tree-row-padding-left: 0px; --lv-deck-tree-row-padding-right: 0px; --lv-deck-tree-row-hover-bg: transparent; --lv-deck-tree-row-wrap: wrap"
                role="list"
                rowRole="listitem"
                ariaLabel="卡组目录树"
                twistyClass="lv-dm-tree-twisty"
                indentPx={9}
                draggable={false}
                selectOnRowClick={false}
                items={treeItems}
                twistyLabel={(item) => `${item.expanded ? "折叠" : "展开"} ${item.name}`}
                onToggleExpand={(item) => toggleTreeExpanded(item.id)}
                onSelect={(item) => openManagerDeck?.(item.id, item.name)}
            >
                {#snippet rowContent(item)}
                    {@const deck = deckTree.byID.get(item.id)?.deck}
                    {@const stats = dashboardRows.get(item.id)}
                    {@const ecoBadge = deck ? getDeckEcosystemBadge(deck.name) : null}
                    {@const ownCount = deck
                        ? (membershipReady ? (subtreeCardCounts.byDeckID.get(deck.id)?.own ?? 0) : (deck.size ?? 0))
                        : 0}
                    {@const subtreeCount = membershipReady ? (subtreeCardCounts.byDeckID.get(item.id)?.subtree ?? 0) : null}
                    {#if deck}
                        <div
                            class="lv-dm-deck-card lv-dm-tree-row"
                            class:is-nested={item.depth > 0}
                            class:lv-dm-deck-card--menu-open={moreMenuDeckId === deck.id}
                        >
                            <div class="lv-dm-tree-main">
                                {#if editingDeckId === deck.id}
                                    <div class="lv-dm-rename-box lv-dm-tree-rename">
                                        <input
                                            class="b3-text-field"
                                            bind:value={editingDeckName}
                                            aria-label="修改卡组名称"
                                            onkeydown={(e) => {
                                                if (isImeComposing(e)) return;
                                                if (e.key === "Enter") handleRenameDeck(deck.id);
                                                else if (e.key === "Escape") editingDeckId = "";
                                            }}
                                        />
                                        <button class="b3-button b3-button--small lv-btn-primary" onclick={() => handleRenameDeck(deck.id)}>{t.deckManagerUi?.save ?? "保存"}</button>
                                        <button class="b3-button b3-button--small b3-button--cancel" onclick={() => (editingDeckId = "")}>{t.deckManagerUi?.cancel ?? "取消"}</button>
                                    </div>
                                {:else}
                                    <button
                                        type="button"
                                        class="lv-dm-tree-name-btn lv-dm-deck-name-btn"
                                        title={deck.name}
                                        onclick={() => openManagerDeck?.(deck.id, deck.name)}
                                    >
                                        <LvIcon name="cards" size={14} />
                                        <span class="lv-dm-deck-name">{deck.name}</span>
                                    </button>
                                {/if}
                                {#if pinnedDeckIds.includes(deck.id)}
                                    <span class="lv-dm-pinned-chip" title="置顶卡组"><LvIcon name="star" size={11} /> {t.deckManagerUi?.pinned ?? "置顶"}</span>
                                {/if}
                                {#if ecoBadge}
                                    <span class="lv-dm-origin-chip lv-dm-origin-chip--{ecoBadge.origin}">
                                        <LvIcon name={ecoBadge.icon} size={11} /> {ecoBadge.label}
                                    </span>
                                {:else}
                                    <span class="lv-dm-origin-chip">{t.deckManagerUi?.nativeOrigin ?? "思源原生"}</span>
                                {/if}
                                <span
                                    class="lv-dm-tree-counts"
                                    title={`本组 ${ownCount} 张 · 近 7 天作答 ${stats?.reviews7 ?? 0} · 保持率 ${stats?.retention !== null && stats?.retention !== undefined ? `${stats.retention}%` : "—"}`}
                                >
                                    <span class="lv-dm-tree-own">{ownCount}</span>
                                    {#if item.hasChildren}
                                        <span
                                            class="lv-dm-tree-sub"
                                            title={membershipReady
                                                ? "按 blockID 并集去重统计本组与全部子组"
                                                : membershipState === "error"
                                                ? "去重明细不可用，仅显示本组数量"
                                                : "正在按 blockID 去重统计子树数量"}
                                        >{(t.deckManagerUi?.subtreeCount ?? "· 子树 {n}").replace("{n}", String(membershipReady ? subtreeCount : "…"))}</span>
                                    {/if}
                                </span>
                                <div class="lv-dm-card-actions">
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small lv-btn-primary"
                                        disabled={(deck.size ?? 0) === 0}
                                        onclick={() => openReviewScope?.(`deck:${deck.id}`)}
                                        title="开始正式记忆复习"
                                    >
                                        <LvIcon name="learn" size={13} /> <span>{t.deckManagerUi?.review ?? "复习"}</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small b3-button--outline"
                                        disabled={(deck.size ?? 0) === 0}
                                        onclick={() => openReviewScope?.(`deck:${deck.id}`, true)}
                                        title="突击练习（全量刷题，不记入正式智能记忆算法遗忘惩罚）"
                                    >
                                        <LvIcon name="zap" size={13} /> <span>{t.deckManagerUi?.cram ?? "突击"}</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                        onclick={() => openManagerDeck?.(deck.id, deck.name)}
                                        title="查看并管理此卡组内的具体闪卡内容"
                                    >
                                        <LvIcon name="cards" size={13} /> <span>{t.deckManagerUi?.viewCards ?? "查看闪卡"}</span>
                                    </button>
                                    <div class="lv-dm-more-wrap" data-dm-more-root={deck.id}>
                                        <button
                                            type="button"
                                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                            aria-haspopup="menu"
                                            aria-expanded={moreMenuDeckId === deck.id}
                                            aria-label={`更多操作 ${deck.name}`}
                                            onclick={(e) => toggleMoreMenu(deck.id, e)}
                                        >
                                            <span>{t.deckManagerMore ?? "更多"}</span>
                                            <LvIcon name="chevron-down" size={12} />
                                        </button>
                                        {#if moreMenuDeckId === deck.id}
                                            <div class="lv-dm-more-menu" class:lv-dm-more-menu--up={moreMenuFlipUp} role="menu" aria-label={`${deck.name} 更多操作`} use:portalMoreMenu={deck.id}>
                                                {#if ecoBadge?.origin === "exam" && hasExamBridge}
                                                    <button
                                                        type="button"
                                                        role="menuitem"
                                                        class="lv-dm-more-item"
                                                        onclick={() => { moreMenuDeckId = null; openExamModuleSafely("practice"); }}
                                                    >
                                                        <LvIcon name="graduation" size={13} /> <span>{t.deckManagerUi?.examDesk ?? "考试台"}</span>
                                                    </button>
                                                {/if}
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    class:lv-btn-pinned={pinnedDeckIds.includes(deck.id)}
                                                    onclick={() => { handleTogglePin(deck.id); moreMenuDeckId = null; }}
                                                >
                                                    <LvIcon name="star" size={13} />
                                                    <span>{pinnedDeckIds.includes(deck.id) ? "取消置顶" : "置顶卡组"}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    onclick={() => { editingDeckId = deck.id; editingDeckName = deck.name; moreMenuDeckId = null; }}
                                                >
                                                    <LvIcon name="edit" size={13} />
                                                    <span>{t.deckManagerRename ?? "重命名"}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    onclick={() => openNewChild(deck.id)}
                                                >
                                                    <LvIcon name="plus" size={13} />
                                                    <span>{t.deckManagerUi?.newSubdeck ?? "新建子卡组"}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    onclick={() => openMoveDeck(deck.id)}
                                                >
                                                    <LvIcon name="list" size={13} />
                                                    <span>{t.deckManagerUi?.moveToGroup ?? "移动到分组"}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    onclick={() => { mergingDeckId = deck.id; targetMergeDeckId = ""; moreMenuDeckId = null; }}
                                                >
                                                    <LvIcon name="swap" size={13} />
                                                    <span>{t.deckManagerUi?.mergeToOther ?? "合并到其他卡组"}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item"
                                                    disabled={exportBusy || (deck.size ?? 0) === 0}
                                                    onclick={() => void exportDeckShare(deck.id, deck.name)}
                                                >
                                                    <LvIcon name="download" size={13} />
                                                    <span>{t.dashboard?.ddShareBtn ?? "导出分享包"}</span>
                                                </button>
                                                <div class="lv-dm-more-divider" role="separator"></div>
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    class="lv-dm-more-item lv-dm-more-item--danger"
                                                    onclick={() => void handleDeleteDeck(deck)}
                                                >
                                                    <LvIcon name="trash" size={13} />
                                                    <span>{t.deckManagerDelete ?? "解散卡组（原笔记完整保留）"}</span>
                                                </button>
                                            </div>
                                        {/if}
                                    </div>
                                </div>
                            </div>

                            {#if mergingDeckId === deck.id}
                                <div class="lv-dm-merge-box">
                                    <span class="ft__smaller ft__on-surface">{t.deckManagerUi?.mergeToTarget ?? "合并到目标卡组："}</span>
                                    <select
                                        class="b3-select fn__flex-1"
                                        aria-label="选择合并目标卡组"
                                        bind:value={targetMergeDeckId}
                                        onchange={(e) => { targetMergeDeckId = e.currentTarget.value; }}
                                    >
                                        <option value="">{t.deckManagerUi?.selectTargetDeck ?? "选择目标卡组…"}</option>
                                        {#each deckTree.order.filter(node => node.id !== deck.id) as targetDeck (targetDeck.id)}
                                            <option value={targetDeck.id}>{`${"— ".repeat(targetDeck.depth)}${targetDeck.deck.name}`}</option>
                                        {/each}
                                    </select>
                                    <label class="lv-dm-merge-opt">
                                        <input type="checkbox" bind:checked={deleteSourceAfterMerge} class="lv-check" />
                                        <span>{t.deckManagerDeleteSourceAfterMerge ?? "合并后解散源卡组"}</span>
                                    </label>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small lv-btn-primary"
                                        disabled={!targetMergeDeckId || busy}
                                        onclick={() => handleMergeDeck(deck.id)}
                                    >{t.deckManagerUi?.confirmMerge ?? "确认合并"}</button>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small b3-button--cancel"
                                        onclick={() => { mergingDeckId = ""; targetMergeDeckId = ""; }}
                                    >{t.deckManagerUi?.cancel ?? "取消"}</button>
                                </div>
                            {/if}

                            {#if movingDeckId === deck.id}
                                <div class="lv-dm-move-box">
                                    <span class="ft__smaller ft__on-surface">{t.deckManagerUi?.moveToParent ?? "移动到父组："}</span>
                                    <select
                                        class="b3-select fn__flex-1"
                                        aria-label="选择父卡组"
                                        bind:value={targetParentId}
                                        onchange={(e) => { targetParentId = (e.currentTarget as HTMLSelectElement).value; }}
                                        disabled={busy}
                                    >
                                        <option value="">{t.deckManagerUi?.rootLayer ?? "根层（不分组）"}</option>
                                        {#each moveCandidates as candidate (candidate.id)}
                                            <option value={candidate.id}>{`${"— ".repeat(candidate.depth)}${candidate.name}`}</option>
                                        {/each}
                                    </select>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small lv-btn-primary"
                                        disabled={busy}
                                        onclick={submitMoveDeck}
                                    >{t.deckManagerUi?.confirm ?? "确认"}</button>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small b3-button--cancel"
                                        disabled={busy}
                                        onclick={() => { movingDeckId = ""; targetParentId = ""; moveError = ""; }}
                                    >{t.deckManagerUi?.cancel ?? "取消"}</button>
                                    {#if moveError}
                                        <span class="lv-dm-move-error" role="alert">{moveError}</span>
                                    {/if}
                                </div>
                            {/if}

                            {#if newChildParentId === deck.id}
                                <div class="lv-dm-tree-child-editor">
                                    <span class="ft__smaller ft__on-surface">{(t.deckManagerUi?.newChildUnder ?? "在「{name}」下新建子卡组：").replace("{name}", deck.name)}</span>
                                    <input
                                        class="b3-text-field fn__flex-1"
                                        bind:value={newChildName}
                                        placeholder="子卡组名称"
                                        aria-label={`在 ${deck.name} 下新建子卡组名称`}
                                        disabled={busy || newChildBusy}
                                        onkeydown={(e) => {
                                            if (isImeComposing(e)) return;
                                            if (e.key === "Enter") { e.preventDefault(); void submitNewChild(); }
                                            else if (e.key === "Escape") { newChildParentId = ""; newChildName = ""; }
                                        }}
                                    />
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small lv-btn-primary"
                                        disabled={busy || newChildBusy || !newChildName.trim()}
                                        onclick={submitNewChild}
                                    >{t.deckManagerUi?.create ?? "创建"}</button>
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small b3-button--cancel"
                                        disabled={busy || newChildBusy}
                                        onclick={() => { newChildParentId = ""; newChildName = ""; }}
                                    >{t.deckManagerUi?.cancel ?? "取消"}</button>
                                </div>
                            {/if}
                        </div>
                    {/if}
                {/snippet}
            </DeckTreeList>
        {:else}
            <div class="lv-dm-grid">
	                {#each filteredDecks as deck (deck.id)}
	                    {@const stats = dashboardRows.get(deck.id)}
	                    {@const ecoBadge = getDeckEcosystemBadge(deck.name)}
	                    <div class="lv-dm-deck-card" class:lv-dm-deck-card--menu-open={moreMenuDeckId === deck.id}>
	                        <!-- 卡组头部与名称 -->
	                        <div class="lv-dm-card-head">
	                            <div class="lv-dm-deck-meta">
	                                {#if editingDeckId === deck.id}
	                                    <div class="lv-dm-rename-box">
	                                        <input
	                                            class="b3-text-field"
	                                            bind:value={editingDeckName}
	                                            aria-label="修改卡组名称"
                                            onkeydown={(e) => {
                                                if (isImeComposing(e)) return;
                                                if (e.key === "Enter") handleRenameDeck(deck.id);
                                                else if (e.key === "Escape") editingDeckId = "";
                                            }}
	                                        />
	                                        <button class="b3-button b3-button--small lv-btn-primary" onclick={() => handleRenameDeck(deck.id)}>{t.deckManagerUi?.save ?? "保存"}</button>
	                                        <button class="b3-button b3-button--small b3-button--cancel" onclick={() => (editingDeckId = "")}>{t.deckManagerUi?.cancel ?? "取消"}</button>
	                                    </div>
	                                {:else}
	                                    <button
	                                        type="button"
	                                        class="lv-dm-deck-name-btn"
	                                        title={deck.name}
	                                        onclick={() => openManagerDeck?.(deck.id, deck.name)}
	                                    >
	                                        <LvIcon name="cards" size={16} />
	                                        <h3 class="lv-dm-deck-name">{deck.name}</h3>
	                                    </button>
	                                {/if}
	                                {#if pinnedDeckIds.includes(deck.id)}
	                                    <span class="lv-dm-pinned-chip" title="置顶卡组"><LvIcon name="star" size={11} /> {t.deckManagerUi?.pinned ?? "置顶"}</span>
	                                {/if}
	                                {#if deckParentPath(deck.id)}
	                                    <span class="lv-dm-parent-chip" title={`父组：${deckParentPath(deck.id)}`}>
	                                        <LvIcon name="list" size={11} /> {deckParentPath(deck.id)}
	                                    </span>
	                                {/if}
	                                {#if ecoBadge}
	                                    <span class="lv-dm-origin-chip lv-dm-origin-chip--{ecoBadge.origin}">
                                        <LvIcon name={ecoBadge.icon} size={11} /> {ecoBadge.label}
                                    </span>
                                {:else}
                                    <span class="lv-dm-origin-chip">{t.deckManagerUi?.nativeOrigin ?? "思源原生"}</span>
                                {/if}
                            </div>
                        </div>

                        <!-- 卡包数据概览指标 -->
                        <div class="lv-dm-metrics">
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">{t.deckManagerUi?.totalCards ?? "卡片总量"}</span>
                                <span class="lv-dm-metric-value">{deck.size ?? 0}</span>
                            </div>
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">{t.deckManagerUi?.reviews7d ?? "7天作答"}</span>
                                <span class="lv-dm-metric-value">{stats?.reviews7 ?? 0}</span>
                            </div>
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">{t.deckManagerUi?.retention ?? "保持率"}</span>
                                <span class="lv-dm-metric-value">{stats?.retention !== null && stats?.retention !== undefined ? `${stats.retention}%` : "—"}</span>
                            </div>
                        </div>

                        <!-- 合并模式控制 -->
                        {#if mergingDeckId === deck.id}
                            <div class="lv-dm-merge-box">
                                <span class="ft__smaller ft__on-surface">{t.deckManagerUi?.mergeToTarget ?? "合并到目标卡组："}</span>
                                <select
                                    class="b3-select fn__flex-1"
                                    aria-label="选择合并目标卡组"
                                    bind:value={targetMergeDeckId}
                                    onchange={(e) => { targetMergeDeckId = e.currentTarget.value; }}
                                >
                                    <option value="">{t.deckManagerUi?.selectTargetDeck ?? "选择目标卡组…"}</option>
                                    {#each deckTree.order.filter(node => node.id !== deck.id) as targetDeck (targetDeck.id)}
                                        <option value={targetDeck.id}>{`${"— ".repeat(targetDeck.depth)}${targetDeck.deck.name}`}</option>
                                    {/each}
                                </select>
                                <label class="lv-dm-merge-opt">
                                    <input type="checkbox" bind:checked={deleteSourceAfterMerge} class="lv-check" />
                                    <span>{t.deckManagerDeleteSourceAfterMerge ?? "合并后解散源卡组"}</span>
                                </label>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small lv-btn-primary"
                                    disabled={!targetMergeDeckId || busy}
                                    onclick={() => handleMergeDeck(deck.id)}
                                >{t.deckManagerUi?.confirmMerge ?? "确认合并"}</button>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--cancel"
                                    onclick={() => { mergingDeckId = ""; targetMergeDeckId = ""; }}
                                >{t.deckManagerUi?.cancel ?? "取消"}</button>
                            </div>
                        {/if}

                        {#if movingDeckId === deck.id}
                            <div class="lv-dm-move-box">
                                <span class="ft__smaller ft__on-surface">{t.deckManagerUi?.moveToParent ?? "移动到父组："}</span>
                                <select
                                    class="b3-select fn__flex-1"
                                    aria-label="选择父卡组"
                                    bind:value={targetParentId}
                                    onchange={(e) => { targetParentId = (e.currentTarget as HTMLSelectElement).value; }}
                                    disabled={busy}
                                >
                                    <option value="">{t.deckManagerUi?.rootLayer ?? "根层（不分组）"}</option>
                                    {#each moveCandidates as candidate (candidate.id)}
                                        <option value={candidate.id}>{`${"— ".repeat(candidate.depth)}${candidate.name}`}</option>
                                    {/each}
                                </select>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small lv-btn-primary"
                                    disabled={busy}
                                    onclick={submitMoveDeck}
                                >{t.deckManagerUi?.confirm ?? "确认"}</button>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--cancel"
                                    disabled={busy}
                                    onclick={() => { movingDeckId = ""; targetParentId = ""; moveError = ""; }}
                                >{t.deckManagerUi?.cancel ?? "取消"}</button>
                                {#if moveError}
                                    <span class="lv-dm-move-error" role="alert">{moveError}</span>
                                {/if}
                            </div>
                        {/if}

                        {#if newChildParentId === deck.id}
                            <div class="lv-dm-tree-child-editor">
                                <span class="ft__smaller ft__on-surface">{(t.deckManagerUi?.newChildUnder ?? "在「{name}」下新建子卡组：").replace("{name}", deck.name)}</span>
                                <input
                                    class="b3-text-field fn__flex-1"
                                    bind:value={newChildName}
                                    placeholder="子卡组名称"
                                    aria-label={`在 ${deck.name} 下新建子卡组名称`}
                                    disabled={busy || newChildBusy}
                                    onkeydown={(e) => {
                                        if (isImeComposing(e)) return;
                                        if (e.key === "Enter") { e.preventDefault(); void submitNewChild(); }
                                        else if (e.key === "Escape") { newChildParentId = ""; newChildName = ""; }
                                    }}
                                />
                                <button
                                    type="button"
                                    class="b3-button b3-button--small lv-btn-primary"
                                    disabled={busy || newChildBusy || !newChildName.trim()}
                                    onclick={submitNewChild}
                                >{t.deckManagerUi?.create ?? "创建"}</button>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--cancel"
                                    disabled={busy || newChildBusy}
                                    onclick={() => { newChildParentId = ""; newChildName = ""; }}
                                >{t.deckManagerUi?.cancel ?? "取消"}</button>
                            </div>
                        {/if}

                        <!-- 卡组动作栏：高频 3 主按钮 + 「更多 ▾」菜单收敛次要与管理动作 -->
                        <div class="lv-dm-card-actions">
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-primary"
                                disabled={(deck.size ?? 0) === 0}
                                onclick={() => openReviewScope?.(`deck:${deck.id}`)}
                                title="开始正式记忆复习"
                            >
                                <LvIcon name="learn" size={13} /> <span>{t.deckManagerUi?.review ?? "复习"}</span>
                            </button>
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline"
                                disabled={(deck.size ?? 0) === 0}
                                onclick={() => openReviewScope?.(`deck:${deck.id}`, true)}
                                title="突击练习（全量刷题，不记入正式智能记忆算法遗忘惩罚）"
                            >
                                <LvIcon name="zap" size={13} /> <span>{t.deckManagerUi?.cram ?? "突击"}</span>
                            </button>
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                onclick={() => openManagerDeck?.(deck.id, deck.name)}
                                title="查看并管理此卡组内的具体闪卡内容"
                            >
                                <LvIcon name="cards" size={13} /> <span>{t.deckManagerUi?.viewCards ?? "查看闪卡"}</span>
                            </button>
                            <div class="lv-dm-more-wrap" data-dm-more-root={deck.id}>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                    aria-haspopup="menu"
                                    aria-expanded={moreMenuDeckId === deck.id}
                                    aria-label={`更多操作 ${deck.name}`}
                                    onclick={(e) => toggleMoreMenu(deck.id, e)}
                                >
                                    <span>{t.deckManagerMore ?? "更多"}</span>
                                    <LvIcon name="chevron-down" size={12} />
                                </button>
                                {#if moreMenuDeckId === deck.id}
                                    <div class="lv-dm-more-menu" class:lv-dm-more-menu--up={moreMenuFlipUp} role="menu" aria-label={`${deck.name} 更多操作`} use:portalMoreMenu={deck.id}>
                                        {#if ecoBadge?.origin === "exam" && hasExamBridge}
                                            <button
                                                type="button"
                                                role="menuitem"
                                                class="lv-dm-more-item"
                                                onclick={() => { moreMenuDeckId = null; openExamModuleSafely("practice"); }}
                                            >
                                                <LvIcon name="graduation" size={13} /> <span>{t.deckManagerUi?.examDesk ?? "考试台"}</span>
                                            </button>
                                        {/if}
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            class:lv-btn-pinned={pinnedDeckIds.includes(deck.id)}
                                            onclick={() => { handleTogglePin(deck.id); moreMenuDeckId = null; }}
                                        >
                                            <LvIcon name="star" size={13} />
                                            <span>{pinnedDeckIds.includes(deck.id) ? "取消置顶" : "置顶卡组"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            onclick={() => { editingDeckId = deck.id; editingDeckName = deck.name; moreMenuDeckId = null; }}
                                        >
                                            <LvIcon name="edit" size={13} />
                                            <span>{t.deckManagerRename ?? "重命名"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            onclick={() => openNewChild(deck.id)}
                                        >
                                            <LvIcon name="plus" size={13} />
                                            <span>{t.deckManagerUi?.newSubdeck ?? "新建子卡组"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            onclick={() => openMoveDeck(deck.id)}
                                        >
                                            <LvIcon name="list" size={13} />
                                            <span>{t.deckManagerUi?.moveToGroup ?? "移动到分组"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            onclick={() => { mergingDeckId = deck.id; targetMergeDeckId = ""; moreMenuDeckId = null; }}
                                        >
                                            <LvIcon name="swap" size={13} />
                                            <span>{t.deckManagerUi?.mergeToOther ?? "合并到其他卡组"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            disabled={exportBusy || (deck.size ?? 0) === 0}
                                            onclick={() => void exportDeckShare(deck.id, deck.name)}
                                        >
                                            <LvIcon name="download" size={13} />
                                            <span>{t.dashboard?.ddShareBtn ?? "导出分享包"}</span>
                                        </button>
                                        <div class="lv-dm-more-divider" role="separator"></div>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item lv-dm-more-item--danger"
                                            onclick={() => void handleDeleteDeck(deck)}
                                        >
                                            <LvIcon name="trash" size={13} />
                                            <span>{t.deckManagerDelete ?? "解散卡组（原笔记完整保留）"}</span>
                                        </button>
                                    </div>
                                {/if}
                            </div>
                        </div>
                    </div>
                {/each}
            </div>
        {/if}
    {/if}
</div>

<style>
    .lv-deck-manager {
        padding: var(--lv-sp-4);
        max-width: 1200px;
        margin: 0 auto;
        overflow: visible;
    }
    .lv-dm-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-3);
        margin-bottom: var(--lv-sp-4);
        padding-bottom: var(--lv-sp-3);
        border-bottom: 1px solid var(--lv-border);
    }
    .lv-dm-title {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        margin: 0 0 2px;
        font-size: var(--lv-type-display-size, 24px);
        font-weight: var(--lv-fw-heading, 600);
        line-height: var(--lv-lh-title, 1.35);
        letter-spacing: -0.025em;
        color: var(--lv-color-text);
    }
    .lv-dm-subtitle {
        margin: 0;
        font-size: 12px;
        color: var(--lv-color-text-muted);
    }
    .lv-dm-stats-pills {
        display: flex;
        align-items: center;
        gap: 6px;
    }
    .lv-dm-stat-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: var(--lv-r-tag);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        font-size: 12px;
        strong {
            font-size: 13px;
        }
    }
    .lv-dm-stat-pill--warn {
        border-color: color-mix(in srgb, var(--lv-color-warning) 50%, transparent);
        background: color-mix(in srgb, var(--lv-color-warning) 12%, transparent);
        color: var(--lv-color-warning);
    }
    .lv-dm-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-4);
    }
    .lv-dm-actions {
        display: flex;
        align-items: center;
        gap: 8px;
    }
    .lv-dm-filters {
        display: flex;
        align-items: center;
        gap: 8px;
    }
    .lv-dm-segmented {
        display: inline-flex;
        padding: 2px;
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        gap: 2px;
    }
    .lv-dm-segment-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 28px;
        padding: 3px 12px;
        border-radius: calc(var(--lv-r-m) - 2px);
        font-size: var(--lv-type-caption-size);
        border: none;
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
        touch-action: manipulation;
        transition: background var(--lv-t-fast) ease, color var(--lv-t-fast) ease;
    }
    @media (max-width: 640px) {
        .lv-dm-segment-btn {
            min-height: 44px;
            padding: 4px 8px;
        }
        .lv-dm-actions .b3-button {
            min-height: 44px;
        }
    }
    .lv-dm-segment-btn-active {
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-bold);
    }
    .lv-dm-segment-btn--highlight {
        color: var(--lv-color-warning);
    }
    .lv-dm-search-input {
        width: 160px;
        font-size: var(--lv-type-caption-size);
    }
    .lv-dm-new-card-row {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: var(--lv-sp-3);
        padding: 10px 14px;
        background: var(--lv-primary-soft);
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
    }
    .lv-dm-discovered-section {
        margin-bottom: var(--lv-sp-4);
        padding: 14px 16px;
        border-radius: var(--lv-r-l);
        background: color-mix(in srgb, var(--lv-color-warning) 6%, var(--lv-color-surface));
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 30%, transparent);
    }
    .lv-dm-discovered-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 12px;
    }
    .lv-dm-discovered-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--lv-color-warning);
        font-size: 13px;
        font-weight: 600;
    }
    .lv-dm-discovered-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
        gap: var(--lv-sp-2);
    }
    .lv-dm-discovered-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
    }
    .lv-chip-source {
        font-size: 12px;
        padding: 1px 5px;
        border-radius: 3px;
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
    }
    .lv-dm-disc-sample {
        color: var(--lv-color-text-muted);
        display: inline-block;
        max-width: 140px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        vertical-align: bottom;
    }
    .lv-dm-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(308px, 100%), 1fr));
        gap: var(--lv-sp-3);
    }
    .lv-dm-deck-card {
        position: relative;
        padding: 14px 16px;
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-1);
        display: flex;
        flex-direction: column;
        gap: 10px;
        transition: border-color 0.15s ease;
        &:hover {
            border-color: var(--lv-primary-border);
        }
    }
    .lv-dm-deck-card--menu-open {
        z-index: 25;
    }
    .lv-dm-deck-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        min-width: 0;
        gap: 8px;
    }
    .lv-dm-deck-name-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: transparent;
        border: none;
        padding: 0;
        cursor: pointer;
        text-align: left;
        min-width: 0;
        flex: 1 1 0;
    }
    .lv-dm-deck-name {
        margin: 0;
        font-size: 15px;
        color: var(--lv-color-text);
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        &:hover {
            color: var(--lv-color-brand);
        }
    }
    .lv-dm-pinned-chip {
        font-size: 12px;
        padding: 1px 6px;
        border-radius: 4px;
        background: color-mix(in srgb, var(--b3-theme-primary) 15%, transparent);
        color: var(--b3-theme-primary);
        font-weight: 600;
        display: inline-flex;
        align-items: center;
        gap: 3px;
        white-space: nowrap;
        flex-shrink: 0;
    }
    .lv-dm-parent-chip {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
        padding: 1px 6px;
        border-radius: 4px;
        background: color-mix(in srgb, var(--lv-color-brand) 9%, transparent);
        color: var(--lv-color-brand);
        flex-shrink: 0;
    }
    .lv-btn-pinned {
        color: var(--lv-color-warning) !important;
    }
    .lv-dm-sort-select {
        height: 30px;
        min-height: 30px;
        line-height: 28px;
        font-size: 12px;
        padding: 0 6px;
        max-width: 105px;
    }
    .lv-dm-origin-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        font-size: 12px;
        padding: 1px 6px;
        border-radius: 4px;
        background: color-mix(in srgb, var(--lv-color-text-muted) 15%, transparent);
        color: var(--lv-color-text-muted);
        flex-shrink: 0;
    }
    .lv-dm-metrics {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 12px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-border) 25%, var(--lv-color-surface));
    }
    .lv-dm-metric {
        display: flex;
        flex-direction: column;
        align-items: center;
    }
    .lv-dm-metric-label {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
    }
    .lv-dm-metric-value {
        font-size: 14px;
        font-weight: var(--lv-fw-bold);
        color: var(--lv-color-text);
    }
    .lv-dm-merge-box,
    .lv-dm-move-box,
    .lv-dm-rename-box {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 6px;
        background: var(--lv-primary-soft);
        border-radius: var(--lv-r-s);
    }
    .lv-dm-move-error {
        flex: 1 1 100%;
        color: var(--lv-color-error, #b42318);
        font-size: var(--lv-type-meta-size);
    }
    .lv-dm-merge-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        cursor: pointer;
        user-select: none;
    }
    .lv-dm-card-actions {
        display: flex;
        flex-wrap: nowrap;
        align-items: center;
        gap: 4px;
        margin-top: auto;
        padding-top: 6px;
        border-top: 1px solid var(--lv-border);

        .b3-button {
            flex: 0 0 auto;
            white-space: nowrap;
            padding: 3px 8px;
            gap: 4px;
        }
    }
    .lv-dm-more-wrap {
        position: relative;
        margin-left: auto;
    }
    .lv-dm-more-menu {
        position: absolute;
        right: 0;
        top: calc(100% + 6px);
        z-index: 30;
        min-width: 224px;
        max-width: min(260px, calc(100vw - 32px));
        padding: 6px;
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        box-shadow: var(--lv-shadow-2);
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .lv-dm-more-menu--up {
        top: auto;
        bottom: calc(100% + 6px);
    }
    .lv-dm-more-item {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 7px 10px;
        border: none;
        border-radius: var(--lv-r-s);
        background: transparent;
        color: var(--lv-color-text);
        font-size: 12.5px;
        text-align: left;
        cursor: pointer;
        &:hover:not(:disabled) {
            background: var(--lv-primary-soft);
            color: var(--lv-color-brand);
        }
        &:disabled {
            opacity: 0.45;
            cursor: not-allowed;
        }
    }
    .lv-dm-more-item--danger {
        color: var(--lv-color-danger);
    }
    .lv-dm-more-item--danger:hover:not(:disabled) {
        background: color-mix(in srgb, var(--lv-color-danger) 10%, transparent);
        color: var(--lv-color-danger);
    }
    .lv-dm-more-divider {
        height: 1px;
        margin: 4px 6px;
        background: var(--lv-border);
    }
    @media (max-width: 680px), (pointer: coarse) {
        .lv-dm-more-item {
            min-height: 44px;
            padding: 10px 12px;
        }
    }
    .lv-dm-error-banner {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-bottom: var(--lv-sp-3);
        padding: 8px 12px;
        background: color-mix(in srgb, var(--lv-color-danger) 10%, var(--lv-color-surface));
        color: var(--lv-color-danger);
        border-radius: var(--lv-r-m);
        font-size: var(--lv-type-caption-size);
    }
    .lv-dm-loading,
    .lv-dm-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        padding: 48px 16px;
        color: var(--lv-color-text-muted);
    }

    @media (max-width: 560px) {
        .lv-deck-manager {
            padding: var(--lv-sp-3);
        }
        .lv-dm-header {
            gap: var(--lv-sp-2);
            margin-bottom: var(--lv-sp-3);
            padding-bottom: var(--lv-sp-2);
        }
        .lv-dm-stats-pills {
            flex-wrap: wrap;
        }
        .lv-dm-toolbar {
            flex-direction: column;
            align-items: stretch;
            gap: 8px;
            margin-bottom: var(--lv-sp-2);
        }
        /* 闪卡-23：工具区固定 ≤2 排（操作横滑 1 排 + 筛选 1 排），不再折成 4–5 排挤压首屏 */
        .lv-dm-actions {
            flex-wrap: nowrap;
            gap: 8px;
            overflow-x: auto;
            scrollbar-width: none;
            &::-webkit-scrollbar { display: none; }
            > :global(*) { flex: 0 0 auto; }
            .b3-button { min-height: 44px; white-space: nowrap; }
        }
        .lv-dm-filters {
            flex-wrap: nowrap;
            width: 100%;
            min-width: 0;
            gap: 8px;
            overflow-x: auto;
            scrollbar-width: none;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-segmented {
            display: flex;
            width: auto;
            max-width: none;
            flex: 0 0 auto;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-view-switch { width: auto; flex: 0 0 auto; }
        .lv-dm-segment-btn {
            flex: none;
            white-space: nowrap;
            min-height: 44px;
        }
        .lv-dm-search-input {
            flex: 1 1 86px;
            min-width: 76px;
            width: auto;
            min-height: 44px;
        }
        .lv-dm-sort-select {
            flex: none;
            max-width: 102px;
            height: 44px;
            min-height: 44px;
            line-height: 42px;
        }
        .lv-dm-discovered-head {
            flex-wrap: wrap;
            gap: var(--lv-sp-2);
        }
        .lv-dm-deck-card {
            padding: var(--lv-sp-3);
        }
        .lv-dm-card-actions {
            flex-wrap: wrap;
            gap: var(--lv-sp-1);
        }
    }

    @container lv-hub (max-width: 560px) {
        .lv-deck-manager {
            padding: var(--lv-sp-3);
        }
        .lv-dm-header {
            gap: var(--lv-sp-2);
            margin-bottom: var(--lv-sp-3);
            padding-bottom: var(--lv-sp-2);
        }
        .lv-dm-stats-pills {
            flex-wrap: wrap;
        }
        .lv-dm-toolbar {
            flex-direction: column;
            align-items: stretch;
            gap: 8px;
            margin-bottom: var(--lv-sp-2);
        }
        /* 闪卡-23：工具区固定 ≤2 排（操作横滑 1 排 + 筛选 1 排），不再折成 4–5 排挤压首屏 */
        .lv-dm-actions {
            flex-wrap: nowrap;
            gap: 8px;
            overflow-x: auto;
            scrollbar-width: none;
            &::-webkit-scrollbar { display: none; }
            > :global(*) { flex: 0 0 auto; }
            .b3-button { min-height: 44px; white-space: nowrap; }
        }
        .lv-dm-filters {
            flex-wrap: nowrap;
            width: 100%;
            min-width: 0;
            gap: 8px;
            overflow-x: auto;
            scrollbar-width: none;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-segmented {
            display: flex;
            width: auto;
            max-width: none;
            flex: 0 0 auto;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-view-switch { width: auto; flex: 0 0 auto; }
        .lv-dm-segment-btn {
            flex: none;
            white-space: nowrap;
            min-height: 44px;
        }
        .lv-dm-search-input {
            flex: 1 1 86px;
            min-width: 76px;
            width: auto;
            min-height: 44px;
        }
        .lv-dm-sort-select {
            flex: none;
            max-width: 102px;
            height: 44px;
            min-height: 44px;
            line-height: 42px;
        }
        .lv-dm-discovered-head {
            flex-wrap: wrap;
            gap: var(--lv-sp-2);
        }
        .lv-dm-deck-card {
            padding: var(--lv-sp-3);
        }
        .lv-dm-card-actions {
            flex-wrap: wrap;
            gap: var(--lv-sp-1);
        }
    }

    .lv-dm-view-switch .lv-dm-segment-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
    }
    .lv-dm-tree-hint {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        margin-bottom: var(--lv-sp-3);
        padding: 8px 12px;
        border: 1px dashed var(--lv-border);
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-primary-soft) 55%, var(--lv-color-surface));
        color: var(--lv-color-text-muted);
        font-size: 12px;
        line-height: 1.5;
    }
    .lv-dm-tree-hint :global(.lv-icon) {
        flex: 0 0 auto;
        margin-top: 1px;
        color: var(--lv-color-brand);
    }
    .lv-dm-tree-hint-text { flex: 1 1 auto; min-width: 0; }
    .lv-dm-tree-hint-close {
        flex: 0 0 auto;
        display: inline-grid;
        place-items: center;
        width: 32px;
        height: 32px;
        min-width: 32px;
        min-height: 32px;
        margin: -7px -6px -7px 0;
        padding: 0;
        border: 0;
        border-radius: var(--lv-r-s);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
        touch-action: manipulation;
        &:hover { background: var(--lv-primary-soft); color: var(--lv-color-brand); }
        &:focus-visible { outline: none; box-shadow: var(--lv-focus-ring); }
    }
    /* 树根/缩进/箭头由 DeckTreeList 统一承担；这里只保目录树的纵向间距（style 传参）。 */
    .lv-dm-tree-row {
        position: relative;
        flex: 1 1 auto;
        gap: 4px;
        min-width: 0;
        /* DeckTreeList 的外层缩进只推 9px；卡片内部再消费同值，合计每层 18px 可见缩进。 */
        padding: 6px 8px 6px calc(8px + var(--lv-deck-tree-indent, 0px));
        overflow: visible;
    }
    /* 层级只由 DeckTreeList 的统一缩进 + 展开箭头表达；不再给嵌套行铺重复竖条背景。 */
    .lv-dm-tree-main {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        /* 缩进由 DeckTreeList 的行容器统一施加，内容层不再二次缩进。 */
    }
    /* 展开箭头由 DeckTreeList 渲染（twistyClass 保留 lv-dm-tree-twisty 作为定位钩子）。 */
    .lv-dm-tree-name-btn {
        flex: 1 1 160px;
        min-width: 0;
    }
    .lv-dm-tree-name-btn .lv-dm-deck-name {
        display: block;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-dm-tree-counts {
        flex: 0 0 auto;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        line-height: 1.4;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
    }
    .lv-dm-tree-sub {
        opacity: 0.82;
    }
    .lv-dm-tree-row .lv-dm-card-actions {
        flex: 0 0 auto;
        flex-wrap: nowrap;
        margin-top: 0;
        padding-top: 0;
        border-top: 0;
    }
    .lv-dm-tree-rename {
        flex: 1 1 260px;
        min-width: 0;
    }
    .lv-dm-tree-child-editor {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 6px;
        border-radius: var(--lv-r-s);
        background: var(--lv-primary-soft);
    }
    .lv-dm-tree-child-editor .b3-text-field {
        min-width: 120px;
    }
    @media (max-width: 768px) {
        .lv-dm-tree-row .lv-dm-card-actions {
            box-sizing: border-box;
            flex-wrap: wrap;
            width: 100%;
            padding-left: 0;
        }
        .lv-dm-tree-row .lv-dm-card-actions .b3-button,
        .lv-dm-tree-child-editor .b3-button {
            min-height: 44px;
        }
        .lv-dm-tree-child-editor .b3-text-field {
            min-height: 44px;
        }
        .lv-dm-tree-main {
            flex-wrap: wrap;
        }
        .lv-dm-tree-name-btn {
            flex: 1 1 140px;
            min-height: 44px;
        }
        .lv-dm-tree-counts {
            margin-left: 0;
        }
    }
    @media (max-width: 680px), (pointer: coarse) {
        .lv-dm-tree-hint-close {
            width: 44px;
            height: 44px;
            min-width: 44px;
            min-height: 44px;
            margin: -13px -8px -13px 0;
        }
    }
</style>
