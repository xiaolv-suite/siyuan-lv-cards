/**
 * topic#180 W1 · 闪卡 V2 会话队列契约回归：
 * - getSessionQueue.repeatDue → repeatDueCards（已评分短期重学卡，不计入待学队列）
 * - getSessionQueue.undoBlocked → undoBlockedCardIDs / v2UndoBlocked
 * - reviewCard.learnAhead 提前作答与 stateRevisionID 同传
 * - undoReview 返回 undoBlocked 时返回 false（不假成功）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    loadDueQueueDualTrack,
    reviewCardDualTrack,
    undoReviewDualTrack,
} from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

function installMock(captured: Captured[], handlers: Record<string, (payload: any) => any>) {
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        const key = url.replace("/api/flashcard/", "");
        const handler = handlers[key];
        if (handler) return handler(payload) as any;
        return { code: 0, data: {} } as any;
    });
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("topic#180 W1 · 闪卡 V2 getSessionQueue repeatDue / undoBlocked 消费", () => {
    it("已评分 card 带 repeatDue 时进入 repeatDueCards（带 stateRevisionID），不混入当前待学 cards；undoBlocked 单独暴露", async () => {
        const captured: Captured[] = [];
        const repeatDue = 1_800_000_060_000;
        installMock(captured, {
            startSession: (payload) => ({ code: 0, data: { session: { id: payload.sessionID } } }),
            getSessionQueue: () => ({
                code: 0,
                data: {
                    cards: [
                        {
                            card: { id: "c-pending", sourceID: "blk-pending" },
                            reviewState: { cardID: "c-pending", state: "review", reps: 2, stateRevisionID: "rev-pending" },
                            sessionCard: { id: "sc-p", cardID: "c-pending", status: "queued" },
                        },
                        {
                            card: { id: "c-repeat", sourceID: "blk-repeat" },
                            reviewState: { cardID: "c-repeat", state: "relearning", reps: 4, stateRevisionID: "rev-repeat" },
                            sessionCard: { id: "sc-r", cardID: "c-repeat", status: "reviewed" },
                            repeatDue,
                        },
                        {
                            card: { id: "c-blocked", sourceID: "blk-blocked" },
                            reviewState: { cardID: "c-blocked", state: "review", reps: 3, stateRevisionID: "rev-blocked" },
                            sessionCard: { id: "sc-b", cardID: "c-blocked", status: "reviewed" },
                            undoBlocked: true,
                        },
                        {
                            card: { id: "c-skipped", sourceID: "blk-skipped" },
                            reviewState: { cardID: "c-skipped", state: "new", reps: 0 },
                            sessionCard: { id: "sc-s", cardID: "c-skipped", status: "skipped" },
                        },
                    ],
                },
            }),
        });

        const res = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "all", reviewedIDs: ["c-repeat"] });
        expect(res.cards.map(c => c.cardID)).toEqual(["c-pending"]);
        expect(res.repeatDueCards?.map(c => c.cardID)).toEqual(["c-repeat"]);
        expect(res.repeatDueCards?.[0]?.v2RepeatDue).toBe(repeatDue);
        expect(res.repeatDueCards?.[0]?.v2StateRevisionID).toBe("rev-repeat");
        expect(res.repeatDueCards?.[0]?.v2SessionID).toBeTruthy();
        expect(res.undoBlockedCardIDs).toEqual(["c-blocked"]);
        expect(res.cards.some(c => c.cardID === "c-repeat")).toBe(false);
        expect(res.cards.some(c => c.cardID === "c-skipped")).toBe(false);
    });
});

describe("topic#180 W1 · reviewCard learnAhead 提前作答与 undoReview 回执", () => {
    it("learnAhead=true 时 reviewCard 载荷同传 learnAhead 与 stateRevisionID；未标记时不发送 learnAhead", async () => {
        const captured: Captured[] = [];
        installMock(captured, {
            reviewCard: () => ({ code: 0, data: { event: { eventID: "evt-1" }, buriedSiblingIDs: [] } }),
        });
        const card: any = {
            cardID: "c-1",
            deckID: "d-1",
            blockID: "b-1",
            isV2Card: true,
            v2SessionID: "sess-1",
            v2StateRevisionID: "rev-9",
        };

        await reviewCardDualTrack({ v2State: "Active", card, rating: 3, operationID: "op-ahead", learnAhead: true } as any);
        const aheadCall = captured.filter(c => c.url === "/api/flashcard/reviewCard").at(-1)!;
        expect(aheadCall.payload).toMatchObject({
            operationID: "op-ahead",
            cardID: "c-1",
            stateRevisionID: "rev-9",
            sessionID: "sess-1",
            learnAhead: true,
        });

        await reviewCardDualTrack({ v2State: "Active", card, rating: 3, operationID: "op-normal" } as any);
        const normalCall = captured.filter(c => c.url === "/api/flashcard/reviewCard").at(-1)!;
        expect(normalCall.payload.stateRevisionID).toBe("rev-9");
        expect("learnAhead" in normalCall.payload).toBe(false);
    });

    it("undoReview 响应带 undoBlocked 时返回 false（不假成功）", async () => {
        const captured: Captured[] = [];
        installMock(captured, {
            undoReview: () => ({ code: 0, data: { undoBlocked: true } }),
        });
        const blocked = await undoReviewDualTrack({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" });
        expect(blocked).toBe(false);

        installMock(captured, { undoReview: () => ({ code: 0, data: {} }) });
        const ok = await undoReviewDualTrack({ v2State: "Active", cardID: "c-1", reviewEventID: "evt-1" });
        expect(ok).toBe(true);
    });
});
