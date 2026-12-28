import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    finishDocMicroSession,
    loadDocMicroQueue,
    previewDocDueCountDualTrack,
    rateDocMicroCard,
    skipDocMicroCard,
} from "../src/api/doc-micro-adapter";

const NOW = 1_800_000_000_000;

function installKernel(handler: (url: string, payload: any) => any) {
    const calls: Array<{ url: string; payload: any }> = [];
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        calls.push({ url, payload });
        const data = await handler(url, payload);
        return { code: 0, msg: "", data } as any;
    });
    return calls;
}

describe("R57 doc micro adapter contract", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("previewDocDueCountDualTrack is read-only: two queryCards (with/without conflicts), cap 200+, never startSession", async () => {
        const calls = installKernel((url, payload) => {
            if (url !== "/api/flashcard/queryCards") throw new Error(`unexpected ${url}`);
            if (payload.options.includeConflicts === true) return { cards: [], total: 253 };
            return { cards: [], total: 250 };
        });
        const res = await previewDocDueCountDualTrack({ v2State: "Active", rootID: "doc-1", now: NOW });
        expect(res).toMatchObject({
            supported: true,
            eligibleCount: 250,
            conflictCount: 3,
            capped: true,
            badgeCount: 200,
            countLabel: "200+",
        });
        const queries = calls.filter((c) => c.url === "/api/flashcard/queryCards");
        expect(queries).toHaveLength(2);
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
        expect(queries.map((q) => q.payload.options.includeConflicts).sort()).toEqual([false, true]);
        for (const q of queries) {
            expect(q.payload.query.root.operator).toBe("and");
            expect(JSON.stringify(q.payload.query.root)).toContain('"field":"rootID","comparator":"equal","value":"doc-1"');
            expect(JSON.stringify(q.payload.query.root)).toContain('"field":"due","comparator":"lessOrEqual"');
            expect(q.payload.options).toMatchObject({
                limit: 1,
                offset: 0,
                includeTotal: true,
                groupBySource: false,
                now: NOW,
            });
        }
    });

    it("previewDocDueCountDualTrack returns unsupported without network for non-Active or missing rootID", async () => {
        const calls = installKernel(() => {
            throw new Error("should not call kernel");
        });
        expect(await previewDocDueCountDualTrack({ v2State: "Legacy", rootID: "doc-1" })).toMatchObject({ supported: false, eligibleCount: 0 });
        expect(await previewDocDueCountDualTrack({ v2State: "Active", rootID: "" })).toMatchObject({ supported: false });
        expect(calls).toHaveLength(0);
    });

    it("loadDocMicroQueue opens doc:<rootID> normal session with base limits, no reviewSet, and card carries empty session scope", async () => {
        const queueCards = [
            {
                card: { id: "c-1", sourceID: "blk-1", reviewSetID: "home-deck" },
                reviewState: { cardID: "c-1", state: "review", due: NOW - 1000, reps: 2, lapses: 0, stateRevisionID: "rev-1" },
                sessionCard: { id: "sc-1", cardID: "c-1", sessionID: "sess-doc", status: "queued" },
            },
        ];
        const calls = installKernel((url, payload) => {
            if (url === "/api/flashcard/queryCards") return { cards: [], total: 1 };
            if (url === "/api/flashcard/startSession") {
                return { session: { id: payload.sessionID }, sessionCards: queueCards.map((c) => c.sessionCard), presetDailyLimited: true };
            }
            if (url === "/api/flashcard/getSessionQueue") return { cards: queueCards };
            return {};
        });
        const res = await loadDocMicroQueue({ v2State: "Active", rootID: "doc-1", now: NOW, sessionID: "sess-doc" });
        expect(res.supported).toBe(true);
        expect(res.presetDailyLimited).toBe(true);
        expect(res.cards).toHaveLength(1);
        expect(res.cards[0]).toMatchObject({ cardID: "c-1", deckID: "home-deck", v2SessionID: "sess-doc", v2SessionReviewSetID: "" });
        const start = calls.find((c) => c.url === "/api/flashcard/startSession")!;
        expect(start.payload).toMatchObject({
            reviewMode: "normal",
            newLimit: 200,
            reviewLimit: 500,
            includeBuried: false,
            includeSuspended: false,
            includePaused: false,
        });
        expect(start.payload.reviewSetID).toBeUndefined();
        expect(start.payload.reviewSetIDs).toBeUndefined();
        expect(start.payload.query).toEqual({
            version: 1,
            root: { operator: "predicate", field: "rootID", comparator: "equal", value: "doc-1" },
        });
        expect(calls.filter((c) => c.url === "/api/flashcard/startSession")).toHaveLength(1);
    });

    it("rateDocMicroCard on doc-scope card sends reviewCard without reviewSetID (avoids scope mismatch)", async () => {
        const calls = installKernel(() => ({ event: { eventID: "evt-1" }, reviewState: { stateRevisionID: "rev-2" } }));
        const res = await rateDocMicroCard({
            v2State: "Active",
            card: {
                cardID: "c-1",
                deckID: "home-deck",
                blockID: "blk-1",
                lapses: 0,
                reps: 1,
                state: 2,
                lastReview: 0,
                nextDues: {},
                isV2Card: true,
                v2SessionID: "sess-doc",
                v2StateRevisionID: "rev-1",
                v2SessionReviewSetID: "",
            } as any,
            rating: 3,
            reviewedIDs: [],
            durationMs: 1200,
            operationID: "op-1",
        });
        expect(res).toMatchObject({ eventID: "evt-1", nextStateRevisionID: "rev-2", buriedSiblingIDs: [] });
        const call = calls.find((c) => c.url === "/api/flashcard/reviewCard")!;
        expect(call.payload.sessionID).toBe("sess-doc");
        expect(call.payload.reviewSetID).toBeUndefined();
        expect(call.payload.reviewMode).toBe("normal");
        expect(call.payload.rating).toBe("good");
        expect(call.payload.durationMS).toBe(1200);
    });

    it("skipDocMicroCard and finishDocMicroSession use session endpoints without starting new sessions", async () => {
        const calls = installKernel((url) => {
            if (url === "/api/flashcard/updateSessionCard") return { ok: true };
            if (url === "/api/flashcard/finishSession") return { ok: true };
            throw new Error(`unexpected ${url}`);
        });
        const skipped = await skipDocMicroCard({
            v2State: "Active",
            card: { cardID: "c-1", deckID: "d", blockID: "b", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {}, isV2Card: true, v2SessionID: "sess-doc" } as any,
            sessionID: "sess-doc",
        });
        expect(skipped).toBe(true);
        expect(calls[0].url).toBe("/api/flashcard/updateSessionCard");
        expect(calls[0].payload).toMatchObject({ sessionID: "sess-doc", cardID: "c-1", status: "skipped" });
        await finishDocMicroSession({ v2State: "Active", sessionID: "sess-doc", status: "abandoned" });
        const finish = calls.find((c) => c.url === "/api/flashcard/finishSession")!;
        expect(finish.payload).toMatchObject({ sessionID: "sess-doc", status: "abandoned" });
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
    });
});
