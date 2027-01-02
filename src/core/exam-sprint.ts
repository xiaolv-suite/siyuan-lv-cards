/**
 * T-P2-11 考前冲刺压缩排期（纯逻辑，只算不写）：
 * - 证据边界：考试计划绑定考试日期且剩余 0–30 天（enabled && !archived）时，展示自动提示；
 * - 压缩对象：到期日落在考试日当地 00:00（StudyPolicy.targetDate 同口径）及之后的「超考期卡片」；
 * - 排期模型：把这些卡片的「首轮复习」按天均衡压回考前（可由每日上限约束集中到前若干天），
 *   并保证首轮所在学习日之后至少还有 1 个学习日用于第 2 轮（因此至少需要 2 个考前学习日）；
 *   第 2 轮的具体到期由首轮评分后的调度器决定，本模块不改写第 2 轮 due，只如实给出轮次窗口；
 * - 只产出计划，写入内核由调用方在用户明确确认后执行。
 */
import { daysLeftAt, examTargetDateMs, type ExamPlan } from "./exam";

export const EXAM_SPRINT_MAX_DAYS_LEFT = 30;
export const EXAM_SPRINT_MIN_ROUNDS = 2;

export type ExamSprintPromptReason = null | "disabled" | "archived" | "bad-date" | "expired" | "too-far";

export interface ExamSprintPromptState {
    eligible: boolean;
    /** 距考试日天数（考试日当天 = 0；解析失败 null） */
    daysLeft: number | null;
    reason: ExamSprintPromptReason;
}

export type ExamSprintPlanLike = Pick<ExamPlan, "examDate"> & {
    enabled?: boolean;
    archived?: boolean;
};

/** 是否在当前时刻自动提示「开启考前冲刺压缩排期」 */
export function evaluateExamSprintPrompt(
    plan: ExamSprintPlanLike | null | undefined,
    now: number = Date.now(),
): ExamSprintPromptState {
    if (!plan) {
        return { eligible: false, daysLeft: null, reason: "bad-date" };
    }
    const left = daysLeftAt(String(plan.examDate ?? ""), now);
    if (plan.archived) {
        return { eligible: false, daysLeft: left, reason: "archived" };
    }
    if (plan.enabled === false) {
        return { eligible: false, daysLeft: left, reason: "disabled" };
    }
    if (left === null) {
        return { eligible: false, daysLeft: null, reason: "bad-date" };
    }
    if (left < 0) {
        return { eligible: false, daysLeft: left, reason: "expired" };
    }
    if (left > EXAM_SPRINT_MAX_DAYS_LEFT) {
        return { eligible: false, daysLeft: left, reason: "too-far" };
    }
    return { eligible: true, daysLeft: left, reason: null };
}

export function isExamSprintPromptEligible(
    plan: ExamSprintPlanLike | null | undefined,
    now: number = Date.now(),
): boolean {
    return evaluateExamSprintPrompt(plan, now).eligible;
}

export interface ExamSprintCardInput {
    cardID: string;
    /** 到期毫秒；非法 / <=0 会被跳过 */
    dueMs: number;
    /** 暂停 / 埋藏卡不自动重排 */
    suspended?: boolean;
}

export type ExamSprintPlanReason = "ok" | "no-overflow" | "not-enough-days" | "ineligible";

export interface ExamSprintMove {
    cardID: string;
    /** 原到期日（ms） */
    fromDueMs: number;
    /** 首轮新到期日（ms，写入内核） */
    toDueMs: number;
    /** 首轮所在学习日偏移（0 = 今天） */
    round1DayOffset: number;
    /** 第 2 轮最早学习日偏移（模型值：首轮后至少留 1 个学习日，不直接写入） */
    round2DayOffset: number;
}

export interface ExamSprintDayLoad {
    dayOffset: number;
    dueMs: number;
    count: number;
}

export interface ExamSprintPlan {
    reason: ExamSprintPlanReason;
    daysLeft: number | null;
    /** 考前学习日数量（= daysLeft） */
    studyDays: number;
    /** 模型可保证的轮次（ok 时为 2） */
    roundsPlanned: number;
    examDeadlineMs: number | null;
    /** 到期日 >= 考试日 00:00 的卡片总数（含被跳过的暂停卡） */
    overflowCount: number;
    /** 超考期但处于暂停 / 埋藏状态、未改期的卡片数 */
    skippedSuspended: number;
    /** cardID 或 due 非法、未参与统计的卡片数 */
    skippedInvalid: number;
    moves: ExamSprintMove[];
    /** 首轮每日分布（按 dayOffset 升序） */
    dayLoad: ExamSprintDayLoad[];
}

/** 本地时区当天 00:00 起偏移 dayOffset 天的毫秒时间戳 */
export function localDayStartMs(baseMs: number, dayOffset = 0): number {
    const d = new Date(baseMs);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, 0, 0, 0, 0).getTime();
}

/** 本地时区 YYYY-MM-DD（展示用） */
export function formatLocalYmd(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 旧轨 riff API 需要的本地 due 字符串 "YYYYMMDDHHmmss" */
export function formatRiffDueCompact(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export interface ExamSprintOptions {
    now?: number;
    /** 每日复习上限（>0 时生效）：把首轮集中到 ceil(超期数 / 上限) 个最早学习日 */
    dailyCap?: number;
}

/**
 * 生成压缩排期（确定性、无副作用）：
 * - 仅 enabled && !archived 且 0 <= daysLeft <= 30 的计划生效；
 * - 需要至少 2 个考前学习日才能安排「首轮 + 至少 1 个后续学习日的第 2 轮」；
 * - 超考期 = dueMs >= examTargetDateMs(examDate)，排除 suspended；
 * - 首轮均衡分布到可用学习日（[0 .. studyDays-2]，受 dailyCap 约束可前移集中）。
 */
export function planExamSprint(
    plan: ExamSprintPlanLike | null | undefined,
    cards: readonly ExamSprintCardInput[] | null | undefined,
    opts: ExamSprintOptions = {},
): ExamSprintPlan {
    const now = Number(opts.now ?? Date.now());
    const prompt = evaluateExamSprintPrompt(plan, now);
    const deadlineMs = plan ? examTargetDateMs(String(plan.examDate ?? "")) : null;
    const studyDays = prompt.daysLeft !== null ? Math.max(0, prompt.daysLeft) : 0;
    const base: ExamSprintPlan = {
        reason: "ineligible",
        daysLeft: prompt.daysLeft,
        studyDays,
        roundsPlanned: 0,
        examDeadlineMs: deadlineMs,
        overflowCount: 0,
        skippedSuspended: 0,
        skippedInvalid: 0,
        moves: [],
        dayLoad: [],
    };
    if (!prompt.eligible || !plan || deadlineMs === null) {
        return base;
    }
    if (studyDays < EXAM_SPRINT_MIN_ROUNDS) {
        return { ...base, reason: "not-enough-days" };
    }

    const seen = new Set<string>();
    const overflow: Array<{ cardID: string; dueMs: number }> = [];
    let skippedSuspended = 0;
    let skippedInvalid = 0;
    for (const card of cards ?? []) {
        const id = String(card?.cardID ?? "").trim();
        const due = Number(card?.dueMs);
        if (!id || !Number.isFinite(due) || due <= 0) {
            skippedInvalid += 1;
            continue;
        }
        const dueMs = Math.round(due);
        if (dueMs < deadlineMs) continue; // 已在考前，不动
        if (seen.has(id)) continue;
        if (card?.suspended) {
            skippedSuspended += 1;
            seen.add(id);
            continue;
        }
        seen.add(id);
        overflow.push({ cardID: id, dueMs });
    }
    overflow.sort((a, b) => (a.dueMs - b.dueMs) || (a.cardID < b.cardID ? -1 : a.cardID > b.cardID ? 1 : 0));
    const overflowCount = overflow.length + skippedSuspended;
    if (overflow.length === 0) {
        return { ...base, reason: "no-overflow", overflowCount, skippedSuspended, skippedInvalid };
    }

    // 首轮可用日：必须为第 2 轮留出至少 1 个后续学习日 → [0 .. studyDays-2]
    const allowedRound1Days = Math.max(1, studyDays - 1);
    const cap = Number(opts.dailyCap);
    const activeDays = Number.isFinite(cap) && cap > 0
        ? Math.min(allowedRound1Days, Math.max(1, Math.ceil(overflow.length / Math.floor(cap))))
        : allowedRound1Days;

    const dayCounts = new Map<number, number>();
    const moves: ExamSprintMove[] = overflow.map((card, index) => {
        const round1DayOffset = index % activeDays;
        const round2DayOffset = round1DayOffset + 1;
        dayCounts.set(round1DayOffset, (dayCounts.get(round1DayOffset) ?? 0) + 1);
        return {
            cardID: card.cardID,
            fromDueMs: card.dueMs,
            toDueMs: localDayStartMs(now, round1DayOffset),
            round1DayOffset,
            round2DayOffset,
        };
    });
    const dayLoad: ExamSprintDayLoad[] = [...dayCounts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([dayOffset, count]) => ({ dayOffset, dueMs: localDayStartMs(now, dayOffset), count }));

    return {
        ...base,
        reason: "ok",
        roundsPlanned: EXAM_SPRINT_MIN_ROUNDS,
        overflowCount,
        skippedSuspended,
        skippedInvalid,
        moves,
        dayLoad,
    };
}
