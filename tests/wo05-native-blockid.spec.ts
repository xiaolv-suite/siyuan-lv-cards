/**
 * WO-05 ④：原生评分事件的 blockID 解析。
 *
 * 真实事故：V2 评分事件常常只带 cardID + sourceID，旧实现 `blockID = d.blockID || sourceID`
 * 把「卡源实体 ID」（图片遮挡还是 lv-occlusion-<blockID> 这种合成串）当成块 ID 写进 revlog，
 * 于是水蛭 setBlockAttrs 写到不存在的块、文档温故按错误块统计覆盖。
 */
import { describe, expect, it, beforeEach } from "vitest";
import {
    looksLikeBlockID,
    normalizeNativeCardAction,
    normalizeFlashcardV2CardShown,
    normalizeFlashcardV2RatingCompleted,
    registerCardBlockID,
    lookupCardBlockID,
    resetCardBlockRegistry,
    resolveNativeBlockID,
} from "../src/core/native-events";

const BLOCK_A = "20260101120000-aaaaaaa";
const BLOCK_B = "20260101120001-bbbbbbb";

beforeEach(() => resetCardBlockRegistry());

describe("looksLikeBlockID", () => {
    it("只认思源块 ID 形状", () => {
        expect(looksLikeBlockID(BLOCK_A)).toBe(true);
        expect(looksLikeBlockID("card-1")).toBe(false);
        expect(looksLikeBlockID("lv-occlusion-" + BLOCK_A)).toBe(false);
        expect(looksLikeBlockID("")).toBe(false);
        expect(looksLikeBlockID(null)).toBe(false);
    });
});

describe("resolveNativeBlockID", () => {
    it("显式 blockID / primaryBlockID 优先，不去猜", () => {
        expect(resolveNativeBlockID({ blockID: BLOCK_A }, "card-1", "source-9")).toBe(BLOCK_A);
        expect(resolveNativeBlockID({ primaryBlockID: BLOCK_B }, "card-1", "source-9")).toBe(BLOCK_B);
        expect(resolveNativeBlockID({ blockId: BLOCK_A, blockID: BLOCK_B }, "card-1", "")).toBe(BLOCK_B);
    });

    it("队列登记映射可补全缺失块 ID", () => {
        const map = new Map([["card-entity-1", BLOCK_B]]);
        expect(resolveNativeBlockID({}, "card-entity-1", "", map)).toBe(BLOCK_B);
    });

    it("V2 合成卡源绝不当作块 ID（图片遮挡 sourceID 是 lv-occlusion-<blockID>）", () => {
        expect(resolveNativeBlockID({}, "card-entity-1", "lv-occlusion-" + BLOCK_A)).toBe("");
        // P1 收紧后：卡源 ID 只有本身是块形状才沿用历史契约（3.9 快捷卡源以块 ID 为 source ID）；
        // 实体 UUID / 非块形状占位串一律不当块 ID。
        expect(resolveNativeBlockID({}, "card-entity-1", "v2-blk-1")).toBe("");
        expect(resolveNativeBlockID({}, "card-entity-1", BLOCK_A)).toBe(BLOCK_A);
        expect(resolveNativeBlockID({}, "card-entity-1", "lv-source-9")).toBe("");
    });

    it("V1 语义：cardID 本身就是块 ID 时直接回填", () => {
        expect(resolveNativeBlockID({}, BLOCK_A, "")).toBe(BLOCK_A);
    });
});

describe("normalizeFlashcardV2RatingCompleted（V2 评分事件）", () => {
    it("缺 blockID 且 sourceID 是合成卡源时 blockID 为空、sourceID 原样保留", () => {
        const ev = normalizeFlashcardV2RatingCompleted({
            cardID: "card-entity-1",
            sourceID: "lv-occlusion-" + BLOCK_A,
            rating: "good",
            ts: 1000,
        });
        expect(ev?.blockID).toBe("");
        expect(ev?.sourceID).toBe("lv-occlusion-" + BLOCK_A);
        expect(ev?.rating).toBe(3);
    });

    it("复习页登记过 cardID→blockID 后能落对块", () => {
        registerCardBlockID("card-entity-1", BLOCK_B);
        expect(lookupCardBlockID("card-entity-1")).toBe(BLOCK_B);
        const ev = normalizeFlashcardV2RatingCompleted({
            cardID: "card-entity-1",
            sourceID: "source-entity-1",
            rating: 4,
        });
        expect(ev?.blockID).toBe(BLOCK_B);
    });

    it("显式 blockID 始终优先于登记表", () => {
        registerCardBlockID("card-entity-1", BLOCK_B);
        const ev = normalizeFlashcardV2RatingCompleted({ cardID: "card-entity-1", blockID: BLOCK_A, rating: 2 });
        expect(ev?.blockID).toBe(BLOCK_A);
    });
});

describe("normalizeFlashcardV2CardShown（展示事件顺手登记块身份）", () => {
    it("带 blockID 的展示事件会登记，后续评分可解析", () => {
        const shown = normalizeFlashcardV2CardShown({ cardID: "c2", sourceID: "s2", blockID: BLOCK_A });
        expect(shown?.blockID).toBe(BLOCK_A);
        expect(lookupCardBlockID("c2")).toBe(BLOCK_A);
        expect(normalizeFlashcardV2RatingCompleted({ cardID: "c2", rating: 3 })?.blockID).toBe(BLOCK_A);
    });

    it("只有合成 sourceID 时不登记、不留脏块", () => {
        const shown = normalizeFlashcardV2CardShown({ cardID: "c3", sourceID: "lv-occlusion-" + BLOCK_A });
        expect(shown?.blockID).toBeUndefined();
        expect(lookupCardBlockID("c3")).toBe("");
    });
});

describe("normalizeNativeCardAction（V1 原生卡）", () => {
    it("cardID 即块 ID：缺 blockID 时按块形状回填", () => {
        expect(normalizeNativeCardAction({ cardID: BLOCK_A, rating: 3 })?.blockID).toBe(BLOCK_A);
    });

    it("非块形状的 cardID 不强凑块 ID", () => {
        expect(normalizeNativeCardAction({ cardID: "card-x", rating: 3 })?.blockID).toBe("");
    });

    it("显式 blockID 仍优先", () => {
        expect(normalizeNativeCardAction({ cardID: BLOCK_A, blockID: BLOCK_B, rating: 1 })?.blockID).toBe(BLOCK_B);
    });
});

describe("登记表有界", () => {
    it("超过上限后仍可写入且不抛错", () => {
        for (let i = 0; i < 2100; i += 1) {
            registerCardBlockID(`card-${i}`, `20260101120000-${String(i).padStart(7, "0")}`);
        }
        expect(() => lookupCardBlockID("card-2099")).not.toThrow();
    });
});
