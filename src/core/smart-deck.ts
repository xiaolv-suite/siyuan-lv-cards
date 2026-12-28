/**
 * R56 智能动态过滤牌组（Smart Dynamic Filtered Decks）领域逻辑（纯函数，无 DOM / IO）。
 *
 * 边界（评审契约 doc#257 P0）：
 * - 规则只是「当前可复习卡片」的筛选条件 + 排序 + 上限；不写卡包、不创建内核 ReviewSet、不改排程；
 * - 所有规则与「基础准入」求交集：active 由内核过滤，这里限定 due≤now、非 editLater、非 suspend/buried、非 paused 优先级；
 *   冲突卡由内核在 startSession/reviewCard 权威排除，预览单独计数；
 * - 规则本身只存现有插件 settings JSON 的可选字段，不引入跨设备新存储格式；
 * - 结果可重复生成：同一规则在不同时间/不同已评状态下自然得到不同集合。
 */

export const SMART_DECK_SCHEMA_VERSION = 1 as const;
export const SMART_DECK_MAX_RULES = 20;
export const SMART_DECK_MAX_CONDITIONS = 8;
export const SMART_DECK_MAX_SCOPE_DECKS = 12;
export const SMART_DECK_MAX_TAGS = 10;
export const SMART_DECK_MIN_LIMIT = 1;
export const SMART_DECK_MAX_LIMIT = 500;
export const SMART_DECK_DEFAULT_LIMIT = 50;
export const SMART_DECK_MAX_OVERDUE_DAYS = 3650;
export const SMART_DECK_MAX_LAPSES = 100;

export const SMART_DECK_REVIEW_STATES = ["new", "learning", "review", "relearning"] as const;
export type SmartDeckReviewState = (typeof SMART_DECK_REVIEW_STATES)[number];

export const SMART_DECK_PRIORITIES = ["exam", "high", "normal", "low", "unset"] as const;
export type SmartDeckPriority = (typeof SMART_DECK_PRIORITIES)[number];

export const SMART_DECK_ORDERS = ["dueAsc", "dueDesc", "random"] as const;
export type SmartDeckOrder = (typeof SMART_DECK_ORDERS)[number];

export type SmartDeckLapsesOp = "gte" | "lte" | "eq";
export type SmartDeckTagMode = "any" | "all" | "none";

export type SmartDeckCondition =
    | { type: "overdueDays"; op: "gte"; value: number }
    | { type: "reviewState"; in: SmartDeckReviewState[] }
    | { type: "lapses"; op: SmartDeckLapsesOp; value: number }
    | { type: "leech"; value: boolean }
    | { type: "tags"; mode: SmartDeckTagMode; tagIDs: string[]; includeChildren?: boolean }
    | { type: "priority"; in: SmartDeckPriority[] };

export interface SmartDeckScope {
    decks: "all" | string[];
    includeChildren?: boolean;
}

export interface SmartDeckRule {
    id: string;
    version: 1;
    name: string;
    scope: SmartDeckScope;
    match: "all";
    conditions: SmartDeckCondition[];
    order: SmartDeckOrder;
    limit: number;
    createdAt: number;
    updatedAt: number;
}

export interface SmartDeckQueryAST {
    version: 1;
    root: Record<string, unknown>;
}

export interface SmartDeckPreview {
    ruleId: string;
    generatedAt: number;
    /** 规则命中总数（用户条件 + 范围，不含基础准入；远端 total，可能大于扫描上限）。 */
    matchedTotal: number;
    /** 基础准入 + 非冲突的当前可复习张数（去重；受扫描上限约束，truncated 为 true 时为下界）。 */
    eligibleCount: number;
    /** 基础准入 + 已冲突的张数（当前到期且命中规则，口径含 due/状态准入，不含未来卡）。 */
    conflictCount: number;
    /** 命中规则但未到期/已暂停/埋藏/editLater 的张数（派生值，下限 0）。 */
    notDueCount: number;
    /** 本场将交给内核的卡片 ID（已按规则排序、截断到 limit；random 在启动时洗牌）。 */
    sessionCardIDs: string[];
    /** 扫描是否触达上限（eligibleCount/conflictCount 仅为下界）。 */
    truncated: boolean;
}

export const SMART_DECK_TEMPLATES = ["lapses", "overdue", "reviewState"] as const;
export type SmartDeckTemplateKind = (typeof SMART_DECK_TEMPLATES)[number];

function asInt(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function cleanStringArray(raw: unknown, max: number): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const value = String(item ?? "").trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push(value.slice(0, 120));
        if (out.length >= max) break;
    }
    return out;
}

export function createSmartDeckId(): string {
    return `sd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeCondition(raw: unknown): SmartDeckCondition | null {
    if (!raw || typeof raw !== "object") return null;
    const c = raw as Record<string, unknown>;
    switch (c.type) {
        case "overdueDays":
            if (c.op !== undefined && c.op !== "gte") return null;
            return {
                type: "overdueDays",
                op: "gte",
                value: clamp(asInt(c.value, 7), 0, SMART_DECK_MAX_OVERDUE_DAYS),
            };
        case "reviewState": {
            const values = cleanStringArray(c.in, SMART_DECK_REVIEW_STATES.length)
                .filter((v): v is SmartDeckReviewState => (SMART_DECK_REVIEW_STATES as readonly string[]).includes(v));
            if (values.length === 0) return null;
            return { type: "reviewState", in: values };
        }
        case "lapses": {
            const op: SmartDeckLapsesOp = c.op === "lte" || c.op === "eq" ? c.op : "gte";
            return {
                type: "lapses",
                op,
                value: clamp(asInt(c.value, 2), 0, SMART_DECK_MAX_LAPSES),
            };
        }
        case "leech":
            return { type: "leech", value: c.value !== false };
        case "tags": {
            const mode: SmartDeckTagMode = c.mode === "all" || c.mode === "none" ? c.mode : "any";
            const tagIDs = cleanStringArray(c.tagIDs, SMART_DECK_MAX_TAGS);
            if (tagIDs.length === 0) return null;
            return {
                type: "tags",
                mode,
                tagIDs,
                ...(c.includeChildren === true ? { includeChildren: true } : {}),
            };
        }
        case "priority": {
            const values = cleanStringArray(c.in, SMART_DECK_PRIORITIES.length)
                .filter((v): v is SmartDeckPriority => (SMART_DECK_PRIORITIES as readonly string[]).includes(v));
            if (values.length === 0) return null;
            return { type: "priority", in: values };
        }
        default:
            return null;
    }
}

export function normalizeSmartDeck(raw: unknown): SmartDeckRule | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const id = String(r.id ?? "").trim().slice(0, 80);
    const name = String(r.name ?? "").trim().slice(0, 40);
    if (!id || !name) return null;
    const rawScope = r.scope && typeof r.scope === "object" ? (r.scope as Record<string, unknown>) : {};
    const deckList = cleanStringArray(rawScope.decks, SMART_DECK_MAX_SCOPE_DECKS);
    const scope: SmartDeckScope = {
        decks: deckList.length > 0 ? deckList : "all",
        ...(rawScope.includeChildren === true ? { includeChildren: true } : {}),
    };
    const rawConditions = Array.isArray(r.conditions) ? r.conditions : [];
    const conditions: SmartDeckCondition[] = [];
    for (const item of rawConditions) {
        const cond = normalizeCondition(item);
        if (!cond) continue;
        conditions.push(cond);
        if (conditions.length >= SMART_DECK_MAX_CONDITIONS) break;
    }
    const order: SmartDeckOrder = (SMART_DECK_ORDERS as readonly string[]).includes(String(r.order))
        ? (r.order as SmartDeckOrder)
        : "dueAsc";
    const createdAt = Math.max(0, asInt(r.createdAt, 0));
    const updatedAt = Math.max(0, asInt(r.updatedAt, createdAt));
    return {
        id,
        version: SMART_DECK_SCHEMA_VERSION,
        name,
        scope,
        match: "all",
        conditions,
        order,
        limit: clamp(asInt(r.limit, SMART_DECK_DEFAULT_LIMIT), SMART_DECK_MIN_LIMIT, SMART_DECK_MAX_LIMIT),
        createdAt,
        updatedAt,
    };
}

/** 宽容归一 settings.smartDecks：非法项丢弃、去重 id、限量最多 20 条；缺省返回空数组。 */
export function normalizeSmartDecks(raw: unknown): SmartDeckRule[] {
    if (!Array.isArray(raw)) return [];
    const out: SmartDeckRule[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const rule = normalizeSmartDeck(item);
        if (!rule || seen.has(rule.id)) continue;
        seen.add(rule.id);
        out.push(rule);
        if (out.length >= SMART_DECK_MAX_RULES) break;
    }
    return out;
}

export function createEmptySmartDeck(now = Date.now(), name = ""): SmartDeckRule {
    return {
        id: createSmartDeckId(),
        version: SMART_DECK_SCHEMA_VERSION,
        name,
        scope: { decks: "all" },
        match: "all",
        conditions: [],
        order: "dueAsc",
        limit: SMART_DECK_DEFAULT_LIMIT,
        createdAt: now,
        updatedAt: now,
    };
}

export function createSmartDeckTemplate(kind: SmartDeckTemplateKind, now = Date.now()): SmartDeckRule {
    const base = createEmptySmartDeck(now);
    if (kind === "lapses") {
        return {
            ...base,
            name: "错题重练",
            conditions: [{ type: "lapses", op: "gte", value: 2 }],
            limit: 30,
        };
    }
    if (kind === "overdue") {
        return {
            ...base,
            name: "逾期总攻",
            conditions: [{ type: "overdueDays", op: "gte", value: 7 }],
            limit: 50,
        };
    }
    return {
        ...base,
        name: "巩固复习",
        conditions: [{ type: "reviewState", in: ["review", "relearning"] }],
        limit: 30,
    };
}

/** 规则是否真正带有筛选条件（指定卡组范围或至少一条条件）。 */
export function smartDeckHasFilter(rule: Pick<SmartDeckRule, "scope" | "conditions">): boolean {
    return (Array.isArray(rule.scope.decks) && rule.scope.decks.length > 0) || rule.conditions.length > 0;
}

/** 保存前校验；返回错误 key（UI 负责翻译）：nameRequired / ruleRequired。 */
export function validateSmartDeckForSave(rule: Pick<SmartDeckRule, "name" | "scope" | "conditions">): Array<"nameRequired" | "ruleRequired"> {
    const errors: Array<"nameRequired" | "ruleRequired"> = [];
    if (!String(rule.name ?? "").trim()) errors.push("nameRequired");
    if (!smartDeckHasFilter(rule)) errors.push("ruleRequired");
    return errors;
}

function predicate(field: string, comparator: string, value?: unknown): Record<string, unknown> {
    return value === undefined
        ? { operator: "predicate", field, comparator }
        : { operator: "predicate", field, comparator, value };
}

function andAll(children: Array<Record<string, unknown>>): Record<string, unknown> {
    if (children.length === 0) return { operator: "matchAll" };
    if (children.length === 1) return children[0];
    return { operator: "and", children };
}

function orAny(children: Array<Record<string, unknown>>): Record<string, unknown> {
    if (children.length === 0) return { operator: "matchAll" };
    if (children.length === 1) return children[0];
    return { operator: "or", children };
}

function compileCondition(cond: SmartDeckCondition, now: number): Record<string, unknown> | null {
    switch (cond.type) {
        case "overdueDays": {
            const days = clamp(asInt(cond.value, 0), 0, SMART_DECK_MAX_OVERDUE_DAYS);
            const cutoff = now - days * 86_400_000;
            return predicate("due", "lessOrEqual", cutoff);
        }
        case "reviewState":
            return cond.in.length > 0 ? predicate("reviewState", "in", [...cond.in]) : null;
        case "lapses": {
            const comparator = cond.op === "lte" ? "lessOrEqual" : cond.op === "eq" ? "equal" : "greaterOrEqual";
            return predicate("lapses", comparator, clamp(asInt(cond.value, 0), 0, SMART_DECK_MAX_LAPSES));
        }
        case "leech":
            return predicate("leech", "equal", cond.value !== false);
        case "tags": {
            if (cond.tagIDs.length === 0) return null;
            const comparator = cond.includeChildren ? "descendantOf" : "equal";
            const preds = cond.tagIDs.map((tagID) => predicate("tagID", comparator, tagID));
            if (cond.mode === "all") return andAll(preds);
            if (cond.mode === "none") return { operator: "not", children: [orAny(preds)] };
            return orAny(preds);
        }
        case "priority":
            return cond.in.length > 0 ? predicate("priority", "in", [...cond.in]) : null;
        default:
            return null;
    }
}

/**
 * 基础准入谓词（与内核 normal 会话/评分资格同口径）：
 * due ≤ now、非 editLater、非 suspended、非 buried、非 paused 优先级。
 * 冲突（hasUnresolvedConflict）不在此过滤，由内核权威排除并在预览单独计数。
 */
function baseEligibilityPredicates(now: number): Array<Record<string, unknown>> {
    return [
        predicate("due", "lessOrEqual", now),
        predicate("editLater", "equal", false),
        predicate("suspended", "equal", false),
        predicate("buried", "equal", false),
        predicate("priority", "notEqual", "paused"),
    ];
}

/** 编译规则（用户条件 + 可选基础准入）为内核 QueryAST v1；范围/卡组由调用方处理。 */
export function compileSmartDeckQuery(
    rule: Pick<SmartDeckRule, "conditions">,
    now: number,
    options: { baseEligibility?: boolean } = {},
): SmartDeckQueryAST {
    const children: Array<Record<string, unknown>> = [];
    if (options.baseEligibility !== false) {
        children.push(...baseEligibilityPredicates(now));
    }
    for (const cond of rule.conditions) {
        const compiled = compileCondition(cond, now);
        if (compiled) children.push(compiled);
    }
    return { version: 1, root: andAll(children) };
}

/** 仅用户条件的查询（用于统计「规则命中 M 张」，含未到期/已暂停等）。 */
export function compileSmartDeckUserQuery(rule: Pick<SmartDeckRule, "conditions">): SmartDeckQueryAST {
    const children: Array<Record<string, unknown>> = [];
    for (const cond of rule.conditions) {
        const compiled = compileCondition(cond, 0);
        if (compiled) children.push(compiled);
    }
    return { version: 1, root: andAll(children) };
}

/** 指定卡组范围展开（含子卡组）：无父映射时返回原卡组 ID；all 返回空数组。 */
export function expandSmartDeckDeckIDs(
    scope: SmartDeckScope,
    parentMap: Record<string, string> | null | undefined,
): string[] {
    if (scope.decks === "all" || !Array.isArray(scope.decks) || scope.decks.length === 0) return [];
    const roots = [...new Set(scope.decks.map((id) => String(id || "").trim()).filter(Boolean))];
    if (scope.includeChildren !== true || !parentMap || typeof parentMap !== "object") return roots;
    const childrenOf = new Map<string, string[]>();
    for (const [child, parent] of Object.entries(parentMap)) {
        if (!child || !parent) continue;
        const list = childrenOf.get(parent);
        if (list) list.push(child);
        else childrenOf.set(parent, [child]);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (id: string, depth: number) => {
        if (!id || depth > 12 || seen.has(id)) return;
        seen.add(id);
        out.push(id);
        for (const child of childrenOf.get(id) ?? []) walk(child, depth + 1);
    };
    for (const root of roots) walk(root, 0);
    return out.slice(0, 64);
}

/** 确定性洗牌（random 排序）；同 seed 同结果，便于测试。 */
export function shuffleSmartDeckIDs(ids: readonly string[], seed: string): string[] {
    const list = [...ids];
    let state = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        state ^= seed.charCodeAt(i);
        state = Math.imul(state, 16777619) >>> 0;
    }
    const next = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x1_0000_0000;
    };
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

/** 预览项的最小形态（供适配层与单测共用）。 */
export interface SmartDeckPreviewCard {
    cardID: string;
    due: number;
    conflict: boolean;
}

/**
 * 从扫描到的候选卡计算预览拆分与有序会话 cardIDs：
 * - baseEligible 集合已由查询保证 due/暂停等准入；这里只按 conflict 拆分；
 * - 按 due 升序（最逾期优先）或降序排序，截断到 limit；random 保持候选顺序由启动时洗牌。
 */
export function buildSmartDeckPreview(params: {
    rule: Pick<SmartDeckRule, "id" | "conditions" | "order" | "limit">;
    now: number;
    matchedTotal: number;
    candidates: readonly SmartDeckPreviewCard[];
    baseTotal?: number;
    truncated?: boolean;
}): SmartDeckPreview {
    const { rule, now, matchedTotal, candidates } = params;
    const deduped = new Map<string, SmartDeckPreviewCard>();
    for (const item of candidates) {
        if (!item?.cardID || deduped.has(item.cardID)) continue;
        deduped.set(item.cardID, item);
    }
    const all = [...deduped.values()];
    const conflictCount = all.filter((item) => item.conflict).length;
    const eligible = all.filter((item) => !item.conflict);
    const dir = rule.order === "dueDesc" ? -1 : 1;
    eligible.sort((a, b) => (a.due - b.due) * dir || a.cardID.localeCompare(b.cardID));
    const limit = clamp(asInt(rule.limit, SMART_DECK_DEFAULT_LIMIT), SMART_DECK_MIN_LIMIT, SMART_DECK_MAX_LIMIT);
    const baseCount = Math.max(all.length, Number.isFinite(Number(params.baseTotal)) ? Number(params.baseTotal) : all.length);
    return {
        ruleId: rule.id,
        generatedAt: now,
        matchedTotal: Math.max(0, Math.trunc(Number(matchedTotal) || 0)),
        eligibleCount: eligible.length,
        conflictCount,
        notDueCount: Math.max(0, Math.trunc(Number(matchedTotal) || 0) - baseCount),
        sessionCardIDs: eligible.slice(0, limit).map((item) => item.cardID),
        truncated: params.truncated === true,
    };
}
