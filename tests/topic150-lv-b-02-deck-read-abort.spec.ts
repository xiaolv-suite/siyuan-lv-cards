/**
 * topic#150 LV-B-02：重命名/删除卡组前 getEntity 读取失败必须中止，禁止用默认值覆盖卡组配置且保留版本条件。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { removeReviewSetOrRiffDeck, renameReviewSetOrRiffDeck } from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

describe("topic#150 LV-B-02 · 重命名/删除卡组读现状失败即中止", () => {
    let captured: Captured[] = [];
    let getEntityImpl: () => Promise<any> = async () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-1", payload: {} } } });

    afterEach(() => {
        vi.restoreAllMocks();
        captured = [];
    });

    function setup() {
        captured = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/getEntity") return getEntityImpl();
            return { code: 0, data: {} } as any;
        });
    }

    it("getEntity 抛错 → 重命名中止、无 mutateEntities 写请求", async () => {
        setup();
        getEntityImpl = async () => { throw new Error("timeout"); };
        await expect(renameReviewSetOrRiffDeck("Active", "deck-1", "新名字")).rejects.toThrow(/读取卡组现状失败/);
        expect(captured.some((c) => c.url === "/api/flashcard/mutateEntities")).toBe(false);
    });

    it("getEntity 返回 found:false/缺 revisionID → 中止且不写默认配置", async () => {
        setup();
        getEntityImpl = async () => ({ code: 0, data: { found: false } });
        await expect(renameReviewSetOrRiffDeck("Active", "deck-1", "新名字")).rejects.toThrow(/读取卡组现状失败/);
        getEntityImpl = async () => ({ code: 0, data: { found: true, revision: { payload: { newLimit: 77 } } } });
        await expect(renameReviewSetOrRiffDeck("Active", "deck-1", "新名字")).rejects.toThrow(/读取卡组现状失败/);
        expect(captured.some((c) => c.url === "/api/flashcard/mutateEntities")).toBe(false);
    });

    it("成功路径保留原限额/排序/复习模式并带 expectedRevisionID", async () => {
        setup();
        getEntityImpl = async () => ({
            code: 0,
            data: {
                found: true,
                revision: {
                    revisionID: "rev-9",
                    payload: { newLimit: 77, reviewLimit: 188, defaultReviewMode: "cram", order: { mode: "random", seed: 3 } },
                },
            },
        });
        await renameReviewSetOrRiffDeck("Active", "deck-1", "新名字");
        const mutate = captured.find((c) => c.url === "/api/flashcard/mutateEntities");
        expect(mutate).toBeTruthy();
        const mutation = mutate!.payload.mutations[0];
        expect(mutation.expectedRevisionID).toBe("rev-9");
        expect(mutation.payload.newLimit).toBe(77);
        expect(mutation.payload.reviewLimit).toBe(188);
        expect(mutation.payload.defaultReviewMode).toBe("cram");
        expect(mutation.payload.order).toEqual({ mode: "random", seed: 3 });
        expect(mutation.payload.name).toBe("新名字");
    });

    it("删除卡组 getEntity 失败 → 中止无 deleteReviewSet；成功保留 expectedRevisionID", async () => {
        setup();
        getEntityImpl = async () => { throw new Error("cancelled"); };
        await expect(removeReviewSetOrRiffDeck("Active", "deck-1")).rejects.toThrow(/读取卡组现状失败/);
        expect(captured.some((c) => c.url === "/api/flashcard/deleteReviewSet")).toBe(false);

        getEntityImpl = async () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-3", payload: {} } } });
        await removeReviewSetOrRiffDeck("Active", "deck-1");
        const del = captured.find((c) => c.url === "/api/flashcard/deleteReviewSet");
        expect(del?.payload.expectedRevisionID).toBe("rev-3");
    });
});
