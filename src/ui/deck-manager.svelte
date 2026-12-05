<script lang="ts">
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
        createReviewSetOrRiffDeck,
        renameReviewSetOrRiffDeck,
        removeReviewSetOrRiffDeck,
        getV2MigrationNotice,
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
        findEmptyDecks,
        loadPinnedDeckIds,
        togglePinnedDeckId,
        sortDecksWithPins,
        getDeckEcosystemBadge,
        type DeckSortMode,
        type DiscoveredLegacyDeck,
        type RawScannedBlock,
    } from "@/core/deck-management";
    import { buildDeckDashboard, type DeckDashboardRow, type DeckDashDue } from "@/core/deck-dashboard";
    import {
        buildDeckTree,
        getDeckBreadcrumb,
        getDeckSubtreeIDs,
        normalizeDeckParentMap,
        pruneDeckParentMap,
        setDeckParent,
        type DeckParentMap,
    } from "@/core/deck-tree";
    import { exportLvCardsDeckPackage, LvCardsExportError } from "@/core/lvcards-export";
    import { downloadFile } from "@/core/data-transfer";
    import { localDate } from "@/core/revlog";
    import { friendlyError } from "@/api/errors";
    import { getBridgeSafely, openExamModuleSafely } from "@/libs/ecosystem-bridge-kit";
    import LvIcon from "./kit/LvIcon.svelte";

    interface Props {
        i18n: any;
        openReviewScope?: (scope: string, cram?: boolean) => void;
        openManagerDeck?: (deckID: string, deckName: string) => void;
        getRevlog?: () => any;
        openQuickCard?: () => void;
        getV2State?: () => FlashcardV2State | null;
        /** 卡组树父子映射；未提供时本页只做临时分组。 */
        deckParentMap?: DeckParentMap;
        /** 持久化父子映射；失败时应抛错。 */
        saveDeckParentMap?: (map: DeckParentMap) => void | Promise<void>;
    }

    let {
        i18n,
        openReviewScope,
        openManagerDeck,
        getRevlog,
        openQuickCard,
        getV2State,
        deckParentMap,
        saveDeckParentMap,
    }: Props = $props();

    const t = $derived(i18n);
    const hasExamBridge = $derived(Boolean(getBridgeSafely("exam")));

    let loading = $state(true);
    let scanning = $state(false);
    let busy = $state(false);
    let errorMsg = $state("");
    let noticeMsg = $state("");

    let decks = $state<RiffDeck[]>([]);
    let discoveredLegacy = $state<DiscoveredLegacyDeck[]>([]);
    let dashboardRows = $state<Map<string, DeckDashboardRow>>(new Map());
    // svelte-ignore state_referenced_locally -- 宿主 prop 只取初值，后续由本页 setDeckParent 更新。
    let parentMap = $state<DeckParentMap>(normalizeDeckParentMap(deckParentMap));
    const deckTree = $derived(buildDeckTree(decks, parentMap));
    let movingDeckId = $state("");
    let targetParentId = $state("");
    let moveError = $state("");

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

    async function submitMoveDeck(): Promise<void> {
        if (!movingDeckId || busy) return;
        const result = setDeckParent(parentMap, movingDeckId, targetParentId || null);
        if (result.ok) {
            const previous = parentMap;
            busy = true;
            try {
                parentMap = result.parentMap;
                await saveDeckParentMap?.(result.parentMap);
                movingDeckId = "";
                targetParentId = "";
                moveError = "";
                showMessage("卡组分组已更新", 1800, "info");
            } catch (e: any) {
                parentMap = previous;
                moveError = e?.message ?? "保存卡组分组失败";
            } finally {
                busy = false;
            }
        } else {
            moveError = "message" in result ? result.message : "无法设置卡组分组。";
        }
    }

    async function syncParentMapToDecks(): Promise<void> {
        const next = pruneDeckParentMap(parentMap, decks.map(d => d.id));
        if (JSON.stringify(next) === JSON.stringify(parentMap)) return;
        parentMap = next;
        try {
            await saveDeckParentMap?.(next);
        } catch {
            // 清理失败不回滚树；下次保存会重试。
        }
    }

    let filterMode = $state<"all" | "active" | "empty" | "legacy">("all");
    let searchText = $state("");
    let pinnedDeckIds = $state<string[]>(loadPinnedDeckIds());
    let sortMode = $state<DeckSortMode>("default");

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
    let exportBusy = $state(false);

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

    function toggleMoreMenu(deckId: string, e: MouseEvent) {
        e.stopPropagation();
        if (moreMenuDeckId === deckId) {
            moreMenuDeckId = null;
            return;
        }
        const btn = e.currentTarget as HTMLElement | null;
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
        moreMenuDeckId = null;
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (e.key === "Escape" && moreMenuDeckId && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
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
            const { pkgJson, cards } = await exportLvCardsDeckPackage(
                { id: deckID, name: deckName },
                (id, page, pageSize) => queryCardsDualTrack({ v2State, deckID: id, page, pageSize }),
                sqlQuery,
            );
            downloadFile(`${deckName}-${localDate(Date.now())}.lvcards`, pkgJson, "application/json");
            const qaCount = cards.filter(l => l.kind === "qa" || l.kind === "code" || l.kind === "list").length;
            const clozeCount = cards.filter(l => l.kind === "cloze").length;
            const doneMsg = (t.dashboard?.ddShareDone ?? "分享包已导出：问答 ${qa} · 挖空 ${c}")
                .replace("${qa}", String(qaCount))
                .replace("${c}", String(clozeCount));
            showMessage(doneMsg, 2500, "info");
        } catch (e) {
            if (e instanceof LvCardsExportError && e.code === "empty-deck") {
                showMessage(t.dashboard?.ddShareEmpty ?? "该卡组暂无卡片", 2000, "info");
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
            errorMsg = e?.message ?? String(e);
        } finally {
            if (seq === loadDecksSeq) {
                loading = false;
            }
        }
    }

    /**
     * 智能扫描思源全库存量与第三方插件卡包
     */
    async function scanLegacyAndForeignDecks() {
        if (scanning) return;
        scanning = true;
        noticeMsg = "";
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
                discoveredLegacy = discoverLegacyDecks(rawBlocks, decks);
                if (discoveredLegacy.length > 0) {
                    noticeMsg = `扫描完成：发现 ${discoveredLegacy.length} 个存量/第三方插件卡组资产，可一键接入`;
                } else {
                    noticeMsg = "全库扫描完毕：当前所有闪卡已全部规范纳入原生卡组！";
                }
            }
        } catch (e: any) {
            errorMsg = `扫描存量卡组失败：${e?.message ?? String(e)}`;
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
            showMessage(`已将「${res.deckName}」（${res.addedCount} 张卡）成功接入小驴闪卡！`, 3000, "info");
            discoveredLegacy = discoveredLegacy.filter(d => d.name !== item.name);
            await loadDecks();
        } catch (e: any) {
            errorMsg = `接入卡组失败：${e?.message ?? String(e)}`;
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
            showMessage(`成功全部接入 ${deckCount} 个存量卡组，共计 ${totalCards} 张闪卡！`, 3500, "info");
            discoveredLegacy = [];
            await loadDecks();
        } catch (e: any) {
            errorMsg = `批量接入失败：${e?.message ?? String(e)}`;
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
            showMessage(`卡组「${name}」已创建`, 2000, "info");
            await loadDecks();
        } catch (e: any) {
            errorMsg = `创建卡组失败：${e?.message ?? String(e)}`;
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
            showMessage("卡组名称已更新", 2000, "info");
            await loadDecks();
        } catch (e: any) {
            errorMsg = `重命名失败：${e?.message ?? String(e)}`;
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
            (t.deckManagerDelete ?? "解散卡组（原笔记完整保留）") + `：${deck.name}`,
            (t.deckManagerDeletePrompt ?? "确定要解散卡组「${name}」吗？").replace("${name}", deck.name)
                + "\n\n" + (t.deckManagerDeleteSafeNote ?? "注意：仅解除卡组关联，原笔记中的卡片块完整保留在正文中，不会删除任何笔记内容。"),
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
            showMessage(`卡组「${deck.name}」已解散（原笔记完整保留）`, 2000, "info");
            await loadDecks();
            await syncParentMapToDecks();
        } catch (e: any) {
            errorMsg = `解散卡组失败：${e?.message ?? String(e)}`;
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
            const res = await mergeRiffDecks(sourceDeckId, targetMergeDeckId, {
                getRiffCards: isV2
                    ? (id, page, pageSize) => queryCardsDualTrack({ v2State, deckID: id, page, pageSize })
                    : getRiffCards,
                addRiffCards: (deckID, blockIDs) => enrollDeckCardsForTrack(v2State, deckID, blockIDs) as Promise<any>,
                removeRiffDeck: isV2 ? (deckID) => removeReviewSetOrRiffDeck(v2State, deckID) : removeRiffDeck,
            }, { deleteSourceDeck: deleteSourceAfterMerge });
            showMessage((t.deckManagerMergedNotice ?? "已将 ${n} 张卡片合并至目标卡组").replace("${n}", String(res.mergedCount)), 3000, "info");
            mergingDeckId = "";
            targetMergeDeckId = "";
            await loadDecks();
            await syncParentMapToDecks();
        } catch (e: any) {
            errorMsg = `合并卡组失败：${e?.message ?? String(e)}`;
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
            showMessage("当前没有需要清理的空卡组", 2000, "info");
            return;
        }
        const confirmed = await askConfirm(
            t.deckManagerCleanEmpty ?? "清理空卡组",
            `检测到 ${emptyDecks.length} 个卡片数为 0 的冗余空卡组（${emptyDecks.map(d => d.name).join("、")}），确定要批量清理吗？`,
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
            showMessage(`已清理 ${emptyDecks.length} 个空卡组`, 2500, "info");
            await loadDecks();
            await syncParentMapToDecks();
        } catch (e: any) {
            errorMsg = `清理空卡组失败：${e?.message ?? String(e)}`;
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
        return sortDecksWithPins(list, pinnedDeckIds, sortMode);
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
                    <LvIcon name="edit" size={13} /> <span>新建闪卡</span>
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
                bind:value={sortMode}
                aria-label="卡组排序方案"
            >
                <option value="default">默认排序</option>
                <option value="size-desc">卡片最多</option>
                <option value="name-asc">名称 A-Z</option>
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
                onkeydown={(e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === "Enter") handleCreateDeck(); }}
            />
            <button
                type="button"
                class="b3-button b3-button--small lv-btn-primary"
                disabled={!newDeckName.trim() || busy}
                onclick={handleCreateDeck}
            >创建</button>
            <button
                type="button"
                class="b3-button b3-button--small b3-button--cancel"
                onclick={() => { showNewDeckInput = false; newDeckName = ""; }}
            >取消</button>
        </div>
    {/if}

    <!-- 提示与错误通知 -->
    {#if errorMsg}
        <div class="lv-dm-error-banner" role="alert">
            <LvIcon name="warning" size={14} /> <span>{errorMsg}</span>
        </div>
    {/if}
    {#if noticeMsg}
        <div class="lv-dm-notice-banner" role="status">
            <LvIcon name="check" size={14} /> <span>{noticeMsg}</span>
        </div>
    {/if}

    <!-- 扫描发现的存量与第三方插件卡组接入区 -->
    {#if discoveredLegacy.length > 0 && (filterMode === "all" || filterMode === "legacy")}
        <section class="lv-dm-discovered-section" aria-label="待接入存量卡组">
            <div class="lv-dm-discovered-head">
                <div class="lv-dm-discovered-title">
                    <LvIcon name="zap" size={15} />
                    <strong>发现 {discoveredLegacy.length} 个思源存量 / 第三方插件卡组（可一键同步接入）</strong>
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
                                包含 {item.blockIDs.length} 张闪卡
                                {#if item.sampleBlockContent}
                                    <span class="lv-dm-disc-sample" title={item.sampleBlockContent}>· 样例：{item.sampleBlockContent}</span>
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
                <LvIcon name="refresh" size={18} /> <span>正在加载卡组列表…</span>
            </div>
        {:else if filteredDecks.length === 0}
            <div class="lv-dm-empty">
                <LvIcon name="cards" size={32} />
                <p>未找到符合条件的卡组</p>
                <button
                    type="button"
                    class="b3-button b3-button--small lv-btn-primary"
                    onclick={() => (showNewDeckInput = true)}
                >新建第一个卡组</button>
            </div>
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
                                                if (e.isComposing || e.keyCode === 229) return;
                                                if (e.key === "Enter") handleRenameDeck(deck.id);
                                                else if (e.key === "Escape") editingDeckId = "";
                                            }}
	                                        />
	                                        <button class="b3-button b3-button--small lv-btn-primary" onclick={() => handleRenameDeck(deck.id)}>保存</button>
	                                        <button class="b3-button b3-button--small b3-button--cancel" onclick={() => (editingDeckId = "")}>取消</button>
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
	                                    <span class="lv-dm-pinned-chip" title="置顶卡组"><LvIcon name="star" size={11} /> 置顶</span>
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
                                    <span class="lv-dm-origin-chip">思源原生</span>
                                {/if}
                            </div>
                        </div>

                        <!-- 卡包数据概览指标 -->
                        <div class="lv-dm-metrics">
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">卡片总量</span>
                                <span class="lv-dm-metric-value">{deck.size ?? 0}</span>
                            </div>
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">7天作答</span>
                                <span class="lv-dm-metric-value">{stats?.reviews7 ?? 0}</span>
                            </div>
                            <div class="lv-dm-metric">
                                <span class="lv-dm-metric-label">保持率</span>
                                <span class="lv-dm-metric-value">{stats?.retention !== null && stats?.retention !== undefined ? `${stats.retention}%` : "—"}</span>
                            </div>
                        </div>

                        <!-- 合并模式控制 -->
                        {#if mergingDeckId === deck.id}
                            <div class="lv-dm-merge-box">
                                <span class="ft__smaller ft__on-surface">合并到目标卡组：</span>
                                <select
                                    class="b3-select fn__flex-1"
                                    aria-label="选择合并目标卡组"
                                    bind:value={targetMergeDeckId}
                                    onchange={(e) => { targetMergeDeckId = e.currentTarget.value; }}
                                >
                                    <option value="">选择目标卡组…</option>
                                    {#each decks.filter(d => d.id !== deck.id) as targetDeck (targetDeck.id)}
                                        <option value={targetDeck.id}>{targetDeck.name}</option>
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
                                >确认合并</button>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--cancel"
                                    onclick={() => { mergingDeckId = ""; targetMergeDeckId = ""; }}
                                >取消</button>
                            </div>
                        {/if}

                        {#if movingDeckId === deck.id}
                            <div class="lv-dm-move-box">
                                <span class="ft__smaller ft__on-surface">移动到父组：</span>
                                <select
                                    class="b3-select fn__flex-1"
                                    aria-label="选择父卡组"
                                    bind:value={targetParentId}
                                    disabled={busy}
                                >
                                    <option value="">根层（不分组）</option>
                                    {#each moveCandidates as candidate (candidate.id)}
                                        <option value={candidate.id}>{`${"— ".repeat(candidate.depth)}${candidate.name}`}</option>
                                    {/each}
                                </select>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small lv-btn-primary"
                                    disabled={busy}
                                    onclick={submitMoveDeck}
                                >确认</button>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--cancel"
                                    disabled={busy}
                                    onclick={() => { movingDeckId = ""; targetParentId = ""; moveError = ""; }}
                                >取消</button>
                                {#if moveError}
                                    <span class="lv-dm-move-error" role="alert">{moveError}</span>
                                {/if}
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
                                <LvIcon name="learn" size={13} /> <span>复习</span>
                            </button>
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline"
                                disabled={(deck.size ?? 0) === 0}
                                onclick={() => openReviewScope?.(`deck:${deck.id}`, true)}
                                title="突击练习（全量刷题，不记入正式智能记忆算法遗忘惩罚）"
                            >
                                <LvIcon name="zap" size={13} /> <span>突击</span>
                            </button>
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                onclick={() => openManagerDeck?.(deck.id, deck.name)}
                                title="查看并管理此卡组内的具体闪卡内容"
                            >
                                <LvIcon name="cards" size={13} /> <span>查看闪卡</span>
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
                                    <div class="lv-dm-more-menu" class:lv-dm-more-menu--up={moreMenuFlipUp} role="menu" aria-label={`${deck.name} 更多操作`}>
                                        {#if ecoBadge?.origin === "exam" && hasExamBridge}
                                            <button
                                                type="button"
                                                role="menuitem"
                                                class="lv-dm-more-item"
                                                onclick={() => { moreMenuDeckId = null; openExamModuleSafely("practice"); }}
                                            >
                                                <LvIcon name="graduation" size={13} /> <span>考试台</span>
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
                                            onclick={() => openMoveDeck(deck.id)}
                                        >
                                            <LvIcon name="list" size={13} />
                                            <span>移动到分组</span>
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            class="lv-dm-more-item"
                                            onclick={() => { mergingDeckId = deck.id; targetMergeDeckId = ""; moreMenuDeckId = null; }}
                                        >
                                            <LvIcon name="swap" size={13} />
                                            <span>合并到其他卡组</span>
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
            min-height: 36px;
            padding: 4px 14px;
        }
        .lv-dm-actions .b3-button {
            min-height: 38px;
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
        font-size: 10px;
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
        font-size: 10px;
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
        font-size: 10px;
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
        font-size: 10px;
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
        font-size: 11px;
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
        font-size: 11px;
    }
    .lv-dm-merge-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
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
    .lv-dm-notice-banner {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-bottom: var(--lv-sp-3);
        padding: 8px 12px;
        background: color-mix(in srgb, var(--lv-color-success) 10%, var(--lv-color-surface));
        color: var(--lv-color-success);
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
            gap: var(--lv-sp-2);
            margin-bottom: var(--lv-sp-3);
        }
        .lv-dm-actions {
            flex-wrap: wrap;
            gap: var(--lv-sp-2);
        }
        .lv-dm-filters {
            flex-wrap: wrap;
            width: 100%;
            min-width: 0;
            gap: var(--lv-sp-2);
        }
        .lv-dm-segmented {
            display: flex;
            width: 100%;
            max-width: 100%;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-segment-btn {
            flex: none;
            white-space: nowrap;
        }
        .lv-dm-search-input {
            flex: 1 1 140px;
            min-width: 0;
            width: auto;
        }
        .lv-dm-sort-select {
            flex: none;
            max-width: 118px;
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
            gap: var(--lv-sp-2);
            margin-bottom: var(--lv-sp-3);
        }
        .lv-dm-actions {
            flex-wrap: wrap;
            gap: var(--lv-sp-2);
        }
        .lv-dm-filters {
            flex-wrap: wrap;
            width: 100%;
            min-width: 0;
            gap: var(--lv-sp-2);
        }
        .lv-dm-segmented {
            display: flex;
            width: 100%;
            max-width: 100%;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            &::-webkit-scrollbar { display: none; }
        }
        .lv-dm-segment-btn {
            flex: none;
            white-space: nowrap;
        }
        .lv-dm-search-input {
            flex: 1 1 140px;
            min-width: 0;
            width: auto;
        }
        .lv-dm-sort-select {
            flex: none;
            max-width: 118px;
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
</style>
