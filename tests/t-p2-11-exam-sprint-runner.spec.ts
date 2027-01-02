import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
    isV2Active: vi.fn(),
    hasV2TransportAvailable: vi.fn(),
    queryCardsDualTrack: vi.fn(),
    setV2CardsDueSafe: vi.fn(),
    getRiffCards: vi.fn(),
    getNotebookRiffCards: vi.fn(),
    batchSetRiffCardsDueTime: vi.fn(),
}));

vi.mock("../src/api/v2-adapter", () => ({
    isV2Active: m.isV2Active,
    hasV2TransportAvailable: m.hasV2TransportAvailable,
    queryCardsDualTrack: m.queryCardsDualTrack,
    setV2CardsDueSafe: m.setV2CardsDueSafe,
}));
vi.mock("../src/api/riff", () => ({
    getRiffCards: m.getRiffCards,
    getNotebookRiffCards: m.getNotebookRiffCards,
    batchSetRiffCardsDueTime: m.batchSetRiffCardsDueTime,
}));

import { applyExamSprintMoves, loadExamScopeCards, previewExamSprint } from "../src/ui/exam-sprint-runner";

const plan = (extra: Record<string, unknown> = {}) => ({
    id: "p1",
    name: "期末",
    examDate: "2027-06-11",
    scopeKind: "deck" as const,
    scopeId: "deck-1",
    scopeName: "卡组",
    cramDays: 7,
    enabled: true,
    createdAt: 1,
    ...extra,
});

describe("T-P2-11 考前冲刺 runner（双轨读取与写入）", () => {
    beforeEach(() => {
        for (const fn of Object.values(m)) fn.mockReset();
    });

    it("V2 卡组范围：平铺查询并按页聚合，due 为 ms", async () => {
        m.isV2Active.mockReturnValue(true);
        m.hasV2TransportAvailable.mockReturnValue(true);
        m.queryCardsDualTrack.mockResolvedValueOnce({
            pageCount: 2,
            total: 2,
            blocks: [
                { id: "b1", riffCard: { cardID: "c1", due: 100, suspended: false } },
                { id: "b2", riffCard: { cardID: "c2", due: 200, suspended: true } },
            ],
        }).mockResolvedValueOnce({
            pageCount: 2,
            total: 2,
            blocks: [{ id: "b3", riffCard: { cardID: "c3", due: 300 } }],
        });
        const res = await loadExamScopeCards({ plan: plan(), v2State: "Active" as any });
        expect(m.queryCardsDualTrack).toHaveBeenCalledTimes(2);
        expect(m.queryCardsDualTrack.mock.calls[0][0]).toMatchObject({
            deckID: "deck-1",
            page: 1,
            groupBySource: false,
            includeSuspended: false,
        });
        expect(res.track).toBe("v2");
        expect(res.cards).toEqual([
            { cardID: "c1", dueMs: 100, suspended: false },
            { cardID: "c2", dueMs: 200, suspended: true },
            { cardID: "c3", dueMs: 300, suspended: false },
        ]);
    });

    it("V2 笔记本范围：客户端按 riffCard.notebookID 过滤，且不因整页被过滤而提前停止", async () => {
        m.isV2Active.mockReturnValue(true);
        m.hasV2TransportAvailable.mockReturnValue(true);
        m.queryCardsDualTrack.mockResolvedValueOnce({
            pageCount: 2,
            blocks: [{ id: "x", riffCard: { cardID: "other", due: 1, notebookID: "nb-other" } }],
        }).mockResolvedValueOnce({
            pageCount: 2,
            blocks: [{ id: "y", riffCard: { cardID: "mine", due: 2, notebookID: "nb-1" } }],
        });
        const res = await loadExamScopeCards({
            plan: plan({ scopeKind: "notebook", scopeId: "nb-1" }),
            v2State: "Active" as any,
        });
        expect(m.queryCardsDualTrack).toHaveBeenCalledTimes(2);
        expect(m.queryCardsDualTrack.mock.calls[0][0].deckID).toBe("");
        expect(res.cards.map((c) => c.cardID)).toEqual(["mine"]);
    });

    it("旧轨：笔记本走 getNotebookRiffCards，due 字符串解析为本地毫秒", async () => {
        m.isV2Active.mockReturnValue(false);
        m.hasV2TransportAvailable.mockReturnValue(false);
        m.getNotebookRiffCards.mockResolvedValue({
            pageCount: 1,
            total: 1,
            blocks: [{ id: "b1", riffCard: { cardID: "r1", due: "20270615000000" } }],
        });
        const res = await loadExamScopeCards({
            plan: plan({ scopeKind: "notebook", scopeId: "nb-9" }),
            v2State: "Active" as any, // 但 transport 不可用 → 回落旧轨
        });
        expect(m.getNotebookRiffCards).toHaveBeenCalledWith("nb-9", 1, 200);
        expect(res.track).toBe("v1");
        expect(res.cards).toEqual([
            { cardID: "r1", dueMs: new Date(2027, 5, 15, 0, 0, 0).getTime(), suspended: false },
        ]);
    });

    it("preview 汇总统计并生成排期", async () => {
        m.isV2Active.mockReturnValue(false);
        m.hasV2TransportAvailable.mockReturnValue(false);
        m.getRiffCards.mockResolvedValue({
            pageCount: 1,
            blocks: [
                { id: "b1", riffCard: { cardID: "r1", due: "20270701000000" } },
                { id: "b2", riffCard: { cardID: "r2", due: "20270601000000" } },
            ],
        });
        const now = new Date(2027, 5, 1, 10, 0, 0).getTime();
        const res = await previewExamSprint({ plan: plan({ scopeKind: "all", scopeId: "" }), now });
        expect(m.getRiffCards).toHaveBeenCalledWith("", 1, 200);
        expect(res.cardsRead).toBe(2);
        expect(res.plan.reason).toBe("ok");
        expect(res.plan.moves.map((x) => x.cardID)).toEqual(["r1"]);
    });

    it("V2 写入：按回执统计 applied/failed", async () => {
        m.isV2Active.mockReturnValue(true);
        m.hasV2TransportAvailable.mockReturnValue(true);
        m.setV2CardsDueSafe.mockResolvedValue({ applied: ["c1"], failed: ["c2"], afterDue: {} });
        const res = await applyExamSprintMoves({
            v2State: "Active" as any,
            moves: [
                { cardID: "c1", fromDueMs: 9, toDueMs: 1, round1DayOffset: 0, round2DayOffset: 1 },
                { cardID: "c2", fromDueMs: 9, toDueMs: 1, round1DayOffset: 0, round2DayOffset: 1 },
                { cardID: "c3", fromDueMs: 9, toDueMs: 1, round1DayOffset: 0, round2DayOffset: 1 },
            ],
        });
        expect(m.setV2CardsDueSafe).toHaveBeenCalledWith({
            v2State: "Active",
            changes: [
                { cardID: "c1", dueMs: 1 },
                { cardID: "c2", dueMs: 1 },
                { cardID: "c3", dueMs: 1 },
            ],
        });
        expect(res).toEqual({ track: "v2", applied: 1, failed: 2, failedCardIDs: ["c2", "c3"] });
    });

    it("旧轨写入：按块调用 batchSetRiffCardsDueTime，失败块如实计数", async () => {
        m.isV2Active.mockReturnValue(false);
        const moves = Array.from({ length: 201 }, (_, i) => ({
            cardID: `c${i}`,
            fromDueMs: 9,
            toDueMs: new Date(2027, 5, 2, 0, 0, 0).getTime(),
            round1DayOffset: 0,
            round2DayOffset: 1,
        }));
        m.batchSetRiffCardsDueTime.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("boom"));
        const res = await applyExamSprintMoves({ moves, v2State: null });
        expect(m.batchSetRiffCardsDueTime).toHaveBeenCalledTimes(2);
        expect(m.batchSetRiffCardsDueTime.mock.calls[0][0][0]).toEqual({ id: "c0", due: "20270602000000" });
        expect(res.track).toBe("v1");
        expect(res.applied).toBe(200);
        expect(res.failed).toBe(1);
        expect(res.failedCardIDs).toEqual(["c200"]);
    });
});
