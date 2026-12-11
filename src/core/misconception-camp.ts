/**
 * WO-12 ③ 持久错题训练营（纯逻辑 + 注入存储，node 可单测）。
 *
 * 与「误解簇地图」的分工：误解簇是**当前会话内**的错误原因聚类视图；训练营是**跨会话**
 * 的错题台账——按卡/错误类型/次数落盘，支持筛选、分批训练、移出，第二天打开还在。
 *
 * 存储边界（硬性）：
 *  - 只写自己的独立键 `lv-misconception-camp-v1`（localStorage/插件存储由调用方注入），
 *    **绝不**碰 revlog、FSRS 调度字段、块属性或用户 Markdown；
 *  - 台账里没有任何 due/stability/difficulty 字段：训练营只是「挑卡清单」，
 *    复习结果仍由 3.9 内核写自己的 revlog，互不干扰（ADR-3 铁律）；
 *  - 解析容错：坏条目逐条剔除、版本不符丢弃、JSON 损坏回退空台账，绝不因一条脏数据让训练营消失。
 *
 * 数据形状：
 *  - `CampEntry`：一张卡的累计错题记录（次数、各错误类型计数、首次/最近发生时间、标题、所属簇）；
 *  - `buildCampFromClusters`：从误解簇补齐台账（保留已有累计次数，只增不减）；
 *  - `planCampTrainingBatches`：把筛选结果切成可独立复习的小批（默认每批 10 张），
 *    排序稳定（次数优先/最近优先/固定顺序），保证「重开训练营还是同一批」。
 */

import type { ErrorReason } from "./error-reasons";
import { ERROR_REASONS, normalizeErrorReason } from "./error-reasons";
import type { MisconceptionCluster } from "./misconception-cluster";

/** 独立存储键：与 revlog / FSRS / 设置项完全隔离 */
export const CAMP_STORAGE_KEY = "lv-misconception-camp-v1";
export const CAMP_VERSION = 1;
/** 训练营最多保留多少张错题卡（超出按最近发生时间淘汰，防无限膨胀） */
export const CAMP_MAX_ENTRIES = 500;
/** 单批训练默认张数 */
export const CAMP_DEFAULT_BATCH_SIZE = 10;

export interface CampEntry {
    cardID: string;
    /** 卡片题干/摘要（可选，仅用于列表展示，不参与判分） */
    title?: string;
    /** 累计错题次数（跨会话累加） */
    totalCount: number;
    /** 各错误类型累计次数 */
    reasons: Partial<Record<ErrorReason, number>>;
    /** 首次进入训练营的时间（毫秒） */
    firstSeenAt: number;
    /** 最近一次错题时间（毫秒） */
    lastSeenAt: number;
    /** 最近一次错题的本地日期 YYYY-MM-DD（便于跨天/跨会话筛选） */
    lastDate: string;
    /** 归属的误解簇 id 列表（稳定排序） */
    clusterIDs?: string[];
    /** 手动移出标记：移出后不再进训练营，直到再次答错 */
    removedAt?: number;
}

export interface CampState {
    version: typeof CAMP_VERSION;
    updatedAt: number;
    entries: CampEntry[];
}

export class CampStorageError extends Error {
    constructor(message: string, issues: string[] = []) {
        super(issues.length > 0 ? `${message}: ${issues.join("；")}` : message);
        this.name = "CampStorageError";
    }
}

/** 训练营持久化端口（浏览器 localStorage 或插件存储均可注入；单测用内存假实现） */
export interface CampStore {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem?: (key: string) => void;
}

// ---------------------------------------------------------------------------
// 台账归一化与编解码
// ---------------------------------------------------------------------------

export function emptyCamp(now: number = 0): CampState {
    return { version: CAMP_VERSION, updatedAt: Math.max(0, Math.floor(Number(now) || 0)), entries: [] };
}

/** 本地日期 YYYY-MM-DD（与 revlog 的 localDate 同口径，但本模块不 import 它，保持零依赖） */
export function campLocalDate(ts: number): string {
    const d = new Date(Number(ts) || 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function normalizeReasons(raw: unknown): Partial<Record<ErrorReason, number>> {
    const out: Partial<Record<ErrorReason, number>> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const reason of ERROR_REASONS) {
        const value = Math.floor(Number((raw as Record<string, unknown>)[reason]));
        if (Number.isFinite(value) && value > 0) out[reason] = value;
    }
    return out;
}

function reasonTotal(reasons: Partial<Record<ErrorReason, number>>): number {
    return Object.values(reasons).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

function normalizeEntry(raw: unknown): CampEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const value = raw as Record<string, unknown>;
    const cardID = String(value.cardID ?? "").trim();
    if (!cardID) return null;
    const reasons = normalizeReasons(value.reasons);
    const total = Math.max(0, Math.floor(Number(value.totalCount)) || 0, reasonTotal(reasons));
    const lastSeenAt = Number(value.lastSeenAt);
    const firstSeenAt = Number(value.firstSeenAt);
    const safeLast = Number.isFinite(lastSeenAt) && lastSeenAt > 0 ? Math.floor(lastSeenAt) : 0;
    const safeFirst = Number.isFinite(firstSeenAt) && firstSeenAt > 0 ? Math.floor(firstSeenAt) : safeLast;
    const title = typeof value.title === "string" && value.title.trim() ? value.title.trim().slice(0, 200) : undefined;
    const lastDate = typeof value.lastDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.lastDate)
        ? value.lastDate
        : safeLast > 0 ? campLocalDate(safeLast) : "";
    const clusterIDs = Array.isArray(value.clusterIDs)
        ? [...new Set(value.clusterIDs.map((id) => String(id ?? "").trim()).filter(Boolean))].sort()
        : undefined;
    const removedAt = Number(value.removedAt);
    return {
        cardID,
        ...(title ? { title } : {}),
        totalCount: total,
        reasons,
        firstSeenAt: safeFirst,
        lastSeenAt: safeLast,
        lastDate,
        ...(clusterIDs && clusterIDs.length > 0 ? { clusterIDs } : {}),
        ...(Number.isFinite(removedAt) && removedAt > 0 ? { removedAt: Math.floor(removedAt) } : {}),
    };
}

/** 去重（同卡只留一条，次数取大、时间取新）+ 按最近发生时间淘汰到上限 */
export function normalizeCampEntries(entries: readonly CampEntry[]): CampEntry[] {
    const byCard = new Map<string, CampEntry>();
    for (const entry of entries ?? []) {
        const next = normalizeEntry(entry);
        if (!next) continue;
        const prev = byCard.get(next.cardID);
        if (!prev) {
            byCard.set(next.cardID, next);
            continue;
        }
        const reasons = { ...prev.reasons };
        for (const [reason, count] of Object.entries(next.reasons) as Array<[ErrorReason, number]>) {
            reasons[reason] = Math.max(reasons[reason] ?? 0, count);
        }
        byCard.set(next.cardID, {
            ...prev,
            ...(next.title ? { title: next.title } : {}),
            totalCount: Math.max(prev.totalCount, next.totalCount, reasonTotal(reasons)),
            reasons,
            firstSeenAt: Math.min(prev.firstSeenAt || next.firstSeenAt, next.firstSeenAt || prev.firstSeenAt) || 0,
            lastSeenAt: Math.max(prev.lastSeenAt, next.lastSeenAt),
            lastDate: [prev.lastDate, next.lastDate].filter(Boolean).sort().pop() ?? "",
            clusterIDs: [...new Set([...(prev.clusterIDs ?? []), ...(next.clusterIDs ?? [])])].sort(),
            ...(prev.removedAt || next.removedAt ? { removedAt: Math.max(prev.removedAt ?? 0, next.removedAt ?? 0) } : {}),
        });
    }
    const list = [...byCard.values()].sort((a, b) => {
        if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
        if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
        return a.cardID.localeCompare(b.cardID);
    });
    return list.slice(0, CAMP_MAX_ENTRIES);
}

export function serializeCamp(state: CampState): string {
    return JSON.stringify({
        version: CAMP_VERSION,
        updatedAt: Math.max(0, Math.floor(Number(state?.updatedAt) || 0)),
        entries: normalizeCampEntries(state?.entries ?? []),
    });
}

/** 容错解析：坏 JSON / 版本不符 / 坏条目都不会让训练营整体丢失 */
export function parseCamp(raw: unknown): CampState {
    let payload: unknown = raw;
    if (typeof raw === "string") {
        if (!raw.trim()) return emptyCamp();
        try {
            payload = JSON.parse(raw);
        } catch {
            return emptyCamp();
        }
    }
    if (!payload || typeof payload !== "object") return emptyCamp();
    const value = payload as Record<string, unknown>;
    if (Number(value.version) !== CAMP_VERSION) return emptyCamp();
    const entries = Array.isArray(value.entries) ? value.entries : [];
    const updatedAt = Number(value.updatedAt);
    return {
        version: CAMP_VERSION,
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0,
        entries: normalizeCampEntries(entries as CampEntry[]),
    };
}

// ---------------------------------------------------------------------------
// 台账写入
// ---------------------------------------------------------------------------

export interface CampRecordInput {
    cardID: string;
    title?: string;
    reason?: ErrorReason | string | null;
    /** 发生时间（毫秒）；缺省用 now */
    at?: number;
    /** 覆盖累计次数（导入/同步时用）；缺省按 +1 递增 */
    totalCount?: number;
    clusterIDs?: string[];
}

/**
 * 记录一次错题（跨会话累加）。同一张卡再次答错会解除「已移出」标记并把次数 +1。
 */
export function recordCampError(state: CampState, input: CampRecordInput, now: number = Date.now()): CampState {
    const cardID = String(input?.cardID ?? "").trim();
    if (!cardID) return normalizeCampState(state);
    const at = Number.isFinite(Number(input?.at)) && Number(input?.at) > 0 ? Math.floor(Number(input?.at)) : Math.floor(Number(now) || 0);
    const reason = normalizeErrorReason(input?.reason ?? null);
    const current = normalizeCampState(state);
    const existing = current.entries.find((entry) => entry.cardID === cardID);
    const reasons = { ...(existing?.reasons ?? {}) };
    if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
    const explicitTotal = Math.floor(Number(input?.totalCount));
    const totalCount = Number.isFinite(explicitTotal) && explicitTotal > 0
        ? Math.max(explicitTotal, reasonTotal(reasons))
        : Math.max((existing?.totalCount ?? 0) + 1, reasonTotal(reasons));
    const next: CampEntry = {
        cardID,
        ...(input?.title?.trim() || existing?.title ? { title: (input?.title?.trim() || existing?.title || "").slice(0, 200) } : {}),
        totalCount,
        reasons,
        firstSeenAt: existing?.firstSeenAt || at,
        lastSeenAt: Math.max(existing?.lastSeenAt ?? 0, at),
        lastDate: campLocalDate(Math.max(existing?.lastSeenAt ?? 0, at)),
        ...(existing?.clusterIDs || input?.clusterIDs
            ? { clusterIDs: [...new Set([...(existing?.clusterIDs ?? []), ...(input?.clusterIDs ?? [])])].sort() }
            : {}),
    };
    const rest = current.entries.filter((entry) => entry.cardID !== cardID);
    return normalizeCampState({ version: CAMP_VERSION, updatedAt: at, entries: [next, ...rest] });
}

function normalizeCampState(state: CampState | null | undefined): CampState {
    return {
        version: CAMP_VERSION,
        updatedAt: Math.max(0, Math.floor(Number(state?.updatedAt) || 0)),
        entries: normalizeCampEntries(state?.entries ?? []),
    };
}

/** 手动移出（打标记，不删历史：再答错会重新进入训练营） */
export function removeCampEntries(state: CampState, cardIDs: readonly string[], now: number = Date.now()): CampState {
    const targets = new Set((cardIDs ?? []).map((id) => String(id ?? "").trim()).filter(Boolean));
    if (targets.size === 0) return normalizeCampState(state);
    const at = Math.floor(Number(now) || 0);
    const entries = normalizeCampState(state).entries.map((entry) =>
        targets.has(entry.cardID) ? { ...entry, removedAt: at } : entry,
    );
    return normalizeCampState({ version: CAMP_VERSION, updatedAt: at, entries });
}

/** 彻底删除（用户要求清空某几张卡的台账） */
export function deleteCampEntries(state: CampState, cardIDs: readonly string[], now: number = Date.now()): CampState {
    const targets = new Set((cardIDs ?? []).map((id) => String(id ?? "").trim()).filter(Boolean));
    const entries = normalizeCampState(state).entries.filter((entry) => !targets.has(entry.cardID));
    return normalizeCampState({ version: CAMP_VERSION, updatedAt: Math.floor(Number(now) || 0), entries });
}

/**
 * 从误解簇合并进台账：已有条目保留累计次数，只把簇里的新增次数/标题/归属补进去。
 * 用于「维护页/误解面板打开时把当前簇同步成跨会话台账」。
 */
export function buildCampFromClusters(
    clusters: readonly MisconceptionCluster[],
    previous: CampState | null | undefined,
    now: number = Date.now(),
): CampState {
    let state = normalizeCampState(previous);
    const at = Math.floor(Number(now) || 0);
    for (const cluster of clusters ?? []) {
        const occurrences = Math.max(1, Math.floor(Number(cluster?.totalOccurrences) || 0));
        const cardIDs = (cluster?.affectedCardIDs ?? []).map((id) => String(id ?? "").trim()).filter(Boolean);
        if (cardIDs.length === 0) continue;
        const perCard = Math.max(1, Math.ceil(occurrences / cardIDs.length));
        cardIDs.forEach((cardID, index) => {
            const title = cluster?.cardTitles?.[index];
            const existing = state.entries.find((entry) => entry.cardID === cardID);
            const nextCount = Math.max(existing?.totalCount ?? 0, perCard);
            state = recordCampError(state, {
                cardID,
                title,
                reason: cluster?.primaryReason,
                at,
                totalCount: nextCount,
                clusterIDs: [String(cluster?.id ?? "")].filter(Boolean),
            }, at);
        });
    }
    return state;
}

// ---------------------------------------------------------------------------
// 筛选与分批
// ---------------------------------------------------------------------------

export interface CampFilter {
    /** 只看这些错误类型（空 = 全部） */
    reasons?: readonly ErrorReason[];
    /** 累计错题次数下限（默认 1） */
    minCount?: number;
    /** 只看最近 N 天（按 lastSeenAt） */
    sinceDays?: number;
    /** 最近发生时间下限（毫秒，优先于 sinceDays） */
    sinceMs?: number;
    /** 标题/卡 ID 模糊搜索（大小写不敏感） */
    query?: string;
    /** 指定卡片集合（用于「只练这一批」） */
    cardIDs?: readonly string[];
    /** 是否包含已手动移出的卡（默认 false） */
    includeRemoved?: boolean;
}

export function filterCamp(state: CampState, filter: CampFilter = {}, now: number = Date.now()): CampEntry[] {
    const minCount = Math.max(1, Math.floor(Number(filter.minCount) || 1));
    const sinceMs = Number.isFinite(Number(filter.sinceMs)) && Number(filter.sinceMs) > 0
        ? Math.floor(Number(filter.sinceMs))
        : Number(filter.sinceDays) > 0
            ? Math.floor(Number(now) || 0) - Math.floor(Number(filter.sinceDays)) * 86400000
            : 0;
    const reasons = (filter.reasons ?? []).map((r) => normalizeErrorReason(r)).filter((r): r is ErrorReason => Boolean(r));
    const ids = filter.cardIDs ? new Set(filter.cardIDs.map((id) => String(id ?? "").trim()).filter(Boolean)) : null;
    const query = String(filter.query ?? "").trim().toLowerCase();
    return normalizeCampState(state).entries.filter((entry) => {
        if (!filter.includeRemoved && entry.removedAt) return false;
        if (entry.totalCount < minCount) return false;
        if (ids && !ids.has(entry.cardID)) return false;
        if (sinceMs > 0 && entry.lastSeenAt < sinceMs) return false;
        if (reasons.length > 0 && !reasons.some((reason) => (entry.reasons[reason] ?? 0) > 0)) return false;
        if (query) {
            const haystack = `${entry.title ?? ""} ${entry.cardID}`.toLowerCase();
            if (!haystack.includes(query)) return false;
        }
        return true;
    });
}

export type CampOrder = "count-desc" | "recent-desc" | "stable";

export interface CampBatchOptions {
    batchSize?: number;
    order?: CampOrder;
}

/**
 * 切成可独立复习的小批：同一输入 → 同一分批（稳定），便于「今天练第 2 批」。
 * 返回的是 `CampEntry[][]`，UI 只把每批的 cardID 交给原生复习。
 */
export function planCampTrainingBatches(entries: readonly CampEntry[], options: CampBatchOptions = {}): CampEntry[][] {
    const size = Math.max(1, Math.min(100, Math.floor(Number(options.batchSize) || CAMP_DEFAULT_BATCH_SIZE)));
    const order: CampOrder = options.order ?? "count-desc";
    const sorted = [...(entries ?? [])].sort((a, b) => {
        if (order === "recent-desc" && a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
        if (order !== "stable" && a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
        if (order !== "stable" && a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
        return a.cardID.localeCompare(b.cardID);
    });
    const batches: CampEntry[][] = [];
    for (let i = 0; i < sorted.length; i += size) batches.push(sorted.slice(i, i + size));
    return batches;
}

export interface CampStats {
    cards: number;
    totalErrors: number;
    removed: number;
    reasons: Record<ErrorReason, number>;
    lastSeenAt: number;
}

export function campStats(state: CampState): CampStats {
    const reasons = Object.fromEntries(ERROR_REASONS.map((r) => [r, 0])) as Record<ErrorReason, number>;
    let totalErrors = 0;
    let removed = 0;
    let lastSeenAt = 0;
    for (const entry of normalizeCampState(state).entries) {
        totalErrors += entry.totalCount;
        lastSeenAt = Math.max(lastSeenAt, entry.lastSeenAt);
        if (entry.removedAt) removed += 1;
        for (const reason of ERROR_REASONS) reasons[reason] += entry.reasons[reason] ?? 0;
    }
    return {
        cards: normalizeCampState(state).entries.length,
        totalErrors,
        removed,
        reasons,
        lastSeenAt,
    };
}

// ---------------------------------------------------------------------------
// 会话持久化（注入存储；与 revlog/FSRS 完全隔离）
// ---------------------------------------------------------------------------

export interface CampLoadResult {
    state: CampState;
    /** 是否命中已存台账（首次打开为 false） */
    persisted: boolean;
    issues: string[];
}

export async function loadCamp(store: CampStore, now: number = Date.now()): Promise<CampLoadResult> {
    if (!store || typeof store.getItem !== "function") {
        throw new CampStorageError("训练营存储不可用", ["需要注入 getItem/setItem"]);
    }
    const raw = store.getItem(CAMP_STORAGE_KEY);
    if (raw === null || raw === undefined) return { state: emptyCamp(now), persisted: false, issues: [] };
    const issues: string[] = [];
    let parsed: unknown = raw;
    try {
        parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
        issues.push("训练营台账 JSON 损坏，已回退为空台账（原数据未被覆盖）");
        return { state: emptyCamp(now), persisted: false, issues };
    }
    if (!parsed || typeof parsed !== "object" || Number((parsed as Record<string, unknown>).version) !== CAMP_VERSION) {
        issues.push("训练营台账版本不符，已回退为空台账");
        return { state: emptyCamp(now), persisted: false, issues };
    }
    const before = Array.isArray((parsed as Record<string, unknown>).entries)
        ? ((parsed as Record<string, unknown>).entries as unknown[]).length
        : 0;
    const state = parseCamp(parsed);
    const dropped = before - state.entries.length;
    if (dropped > 0) issues.push(`已剔除 ${dropped} 条损坏或不完整的错题记录`);
    return { state, persisted: true, issues };
}

export async function saveCamp(store: CampStore, state: CampState): Promise<CampState> {
    if (!store || typeof store.setItem !== "function") {
        throw new CampStorageError("训练营存储不可用", ["需要注入 getItem/setItem"]);
    }
    const normalized = normalizeCampState(state);
    store.setItem(CAMP_STORAGE_KEY, serializeCamp(normalized));
    return normalized;
}

/** 浏览器 localStorage 适配（不可用时返回 null，调用方据此显示「本机不持久化」） */
export function createLocalStorageCampStore(storage?: Storage | null): CampStore | null {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target || typeof target.getItem !== "function" || typeof target.setItem !== "function") return null;
    return {
        getItem: (key) => target.getItem(key),
        setItem: (key, value) => target.setItem(key, value),
        removeItem: (key) => target.removeItem(key),
    };
}
