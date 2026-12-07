import { describe, expect, it, vi } from "vitest";
import {
    CARD_DRAG_MIME,
    DECK_DRAG_MIME,
    buildCardDragPayload,
    buildCardDropUndo,
    buildDeckDragPayload,
    dragGhostLabel,
    encodeDragPayload,
    executeCardDrop,
    executeCardDropUndo,
    parseCardDragPayload,
    parseDeckDragPayload,
    planCardDrop,
} from "@/core/card-drag";

describe("card-drag payload", () => {
    it("卡片 payload 去重、去空，并在解析时保留 sourceDeckID", () => {
        const payload = buildCardDragPayload(["b1", "b1", " b2 ", ""], "deck-a");
        expect(payload).toEqual({ kind: "cards", blockIDs: ["b1", "b2"], sourceDeckID: "deck-a" });
        expect(parseCardDragPayload(encodeDragPayload(payload))).toEqual(payload);
        expect(CARD_DRAG_MIME).toContain("cards");
    });

    it("无 sourceDeckID 的 payload 解析为空串（全部卡组/搜索视图）", () => {
        const parsed = parseCardDragPayload(JSON.stringify({ kind: "cards", blockIDs: ["b1"] }));
        expect(parsed).toEqual({ kind: "cards", blockIDs: ["b1"], sourceDeckID: "" });
    });

    it("拒绝非法/空卡片 payload 与非法卡组 payload", () => {
        expect(parseCardDragPayload("")).toBeNull();
        expect(parseCardDragPayload("not-json")).toBeNull();
        expect(parseCardDragPayload(JSON.stringify({ kind: "cards", blockIDs: [] }))).toBeNull();
        expect(parseCardDragPayload(JSON.stringify({ kind: "deck", deckID: "d1" }))).toBeNull();
        expect(parseDeckDragPayload(JSON.stringify({ kind: "deck", deckID: "  " }))).toBeNull();
        expect(parseDeckDragPayload(encodeDragPayload(buildDeckDragPayload("d1")))).toEqual({ kind: "deck", deckID: "d1" });
        expect(DECK_DRAG_MIME).toContain("deck");
    });
});

describe("planCardDrop", () => {
    const payload = buildCardDragPayload(["b1", "b2"], "deck-a");

    it("普通拖拽只移除发起时的 sourceDeckID", () => {
        const plan = planCardDrop({ payload, targetDeckID: "deck-b", addOnly: false });
        expect(plan).toMatchObject({ mode: "move", targetDeckID: "deck-b", removeDeckIDs: ["deck-a"], note: null });
        expect(plan.blockIDs).toEqual(["b1", "b2"]);
    });

    it("Ctrl/Cmd 拖拽只加入，不移除任何组", () => {
        const plan = planCardDrop({ payload, targetDeckID: "deck-b", addOnly: true });
        expect(plan).toMatchObject({ mode: "add", removeDeckIDs: [], note: null });
    });

    it("没有 sourceDeckID 时降级为加入并标记 no-source", () => {
        const plan = planCardDrop({
            payload: buildCardDragPayload(["b1"]),
            targetDeckID: "deck-b",
            addOnly: false,
        });
        expect(plan).toMatchObject({ mode: "add", removeDeckIDs: [], note: "no-source" });
    });

    it("拖回原卡组是 no-op（same-deck），Ctrl+同组也是 no-op", () => {
        expect(planCardDrop({ payload, targetDeckID: "deck-a", addOnly: false }))
            .toMatchObject({ mode: "noop", removeDeckIDs: [], note: "same-deck" });
        expect(planCardDrop({ payload, targetDeckID: "deck-a", addOnly: true }))
            .toMatchObject({ mode: "noop", removeDeckIDs: [], note: "same-deck" });
    });

    it("拖拽 ghost 文案：批量显示数量，单张显示摘要", () => {
        expect(dragGhostLabel(["b1", "b2", "b3"], "任意")).toBe("3 张卡片");
        expect(dragGhostLabel(["b1"], "  一条   很长的卡片标题  ")).toBe("一条 很长的卡片标题");
        expect(dragGhostLabel([], "")).toBe("1 张卡片");
    });
});

describe("executeCardDrop", () => {
    it("先加入目标，再移除源组", async () => {
        const calls: string[] = [];
        const io = {
            add: vi.fn(async (deckID: string) => {
                calls.push(`add:${deckID}`);
            }),
            remove: vi.fn(async (deckID: string) => {
                calls.push(`remove:${deckID}`);
            }),
        };
        const plan = planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-b", addOnly: false });
        const result = await executeCardDrop(plan, io);
        expect(result).toEqual({ ok: true, added: true, removed: true });
        expect(calls).toEqual(["add:deck-b", "remove:deck-a"]);
    });

    it("加入失败时不移除源组（不丢数据）", async () => {
        const remove = vi.fn(async () => {});
        const result = await executeCardDrop(
            planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-b", addOnly: false }),
            { add: vi.fn(async () => Promise.reject(new Error("add failed"))), remove },
        );
        expect(result).toMatchObject({ ok: false, added: false, removed: false, error: "add failed" });
        expect(remove).not.toHaveBeenCalled();
    });

    it("移除失败时卡片保留在目标组，返回警告但不回滚加入", async () => {
        const result = await executeCardDrop(
            planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-b", addOnly: false }),
            {
                add: vi.fn(async () => {}),
                remove: vi.fn(async () => Promise.reject(new Error("remove failed"))),
            },
        );
        expect(result).toMatchObject({ ok: true, added: true, removed: false, error: "remove failed" });
    });

    it("no-op 计划不触发任何写请求", async () => {
        const add = vi.fn(async () => {});
        const remove = vi.fn(async () => {});
        const plan = planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-a", addOnly: false });
        await expect(executeCardDrop(plan, { add, remove })).resolves.toEqual({ ok: true, added: false, removed: false });
        expect(add).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });
});

describe("撤销", () => {
    it("move 撤销先把卡片加回源组，再从目标组移除", async () => {
        const calls: string[] = [];
        const io = {
            add: vi.fn(async (deckID: string) => {
                calls.push(`add:${deckID}`);
            }),
            remove: vi.fn(async (deckID: string) => {
                calls.push(`remove:${deckID}`);
            }),
        };
        const plan = planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-b", addOnly: false });
        const result = await executeCardDrop(plan, io);
        const undo = buildCardDropUndo(plan, result, ["b1"]);
        expect(undo).not.toBeNull();
        calls.length = 0;
        await expect(executeCardDropUndo(undo!, io)).resolves.toEqual({ ok: true });
        expect(calls).toEqual(["add:deck-a", "remove:deck-b"]);
    });

    it("加入操作撤销只从目标组移除本次新增的卡", async () => {
        const remove = vi.fn(async () => {});
        const plan = planCardDrop({
            payload: buildCardDragPayload(["b1", "b2"], "deck-a"),
            targetDeckID: "deck-b",
            addOnly: true,
        });
        const result = await executeCardDrop(plan, { add: vi.fn(async () => {}), remove });
        const undo = buildCardDropUndo(plan, result, ["b2"]);
        expect(undo).toMatchObject({ targetDeckID: "deck-b", addedBlockIDs: ["b2"], removedDeckIDs: [] });
        await executeCardDropUndo(undo!, { add: vi.fn(async () => {}), remove });
        expect(remove).toHaveBeenCalledWith("deck-b", ["b2"]);
    });

    it("没有新增归属时不提供撤销", async () => {
        const plan = planCardDrop({ payload: buildCardDragPayload(["b1"], "deck-a"), targetDeckID: "deck-a", addOnly: false });
        const result = await executeCardDrop(plan, { add: vi.fn(async () => {}), remove: vi.fn(async () => {}) });
        expect(buildCardDropUndo(plan, result, ["b1"])).toBeNull();
    });
});
