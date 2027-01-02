import { describe, expect, it } from "vitest";
import {
    EXAM_SPRINT_MAX_DAYS_LEFT,
    evaluateExamSprintPrompt,
    formatLocalYmd,
    formatRiffDueCompact,
    isExamSprintPromptEligible,
    localDayStartMs,
    planExamSprint,
    type ExamSprintCardInput,
} from "../src/core/exam-sprint";

// 本地时区 2027-06-01 10:00
const NOW = new Date(2027, 5, 1, 10, 0, 0).getTime();
const d = (offset: number) => new Date(2027, 5, 1 + offset, 0, 0, 0).getTime();
const basePlan = (examDate: string, extra: Record<string, unknown> = {}) => ({
    examDate,
    enabled: true,
    archived: false,
    ...extra,
});

describe("T-P2-11 考前冲刺压缩排期（纯逻辑）", () => {
    it("考试日 ≤30 天且启用未归档才自动提示；31 天/过期/归档/停用/非法日期均不提示", () => {
        expect(EXAM_SPRINT_MAX_DAYS_LEFT).toBe(30);
        expect(isExamSprintPromptEligible(basePlan("2027-06-30"), NOW)).toBe(true); // 29 天后
        expect(isExamSprintPromptEligible(basePlan("2027-07-01"), NOW)).toBe(true); // 30 天后
        const tooFar = evaluateExamSprintPrompt(basePlan("2027-07-02"), NOW);
        expect(tooFar).toMatchObject({ eligible: false, daysLeft: 31, reason: "too-far" });
        expect(evaluateExamSprintPrompt(basePlan("2027-06-01"), NOW)).toMatchObject({ eligible: true, daysLeft: 0 });
        expect(evaluateExamSprintPrompt(basePlan("2027-05-31"), NOW)).toMatchObject({ eligible: false, reason: "expired" });
        expect(evaluateExamSprintPrompt(basePlan("2027-06-10", { archived: true }), NOW)).toMatchObject({ eligible: false, reason: "archived" });
        expect(evaluateExamSprintPrompt(basePlan("2027-06-10", { enabled: false }), NOW)).toMatchObject({ eligible: false, reason: "disabled" });
        expect(evaluateExamSprintPrompt(basePlan("bad-date"), NOW)).toMatchObject({ eligible: false, reason: "bad-date" });
    });

    it("把超考期卡片（due ≥ 考试日 00:00）压回考前，保留考前卡与暂停卡", () => {
        const examDate = "2027-06-11"; // 剩 10 天；考试日 00:00 = 6/11 00:00
        const deadline = new Date(2027, 5, 11, 0, 0, 0).getTime();
        const cards: ExamSprintCardInput[] = [
            { cardID: "before", dueMs: deadline - 1 },
            { cardID: "at-deadline", dueMs: deadline },
            { cardID: "after-exam", dueMs: deadline + 3 * 86400000 },
            { cardID: "suspended", dueMs: deadline + 86400000, suspended: true },
            { cardID: "", dueMs: deadline + 1000 },
            { cardID: "bad-due", dueMs: Number.NaN },
        ];
        const snapshot = cards.map((c) => ({ ...c }));
        const plan = planExamSprint(basePlan(examDate), cards, { now: NOW });
        expect(cards).toEqual(snapshot); // 纯函数不改入参
        expect(plan.reason).toBe("ok");
        expect(plan.daysLeft).toBe(10);
        expect(plan.roundsPlanned).toBe(2);
        expect(plan.overflowCount).toBe(3); // 2 张可改期 + 1 张暂停
        expect(plan.skippedSuspended).toBe(1);
        expect(plan.skippedInvalid).toBe(2);
        expect(plan.examDeadlineMs).toBe(deadline);
        expect(plan.moves.map((m) => m.cardID)).toEqual(["at-deadline", "after-exam"]);
        for (const move of plan.moves) {
            expect(move.fromDueMs).toBeGreaterThanOrEqual(deadline);
            expect(move.toDueMs).toBeLessThan(deadline);
            expect(move.round1DayOffset).toBeLessThanOrEqual(plan.studyDays - 2);
            expect(move.round2DayOffset).toBe(move.round1DayOffset + 1);
            expect(move.round2DayOffset).toBeLessThanOrEqual(plan.studyDays - 1);
            expect(move.toDueMs).toBe(localDayStartMs(NOW, move.round1DayOffset));
        }
        expect(plan.dayLoad.reduce((sum, x) => sum + x.count, 0)).toBe(2);
    });

    it("按每日上限把首轮集中到最早若干学习日，每天不超过上限", () => {
        const cards: ExamSprintCardInput[] = Array.from({ length: 5 }, (_, i) => ({
            cardID: `c${i}`,
            dueMs: d(20) + i,
        }));
        const uncapped = planExamSprint(basePlan("2027-06-21"), cards, { now: NOW }); // 剩 20 天 → 19 个首轮可用日
        expect(uncapped.reason).toBe("ok");
        expect(uncapped.dayLoad.length).toBe(5);
        expect(uncapped.moves.map((m) => m.round1DayOffset)).toEqual([0, 1, 2, 3, 4]);

        const capped = planExamSprint(basePlan("2027-06-21"), cards, { now: NOW, dailyCap: 2 });
        expect(capped.reason).toBe("ok");
        expect(capped.dayLoad).toEqual([
            { dayOffset: 0, dueMs: localDayStartMs(NOW, 0), count: 2 },
            { dayOffset: 1, dueMs: localDayStartMs(NOW, 1), count: 2 },
            { dayOffset: 2, dueMs: localDayStartMs(NOW, 2), count: 1 },
        ]);
        expect(capped.moves.map((m) => m.round1DayOffset)).toEqual([0, 1, 2, 0, 1]);
        expect(capped.moves.every((m) => m.round2DayOffset <= 3)).toBe(true);

        const slotCapped = planExamSprint(basePlan("2027-06-11"), cards, { now: NOW, dailyCap: 1 }); // 9 个首轮可用日
        expect(slotCapped.dayLoad.length).toBe(5);
        expect(slotCapped.moves.every((m) => m.round2DayOffset <= 9)).toBe(true);
    });

    it("没有超考期卡片 → no-overflow；剩余不足 2 天 → not-enough-days 且不改期", () => {
        const noOverflow = planExamSprint(basePlan("2027-06-11"), [{ cardID: "a", dueMs: d(2) }], { now: NOW });
        expect(noOverflow).toMatchObject({ reason: "no-overflow", overflowCount: 0, moves: [], roundsPlanned: 0 });

        const oneDay = planExamSprint(basePlan("2027-06-02"), [{ cardID: "a", dueMs: d(20) }], { now: NOW });
        expect(oneDay.reason).toBe("not-enough-days");
        expect(oneDay.moves).toEqual([]);
        expect(oneDay.roundsPlanned).toBe(0);

        const tooFar = planExamSprint(basePlan("2027-07-10"), [{ cardID: "a", dueMs: d(90) }], { now: NOW });
        expect(tooFar.reason).toBe("ineligible");
        expect(tooFar.moves).toEqual([]);
    });

    it("两天窗口（考前 2 个学习日）仍可排满 2 轮：首轮全部今天，第 2 轮模型落在明天", () => {
        const plan = planExamSprint(
            basePlan("2027-06-03"), // 6/1 10:00 → daysLeft = 2
            [{ cardID: "a", dueMs: d(30) }, { cardID: "b", dueMs: d(31) }],
            { now: NOW },
        );
        expect(plan.reason).toBe("ok");
        expect(plan.moves.every((m) => m.round1DayOffset === 0 && m.round2DayOffset === 1)).toBe(true);
        expect(plan.moves.every((m) => m.toDueMs < new Date(2027, 5, 3, 0, 0, 0).getTime())).toBe(true);
    });

    it("本地日期与旧轨 due 字符串格式正确", () => {
        expect(formatLocalYmd(localDayStartMs(NOW, 2))).toBe("2027-06-03");
        expect(formatRiffDueCompact(localDayStartMs(NOW, 2))).toBe("20270603000000");
    });
});
