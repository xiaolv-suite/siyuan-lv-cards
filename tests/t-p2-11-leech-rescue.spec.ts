import { describe, expect, it } from "vitest";
import {
    LEECH_RESCUE_THRESHOLD,
    buildLeechSplitMaterial,
    clearLeechRescue,
    recordRatingForRescue,
    shouldOfferLeechRescue,
    wrongStreakFor,
} from "../src/core/leech-rescue";

describe("T-P2-11 复习态水蛭急救条（纯逻辑）", () => {
    it("单卡连错累计到 4 次才触发；中途记起即清零", () => {
        expect(LEECH_RESCUE_THRESHOLD).toBe(4);
        let streaks = {};
        for (let i = 1; i <= 3; i += 1) {
            streaks = recordRatingForRescue(streaks, "card-1", 1);
            expect(wrongStreakFor(streaks, "card-1")).toBe(i);
            expect(shouldOfferLeechRescue(streaks, "card-1")).toBe(false);
        }
        streaks = recordRatingForRescue(streaks, "card-1", 1);
        expect(shouldOfferLeechRescue(streaks, "card-1")).toBe(true);
        expect(wrongStreakFor(streaks, "card-1")).toBe(4);

        // 4 分想起：清零
        streaks = recordRatingForRescue(streaks, "card-1", 4);
        expect(wrongStreakFor(streaks, "card-1")).toBe(0);
        expect(shouldOfferLeechRescue(streaks, "card-1")).toBe(false);
    });

    it("2/3 分同样清零，且不同卡互不影响；不修改入参", () => {
        const before = { a: 4, b: 2 };
        const after = recordRatingForRescue(before, "b", 2);
        expect(after).toEqual({ a: 4 });
        expect(before).toEqual({ a: 4, b: 2 });
        expect(shouldOfferLeechRescue(recordRatingForRescue(before, "a", 3), "a")).toBe(false);
        expect(shouldOfferLeechRescue(recordRatingForRescue({}, "a", 1), "a")).toBe(false);
    });

    it("非法 cardID/评分不污染状态；清除只移除目标卡", () => {
        const s = recordRatingForRescue({ a: 4, b: 4 }, "", 1);
        expect(s).toEqual({ a: 4, b: 4 });
        expect(recordRatingForRescue(s, "a", Number.NaN)).toEqual({ a: 4, b: 4 });
        expect(clearLeechRescue(s, "a")).toEqual({ b: 4 });
        expect(shouldOfferLeechRescue(clearLeechRescue(s, "a"), "a")).toBe(false);
        expect(shouldOfferLeechRescue({ a: 4 }, "a", 5)).toBe(false);
    });

    it("AI 拆卡素材保留原卡 Markdown 并附带拆成 2 张短卡的指令（中/英）", () => {
        const zh = buildLeechSplitMaterial("## 问题\n答案内容\n", { lang: "zh" });
        expect(zh).toContain("拆成 2 张");
        expect(zh).toContain("## 问题\n答案内容");
        const en = buildLeechSplitMaterial("Question\nAnswer", { lang: "en" });
        expect(en).toContain("2 shorter");
        expect(en).toContain("Question\nAnswer");
        expect(en).not.toBe(zh);
    });
});
