import { describe, expect, it } from "vitest";
import {
    buildTodayLoadSummary,
    buildWeekLoadPlan,
    buildWeekLoadPlanFromV2Stats,
    countOverdueCards,
    weekdayLabelForDate,
} from "../src/core/weekly-load-plan";
import type { ForecastCardInput } from "../src/core/forecast";

const TODAY = new Date(2026, 11, 27, 10, 0, 0);
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

function dueKey(offsetDays: number, hour = 9): string {
    const d = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + offsetDays, hour, 0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}0000`;
}

describe("F-07 today load summary", () => {
    it("classifies pace as overdue -> due -> clear and keeps todayDue = dueCount - overdue", () => {
        expect(buildTodayLoadSummary({ dueCount: 12, newCount: 4, reviewCount: 8, overdueCount: 3, dailyNewTarget: 10 })).toEqual({
            dueCount: 12,
            todayDueCount: 9,
            newCount: 4,
            reviewCount: 8,
            overdueCount: 3,
            dailyNewTarget: 10,
            paceKind: "overdue",
        });
        expect(buildTodayLoadSummary({ dueCount: 5, newCount: 2, reviewCount: 3, overdueCount: 0, dailyNewTarget: 6 })).toMatchObject({
            dueCount: 5,
            todayDueCount: 5,
            paceKind: "due",
        });
        expect(buildTodayLoadSummary({ dueCount: 0, newCount: 0, reviewCount: 0, overdueCount: 0 })).toMatchObject({
            todayDueCount: 0,
            paceKind: "clear",
        });
        const clamped = buildTodayLoadSummary({ dueCount: 2, newCount: 9, reviewCount: -3, overdueCount: 5, dailyNewTarget: -1 });
        expect(clamped).toMatchObject({ dueCount: 2, todayDueCount: 0, newCount: 2, reviewCount: 0, overdueCount: 2, dailyNewTarget: 0, paceKind: "overdue" });
        // 逾期 4 + 今日到期 2 = 到期总数 6；新卡 6 + 复习卡 0 = 到期总数 6（与 V2 overview 口径一致）
        const v2 = buildTodayLoadSummary({ dueCount: 6, newCount: 6, reviewCount: 0, overdueCount: 4, dailyNewTarget: 2 });
        expect(v2).toMatchObject({ overdueCount: 4, todayDueCount: 2, newCount: 6, reviewCount: 0 });
        expect(v2.overdueCount + v2.todayDueCount).toBe(v2.dueCount);
        expect(v2.newCount + v2.reviewCount).toBe(v2.dueCount);
    });

    it("counts cards due before local today start as overdue regardless of new/review state", () => {
        const cards: ForecastCardInput[] = [
            { due: dueKey(-2), state: 2 },
            { due: dueKey(-1, 23), state: 2 },
            { due: dueKey(0, 0), state: 2 },
            { due: dueKey(1), state: 2 },
            { due: dueKey(-3), state: 0 },
            { due: "", state: 2 },
        ];
        expect(countOverdueCards(cards, TODAY)).toBe(3);
        expect(countOverdueCards([], TODAY)).toBe(0);
    });

    it("locks Monday-first weekday labels for Sunday 2026-12-27 -> 日 and Monday 2026-12-28 -> 一", () => {
        expect(weekdayLabelForDate("2026-12-27", WEEKDAYS)).toBe("日");
        expect(weekdayLabelForDate("2026-12-28", WEEKDAYS)).toBe("一");
        expect(weekdayLabelForDate("2026-12-29", WEEKDAYS)).toBe("二");
        expect(weekdayLabelForDate("2027-01-03", WEEKDAYS)).toBe("日");
        expect(weekdayLabelForDate("2027-01-04", WEEKDAYS)).toBe("一");
        expect(weekdayLabelForDate("not-a-date", WEEKDAYS)).toBe("-date");
        expect(weekdayLabelForDate("2026-12-27", null)).toBe("12-27");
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

    it("V2 stats forecast rolls pastDue into day 0 and keeps today bucket == pastDue + todayDue (no 500-card truncation)", () => {
        const dayStart = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate(), 0, 0, 0);
        const startOfDay = (offset: number) => new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate() + offset).getTime();
        const plan = buildWeekLoadPlanFromV2Stats({
            dashboard: { pastDue: 4 },
            futureDue: [
                { start: startOfDay(0), cards: 2 },
                { start: startOfDay(1), cards: 701 },
                { start: startOfDay(3), cards: 1 },
            ],
        }, { today: TODAY, horizonDays: 7 });
        expect(plan.days).toHaveLength(7);
        // 首日柱 = 逾期 4 + 今日桶 2 = 今日可见到期总数 6（修复此前首日只显示 2 的矛盾）
        expect(plan.days[0]).toMatchObject({ date: "2026-12-27", reviews: 6, total: 6 });
        // 701 张日桶不被 500 上限静默截断
        expect(plan.days[1]).toMatchObject({ date: "2026-12-28", reviews: 701, total: 701 });
        expect(plan.days[2]).toMatchObject({ date: "2026-12-29", reviews: 0, total: 0 });
        expect(plan.days[3]).toMatchObject({ date: "2026-12-30", reviews: 1, total: 1 });
        expect(plan.peakDate).toBe("2026-12-28");
        expect(plan.peakCount).toBe(701);
        expect(plan.totalDue).toBe(708);
        expect(plan.hasData).toBe(true);
    });

    it("V2 stats forecast handles zero pastDue and empty buckets read-only", () => {
        const empty = buildWeekLoadPlanFromV2Stats({ dashboard: { pastDue: 0 }, futureDue: [] }, { today: TODAY });
        expect(empty.hasData).toBe(false);
        expect(empty.totalDue).toBe(0);
        expect(empty.days).toHaveLength(7);
        const overdueOnly = buildWeekLoadPlanFromV2Stats({ dashboard: { pastDue: 3 }, futureDue: [] }, { today: TODAY });
        expect(overdueOnly.days[0]).toMatchObject({ date: "2026-12-27", reviews: 3, total: 3 });
        expect(overdueOnly.peakDate).toBe("2026-12-27");
        expect(overdueOnly.totalDue).toBe(3);
    });
});
