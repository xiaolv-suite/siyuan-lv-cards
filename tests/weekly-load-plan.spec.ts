import { describe, expect, it } from "vitest";
import {
    buildTodayLoadSummary,
    buildWeekLoadPlan,
    countOverdueCards,
} from "../src/core/weekly-load-plan";
import type { ForecastCardInput } from "../src/core/forecast";

const TODAY = new Date(2026, 11, 27, 10, 0, 0);

function dueKey(offsetDays: number, hour = 9): string {
    const d = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + offsetDays, hour, 0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}0000`;
}

describe("F-07 today load summary", () => {
    it("classifies pace as overdue -> due -> clear and clamps counters", () => {
        expect(buildTodayLoadSummary({ dueCount: 12, newCount: 4, reviewCount: 8, overdueCount: 3, dailyNewTarget: 10 })).toEqual({
            dueCount: 12,
            newCount: 4,
            reviewCount: 8,
            overdueCount: 3,
            dailyNewTarget: 10,
            paceKind: "overdue",
        });
        expect(buildTodayLoadSummary({ dueCount: 5, newCount: 2, reviewCount: 3, overdueCount: 0, dailyNewTarget: 6 }).paceKind).toBe("due");
        expect(buildTodayLoadSummary({ dueCount: 0, newCount: 0, reviewCount: 0, overdueCount: 0 }).paceKind).toBe("clear");
        const clamped = buildTodayLoadSummary({ dueCount: 2, newCount: 9, reviewCount: -3, overdueCount: 5, dailyNewTarget: -1 });
        expect(clamped).toMatchObject({ dueCount: 2, newCount: 2, reviewCount: 0, overdueCount: 2, dailyNewTarget: 0 });
    });

    it("counts only non-new cards due before local today start as overdue", () => {
        const cards: ForecastCardInput[] = [
            { due: dueKey(-2), state: 2 },
            { due: dueKey(-1, 23), state: 2 },
            { due: dueKey(0, 0), state: 2 },
            { due: dueKey(1), state: 2 },
            { due: dueKey(-3), state: 0 },
            { due: "", state: 2 },
        ];
        expect(countOverdueCards(cards, TODAY)).toBe(2);
        expect(countOverdueCards([], TODAY)).toBe(0);
    });
});

describe("F-08 seven day load forecast", () => {
    it("aggregates reviews by due day, rolls overdue into today, and spreads new cards by target", () => {
        const cards: ForecastCardInput[] = [
            { due: dueKey(-2), state: 2 },
            { due: dueKey(0, 8), state: 2 },
            { due: dueKey(0, 20), state: 2 },
            { due: dueKey(2), state: 2 },
            { due: dueKey(8), state: 2 },
            { due: dueKey(0), state: 0 },
            { due: dueKey(0), state: 0 },
            { due: dueKey(0), state: 0 },
            { due: "", state: 2 },
        ];
        const plan = buildWeekLoadPlan(cards, { today: TODAY, dailyNewTarget: 2 });
        expect(plan.hasData).toBe(true);
        expect(plan.days).toHaveLength(7);
        expect(plan.days[0]).toMatchObject({ date: "2026-12-27", reviews: 3, news: 2, total: 5 });
        expect(plan.days[1]).toMatchObject({ date: "2026-12-28", reviews: 0, news: 1, total: 1 });
        expect(plan.days[2]).toMatchObject({ date: "2026-12-29", reviews: 1, news: 0, total: 1 });
        expect(plan.peakDate).toBe("2026-12-27");
        expect(plan.peakCount).toBe(5);
        expect(plan.maxCount).toBe(5);
        expect(plan.totalDue).toBe(7);
    });

    it("returns an empty read-only plan for empty data and never mutates input cards", () => {
        const cards: ForecastCardInput[] = [{ due: dueKey(1), state: 2 }];
        const snapshot = JSON.stringify(cards);
        const empty = buildWeekLoadPlan([], { today: TODAY, dailyNewTarget: 5 });
        expect(empty.hasData).toBe(false);
        expect(empty.totalDue).toBe(0);
        expect(empty.days).toHaveLength(7);
        const plan = buildWeekLoadPlan(cards, { today: TODAY, dailyNewTarget: 5 });
        expect(plan.hasData).toBe(true);
        expect(plan.peakDate).toBe("2026-12-28");
        expect(plan.peakCount).toBe(1);
        expect(JSON.stringify(cards)).toBe(snapshot);
    });
});
