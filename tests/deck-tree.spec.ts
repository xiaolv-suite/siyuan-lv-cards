import { describe, expect, it } from "vitest";
import {
    DECK_TREE_INTERACTION_CONTRACT,
    buildDeckOptionList,
    buildDeckTree,
    buildDeckTreeCardCounts,
    collectDeckSubtreeCards,
    getDeckBreadcrumb,
    getDeckSubtreeIDs,
    moveDeckInTree,
    normalizeDeckOrderMap,
    normalizeDeckParentMap,
    pruneDeckParentMap,
    removeDeckParent,
    replayDeckMoveOnLatest,
    resolveDeckDropZone,
    setDeckParent,
    type DeckCardPageSource,
    type DeckTreeDeck,
    type DeckTreeNode,
} from "../src/core/deck-tree";
import { defaultSettings, normalizeSettings } from "../src/core/settings";

const deck = (id: string, name = id, size = 0): DeckTreeDeck => ({ id, name, size });

const nodeIDs = <D extends DeckTreeDeck>(nodes: readonly DeckTreeNode<D>[]): string[] =>
    nodes.map(node => node.id);

describe("deck-tree 数据模型与查询契约", () => {
    describe("normalizeDeckParentMap", () => {
        it("处理空值、空白、非法值和自环", () => {
            expect(normalizeDeckParentMap(undefined)).toEqual({});
            expect(normalizeDeckParentMap(null)).toEqual({});
            expect(normalizeDeckParentMap([])).toEqual({});
            expect(normalizeDeckParentMap({ a: " b ", " c ": " d " })).toEqual({ a: "b", c: "d" });
            expect(normalizeDeckParentMap({ self: "self", empty: "", num: 1, nul: null })).toEqual({});
        });

        it("防原型污染键 __proto__/constructor/prototype", () => {
            const raw = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","a":"b"}');
            expect(normalizeDeckParentMap(raw)).toEqual({ a: "b" });
        });

        it("不修改入参", () => {
            const raw = { a: " b " };
            normalizeDeckParentMap(raw);
            expect(raw).toEqual({ a: " b " });
        });
    });

    describe("settings 默认值", () => {
        it("默认为空映射（全部平铺），并支持归一化 round-trip", () => {
            expect(defaultSettings().deckParentMap).toEqual({});
            const once = normalizeSettings({
                deckParentMap: { a: "b", " c ": "d", self: "self", bad: 3 },
            });
            expect(once.deckParentMap).toEqual({ a: "b", c: "d" });
            const twice = normalizeSettings(JSON.parse(JSON.stringify(once)));
            expect(twice.deckParentMap).toEqual(once.deckParentMap);
        });
    });

    describe("buildDeckTree", () => {
        it("按父子关系建树，深度、路径和兄弟顺序稳定", () => {
            const trees = buildDeckTree(
                [deck("root"), deck("child1"), deck("child2"), deck("grand"), deck("solo")],
                { child1: "root", child2: "root", grand: "child1" },
            );
            expect(nodeIDs(trees.roots)).toEqual(["root", "solo"]);
            expect(trees.order.map(node => node.id)).toEqual(["root", "child1", "grand", "child2", "solo"]);
            expect(trees.byID.get("grand")).toMatchObject({
                parentID: "child1",
                depth: 2,
                path: ["root", "child1", "grand"],
            });
            expect(trees.warnings).toEqual([]);
        });

        it("无映射时全部平铺", () => {
            const trees = buildDeckTree([deck("a"), deck("b")]);
            expect(nodeIDs(trees.roots)).toEqual(["a", "b"]);
            expect(trees.order.every(node => node.depth === 0 && node.parentID === null)).toBe(true);
        });

        it("孤儿父组：退回根层并产生 warning", () => {
            const trees = buildDeckTree([deck("a"), deck("b")], { a: "missing" });
            expect(nodeIDs(trees.roots)).toEqual(["a", "b"]);
            expect(trees.byID.get("a")!.parentID).toBeNull();
            expect(trees.warnings).toContainEqual(expect.objectContaining({
                kind: "orphan-parent",
                deckID: "a",
                parentID: "missing",
            }));
        });

        it("自环：退回根层并产生 warning", () => {
            const trees = buildDeckTree([deck("a")], { a: "a" });
            expect(nodeIDs(trees.roots)).toEqual(["a"]);
            expect(trees.warnings).toContainEqual(expect.objectContaining({
                kind: "self-parent",
                deckID: "a",
            }));
        });

        it("成环：断开一条父边，全部节点不丢失", () => {
            const trees = buildDeckTree([deck("a"), deck("b")], { a: "b", b: "a" });
            expect(nodeIDs(trees.roots)).toEqual(["b"]);
            expect(trees.order.map(node => node.id)).toEqual(["b", "a"]);
            expect(trees.byID.get("a")!.parentID).toBe("b");
            expect(trees.effectiveParentMap).toEqual({ a: "b" });
            expect(trees.warnings).toContainEqual(expect.objectContaining({
                kind: "cycle",
                deckID: "b",
                cycle: ["a", "b"],
            }));
        });

        it("三节点环也能退出并保持链长", () => {
            const trees = buildDeckTree(
                [deck("a"), deck("b"), deck("c")],
                { a: "b", b: "c", c: "a" },
            );
            expect(trees.order).toHaveLength(3);
            expect(trees.roots).toHaveLength(1);
            expect(trees.warnings.filter(w => w.kind === "cycle")).toHaveLength(1);
            const seen = new Set<string>();
            let cursor: DeckTreeNode | undefined = trees.roots[0];
            while (cursor) {
                expect(seen.has(cursor.id)).toBe(false);
                seen.add(cursor.id);
                cursor = cursor.children[0];
            }
            expect(seen.size).toBe(3);
        });

        it("重复 deckID 只保留第一条", () => {
            const trees = buildDeckTree([deck("a", "first"), deck("a", "second"), deck("b")]);
            expect(trees.byID.get("a")!.deck.name).toBe("first");
            expect(nodeIDs(trees.roots)).toEqual(["a", "b"]);
            expect(trees.warnings).toContainEqual(expect.objectContaining({
                kind: "duplicate-deck",
                deckID: "a",
            }));
        });

        it("已删除卡组的残留映射不影响建树", () => {
            const trees = buildDeckTree([deck("a")], { ghost: "a" });
            expect(nodeIDs(trees.roots)).toEqual(["a"]);
            expect(trees.warnings).toEqual([]);
        });
    });

    describe("buildDeckOptionList", () => {
        it("按树先序输出并带层级缩进", () => {
            const options = buildDeckOptionList(
                [deck("a", "父组"), deck("b", "子组"), deck("c", "孙组"), deck("d", "兄弟")],
                { b: "a", c: "b" },
                { "": ["a", "d"], a: ["b"], b: ["c"] },
            );
            expect(options.map(option => option.id)).toEqual(["a", "b", "c", "d"]);
            expect(options.map(option => option.depth)).toEqual([0, 1, 2, 0]);
            expect(options.map(option => option.label)).toEqual(["父组", "— 子组", "— — 孙组", "兄弟"]);
        });

        it("缺少/非法父子映射时退回平铺且不丢卡组", () => {
            const options = buildDeckOptionList([deck("a", "甲"), deck("b", "乙")], { b: "missing" });
            expect(options.map(option => option.id)).toEqual(["a", "b"]);
            expect(options.map(option => option.depth)).toEqual([0, 0]);
        });
    });

    describe("setDeckParent / pruneDeckParentMap", () => {
        it("可设置父边且不修改原映射", () => {
            const base = { a: "root" };
            const result = setDeckParent(base, "b", "a");
            expect(result.ok).toBe(true);
            if (result.ok) expect(result.parentMap).toEqual({ a: "root", b: "a" });
            expect(base).toEqual({ a: "root" });
        });

        it("拒绝自环、成环和非法 ID", () => {
            const self = setDeckParent({}, "a", "a");
            expect(self.ok).toBe(false);
            if (!self.ok) expect(self.reason).toBe("self");

            const cycle = setDeckParent({ a: "b" }, "b", "a");
            expect(cycle.ok).toBe(false);
            if (!cycle.ok) {
                expect(cycle.reason).toBe("cycle");
                expect(cycle.parentMap).toEqual({ a: "b" });
            }

            const invalid = setDeckParent({}, " ", "a");
            expect(invalid.ok).toBe(false);
            if (!invalid.ok) expect(invalid.reason).toBe("invalid");
        });

        it("null/remove 移回根层，prune 清理已删除卡组", () => {
            const detached = setDeckParent({ a: "b" }, "a", null);
            expect(detached.ok).toBe(true);
            if (detached.ok) expect(detached.parentMap).toEqual({});
            expect(removeDeckParent({ a: "b", c: "d" }, "a")).toEqual({ c: "d" });

            expect(pruneDeckParentMap(
                { a: "root", root: "child", gone: "root", keep: "gone" },
                ["a", "root", "child"],
            )).toEqual({ a: "root", root: "child" });
        });
    });

    describe("subtree / breadcrumb", () => {
        const trees = buildDeckTree(
            [deck("root"), deck("a"), deck("b"), deck("c"), deck("other")],
            { a: "root", b: "root", c: "b" },
        );

        it("获取子树全部后代，null 表示全树", () => {
            expect(getDeckSubtreeIDs(trees, "root")).toEqual(["root", "a", "b", "c"]);
            expect(getDeckSubtreeIDs(trees, "b")).toEqual(["b", "c"]);
            expect(getDeckSubtreeIDs(trees, null)).toEqual(["root", "a", "b", "c", "other"]);
            expect(getDeckSubtreeIDs(trees, "missing")).toEqual([]);
        });

        it("面包屑为从根到自身的路径", () => {
            expect(getDeckBreadcrumb(trees, "c").map(node => node.id)).toEqual(["root", "b", "c"]);
            expect(getDeckBreadcrumb(trees, "missing")).toEqual([]);
        });
    });

    describe("buildDeckTreeCardCounts", () => {
        const trees = buildDeckTree(
            [deck("root", "root", 999), deck("a", "a", 999), deck("b", "b", 999)],
            { a: "root", b: "root" },
        );

        it("父节点按 blockID 去重累计，不采用 size 求和", () => {
            const result = buildDeckTreeCardCounts(trees, [
                { deckID: "root", blockID: "c1" },
                { deckID: "a", blockID: "c1" },
                { deckID: "a", blockID: "c2" },
                { deckID: "a", blockID: "c2" },
                { deckID: "b", blockID: "c2" },
                { deckID: "b", blockID: "c3" },
                { deckID: "ghost", blockID: "c9" },
            ]);
            expect(result.byDeckID.get("root")).toEqual({ own: 1, subtree: 3, multiDeck: 1 });
            expect(result.byDeckID.get("a")).toEqual({ own: 2, subtree: 2, multiDeck: 2 });
            expect(result.byDeckID.get("b")).toEqual({ own: 2, subtree: 2, multiDeck: 1 });
            expect(result.allCards).toBe(3);
            expect(result.membershipCount).toBe(5);
            // 父节点是 3，而不是子节点 1+2+2=5。
            expect(result.byDeckID.get("root")!.subtree).not.toBe(5);
        });

        it("空数据、同组重复、跨组去重", () => {
            const empty = buildDeckTreeCardCounts(trees, []);
            expect(empty.allCards).toBe(0);
            expect(empty.membershipCount).toBe(0);
            expect(empty.byDeckID.get("root")).toEqual({ own: 0, subtree: 0, multiDeck: 0 });

            const sameCard = buildDeckTreeCardCounts(trees, [
                { deckID: "a", blockID: "x" },
                { deckID: "a", blockID: "x" },
            ]);
            expect(sameCard.byDeckID.get("a")).toEqual({ own: 1, subtree: 1, multiDeck: 0 });
            expect(sameCard.allCards).toBe(1);
        });
    });

    describe("collectDeckSubtreeCards", () => {
        type PageFixture = { blockIDs: string[]; total?: number; pageCount?: number };

        function sourceFixture(pages: Record<string, PageFixture[]>) {
            const calls: string[] = [];
            const source: DeckCardPageSource = {
                async fetchDeckCardPage(deckID, page, pageSize) {
                    calls.push(`${deckID}:${page}:${pageSize}`);
                    const item = pages[deckID]?.[page - 1];
                    return item ? { ...item } : { blockIDs: [] };
                },
            };
            return { source, calls };
        }

        const trees = buildDeckTree(
            [deck("root"), deck("a"), deck("b"), deck("c")],
            { a: "root", b: "root", c: "b" },
        );

        it("跨卡组去重，同一张卡只出现一次并记录来源卡组", async () => {
            const { source, calls } = sourceFixture({
                root: [{ blockIDs: [], pageCount: 1 }],
                a: [{ blockIDs: ["x", "y"], pageCount: 2 }, { blockIDs: ["z"], pageCount: 2 }],
                b: [{ blockIDs: ["y"], pageCount: 1 }],
                c: [{ blockIDs: ["y", "w"], pageCount: 1 }],
            });
            const result = await collectDeckSubtreeCards(source, trees, "root");
            expect(result.deckIDs).toEqual(["root", "a", "b", "c"]);
            expect(result.cards).toEqual([
                { blockID: "x", deckIDs: ["a"] },
                { blockID: "y", deckIDs: ["a", "b", "c"] },
                { blockID: "z", deckIDs: ["a"] },
                { blockID: "w", deckIDs: ["c"] },
            ]);
            expect(result.truncatedDeckIDs).toEqual([]);
            expect(result.unknownScope).toBe(false);
            expect(calls).toEqual(["root:1:100", "a:1:100", "a:2:100", "b:1:100", "c:1:100"]);
        });

        it("只读取当前子树", async () => {
            const { source } = sourceFixture({
                b: [{ blockIDs: ["y"], pageCount: 1 }],
                c: [{ blockIDs: ["y", "w"], pageCount: 1 }],
            });
            const result = await collectDeckSubtreeCards(source, trees, "b");
            expect(result.deckIDs).toEqual(["b", "c"]);
            expect(result.cards).toEqual([
                { blockID: "y", deckIDs: ["b", "c"] },
                { blockID: "w", deckIDs: ["c"] },
            ]);
        });

        it("null 为全部卡片，未知作用域返回空态", async () => {
            const all = sourceFixture({});
            const allResult = await collectDeckSubtreeCards(all.source, trees, null);
            expect(allResult.deckIDs).toEqual(["root", "a", "b", "c"]);
            expect(all.calls).toHaveLength(4);

            const unknown = sourceFixture({});
            const unknownResult = await collectDeckSubtreeCards(unknown.source, trees, "missing");
            expect(unknownResult).toMatchObject({
                scopeDeckID: "missing",
                deckIDs: [],
                cards: [],
                unknownScope: true,
            });
            expect(unknown.calls).toHaveLength(0);
        });

        it("total/pageCount 精确停止，短页截止，重复页不死循环", async () => {
            const totalTree = buildDeckTree([deck("a")]);
            const total = sourceFixture({ a: [{ blockIDs: ["x", "y"], total: 2 }] });
            const totalResult = await collectDeckSubtreeCards(total.source, totalTree, "a", { pageSize: 2 });
            expect(totalResult.cards.map(card => card.blockID)).toEqual(["x", "y"]);
            expect(total.calls).toEqual(["a:1:2"]);

            const short = sourceFixture({ a: [{ blockIDs: ["x"] }] });
            const shortResult = await collectDeckSubtreeCards(short.source, totalTree, "a");
            expect(shortResult.cards.map(card => card.blockID)).toEqual(["x"]);
            expect(short.calls).toEqual(["a:1:100"]);

            const repeated = sourceFixture({ a: [{ blockIDs: ["x", "y"] }, { blockIDs: ["x", "y"] }] });
            const repeatedResult = await collectDeckSubtreeCards(repeated.source, totalTree, "a", { pageSize: 2 });
            expect(repeatedResult.cards.map(card => card.blockID)).toEqual(["x", "y"]);
            expect(repeated.calls).toEqual(["a:1:2", "a:2:2"]);
        });

        it("达到 maxPagesPerDeck 时标记部分加载，不冒充 0 张", async () => {
            const { source } = sourceFixture({
                a: [
                    { blockIDs: ["1"], pageCount: 3 },
                    { blockIDs: ["2"], pageCount: 3 },
                    { blockIDs: ["3"], pageCount: 3 },
                ],
            });
            const result = await collectDeckSubtreeCards(source, buildDeckTree([deck("a")]), "a", {
                maxPagesPerDeck: 2,
            });
            expect(result.cards.map(card => card.blockID)).toEqual(["1", "2"]);
            expect(result.truncatedDeckIDs).toEqual(["a"]);
        });

        it("已取消的信号不再访问数据源，加载中可中止", async () => {
            const { source, calls } = sourceFixture({ a: [{ blockIDs: ["x"] }] });
            const controller = new AbortController();
            controller.abort();
            await expect(collectDeckSubtreeCards(source, buildDeckTree([deck("a")]), "a", {
                signal: controller.signal,
            })).rejects.toMatchObject({ name: "AbortError" });
            expect(calls).toHaveLength(0);
        });

        it("过滤空 blockID 并钳制 pageSize", async () => {
            const { source, calls } = sourceFixture({
                a: [{ blockIDs: ["", "  ", "x", "x"], pageCount: 1 }],
            });
            const result = await collectDeckSubtreeCards(source, buildDeckTree([deck("a")]), "a", {
                pageSize: 99999,
            });
            expect(result.cards).toEqual([{ blockID: "x", deckIDs: ["a"] }]);
            expect(calls[0]).toBe("a:1:1000");
        });
    });

    describe("DECK_TREE_INTERACTION_CONTRACT", () => {
        it("WAI-ARIA tree + roving tabindex + 键盘规则", () => {
            const contract = DECK_TREE_INTERACTION_CONTRACT;
            expect(contract.roles).toEqual({ tree: "tree", item: "treeitem", group: "group" });
            expect(contract.keyboard.rovingTabindex).toBe(true);
            expect(contract.keyboard.tabStops).toBe(1);
            expect(contract.keyboard.keys).toEqual(expect.arrayContaining([
                "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
                "Home", "End", "Enter", "Space", "Escape",
            ]));
            expect(contract.keyboard.arrowRight).toMatch(/展开/);
            expect(contract.keyboard.enterSpace).toMatch(/选中/);
            expect(contract.keyboard.enterSpace).toMatch(/不切换展开/);
            expect(contract.keyboard.escape).toMatch(/关闭卡组抽屉/);
            expect(contract.keyboard.focusVisible).toMatch(/outline/);
        });

        it("390×844 移动端 44px 触控目标与单列卡片列表", () => {
            const mobile = DECK_TREE_INTERACTION_CONTRACT.mobile;
            expect(mobile.drawerBreakpointPx).toBe(768);
            expect(mobile.referenceViewport).toBe("390x844");
            expect(mobile.minTouchTargetPx).toBeGreaterThanOrEqual(44);
            expect(mobile.minRowHeightPx).toBeGreaterThanOrEqual(44);
            expect(mobile.minExpandTogglePx).toBeGreaterThanOrEqual(44);
            expect(mobile.drawerMode).toMatch(/抽屉/);
            expect(mobile.cardList).toMatch(/200/);
            expect(mobile.dragAlternative).toMatch(/移动/);
            expect(mobile.dragAlternative).toMatch(/键盘\/触控/);
        });

        it("反馈时序、空态、错误态和减弱动效", () => {
            const feedback = DECK_TREE_INTERACTION_CONTRACT.feedback;
            expect(feedback.selectionFeedbackMs).toBeLessThanOrEqual(100);
            expect(feedback.skeletonAfterMs).toBeLessThanOrEqual(100);
            expect(feedback.progressAfterMs).toBeGreaterThanOrEqual(1000);
            expect(feedback.emptyState).toMatch(/暂无卡片/);
            expect(feedback.errorState).toMatch(/重试/);
            expect(DECK_TREE_INTERACTION_CONTRACT.reducedMotion).toMatch(/prefers-reduced-motion/);
        });
    });
});

describe("deck-tree 同级排序与拖拽落点（topic#89 msg#11102）", () => {
    const decks = [deck("a"), deck("b"), deck("c"), deck("d")];

    it("normalizeDeckOrderMap：根层空 key、去重、丢弃非法值/非数组", () => {
        expect(normalizeDeckOrderMap(undefined)).toEqual({});
        expect(normalizeDeckOrderMap(null)).toEqual({});
        expect(normalizeDeckOrderMap([])).toEqual({});
        expect(normalizeDeckOrderMap({ "": [" b ", "a", "b", ""], a: ["c", "c"] })).toEqual({ "": ["b", "a"], a: ["c"] });
        expect(normalizeDeckOrderMap({ constructor: ["x"], a: "x", b: [] })).toEqual({});
    });

    it("buildDeckTree 按 orderMap 排同级，未列入的保持输入顺序", () => {
        const tree = buildDeckTree(decks, {}, { "": ["c", "a"] });
        expect(nodeIDs(tree.roots)).toEqual(["c", "a", "b", "d"]);

        const nested = buildDeckTree(decks, { b: "a", c: "a" }, { a: ["c", "b"] });
        expect(nodeIDs(nested.byID.get("a")!.children)).toEqual(["c", "b"]);
    });

    it("resolveDeckDropZone：底部 1/3=after，其余=inside，无效矩形回退 inside", () => {
        expect(resolveDeckDropZone(59, { top: 0, height: 90 })).toBe("inside");
        expect(resolveDeckDropZone(60, { top: 0, height: 90 })).toBe("after");
        expect(resolveDeckDropZone(10, { top: 0, height: 0 })).toBe("inside");
        expect(resolveDeckDropZone(Number.NaN, { top: 0, height: 90 })).toBe("inside");
    });

    it("moveDeckInTree：放入=成为子级末尾；下方=同级插到目标之后", () => {
        const inside = moveDeckInTree({ parentMap: {}, orderMap: {}, movedID: "c", targetID: "a", zone: "inside" });
        expect(inside.ok).toBe(true);
        if (inside.ok) {
            expect(inside.parentMap).toEqual({ c: "a" });
            expect(inside.orderMap).toEqual({ a: ["c"] });
        }

        const afterRoot = moveDeckInTree({
            parentMap: {},
            orderMap: { "": ["a", "b"] },
            movedID: "c",
            targetID: "a",
            zone: "after",
        });
        expect(afterRoot.ok).toBe(true);
        if (afterRoot.ok) expect(afterRoot.orderMap[""]).toEqual(["a", "c", "b"]);
    });

    it("moveDeckInTree：跨父级「下方」=改到目标同父并插在目标后，旧父列表移除", () => {
        const result = moveDeckInTree({
            parentMap: { b: "p", c: "q" },
            orderMap: { p: ["b"], q: ["c"] },
            movedID: "c",
            targetID: "b",
            zone: "after",
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.parentMap).toEqual({ b: "p", c: "p" });
            expect(result.orderMap).toEqual({ p: ["b", "c"] });
        }
    });

    it("moveDeckInTree：orderMap 部分缺失时，after 以当前可见顺序为准（目标未列入也不错位）", () => {
        const result = moveDeckInTree({
            parentMap: {},
            orderMap: { "": ["a"] },
            movedID: "d",
            targetID: "c",
            zone: "after",
            siblingIDs: ["a", "b", "c"],
        });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.orderMap[""]).toEqual(["a", "b", "c", "d"]);
    });

    it("moveDeckInTree：inside 时子级已有部分 order，也按当前可见顺序追加末尾", () => {
        const result = moveDeckInTree({
            parentMap: { x: "p", y: "p" },
            orderMap: { p: ["x"] },
            movedID: "d",
            targetID: "p",
            zone: "inside",
            siblingIDs: ["x", "y"],
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.parentMap).toEqual({ x: "p", y: "p", d: "p" });
            expect(result.orderMap).toEqual({ p: ["x", "y", "d"] });
        }
    });

    it("moveDeckInTree：空组仅按同级插入；根层/自身/子树循环防护", () => {
        const emptyGroup = moveDeckInTree({
            parentMap: {},
            orderMap: {},
            movedID: "b",
            targetID: "a",
            zone: "after",
            siblingIDs: ["a"],
        });
        expect(emptyGroup.ok).toBe(true);
        if (emptyGroup.ok) expect(emptyGroup.orderMap[""]).toEqual(["a", "b"]);

        const toRoot = moveDeckInTree({
            parentMap: { b: "a", c: "b" },
            orderMap: { a: ["b"], b: ["c"] },
            movedID: "c",
            targetID: null,
            zone: "inside",
        });
        expect(toRoot.ok).toBe(true);
        if (toRoot.ok) {
            expect(toRoot.parentMap).toEqual({ b: "a" });
            expect(toRoot.orderMap[""]).toEqual(["c"]);
        }

        const self = moveDeckInTree({ parentMap: {}, orderMap: {}, movedID: "a", targetID: "a", zone: "inside" });
        expect(self.ok).toBe(false);

        const cycle = moveDeckInTree({ parentMap: { b: "a", c: "b" }, orderMap: {}, movedID: "a", targetID: "c", zone: "inside" });
        expect(cycle.ok).toBe(false);
    });

    it("replayDeckMoveOnLatest：以最新层级为基线重放，保留另一窗口刚建的父子边", () => {
        const latestParent = { b: "a", c: "b" };
        const latestOrder = { "": ["a", "d"], a: ["b"], b: ["c"] };
        const result = replayDeckMoveOnLatest({
            latestParentMap: latestParent,
            latestOrderMap: latestOrder,
            decks: [deck("a"), deck("b"), deck("c"), deck("d")],
            movedID: "d",
            targetID: "a",
            zone: "inside",
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.parentMap).toEqual({ b: "a", c: "b", d: "a" });
            expect(result.orderMap[""]).toEqual(["a"]);
            expect(result.orderMap.a).toEqual(["b", "d"]);
        }
    });

    it("replayDeckMoveOnLatest：after 目标保留目标父组的最新兄弟顺序", () => {
        const result = replayDeckMoveOnLatest({
            latestParentMap: { b: "a", c: "b" },
            latestOrderMap: { "": ["a", "d"], a: ["b"], b: ["c"] },
            decks: [deck("a"), deck("b"), deck("c"), deck("d")],
            movedID: "d",
            targetID: "b",
            zone: "after",
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.parentMap).toEqual({ b: "a", c: "b", d: "a" });
            expect(result.orderMap.a).toEqual(["b", "d"]);
        }
    });
});
