/**
 * 闪卡 3.9.0 线上问题回归（topic#148）：迁移后卡片带 hasUnresolvedConflict=true 时，
 * 内核 queryCards / previewReviewSet 默认排除这些卡片（不传 includeConflicts:true 就返回 0 条），
 * summarizeReviewSets / getStatistics 也把它们排除在 cards/due/currentCards 之外（只回 included）。
 * 插件必须与原生前端一致：列表/管理查询显式 includeConflicts:true，并用 included 兜底卡组张数、
 * 用冲突感知查询兜底总览总卡数/到期数，否则首页落新手空态、卡组管理 10 组全 0 张。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import * as siyuanMod from "siyuan";
import {
    fetchV2CardBlockIDs,
    listDecksDualTrack,
    loadDueQueueDualTrack,
    probeV2CardBlock,
    queryCardsDualTrack,
    summarizeV2ConflictCardsSafe,
    summarizeV2OverviewDualTrack,
} from "../src/api/v2-adapter";
import {
    getDueCardsDualTrack,
    invalidateDueCache,
    setActiveReviewSessionProvider,
    setDueV2StateProvider,
} from "../src/api/due-shared";

type Captured = { url: string; payload: any };

function conflictFixtureCards(now: number) {
    return [
        {
            card: { id: "c-review-due", sourceID: "src-1", generationStatus: "active" },
            reviewState: { cardID: "c-review-due", state: "review", due: now - 3_600_000, reps: 3, lapses: 0, suspended: false },
            sourceType: "block",
            sourceStatus: "active",
            sourceBlockID: "blk-1",
            sourceTitle: "冲突卡一 · 已到期",
            hasUnresolvedConflict: true,
        },
        {
            card: { id: "c-new-due", sourceID: "src-2", generationStatus: "active" },
            reviewState: { cardID: "c-new-due", state: "new", due: now - 1_000, reps: 0, lapses: 0, suspended: false },
            sourceType: "block",
            sourceStatus: "active",
            sourceBlockID: "blk-2",
            sourceTitle: "冲突卡二 · 新卡到期",
            hasUnresolvedConflict: true,
        },
        {
            card: { id: "c-future", sourceID: "src-3", generationStatus: "active" },
            reviewState: { cardID: "c-future", state: "review", due: now + 3 * 86_400_000, reps: 2, lapses: 0, suspended: false },
            sourceType: "block",
            sourceStatus: "active",
            sourceBlockID: "blk-3",
            sourceTitle: "冲突卡三 · 未到期",
            hasUnresolvedConflict: true,
        },
    ];
}

/** 复刻 3.9.0 宿主（topic#148 只读探针）行为：缺失 includeConflicts 的列表查询一律 0 条。 */
function installConflictKernelMock(captured: Captured[], opts: { now?: number } = {}) {
    const now = opts.now ?? Date.now();
    const cards = conflictFixtureCards(now);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const slice = (arr: any[], offset = 0, limit = 20) => arr.slice(offset, offset + limit);
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        if (url === "/api/flashcard/listEntities") {
            if (payload?.entityType === "reviewSet") {
                return {
                    code: 0,
                    data: {
                        entities: [
                            {
                                entityID: "rs-a",
                                entityType: "reviewSet",
                                payload: { id: "rs-a", name: "阶段2 · 异常处理与调度", legacyDeckID: "legacy-a" },
                            },
                        ],
                    },
                } as any;
            }
            if (payload?.entityType === "reviewSetMembership") {
                return {
                    code: 0,
                    data: {
                        entities: cards.map((row, i) => ({
                            entityID: `mem-${i}`,
                            entityType: "reviewSetMembership",
                            payload: { id: `mem-${i}`, cardID: row.card.id, reviewSetID: "rs-a", mode: "include" },
                        })),
                        total: cards.length,
                    },
                } as any;
            }
            return { code: 0, data: { entities: [], total: 0 } } as any;
        }
        if (url === "/api/flashcard/summarizeReviewSets") {
            return {
                code: 0,
                data: {
                    summaries: {
                        "rs-a": { reviewSetID: "rs-a", cards: 0, due: 0, included: cards.length, excluded: 0 },
                    },
                },
            } as any;
        }
        if (url === "/api/flashcard/getStatistics") {
            return {
                code: 0,
                data: {
                    overview: {
                        currentCards: 0,
                        deletedCards: 0,
                        reviewStates: { new: 0, learning: 0, review: 0, relearning: 0 },
                    },
                    dashboard: { pastDue: 0 },
                    futureDue: [{ start: todayStart.getTime(), cards: 0 }],
                },
            } as any;
        }
        if (url === "/api/flashcard/previewReviewSet" || url === "/api/flashcard/queryCards") {
            const options = payload?.options || {};
            if (options.includeConflicts !== true) {
                // 3.9.0 默认排除冲突卡：返回 0 条
                return url === "/api/flashcard/previewReviewSet"
                    ? ({ code: 0, data: { cardIDs: [], cards: [], total: 0 } } as any)
                    : ({ code: 0, data: { cards: [], total: 0 } } as any);
            }
            const rows = slice(cards, Number(options.offset ?? 0), Number(options.limit ?? 20));
            if (url === "/api/flashcard/previewReviewSet") {
                return {
                    code: 0,
                    data: { cardIDs: rows.map((r) => r.card.id), cards: rows, total: cards.length },
                } as any;
            }
            return {
                code: 0,
                data: { cards: rows, ...(options.includeTotal ? { total: cards.length } : {}) },
            } as any;
        }
        return { code: 0, data: {} } as any;
    });
}

describe("v4.3 · 闪卡 0 张线上问题：3.9.0 冲突卡（hasUnresolvedConflict）可见性与计数兜底", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        setDueV2StateProvider(null);
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { config: { flashcard: { newCardLimit: 20, reviewCardLimit: 200 } }, languages: {} },
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setDueV2StateProvider(null);
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
    });

    it("[P0] queryCardsDualTrack 卡包/全局查询都必须携带 includeConflicts:true，否则 3.9.0 返回 0 张", async () => {
        const captured: Captured[] = [];
        installConflictKernelMock(captured);

        const byDeck = await queryCardsDualTrack({ v2State: "Active", deckID: "rs-a", page: 1, pageSize: 20, sortBy: "due" });
        expect(byDeck.blocks).toHaveLength(3);
        expect(byDeck.total).toBe(3);
        const previewCall = captured.find((c) => c.url === "/api/flashcard/previewReviewSet");
        expect(previewCall?.payload?.options?.includeConflicts).toBe(true);

        captured.length = 0;
        const global = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(global.blocks).toHaveLength(3);
        const queryCall = captured.find((c) => c.url === "/api/flashcard/queryCards");
        expect(queryCall?.payload?.options?.includeConflicts).toBe(true);
        // 内核原生前端始终传 query AST；无筛选时用 matchAll
        expect(queryCall?.payload?.query).toEqual({ version: 1, root: { operator: "matchAll" } });
    });

    it("[P0] fetchV2CardBlockIDs / probeV2CardBlock 必须携带 includeConflicts:true，否则已入 V2 的块被漏判", async () => {
        const captured: Captured[] = [];
        installConflictKernelMock(captured);

        const ids = await fetchV2CardBlockIDs(["blk-1", "blk-2"]);
        expect(ids.has("blk-1")).toBe(true);
        expect(ids.has("blk-2")).toBe(true);
        expect(captured.some((c) => c.url === "/api/flashcard/queryCards" && c.payload?.options?.includeConflicts === true)).toBe(true);

        const probe = await probeV2CardBlock("blk-1");
        expect(probe).toBe(true);
    });

    it("[P0] 总览与卡组列表不得把冲突卡算成 0 张：included 兜底卡组张数，冲突感知查询兜底总卡数/到期数", async () => {
        const captured: Captured[] = [];
        const now = Date.now();
        installConflictKernelMock(captured, { now });

        const decks = await listDecksDualTrack("Active");
        expect(decks).toHaveLength(1);
        expect(decks[0]).toMatchObject({ id: "rs-a", name: "阶段2 · 异常处理与调度", size: 3, legacyDeckID: "legacy-a" });

        const overview = await summarizeV2OverviewDualTrack("Active", decks);
        // T-NC-03：getStatistics 是唯一数字源（原生排除未解决冲突卡），冲突卡仅作为差额说明计数。
        expect(overview.totalCards).toBe(0);
        expect(overview.dueCount).toBe(0);
        expect(overview.newCount).toBe(0);
        expect(overview.oldCount).toBe(0);
        expect(overview.dueSource).toBe("statistics");
        expect(overview.conflictCards).toBe(3);
        expect(overview.conflictDueCount).toBe(2);
        expect(overview.perDeckSummary["rs-a"]).toMatchObject({ cards: 3, due: 0 });
    });

    it("[P0] 总览有冲突待学而内核会话不排冲突卡：摘要只读返回冲突/到期冲突数（不创建会话）", async () => {
        const captured: Captured[] = [];
        const now = Date.now();
        installConflictKernelMock(captured, { now });

        const summary = await summarizeV2ConflictCardsSafe("Active", now);
        expect(summary).toEqual({ totalCards: 3, conflictCards: 3, conflictDueCount: 2 });
        expect(captured.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
        expect(captured.some((c) => c.url === "/api/flashcard/queryCards" && c.payload?.options?.includeConflicts === true)).toBe(true);
    });

    it("[P0] 复习到期队列双轨在冲突卡工作区仍能取到到期卡（不再被 overview 的 0 覆盖成空）", async () => {
        const captured: Captured[] = [];
        installConflictKernelMock(captured);

        const due = await getDueCardsDualTrack("", "Active");
        expect(due.cards.map((c) => c.cardID).sort()).toEqual(["c-new-due", "c-review-due"]);
        expect(due.unreviewedCount).toBe(2);
        expect(due.unreviewedNewCardCount).toBe(1);
        expect(due.unreviewedOldCardCount).toBe(1);
    });

    it("[P1] 正常无冲突工作区维持原统计口径（statistics 优先，不额外扫全库）", async () => {
        const captured: Captured[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: {
                        entities: [
                            { entityID: "rs-ok", entityType: "reviewSet", payload: { name: "正常卡组" } },
                        ],
                    },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return { code: 0, data: { summaries: { "rs-ok": { reviewSetID: "rs-ok", cards: 10, due: 4, included: 10, excluded: 0 } } } } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 30, reviewStates: { new: 3, learning: 2, review: 5, relearning: 0 } },
                        dashboard: { pastDue: 10 },
                    },
                } as any;
            }
            return { code: 0, data: { cards: [], entities: [] } } as any;
        });

        const decks = await listDecksDualTrack("Active");
        expect(decks[0].size).toBe(10);
        const overview = await summarizeV2OverviewDualTrack("Active", decks);
        expect(overview.totalCards).toBe(30);
        expect(overview.dueCount).toBe(10);
        expect(overview.newCount).toBe(3);
        expect(overview.oldCount).toBe(7);
        expect(overview.dueSource).toBe("statistics");
        // 正常路径不需要扫全库 conflict 兜底
        expect(captured.some((c) => c.url === "/api/flashcard/queryCards")).toBe(false);
    });

    it("[3.9.1 上游对齐] startSession 返回 conflictBlocked:true 时直接作为权威信号返回空队列（不再拉 getSessionQueue）", async () => {
        const captured: Captured[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: "sess-conflict" }, conflictBlocked: true } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return { code: 0, data: { cards: [] } } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const due = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "all", reviewedIDs: [] });
        expect(due).toMatchObject({
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            v2SessionID: "sess-conflict",
            conflictBlocked: true,
        });
        expect(captured.some((c) => c.url === "/api/flashcard/startSession")).toBe(true);
        expect(captured.some((c) => c.url === "/api/flashcard/getSessionQueue")).toBe(false);
        expect(captured.some((c) => c.url === "/api/flashcard/queryCards")).toBe(false);
    });

    it("[3.9.1 上游对齐] conflictBlocked 随 getSessionQueue 响应返回且队列为空时也作为权威信号", async () => {
        const captured: Captured[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: "sess-queue-flag" } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return { code: 0, data: { cards: [], conflictBlocked: true } } as any;
            }
            return { code: 0, data: {} } as any;
        });
        const due = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "all", reviewedIDs: [] });
        expect(due.conflictBlocked).toBe(true);
        expect(due.cards).toEqual([]);
    });

    it("[旧内核兼容] startSession/getSessionQueue 无 conflictBlocked 字段时不伪造信号（由只读冲突摘要兜底）", async () => {
        const captured: Captured[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: "sess-old" } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return { code: 0, data: { cards: [] } } as any;
            }
            return { code: 0, data: {} } as any;
        });
        const due = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "all", reviewedIDs: [] });
        expect(due.conflictBlocked).toBeUndefined();
        expect("conflictBlocked" in due).toBe(false);
        expect(due.cards).toEqual([]);
    });

    it("[3.9.1 上游文案] 冲突引导指向「管理闪卡 → 冲突」且中英对齐；空态信号接入不额外扫库", () => {
        const zh = JSON.parse(readFileSync("public/i18n/zh-CN.json", "utf8"));
        const en = JSON.parse(readFileSync("public/i18n/en.json", "utf8"));
        expect(zh.dashboard.conflictBlockedNotice).toContain("管理闪卡 → 冲突");
        expect(en.dashboard.conflictBlockedNotice).toContain("Manage flashcards → Conflicts");
        expect(zh.review.readyConflictDesc).toContain("管理闪卡 → 冲突");
        expect(en.review.readyConflictDesc).toContain("Manage flashcards → Conflicts");
        expect(zh.review.readyConflictBlockedTitle).toBeTruthy();
        expect(en.review.readyConflictBlockedTitle).toBeTruthy();
        expect(zh.review.readyConflictBlockedDesc).toContain("管理闪卡 → 冲突");
        expect(en.review.readyConflictBlockedDesc).toContain("Manage flashcards → Conflicts");
        expect(zh.dashboard.conflictBlockedNotice).toContain("${conflict}");
        expect(zh.dashboard.conflictBlockedNotice).toContain("${due}");
        const reviewSrc = readFileSync("src/ui/review.svelte", "utf8");
        expect(reviewSrc).toMatch(/conflictBlockedByKernel\s*=\s*\(data as any\)\?\.conflictBlocked === true/);
        expect(reviewSrc).toMatch(/!conflictBlockedByKernel && queueV2State === "Active"/);
        expect(reviewSrc).toContain("conflictBlockedSignal={conflictBlockedByKernel}");
        const readySrc = readFileSync("src/ui/review/ReviewReadyDashboard.svelte", "utf8");
        expect(readySrc).toContain("readyConflictBlockedTitle");
        expect(readySrc).toContain("readyConflictBlockedDesc");
    });
});
