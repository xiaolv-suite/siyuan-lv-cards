/**
 * topic#150 LV-B-05：V2 探针查询失败必须返回 null（未验证），不得当成「无卡 / 已删净」。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { probeV2CardBlock, removeV2CardsByBlockIDs } from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

describe("topic#150 LV-B-05 · probeV2CardBlock 查询失败返回 null 而非 false", () => {
    let captured: Captured[] = [];
    afterEach(() => {
        vi.restoreAllMocks();
        captured = [];
    });

    it("查询抛错/超时 → probe 返回 null（不判无卡）", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockRejectedValue(new Error("network down"));
        await expect(probeV2CardBlock("blk-1")).resolves.toBeNull();
    });

    it("blockID 查询空但 primaryBlockID 查询失败 → null；两者返回空数组 → false；命中 → true", async () => {
        let mode: "primary-fail" | "empty" | "hit" = "primary-fail";
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            const field = payload?.query?.root?.field;
            if (field === "primaryBlockID") {
                if (mode === "primary-fail") throw new Error("timeout");
                if (mode === "hit") return { code: 0, data: { cards: [{ card: { id: "c2", sourceID: "blk-1" } }], total: 1 } } as any;
                return { code: 0, data: { cards: [], total: 0 } } as any;
            }
            if (mode === "hit") return { code: 0, data: { cards: [{ card: { id: "c1", sourceID: "blk-1" } }], total: 1 } } as any;
            return { code: 0, data: { cards: [], total: 0 } } as any;
        });

        await expect(probeV2CardBlock("blk-1")).resolves.toBeNull();
        mode = "empty";
        await expect(probeV2CardBlock("blk-1")).resolves.toBe(false);
        mode = "hit";
        await expect(probeV2CardBlock("blk-1")).resolves.toBe(true);
    });

    it("manageSourceLifecycle 报成功但回读查询失败 → 不判 verified，回落 manageCards remove", async () => {
        let queryCalls = 0;
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/queryCards") {
                queryCalls += 1;
                if (queryCalls === 1) {
                    return { code: 0, data: { cards: [{ card: { id: "card-1", sourceID: "src-1", blockID: "blk-1" }, sourceID: "src-1", sourceType: "block" }], total: 1 } } as any;
                }
                throw new Error("query unavailable");
            }
            if (url === "/api/flashcard/manageSourceLifecycle") {
                return { code: 0, data: {} } as any;
            }
            if (url === "/api/flashcard/manageCards") {
                return { code: 0, data: {} } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const res = await removeV2CardsByBlockIDs({ blockIDs: ["blk-1"] });
        const manageCards = captured.filter((c) => c.url === "/api/flashcard/manageCards");
        expect(res.hadCards).toBe(true);
        expect(res.verified, "查询不可用时不得回报 verified:true").toBe(false);
        expect(manageCards.length, "回读失败应回落 manageCards remove 兜底").toBeGreaterThan(0);
        expect(manageCards.some((c) => c.payload?.action === "remove" && (c.payload?.cardIDs ?? []).includes("card-1"))).toBe(true);
    });
});
