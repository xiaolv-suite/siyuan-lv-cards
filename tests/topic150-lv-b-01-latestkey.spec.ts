/**
 * topic#150 LV-B-01：V2 读请求默认不再共享 latestKey；显式 latestKey 仍保留最新者胜取消；截断如实标 truncated。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { queryFlashcards } from "../src/api/v2-client";
import { listV2HelperCards } from "../src/api/v2-adapter";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("topic#150 LV-B-01 · latestKey 默认关闭，同端点并发读互不取消", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("同端点 queryCards 两种不同载荷并发 → 两者各自正常返回（不再互消）", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            const marker = payload?.query?.root?.value ?? "none";
            await sleep(marker === "A" ? 35 : 10);
            return { code: 0, data: { cards: [{ card: { id: `card-${marker}`, sourceID: `blk-${marker}` } }], total: 1 } } as any;
        });
        const [a, b] = await Promise.all([
            queryFlashcards({ query: { version: 1, root: { operator: "predicate", field: "blockID", comparator: "equal", value: "A" } } }),
            queryFlashcards({ query: { version: 1, root: { operator: "predicate", field: "blockID", comparator: "equal", value: "B" } } }),
        ]);
        expect((a.cards?.[0] as any)?.card?.id).toBe("card-A");
        expect((b.cards?.[0] as any)?.card?.id).toBe("card-B");
    });

    it("显式 latestKey 的取消语义仍生效：旧请求被 supersede 抛 StaleRequestError，新请求正常返回", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            const marker = payload?.query?.root?.value ?? "none";
            await sleep(marker === "OLD" ? 40 : 5);
            return { code: 0, data: { cards: [{ card: { id: `card-${marker}` } }], total: 1 } } as any;
        });
        const first = queryFlashcards({ query: { version: 1, root: { value: "OLD" } } }, { latestKey: "explicit-lane" });
        const second = queryFlashcards({ query: { version: 1, root: { value: "NEW" } } }, { latestKey: "explicit-lane" });
        await expect(first).rejects.toMatchObject({ name: "StaleRequestError" });
        await expect(second).resolves.toMatchObject({ cards: [{ card: { id: "card-NEW" } }] });
    });

    it("listV2HelperCards 达到 maxCards 上限时如实标 truncated=true", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async () => {
            const cards = Array.from({ length: 500 }, (_, i) => ({
                card: { id: `card-${i}`, sourceID: `blk-${i}` },
                reviewState: { due: 0, suspended: false, buriedUntil: 0 },
            }));
            return { code: 0, data: { cards, total: 2000 } } as any;
        });
        const res = await listV2HelperCards("Active" as any, { maxCards: 500 });
        expect(res.cards.length).toBe(500);
        expect(res.truncated).toBe(true);
    });
});
