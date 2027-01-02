import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    normalizeConflictGroups,
    normalizeInvalidSourcesReport,
    summarizeNativeInvalidSources,
} from "../src/core/native-maintenance";
import {
    deleteFlashcardInvalidSources,
    inspectFlashcardInvalidSources,
    listFlashcardConflicts,
} from "../src/api/v2-client";
import { summarizeV2OverviewDualTrack } from "../src/api/v2-adapter";
import { invalidateDueCache, setActiveReviewSessionProvider, setDueV2StateProvider } from "../src/api/due-shared";

function statsPayload(now: number, opts: { currentCards: number; pastDue: number; todayCards: number; newCount: number; reviewCount?: number }) {
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    return {
        overview: {
            currentCards: opts.currentCards,
            reviewStates: { new: opts.newCount, learning: 0, review: opts.reviewCount ?? 0, relearning: 0 },
        },
        dashboard: { pastDue: opts.pastDue },
        futureDue: [
            { start: todayStart.getTime(), cards: opts.todayCards },
            { start: todayStart.getTime() + 86_400_000, cards: 99 },
        ],
        history: { trueRetention: 0.86, retentionReviews: 100 },
    };
}

describe("T-P2-01 / T-NC-03 原生冲突/失效源与统计口径", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setDueV2StateProvider(null);
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
    });

    it("inspectInvalidSources 原生报告宽容解析：sources/reason/cardCount/blockIDs 与汇总", () => {
        expect(normalizeInvalidSourcesReport(null)).toEqual({ sources: [] });
        const report = normalizeInvalidSourcesReport({
            sources: [
                { sourceID: "src-missing", revisionID: "rev-1", blockIDs: ["blk-a", "blk-a", " blk-b "], cardCount: 2, reason: "missing" },
                { sourceID: "src-closed", revisionID: "rev-2", blockIDs: ["blk-c"], cardCount: 1, reason: "closed" },
                { sourceID: "src-unknown", revisionID: "rev-3", blockIDs: [], cardCount: 0, reason: "weird" },
                { sourceID: "", revisionID: "rev-x", blockIDs: ["blk-x"], cardCount: 1, reason: "missing" },
                { sourceID: "src-missing", revisionID: "rev-dup", blockIDs: ["blk-a"], cardCount: 9, reason: "missing" },
            ],
        });
        expect(report.sources).toHaveLength(3);
        expect(report.sources[0]).toEqual({
            sourceID: "src-missing",
            revisionID: "rev-1",
            blockIDs: ["blk-a", "blk-b"],
            cardCount: 2,
            reason: "missing",
        });
        expect(report.sources[2].reason).toBe("unknown");
        const summary = summarizeNativeInvalidSources(report, 2);
        expect(summary).toMatchObject({
            sourceCount: 3,
            cardCount: 3,
            blockCount: 3,
            blockSamples: ["blk-a", "blk-b"],
            hasMoreBlocks: true,
            missing: 1,
            closed: 1,
            unknown: 1,
        });
        expect(summarizeNativeInvalidSources(null)).toMatchObject({ sourceCount: 0, cardCount: 0, blockCount: 0 });
    });

    it("listConflicts 原生冲突组宽容解析：数组/包对象、修订去重与未知字段不崩溃", () => {
        const groups = normalizeConflictGroups([
            {
                entityType: "cardSource",
                entityID: "src-1",
                selectedRevisionID: "rev-a",
                detectedAt: 1000,
                revisions: [
                    { revisionID: "rev-a", updatedAt: 100, deleted: false, payload: { text: "a" } },
                    { revisionID: "rev-b", updatedAt: 200, deleted: true },
                    { revisionID: "" },
                ],
            },
            { entityType: "cardSource", entityID: "src-1", selectedRevisionID: "dup" },
        ]);
        expect(groups).toEqual([
            {
                entityType: "cardSource",
                entityID: "src-1",
                selectedRevisionID: "rev-a",
                detectedAt: 1000,
                revisions: [
                    { revisionID: "rev-a", updatedAt: 100, deleted: false },
                    { revisionID: "rev-b", updatedAt: 200, deleted: true },
                ],
            },
        ]);
        expect(normalizeConflictGroups({ conflicts: [{ entityID: "e-2", entityType: "reviewSet", revisions: [] }] })).toHaveLength(1);
        expect(normalizeConflictGroups({})).toEqual([]);
        expect(normalizeConflictGroups(null)).toEqual([]);
    });

    it("v2-client 原生维护封装：listConflicts 带 limit/offset/reviewSetID；inspectInvalidSources/deleteInvalidSources 走固定端点", async () => {
        const calls: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            calls.push({ url, payload });
            if (url === "/api/flashcard/listConflicts") {
                return {
                    code: 0,
                    data: [{ entityType: "cardSource", entityID: "src-1", selectedRevisionID: "rev-a", detectedAt: 1, revisions: [{ revisionID: "rev-a" }] }],
                } as any;
            }
            if (url === "/api/flashcard/inspectInvalidSources") {
                return {
                    code: 0,
                    data: { sources: [{ sourceID: "src-1", revisionID: "rev-1", blockIDs: ["blk-1"], cardCount: 1, reason: "missing" }] },
                } as any;
            }
            return { code: 0, data: { deleted: ["src-1"], skipped: [] } } as any;
        });

        const conflicts = await listFlashcardConflicts({ limit: 25, offset: 50, reviewSetID: "rs-1" });
        expect(Array.isArray(conflicts)).toBe(true);
        expect(calls[0]).toMatchObject({
            url: "/api/flashcard/listConflicts",
            payload: { limit: 25, offset: 50, reviewSetID: "rs-1" },
        });

        const invalid = await inspectFlashcardInvalidSources({});
        expect(calls[1]).toMatchObject({ url: "/api/flashcard/inspectInvalidSources", payload: {} });
        expect(normalizeInvalidSourcesReport(invalid).sources[0]).toMatchObject({ sourceID: "src-1", reason: "missing" });

        const deleted = await deleteFlashcardInvalidSources({
            operationID: "op-1",
            sources: normalizeInvalidSourcesReport(invalid).sources,
            changedAt: 123,
        });
        expect(calls[2].url).toBe("/api/flashcard/deleteInvalidSources");
        expect(calls[2].payload).toMatchObject({ operationID: "op-1", changedAt: 123 });
        expect((deleted as any).deleted).toEqual(["src-1"]);
    });

    it("总览统计：getStatistics 是唯一数字源（500 张含 5 冲突仍取原生 495/到期口径），不触发客户端冲突扫描", async () => {
        const now = Date.now();
        const calls: string[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            calls.push(url);
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: { summaries: { rs: { reviewSetID: "rs", cards: 5, due: 3, included: 5, excluded: 0 } } },
                } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return { code: 0, data: statsPayload(now, { currentCards: 495, pastDue: 10, todayCards: 5, newCount: 3, reviewCount: 12 }) } as any;
            }
            return { code: 0, data: {} } as any;
        });
        const overview = await summarizeV2OverviewDualTrack("Active", [{ id: "rs", name: "全库", size: 5, created: "", updated: "" }]);
        expect(overview.totalCards).toBe(495);
        expect(overview.dueCount).toBe(15);
        expect(overview.newCount).toBe(3);
        expect(overview.oldCount).toBe(12);
        expect(overview.dueSource).toBe("statistics");
        expect(overview.conflictCards).toBe(0);
        expect(calls).not.toContain("/api/flashcard/queryCards");
    });

    it("总览统计：全冲突工作区仍以原生统计为准（0），冲突卡仅作为差额解释且不覆盖总数/到期数", async () => {
        const now = Date.now();
        const calls: Array<{ url: string; payload: any }> = [];
        const conflictCards = [
            {
                card: { id: "c-1", sourceID: "src-1" },
                reviewState: { state: "review", due: now - 1000, suspended: false },
                sourceType: "block",
                hasUnresolvedConflict: true,
            },
            {
                card: { id: "c-2", sourceID: "src-2" },
                reviewState: { state: "new", due: now - 500, suspended: false },
                sourceType: "block",
                hasUnresolvedConflict: true,
            },
            {
                card: { id: "c-3", sourceID: "src-3" },
                reviewState: { state: "review", due: now + 86_400_000, suspended: false },
                sourceType: "block",
                hasUnresolvedConflict: true,
            },
        ];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            calls.push({ url, payload });
            if (url === "/api/flashcard/summarizeReviewSets") {
                return { code: 0, data: { summaries: { rs: { reviewSetID: "rs", cards: 0, due: 0, included: 3, excluded: 0 } } } } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return { code: 0, data: statsPayload(now, { currentCards: 0, pastDue: 0, todayCards: 0, newCount: 0 }) } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "mem-1", entityType: "reviewSetMembership", payload: { cardID: "c-1", reviewSetID: "rs", mode: "include" } }], total: 1 } } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                return { code: 0, data: { cards: conflictCards, total: conflictCards.length } } as any;
            }
            return { code: 0, data: {} } as any;
        });
        const overview = await summarizeV2OverviewDualTrack("Active", [{ id: "rs", name: "全库", size: 3, created: "", updated: "" }]);
        expect(overview.totalCards).toBe(0);
        expect(overview.dueCount).toBe(0);
        expect(overview.newCount).toBe(0);
        expect(overview.oldCount).toBe(0);
        expect(overview.dueSource).toBe("statistics");
        expect(overview.conflictCards).toBe(3);
        expect(overview.conflictDueCount).toBe(2);
        const queryCall = calls.find((call) => call.url === "/api/flashcard/queryCards");
        expect(queryCall?.payload?.options?.includeConflicts).toBe(true);
    });

    it("统计页接原生 getStatistics：总保持率优先 trueRetention，分档/曲线标注本地估算", () => {
        const root = path.resolve(import.meta.dirname, "..");
        const statsSrc = fs.readFileSync(path.join(root, "src/ui/stats-page.svelte"), "utf8");
        const zh = JSON.parse(fs.readFileSync(path.join(root, "public/i18n/zh-CN.json"), "utf8"));
        const en = JSON.parse(fs.readFileSync(path.join(root, "public/i18n/en.json"), "utf8"));
        expect(statsSrc).toContain("trueRetention");
        expect(statsSrc).toContain("fetchV2StatisticsSafe");
        expect(statsSrc).toContain("statsPage.officialRetention");
        expect(statsSrc).toContain("statsPage.localEstimate");
        expect(statsSrc).toContain("statsPage.retentionLocalNote");
        expect(zh.statsPage.localEstimate).toBeTruthy();
        expect(en.statsPage.localEstimate).toBeTruthy();
        expect(zh.statsPage.retentionLocalNote).toBeTruthy();
        expect(en.statsPage.retentionLocalNote).toBeTruthy();
    });
});
