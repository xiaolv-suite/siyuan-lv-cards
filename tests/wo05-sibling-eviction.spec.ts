/**
 * WO-05 ③：同源兄弟卡即时出队。
 *
 * 思源 3.9 评分回执 bury 兄弟卡后返回 `buriedSiblingIDs`；本场队列是回执前拉的，
 * 不剔除就会把刚评过的同源卡的答案继续正面剧透。
 */
import { describe, expect, it } from "vitest";
import { evictCardsFromMemoryQueue } from "../src/core/review-memory-queue";

interface Card {
    cardID: string;
    blockID?: string;
}

const card = (cardID: string): Card => ({ cardID });
const getCardID = (c: Card) => c.cardID;

describe("evictCardsFromMemoryQueue", () => {
    it("从待复习队列 / 延迟重现 / Cram 子集一并剔除，并按卡去重计数", () => {
        const result = evictCardsFromMemoryQueue(
            {
                queue: [card("a"), card("s1"), card("b")],
                pending: [{ card: card("s1") }, { card: card("c") }],
                subset: [card("s2"), card("a")],
            },
            ["s1", "s2", "s1"],
            getCardID,
        );
        expect(result.queue.map(c => c.cardID)).toEqual(["a", "b"]);
        expect(result.pending.map(p => p.card.cardID)).toEqual(["c"]);
        expect(result.subset?.map(c => c.cardID)).toEqual(["a"]);
        expect(result.removed).toBe(2);
        expect(result.removedCardIDs.sort()).toEqual(["s1", "s2"]);
    });

    it("无命中时返回等值副本且 removed=0（调用方据此跳过重排）", () => {
        const queue = [card("a"), card("b")];
        const result = evictCardsFromMemoryQueue({ queue, pending: [], subset: null }, ["zzz"], getCardID);
        expect(result.removed).toBe(0);
        expect(result.queue).toEqual(queue);
        expect(result.queue).not.toBe(queue);
        expect(result.subset).toBeNull();
    });

    it("空 ID 列表与脏 ID 不会误伤", () => {
        const result = evictCardsFromMemoryQueue(
            { queue: [card("a")], pending: [], subset: null },
            ["", "   "],
            getCardID,
        );
        expect(result.removed).toBe(0);
        expect(result.queue.map(c => c.cardID)).toEqual(["a"]);
    });

    it("Cram 子集为 null 时保持 null，不凭空创建", () => {
        const result = evictCardsFromMemoryQueue(
            { queue: [card("a")], pending: [{ card: card("a") }], subset: null },
            ["a"],
            getCardID,
        );
        expect(result.subset).toBeNull();
        expect(result.queue).toHaveLength(0);
        expect(result.pending).toHaveLength(0);
        expect(result.removed).toBe(1);
    });
});
