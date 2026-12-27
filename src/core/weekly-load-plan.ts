/**
 * F-07 今日决策面板 / F-08 未来 7 天负荷预测的纯只读汇总逻辑。
 *
 * 只消费现有调度元数据（cards 的 due/state 与宿主 overview 计数），不修改卡片 schema、
 * 不改写任何到期时间或复习排期，也不产生写请求。
 */
import {
    get7DayForecast,
    localDateISO,
    parseCardDue,
    type ForecastCardInput,
} from "./forecast";

export interface TodayLoadInput {
    dueCount: number;
    newCount: number;
    reviewCount: number;
    overdueCount: number;
    dailyNewTarget?: number;
}

export interface TodayLoadSummary {
    dueCount: number;
    newCount: number;
    reviewCount: number;
    overdueCount: number;
    dailyNewTarget: number;
    paceKind: "overdue" | "due" | "clear";
}

export interface WeekLoadDay {
    date: string;
    reviews: number;
    news: number;
    total: number;
}

export interface WeekLoadPlan {
    days: WeekLoadDay[];
    maxCount: number;
    totalDue: number;
    peakDate: string;
    peakCount: number;
    hasData: boolean;
}

function nonNegativeInt(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 统计状态非新卡（state !== 0）且到期时间早于今天零点的复习卡数量。 */
export function countOverdueCards(cards: readonly ForecastCardInput[], today: Date = new Date()): number {
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    let overdue = 0;
    for (const card of cards) {
        if (!card || Number(card.state) === 0) continue;
        const due = parseCardDue(card.due ?? "");
        if (due && due.getTime() < dayStart) overdue += 1;
    }
    return overdue;
}

export function buildTodayLoadSummary(input: TodayLoadInput): TodayLoadSummary {
    const dueCount = nonNegativeInt(input.dueCount);
    const newCount = Math.min(dueCount, nonNegativeInt(input.newCount));
    const reviewCount = Math.max(0, nonNegativeInt(input.reviewCount));
    const overdueCount = Math.min(dueCount, nonNegativeInt(input.overdueCount));
    const dailyNewTarget = nonNegativeInt(input.dailyNewTarget);
    const paceKind: TodayLoadSummary["paceKind"] = overdueCount > 0
        ? "overdue"
        : dueCount > 0
            ? "due"
            : "clear";
    return {
        dueCount,
        newCount,
        reviewCount,
        overdueCount,
        dailyNewTarget,
        paceKind,
    };
}

export function buildWeekLoadPlan(
    cards: readonly ForecastCardInput[],
    opts: { today?: Date; dailyNewTarget?: number } = {},
): WeekLoadPlan {
    const today = opts.today ?? new Date();
    const dailyNewTarget = nonNegativeInt(opts.dailyNewTarget);
    const forecast = get7DayForecast(cards as ForecastCardInput[], {
        today,
        dailyNewTarget,
        smooth: false,
    });
    const days: WeekLoadDay[] = forecast.days.map((day) => {
        const reviews = nonNegativeInt(day.reviews);
        const news = nonNegativeInt(day.news);
        return { date: day.date, reviews, news, total: reviews + news };
    });
    let peakDate = days[0]?.date ?? localDateISO(today);
    let peakCount = 0;
    for (const day of days) {
        if (day.total > peakCount) {
            peakCount = day.total;
            peakDate = day.date;
        }
    }
    return {
        days,
        maxCount: Math.max(1, forecast.maxCount),
        totalDue: nonNegativeInt(forecast.totalDue),
        peakDate,
        peakCount,
        hasData: cards.length > 0 && days.some((day) => day.total > 0),
    };
}
