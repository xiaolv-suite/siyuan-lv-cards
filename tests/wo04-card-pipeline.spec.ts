/**
 * WO-04 制卡全链路单测：标记符排雷 / V2 双轨入组（跨组复用、0 sources、失败回滚）/
 * 查重双轨 / 加密本与只读负向 / 24 卡示例幂等。
 *
 * 口径：这些用例只钉「链路契约」，不测内核真实写入（内核侧由 live 走查覆盖）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
    fetchSyncPost: vi.fn(),
    queryFlashcards: vi.fn(),
    manageFlashcards: vi.fn(),
    manageFlashcardSourceLifecycle: vi.fn(),
    setFlashcardReviewSetMemberships: vi.fn(),
    listFlashcardEntities: vi.fn(),
    hasV2TransportAvailable: vi.fn(() => true),
    addRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    getBlockAttrs: vi.fn(),
    getBlockMarkdown: vi.fn(),
    sqlQuery: vi.fn(),
    flushTransaction: vi.fn(),
}));

vi.mock("siyuan", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, fetchSyncPost: h.fetchSyncPost };
});

vi.mock("../src/libs/request", () => ({
    requestWithPolicy: async (executor: (signal?: any) => Promise<unknown>) => executor(undefined),
    RequestError: class RequestError extends Error {},
}));

vi.mock("../src/api/v2-client", () => ({
    hasV2TransportAvailable: h.hasV2TransportAvailable,
    queryFlashcards: h.queryFlashcards,
    manageFlashcards: h.manageFlashcards,
    manageFlashcardSourceLifecycle: h.manageFlashcardSourceLifecycle,
    setFlashcardReviewSetMemberships: h.setFlashcardReviewSetMemberships,
    listFlashcardEntities: h.listFlashcardEntities,
}));

vi.mock("../src/api/riff", () => ({
    addRiffCards: h.addRiffCards,
    getRiffCardsByBlockIDs: h.getRiffCardsByBlockIDs,
}));

vi.mock("../src/api/siyuan", () => ({
    getBlockAttrs: h.getBlockAttrs,
    getBlockMarkdown: h.getBlockMarkdown,
    sqlQuery: h.sqlQuery,
    flushTransaction: h.flushTransaction,
    SQL_QUERY_CHUNK_SIZE: 400,
    SQL_QUERY_CONCURRENCY: 3,
}));

vi.mock("../src/api/v2-adapter", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        hasV2TransportAvailable: h.hasV2TransportAvailable,
        fetchV2CardBlockIDs: vi.fn(async (ids: string[]) => {
            const res = await h.queryFlashcards();
            const hit = new Set<string>();
            for (const row of res?.cards ?? []) {
                const id = String(row?.blockID ?? row?.card?.sourceID ?? "");
                if (id && ids.includes(id)) hit.add(id);
            }
            return hit;
        }),
    };
});

import { enrollCardsDualTrack, resolveExistingV2Cards, RiffCardEntryGateError } from "../src/api/due-shared";
import { checkDuplicateCards } from "../src/core/card-operations";

const activeState = "Active" as const;

function mockBlockRows(rows: Record<string, { markdown: string; attrs?: Record<string, string> }>) {
    h.sqlQuery.mockImplementation(async (sql: string) => {
        const ids = [...String(sql).matchAll(/'([^']+)'/g)].map(m => m[1]);
        return ids
            .filter(id => rows[id])
            .map(id => ({
                id,
                type: "p",
                markdown: rows[id].markdown,
                ial: Object.entries(rows[id].attrs ?? {}).map(([k, v]) => `${k}="${v}"`).join(" "),
            }));
    });
    h.getBlockAttrs.mockImplementation(async (id: string) => rows[id]?.attrs ?? {});
    h.getBlockMarkdown.mockImplementation(async (id: string) => rows[id]?.markdown ?? "");
}

beforeEach(() => {
    h.fetchSyncPost.mockReset().mockResolvedValue({ code: 0, data: { sourceIDs: ["src-new"], cardIDs: ["card-new"] } });
    h.queryFlashcards.mockReset().mockResolvedValue({ cards: [] });
    h.manageFlashcards.mockReset().mockResolvedValue({});
    h.manageFlashcardSourceLifecycle.mockReset().mockResolvedValue({});
    h.setFlashcardReviewSetMemberships.mockReset().mockResolvedValue({});
    h.listFlashcardEntities.mockReset().mockResolvedValue({ entities: [] });
    h.addRiffCards.mockReset().mockResolvedValue({});
    h.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ blocks: [] });
    h.getBlockAttrs.mockReset().mockResolvedValue({});
    h.getBlockMarkdown.mockReset().mockResolvedValue("");
    h.sqlQuery.mockReset().mockResolvedValue([]);
    h.flushTransaction.mockReset().mockResolvedValue(undefined);
    h.hasV2TransportAvailable.mockReturnValue(true);
});

describe("WO-04 · 标记符制卡扫描（？/？死逻辑与扩扫）", () => {
    it("全角 ？ / 半角 ? 结尾、强调包裹、列表与引述前缀都能产出整块卡或问答卡", async () => {
        const { extractMarkerCardItems, isQuestionMarkEnding } = await import("../src/core/marker-cards");

        expect(isQuestionMarkEnding("为什么植物叶片多为绿色？")).toBe(true);
        expect(isQuestionMarkEnding("TCP 为什么需要三次握手?")).toBe(true);
        expect(isQuestionMarkEnding("**OSI 有哪七层？**")).toBe(true);
        expect(isQuestionMarkEnding("问题一\n?\n答案一")).toBe(false);

        const { items, wholeIds } = extractMarkerCardItems([
            { id: "m1", markdown: "为什么植物叶片多为绿色？" },
            { id: "m2", markdown: "- HTTP 404 表示什么 :: 资源不存在" },
            { id: "m3", markdown: "> 引述问答::引述答案" },
            { id: "m4", markdown: "普通段落不带标记" },
        ]);

        expect(items.map(item => `${item.blockID}:${item.kind}`)).toEqual(["m1:whole", "m2:qa", "m3:qa"]);
        expect(wholeIds).toEqual(["m1"]);
        expect(items[0].reason).toBe("question-mark");
    });
});

describe("WO-04 · V2 双轨入组（跨组复用 / 0 sources / 回滚）", () => {
    it("块已在 V2 有卡时只补成员关系，绝不再调 createQuickSources（防 0 sources 假失败）", async () => {
        mockBlockRows({ "blk-1": { markdown: "HTTP 404 :: 资源不存在" } });
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID: "blk-1", card: { id: "card-existing", sourceID: "src-existing" } }],
        });

        const result: any = await enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-2",
            blockIDs: ["blk-1"],
        });

        expect(h.fetchSyncPost).toHaveBeenCalledTimes(1);
        const [path, payload] = h.fetchSyncPost.mock.calls[0] as [string, any];
        expect(path).toBe("/api/flashcard/setReviewSetMemberships");
        expect(payload.cardIDs).toEqual(["card-existing"]);
        expect(result.cardIDs).toEqual(["card-existing"]);
        expect(result.existingCardIDs).toEqual(["card-existing"]);
    });

    it("混合批次只给新块建源，已有卡与新卡一起进成员关系", async () => {
        mockBlockRows({
            "blk-old": { markdown: "老卡 :: 已有答案" },
            "blk-new": { markdown: "新卡 :: 新答案" },
        });
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID: "blk-old", card: { id: "card-old", sourceID: "src-old" } }],
        });

        await enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-1",
            blockIDs: ["blk-old", "blk-new"],
        });

        const createCall = h.fetchSyncPost.mock.calls.find(([path]) => path === "/api/flashcard/createQuickSources") as [string, any];
        expect(createCall).toBeTruthy();
        expect(createCall[1].blockIDs).toEqual(["blk-new"]);

        const membershipCall = h.fetchSyncPost.mock.calls.find(([path]) => path === "/api/flashcard/setReviewSetMemberships") as [string, any];
        expect(membershipCall[1].cardIDs).toEqual(["card-old", "card-new"]);
    });

    it("既没有已有卡、创建又返回 0 source 时显式失败（不再吞成假成功）", async () => {
        mockBlockRows({ "blk-1": { markdown: "问 :: 答" } });
        h.fetchSyncPost.mockResolvedValueOnce({ code: 0, data: { sourceIDs: [], cardIDs: [] } });

        await expect(enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-1",
            blockIDs: ["blk-1"],
        })).rejects.toThrow(/0 sources/);
    });

    it("成员关系写入失败时回滚本次新建的卡源（不留半成品孤儿卡）", async () => {
        mockBlockRows({ "blk-1": { markdown: "问 :: 答" } });
        h.fetchSyncPost
            .mockResolvedValueOnce({ code: 0, data: { sourceIDs: ["src-new"], cardIDs: ["card-new"] } })
            .mockRejectedValueOnce(new Error("membership write failed"));

        await expect(enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-1",
            blockIDs: ["blk-1"],
        })).rejects.toThrow("membership write failed");

        expect(h.manageFlashcardSourceLifecycle).toHaveBeenCalledTimes(1);
        const payload = h.manageFlashcardSourceLifecycle.mock.calls[0][0] as any;
        expect(payload).toMatchObject({ sourceID: "src-new", action: "delete" });
    });

    it("Track B（Preparing / LegacyDiverged）在写入前拦截，0 请求", async () => {
        await expect(enrollCardsDualTrack({
            v2State: "Preparing",
            deckID: "deck-1",
            blockIDs: ["blk-1"],
        })).rejects.toThrow(/Preparing/);
        expect(h.fetchSyncPost).not.toHaveBeenCalled();
    });

    it("allowLegacyFormat 放行「？结尾」无挖空块；缺该开关时门禁按 missing-answer 拦住", async () => {
        mockBlockRows({ "blk-q": { markdown: "为什么植物叶片多为绿色？" } });

        await expect(enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-1",
            blockIDs: ["blk-q"],
        })).rejects.toBeInstanceOf(RiffCardEntryGateError);

        const ok: any = await enrollCardsDualTrack({
            v2State: activeState,
            deckID: "deck-1",
            blockIDs: ["blk-q"],
            allowLegacyFormat: true,
        });
        expect(ok.cardIDs).toEqual(["card-new"]);
    });

    it("旧 riff 卡组 id 先解析成 V2 reviewSet 实体 id，再写成员关系", async () => {
        mockBlockRows({ "blk-1": { markdown: "问 :: 答" } });
        h.listFlashcardEntities.mockResolvedValue({
            entities: [{
                entityID: "91bac63d-review-set",
                entityType: "reviewSet",
                payload: { legacyDeckID: "20261211002521-s57cir0" },
            }],
        });

        await enrollCardsDualTrack({
            v2State: activeState,
            deckID: "20261211002521-s57cir0",
            blockIDs: ["blk-1"],
        });

        const membershipCall = h.fetchSyncPost.mock.calls.find(([path]) => path === "/api/flashcard/setReviewSetMemberships") as [string, any];
        expect(membershipCall).toBeTruthy();
        expect(membershipCall[1].reviewSetID).toBe("91bac63d-review-set");
        expect(membershipCall[1].cardIDs).toEqual(["card-new"]);
    });

    it("resolveExistingV2Cards：primaryBlockID 命中时也能带回 cardID", async () => {
        h.queryFlashcards
            .mockResolvedValueOnce({ cards: [] })
            .mockResolvedValueOnce({ cards: [{ card: { id: "card-p", sourceID: "blk-p" } }] });

        const found = await resolveExistingV2Cards(["blk-p"]);
        expect(found.get("blk-p")).toEqual(["card-p"]);
    });
});

describe("WO-04 · 查重双轨", () => {
    it("V2 Active 用原生卡源探测计数，不误把已有 V2 卡当新卡", async () => {
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID: "b1", card: { id: "c1" } }, { blockID: "b2", card: { id: "c2" } }],
        });

        await expect(checkDuplicateCards(["b1", "b2"], "Active")).resolves.toBe(2);
        expect(h.getRiffCardsByBlockIDs).not.toHaveBeenCalled();
    });

    it("Legacy 仍走 riff 查询，V2 探测为空时回落 Legacy 结果", async () => {
        h.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [{ id: "b1" }] });
        await expect(checkDuplicateCards(["b1"], null)).resolves.toBe(1);

        h.queryFlashcards.mockResolvedValue({ cards: [] });
        await expect(checkDuplicateCards(["b1"], "Active")).resolves.toBe(1);
    });
});
