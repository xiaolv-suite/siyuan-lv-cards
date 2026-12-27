/**
 * F-07 今日决策面板 / F-08 未来 7 天负荷预测的纯只读汇总逻辑。
 *
 * 只消费现有调度元数据（cards 的 due/state、V2 getStatistics 的 pastDue/futureDue 与宿主
 * overview 计数），不修改卡片 schema、不改写任何到期时间或复习排期，也不产生写请求。
 */
import {
    get7DayForecast,
    localDateISO,
    parseCardDue,
    type ForecastCardInput,
} from "./forecast";

export interface TodayLoadInput {
    /** 到期总数（含逾期；与 overview.dueCount / dueCache.unreviewedCount 一致） */
    dueCount: number;
    newCount: number;
    reviewCount: number;
    overdueCount: number;
    dailyNewTarget?: number;
}

export interface TodayLoadSummary {
    /** 到期总数（逾期 + 今日到期） */
    dueCount: number;
    /** 今日到期（不含逾期） */
    todayDueCount: number;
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

/** 统计到期时间早于本地今天零点的卡片数量（含新卡，逾期与 V2 pastDue 同口径）。 */
export function countOverdueCards(cards: readonly ForecastCardInput[], today: Date = new Date()): number {
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    let overdue = 0;
    for (const card of cards) {
        if (!card) continue;
        const due = parseCardDue(card.due ?? "");
        if (due && due.getTime() < dayStart) overdue += 1;
    }
    return overdue;
}

export function buildTodayLoadSummary(input: TodayLoadInput): TodayLoadSummary {
    const dueCount = nonNegativeInt(input.dueCount);
    const newCount = Math.min(dueCount, nonNegativeInt(input.newCount));
    const reviewCount = Math.min(dueCount, nonNegativeInt(input.reviewCount));
    const overdueCount = Math.min(dueCount, nonNegativeInt(input.overdueCount));
    const todayDueCount = Math.max(0, dueCount - overdueCount);
    const dailyNewTarget = nonNegativeInt(input.dailyNewTarget);
    const paceKind: TodayLoadSummary["paceKind"] = overdueCount > 0
        ? "overdue"
        : dueCount > 0
            ? "due"
            : "clear";
    return {
        dueCount,
        todayDueCount,
        newCount,
        reviewCount,
        overdueCount,
        dailyNewTarget,
        paceKind,
    };
}

/** 周一优先的星期标签（weekdays=["一"…"日"]）；日期非法时回退 MM-DD。 */
export function weekdayLabelForDate(date: string, weekdays?: readonly string[] | null): string {
    const raw = String(date ?? "");
    const parsed = new Date(`${raw}T12:00:00`);
    if (!raw || Number.isNaN(parsed.getTime())) return raw.slice(5);
    const index = (parsed.getDay() + 6) % 7; // 周一=0 … 周日=6
    return weekdays?.[index] ?? raw.slice(5);
}

function finalizeWeekLoadPlan(days: WeekLoadDay[]): WeekLoadPlan {
    let peakDate = days[0]?.date ?? "";
    let peakCount = 0;
    for (const day of days) {
        if (day.total > peakCount) {
            peakCount = day.total;
            peakDate = day.date;
        }
    }
    const totalDue = days.reduce((sum, day) => sum + day.total, 0);
    return {
        days,
        maxCount: Math.max(1, peakCount),
        totalDue,
        peakDate,
        peakCount,
        hasData: days.some((day) => day.total > 0),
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
    return finalizeWeekLoadPlan(days);
}

export interface V2StatsLoadInput {
    dashboard?: { pastDue?: unknown } | null;
    futureDue?: ReadonlyArray<{ start?: unknown; cards?: unknown }> | null;
}

/**
 * V2 getStatistics 口径的 7 天负荷：
 * - pastDue 如实滚入首日（与总到期数一致，不丢失逾期）；
 * - futureDue 按日桶直接计数，不展开为逐卡数组，不设 500 张静默截断；
 * - 不改内核排期，只读展示。
 */
export function buildWeekLoadPlanFromV2Stats(
    stats: V2StatsLoadInput | null | undefined,
    opts: { today?: Date; horizonDays?: number } = {},
): WeekLoadPlan {
    const today = opts.today ?? new Date();
    const horizon = Math.max(1, Math.min(31, nonNegativeInt(opts.horizonDays) || 7));
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const dayStartMs = dayStart.getTime();
    const days: WeekLoadDay[] = [];
    for (let i = 0; i < horizon; i++) {
        const d = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate() + i);
        days.push({ date: localDateISO(d), reviews: 0, news: 0, total: 0 });
    }
    const index = new Map(days.map((day, i) => [day.date, i]));
    const pastDue = nonNegativeInt(stats?.dashboard?.pastDue);
    if (pastDue > 0) days[0].reviews += pastDue;
    const futureDue = Array.isArray(stats?.futureDue) ? stats!.futureDue! : [];
    for (const point of futureDue) {
        const start = Number(point?.start);
        const cards = nonNegativeInt(point?.cards);
        if (!Number.isFinite(start) || start <= 0 || cards <= 0) continue;
        const bucketDate = new Date(start);
        const idx = index.get(localDateISO(bucketDate));
        if (idx !== undefined) {
            days[idx].reviews += cards;
        } else if (bucketDate.getTime() < dayStartMs) {
            days[0].reviews += cards;
        }
    }
    for (const day of days) day.total = day.reviews + day.news;
    return finalizeWeekLoadPlan(days);
}
