import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    loadSmartDeckDualTrack,
    previewSmartDeckDualTrack,
    reviewCardDualTrack,
    undoReviewDualTrack,
    undoReviewDualTrackWithResult,
} from "../src/api/v2-adapter";
import { normalizeSmartDeck, type SmartDeckRule } from "../src/core/smart-deck";

const NOW = 1_800_000_000_000;

function makeRule(overrides: Partial<SmartDeckRule> = {}): SmartDeckRule {
    return {
        ...normalizeSmartDeck({
            id: "sd-1",
            name: "错题重练",
            scope: { decks: "all" },
            match: "all",
            conditions: [{ type: "lapses", op: "gte", value: 2 }],
            order: "dueAsc",
            limit: 2,
            createdAt: 1,
            updatedAt: 2,
        })!,
        ...overrides,
    };
}

function cardItem(id: string, due: number, extra: Record<string, unknown> = {}) {
    return {
        card: { id, sourceID: `src-${id}`, generationStatus: "active" },
        reviewState: { cardID: id, state: "review", due, reps: 3, lapses: 2, suspended: false, stateRevisionID: `rev-${id}` },
        sourceType: "block",
        sourceStatus: "active",
        sourceBlockID: `blk-${id}`,
        sourceTitle: `卡片 ${id}`,
        hasUnresolvedConflict: false,
        ...extra,
    };
}

function installKernel(handler: (url: string, payload: any) => any) {
    const calls: Array<{ url: string; payload: any }> = [];
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        calls.push({ url, payload });
        const data = await handler(url, payload);
        return { code: 0, msg: "", data } as any;
    });
    return calls;
}

describe("R56 smart-deck adapter contract", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("previewSmartDeckDualTrack (all scope): read-only queryCards, splits eligible/conflict/notDue, orders + limits, no startSession", async () => {
        const calls = installKernel((url, payload) => {
            if (url !== "/api/flashcard/queryCards") throw new Error(`unexpected ${url}`);
            if (payload.options.limit === 1) return { cards: [], total: 7 };
            return {
                total: 4,
                cards: [
                    cardItem("c-later", NOW - 100),
                    cardItem("c-oldest", NOW - 900),
                    cardItem("c-mid", NOW - 500),
                    cardItem("c-conflict", NOW - 50, { hasUnresolvedConflict: true }),
                ],
            };
        });
        const preview = await previewSmartDeckDualTrack({ v2State: "Active", rule: makeRule(), now: NOW });
        expect(preview).toBeTruthy();
        expect(preview!.matchedTotal).toBe(7);
        expect(preview!.eligibleCount).toBe(3);
        expect(preview!.conflictCount).toBe(1);
        expect(preview!.notDueCount).toBe(3);
        expect(preview!.sessionCardIDs).toEqual(["c-oldest", "c-mid"]);
        const scans = calls.filter((c) => c.url === "/api/flashcard/queryCards");
        expect(scans).toHaveLength(2);
        expect(scans[0].payload.options).toMatchObject({ includeConflicts: true, groupBySource: false, limit: 1000, sortBy: "due", sortDescending: false });
        expect(scans[0].payload.query.root.operator).toBe("and");
        expect(JSON.stringify(scans[0].payload.query.root)).toContain('"field":"lapses","comparator":"greaterOrEqual","value":2');
        expect(JSON.stringify(scans[0].payload.query.root)).toContain('"field":"due","comparator":"lessOrEqual"');
        expect(scans[1].payload.options.limit).toBe(1);
        expect(JSON.stringify(scans[1].payload.query.root)).not.toContain('"field":"suspended"');
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
    });

    it("previewSmartDeckDualTrack (deck scope): per-deck previewReviewSet with same QueryAST", async () => {
        const calls = installKernel((url, payload) => {
            if (url !== "/api/flashcard/previewReviewSet") throw new Error(`unexpected ${url}`);
            if (payload.reviewSetID !== "rs-1") throw new Error("wrong set");
            if (payload.options.limit === 1) return { cards: [], total: 5 };
            return { total: 2, cards: [cardItem("c1", NOW - 200), cardItem("c2", NOW - 100)] };
        });
        const rule = makeRule({ scope: { decks: ["rs-1"] }, limit: 1 });
        const preview = await previewSmartDeckDualTrack({ v2State: "Active", rule, now: NOW, deckParentMap: {} });
        expect(preview!.eligibleCount).toBe(2);
        expect(preview!.matchedTotal).toBe(5);
        expect(preview!.notDueCount).toBe(3);
        expect(preview!.sessionCardIDs).toEqual(["c1"]);
        expect(calls.every((c) => c.url === "/api/flashcard/previewReviewSet")).toBe(true);
        expect(calls[0].payload).toMatchObject({ reviewSetID: "rs-1" });
        expect(calls[0].payload.options).toMatchObject({ includeConflicts: true, returnCards: true, groupBySource: false });
    });

    it("T-P0-06 native query: preview merges raw query AST into native queryCards request and returns preview count", async () => {
        const calls = installKernel((url, payload) => {
            if (url !== "/api/flashcard/queryCards") throw new Error(`unexpected ${url}`);
            if (payload.options.limit === 1) return { cards: [], total: 4 };
            return { total: 4, cards: [cardItem("c-native", NOW - 300)] };
        });
        const rule = makeRule({
            query: { version: 1, root: { operator: "predicate", field: "content", comparator: "contains", value: "药理" } },
            limit: 5,
        });
        const preview = await previewSmartDeckDualTrack({ v2State: "Active", rule, now: NOW });
        expect(preview).toBeTruthy();
        expect(preview!.eligibleCount).toBe(1);
        expect(preview!.matchedTotal).toBe(4);
        expect(preview!.sessionCardIDs).toEqual(["c-native"]);
        const scan = calls.find((c) => c.url === "/api/flashcard/queryCards" && c.payload.options.limit === 1000)!;
        expect(scan).toBeTruthy();
        const rootJson = JSON.stringify(scan.payload.query.root);
        expect(rootJson).toContain('"field":"content","comparator":"contains","value":"药理"');
        expect(rootJson).toContain('"field":"lapses","comparator":"greaterOrEqual","value":2');
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
    });

    it("loadSmartDeckDualTrack: startSession {cardIDs ordered, normal, no reviewSetID(s)}, propagates presetDailyLimited + session scope", async () => {
        const queueCards = [
            {
                card: { id: "c-oldest", sourceID: "src-c-oldest" },
                reviewState: { cardID: "c-oldest", state: "review", due: NOW - 900, reps: 3, lapses: 2, stateRevisionID: "rev-1" },
                sessionCard: { id: "sc-1", cardID: "c-oldest", sessionID: "sess-1", status: "queued" },
            },
            {
                card: { id: "c-mid", sourceID: "src-c-mid" },
                reviewState: { cardID: "c-mid", state: "new", due: NOW - 500, reps: 0, lapses: 0, stateRevisionID: "rev-2" },
                sessionCard: { id: "sc-2", cardID: "c-mid", sessionID: "sess-1", status: "queued" },
            },
        ];
        const calls = installKernel((url, payload) => {
            if (url === "/api/flashcard/queryCards") {
                if (payload.options.limit === 1) return { cards: [], total: 4 };
                return {
                    total: 3,
                    cards: [
                        cardItem("c-later", NOW - 100),
                        cardItem("c-oldest", NOW - 900),
                        cardItem("c-mid", NOW - 500),
                    ],
                };
            }
            if (url === "/api/flashcard/startSession") {
                return { session: { id: payload.sessionID }, sessionCards: queueCards.map((c) => c.sessionCard), presetDailyLimited: true };
            }
            if (url === "/api/flashcard/getSessionQueue") return { cards: queueCards };
            return {};
        });
        const result = await loadSmartDeckDualTrack({ v2State: "Active", rule: makeRule(), now: NOW });
        expect(result.smartDeckPreview).toMatchObject({ eligibleCount: 3, matchedTotal: 4 });
        expect(result.presetDailyLimited).toBe(true);
        expect(result.cards.map((c) => c.cardID)).toEqual(["c-oldest", "c-mid"]);
        expect(result.cards.every((c) => c.v2SessionReviewSetID === "")).toBe(true);
        const startCall = calls.find((c) => c.url === "/api/flashcard/startSession")!;
        expect(startCall.payload).toMatchObject({
            cardIDs: ["c-oldest", "c-mid"],
            reviewMode: "normal",
            newLimit: 2,
            reviewLimit: 2,
            includeSuspended: false,
            includeBuried: false,
            includePaused: false,
        });
        expect(startCall.payload.reviewSetID).toBeUndefined();
        expect(startCall.payload.reviewSetIDs).toBeUndefined();
        expect(calls.filter((c) => c.url === "/api/flashcard/queryCards" && (c.payload.options.limit === 1 || c.payload.options.limit === 1000))).toHaveLength(2);
    });

    it("loadSmartDeckDualTrack: zero eligible + conflict > 0 → conflictBlocked empty result without startSession", async () => {
        const calls = installKernel((url, payload) => {
            if (url === "/api/flashcard/queryCards") {
                if (payload.options.limit === 1) return { cards: [], total: 1 };
                return { total: 1, cards: [cardItem("c-conflict", NOW - 100, { hasUnresolvedConflict: true })] };
            }
            throw new Error(`unexpected ${url}`);
        });
        const result = await loadSmartDeckDualTrack({ v2State: "Active", rule: makeRule(), now: NOW });
        expect(result.cards).toEqual([]);
        expect(result.conflictBlocked).toBe(true);
        expect(result.smartDeckPreview).toMatchObject({ eligibleCount: 0, conflictCount: 1 });
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
    });

    it("reviewCardDualTrack: explicit cardIDs session sends session scope (empty), not home deckID; normal flow keeps deckID", async () => {
        const calls = installKernel(() => ({ event: { eventID: "evt-1" }, reviewState: { stateRevisionID: "rev-next" } }));
        const baseCard: any = {
            cardID: "c-1",
            deckID: "home-deck",
            blockID: "blk-1",
            state: 2,
            lapses: 2,
            isV2Card: true,
            v2SessionID: "sess-1",
            v2StateRevisionID: "rev-1",
        };
        await reviewCardDualTrack({ v2State: "Active", card: { ...baseCard, v2SessionReviewSetID: "" }, rating: 3 });
        const smartCall = calls.find((c) => c.url === "/api/flashcard/reviewCard")!;
        expect(smartCall.payload.reviewSetID).toBeUndefined();
        expect(smartCall.payload.sessionID).toBe("sess-1");
        expect(smartCall.payload.stateRevisionID).toBe("rev-1");
        await reviewCardDualTrack({ v2State: "Active", card: baseCard, rating: 3 });
        const normalCall = calls.filter((c) => c.url === "/api/flashcard/reviewCard")[1]!;
        expect(normalCall.payload.reviewSetID).toBe("home-deck");
    });

    it("undoReviewDualTrackWithResult: returns next compensation stateRevisionID; wrapper keeps boolean API; undoBlocked → undone false", async () => {
        installKernel(() => ({ restoredState: { stateRevisionID: "rev-compensated" } }));
        const outcome = await undoReviewDualTrackWithResult({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" });
        expect(outcome).toEqual({ undone: true, nextStateRevisionID: "rev-compensated" });
        expect(await undoReviewDualTrack({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" })).toBe(true);

        vi.restoreAllMocks();
        installKernel(() => ({ undoBlocked: true }));
        const blocked = await undoReviewDualTrackWithResult({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" });
        expect(blocked).toEqual({ undone: false, undoBlocked: true });
        expect(await undoReviewDualTrack({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" })).toBe(false);
    });
});
