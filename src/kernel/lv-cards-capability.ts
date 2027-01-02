/**
 * 小驴闪卡 MCP POC：内核插件 Agent capability `lv_cards`。
 *
 * 运行在思源 3.9+ 内核 goja 沙箱（无 DOM / localStorage / Node 内置模块）：
 * - 只读 actions：stats / due_summary / list_decks / search_cards / daily_task_markdown
 * - 写 actions：create_card / rollback_create_card（默认关闭，需用户在闪卡设置中显式开启）
 * - 统一信封：{ ok, action, data?, error?, code?, details?, dryRun? }
 * - create_card 必须 dryRun:true 预览拿 confirmToken，再 dryRun:false + confirmToken 才落盘；
 *   写前将快照写入 petal storage `mcp-write-backups.json` 并验证，写后回读，可用 rollbackToken 回滚。
 * - 写安全 v2：复用前端纯 core 校验（入组答案门禁、结构化题型/选项 2–10 归一化、重复/近似重复检查、
 *   模板/双向多卡序列化），content 路径严格限制目标笔记本；写/回滚成功后经 siyuan.rpc.broadcast 通知前端刷新。
 * - 不执行任意 SQL / 文件 / 脚本；所有思源 API 均为固定只读或受控白名单端点。
 *
 * 本文件零 DOM 依赖，便于单测直接注入 mock KernelApi，也便于随 `kernel.js` 打包。
 */

import { validateCardEntry } from "../core/card-entry-gate";
import { findCandidateDuplicates, type DuplicateExistingCard, type DuplicateMatch } from "../core/card-duplicate-check";
import {
    ATTR_QA_SUBTYPES,
    CARD_TEMPLATES,
    buildCardTemplateDraft,
    type CardTemplateDraft,
} from "../core/card-template";
import {
    buildMcpCardsChangedNotice,
    MCP_CARDS_CHANGED_EVENT,
    type McpCardsChangedNotice,
} from "../core/mcp-card-sync";
import type { StructuredExamType } from "../core/structured-exam-card";
import { trimBoundedLogEntries } from "../libs/core/lv-bounded-log";
import {
    McpToolError,
    createKernelMcpRuntime,
    redactSensitiveText,
    registerKernelMcpCapability,
    unregisterKernelMcpCapability,
    type McpActionContext,
    type McpCapabilityDefinition,
    type McpRollbackRecord,
    type McpSchema,
} from "../libs/lv-kernel-mcp";

export interface LvKernelStorageData {
    text(): Promise<string>;
    json?(): Promise<any>;
}

export interface LvKernelStorage {
    get(path: string): Promise<LvKernelStorageData>;
    put(path: string, content: string): Promise<void>;
}

export interface LvKernelFetchResponse {
    status?: number;
    ok?: boolean;
    text(): Promise<string>;
}

export interface LvKernelClient {
    fetch(path: string, init?: Record<string, unknown>): Promise<LvKernelFetchResponse>;
}

export interface LvKernelAgent {
    registerCapability(name: string, config: Record<string, unknown>, handler: (args: Record<string, any>) => Promise<any>): Promise<any> | any;
    unregisterCapability?(name: string): Promise<void> | void;
}

export interface LvKernelLogger {
    info?(...args: unknown[]): any;
    warn?(...args: unknown[]): any;
    error?(...args: unknown[]): any;
}

export interface LvCardsKernelApi {
    plugin?: { name?: string };
    agent?: LvKernelAgent;
    storage?: LvKernelStorage;
    client?: LvKernelClient;
    rpc?: Record<string, any>;
    logger?: LvKernelLogger;
}

export const LV_CARDS_CAPABILITY_NAME = "lv_cards";
export const LV_CARDS_BACKUP_FILE = "mcp-write-backups.json";
export const LV_CARDS_SETTINGS_FILE = "settings.json";
export const LV_CARDS_REVLOG_FILE = "revlog.json";
export const LV_CARDS_SESSION_RESULTS_FILE = "session-results.json";
export const LV_CARDS_CONFIRM_TTL_MS = 5 * 60 * 1000;

export const LV_CARDS_READ_ACTIONS = [
    "stats",
    "due_summary",
    "list_decks",
    "search_cards",
    "daily_task_markdown",
    "query_cards",
    "session_result",
] as const;

export const LV_CARDS_WRITE_ACTIONS = [
    "create_card",
    "rollback_create_card",
] as const;

export const LV_CARDS_ACTIONS = [
    ...LV_CARDS_READ_ACTIONS,
    ...LV_CARDS_WRITE_ACTIONS,
] as const;

export type LvCardsAction = (typeof LV_CARDS_ACTIONS)[number];

const WRITE_TEMPLATE_ARGS = [
    "template",
    "notebookId",
    "back",
    "examType",
    "options",
    "answerKeys",
    "judgeAnswer",
    "analysis",
    "attrSubtype",
    "hint",
] as const;

const MAX_DUPLICATE_SCAN_CARDS = 500;

export const LV_CARDS_ACTION_EFFECTS: Record<string, { localRead?: boolean; localWrite?: boolean }> = {
    stats: { localRead: true },
    due_summary: { localRead: true },
    list_decks: { localRead: true },
    search_cards: { localRead: true },
    daily_task_markdown: { localRead: true },
    query_cards: { localRead: true },
    session_result: { localRead: true },
    create_card: { localRead: true, localWrite: true },
    rollback_create_card: { localRead: true, localWrite: true },
};


export class LvKernelError extends McpToolError {
    public readonly details?: Record<string, unknown>;

    constructor(code: string, message: string, details?: Record<string, unknown>) {
        super(code, message);
        this.name = "LvKernelError";
        this.details = details;
    }
}

interface WriteBackupEntry {
    id: string;
    action: "create_card";
    createdAt: number;
    completedAt?: number;
    rolledBackAt?: number;
    status: "pending" | "done" | "failed" | "rolledBack";
    template?: string;
    sourceBlockId?: string;
    createdDocID?: string;
    createdBlockID?: string;
    createdBlockIDs?: string[];
    notebookID?: string;
    deckID: string;
    deckName: string;
    beforeAttrs: Record<string, string | null>;
    sourceIDs: string[];
    cardIDs: string[];
    readback?: Record<string, unknown>;
    rollbackResult?: Record<string, unknown>;
    error?: string;
}

function isRecord(value: unknown): value is Record<string, any> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown, maxLength = 256): string {
    if (typeof value !== "string") return "";
    return value.trim().slice(0, maxLength);
}

function toFiniteNonNegative(value: unknown): number | undefined {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function toPositiveInt(value: unknown, fallback: number): number {
    const num = Number(value);
    return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback;
}

function safeErrorMessage(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error ?? "Unknown error");
    return raw.replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * kernel 侧只做一次 client.fetch 转发，不再自设超时：
 * 内核 goja 沙箱没有 setTimeout / clearTimeout / AbortController 等宿主定时器与 DOM API，
 * 只用 client.fetch(path, init) 本身；请求超时由宿主调用方（MCP / agent 调用超时）兜底，
 * app 侧的 fetch 超时（lv-http / CARDS_SECRET_FETCH_TIMEOUT_MS 等）保持不变。
 */
async function kernelPost(api: LvCardsKernelApi, path: string, payload: Record<string, unknown> = {}): Promise<any> {
    if (!api.client || typeof api.client.fetch !== "function") {
        throw new LvKernelError("kernel_client_unavailable", "siyuan.client.fetch is unavailable in this kernel");
    }
    const res = await api.client.fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload ?? {}),
    });
    const status = Number(res?.status ?? 0);
    let text: string;
    try {
        text = await res.text();
    } catch {
        text = "";
    }
    let parsed: any = null;
    if (text) {
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new LvKernelError("invalid_kernel_response", `Kernel returned invalid JSON for ${path}`);
        }
    }
    if (status && (status < 200 || status >= 300)) {
        throw new LvKernelError("kernel_http_error", `Kernel HTTP ${status} for ${path}`);
    }
    if (parsed && typeof parsed === "object" && typeof parsed.code === "number") {
        if (parsed.code !== 0) {
            const msg = String(parsed.msg ?? `Kernel rejected ${path}`).replace(/\s+/g, " ").trim().slice(0, 200);
            throw new LvKernelError("kernel_api_error", msg || `Kernel rejected ${path}`);
        }
        return parsed.data;
    }
    return parsed;
}

async function readStorageJson(api: LvCardsKernelApi, path: string): Promise<any> {
    if (!api.storage || typeof api.storage.get !== "function") return null;
    try {
        const data = await api.storage.get(path);
        if (!data) return null;
        if (typeof data.text === "function") {
            const text = await data.text();
            if (!text || !text.trim()) return null;
            return JSON.parse(text);
        }
        if (typeof data.json === "function") {
            return await data.json();
        }
        return null;
    } catch {
        return null;
    }
}

async function writeStorageJson(api: LvCardsKernelApi, path: string, value: unknown): Promise<void> {
    if (!api.storage || typeof api.storage.put !== "function") {
        throw new LvKernelError("storage_unavailable", "siyuan.storage.put is unavailable in this kernel");
    }
    await api.storage.put(path, JSON.stringify(value));
}

async function readSettings(api: LvCardsKernelApi): Promise<Record<string, any>> {
    const raw = await readStorageJson(api, LV_CARDS_SETTINGS_FILE);
    return isRecord(raw) ? raw : {};
}

function localDateKey(ts: number): string {
    const d = new Date(ts);
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${month}-${day}`;
}

function calcStreakFromDays(days: Record<string, any>, now: number): number {
    let streak = 0;
    const cursor = new Date(now);
    const todayKey = localDateKey(now);
    for (let guard = 0; guard < 3660; guard++) {
        const key = localDateKey(cursor.getTime());
        const stat = days[key];
        const active = stat && (Number(stat.review ?? 0) > 0 || Number(stat.new ?? 0) > 0);
        if (active) {
            streak += 1;
        } else if (streak === 0 && key === todayKey) {
            // Today has no reviews yet: continue checking from yesterday.
        } else {
            break;
        }
        cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
}

async function readRevlogStats(api: LvCardsKernelApi, now: number): Promise<{
    todayReviews: number;
    todayNew: number;
    todayForget: number;
    streak: number;
    historyDays: number;
}> {
    const revlog = await readStorageJson(api, LV_CARDS_REVLOG_FILE);
    const days: Record<string, any> = isRecord(revlog) && isRecord(revlog.days) ? revlog.days : {};
    const today = days[localDateKey(now)] ?? {};
    return {
        todayReviews: toFiniteNonNegative(today.review) ?? 0,
        todayNew: toFiniteNonNegative(today.new) ?? 0,
        todayForget: toFiniteNonNegative(today.forget) ?? 0,
        streak: calcStreakFromDays(days, now),
        historyDays: Object.keys(days).length,
    };
}

async function fetchNativeOverview(api: LvCardsKernelApi, now: number): Promise<{
    dueCount: number;
    overdueCount: number;
    todayDueCount: number;
    newCount: number;
    oldCount: number;
    totalCards: number;
}> {
    const timezoneOffsetMinutes = -new Date(now).getTimezoneOffset();
    const stats = await kernelPost(api, "/api/flashcard/getStatistics", {
        now,
        futureDays: 30,
        timezoneOffsetMinutes,
        dashboard: true,
    });
    const data = isRecord(stats) ? stats : {};
    const overview = isRecord(data.overview) ? data.overview : {};
    const dashboard = isRecord(data.dashboard) ? data.dashboard : {};
    const futureDue = Array.isArray(data.futureDue) ? data.futureDue : [];

    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart.getTime());
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);
    let todayDue = 0;
    let matchedToday = false;
    for (const point of futureDue) {
        const start = Number(point?.start);
        const cards = Number(point?.cards);
        if (!Number.isFinite(start) || !Number.isFinite(cards) || cards < 0) continue;
        if (start >= todayStart.getTime() && start < tomorrowStart.getTime()) {
            matchedToday = true;
            todayDue += cards;
        }
    }
    if (!matchedToday && futureDue.length > 0) {
        const firstStart = Number(futureDue[0]?.start);
        const firstCards = Number(futureDue[0]?.cards);
        if (Number.isFinite(firstStart) && firstStart < tomorrowStart.getTime() && Number.isFinite(firstCards) && firstCards >= 0) {
            todayDue = firstCards;
        }
    }

    const pastDue = toFiniteNonNegative(dashboard.pastDue) ?? 0;
    const dueCount = pastDue + todayDue;
    const reviewStates = isRecord(overview.reviewStates) ? overview.reviewStates : {};
    const newState = toFiniteNonNegative(reviewStates.new) ?? 0;
    const newCount = Math.min(dueCount, newState);
    const oldCount = Math.max(0, dueCount - newCount);
    const totalCards = toFiniteNonNegative(overview.currentCards) ?? 0;
    return { dueCount, overdueCount: pastDue, todayDueCount: todayDue, newCount, oldCount, totalCards };
}

function summaryCardCount(summary: any): number {
    if (!isRecord(summary)) return 0;
    const cards = Number(summary.cards);
    if (Number.isFinite(cards) && cards > 0) return cards;
    const included = Number(summary.included);
    if (Number.isFinite(included) && included > 0) {
        const excluded = Number(summary.excluded);
        return Math.max(0, included - (Number.isFinite(excluded) && excluded > 0 ? excluded : 0));
    }
    return Number.isFinite(cards) && cards >= 0 ? cards : 0;
}

interface DeckInfo {
    id: string;
    name: string;
    cards: number;
    due: number;
    isDynamic?: boolean;
}

async function listDecks(api: LvCardsKernelApi, now: number): Promise<DeckInfo[]> {
    const entities: any[] = [];
    let offset = 0;
    for (let page = 0; page < 10; page++) {
        const res = await kernelPost(api, "/api/flashcard/listEntities", {
            entityType: "reviewSet",
            options: { limit: 200, offset },
        });
        const batch = Array.isArray(res?.entities) ? res.entities : [];
        if (batch.length === 0) break;
        entities.push(...batch);
        const total = Number(res?.total);
        if (Number.isFinite(total) && total >= 0 && entities.length >= total) break;
        if (batch.length < 200) break;
        offset += batch.length;
    }
    const active = entities.filter((e) => e && !e.deleted);
    const ids = active.map((e) => String(e.entityID ?? e.payload?.id ?? "").trim()).filter(Boolean);
    const summaries: Record<string, any> = {};
    if (ids.length > 0) {
        for (let i = 0; i < ids.length; i += 100) {
            const chunk = ids.slice(i, i + 100);
            const sums = await kernelPost(api, "/api/flashcard/summarizeReviewSets", { reviewSetIDs: chunk, now });
            const map = isRecord(sums?.summaries) ? sums.summaries : {};
            for (const id of chunk) {
                if (isRecord(map[id])) summaries[id] = map[id];
            }
        }
    }
    return active
        .map((e) => {
            const id = String(e.entityID ?? e.payload?.id ?? "").trim();
            if (!id) return null;
            const sum = summaries[id];
            return {
                id,
                name: String(e.payload?.name ?? id),
                cards: summaryCardCount(sum),
                due: toFiniteNonNegative(sum?.due) ?? 0,
                ...(e.payload?.queryAST ? { isDynamic: true } : {}),
            } as DeckInfo;
        })
        .filter((deck): deck is DeckInfo => Boolean(deck));
}

async function queryCardsPage(api: LvCardsKernelApi, query: Record<string, unknown>, options: Record<string, unknown>): Promise<{ cards: any[]; total?: number }> {
    const res = await kernelPost(api, "/api/flashcard/queryCards", { query, options });
    return {
        cards: Array.isArray(res?.cards) ? res.cards : [],
        total: Number.isFinite(Number(res?.total)) ? Number(res.total) : undefined,
    };
}

async function queryBlockCards(api: LvCardsKernelApi, blockID: string, now: number): Promise<any[]> {
    const query = {
        version: 1,
        root: { operator: "predicate", field: "blockID", comparator: "equal", value: blockID },
    };
    const res = await queryCardsPage(api, query, {
        now,
        includeInactive: false,
        includeSuspended: true,
        includeBuried: true,
        includePaused: true,
        includeConflicts: true,
        groupBySource: false,
        limit: 20,
        offset: 0,
    });
    return res.cards;
}

function pickText(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
}

function normalizeCardRow(item: any): Record<string, any> | null {
    const card = isRecord(item?.card) ? item.card : item;
    if (!isRecord(card)) return null;
    const cardID = cleanString(card.id ?? item?.cardID ?? item?.id, 128);
    if (!cardID) return null;
    const rs = isRecord(item?.reviewState) ? item.reviewState : {};
    const sourceID = cleanString(card.sourceID ?? item?.sourceID, 128);
    const variantData = isRecord(card.variantData) ? card.variantData : {};
    const sourceType = cleanString(item?.sourceType ?? card.sourceType, 64);
    let blockID = cleanString(item?.sourceBlockID ?? item?.blockID ?? card.blockID, 128);
    if (!blockID && sourceType === "block" && /^\d{14}-[0-9a-z]{7}$/i.test(sourceID)) {
        blockID = sourceID;
    }
    const tagIDs: string[] = [];
    for (const source of [item?.effectiveTagIDs, item?.cardTagIDs, item?.sourceTagIDs]) {
        if (Array.isArray(source)) {
            for (const tag of source) {
                const id = cleanString(tag, 128);
                if (id && !tagIDs.includes(id)) tagIDs.push(id);
            }
        }
    }
    const sourceTitle = pickText(item?.sourceTitle, item?.title, item?.preview);
    const front = pickText(variantData.front, variantData.question, variantData.stem, item?.preview);
    const back = pickText(variantData.back, variantData.answer, variantData.explanation);
    return {
        cardID,
        sourceID,
        blockID,
        sourceType,
        sourceTitle: sourceTitle.slice(0, 200),
        sourcePath: cleanString(item?.sourcePath, 240),
        front: front.slice(0, 240),
        back: back.slice(0, 240),
        state: cleanString(rs.state ?? item?.state, 32),
        due: Number.isFinite(Number(rs.due)) ? Number(rs.due) : undefined,
        reps: Number.isFinite(Number(rs.reps)) ? Number(rs.reps) : 0,
        lapses: Number.isFinite(Number(rs.lapses)) ? Number(rs.lapses) : 0,
        suspended: rs.suspended === true,
        tags: tagIDs,
        blockText: "",
    };
}

function stripIalLines(kramdown: string): string {
    return String(kramdown ?? "")
        .split(/\r?\n/)
        .filter((line) => !/^\{:\s/.test(line.trim()))
        .join("\n")
        .trim();
}

function stripIalAndTrim(kramdown: string): string {
    return stripIalLines(kramdown).replace(/\s+/g, " ").trim();
}

async function enrichBlockText(api: LvCardsKernelApi, rows: Array<Record<string, any>>, limit = 40): Promise<void> {
    let checked = 0;
    for (const row of rows) {
        if (checked >= limit) break;
        if (!row.blockID) continue;
        checked += 1;
        try {
            const data = await kernelPost(api, "/api/block/getBlockKramdown", { id: row.blockID });
            row.blockText = stripIalAndTrim(String(data?.kramdown ?? "")).slice(0, 500);
        } catch {
            row.blockText = "";
        }
    }
}

async function loadCandidateCards(api: LvCardsKernelApi, args: Record<string, any>, now: number): Promise<any[]> {
    const deckId = cleanString(args.deckId, 128);
    const tag = cleanString(args.tag, 128);
    const pageLimit = 200;
    const maxCards = 1000;
    const predictions: Array<Record<string, unknown>> = [];
    if (tag) {
        predictions.push({ operator: "predicate", field: "tagID", comparator: "equal", value: tag });
    }
    const query = predictions.length === 0
        ? { version: 1, root: { operator: "matchAll" } }
        : predictions.length === 1
            ? { version: 1, root: predictions[0] }
            : { version: 1, root: { operator: "and", children: predictions } };

    const rows: any[] = [];
    for (let offset = 0; offset < maxCards; offset += pageLimit) {
        const options: Record<string, unknown> = {
            now,
            includeInactive: false,
            includeSuspended: true,
            includeBuried: true,
            includePaused: true,
            includeConflicts: true,
            groupBySource: false,
            limit: pageLimit,
            offset,
        };
        let batch: any[];
        let total: number | undefined;
        if (deckId) {
            const res = await kernelPost(api, "/api/flashcard/previewReviewSet", {
                reviewSetID: deckId,
                ...(predictions.length > 0 ? { query } : {}),
                options: { ...options, returnCards: true },
            });
            batch = Array.isArray(res?.cards) ? res.cards : [];
            total = Number.isFinite(Number(res?.total)) ? Number(res.total) : undefined;
        } else {
            const res = await queryCardsPage(api, query, options);
            batch = res.cards;
            total = res.total;
        }
        if (batch.length === 0) break;
        rows.push(...batch);
        if (typeof total === "number" && total >= 0 && rows.length >= total) break;
        if (batch.length < pageLimit) break;
    }
    return rows;
}

function extractCreatedIds(data: any): { sourceIDs: string[]; cardIDs: string[] } {
    const sourceIDs: string[] = [];
    const cardIDs: string[] = [];
    const push = (list: string[], value: unknown) => {
        const id = cleanString(value, 128);
        if (id && !list.includes(id)) list.push(id);
    };
    if (Array.isArray(data?.sourceIDs)) for (const id of data.sourceIDs) push(sourceIDs, id);
    if (Array.isArray(data?.sources)) for (const item of data.sources) push(sourceIDs, isRecord(item) ? (item.id ?? item.sourceID) : item);
    if (Array.isArray(data?.cardIDs)) for (const id of data.cardIDs) push(cardIDs, id);
    if (Array.isArray(data?.cards)) for (const item of data.cards) push(cardIDs, isRecord(item) ? (item.id ?? item.cardID) : item);
    return { sourceIDs, cardIDs };
}

function customAttrsOf(attrs: unknown): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    if (!isRecord(attrs)) return out;
    for (const key of Object.keys(attrs)) {
        if (!key.startsWith("custom-")) continue;
        const value = attrs[key];
        out[key] = value == null ? null : String(value);
    }
    return out;
}

function makeOpId(): string {
    return `lv-mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function writeArgsHash(args: Record<string, any>): string {
    return JSON.stringify([
        cleanString(args.sourceBlockId, 128),
        typeof args.content === "string" ? args.content.trim() : "",
        typeof args.back === "string" ? args.back.trim() : "",
        cleanString(args.template, 32).toLowerCase(),
        cleanString(args.notebookId, 128),
        cleanString(args.deckId, 128),
        cleanString(args.deckName, 128),
        cleanString(args.examType, 32).toLowerCase(),
        Array.isArray(args.options) ? args.options.map((item: unknown) => String(item ?? "")) : null,
        typeof args.answerKeys === "string" ? args.answerKeys : null,
        typeof args.judgeAnswer === "boolean" ? args.judgeAnswer : (typeof args.judgeAnswer === "string" ? args.judgeAnswer : null),
        typeof args.analysis === "string" ? args.analysis : null,
        cleanString(args.attrSubtype, 32).toLowerCase(),
        typeof args.hint === "string" ? args.hint : null,
    ]);
}

interface WritePlan {
    kind: "block" | "content";
    template: string;
    sourceBlockId?: string;
    blockID?: string;
    notebookId?: string;
    notebookName?: string;
    notebookSource?: "configured-target" | "explicit";
    deck: DeckInfo;
    preview: string;
    beforeAttrs: Record<string, string | null>;
    blocks: Array<{ markdown: string; attrs: Record<string, string>; preview: string; front?: string; back?: string }>;
    cardKind: "single" | "dual";
    examType?: StructuredExamType;
    normalized?: Record<string, unknown>;
    warnings?: string[];
    duplicateCheck: { scanned: number; truncated: boolean; exactDuplicates: number; nearDuplicates: number };
}

interface ResolvedNotebook {
    id: string;
    name: string;
    source: "configured-target" | "explicit";
}

/**
 * 严格目标笔记本策略（fail-closed）：
 * - 显式 notebookId 或设置页 targetNotebookId 必须至少有一个；不再静默取“第一个可写笔记本”；
 * - 两者同时存在时必须一致，否则拒绝（notebook_not_allowed）；
 * - 目标必须是存在、未关闭、未加密（eligible）的笔记本。
 */
async function resolveTargetNotebook(api: LvCardsKernelApi, requestedNotebookIdRaw: unknown): Promise<ResolvedNotebook> {
    const settings = await readSettings(api);
    const configured = cleanString(settings.targetNotebookId, 128);
    const requested = cleanString(requestedNotebookIdRaw, 128);
    if (requested && !/^[A-Za-z0-9_-]{1,128}$/.test(requested)) {
        throw new LvKernelError("invalid_arguments", "Invalid notebookId format");
    }
    if (!configured && !requested) {
        throw new LvKernelError(
            "notebook_required",
            "create_card content requires an explicit notebookId or a configured targetNotebookId in flashcard settings; implicit first-notebook fallback is disabled",
        );
    }
    if (configured && requested && configured !== requested) {
        throw new LvKernelError(
            "notebook_not_allowed",
            `notebookId is not allowed: MCP writes are restricted to the configured target notebook (${configured})`,
            { configuredTargetNotebookId: configured },
        );
    }
    const wanted = configured || requested;
    const res = await kernelPost(api, "/api/notebook/lsNotebooks", {});
    const list = Array.isArray(res?.notebooks) ? res.notebooks : [];
    const eligible = list.filter((nb: any) => isRecord(nb) && nb.id && !nb.closed && !nb.encrypted);
    const matched = eligible.find((nb: any) => String(nb.id) === wanted);
    if (!matched) {
        if (configured) {
            throw new LvKernelError(
                "target_notebook_unavailable",
                "Configured targetNotebookId is unavailable, closed, missing, or encrypted",
                { configuredTargetNotebookId: configured },
            );
        }
        throw new LvKernelError(
            "notebook_not_allowed",
            "Requested notebookId is unavailable, closed, missing, or encrypted",
        );
    }
    return {
        id: String(matched.id),
        name: String(matched.name ?? ""),
        source: configured ? "configured-target" : "explicit",
    };
}

function rawRowCardMarkdown(item: any): string {
    const card = isRecord(item?.card) ? item.card : item;
    const variant = isRecord(card?.variantData) ? card.variantData : {};
    const direct = pickText(
        item?.sourceTitle,
        item?.title,
        item?.preview,
        card?.sourceTitle,
        card?.preview,
    );
    if (direct) return direct;
    const front = pickText(variant.front, variant.question, variant.stem, item?.front, item?.question);
    const back = pickText(variant.back, variant.answer, variant.explanation, item?.back, item?.answer);
    if (front && back) return `${front} ==${back}==`;
    return front || back;
}

async function loadDuplicateCards(api: LvCardsKernelApi, now: number): Promise<{ cards: DuplicateExistingCard[]; truncated: boolean }> {
    const pageLimit = 200;
    const rows: any[] = [];
    let total: number | undefined;
    for (let offset = 0; offset < MAX_DUPLICATE_SCAN_CARDS; offset += pageLimit) {
        let page: { cards: any[]; total?: number };
        try {
            page = await queryCardsPage(api, { version: 1, root: { operator: "matchAll" } }, {
                now,
                includeInactive: false,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
                includeConflicts: true,
                groupBySource: false,
                limit: pageLimit,
                offset,
            });
        } catch (error) {
            throw new LvKernelError("duplicate_check_unavailable", `Duplicate check could not load existing cards: ${safeErrorMessage(error)}`);
        }
        total = page.total;
        rows.push(...page.cards);
        if (page.cards.length === 0) break;
        if (typeof total === "number" && total >= 0 && rows.length >= total) break;
        if (page.cards.length < pageLimit) break;
    }
    const cards: DuplicateExistingCard[] = [];
    let enriched = 0;
    for (const item of rows) {
        const card = isRecord(item?.card) ? item.card : item;
        const cardID = cleanString(card?.id ?? item?.cardID ?? item?.id, 128);
        let blockID = cleanString(item?.sourceBlockID ?? item?.blockID ?? card?.blockID, 128);
        const sourceType = cleanString(item?.sourceType ?? card?.sourceType, 64);
        if (!blockID && sourceType === "block") {
            const sourceID = cleanString(card?.sourceID ?? item?.sourceID, 128);
            if (/^\d{14}-[0-9a-z]{7}$/i.test(sourceID)) blockID = sourceID;
        }
        let markdown = rawRowCardMarkdown(item);
        if (!markdown && blockID && enriched < 80) {
            enriched += 1;
            try {
                const data = await kernelPost(api, "/api/block/getBlockKramdown", { id: blockID });
                markdown = stripIalLines(String(data?.kramdown ?? ""));
            } catch {
                markdown = "";
            }
        }
        const identity = blockID || cardID;
        if (!identity || !markdown.trim()) continue;
        cards.push({ ...(cardID ? { cardID } : {}), blockID: identity, markdown });
    }
    const truncated = typeof total === "number" ? total > rows.length : rows.length >= MAX_DUPLICATE_SCAN_CARDS;
    return { cards, truncated };
}

function checkDuplicateBlocks(
    blocks: Array<{ markdown: string }>,
    duplicateCards: DuplicateExistingCard[],
    truncated: boolean,
): { scanned: number; truncated: boolean; exactDuplicates: number; nearDuplicates: number } {
    const exactMatches: Array<DuplicateMatch & { blockIndex: number }> = [];
    const nearMatches: Array<DuplicateMatch & { blockIndex: number }> = [];
    let scanned = duplicateCards.length;
    for (let index = 0; index < blocks.length; index++) {
        const result = findCandidateDuplicates(blocks[index].markdown, duplicateCards);
        scanned = result.scanned;
        for (const match of result.exact) exactMatches.push({ ...match, blockIndex: index });
        for (const match of result.near) nearMatches.push({ ...match, blockIndex: index });
    }
    if (exactMatches.length > 0 || nearMatches.length > 0) {
        const exact = exactMatches.length > 0;
        const duplicates = [...exactMatches, ...nearMatches].slice(0, 8);
        const labels = duplicates
            .map((item) => `${item.cardID || item.blockID}${item.method === "exact" ? "" : `(${item.method} ${Math.round(item.similarity * 100)}%)`}`)
            .join(", ");
        throw new LvKernelError(
            exact ? "duplicate_card" : "near_duplicate",
            `${exact ? "Duplicate" : "Near-duplicate"} card detected against existing cards: ${labels}`,
            { duplicates, scanned, truncated },
        );
    }
    return { scanned, truncated, exactDuplicates: 0, nearDuplicates: 0 };
}

async function resolveWritePlan(api: LvCardsKernelApi, args: Record<string, any>, now: number): Promise<WritePlan> {
    const sourceBlockId = cleanString(args.sourceBlockId, 128);
    const content = typeof args.content === "string" ? args.content.trim() : "";
    if (!sourceBlockId && !content) {
        throw new LvKernelError("invalid_arguments", "create_card requires exactly one of sourceBlockId or content");
    }
    if (sourceBlockId && content) {
        throw new LvKernelError("invalid_arguments", "Provide either sourceBlockId or content, not both");
    }
    if (sourceBlockId && !/^[A-Za-z0-9_-]{1,128}$/.test(sourceBlockId)) {
        throw new LvKernelError("invalid_arguments", "Invalid sourceBlockId format");
    }
    if (content.length > 8000) {
        throw new LvKernelError("invalid_arguments", "content exceeds 8000 characters");
    }
    if (typeof args.back === "string" && args.back.length > 8000) {
        throw new LvKernelError("invalid_arguments", "back exceeds 8000 characters");
    }
    if (sourceBlockId) {
        for (const key of WRITE_TEMPLATE_ARGS) {
            if (args[key] !== undefined) {
                throw new LvKernelError("invalid_arguments", `${key} is only supported when content is provided, not with sourceBlockId`);
            }
        }
    }

    const decks = await listDecks(api, now);
    if (decks.length === 0) {
        throw new LvKernelError("deck_not_found", "No review deck found; create a deck in SiYuan flashcard first");
    }
    const requestedDeckId = cleanString(args.deckId, 128);
    const requestedDeckName = cleanString(args.deckName, 128);
    let deck: DeckInfo | undefined;
    if (requestedDeckId) {
        deck = decks.find((item) => item.id === requestedDeckId);
        if (!deck) throw new LvKernelError("deck_not_found", `Deck id not found: ${requestedDeckId}`);
    } else if (requestedDeckName) {
        deck = decks.find((item) => item.name === requestedDeckName);
        if (!deck) throw new LvKernelError("deck_not_found", `Deck name not found: ${requestedDeckName}`);
    } else {
        deck = decks[0];
    }

    if (sourceBlockId) {
        let kramdown: string;
        try {
            const block = await kernelPost(api, "/api/block/getBlockKramdown", { id: sourceBlockId });
            kramdown = String(block?.kramdown ?? "");
        } catch (error) {
            throw new LvKernelError("source_block_unavailable", `Source block cannot be read: ${safeErrorMessage(error)}`);
        }
        const blockMarkdown = stripIalLines(kramdown);
        if (!blockMarkdown.trim()) {
            throw new LvKernelError("source_block_unavailable", "Source block is empty or does not exist");
        }
        let blockInfo: any;
        try {
            blockInfo = await kernelPost(api, "/api/block/getBlockInfo", { id: sourceBlockId });
        } catch (error) {
            throw new LvKernelError("source_block_unavailable", `Source block notebook cannot be resolved: ${safeErrorMessage(error)}`);
        }
        const sourceNotebookId = cleanString(blockInfo?.box ?? blockInfo?.boxID ?? blockInfo?.notebook, 128);
        if (!sourceNotebookId) {
            throw new LvKernelError("source_block_unavailable", "Source block notebook could not be resolved");
        }
        const sourceNotebookRes = await kernelPost(api, "/api/notebook/lsNotebooks", {});
        const sourceNotebookList = Array.isArray(sourceNotebookRes?.notebooks) ? sourceNotebookRes.notebooks : [];
        const sourceNotebook = sourceNotebookList.find((item: any) => isRecord(item) && String(item.id) === sourceNotebookId);
        if (!sourceNotebook || sourceNotebook.closed === true || sourceNotebook.encrypted === true) {
            throw new LvKernelError(
                "source_notebook_blocked",
                "Source block belongs to a missing, closed, or encrypted notebook; card creation is blocked",
                { notebookId: sourceNotebookId },
            );
        }
        const existing = await queryBlockCards(api, sourceBlockId, now);
        if (existing.length > 0) {
            const existingCardIDs = existing
                .map((item: any) => cleanString(item?.card?.id ?? item?.id, 128))
                .filter(Boolean);
            throw new LvKernelError(
                "already_has_card",
                `Source block already has existing card(s): ${existingCardIDs.slice(0, 5).join(", ") || "unknown"}`,
            );
        }
        let attrs: Record<string, any>;
        try {
            attrs = await kernelPost(api, "/api/attr/getBlockAttrs", { id: sourceBlockId });
        } catch {
            attrs = {};
        }
        const gateAttrs: Record<string, string> = {};
        if (isRecord(attrs)) {
            for (const key of Object.keys(attrs)) {
                if (attrs[key] !== undefined && attrs[key] !== null) gateAttrs[key] = String(attrs[key]);
            }
        }
        const decision = validateCardEntry({ blockID: sourceBlockId, markdown: blockMarkdown, attrs: gateAttrs, exists: true });
        if (!decision.ok) {
            throw new LvKernelError(
                "invalid_card",
                `Source block failed the flashcard entry gate (${decision.issue || "invalid"})`,
                { issue: decision.issue || "invalid", blockID: sourceBlockId, kind: decision.kind },
            );
        }
        const duplicateCards = await loadDuplicateCards(api, now);
        const duplicateCheck = checkDuplicateBlocks([{ markdown: blockMarkdown }], duplicateCards.cards, duplicateCards.truncated);
        const preview = stripIalAndTrim(kramdown).slice(0, 160);
        return {
            kind: "block",
            template: "source_block",
            sourceBlockId,
            blockID: sourceBlockId,
            deck,
            preview,
            beforeAttrs: customAttrsOf(attrs),
            blocks: [{ markdown: blockMarkdown, attrs: {}, preview }],
            cardKind: "single",
            duplicateCheck: { ...duplicateCheck, scanned: duplicateCards.cards.length },
        };
    }

    const draft: CardTemplateDraft = (() => {
        const built = buildCardTemplateDraft({
            template: args.template,
            content: args.content,
            back: args.back,
            examType: args.examType,
            options: args.options,
            answerKeys: args.answerKeys,
            judgeAnswer: args.judgeAnswer,
            analysis: args.analysis,
            attrSubtype: args.attrSubtype,
            hint: args.hint,
        });
        if (!built.ok || !built.draft) {
            throw new LvKernelError(built.code || "invalid_card", built.message || "Invalid card draft", built.details);
        }
        return built.draft;
    })();
    const notebook = await resolveTargetNotebook(api, args.notebookId);
    const duplicateCards = await loadDuplicateCards(api, now);
    const duplicateCheck = checkDuplicateBlocks(draft.blocks, duplicateCards.cards, duplicateCards.truncated);
    return {
        kind: "content",
        template: draft.template,
        notebookId: notebook.id,
        notebookName: notebook.name,
        notebookSource: notebook.source,
        deck,
        preview: draft.preview,
        beforeAttrs: {},
        blocks: draft.blocks,
        cardKind: draft.kind,
        ...(draft.examType ? { examType: draft.examType } : {}),
        ...(draft.normalized ? { normalized: { ...draft.normalized } } : {}),
        ...(draft.warnings ? { warnings: draft.warnings } : {}),
        duplicateCheck: { ...duplicateCheck, scanned: duplicateCards.cards.length },
    };
}

async function readJournalEntries(api: LvCardsKernelApi): Promise<WriteBackupEntry[]> {
    const raw = await readStorageJson(api, LV_CARDS_BACKUP_FILE);
    const entries = isRecord(raw) && Array.isArray(raw.entries) ? raw.entries : [];
    return entries.filter((entry: any) => isRecord(entry) && typeof entry.id === "string");
}

const JOURNAL_ENTRIES_CAP = 50;

/**
 * 写备份日志裁剪：统一走 lv-bounded-log，只按条数（保留最新 50 条）不传 TTL——
 * pending / rolledBack 等活跃记录不会因时间久被误删；缺 createdAt 的记录按「最新」保留。
 */
function trimJournalEntries(entries: WriteBackupEntry[]): WriteBackupEntry[] {
    return trimBoundedLogEntries(entries, {
        maxEntries: JOURNAL_ENTRIES_CAP,
        timestampKeys: ["createdAt"],
    });
}

async function saveJournalEntryStrict(api: LvCardsKernelApi, entry: WriteBackupEntry): Promise<void> {
    const entries = await readJournalEntries(api);
    const next = entries.filter((item) => item.id !== entry.id);
    next.push({ ...entry });
    await writeStorageJson(api, LV_CARDS_BACKUP_FILE, { version: 1, entries: trimJournalEntries(next) });
    const verify = await readStorageJson(api, LV_CARDS_BACKUP_FILE);
    const persisted = isRecord(verify) && Array.isArray(verify.entries)
        ? verify.entries.find((item: any) => item && item.id === entry.id)
        : undefined;
    if (!persisted || persisted.status !== entry.status) {
        throw new LvKernelError("backup_write_failed", "Pre-write backup snapshot could not be verified in plugin storage");
    }
}

async function saveJournalEntryBestEffort(api: LvCardsKernelApi, entry: WriteBackupEntry): Promise<void> {
    try {
        const entries = await readJournalEntries(api);
        const next = entries.filter((item) => item.id !== entry.id);
        next.push({ ...entry });
        await writeStorageJson(api, LV_CARDS_BACKUP_FILE, { version: 1, entries: trimJournalEntries(next) });
    } catch {
        // The in-memory backup map still supports rollback for the current kernel lifetime.
    }
}

interface RollbackOutcome {
    removedSourceIDs: string[];
    removedCardIDs: string[];
    remainingCardIDs: string[];
    cardsGone: boolean;
    deletedDocID: string;
    deletedBlockID: string;
    attrsRestored: boolean;
}

async function cardEntityExists(api: LvCardsKernelApi, cardID: string): Promise<boolean> {
    try {
        const entity = await kernelPost(api, "/api/flashcard/getEntity", { entityType: "card", entityID: cardID });
        if (entity?.found !== true) return false;
        const revision = entity?.revision;
        const payload = revision?.payload;
        // 3.9 删除源/卡后实体仍可能是墓碑：generationStatus=deleted（revision.deleted 仍可为 false），
        // 活跃列表 queryCards 已不返回；回读以 active 为准。
        if (revision?.deleted === true || payload?.deleted === true) return false;
        if (String(payload?.generationStatus ?? "").toLowerCase() === "deleted") return false;
        return true;
    } catch {
        return false;
    }
}

async function restoreSourceBlockAttrs(api: LvCardsKernelApi, sourceBlockId: string, beforeAttrs: Record<string, string | null>): Promise<boolean> {
    if (!sourceBlockId) return true;
    try {
        const current = customAttrsOf(await kernelPost(api, "/api/attr/getBlockAttrs", { id: sourceBlockId }));
        const patch: Record<string, string | null> = {};
        for (const key of Object.keys(current)) {
            if (!(key in beforeAttrs) && current[key] !== null) patch[key] = null;
        }
        for (const key of Object.keys(beforeAttrs)) {
            if (current[key] !== beforeAttrs[key]) patch[key] = beforeAttrs[key];
        }
        if (Object.keys(patch).length > 0) {
            await kernelPost(api, "/api/attr/setBlockAttrs", { id: sourceBlockId, attrs: patch });
        }
        return true;
    } catch {
        return false;
    }
}

async function rollbackEntry(api: LvCardsKernelApi, entry: WriteBackupEntry): Promise<RollbackOutcome> {
    const removedSourceIDs: string[] = [];
    const removedCardIDs: string[] = [];
    for (const sourceID of entry.sourceIDs ?? []) {
        try {
            await kernelPost(api, "/api/flashcard/manageSourceLifecycle", {
                operationID: makeOpId(),
                sourceID,
                action: "delete",
                changedAt: Date.now(),
            });
            removedSourceIDs.push(sourceID);
        } catch {
            // fall through to card removal
        }
    }
    const remainingBefore: string[] = [];
    for (const cardID of entry.cardIDs ?? []) {
        if (await cardEntityExists(api, cardID)) remainingBefore.push(cardID);
        else removedCardIDs.push(cardID);
    }
    if (remainingBefore.length > 0) {
        try {
            await kernelPost(api, "/api/flashcard/manageCards", {
                operationID: makeOpId(),
                action: "remove",
                cardIDs: remainingBefore,
                changedAt: Date.now(),
            });
        } catch {
            // verify below
        }
    }
    const remainingCardIDs: string[] = [];
    for (const cardID of entry.cardIDs ?? []) {
        if (await cardEntityExists(api, cardID)) remainingCardIDs.push(cardID);
        else if (!removedCardIDs.includes(cardID)) removedCardIDs.push(cardID);
    }

    let deletedDocID = "";
    let deletedBlockID = "";
    if (entry.createdDocID) {
        try {
            await kernelPost(api, "/api/filetree/removeDocByID", { id: entry.createdDocID });
            deletedDocID = entry.createdDocID;
        } catch {
            try {
                await kernelPost(api, "/api/block/deleteBlock", { id: entry.createdDocID });
                deletedDocID = entry.createdDocID;
            } catch {
                const fallbackBlocks = Array.isArray(entry.createdBlockIDs) && entry.createdBlockIDs.length > 0
                    ? entry.createdBlockIDs
                    : (entry.createdBlockID ? [entry.createdBlockID] : []);
                for (const blockID of fallbackBlocks) {
                    try {
                        await kernelPost(api, "/api/block/deleteBlock", { id: blockID });
                        if (!deletedBlockID) deletedBlockID = blockID;
                    } catch {
                        // reported via deleted* fields
                    }
                }
            }
        }
    }

    const attrsRestored = entry.sourceBlockId
        ? await restoreSourceBlockAttrs(api, entry.sourceBlockId, entry.beforeAttrs ?? {})
        : true;

    return {
        removedSourceIDs,
        removedCardIDs,
        remainingCardIDs,
        cardsGone: remainingCardIDs.length === 0,
        deletedDocID,
        deletedBlockID,
        attrsRestored,
    };
}

function planView(plan: WritePlan): Record<string, unknown> {
    return {
        sourceType: plan.kind,
        template: plan.template,
        ...(plan.sourceBlockId ? { sourceBlockId: plan.sourceBlockId } : {}),
        ...(plan.kind === "content" ? {
            notebookId: plan.notebookId,
            notebookName: plan.notebookName,
            notebookSource: plan.notebookSource,
        } : {}),
        deck: { id: plan.deck.id, name: plan.deck.name },
        cardKind: plan.cardKind,
        cardCount: plan.blocks.length,
        preview: plan.preview,
        ...(plan.examType ? { examType: plan.examType } : {}),
        ...(plan.normalized ? { normalized: plan.normalized } : {}),
        ...(plan.warnings ? { warnings: plan.warnings } : {}),
        blocks: plan.blocks.map((block, index) => ({
            index,
            preview: block.preview,
            ...(Object.keys(block.attrs).length > 0 ? { attrs: block.attrs } : {}),
        })),
        validation: {
            entryGate: "passed",
            duplicateCheck: plan.duplicateCheck,
        },
        backupFile: LV_CARDS_BACKUP_FILE,
        writeRequired: true,
    };
}

const LV_CARDS_PROPERTIES: Record<string, McpSchema> = {
    query: { type: "string", maxLength: 200, description: "[search_cards] Optional text filter matched against card text / source title / ids." },
    deckId: { type: "string", maxLength: 128, description: "Deck (reviewSet) id. Used by search_cards/create_card." },
    deckName: { type: "string", maxLength: 128, description: "Existing deck name. Alternative to deckId for search_cards/create_card." },
    tag: { type: "string", maxLength: 128, description: "[search_cards/query_cards] Optional tag id filter." },
    docId: { type: "string", maxLength: 128, description: "[query_cards] Optional source document rootID filter." },
    status: { type: "string", enum: ["new", "learning", "review", "relearning", "suspended"], description: "[query_cards] Optional review state filter." },
    sessionId: { type: "string", maxLength: 128, description: "[session_result] Session id whose review result should be returned." },
    page: { type: "integer", minimum: 1, maximum: 100000, description: "[search_cards/query_cards] 1-based page number (default 1)." },
    pageSize: { type: "integer", minimum: 1, maximum: 100, description: "[search_cards/query_cards] Page size (default 20, max 100)." },
    customPrefix: { type: "string", maxLength: 80, description: "[daily_task_markdown] Optional checkbox prefix (default 记忆复习)." },
    sourceBlockId: {
        type: "string",
        maxLength: 128,
        description: "[create_card] Existing SiYuan block id to create the card from (validated by the flashcard entry gate; blocks that already have a card are rejected). Provide exactly one of sourceBlockId or content.",
    },
    content: {
        type: "string",
        maxLength: 8000,
        description: "[create_card] Card content. With template=auto (default): Markdown card content (e.g. 题干:: 答案, ==cloze==, superblock). With other templates: question/stem/front text; for template=dual use 'A ::: B' or content+back.",
    },
    back: {
        type: "string",
        maxLength: 8000,
        description: "[create_card] Answer/back text for templates (qa, cloze, formula, superblock, sequence, attr-qa, dual).",
    },
    template: {
        type: "string",
        enum: [...CARD_TEMPLATES],
        description: "[create_card] Card template (default auto). qa/cloze/choice/superblock/formula/sequence/attr-qa/dual mirror the frontend quick-card templates; choice requires examType.",
    },
    notebookId: {
        type: "string",
        maxLength: 128,
        description: "[create_card] Target notebook for content creation. Required unless settings.json targetNotebookId is configured; if configured, an explicit notebookId must match it.",
    },
    examType: {
        type: "string",
        enum: ["single", "multiple", "judge", "fill"],
        description: "[create_card] Structured exam card type (implies template=choice). single/multiple require 2–10 options and answerKeys (e.g. B or A,C); judge takes judgeAnswer (true/false/对/错); fill takes answerKeys.",
    },
    options: {
        type: "array",
        items: { type: "string", maxLength: 500 },
        description: "[create_card] Choice option texts for single/multiple (2–10 non-empty; leading A./B. labels are stripped). Not allowed for judge/fill.",
    },
    answerKeys: {
        type: "string",
        maxLength: 1000,
        description: "[create_card] Structured exam answer: choice keys for single/multiple (normalized to sorted deduped A–J; single exactly 1, multiple ≥2), judge fallback (对/错/true/false), or fill answer text.",
    },
    judgeAnswer: {
        type: ["boolean", "string"],
        description: "[create_card] Judge answer (true/false or 对/错/√/×/T/F/yes/no), normalized to 对/错.",
    },
    analysis: {
        type: "string",
        maxLength: 2000,
        description: "[create_card] Optional structured exam analysis written to custom-exam-analysis.",
    },
    attrSubtype: {
        type: "string",
        enum: [...ATTR_QA_SUBTYPES],
        description: "[create_card] Attribute Q&A subtype for template=attr-qa (default recite): direct / recite / dual.",
    },
    hint: {
        type: "string",
        maxLength: 500,
        description: "[create_card] Optional hint for template=attr-qa (subtype recite), written to custom-lv-hint.",
    },
};

export function createLvCardsCapabilityDefinition(api: LvCardsKernelApi): McpCapabilityDefinition {
    const prepared: Array<{ hash: string; entry: WriteBackupEntry; plan: WritePlan }> = [];
    const backupsById = new Map<string, WriteBackupEntry>();

    const broadcastCardsChanged = async (notice: McpCardsChangedNotice): Promise<boolean> => {
        try {
            const rpc = api.rpc;
            if (!rpc || typeof rpc.broadcast !== "function") return false;
            await rpc.broadcast(MCP_CARDS_CHANGED_EVENT, notice);
            return true;
        } catch {
            return false;
        }
    };

    const noticeBlockIDsOf = (entry: WriteBackupEntry): string[] => {
        if (Array.isArray(entry.createdBlockIDs) && entry.createdBlockIDs.length > 0) return [...entry.createdBlockIDs];
        if (entry.createdBlockID) return [entry.createdBlockID];
        if (entry.sourceBlockId) return [entry.sourceBlockId];
        return [];
    };

    function decrementCount(value: number): number {
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    async function prepareEntry(args: Record<string, any>, now: number): Promise<{ entry: WriteBackupEntry; plan: WritePlan; hash: string }> {
        const plan = await resolveWritePlan(api, args, now);
        const entry: WriteBackupEntry = {
            id: makeOpId(),
            action: "create_card",
            createdAt: now,
            status: "pending",
            template: plan.template,
            ...(plan.sourceBlockId ? { sourceBlockId: plan.sourceBlockId } : {}),
            ...(plan.notebookId ? { notebookID: plan.notebookId } : {}),
            deckID: plan.deck.id,
            deckName: plan.deck.name,
            beforeAttrs: plan.beforeAttrs,
            sourceIDs: [],
            cardIDs: [],
        };
        await saveJournalEntryStrict(api, entry);
        backupsById.set(entry.id, entry);
        return { entry, plan, hash: writeArgsHash(args) };
    }

    async function readStatsData(): Promise<Record<string, any>> {
        const now = Date.now();
        const revlog = await readRevlogStats(api, now);
        const native = await fetchNativeOverview(api, now);
        return {
            ...revlog,
            dueCount: native.dueCount,
            totalCards: native.totalCards,
            generatedAt: now,
        };
    }

    async function readDueSummaryData(): Promise<Record<string, any>> {
        const now = Date.now();
        const revlog = await readRevlogStats(api, now);
        const native = await fetchNativeOverview(api, now);
        return {
            unreviewedCount: native.dueCount,
            overdueCount: native.overdueCount,
            todayDueCount: native.todayDueCount,
            unreviewedNewCardCount: native.newCount,
            unreviewedOldCardCount: native.oldCount,
            todayReviewedCount: revlog.todayReviews + revlog.todayNew,
            totalCards: native.totalCards,
            updatedAt: new Date(now).toISOString(),
        };
    }

    async function readListDecksData(): Promise<Record<string, any>> {
        const now = Date.now();
        const decks = await listDecks(api, now);
        return {
            decks,
            total: decks.length,
            totalCards: decks.reduce((sum, deck) => sum + decrementCount(deck.cards), 0),
            totalDue: decks.reduce((sum, deck) => sum + decrementCount(deck.due), 0),
        };
    }

    async function readSearchCardsData(args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const page = Math.max(1, toPositiveInt(args.page, 1));
        const pageSize = Math.max(1, Math.min(100, toPositiveInt(args.pageSize, 20)));
        const rawRows = await loadCandidateCards(api, args, now);
        const rows: Array<Record<string, any>> = [];
        for (const raw of rawRows) {
            const row = normalizeCardRow(raw);
            if (row) rows.push(row);
        }
        const query = cleanString(args.query, 200).toLowerCase();
        if (query) await enrichBlockText(api, rows, 40);
        const matched = query
            ? rows.filter((row) => {
                const haystack = [
                    row.cardID,
                    row.sourceID,
                    row.blockID,
                    row.sourceTitle,
                    row.sourcePath,
                    row.front,
                    row.back,
                    row.blockText,
                    (row.tags || []).join(" "),
                ].join("\n").toLowerCase();
                return haystack.includes(query);
            })
            : rows;
        const start = (page - 1) * pageSize;
        const cards = matched.slice(start, start + pageSize).map((row) => ({
            cardID: row.cardID,
            sourceID: row.sourceID,
            blockID: row.blockID || undefined,
            sourceType: row.sourceType || undefined,
            title: row.sourceTitle || row.front || (row.blockText ? row.blockText.slice(0, 120) : ""),
            front: row.front || undefined,
            back: row.back || undefined,
            state: row.state || undefined,
            due: row.due,
            reps: row.reps,
            lapses: row.lapses,
            suspended: row.suspended,
            tags: row.tags,
        }));
        return {
            cards,
            total: matched.length,
            page,
            pageSize,
            hasMore: start + cards.length < matched.length,
        };
    }

    async function readQueryCardsData(args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const page = Math.max(1, toPositiveInt(args.page, 1));
        const pageSize = Math.max(1, Math.min(100, toPositiveInt(args.pageSize, 20)));
        const docID = cleanString(args.docId, 128);
        const tagID = cleanString(args.tag, 128);
        const status = cleanString(args.status, 32).toLowerCase();
        const predicates: Array<Record<string, unknown>> = [];
        if (docID) predicates.push({ operator: "predicate", field: "rootID", comparator: "equal", value: docID });
        if (tagID) predicates.push({ operator: "predicate", field: "tagID", comparator: "equal", value: tagID });
        if (status === "suspended") {
            predicates.push({ operator: "predicate", field: "suspended", comparator: "equal", value: true });
        } else if (status) {
            if (!["new", "learning", "review", "relearning"].includes(status)) {
                throw new LvKernelError("invalid_arguments", `Unknown query_cards status: ${status}`);
            }
            predicates.push({ operator: "predicate", field: "reviewState", comparator: "equal", value: status });
        }
        const query = predicates.length === 0
            ? { version: 1, root: { operator: "matchAll" } }
            : predicates.length === 1
                ? { version: 1, root: predicates[0] }
                : { version: 1, root: { operator: "and", children: predicates } };
        const res = await queryCardsPage(api, query, {
            now,
            includeInactive: false,
            includeSuspended: true,
            includeBuried: true,
            includePaused: true,
            includeConflicts: true,
            groupBySource: false,
            limit: pageSize,
            offset: (page - 1) * pageSize,
        });
        const rows: Array<Record<string, any>> = [];
        for (const raw of res.cards) {
            const row = normalizeCardRow(raw);
            if (row) rows.push(row);
        }
        const missingFront = rows.filter((row) => !row.front && row.blockID).slice(0, 20);
        if (missingFront.length > 0) await enrichBlockText(api, missingFront, 20);
        const normalizeState = (row: Record<string, any>): string => {
            if (row.suspended === true) return "suspended";
            const state = cleanString(row.state, 32).toLowerCase();
            if (["new", "learning", "review", "relearning"].includes(state)) return state;
            if (state === "1") return "learning";
            if (state === "2") return "review";
            return "new";
        };
        const excerptFront = (row: Record<string, any>): string => cleanString(
            String(row.front || row.blockText || row.sourceTitle || "")
                .replace(/<[^>]*>/g, " ")
                .replace(/==([^=]+)==/g, "$1")
                .replace(/[#>*_`~]/g, " ")
                .replace(/\s+/g, " "),
            120,
        );
        const items = rows.map((row) => {
            const dueNum = Number(row.due);
            return {
                id: row.cardID,
                front: excerptFront(row),
                state: normalizeState(row),
                due: Number.isFinite(dueNum) ? dueNum : null,
            };
        });
        const total = typeof res.total === "number" && Number.isFinite(res.total) && res.total >= 0
            ? res.total
            : (page - 1) * pageSize + items.length;
        return {
            items,
            total,
            page,
            pageSize,
            hasMore: page * pageSize < total,
        };
    }

    async function readSessionResultData(args: Record<string, any>): Promise<Record<string, any>> {
        const sessionID = cleanString(args.sessionId, 128);
        if (!sessionID) throw new LvKernelError("invalid_arguments", "sessionId is required");
        const raw = await readStorageJson(api, LV_CARDS_SESSION_RESULTS_FILE);
        const sessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
        const found = sessions.find((item: any) => cleanString(item?.sessionID, 128) === sessionID);
        if (!found) throw new LvKernelError("session_not_found", `Session result not found: ${sessionID}`);
        return {
            sessionID,
            reviewed: toFiniteNonNegative(found.reviewed) ?? 0,
            again: toFiniteNonNegative(found.again) ?? 0,
            hard: toFiniteNonNegative(found.hard) ?? 0,
            good: toFiniteNonNegative(found.good) ?? 0,
            easy: toFiniteNonNegative(found.easy) ?? 0,
            durationMs: toFiniteNonNegative(found.durationMs) ?? 0,
        };
    }

    async function readDailyTaskMarkdownData(args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const native = await fetchNativeOverview(api, now);
        const rawPrefix = cleanString(args.customPrefix, 80);
        const prefix = (rawPrefix || "记忆复习").replace(/[\r\n]+/g, " ");
        const dueCount = native.dueCount;
        const markdown = dueCount === 0
            ? `- [x] ${prefix}：今日已无待复习闪卡`
            : `- [ ] ${prefix}：今日待复习 ${dueCount} 张闪卡`;
        return { markdown, dueCount };
    }

    async function previewCreateCard(args: Record<string, any>): Promise<Record<string, any>> {
        const plan = await resolveWritePlan(api, args, Date.now());
        return {
            writesEnabled: true,
            dryRun: true,
            plan: planView(plan),
            warning: "No write was performed. Call create_card with dryRun:false and the same arguments plus confirmToken to execute.",
        };
    }

    async function backupCreateCard(args: Record<string, any>): Promise<WriteBackupEntry> {
        const { entry, plan, hash } = await prepareEntry(args, Date.now());
        prepared.push({ hash, entry, plan });
        return entry;
    }

    async function runCreateCard(args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const hash = writeArgsHash(args);
        let slot: { hash: string; entry: WriteBackupEntry; plan: WritePlan } | undefined;
        for (let i = prepared.length - 1; i >= 0; i--) {
            if (prepared[i].hash === hash) {
                slot = prepared.splice(i, 1)[0];
                break;
            }
        }
        if (!slot) {
            const fresh = await prepareEntry(args, now);
            slot = { hash, entry: fresh.entry, plan: fresh.plan };
        }
        const { entry, plan } = slot;
        backupsById.set(entry.id, entry);

        let mutationStarted = false;
        try {
            let blockIDs: string[] = [];
            if (plan.kind === "block") {
                blockIDs = [plan.blockID || ""].filter(Boolean);
                if (blockIDs.length !== 1) {
                    throw new LvKernelError("create_card_failed", "No source block available for card creation");
                }
            } else {
                mutationStarted = true;
                const markdown = plan.cardKind === "dual"
                    ? plan.blocks.map((block) => block.markdown).join("\n\n")
                    : plan.blocks[0].markdown;
                const docID = await kernelPost(api, "/api/filetree/createDocWithMd", {
                    notebook: plan.notebookId,
                    path: `/小驴闪卡/MCP卡片/${entry.id}`,
                    markdown,
                });
                const docIdStr = cleanString(typeof docID === "string" ? docID : "", 128);
                if (!docIdStr) {
                    throw new LvKernelError("create_doc_failed", "Kernel did not return a document id for the new card block");
                }
                entry.createdDocID = docIdStr;
                await saveJournalEntryBestEffort(api, entry);
                const children = await kernelPost(api, "/api/block/getChildBlocks", { id: docIdStr });
                const list = Array.isArray(children) ? children : [];
                const contentBlocks = list.filter((child: any) => child && (child.type === "p" || child.type === "l" || child.type === "h" || child.type === "s"));
                const needed = plan.blocks.length;
                if (plan.cardKind === "dual") {
                    blockIDs = contentBlocks.slice(0, needed).map((child: any) => cleanString(child?.id, 128)).filter(Boolean);
                    if (blockIDs.length !== needed) {
                        throw new LvKernelError("create_block_failed", `Created dual-card document yielded ${blockIDs.length} content block(s); expected ${needed}`);
                    }
                } else {
                    const first = contentBlocks[0] || list[0];
                    blockIDs = [cleanString(first?.id, 128)].filter(Boolean);
                    if (blockIDs.length !== 1) {
                        throw new LvKernelError("create_block_failed", "Created card document has no content block");
                    }
                }
                for (let index = 0; index < blockIDs.length; index++) {
                    const attrs = plan.blocks[index]?.attrs || {};
                    if (Object.keys(attrs).length > 0) {
                        await kernelPost(api, "/api/attr/setBlockAttrs", { id: blockIDs[index], attrs });
                    }
                }
                entry.createdBlockIDs = [...blockIDs];
                entry.createdBlockID = blockIDs[0];
                await saveJournalEntryBestEffort(api, entry);
            }

            mutationStarted = true;
            const createData = await kernelPost(api, "/api/flashcard/createQuickSources", {
                operationID: makeOpId(),
                blockIDs,
                createdAt: Date.now(),
            });
            const created = extractCreatedIds(createData);
            let sourceIDs = created.sourceIDs;
            let cardIDs = created.cardIDs;
            if (cardIDs.length === 0 || sourceIDs.length === 0 || (plan.cardKind === "dual" && cardIDs.length < blockIDs.length)) {
                const rows: any[] = [];
                for (const id of blockIDs) {
                    try {
                        rows.push(...(await queryBlockCards(api, id, Date.now())));
                    } catch {
                        // reconciled below
                    }
                }
                if (cardIDs.length === 0) {
                    cardIDs = rows.map((item: any) => cleanString(item?.card?.id ?? item?.id, 128)).filter(Boolean);
                } else if (plan.cardKind === "dual") {
                    for (const row of rows) {
                        const cid = cleanString(row?.card?.id ?? row?.id, 128);
                        if (cid && !cardIDs.includes(cid)) cardIDs.push(cid);
                    }
                }
                if (sourceIDs.length === 0) {
                    sourceIDs = rows.map((item: any) => cleanString(item?.card?.sourceID ?? item?.sourceID, 128)).filter(Boolean);
                }
            }
            cardIDs = [...new Set(cardIDs)];
            sourceIDs = [...new Set(sourceIDs)];
            if (cardIDs.length === 0) {
                throw new LvKernelError("create_card_failed", "Kernel did not return any created card id");
            }
            if (plan.cardKind === "dual" && cardIDs.length < blockIDs.length) {
                throw new LvKernelError("create_card_failed", `Dual card creation returned ${cardIDs.length} card(s); expected ${blockIDs.length}`);
            }
            entry.sourceIDs = sourceIDs;
            entry.cardIDs = cardIDs;
            entry.createdBlockIDs = [...blockIDs];
            entry.createdBlockID = blockIDs[0];
            await saveJournalEntryBestEffort(api, entry);

            await kernelPost(api, "/api/flashcard/setReviewSetMemberships", {
                operationID: makeOpId(),
                reviewSetID: plan.deck.id,
                cardIDs,
                mode: "include",
                changedAt: Date.now(),
            });

            const readbackCards: Array<{ cardID: string; found: boolean }> = [];
            for (const cardID of cardIDs) {
                readbackCards.push({ cardID, found: await cardEntityExists(api, cardID) });
            }
            if (readbackCards.some((item) => !item.found)) {
                throw new LvKernelError("readback_failed", "Created card could not be verified by readback");
            }
            const readbackBlocks: Array<{ blockID: string; attrs: Record<string, string> }> = [];
            for (let index = 0; index < blockIDs.length; index++) {
                const expected = plan.blocks[index]?.attrs || {};
                const expectedKeys = Object.keys(expected);
                if (expectedKeys.length === 0) continue;
                let got: any = {};
                try {
                    got = await kernelPost(api, "/api/attr/getBlockAttrs", { id: blockIDs[index] });
                } catch {
                    throw new LvKernelError("readback_failed", `Block attributes could not be read back for block ${blockIDs[index]}`);
                }
                const persisted: Record<string, string> = {};
                for (const key of expectedKeys) {
                    persisted[key] = isRecord(got) && got[key] !== undefined && got[key] !== null ? String(got[key]) : "";
                }
                readbackBlocks.push({ blockID: blockIDs[index], attrs: persisted });
                if (expectedKeys.some((key) => persisted[key] !== expected[key])) {
                    throw new LvKernelError("readback_failed", `Block attributes did not persist for block ${blockIDs[index]}`);
                }
            }
            let deckSummary: any = null;
            try {
                const sums = await kernelPost(api, "/api/flashcard/summarizeReviewSets", {
                    reviewSetIDs: [plan.deck.id],
                    now: Date.now(),
                });
                deckSummary = isRecord(sums?.summaries) ? sums.summaries[plan.deck.id] ?? null : null;
            } catch {
                deckSummary = null;
            }
            const readback = {
                cards: readbackCards,
                ...(readbackBlocks.length > 0 ? { blocks: readbackBlocks } : {}),
                deckSummary,
            };
            entry.status = "done";
            entry.completedAt = Date.now();
            entry.readback = readback;
            backupsById.set(entry.id, entry);
            await saveJournalEntryBestEffort(api, entry);
            const broadcastSent = await broadcastCardsChanged(buildMcpCardsChangedNotice({
                action: "create_card",
                cardIDs,
                sourceIDs,
                deckID: plan.deck.id,
                blockIDs,
                ...(entry.createdDocID ? { docID: entry.createdDocID } : {}),
                changedAt: Date.now(),
            }));
            return {
                created: {
                    sourceIDs,
                    cardIDs,
                    blockID: blockIDs[0],
                    ...(plan.cardKind === "dual" ? { blockIDs } : {}),
                    ...(entry.createdDocID ? { docID: entry.createdDocID } : {}),
                },
                template: plan.template,
                ...(plan.examType ? { examType: plan.examType } : {}),
                ...(plan.normalized ? { normalized: plan.normalized } : {}),
                deck: { id: plan.deck.id, name: plan.deck.name },
                backupId: entry.id,
                writesEnabled: true,
                broadcast: { event: MCP_CARDS_CHANGED_EVENT, sent: broadcastSent },
                readback,
            };
        } catch (error) {
            let cleanupHappened = false;
            if (mutationStarted || entry.createdDocID || entry.cardIDs.length > 0 || entry.sourceIDs.length > 0) {
                try {
                    entry.rollbackResult = { ...(await rollbackEntry(api, entry)) };
                    cleanupHappened = true;
                } catch {
                    // keep the original error
                }
            }
            entry.status = "failed";
            entry.error = redactSensitiveText(safeErrorMessage(error), 300);
            await saveJournalEntryBestEffort(api, entry);
            if (cleanupHappened) {
                await broadcastCardsChanged(buildMcpCardsChangedNotice({
                    action: "rollback_create_card",
                    cardIDs: entry.cardIDs ?? [],
                    sourceIDs: entry.sourceIDs ?? [],
                    deckID: entry.deckID,
                    blockIDs: noticeBlockIDsOf(entry),
                    ...(entry.createdDocID ? { docID: entry.createdDocID } : {}),
                    changedAt: Date.now(),
                }));
            }
            throw error;
        }
    }

    async function rollbackCreateCard(
        _args: Record<string, unknown>,
        _ctx: McpActionContext,
        record: McpRollbackRecord,
    ): Promise<Record<string, any>> {
        let entry = isRecord(record.backup) ? (record.backup as unknown as WriteBackupEntry) : undefined;
        if (!entry || typeof entry.id !== "string" || !entry.id) {
            throw new LvKernelError("rollback_token_not_found", "rollbackToken backup record is missing or invalid");
        }
        if (!backupsById.has(entry.id)) backupsById.set(entry.id, entry);
        if (entry.status === "rolledBack") {
            return {
                rolledBack: true,
                alreadyRolledBack: true,
                backupId: entry.id,
                removedCardIDs: entry.cardIDs ?? [],
                removedSourceIDs: entry.sourceIDs ?? [],
            };
        }
        const outcome = await rollbackEntry(api, entry);
        entry.rollbackResult = { ...outcome };
        if (!outcome.cardsGone) {
            entry.status = "failed";
            entry.error = redactSensitiveText(`rollback incomplete; remaining card ids: ${outcome.remainingCardIDs.join(", ")}`, 300);
            backupsById.set(entry.id, entry);
            await saveJournalEntryBestEffort(api, entry);
            throw new LvKernelError("rollback_incomplete", entry.error);
        }
        entry.status = "rolledBack";
        entry.rolledBackAt = Date.now();
        backupsById.set(entry.id, entry);
        await saveJournalEntryBestEffort(api, entry);
        const broadcastSent = await broadcastCardsChanged(buildMcpCardsChangedNotice({
            action: "rollback_create_card",
            cardIDs: entry.cardIDs ?? [],
            sourceIDs: entry.sourceIDs ?? [],
            deckID: entry.deckID,
            blockIDs: noticeBlockIDsOf(entry),
            ...(entry.createdDocID ? { docID: entry.createdDocID } : {}),
            changedAt: Date.now(),
        }));
        return {
            rolledBack: true,
            backupId: entry.id,
            removedCardIDs: outcome.removedCardIDs,
            removedSourceIDs: outcome.removedSourceIDs,
            ...(outcome.deletedDocID ? { deletedDocID: outcome.deletedDocID } : {}),
            ...(outcome.deletedBlockID ? { deletedBlockID: outcome.deletedBlockID } : {}),
            attrsRestored: outcome.attrsRestored,
            readback: { cardsGone: outcome.cardsGone },
            broadcast: { event: MCP_CARDS_CHANGED_EVENT, sent: broadcastSent },
        };
    }

    return {
        name: LV_CARDS_CAPABILITY_NAME,
        title: "小驴闪卡",
        description:
            "小驴闪卡领域能力（1 个 action 路由工具）。[read] stats / due_summary / list_decks / search_cards / daily_task_markdown / query_cards / session_result 只读；" +
            "[write] create_card / rollback_create_card 默认关闭，需用户在闪卡设置中显式开启 MCP 写入（mcpWritesEnabled=true）。" +
            "create_card 必须先用 dryRun:true 获取 confirmToken 预览（不写入），再以 dryRun:false + confirmToken 确认写入；写前备份到插件 storage，写后回读，并广播前端刷新，可用返回的 rollbackToken 调用 rollback_create_card 回滚。" +
            "写入前统一过闪卡入组答案门禁（validateCardEntry），支持 content 模板（auto/qa/cloze/choice/superblock/formula/sequence/attr-qa/dual）与结构化题型 single/multiple/judge/fill（选项 2–10，答案归一化），并检查已有卡/重复/近似重复；" +
            "content 路径必须显式指定 notebookId 或在闪卡设置 targetNotebookId 中配置目标笔记本（两者冲突时拒绝）。" +
            "不执行任意 SQL、文件读写或脚本操作；不修改既有原文 Markdown 内容。",
        properties: LV_CARDS_PROPERTIES,
        storage: api.storage as any,
        logger: api.logger as any,
        settingsPath: LV_CARDS_SETTINGS_FILE,
        writeEnabledKey: "mcpWritesEnabled",
        writeEnabledDefault: false,
        confirmTtlMs: LV_CARDS_CONFIRM_TTL_MS,
        rollbackActionName: "rollback_create_card",
        exposeRollbackAction: true,
        actions: {
            stats: {
                description: "[read] 今日复习/新卡/遗忘统计、连续天数与到期总数。",
                effects: { localRead: true },
                run: () => readStatsData(),
            },
            due_summary: {
                description: "[read] 今日到期摘要：待复习、新卡、旧卡、今日已复习与总卡数。",
                effects: { localRead: true },
                run: () => readDueSummaryData(),
            },
            list_decks: {
                description: "[read] 列出原生复习卡组（id/名称/卡片数/到期数）。",
                effects: { localRead: true },
                run: () => readListDecksData(),
            },
            search_cards: {
                description: "[read] 按 query/tag/deck 搜索卡片摘要（分页，只读）。",
                effects: { localRead: true },
                run: (args) => readSearchCardsData(args),
            },
            daily_task_markdown: {
                description: "[read] 生成今日复习待办 Markdown 复选框行（只读）。",
                effects: { localRead: true },
                run: (args) => readDailyTaskMarkdownData(args),
            },
            query_cards: {
                description: "[read] 按文档/标签/状态查询卡片最小摘要（id/正面摘要/状态/到期，分页只读，对齐前端桥 queryCards）。",
                effects: { localRead: true },
                run: (args) => readQueryCardsData(args),
            },
            session_result: {
                description: "[read] 按 sessionId 读取最近会话结果（复习张数与四档计数，对齐前端桥 getSessionResult）。",
                effects: { localRead: true },
                run: (args) => readSessionResultData(args),
            },
            create_card: {
                description: "[write] 创建闪卡（默认 dryRun 只预览并返回 confirmToken；确认需 dryRun:false + confirmToken）。写前备份、写后回读、支持回滚；需开启 mcpWritesEnabled。",
                effects: { localRead: true, localWrite: true },
                preview: (args) => previewCreateCard(args),
                backup: (args) => backupCreateCard(args),
                run: (args) => runCreateCard(args),
                readback: (_args, result) => (isRecord(result) && isRecord(result.readback) ? result.readback : { skipped: true }),
                rollback: (args, ctx, record) => rollbackCreateCard(args, ctx, record),
            },
        },
    };
}

export async function registerLvCardsCapability(api: LvCardsKernelApi): Promise<any> {
    if (!api.agent || typeof api.agent.registerCapability !== "function") {
        throw new Error("siyuan.agent.registerCapability is unavailable");
    }
    const registration = await registerKernelMcpCapability(api as any, createLvCardsCapabilityDefinition(api));
    return registration.registered;
}

export async function unregisterLvCardsCapability(api: LvCardsKernelApi): Promise<void> {
    try {
        await unregisterKernelMcpCapability(api as any, LV_CARDS_CAPABILITY_NAME);
    } catch {
        // Plugin stop/error also clears registered capabilities on the kernel side.
    }
}

export function createLvCardsHandler(api: LvCardsKernelApi): (args: Record<string, any>) => Promise<Record<string, any>> {
    return createKernelMcpRuntime(createLvCardsCapabilityDefinition(api)).handler;
}
