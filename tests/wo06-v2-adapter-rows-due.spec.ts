import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    loadDueQueueDualTrack,
    queryCardsDualTrack,
    summarizeV2OverviewDualTrack,
} from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

/** 3 张卡共享 1 个源块（3.9「同源多卡」） */
function sameSourceCards() {
    return [
        { card: { id: "card-a", sourceID: "blk-1" }, reviewState: { reps: 1, due: 1, state: "review" }, sourceType: "block" },
        { card: { id: "card-b", sourceID: "blk-1" }, reviewState: { reps: 2, due: 2, state: "review" }, sourceType: "cloze" },
        { card: { id: "card-c", sourceID: "blk-1" }, reviewState: { reps: 3, due: 3, state: "review" }, sourceType: "image-occlusion" },
    ];
}

describe("WO-06 v2-adapter：同源多卡 / 请求通道 / 到期数口径 / 多组混刷", () => {
    let captured: Captured[] = [];

    beforeEach(() => {
        captured = [];
        vi.restoreAllMocks();
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/previewReviewSet") {
                const limit = Number(payload?.options?.limit ?? 20);
                const cards = sameSourceCards();
                return { code: 0, data: { cards: cards.slice(0, Math.min(limit, cards.length)), total: cards.length } } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                const cards = sameSourceCards();
                const limit = Number(payload?.options?.limit ?? 20);
                return { code: 0, data: { cards: cards.slice(0, Math.min(limit, cards.length)), total: cards.length } } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: {
                        entities: [
                            { entityID: "d1", entityType: "reviewSet", payload: { name: "组一" } },
                            { entityID: "d2", entityType: "reviewSet", payload: { name: "组二" } },
                        ],
                        total: 2,
                    },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: { summaries: { d1: { cards: 10, due: 5 }, d2: { cards: 10, due: 6 } } },
                } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                const globalThisAny = globalThis as any;
                if (globalThisAny.__wo06NoPastDue) {
                    return { code: 0, data: { overview: { currentCards: 20 }, reviewStates: { new: 2, review: 8 } } } as any;
                }
                if (globalThisAny.__wo06TodayDue) {
                    const start = new Date();
                    start.setHours(0, 0, 0, 0);
                    return {
                        code: 0,
                        data: {
                            overview: { currentCards: 20, reviewStates: { new: 2, review: 8 } },
                            dashboard: { pastDue: 0 },
                            futureDue: [{ start: start.getTime(), cards: 24 }],
                        },
                    } as any;
                }
                if (globalThisAny.__wo06PastAndToday) {
                    const today = new Date();
                    today.setHours(0, 0, 0, 0);
                    const tomorrow = new Date(today);
                    tomorrow.setDate(today.getDate() + 1);
                    return {
                        code: 0,
                        data: {
                            overview: { currentCards: 20, reviewStates: { new: 2, review: 8 } },
                            dashboard: { pastDue: 2 },
                            futureDue: [
                                { start: today.getTime(), cards: 5 },
                                { start: tomorrow.getTime(), cards: 9 },
                            ],
                        },
                    } as any;
                }
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 20, reviewStates: { new: 2, review: 8 } },
                        dashboard: { pastDue: 7 },
                    },
                } as any;
            }
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: "session-1" } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return { code: 0, data: { cards: [] } } as any;
            }
            return { code: 0, data: { cards: [], total: 0, entities: [], total_: 0 } } as any;
        });
    });

    afterEach(() => {
        delete (globalThis as any).__wo06NoPastDue;
        delete (globalThis as any).__wo06TodayDue;
        delete (globalThis as any).__wo06PastAndToday;
        vi.restoreAllMocks();
    });

    describe("列表主键：折叠 vs 平铺", () => {
        it("默认按卡源折叠：3 张同源卡只出 1 行", async () => {
            const res = await queryCardsDualTrack({ v2State: "Active", deckID: "d1", page: 1, pageSize: 10 });
            expect(res.blocks).toHaveLength(1);
            expect(res.blocks[0].id).toBe("blk-1");
            expect((res.blocks[0] as any).riffCard.cardID).toBe("card-a");
        });

        it("groupBySource:false 平铺单卡：3 张同源卡各自成行且 cardID 互异", async () => {
            const res = await queryCardsDualTrack({
                v2State: "Active", deckID: "d1", page: 1, pageSize: 10, groupBySource: false,
            });
            expect(res.blocks).toHaveLength(3);
            expect(res.blocks.map(b => (b as any).riffCard.cardID)).toEqual(["card-a", "card-b", "card-c"]);
            // 块身份不丢：一行仍指向同一个源块，供详情/关系/拖拽复用
            expect(res.blocks.map(b => b.id)).toEqual(["blk-1", "blk-1", "blk-1"]);
            // 每行的卡源类型不同，卡型筛选才有依据（图片遮挡等原生高级卡源）
            expect(res.blocks.map(b => (b as any).riffCard.sourceType)).toEqual(["block", "cloze", "image-occlusion"]);
        });

        it("平铺模式把 groupBySource:false 透传给内核，折叠模式保持 true", async () => {
            captured = [];
            await queryCardsDualTrack({ v2State: "Active", deckID: "d1", page: 1, pageSize: 10, groupBySource: false });
            const flat = captured.find(c => c.url === "/api/flashcard/previewReviewSet");
            expect(flat?.payload.options.groupBySource).toBe(false);

            captured = [];
            await queryCardsDualTrack({ v2State: "Active", deckID: "d1", page: 1, pageSize: 10 });
            const folded = captured.find(c => c.url === "/api/flashcard/previewReviewSet");
            expect(folded?.payload.options.groupBySource).toBe(true);
        });

        it("limit 仍为 pageSize+1（用于判断 hasMore），不因平铺放大整页", async () => {
            captured = [];
            await queryCardsDualTrack({ v2State: "Active", deckID: "d1", page: 2, pageSize: 2, groupBySource: false });
            const call = captured.find(c => c.url === "/api/flashcard/previewReviewSet");
            expect(call?.payload.options.limit).toBe(3);
            expect(call?.payload.options.offset).toBe(2);
        });
    });

    describe("四端对账：到期数口径", () => {
        it("getStatistics.dashboard.pastDue 优先，不再把各卡组 due 求和（5+6 不会变 11）", async () => {
            const res = await summarizeV2OverviewDualTrack("Active");
            expect(res.dueCount).toBe(7);
            expect(res.dueSource).toBe("statistics");
            // 单组展示值仍保留，供卡组面板使用
            expect(res.perDeckSummary.d1.due).toBe(5);
            expect(res.perDeckSummary.d2.due).toBe(6);
        });

        it("今日到期 = pastDue + futureDue 今天桶；凌晨 pastDue=0 时不再把 24 张压成 0", async () => {
            (globalThis as any).__wo06TodayDue = true;
            const res = await summarizeV2OverviewDualTrack("Active");
            expect(res.dueCount).toBe(24);
            expect(res.dueSource).toBe("statistics");
        });

        it("今日桶只取今天：pastDue 2 + 今天 5 + 明天 9 = 7，不把未来桶算进来", async () => {
            (globalThis as any).__wo06PastAndToday = true;
            const res = await summarizeV2OverviewDualTrack("Active");
            expect(res.dueCount).toBe(7);
            expect(res.dueSource).toBe("statistics");
        });

        it("统计缺失时才回退 Σ卡组 due，并标记 dueSource=sum", async () => {
            (globalThis as any).__wo06NoPastDue = true;
            const res = await summarizeV2OverviewDualTrack("Active");
            expect(res.dueCount).toBe(11);
            expect(res.dueSource).toBe("sum");
        });
    });

    describe("多组混刷 / 父组子树", () => {
        it("reviewSetIDs 多值时发数组且不发单值 reviewSetID", async () => {
            captured = [];
            await loadDueQueueDualTrack({
                v2State: "Active",
                scopeKey: "deck:parent",
                reviewSetIDs: ["parent", "c1", "c2"],
            });
            const start = captured.find(c => c.url === "/api/flashcard/startSession");
            expect(start?.payload.reviewSetIDs).toEqual(["parent", "c1", "c2"]);
            expect(start?.payload).not.toHaveProperty("reviewSetID");
        });

        it("单个卡组仍走兼容的单值 reviewSetID", async () => {
            captured = [];
            await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "deck:solo" });
            const start = captured.find(c => c.url === "/api/flashcard/startSession");
            expect(start?.payload.reviewSetID).toBe("solo");
            expect(start?.payload).not.toHaveProperty("reviewSetIDs");
        });

        it("Cram 混刷：newLimit/reviewLimit 显式给到 1000，避免被预设限额截断", async () => {
            captured = [];
            await loadDueQueueDualTrack({
                v2State: "Active",
                scopeKey: "deck:parent",
                reviewSetIDs: ["parent", "c1"],
                isCram: true,
            });
            const start = captured.find(c => c.url === "/api/flashcard/startSession");
            expect(start?.payload.newLimit).toBe(1000);
            expect(start?.payload.reviewLimit).toBe(1000);
            expect(start?.payload.reviewMode).toBe("reinforcement");
        });

        it("去重与空值健壮：重复/空白 ID 不会污染 reviewSetIDs", async () => {
            captured = [];
            await loadDueQueueDualTrack({
                v2State: "Active",
                scopeKey: "deck:parent",
                reviewSetIDs: ["parent", " c1 ", "", "c1"],
            });
            const start = captured.find(c => c.url === "/api/flashcard/startSession");
            expect(start?.payload.reviewSetIDs).toEqual(["parent", "c1"]);
        });
    });
});
