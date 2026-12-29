/**
 * 思源版 FSRS Helper v1（WO-10）——纯逻辑，零依赖、零副作用，node 可单测。
 *
 * 三件套：
 *  1. 负荷削峰：未来 N 天到期负荷预览 → 峰值日按「低优先级先行、只推迟不提前」搬到相邻低负荷日，
 *     产出可复现的改期计划；整批写入记录成一个可逆批次（整批撤销）。
 *  2. 轻松日/假期减负：指定日期区间自动避让，减负前后逐日到期数对账。
 *  3. 跨天打散同源姐妹卡：见 sibling-cards.ts（planSiblingCrossDayDispersion），本模块只提供日界线工具。
 *
 * 共同约束（验收硬性要求）：
 *  - 只产出「计划」，写内核由调用方执行（3.9 `manageCards setDue`，动作名已实测，见 report）；
 *  - 只改调度字段（due），不碰 Markdown / 卡正文 / revlog；
 *  - 受保护卡（优先级 exam / locked）永不自动搬动；
 *  - 只向后推迟、不向前提前，保留到期语义与日内时刻（time-of-day）；
 *  - 同一输入 → 同一输出（稳定排序，可复现）。
 */
import { normalizeLightDayRanges, type LightDayRangeInput } from "./load-relief";

// ------------- 常量 -------------

/** 单批改期上限：超过即分片（每片仍须用户二次确认后执行）。 */
export const MAX_BATCH_CARDS = 200;
/** 本地保留的撤销批次数。 */
export const MAX_UNDO_BATCHES = 5;
/** 默认预览/重排窗口（天）。 */
export const DEFAULT_HORIZON_DAYS = 14;
/** 永不自动搬动的优先级（原生 priority="exam" = 备考优先级）。 */
export const DEFAULT_PROTECTED_PRIORITIES = ["exam"] as const;

// ------------- 日界线工具（本地时区） -------------

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 本地当日 00:00 的毫秒时间戳 */
export function startOfDayMs(ts: number): number {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 从某个日界线起偏移 n 天后的日界线（跨月/跨年/夏令时都交给 Date 处理） */
export function addDaysMs(dayStart: number, days: number): number {
    const d = new Date(dayStart);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

/** 本地 YYYY-MM-DD */
export function dayKeyFromMs(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 本地 YYYY-MM-DD → 当日 00:00 毫秒；非法日期返回 null */
export function dayKeyToDayStart(key: string): number | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? "").trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const dt = new Date(y, mo, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
    return dt.getTime();
}

/** 相对今天的天序号（0=今天，负数=逾期，正数=未来）；按日界线取整，不受日内时刻影响 */
export function dayOffsetFrom(now: number, ts: number): number {
    return Math.round((startOfDayMs(ts) - startOfDayMs(now)) / 86400000);
}

/** 把任意时刻映射到「目标日 + 原日内时刻」，保留到期语义里的具体钟点 */
export function shiftToDay(ts: number, targetDayStart: number): number {
    return targetDayStart + (ts - startOfDayMs(ts));
}

// ------------- 卡片归一化 -------------

export interface HelperCardInput {
    cardID: string;
    /** 同源块 ID（姐妹卡分组用）；缺省表示不参与同源分组 */
    sourceBlockID?: string;
    /** 到期时刻（毫秒，3.9 reviewState.due 口径）；非法/<=0 视为缺 due，不参与重排 */
    dueMs: number;
    /** 原生优先级（"exam" / "high" / "normal" / "low" / ""） */
    priority?: string;
    /** 显式锁定：暂停 / 埋藏 / 稍后编辑等卡不自动搬动 */
    locked?: boolean;
}

interface NormalizedCard {
    cardID: string;
    sourceBlockID: string;
    dueMs: number;
    priority: string;
    locked: boolean;
}

/** 归一化 + 去重（重复 cardID 只留第一条，避免同卡被搬两次） */
function normalizeCards(cards: readonly HelperCardInput[] | null | undefined): {
    cards: NormalizedCard[];
    skipped: number;
} {
    const out: NormalizedCard[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const raw of cards ?? []) {
        const cardID = String(raw?.cardID ?? "").trim();
        const dueMs = Number(raw?.dueMs);
        if (!cardID || !Number.isFinite(dueMs) || dueMs <= 0 || seen.has(cardID)) {
            skipped += 1;
            continue;
        }
        seen.add(cardID);
        out.push({
            cardID,
            sourceBlockID: String(raw?.sourceBlockID ?? "").trim(),
            dueMs,
            priority: String(raw?.priority ?? "").trim() || "unset",
            locked: raw?.locked === true,
        });
    }
    return { cards: out, skipped };
}

/** 优先级排序权重：数字越大越「可推迟」（低优先级先搬） */
export function priorityWeight(priority: string): number {
    switch (String(priority ?? "").trim().toLowerCase()) {
        case "exam":
            return 0;
        case "high":
            return 1;
        case "low":
            return 3;
        default:
            return 2;
    }
}

// ------------- 负荷预览 -------------

export interface LoadDay {
    /** 本地 YYYY-MM-DD */
    date: string;
    /** 日界线毫秒 */
    dayStart: number;
    /** 该日到期张数（逾期积压并入今天） */
    due: number;
}

export interface LoadPreview {
    days: LoadDay[];
    horizonDays: number;
    /** 今天 00:00 */
    todayStart: number;
    /** 逾期（今天之前到期）张数——已并入 days[0] */
    overdue: number;
    /** 窗口之外（>= horizon）张数 */
    later: number;
    /** 缺 due / 重复 cardID 被跳过的张数 */
    skipped: number;
    /** 单日最大值 */
    maxDue: number;
    /** 超过给定阈值的天数（不给阈值则为 0） */
    overloaded: number;
}

export interface PreviewOptions {
    now?: number;
    horizonDays?: number;
    /** 可选阈值：统计超载天数 */
    capPerDay?: number;
}

/** 未来 N 天到期负荷预览（只读，不改任何 due） */
export function buildLoadPreview(cards: readonly HelperCardInput[] | null | undefined, opts: PreviewOptions = {}): LoadPreview {
    const now = Number(opts.now ?? Date.now());
    const horizon = clampInt(opts.horizonDays ?? DEFAULT_HORIZON_DAYS, 1, 365);
    const todayStart = startOfDayMs(now);
    const days: LoadDay[] = [];
    for (let i = 0; i < horizon; i++) {
        const dayStart = addDaysMs(todayStart, i);
        days.push({ date: dayKeyFromMs(dayStart), dayStart, due: 0 });
    }
    const { cards: list, skipped } = normalizeCards(cards);
    let overdue = 0;
    let later = 0;
    for (const card of list) {
        const offset = dayOffsetFrom(now, card.dueMs);
        if (offset < 0) {
            overdue += 1;
            days[0].due += 1;
        } else if (offset >= horizon) {
            later += 1;
        } else {
            days[offset].due += 1;
        }
    }
    const cap = Number(opts.capPerDay);
    const threshold = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
    return {
        days,
        horizonDays: horizon,
        todayStart,
        overdue,
        later,
        skipped,
        maxDue: days.reduce((m, d) => Math.max(m, d.due), 0),
        overloaded: threshold > 0 ? days.filter(d => d.due > threshold).length : 0,
    };
}

// ------------- 改期计划与批次 -------------

/**
 * 3.9 内核「改到期日」的管理动作名。实测结论（6807 / 3.9.0，2026-12-11）：
 * - `manageCards {operationID, action:"setDue", cardIDs, due:<ms int64>, changedAt}` → code 0，
 *   回执 `data.states[cardID].due` 为新值，卡片 due 真的变了（改到 +3 天后并精确改回验证过）；
 * - 非法动作返回 `unsupported flashcard management action [...]`，不会静默成功；
 * - 一次调用只带一个 due（同批卡共用），不同目标值必须按 due 分组。
 * 适配层（api/v2-adapter.ts）与单测都从常量/构造器取值，禁止各处手写动作名。
 */
export const SET_DUE_MANAGE_ACTION = "setDue";

/** 构造 3.9 manageCards 的 setDue 载荷（纯函数，便于单测锁定动作名与字段口径） */
export function buildSetDuePayload(params: {
    operationID: string;
    cardIDs: readonly string[];
    dueMs: number;
    changedAt: number;
}): { operationID: string; action: string; cardIDs: string[]; due: number; changedAt: number } {
    return {
        operationID: String(params.operationID ?? ""),
        action: SET_DUE_MANAGE_ACTION,
        cardIDs: [...(params.cardIDs ?? [])].map(id => String(id)),
        due: Math.round(Number(params.dueMs)),
        changedAt: Math.round(Number(params.changedAt)),
    };
}

export type DuePlanKind = "peak" | "light" | "sibling";

export interface DueMove {
    cardID: string;
    fromDue: number;
    toDue: number;
    /** 本地 YYYY-MM-DD */
    fromDate: string;
    toDate: string;
    shiftDays: number;
    reason: DuePlanKind;
}

/** 计划应用到一个端口（生产端口 = 3.9 manageCards setDue；测试端口 = 内存） */
export async function applyDuePlan(
    moves: readonly DueMove[],
    port: { setDue: (cardID: string, dueMs: number) => Promise<boolean> },
    chunkSize = MAX_BATCH_CARDS,
): Promise<{ applied: number; failed: string[]; chunks: number }> {
    const failed: string[] = [];
    let applied = 0;
    const chunks = chunkDueMoves(moves, chunkSize);
    for (const chunk of chunks) {
        for (const move of chunk) {
            let ok = false;
            try {
                ok = await port.setDue(move.cardID, move.toDue);
            } catch {
                ok = false;
            }
            if (ok) applied += 1;
            else failed.push(move.cardID);
        }
    }
    return { applied, failed, chunks: chunks.length };
}

/** 分片（每片不超过 size 张，供「批量操作有上限」与进度展示） */
export function chunkDueMoves<T>(moves: readonly T[], size = MAX_BATCH_CARDS): T[][] {
    const limit = clampInt(size, 1, MAX_BATCH_CARDS);
    const out: T[][] = [];
    for (let i = 0; i < moves.length; i += limit) {
        out.push(moves.slice(i, i + limit));
    }
    return out;
}

export interface DueBatchEntry {
    cardID: string;
    beforeDue: number;
    afterDue: number;
}

export interface DueBatch {
    version: 1;
    id: string;
    kind: DuePlanKind;
    createdAt: number;
    entries: DueBatchEntry[];
}

/** 由计划生成可逆批次（before = 原 due，after = 新 due） */
export function createDueBatch(kind: DuePlanKind, moves: readonly DueMove[], now = Date.now()): DueBatch {
    const entries: DueBatchEntry[] = [];
    const seen = new Set<string>();
    for (const move of moves) {
        if (!move?.cardID || seen.has(move.cardID)) continue;
        seen.add(move.cardID);
        entries.push({ cardID: move.cardID, beforeDue: move.fromDue, afterDue: move.toDue });
    }
    return {
        version: 1,
        id: `fsrs-${kind}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        kind,
        createdAt: now,
        entries,
    };
}

/** 整批撤销：把 before/after 对调后按原顺序（逆向）回放 */
export function invertDueBatch(batch: DueBatch): { cardID: string; dueMs: number }[] {
    return [...(batch?.entries ?? [])]
        .reverse()
        .map(entry => ({ cardID: entry.cardID, dueMs: entry.beforeDue }))
        .filter(item => Boolean(item.cardID) && Number.isFinite(item.dueMs) && item.dueMs > 0);
}

/** 撤销批次转成可展示的恢复计划（便于复用同一 applyDuePlan 端口） */
export function undoMovesFromBatch(batch: DueBatch, now = Date.now()): DueMove[] {
    return invertDueBatch(batch).map(item => ({
        cardID: item.cardID,
        fromDue: batch.entries.find(e => e.cardID === item.cardID)?.afterDue ?? now,
        toDue: item.dueMs,
        fromDate: dayKeyFromMs(batch.entries.find(e => e.cardID === item.cardID)?.afterDue ?? now),
        toDate: dayKeyFromMs(item.dueMs),
        shiftDays: 0,
        reason: batch.kind,
    }));
}

/** 本地撤销栈：保留最近 N 批（新的在前） */
export function pruneDueBatches(batches: readonly DueBatch[] | null | undefined, keep = MAX_UNDO_BATCHES): DueBatch[] {
    return [...(batches ?? [])].filter(isDueBatch).slice(0, clampInt(keep, 1, 50));
}

/** 防御式解析 localStorage / 内核回执里的批次对象 */
export function isDueBatch(value: unknown): value is DueBatch {
    if (!value || typeof value !== "object") return false;
    const batch = value as Partial<DueBatch>;
    if (batch.version !== 1) return false;
    if (typeof batch.id !== "string" || !batch.id) return false;
    if (batch.kind !== "peak" && batch.kind !== "light" && batch.kind !== "sibling") return false;
    if (typeof batch.createdAt !== "number" || !Number.isFinite(batch.createdAt)) return false;
    if (!Array.isArray(batch.entries) || batch.entries.length === 0) return false;
    return batch.entries.every(entry => Boolean(entry)
        && typeof entry.cardID === "string"
        && entry.cardID.length > 0
        && typeof entry.beforeDue === "number"
        && Number.isFinite(entry.beforeDue)
        && typeof entry.afterDue === "number"
        && Number.isFinite(entry.afterDue));
}

// ------------- ① 负荷削峰 -------------

export interface PeakShavingOptions extends PreviewOptions {
    /** 单日上限（张）。必填且 >=1；计划目标 = 每日本日不高于它 */
    capPerDay: number;
    /** 单卡最多向后推迟的天数（默认 horizon-1，即窗口内任意低负荷日） */
    maxShiftDays?: number;
    /** 受保护优先级（默认 ["exam"]） */
    protectPriorities?: readonly string[];
}

export interface ShavingPlan {
    kind: "peak";
    moves: DueMove[];
    before: LoadPreview;
    after: LoadPreview;
    capPerDay: number;
    horizonDays: number;
    /** 超额但找不到可落位的卡（窗口内没有低负荷日） */
    skipped: number;
    movedCards: number;
}

/**
 * 负荷削峰计划：
 * - 从今天起逐日检查，超过 capPerDay 的峰值日按「低优先级先搬、同日 due 早的先搬、cardID 兜底」取卡；
 * - 目标日 = 之后 maxShiftDays 天内第一个仍低于上限的日子；窗口内没有 → 该卡留在原地并计入 skipped；
 * - 逾期卡（今天之前）不参与：积压是「今天要还的账」，静默推迟会制造新的负荷假象。
 */
export function planPeakShaving(cards: readonly HelperCardInput[] | null | undefined, opts: PeakShavingOptions): ShavingPlan {
    const now = Number(opts.now ?? Date.now());
    const horizon = clampInt(opts.horizonDays ?? DEFAULT_HORIZON_DAYS, 1, 365);
    const cap = Math.max(1, Math.floor(Number(opts.capPerDay) || 1));
    const maxShift = clampInt(opts.maxShiftDays ?? horizon - 1, 1, Math.max(1, horizon - 1));
    const protectedSet = new Set((opts.protectPriorities ?? DEFAULT_PROTECTED_PRIORITIES).map(p => String(p).trim().toLowerCase()));
    const { cards: list } = normalizeCards(cards);

    interface Slot {
        card: NormalizedCard;
        day: number;
        movable: boolean;
        moved: boolean;
        effectiveDue: number;
    }
    const slots: Slot[] = [];
    const counts: number[] = new Array(horizon).fill(0);
    for (const card of list) {
        const offset = dayOffsetFrom(now, card.dueMs);
        if (offset >= horizon) continue; // 窗口外不改
        const day = Math.max(0, offset);
        const priority = card.priority.trim().toLowerCase();
        const movable = !card.locked && offset >= 0 && !protectedSet.has(priority) && !protectedSet.has("*");
        slots.push({ card, day, movable, moved: false, effectiveDue: card.dueMs });
        counts[day] += 1;
    }

    const byDay: Slot[][] = Array.from({ length: horizon }, () => []);
    for (const slot of slots) byDay[slot.day].push(slot);

    const moves: DueMove[] = [];
    let skipped = 0;
    for (let day = 0; day < horizon; day++) {
        let guard = 0;
        while (counts[day] > cap && guard++ < 10000) {
            const candidates = byDay[day]
                .filter(slot => slot.movable && !slot.moved)
                .sort(compareShaveCandidates);
            if (candidates.length === 0) {
                skipped += counts[day] - cap;
                break;
            }
            const target = findShaveTarget(counts, day, Math.min(day + maxShift, horizon - 1), cap);
            if (target === null) {
                skipped += counts[day] - cap;
                break;
            }
            const slot = candidates[0];
            const targetStart = addDaysMs(startOfDayMs(now), target);
            const toDue = shiftToDay(slot.card.dueMs, targetStart);
            slot.moved = true;
            slot.day = target;
            slot.effectiveDue = toDue;
            counts[day] -= 1;
            counts[target] += 1;
            byDay[target].push(slot);
            moves.push({
                cardID: slot.card.cardID,
                fromDue: slot.card.dueMs,
                toDue,
                fromDate: dayKeyFromMs(slot.card.dueMs),
                toDate: dayKeyFromMs(toDue),
                shiftDays: target - Math.max(0, dayOffsetFrom(now, slot.card.dueMs)),
                reason: "peak",
            });
        }
    }

    const effectiveDueByCard = new Map<string, number>();
    for (const slot of slots) effectiveDueByCard.set(slot.card.cardID, slot.effectiveDue);
    // 窗口外的卡原样保留，前后对比才只反映窗口内的搬动
    const effectiveCards: HelperCardInput[] = list.map(card => ({
        cardID: card.cardID,
        sourceBlockID: card.sourceBlockID,
        dueMs: effectiveDueByCard.get(card.cardID) ?? card.dueMs,
        priority: card.priority,
        locked: card.locked,
    }));
    return {
        kind: "peak",
        moves: sortMoves(moves),
        before: buildLoadPreview(cards, { now, horizonDays: horizon, capPerDay: cap }),
        after: buildLoadPreview(effectiveCards, { now, horizonDays: horizon, capPerDay: cap }),
        capPerDay: cap,
        horizonDays: horizon,
        skipped,
        movedCards: moves.length,
    };
}

function compareShaveCandidates(a: { card: NormalizedCard }, b: { card: NormalizedCard }): number {
    const w = priorityWeight(b.card.priority) - priorityWeight(a.card.priority);
    if (w !== 0) return w; // 低优先级先搬
    if (a.card.dueMs !== b.card.dueMs) return a.card.dueMs - b.card.dueMs;
    return a.card.cardID.localeCompare(b.card.cardID);
}

/** 在 (from, to] 里找第一个低于上限的日子（就近优先，确定性） */
function findShaveTarget(counts: readonly number[], from: number, to: number, cap: number): number | null {
    for (let day = from + 1; day <= to; day++) {
        if ((counts[day] ?? 0) < cap) return day;
    }
    return null;
}

/** 计划内稳定排序：先按目标日，再按 cardID，保证 UI/单测/回执可复现 */
export function sortMoves(moves: readonly DueMove[]): DueMove[] {
    return [...moves].sort((a, b) => {
        if (a.toDue !== b.toDue) return a.toDue - b.toDue;
        return a.cardID.localeCompare(b.cardID);
    });
}

// ------------- ② 轻松日/假期减负 -------------

export interface LightDayReliefOptions extends PreviewOptions {
    /** 轻松日区间（YYYY-MM-DD，含首含尾）；也接受 load-relief 归一化后的区间数组 / 逗号分隔串 */
    lightDays: readonly (LightDayRangeInput | string)[] | LightDayRangeInput | string;
    /** 可选：落位日单日上限 */
    capPerDay?: number;
    protectPriorities?: readonly string[];
}

export interface ReliefDayReconcile {
    date: string;
    before: number;
    after: number;
}

export interface ReliefPlan {
    kind: "light";
    moves: DueMove[];
    before: LoadPreview;
    after: LoadPreview;
    /** 展开后的轻松日（本地 YYYY-MM-DD，升序） */
    lightDates: string[];
    /** 减负前后逐日对账（只列窗口内日期） */
    reconcile: ReliefDayReconcile[];
    skipped: number;
    movedCards: number;
}

/**
 * 轻松日/假期减负计划：
 * - 落在轻松日区间内的卡，搬到区间之后第一个非轻松日（有上限时取第一个仍低于上限的日子）；
 * - 区间内逾期卡不动（它们本来就该今天还）；
 * - 对账：before/after 逐日到期数，总量守恒（moves 只改日期不改数量）。
 */
export function planLightDayRelief(cards: readonly HelperCardInput[] | null | undefined, opts: LightDayReliefOptions): ReliefPlan {
    const now = Number(opts.now ?? Date.now());
    const horizon = clampInt(opts.horizonDays ?? DEFAULT_HORIZON_DAYS, 1, 365);
    const cap = Number.isFinite(Number(opts.capPerDay)) && Number(opts.capPerDay) > 0 ? Math.floor(Number(opts.capPerDay)) : 0;
    const protectedSet = new Set((opts.protectPriorities ?? DEFAULT_PROTECTED_PRIORITIES).map(p => String(p).trim().toLowerCase()));
    const ranges = normalizeLightDayRanges(opts.lightDays);
    const lightDates: string[] = [];
    const lightSet = new Set<string>();
    for (const range of ranges) {
        const start = dayKeyToDayStart(range.start);
        const end = dayKeyToDayStart(range.end);
        if (start === null || end === null) continue;
        for (let day = start; day <= end; day = addDaysMs(day, 1)) {
            const key = dayKeyFromMs(day);
            if (!lightSet.has(key)) {
                lightSet.add(key);
                lightDates.push(key);
            }
        }
    }
    lightDates.sort();

    const { cards: list } = normalizeCards(cards);
    interface Slot {
        card: NormalizedCard;
        day: number;
        movable: boolean;
        effectiveDue: number;
    }
    const slots: Slot[] = [];
    const counts: number[] = new Array(horizon).fill(0);
    for (const card of list) {
        const offset = dayOffsetFrom(now, card.dueMs);
        if (offset >= horizon) continue;
        const day = Math.max(0, offset);
        const priority = card.priority.trim().toLowerCase();
        const movable = !card.locked && offset >= 0 && !protectedSet.has(priority) && !protectedSet.has("*");
        slots.push({ card, day, movable, effectiveDue: card.dueMs });
        counts[day] += 1;
    }

    const moves: DueMove[] = [];
    let skipped = 0;
    for (const slot of slots) {
        if (!slot.movable) continue;
        const key = dayKeyFromMs(slot.card.dueMs);
        if (!lightSet.has(key)) continue;
        let target: number | null = null;
        for (let day = slot.day + 1; day < horizon; day++) {
            const dayKey = dayKeyFromMs(addDaysMs(startOfDayMs(now), day));
            if (lightSet.has(dayKey)) continue;
            if (cap > 0 && counts[day] >= cap) continue;
            target = day;
            break;
        }
        if (target === null) {
            skipped += 1;
            continue;
        }
        const toDue = shiftToDay(slot.card.dueMs, addDaysMs(startOfDayMs(now), target));
        counts[slot.day] -= 1;
        counts[target] += 1;
        slot.day = target;
        slot.effectiveDue = toDue;
        moves.push({
            cardID: slot.card.cardID,
            fromDue: slot.card.dueMs,
            toDue,
            fromDate: key,
            toDate: dayKeyFromMs(toDue),
            shiftDays: target - dayOffsetFrom(now, slot.card.dueMs),
            reason: "light",
        });
    }

    const before = buildLoadPreview(cards, { now, horizonDays: horizon, capPerDay: cap || undefined });
    const effectiveDueByCard = new Map<string, number>();
    for (const slot of slots) effectiveDueByCard.set(slot.card.cardID, slot.effectiveDue);
    const after = buildLoadPreview(
        list.map(card => ({
            cardID: card.cardID,
            sourceBlockID: card.sourceBlockID,
            dueMs: effectiveDueByCard.get(card.cardID) ?? card.dueMs,
            priority: card.priority,
            locked: card.locked,
        })),
        { now, horizonDays: horizon, capPerDay: cap || undefined },
    );
    return {
        kind: "light",
        moves: sortMoves(moves),
        before,
        after,
        lightDates,
        reconcile: before.days.map((day, index) => ({ date: day.date, before: day.due, after: after.days[index]?.due ?? 0 })),
        skipped,
        movedCards: moves.length,
    };
}


// ------------- ④ 原生 StudyPolicy（TargetDate / priority）同步 -------------

export interface StudyPolicyDesired {
    /** 原生 priority（"exam" = 备考优先级） */
    priority: string;
    /** 原生 targetDate（毫秒时间戳） */
    targetDate: number;
}

export interface StudyPolicySnapshot {
    priority?: string;
    targetDate?: number;
    revisionID?: string;
}

export interface PolicySyncDecision {
    action: "create" | "update" | "skip";
    /** 幂等签名：priority|targetDate */
    signature: string;
    reason: "unchanged" | "missing" | "changed";
    expectedRevisionID?: string;
}

export function studyPolicySignature(desired: StudyPolicyDesired): string {
    return `${String(desired.priority ?? "").trim()}|${Math.round(Number(desired.targetDate) || 0)}`;
}

/** 读现状 + 目标 → 写不写。/ 幂等关键：值相同则 skip（3.9 内核即使同值也会产生新 revision）。 */
export function studyPolicySyncDecision(
    current: StudyPolicySnapshot | null | undefined,
    desired: StudyPolicyDesired,
): PolicySyncDecision {
    const signature = studyPolicySignature(desired);
    const desiredPriority = String(desired.priority ?? "").trim();
    const desiredTarget = Math.round(Number(desired.targetDate) || 0);
    if (!current) {
        return { action: "create", signature, reason: "missing" };
    }
    const currentPriority = String(current.priority ?? "").trim();
    const currentTarget = Math.round(Number(current.targetDate) || 0);
    const unchanged = currentPriority === desiredPriority && currentTarget === desiredTarget;
    const expectedRevisionID = String(current.revisionID ?? "").trim() || undefined;
    if (unchanged) {
        return { action: "skip", signature, reason: "unchanged", expectedRevisionID };
    }
    return { action: "update", signature, reason: "changed", expectedRevisionID };
}

export interface PolicyWriteGuard {
    /** 该 scope 该签名是否还需要写（已写过 → false，防事件回环反复写内核） */
    shouldWrite(scopeKey: string, signature: string): boolean;
    /** 写成功后调用；失败不要调用，以便允许重试 */
    commit(scopeKey: string, signature: string): void;
    reset(): void;
}

/** 会话级防循环写守卫：同 scope + 同签名只允许成功写一次 */
export function createPolicyWriteGuard(): PolicyWriteGuard {
    const done = new Set<string>();
    const key = (scopeKey: string, signature: string) => `${scopeKey}::${signature}`;
    return {
        shouldWrite(scopeKey, signature) {
            return !done.has(key(scopeKey, signature));
        },
        commit(scopeKey, signature) {
            done.add(key(scopeKey, signature));
        },
        reset() {
            done.clear();
        },
    };
}

// ------------- 工具 -------------

function clampInt(value: number, min: number, max: number): number {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
}
