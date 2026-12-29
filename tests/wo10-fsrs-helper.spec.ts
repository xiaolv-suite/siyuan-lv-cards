import { describe, expect, it } from "vitest";
import {
    MAX_BATCH_CARDS,
    SET_DUE_MANAGE_ACTION,
    addDaysMs,
    applyDuePlan,
    buildLoadPreview,
    buildSetDuePayload,
    chunkDueMoves,
    createDueBatch,
    createPolicyWriteGuard,
    dayKeyFromMs,
    dayOffsetFrom,
    invertDueBatch,
    isDueBatch,
    planLightDayRelief,
    planPeakShaving,
    pruneDueBatches,
    shiftToDay,
    startOfDayMs,
    studyPolicySignature,
    studyPolicySyncDecision,
    undoMovesFromBatch,
    type DueMove,
    type HelperCardInput,
} from "@/core/fsrs-helper";
import {
    expandLightDayKeys,
    isLightDayKey,
    nextWeekendRange,
    normalizeLightDayRanges,
} from "@/core/load-relief";

const NOW = new Date(2026, 11, 11, 9, 0, 0).getTime(); // 2026-12-11 09:00 本地
const TODAY = new Date(2026, 11, 11).getTime();
/** 本地「今天 + offset 天」的 hour 点 */
const at = (offset: number, hour = 9) => new Date(2026, 11, 11 + offset, hour, 0, 0).getTime();

function card(cardID: string, dueMs: number, extra: Partial<HelperCardInput> = {}): HelperCardInput {
    return { cardID, dueMs, ...extra };
}

describe("WO-10 3.9 改期载荷（动作名已实测，禁止各处手写）", () => {
    it("setDue 载荷字段口径固定：action/due(ms int)/cardIDs/changedAt", () => {
        const payload = buildSetDuePayload({
            operationID: "op-1",
            cardIDs: ["a", "b", 3 as unknown as string],
            dueMs: 1796920984024.6,
            changedAt: 1796920984000,
        });
        expect(SET_DUE_MANAGE_ACTION).toBe("setDue");
        expect(payload).toEqual({
            operationID: "op-1",
            action: "setDue",
            cardIDs: ["a", "b", "3"],
            due: 1796920984025,
            changedAt: 1796920984000,
        });
    });
});

describe("WO-10 日界线工具", () => {
    it("startOfDayMs / addDaysMs / dayKeyFromMs 用本地日界线", () => {
        expect(startOfDayMs(NOW)).toBe(TODAY);
        expect(dayKeyFromMs(TODAY)).toBe("2026-12-11");
        expect(dayKeyFromMs(addDaysMs(TODAY, 1))).toBe("2026-12-12");
        expect(dayKeyFromMs(addDaysMs(TODAY, 21))).toBe("2027-01-01"); // 跨年
        expect(dayOffsetFrom(NOW, at(3))).toBe(3);
        expect(dayOffsetFrom(NOW, at(-1, 23))).toBe(-1);
    });

    it("shiftToDay 保留日内时刻（到期语义不变，只换日期）", () => {
        const src = at(0, 21);
        const target = addDaysMs(TODAY, 4);
        const moved = shiftToDay(src, target);
        expect(dayKeyFromMs(moved)).toBe("2026-12-15");
        expect(new Date(moved).getHours()).toBe(21);
    });
});

describe("WO-10 负荷预览", () => {
    it("按本地日期落日：逾期并入今天，窗口外单列，坏 due 不冒充 0", () => {
        const preview = buildLoadPreview(
            [
                card("a", at(-2)),
                card("b", at(0, 8)),
                card("c", at(0, 20)),
                card("d", at(3)),
                card("e", at(40)),
                card("", at(1)),
                card("f", Number.NaN),
                card("b", at(2)), // 重复 cardID 只留第一条
            ],
            { now: NOW, horizonDays: 7, capPerDay: 1 },
        );
        expect(preview.days).toHaveLength(7);
        expect(preview.days[0].due).toBe(3); // 逾期 a + b + c
        expect(preview.days[3].due).toBe(1);
        expect(preview.overdue).toBe(1);
        expect(preview.later).toBe(1);
        expect(preview.skipped).toBe(3); // 空 cardID、NaN due、重复 b
        expect(preview.maxDue).toBe(3);
        expect(preview.overloaded).toBe(1);
    });
});

describe("WO-10 负荷削峰", () => {
    function crowded(): HelperCardInput[] {
        return [
            ...[1, 2, 3, 4, 5].map(i => card(`d0-${i}`, at(0, 8 + i))),
            card("d1-1", at(1, 9)),
            card("exam-1", at(0, 10), { priority: "exam" }),
            card("locked-1", at(0, 11), { locked: true }),
            card("future-1", at(2, 9)),
        ];
    }

    it("把峰值日压到上限，只向后推迟，保留日内时刻", () => {
        const plan = planPeakShaving(crowded(), { now: NOW, horizonDays: 7, capPerDay: 3 });
        expect(plan.capPerDay).toBe(3);
        expect(plan.after.days[0].due).toBe(3);
        expect(plan.moves.length).toBeGreaterThan(0);
        for (const move of plan.moves) {
            expect(move.toDue).toBeGreaterThan(move.fromDue);
            expect(dayOffsetFrom(NOW, move.toDue)).toBeGreaterThan(dayOffsetFrom(NOW, move.fromDue));
            expect(new Date(move.toDue).getHours()).toBe(new Date(move.fromDue).getHours());
            expect(move.reason).toBe("peak");
        }
        // 总卡片数守恒（窗口内）
        const beforeTotal = plan.before.days.reduce((sum, day) => sum + day.due, 0);
        const afterTotal = plan.after.days.reduce((sum, day) => sum + day.due, 0);
        expect(afterTotal).toBe(beforeTotal);
        expect(Math.max(...plan.after.days.map(day => day.due))).toBeLessThanOrEqual(3);
    });

    it("优先级 exam 与锁定卡不搬动（保留优先级与到期语义）", () => {
        const plan = planPeakShaving(crowded(), { now: NOW, horizonDays: 7, capPerDay: 1 });
        const moved = new Set(plan.moves.map(move => move.cardID));
        expect(moved.has("exam-1")).toBe(false);
        expect(moved.has("locked-1")).toBe(false);
        // 低优先级先搬：普通卡在 exam 之前被搬
        expect(plan.moves.some(move => move.cardID.startsWith("d0-"))).toBe(true);
    });

    it("窗口内没有低负荷日时如实 skipped，不假装成功", () => {
        const cards = [1, 2, 3].map(i => card(`x-${i}`, at(0, 9 + i)));
        const plan = planPeakShaving(cards, { now: NOW, horizonDays: 2, capPerDay: 1, maxShiftDays: 1 });
        expect(plan.moves.length).toBe(1);
        expect(plan.after.days[0].due).toBe(2); // 仍超限
        expect(plan.skipped).toBeGreaterThan(0);
    });

    it("同一输入两次计算完全一致（可复现）", () => {
        const a = planPeakShaving(crowded(), { now: NOW, horizonDays: 7, capPerDay: 2 });
        const b = planPeakShaving(crowded(), { now: NOW, horizonDays: 7, capPerDay: 2 });
        expect(a.moves).toEqual(b.moves);
        expect(a.after.days).toEqual(b.after.days);
    });

    it("已在限额内时不产生任何改期（幂等）", () => {
        const plan = planPeakShaving([card("a", at(0)), card("b", at(1))], { now: NOW, horizonDays: 5, capPerDay: 5 });
        expect(plan.moves).toEqual([]);
        expect(plan.skipped).toBe(0);
    });
});

describe("WO-10 整批改期与整批撤销", () => {
    const plan = planPeakShaving(
        [1, 2, 3, 4].map(i => card(`p-${i}`, at(0, 8 + i))),
        { now: NOW, horizonDays: 6, capPerDay: 2 },
    );

    it("一次内核回执失败不会被当成成功", async () => {
        const applied: DueMove[] = [];
        const res = await applyDuePlan(plan.moves, {
            setDue: async (cardID, dueMs) => {
                if (cardID === "p-1") return false;
                applied.push({ cardID, fromDue: 0, toDue: dueMs, fromDate: "", toDate: "", shiftDays: 0, reason: "peak" });
                return true;
            },
        });
        expect(res.failed).toEqual(["p-1"]);
        expect(res.applied).toBe(plan.moves.length - 1);
        expect(applied).toHaveLength(plan.moves.length - 1);
    });

    it("批次记录原 due，撤销按原值精确回放（往返无损）", async () => {
        const store = new Map<string, number>();
        for (const move of plan.moves) store.set(move.cardID, move.fromDue);
        const port = {
            setDue: async (cardID: string, dueMs: number) => {
                store.set(cardID, dueMs);
                return true;
            },
        };
        const batch = createDueBatch("peak", plan.moves, NOW);
        expect(isDueBatch(batch)).toBe(true);
        expect(batch.entries).toHaveLength(plan.moves.length);

        await applyDuePlan(plan.moves, port);
        for (const move of plan.moves) expect(store.get(move.cardID)).toBe(move.toDue);

        const undoMoves: DueMove[] = invertDueBatch(batch).map(item => ({
            cardID: item.cardID,
            fromDue: batch.entries.find(entry => entry.cardID === item.cardID)!.afterDue,
            toDue: item.dueMs,
            fromDate: "",
            toDate: "",
            shiftDays: 0,
            reason: "peak",
        }));
        await applyDuePlan(undoMoves, port);
        for (const move of plan.moves) expect(store.get(move.cardID)).toBe(move.fromDue); // 完全回到改期前

        // UI 撤销走同一套「批次 → 恢复计划」转换，语义必须与上面手写的一致
        const fromHelper = undoMovesFromBatch(batch);
        expect(fromHelper.map(item => ({ cardID: item.cardID, dueMs: item.toDue })))
            .toEqual(invertDueBatch(batch).map(item => ({ cardID: item.cardID, dueMs: item.dueMs })));
        for (const item of fromHelper) expect(item.reason).toBe("peak");
    });

    it("批量上限分片 + 撤销栈裁剪 + 坏批次不冒充", () => {
        const moves: DueMove[] = Array.from({ length: MAX_BATCH_CARDS + 5 }, (_, index) => ({
            cardID: `c-${index}`,
            fromDue: at(0),
            toDue: at(2),
            fromDate: "2026-12-11",
            toDate: "2026-12-13",
            shiftDays: 2,
            reason: "peak",
        }));
        const chunks = chunkDueMoves(moves);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toHaveLength(MAX_BATCH_CARDS);
        expect(chunks[1]).toHaveLength(5);
        const batches = Array.from({ length: 9 }, (_, index) => createDueBatch("peak", moves.slice(0, 1), NOW + index));
        expect(pruneDueBatches(batches, 5)).toHaveLength(5);
        expect(isDueBatch({ version: 1, id: "x", kind: "peak", createdAt: NOW, entries: [] })).toBe(false);
        expect(isDueBatch("nope")).toBe(false);
    });

    it("F7 isDueBatch 对 createdAt/beforeDue/afterDue 严格数值守卫，拒绝 null/boolean/数字字符串", () => {
        const move: DueMove = {
            cardID: "c-f7",
            fromDue: at(0),
            toDue: at(2),
            fromDate: "2026-12-11",
            toDate: "2026-12-13",
            shiftDays: 2,
            reason: "peak",
        };
        const batch = createDueBatch("peak", [move], NOW);
        expect(isDueBatch(batch)).toBe(true);
        for (const bad of [null, true, false, "1000", "", Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(isDueBatch({ ...batch, createdAt: bad } as unknown as typeof batch)).toBe(false);
            expect(isDueBatch({ ...batch, entries: [{ ...batch.entries[0], beforeDue: bad }] } as unknown as typeof batch)).toBe(false);
            expect(isDueBatch({ ...batch, entries: [{ ...batch.entries[0], afterDue: bad }] } as unknown as typeof batch)).toBe(false);
        }
        // 合法数值仍通过，且 pruneDueBatches 会滤掉坏批次（不会静默丢卡）
        const good = createDueBatch("peak", [move], NOW + 1);
        expect(pruneDueBatches([{ ...batch, createdAt: null } as unknown as typeof batch, good], 5)).toEqual([good]);
        expect(invertDueBatch(batch)).toEqual([{ cardID: "c-f7", dueMs: at(0) }]);
    });
});

describe("WO-10 轻松日 / 假期减负", () => {
    const cards = [
        card("light-a", at(2, 9)),
        card("light-b", at(3, 20)),
        card("normal", at(1, 9)),
        card("exam", at(2, 10), { priority: "exam" }),
    ];

    it("区间内的卡搬到假期之后，exam 卡原地保留", () => {
        const plan = planLightDayRelief(cards, {
            now: NOW,
            horizonDays: 10,
            lightDays: { start: "2026-12-13", end: "2026-12-14" },
        });
        expect(plan.lightDates).toEqual(["2026-12-13", "2026-12-14"]);
        expect(plan.moves.map(move => move.cardID).sort()).toEqual(["light-a", "light-b"]);
        for (const move of plan.moves) {
            expect(isLightDayKey(move.toDate, [{ start: "2026-12-13", end: "2026-12-14" }])).toBe(false);
        }
        expect(plan.moves.find(move => move.cardID === "light-a")!.toDate).toBe("2026-12-15");
        expect(plan.moves.find(move => move.cardID === "light-b")!.toDate).toBe("2026-12-15");
        expect(plan.moves.find(move => move.cardID === "light-b")!.toDue - plan.moves.find(move => move.cardID === "light-b")!.fromDue).toBe(86400000);
        expect(new Date(plan.moves.find(move => move.cardID === "light-b")!.toDue).getHours()).toBe(20);
        expect(plan.after.days.find(day => day.date === "2026-12-13")!.due).toBe(1); // 只剩 exam 卡
    });

    it("减负前后逐日对账：总量守恒，轻松日归零", () => {
        const plan = planLightDayRelief(cards, {
            now: NOW,
            horizonDays: 10,
            lightDays: [{ start: "2026-12-13", end: "2026-12-14" }],
        });
        const beforeTotal = plan.before.days.reduce((sum, day) => sum + day.due, 0);
        const afterTotal = plan.after.days.reduce((sum, day) => sum + day.due, 0);
        expect(afterTotal).toBe(beforeTotal);
        expect(plan.reconcile).toHaveLength(10);
        expect(plan.reconcile.find(row => row.date === "2026-12-14")!.before).toBe(1);
        expect(plan.reconcile.find(row => row.date === "2026-12-14")!.after).toBe(0);
    });

    it("重复执行幂等：把改期后的卡再喂一次 → 0 改期", () => {
        const first = planLightDayRelief(cards, {
            now: NOW,
            horizonDays: 10,
            lightDays: { start: "2026-12-13", end: "2026-12-14" },
        });
        const moved = new Map(first.moves.map(move => [move.cardID, move.toDue]));
        const after = cards.map(item => ({ ...item, dueMs: moved.get(item.cardID) ?? item.dueMs }));
        const second = planLightDayRelief(after, {
            now: NOW,
            horizonDays: 10,
            lightDays: { start: "2026-12-13", end: "2026-12-14" },
        });
        expect(second.moves).toEqual([]);
    });

    it("区间归一化：合并重叠/相邻、丢弃非法日期、幂等", () => {
        const ranges = normalizeLightDayRanges("2026-12-20,2026-12-13~2026-12-14,2026-12-15,bad-day,2026-12-13");
        expect(ranges).toEqual([
            { start: "2026-12-13", end: "2026-12-15" },
            { start: "2026-12-20", end: "2026-12-20" },
        ]);
        expect(normalizeLightDayRanges(ranges)).toEqual(ranges);
        expect(expandLightDayKeys(ranges)).toEqual(["2026-12-13", "2026-12-14", "2026-12-15", "2026-12-20"]);
        expect(nextWeekendRange(new Date(2026, 11, 11).getTime())).toEqual({ start: "2026-12-12", end: "2026-12-13" });
    });
});

describe("WO-10 原生 StudyPolicy 幂等与防循环写", () => {
    const desired = { priority: "exam", targetDate: new Date(2026, 11, 20).getTime() };

    it("缺现状 → create；同值 → skip；变更 → update 且带 expectedRevisionID", () => {
        expect(studyPolicySyncDecision(null, desired).action).toBe("create");
        expect(studyPolicySyncDecision({ priority: "exam", targetDate: desired.targetDate, revisionID: "r1" }, desired)).toMatchObject({
            action: "skip",
            reason: "unchanged",
            expectedRevisionID: "r1",
        });
        expect(studyPolicySyncDecision({ priority: "", targetDate: 1, revisionID: "r2" }, desired)).toMatchObject({
            action: "update",
            reason: "changed",
            expectedRevisionID: "r2",
        });
        expect(studyPolicySyncDecision({ priority: "exam", targetDate: desired.targetDate }, desired).action).toBe("skip");
    });

    it("签名稳定：priority|targetDate 决定是否重复写", () => {
        expect(studyPolicySignature(desired)).toBe(`exam|${desired.targetDate}`);
        expect(studyPolicySignature({ priority: "exam ", targetDate: desired.targetDate })).toBe(studyPolicySignature(desired));
    });

    it("守卫：同 scope 同签名只成功写一次；失败未 commit 仍可重试；签名变化放行", () => {
        const guard = createPolicyWriteGuard();
        const key = "notebook:nb-1";
        expect(guard.shouldWrite(key, "exam|100")).toBe(true);
        // 失败：不 commit
        expect(guard.shouldWrite(key, "exam|100")).toBe(true);
        guard.commit(key, "exam|100");
        expect(guard.shouldWrite(key, "exam|100")).toBe(false); // 事件回环不再写内核
        expect(guard.shouldWrite(key, "exam|200")).toBe(true); // 目标日变化才写
        guard.reset();
        expect(guard.shouldWrite(key, "exam|100")).toBe(true);
    });
});
