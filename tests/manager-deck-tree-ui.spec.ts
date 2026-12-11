import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

const manager = read("src/ui/manager.svelte");
const deckManager = read("src/ui/deck-manager.svelte");
const panel = read("src/ui/deck-tree-panel.svelte");
const engine = read("src/ui/kit/DeckTreeList.svelte");
const hub = read("src/ui/hub.svelte");
const tabRegistrars = read("src/bootstrap/tab-registrars.ts");

describe("manager 卡组树 + 右侧列表 Phase 1 接入", () => {
    it("复用 deck-tree 模型并按父组子树取数", () => {
        expect(manager).toContain('import DeckTreePanel from "./deck-tree-panel.svelte"');
        expect(manager).toContain("buildDeckTree(availableDecks, deckParentMap, deckOrderMap)");
        expect(manager).toContain("getDeckSubtreeIDs(deckTree, deckScope.id)");
        expect(manager).toContain("buildDeckTreeCardCounts(deckTree, deckMemberships)");
        expect(manager).toContain('const isSubtreeScope = Boolean(deckScope && activeDeckIDs.length > 1)');
        expect(manager).toMatch(/fetchSubtreeBlocks\(activeDeckIDs\)/);
        expect(manager).toMatch(/if \(!b\.id \|\| seen\.has\(b\.id\)\) continue;[\s\S]*out\.push\(b\)/);
    });

    it("父组计数使用 subtree（去重并集），不把子组数量相加", () => {
        expect(panel).toContain("counts?.byDeckID.get(node.id)?.subtree");
        expect(panel).toContain("counts?.allCards");
        expect(panel).not.toMatch(/\.size\s*\+/);
        expect(panel).toContain("node.children.length === 0 ? (node.deck.size ?? 0) : null");
    });

    it("根切换无条件重载；卡片/卡组变更后统一收口缓存与计数", () => {
        expect(manager).not.toContain("if (!ctx.clearDeckScope) void load();");
        expect(manager).toMatch(/ctx\.clearDeckScope\?\.\(\);[\s\S]{0,220}void load\(\);/);
        expect(manager).toContain("async function refreshAfterMutation");
        expect(manager).toContain("invalidateSubtreePools();");
        expect(manager).toContain("await refreshAfterMutation();");
        expect(manager).toContain("await Promise.all([list, counts]);");
        expect((manager.match(/await refreshAfterMutation\(\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
        expect(manager).toContain("expandDeckPath(movedID)");
    });

    it("缓存使用 epoch + flight 身份，避免旧请求回写/删新 flight", () => {
        expect(manager).toContain("new DeckTreeEpochCache");
        expect(manager).toContain("subtreeCache.invalidate()");
        expect(manager).toContain("deckBlocksCache.invalidate()");
        expect(manager).toContain("subtreeCache.get(key");
        expect(manager).toContain("deckBlocksCache.get(cacheKey");
    });

    it("树选择驱动右侧列表，并保留移动父组菜单", () => {
        expect(manager).toContain("onSelect={selectDeckFromTree}");
        expect(manager).toContain("onToggle={toggleTreeExpanded}");
        expect(manager).toContain("onMove={openMoveDeck}");
        expect(manager).toContain("移动到分组");
        expect(manager).toContain("moveDeckCandidates");
        expect(manager).toContain("replayDeckMoveOnLatest({");
        expect(manager).toContain("ctx.deckParentMap");
        expect(manager).toContain("targetID: treeMoveParentID || null");
        expect(manager).toContain("ctx.saveDeckTreeLayout");
        expect(manager).toContain("getDeckSubtreeIDs(deckTree, treeMoveDeckID)");
    });

    it("移动父组不碰卡片/复习数据，只保存插件侧映射", () => {
        const moveBlock = manager.slice(manager.indexOf("async function submitMoveDeck"), manager.indexOf("function getCardDeckNames"));
        expect(moveBlock).toContain("deckParentMap = result.parentMap");
        expect(moveBlock).not.toContain("resetRiffCards");
        expect(moveBlock).not.toContain("reviewRiffCard");
        expect(moveBlock).not.toContain("setBlockAttrs");
        expect(moveBlock).not.toContain("custom-riff-decks");
    });

    it("804/390 移动端：≤768 抽屉、44px、键盘树导航", () => {
        expect(manager).toContain("lv-mgr-tree-toggle");
        expect(manager).toContain('id="lv-mgr-tree-drawer"');
        expect(manager).toContain('use:trapFocus={{ onEscape: () => { treeDrawerOpen = false; }');
        expect(manager).toContain("@media (max-width: 768px)");
        expect(manager).toMatch(/\.lv-mgr-tree-pane\s*\{\s*display:\s*none;/);
        expect(manager).toContain("min-height: 44px");
        expect(manager).toContain("max-height: 72dvh");
        expect(manager).toContain("lv-mgr-tree-drawer-close");
        expect(manager).toMatch(/\.lv-mgr-tree-drawer-close\s*\{[\s\S]*?min-height:\s*44px/);
        // WO-07：树渲染/键盘/拖拽抽进共享引擎 DeckTreeList，契约在引擎内断言，
        // 面板只保留「接入引擎 + 对外 props 不变」。
        expect(panel).toContain("<DeckTreeList");
        expect(panel).toContain('role="tree"');
        expect(engine).toContain("role={effectiveRowRole}");
        expect(engine).toContain("aria-expanded");
        expect(engine).toContain("tabindex={item.id === currentFocusID ? 0 : -1}");
        expect(engine).toContain('event.key === "ArrowDown"');
        expect(engine).toContain('event.key === "ArrowRight"');
        expect(engine).toContain('event.key === "ArrowLeft"');
        expect(engine).toContain('event.key === "Home"');
        expect(engine).toContain('event.key === "End"');
        expect(engine).toContain('event.key === "Enter"');
        expect(engine).toContain('event.key === "Escape"');
        expect(panel).toContain('@media (max-width: 768px)');
        expect(engine).toMatch(/@media \(max-width: 768px\)/);
        expect(engine).toMatch(/\.lv-deck-tree-row\s*\{[\s\S]*?min-height:\s*44px/);
    });

    it("空态、错误态、加载态都有明确反馈", () => {
        expect(panel).toContain("deckTree?.empty");
        expect(panel).toContain("deckTree?.noMatch");
        expect(panel).toContain("deckTree?.clearFilter");
        expect(panel).toContain("deckTree?.retry");
        expect(panel).toContain("deckTree?.loading");
        expect(manager).toContain("deckCountsLoading");
        expect(manager).toContain("deckCountsError");
        expect(manager).toContain("onRetry={refreshManagerData}");
    });

    it("deck-manager 也提供移动到分组并清理已删除卡组", () => {
        expect(deckManager).toContain("移动到分组");
        expect(deckManager).toContain("replayDeckMoveOnLatest({");
        expect(deckManager).toContain("getDeckTreeLayout");
        expect(deckManager).toContain("targetID: targetParentId || null");
        expect(deckManager).toContain("pruneDeckParentMap(merged, decks.map(d => d.id))");
        expect(deckManager).toContain("persistDeckLayout(result.parentMap, result.orderMap)");
        expect(deckManager).toContain("deckParentPath(deck.id)");
        expect(deckManager).toMatch(/await loadDecks\(\);\s*await syncParentMapToDecks\(\);/);
    });

    it("宿主把 settings.deckParentMap 注入并持久化", () => {
        expect(hub).toContain("deckParentMap={managerCtx.deckParentMap}");
        expect(hub).toContain("saveDeckParentMap={managerCtx.saveDeckParentMap}");
        expect(tabRegistrars).toContain("get deckParentMap()");
        expect(tabRegistrars).toContain("return plugin.settings.deckParentMap;");
        expect(tabRegistrars).toContain("plugin.settings.deckParentMap = normalizeDeckParentMap(map)");
        expect(tabRegistrars).toContain("await plugin.saveSettingsNow();");
    });

    it("未接入 quick-card / market / review 源码", () => {
        expect(manager).not.toContain("quick-card.svelte");
        expect(manager).not.toContain("marketplace-service");
        expect(manager).not.toContain("ReviewCardBody.svelte");
    });
});
