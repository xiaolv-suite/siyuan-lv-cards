import { describe, expect, it, vi } from "vitest";
import { mergeV2ReviewSets } from "../src/core/deck-management";

type Row = { cardID: string; blockID?: string };

/** 造一个按页返回的读取器：pages 每项是一页的行 */
function readerFromPages(pages: Row[][], total?: number) {
    const totalCards = total ?? pages.flat().length;
    return vi.fn().mockImplementation(async (_deckID: string, page: number, _pageSize: number) => {
        const rows = pages[page - 1] ?? [];
        return {
            cards: rows,
            total: totalCards,
            pageCount: Math.max(1, pages.length),
        };
    });
}

describe("WO-06 V2 合并卡组（直调 setReviewSetMemberships，不走制卡网关）", () => {
    it("1 个源块 3 张卡：按 cardID 全部并入，不被同源折叠吞掉", async () => {
        const readCardsPage = readerFromPages([[
            { cardID: "card-a", blockID: "blk-1" },
            { cardID: "card-b", blockID: "blk-1" },
            { cardID: "card-c", blockID: "blk-1" },
        ]]);
        const setMemberships = vi.fn().mockResolvedValue(true);
        const removeDeck = vi.fn().mockResolvedValue(undefined);

        const res = await mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships, removeDeck });

        expect(res.mergedCount).toBe(3);
        expect(res.sourceCardCount).toBe(3);
        expect(res.sourceBlockCount).toBe(1);
        expect(setMemberships).toHaveBeenCalledTimes(1);
        expect(setMemberships).toHaveBeenCalledWith("dst", ["card-a", "card-b", "card-c"], "include");
        // 未声明删除源卡组时绝不删
        expect(removeDeck).not.toHaveBeenCalled();
    });

    it("多页读取会继续翻页，并跨页去重 cardID", async () => {
        const readCardsPage = readerFromPages([
            [{ cardID: "c1", blockID: "b1" }, { cardID: "c2", blockID: "b1" }],
            [{ cardID: "c2", blockID: "b1" }, { cardID: "c3", blockID: "b2" }],
        ], 3);
        const setMemberships = vi.fn().mockResolvedValue(true);

        const res = await mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships });

        expect(readCardsPage).toHaveBeenCalledTimes(2);
        expect(res.mergedCount).toBe(3);
        expect(res.sourceBlockCount).toBe(2);
        expect(setMemberships).toHaveBeenCalledWith("dst", ["c1", "c2", "c3"], "include");
    });

    it("读尽且全部并入后才删除源卡组", async () => {
        const readCardsPage = readerFromPages([[{ cardID: "c1", blockID: "b1" }]]);
        const setMemberships = vi.fn().mockResolvedValue(true);
        const removeDeck = vi.fn().mockResolvedValue(undefined);

        await mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships, removeDeck }, { deleteSourceDeck: true });

        expect(removeDeck).toHaveBeenCalledWith("src");
    });

    it("分页未读尽（truncated）时保留源卡组，绝不丢卡", async () => {
        const readCardsPage = readerFromPages([
            [{ cardID: "c1" }],
            [{ cardID: "c2" }],
        ], 2);
        const setMemberships = vi.fn().mockResolvedValue(true);
        const removeDeck = vi.fn().mockResolvedValue(undefined);

        const res = await mergeV2ReviewSets(
            "src", "dst", { readCardsPage, setMemberships, removeDeck },
            { deleteSourceDeck: true, maxPages: 1 },
        );

        expect(res.truncated).toBe(true);
        expect(removeDeck).not.toHaveBeenCalled();
        expect(setMemberships).toHaveBeenCalledWith("dst", ["c1"], "include");
    });

    it("成员关系写入失败会冒泡，且不删除源卡组", async () => {
        const readCardsPage = readerFromPages([[{ cardID: "c1" }]]);
        const setMemberships = vi.fn().mockRejectedValue(new Error("membership failed"));
        const removeDeck = vi.fn().mockResolvedValue(undefined);

        await expect(
            mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships, removeDeck }, { deleteSourceDeck: true }),
        ).rejects.toThrow("membership failed");
        expect(removeDeck).not.toHaveBeenCalled();
    });

    it("空源卡组：不发成员关系写入；声明删除时清掉空壳卡组", async () => {
        const readCardsPage = readerFromPages([[]], 0);
        const setMemberships = vi.fn().mockResolvedValue(true);
        const removeDeck = vi.fn().mockResolvedValue(undefined);

        const res = await mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships, removeDeck }, { deleteSourceDeck: true });

        expect(res).toMatchObject({ mergedCount: 0, sourceCardCount: 0, sourceBlockCount: 0 });
        expect(setMemberships).not.toHaveBeenCalled();
        expect(removeDeck).toHaveBeenCalledWith("src");
    });

    it("同组自合并/空 ID 直接返回 0，不发任何请求", async () => {
        const readCardsPage = vi.fn();
        const setMemberships = vi.fn();

        expect(await mergeV2ReviewSets("same", "same", { readCardsPage, setMemberships })).toMatchObject({ mergedCount: 0 });
        expect(await mergeV2ReviewSets("", "dst", { readCardsPage, setMemberships })).toMatchObject({ mergedCount: 0 });
        expect(readCardsPage).not.toHaveBeenCalled();
        expect(setMemberships).not.toHaveBeenCalled();
    });

    it("内核返回重复页时不会死循环", async () => {
        const readCardsPage = vi.fn().mockResolvedValue({
            cards: [{ cardID: "c1" }],
            total: 5,
            pageCount: 5,
        });
        const setMemberships = vi.fn().mockResolvedValue(true);

        const res = await mergeV2ReviewSets("src", "dst", { readCardsPage, setMemberships });

        expect(res.mergedCount).toBe(1);
        // 第二页没有新增卡片后立即停止，而不是空跑到 5 页
        expect(readCardsPage).toHaveBeenCalledTimes(2);
    });
});
