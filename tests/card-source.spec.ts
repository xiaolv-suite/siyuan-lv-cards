import { describe, expect, it, vi } from "vitest";
import {
    hasCardSourceMarker,
    isBlockCardSource,
    isBlockEnrolledInDeck,
    resolveCardSource,
    resolveCardSourceSync,
} from "../src/core/card-source";

describe("card-source 闪卡来源统一判定（3.9 V2 双轨）", () => {
    it("旧 IAL 卡组/问答属性仍识别为闪卡", () => {
        expect(hasCardSourceMarker('{: custom-riff-decks="deck-1"}')).toBe(true);
        expect(hasCardSourceMarker('{: custom-riff-title="问"}')).toBe(true);
        expect(resolveCardSourceSync({ ial: '{: custom-riff-answer="答"}' })).toEqual({ isCard: true, channel: "ial" });
        expect(resolveCardSourceSync({ ial: '{: id="plain"}' })).toEqual({ isCard: false, channel: "none" });
    });

    it("DOM data-flashcard-source='true' 优先于无 IAL；'false' 永远排除且覆盖残留旧属性", () => {
        const el = (attrs: Record<string, string>) => ({
            getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
        });
        expect(resolveCardSourceSync({ element: el({ "data-flashcard-source": "true" }) })).toEqual({ isCard: true, channel: "dom" });
        expect(resolveCardSourceSync({ element: el({ "custom-riff-decks": "d1" }) })).toEqual({ isCard: true, channel: "dom" });
        expect(resolveCardSourceSync({ element: el({ "data-flashcard-source": "false", "custom-riff-decks": "d1" }) }))
            .toEqual({ isCard: false, channel: "excluded" });
        expect(resolveCardSourceSync({ ial: '{: data-flashcard-source="false" custom-riff-decks="d1"}' }))
            .toEqual({ isCard: false, channel: "excluded" });
    });

    it("V2 Active 时 queryCards 探测优先命中，即使块没有任何旧 IAL", async () => {
        const probeV2 = vi.fn().mockResolvedValue(true);
        const verdict = await resolveCardSource({
            blockID: "20261210-v2card",
            ial: '{: id="20261210-v2card"}',
            v2State: "Active",
            probeV2,
        });
        expect(verdict).toEqual({ isCard: true, channel: "v2-query" });
        expect(probeV2).toHaveBeenCalledWith("20261210-v2card");
    });

    it("非 Active 不调用 queryCards；探测 false/异常均回落 IAL 兜底", async () => {
        const probeV2 = vi.fn().mockResolvedValue(true);
        expect(await isBlockCardSource({ blockID: "b1", ial: '{: custom-riff-decks="d"}' })).toBe(true);
        expect(probeV2).not.toHaveBeenCalled();

        const notFound = vi.fn().mockResolvedValue(false);
        expect(await resolveCardSource({
            blockID: "legacy-card",
            ial: '{: custom-riff-decks="d"}',
            v2State: "Active",
            probeV2: notFound,
        })).toEqual({ isCard: true, channel: "ial" });

        const broken = vi.fn().mockRejectedValue(new Error("kernel down"));
        expect(await resolveCardSource({
            blockID: "legacy-card",
            ial: '{: custom-riff-decks="d"}',
            v2State: "Active",
            probeV2: broken,
        })).toEqual({ isCard: true, channel: "ial" });
    });

    it("isBlockEnrolledInDeck：V2 卡源集合命中即视为已入组", () => {
        const v2 = new Set(["v2-block"]);
        expect(isBlockEnrolledInDeck("v2-block", '{: id="x"}', v2)).toBe(true);
        expect(isBlockEnrolledInDeck("legacy-block", '{: custom-riff-decks="d"}', v2)).toBe(true);
        expect(isBlockEnrolledInDeck("plain", '{: id="x"}', v2)).toBe(false);
        expect(isBlockEnrolledInDeck("excluded", '{: data-flashcard-source="false" custom-riff-decks="d"}', v2)).toBe(false);
    });
});
