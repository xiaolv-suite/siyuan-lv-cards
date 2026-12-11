import { describe, expect, it } from "vitest";
import { planSiblingCrossDayDispersion } from "@/core/sibling-cards";
import { dayKeyFromMs, type HelperCardInput } from "@/core/fsrs-helper";

const NOW = new Date(2026, 11, 11, 9, 0, 0).getTime();
const at = (offset: number, hour = 9) => new Date(2026, 11, 11 + offset, hour, 0, 0).getTime();

function card(cardID: string, dueMs: number, extra: Partial<HelperCardInput> = {}): HelperCardInput {
    return { cardID, dueMs, ...extra };
}

describe("WO-10 跨天打散同源姐妹卡", () => {
    const siblings: HelperCardInput[] = [
        card("s1", at(0, 9), { sourceBlockID: "blk-A" }),
        card("s2", at(0, 10), { sourceBlockID: "blk-A" }),
        card("s3", at(0, 11), { sourceBlockID: "blk-A" }),
        card("o1", at(0, 12), { sourceBlockID: "blk-B" }),
    ];

    it("同源多卡不再同一天：最早的留原地，其余推到后续日", () => {
        const plan = planSiblingCrossDayDispersion(siblings, { now: NOW, horizonDays: 10 });
        expect(plan.moves).toHaveLength(2);
        expect(plan.moves.map(move => move.cardID).sort()).toEqual(["s2", "s3"]);
        const group = plan.groups.find(item => item.sourceBlockID === "blk-A")!;
        expect(new Set(group.days).size).toBe(3); // 三天各不相同
        expect(group.days[0]).toBe("2026-12-11"); // 最早的卡不动
        for (const move of plan.moves) {
            expect(move.toDue).toBeGreaterThan(move.fromDue); // 只推迟
            expect(new Date(move.toDue).getHours()).toBe(new Date(move.fromDue).getHours()); // 日内时刻不变
            expect(move.reason).toBe("sibling");
        }
        // 单卡分组不受影响
        expect(plan.moves.some(move => move.cardID === "o1")).toBe(false);
    });

    it("exam 优先级 / 锁定卡原地保留，其余卡让位", () => {
        const cards: HelperCardInput[] = [
            card("exam-1", at(0, 9), { sourceBlockID: "blk-C", priority: "exam" }),
            card("n-1", at(0, 10), { sourceBlockID: "blk-C" }),
            card("n-2", at(0, 11), { sourceBlockID: "blk-C" }),
            card("lock-1", at(0, 12), { sourceBlockID: "blk-D", locked: true }),
            card("n-3", at(0, 13), { sourceBlockID: "blk-D" }),
        ];
        const plan = planSiblingCrossDayDispersion(cards, { now: NOW, horizonDays: 10 });
        const moved = new Set(plan.moves.map(move => move.cardID));
        expect(moved.has("exam-1")).toBe(false);
        expect(moved.has("lock-1")).toBe(false);
        expect(moved.has("n-1")).toBe(true);
        expect(moved.has("n-2")).toBe(true);
        expect(moved.has("n-3")).toBe(true);
    });

    it("minGapDays 生效：同源卡至少隔一天", () => {
        const cards: HelperCardInput[] = [
            card("g1", at(0, 9), { sourceBlockID: "blk-G" }),
            card("g2", at(0, 10), { sourceBlockID: "blk-G" }),
        ];
        const gap1 = planSiblingCrossDayDispersion(cards, { now: NOW, horizonDays: 10, minGapDays: 1 });
        expect(dayKeyFromMs(gap1.moves[0].toDue)).toBe("2026-12-12");
        const gap2 = planSiblingCrossDayDispersion(cards, { now: NOW, horizonDays: 10, minGapDays: 2 });
        expect(dayKeyFromMs(gap2.moves[0].toDue)).toBe("2026-12-13"); // 隔一天
    });

    it("同一输入结果可复现，重复执行幂等（0 改期）", () => {
        const first = planSiblingCrossDayDispersion(siblings, { now: NOW, horizonDays: 10 });
        const second = planSiblingCrossDayDispersion(siblings, { now: NOW, horizonDays: 10 });
        expect(second.moves).toEqual(first.moves);

        const moved = new Map(first.moves.map(move => [move.cardID, move.toDue]));
        const after = siblings.map(item => ({ ...item, dueMs: moved.get(item.cardID) ?? item.dueMs }));
        const again = planSiblingCrossDayDispersion(after, { now: NOW, horizonDays: 10 });
        expect(again.moves).toEqual([]);
    });

    it("无同源块 ID 不参与；窗口不够时如实 skipped", () => {
        const noSource = [
            card("x1", at(0, 9)),
            card("x2", at(0, 10)),
        ];
        expect(planSiblingCrossDayDispersion(noSource, { now: NOW, horizonDays: 10 }).moves).toEqual([]);

        const tight = [
            card("t1", at(0, 9), { sourceBlockID: "blk-T" }),
            card("t2", at(0, 10), { sourceBlockID: "blk-T" }),
            card("t3", at(0, 11), { sourceBlockID: "blk-T" }),
        ];
        const plan = planSiblingCrossDayDispersion(tight, { now: NOW, horizonDays: 2 });
        expect(plan.moves).toHaveLength(1);
        expect(plan.skipped).toBe(1);
    });

    it("打散前后总量守恒，逾期卡不动", () => {
        const cards = [
            card("late", at(-1, 9), { sourceBlockID: "blk-L" }),
            card("today", at(0, 10), { sourceBlockID: "blk-L" }),
        ];
        const plan = planSiblingCrossDayDispersion(cards, { now: NOW, horizonDays: 10 });
        expect(plan.moves.some(move => move.cardID === "late")).toBe(false);
        const beforeTotal = plan.before.days.reduce((sum, day) => sum + day.due, 0);
        const afterTotal = plan.after.days.reduce((sum, day) => sum + day.due, 0);
        expect(afterTotal).toBe(beforeTotal);
    });
});
