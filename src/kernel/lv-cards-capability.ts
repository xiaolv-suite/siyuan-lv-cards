/**
 * 小驴闪卡 MCP POC：内核插件 Agent capability `lv_cards`。
 *
 * 运行在思源 3.9+ 内核 goja 沙箱（无 DOM / localStorage / Node 内置模块）：
 * - 只读 actions：stats / due_summary / list_decks / search_cards / daily_task_markdown
 * - 写 actions：create_card / rollback_create_card（默认关闭，需用户在闪卡设置中显式开启）
 * - 统一信封：{ ok, action, data?, error?, code?, dryRun? }
 * - create_card 必须 dryRun:true 预览拿 confirmToken，再 dryRun:false + confirmToken 才落盘；
 *   写前将快照写入 petal storage `mcp-write-backups.json` 并验证，写后回读，可用 rollbackToken 回滚。
 * - 不执行任意 SQL / 文件 / 脚本；所有思源 API 均为固定只读或受控白名单端点。
 *
 * 本文件零 DOM 依赖，便于单测直接注入 mock KernelApi，也便于随 `kernel.js` 打包。
 */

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
export const LV_CARDS_CONFIRM_TTL_MS = 5 * 60 * 1000;

export const LV_CARDS_READ_ACTIONS = [
    "stats",
    "due_summary",
    "list_decks",
    "search_cards",
    "daily_task_markdown",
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

const ALLOWED_ARGS = new Set([
    "action",
    "query",
    "deckId",
    "deckName",
    "tag",
    "page",
    "pageSize",
    "customPrefix",
    "sourceBlockId",
    "content",
    "dryRun",
    "confirmToken",
    "rollbackToken",
]);

export const LV_CARDS_ACTION_EFFECTS: Record<string, { localRead?: boolean; localWrite?: boolean }> = {
    stats: { localRead: true },
    due_summary: { localRead: true },
    list_decks: { localRead: true },
    search_cards: { localRead: true },
    daily_task_markdown: { localRead: true },
    create_card: { localRead: true, localWrite: true },
    rollback_create_card: { localRead: true, localWrite: true },
};

export const LV_CARDS_INPUT_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        action: {
            type: "string",
            enum: [...LV_CARDS_ACTIONS],
            description: "Action to run. [read] stats, due_summary, list_decks, search_cards, daily_task_markdown; [write] create_card, rollback_create_card.",
        },
        query: { type: "string", maxLength: 200, description: "[search_cards] Optional text filter matched against card text / source title / ids." },
        deckId: { type: "string", maxLength: 128, description: "Deck (reviewSet) id. Used by list_decks/search_cards/create_card." },
        deckName: { type: "string", maxLength: 128, description: "Existing deck name. Alternative to deckId for search_cards/create_card." },
        tag: { type: "string", maxLength: 128, description: "[search_cards] Optional tag id filter." },
        page: { type: "integer", minimum: 1, maximum: 100000, description: "[search_cards] 1-based page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "[search_cards] Page size (default 20, max 50)." },
        customPrefix: { type: "string", maxLength: 80, description: "[daily_task_markdown] Optional checkbox prefix (default 记忆复习)." },
        sourceBlockId: {
            type: "string",
            maxLength: 128,
            description: "[create_card] Existing SiYuan block id to create the card from. Provide exactly one of sourceBlockId or content.",
        },
        content: {
            type: "string",
            maxLength: 8000,
            description: "[create_card] Markdown card content (question/answer, e.g. 题干:: 答案) to create a new card block in the target notebook. Provide exactly one of sourceBlockId or content.",
        },
        dryRun: {
            type: "boolean",
            description: "[create_card] Defaults to true: validate and return a preview without writing. Must be explicitly false together with confirmToken to execute the write.",
        },
        confirmToken: {
            type: "string",
            maxLength: 128,
            description: "[create_card] Token returned by a prior dryRun:true preview for the exact same arguments.",
        },
        rollbackToken: {
            type: "string",
            maxLength: 128,
            description: "[rollback_create_card] rollbackToken returned by a completed create_card.",
        },
    },
    required: ["action"],
    additionalProperties: false,
};

export const LV_CARDS_CAPABILITY_CONFIG: Record<string, unknown> = {
    title: "小驴闪卡",
    description:
        "小驴闪卡领域能力（1 个 action 路由工具）。[read] stats / due_summary / list_decks / search_cards / daily_task_markdown 只读；" +
        "[write] create_card / rollback_create_card 默认关闭，需用户在闪卡设置中显式开启 MCP 写入（mcpWritesEnabled=true）。" +
        "create_card 必须先用 dryRun:true 获取 confirmToken 预览（不写入），再以 dryRun:false + confirmToken 确认写入；写前备份到插件 storage，写后回读，可用返回的 rollbackToken 调用 rollback_create_card 回滚。" +
        "不执行任意 SQL、文件读写或脚本操作；不修改既有原文 Markdown 内容。",
    inputSchema: LV_CARDS_INPUT_SCHEMA,
    effects: { localRead: true, localWrite: true },
    actionEffects: LV_CARDS_ACTION_EFFECTS,
};

export class LvKernelError extends Error {
    public readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "LvKernelError";
        this.code = code;
    }
}

interface PendingConfirm {
    action: "create_card";
    argsHash: string;
    expiresAt: number;
}

interface WriteBackupEntry {
    id: string;
    rollbackToken: string;
    action: "create_card";
    createdAt: number;
    completedAt?: number;
    rolledBackAt?: number;
    status: "pending" | "done" | "failed" | "rolledBack";
    sourceBlockId?: string;
    createdDocID?: string;
    createdBlockID?: string;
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

function fail(action: string, code: string, error: string, details?: Record<string, unknown>): Record<string, any> {
    return {
        ok: false,
        action,
        code,
        error,
        ...(details ? { details } : {}),
    };
}

function ok(action: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, any> {
    return {
        ok: true,
        action,
        data,
        ...extra,
    };
}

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
    let text = "";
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

async function isMcpWritesEnabled(api: LvCardsKernelApi): Promise<boolean> {
    const settings = await readSettings(api);
    return settings.mcpWritesEnabled === true;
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
    return { dueCount, newCount, oldCount, totalCards };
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

function stripIalAndTrim(kramdown: string): string {
    return String(kramdown ?? "")
        .split(/\r?\n/)
        .filter((line) => !/^\{:\s/.test(line.trim()))
        .join("\n")
        .replace(/\s+/g, " ")
        .trim();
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
        let batch: any[] = [];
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

function makeToken(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
}

function writeArgsHash(args: Record<string, any>): string {
    const sourceBlockId = cleanString(args.sourceBlockId, 128);
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const deckId = cleanString(args.deckId, 128);
    const deckName = cleanString(args.deckName, 128);
    return JSON.stringify([sourceBlockId, content, deckId, deckName]);
}

interface WritePlan {
    kind: "block" | "content";
    sourceBlockId?: string;
    content?: string;
    blockID?: string;
    notebookId?: string;
    notebookName?: string;
    deck: DeckInfo;
    preview: string;
    beforeAttrs: Record<string, string | null>;
}

async function resolveTargetNotebook(api: LvCardsKernelApi): Promise<{ id: string; name: string }> {
    const settings = await readSettings(api);
    const targetID = cleanString(settings.targetNotebookId, 128);
    const res = await kernelPost(api, "/api/notebook/lsNotebooks", {});
    const list = Array.isArray(res?.notebooks) ? res.notebooks : [];
    const eligible = list.filter((nb: any) => isRecord(nb) && nb.id && !nb.closed && !nb.encrypted);
    if (targetID) {
        const matched = eligible.find((nb: any) => String(nb.id) === targetID);
        if (matched) return { id: String(matched.id), name: String(matched.name ?? "") };
        throw new LvKernelError("target_notebook_unavailable", "Configured targetNotebookId is unavailable or encrypted");
    }
    if (eligible.length === 0) {
        throw new LvKernelError("no_target_notebook", "No writable notebook is available for creating card content");
    }
    return { id: String(eligible[0].id), name: String(eligible[0].name ?? "") };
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
        let kramdown = "";
        try {
            const block = await kernelPost(api, "/api/block/getBlockKramdown", { id: sourceBlockId });
            kramdown = String(block?.kramdown ?? "");
        } catch (error) {
            throw new LvKernelError("source_block_unavailable", `Source block cannot be read: ${safeErrorMessage(error)}`);
        }
        if (!kramdown.trim()) {
            throw new LvKernelError("source_block_unavailable", "Source block is empty or does not exist");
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
        let attrs: Record<string, any> = {};
        try {
            attrs = await kernelPost(api, "/api/attr/getBlockAttrs", { id: sourceBlockId });
        } catch {
            attrs = {};
        }
        return {
            kind: "block",
            sourceBlockId,
            blockID: sourceBlockId,
            deck,
            preview: stripIalAndTrim(kramdown).slice(0, 160),
            beforeAttrs: customAttrsOf(attrs),
        };
    }

    const notebook = await resolveTargetNotebook(api);
    return {
        kind: "content",
        content,
        notebookId: notebook.id,
        notebookName: notebook.name,
        deck,
        preview: content.replace(/\s+/g, " ").trim().slice(0, 160),
        beforeAttrs: {},
    };
}

async function readJournalEntries(api: LvCardsKernelApi): Promise<WriteBackupEntry[]> {
    const raw = await readStorageJson(api, LV_CARDS_BACKUP_FILE);
    const entries = isRecord(raw) && Array.isArray(raw.entries) ? raw.entries : [];
    return entries.filter((entry: any) => isRecord(entry) && typeof entry.id === "string");
}

async function saveJournalEntryStrict(api: LvCardsKernelApi, entry: WriteBackupEntry): Promise<void> {
    const entries = await readJournalEntries(api);
    const next = entries.filter((item) => item.id !== entry.id);
    next.push({ ...entry });
    await writeStorageJson(api, LV_CARDS_BACKUP_FILE, { version: 1, entries: next.slice(-50) });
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
        await writeStorageJson(api, LV_CARDS_BACKUP_FILE, { version: 1, entries: next.slice(-50) });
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
                if (entry.createdBlockID) {
                    try {
                        await kernelPost(api, "/api/block/deleteBlock", { id: entry.createdBlockID });
                        deletedBlockID = entry.createdBlockID;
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

export function createLvCardsHandler(api: LvCardsKernelApi): (args: Record<string, any>) => Promise<Record<string, any>> {
    const pending = new Map<string, PendingConfirm>();
    const backupsById = new Map<string, WriteBackupEntry>();
    const backupsByToken = new Map<string, WriteBackupEntry>();

    const prunePending = (now: number) => {
        for (const [token, item] of pending) {
            if (item.expiresAt < now) pending.delete(token);
        }
    };

    const requireWritesEnabled = async (action: string): Promise<void> => {
        if (await isMcpWritesEnabled(api)) return;
        throw new LvKernelError(
            "mcp_writes_disabled",
            `${action} 被拒绝：MCP 写入默认关闭。请在「思源设置 → 小驴闪卡 → 数据 → 允许外部 MCP 写入（实验）」开启并保存（settings.json 中 mcpWritesEnabled=true）后重试。`,
        );
    };

    async function handleStats(action: string): Promise<Record<string, any>> {
        const now = Date.now();
        const revlog = await readRevlogStats(api, now);
        const native = await fetchNativeOverview(api, now);
        return ok(action, {
            ...revlog,
            dueCount: native.dueCount,
            totalCards: native.totalCards,
            generatedAt: now,
        });
    }

    async function handleDueSummary(action: string): Promise<Record<string, any>> {
        const now = Date.now();
        const revlog = await readRevlogStats(api, now);
        const native = await fetchNativeOverview(api, now);
        return ok(action, {
            unreviewedCount: native.dueCount,
            unreviewedNewCardCount: native.newCount,
            unreviewedOldCardCount: native.oldCount,
            todayReviewedCount: revlog.todayReviews + revlog.todayNew,
            totalCards: native.totalCards,
            updatedAt: new Date(now).toISOString(),
        });
    }

    async function handleListDecks(action: string): Promise<Record<string, any>> {
        const now = Date.now();
        const decks = await listDecks(api, now);
        return ok(action, {
            decks,
            total: decks.length,
            totalCards: decks.reduce((sum, deck) => sum + decrementCount(deck.cards), 0),
            totalDue: decks.reduce((sum, deck) => sum + decrementCount(deck.due), 0),
        });
    }

    function decrementCount(value: number): number {
        return Number.isFinite(value) && value > 0 ? value : 0;
    }

    async function handleSearchCards(action: string, args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const page = Math.max(1, toPositiveInt(args.page, 1));
        const pageSize = Math.max(1, Math.min(50, toPositiveInt(args.pageSize, 20)));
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
        return ok(action, {
            cards,
            total: matched.length,
            page,
            pageSize,
            hasMore: start + cards.length < matched.length,
        });
    }

    async function handleDailyTaskMarkdown(action: string, args: Record<string, any>): Promise<Record<string, any>> {
        const now = Date.now();
        const native = await fetchNativeOverview(api, now);
        const rawPrefix = cleanString(args.customPrefix, 80);
        const prefix = (rawPrefix || "记忆复习").replace(/[\r\n]+/g, " ");
        const dueCount = native.dueCount;
        const markdown = dueCount === 0
            ? `- [x] ${prefix}：今日已无待复习闪卡`
            : `- [ ] ${prefix}：今日待复习 ${dueCount} 张闪卡`;
        return ok(action, { markdown, dueCount });
    }

    async function handleCreateCard(action: string, args: Record<string, any>, now: number): Promise<Record<string, any>> {
        await requireWritesEnabled(action);
        const dryRun = args.dryRun !== false;
        const argsHash = writeArgsHash(args);
        if (dryRun) {
            prunePending(now);
            const plan = await resolveWritePlan(api, args, now);
            const token = makeToken("lvconf");
            const expiresAt = now + LV_CARDS_CONFIRM_TTL_MS;
            pending.set(token, { action: "create_card", argsHash, expiresAt });
            return ok(action, {
                writesEnabled: true,
                dryRun: true,
                plan: {
                    sourceType: plan.kind,
                    ...(plan.sourceBlockId ? { sourceBlockId: plan.sourceBlockId } : {}),
                    ...(plan.kind === "content" ? { notebookId: plan.notebookId, notebookName: plan.notebookName } : {}),
                    preview: plan.preview,
                    deck: { id: plan.deck.id, name: plan.deck.name },
                    backupFile: LV_CARDS_BACKUP_FILE,
                    writeRequired: true,
                },
                confirmToken: token,
                expiresAt: new Date(expiresAt).toISOString(),
                warning: "No write was performed. Call create_card with dryRun:false and the same arguments plus confirmToken to execute.",
            }, { dryRun: true });
        }

        const token = cleanString(args.confirmToken, 128);
        if (!token) {
            throw new LvKernelError("confirm_required", "dryRun:false requires confirmToken returned by a prior dryRun:true preview");
        }
        const pendingRecord = pending.get(token);
        if (!pendingRecord) {
            throw new LvKernelError("confirm_token_invalid", "confirmToken is invalid or already used; run dryRun:true again");
        }
        pending.delete(token);
        if (now > pendingRecord.expiresAt) {
            throw new LvKernelError("confirm_token_expired", "confirmToken has expired; run dryRun:true again");
        }
        if (pendingRecord.argsHash !== argsHash) {
            throw new LvKernelError("confirm_token_mismatch", "Arguments differ from the dryRun preview; run dryRun:true again");
        }
        const plan = await resolveWritePlan(api, args, now);

        const entry: WriteBackupEntry = {
            id: makeOpId(),
            rollbackToken: makeToken("lvrb"),
            action: "create_card",
            createdAt: now,
            status: "pending",
            ...(plan.sourceBlockId ? { sourceBlockId: plan.sourceBlockId } : {}),
            deckID: plan.deck.id,
            deckName: plan.deck.name,
            beforeAttrs: plan.beforeAttrs,
            sourceIDs: [],
            cardIDs: [],
        };
        await saveJournalEntryStrict(api, entry);
        backupsById.set(entry.id, entry);
        backupsByToken.set(entry.rollbackToken, entry);

        let mutationStarted = false;
        try {
            let blockID = plan.blockID || "";
            if (plan.kind === "content") {
                mutationStarted = true;
                const docID = await kernelPost(api, "/api/filetree/createDocWithMd", {
                    notebook: plan.notebookId,
                    path: `/小驴闪卡/MCP卡片/${entry.id}`,
                    markdown: plan.content,
                });
                const docIdStr = cleanString(typeof docID === "string" ? docID : "", 128);
                if (!docIdStr) {
                    throw new LvKernelError("create_doc_failed", "Kernel did not return a document id for the new card block");
                }
                entry.createdDocID = docIdStr;
                await saveJournalEntryBestEffort(api, entry);
                const children = await kernelPost(api, "/api/block/getChildBlocks", { id: docIdStr });
                const list = Array.isArray(children) ? children : [];
                const first = list.find((child: any) => child && (child.type === "p" || child.type === "l" || child.type === "h")) || list[0];
                blockID = cleanString(first?.id, 128);
                if (!blockID) {
                    throw new LvKernelError("create_block_failed", "Created card document has no content block");
                }
                entry.createdBlockID = blockID;
                await saveJournalEntryBestEffort(api, entry);
            }

            if (!blockID) {
                throw new LvKernelError("create_card_failed", "No source block available for card creation");
            }
            if (plan.kind === "block") {
                const existing = await queryBlockCards(api, blockID, now);
                if (existing.length > 0) {
                    throw new LvKernelError("already_has_card", "Source block gained a card after preview; run dryRun:true again");
                }
            }
            mutationStarted = true;
            const createData = await kernelPost(api, "/api/flashcard/createQuickSources", {
                operationID: makeOpId(),
                blockIDs: [blockID],
                createdAt: Date.now(),
            });
            const created = extractCreatedIds(createData);
            let sourceIDs = created.sourceIDs;
            let cardIDs = created.cardIDs;
            let rows: any[] = [];
            if (cardIDs.length === 0 || sourceIDs.length === 0) {
                rows = await queryBlockCards(api, blockID, Date.now());
                if (cardIDs.length === 0) {
                    cardIDs = rows
                        .map((item: any) => cleanString(item?.card?.id ?? item?.id, 128))
                        .filter(Boolean);
                }
                if (sourceIDs.length === 0) {
                    sourceIDs = rows
                        .map((item: any) => cleanString(item?.card?.sourceID ?? item?.sourceID, 128))
                        .filter(Boolean);
                }
            }
            if (cardIDs.length === 0) {
                throw new LvKernelError("create_card_failed", "Kernel did not return any created card id");
            }
            entry.sourceIDs = sourceIDs;
            entry.cardIDs = cardIDs;
            entry.createdBlockID = blockID;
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
            entry.status = "done";
            entry.completedAt = Date.now();
            entry.readback = { cards: readbackCards, deckSummary };
            backupsById.set(entry.id, entry);
            backupsByToken.set(entry.rollbackToken, entry);
            await saveJournalEntryBestEffort(api, entry);
            return ok(action, {
                created: {
                    sourceIDs,
                    cardIDs,
                    blockID,
                    ...(entry.createdDocID ? { docID: entry.createdDocID } : {}),
                },
                deck: { id: plan.deck.id, name: plan.deck.name },
                readback: entry.readback,
                backupId: entry.id,
                rollbackToken: entry.rollbackToken,
                writesEnabled: true,
            }, { dryRun: false });
        } catch (error) {
            if (mutationStarted || entry.createdDocID || entry.cardIDs.length > 0 || entry.sourceIDs.length > 0) {
                try {
                    entry.rollbackResult = { ...(await rollbackEntry(api, entry)) };
                } catch {
                    // keep the original error
                }
            }
            entry.status = "failed";
            entry.error = safeErrorMessage(error);
            await saveJournalEntryBestEffort(api, entry);
            throw error;
        }
    }

    async function handleRollbackCreateCard(action: string, args: Record<string, any>): Promise<Record<string, any>> {
        await requireWritesEnabled(action);
        const rollbackToken = cleanString(args.rollbackToken, 128);
        if (!rollbackToken) {
            throw new LvKernelError("invalid_arguments", "rollback_create_card requires rollbackToken");
        }
        let entry = backupsByToken.get(rollbackToken);
        if (!entry) {
            const entries = await readJournalEntries(api);
            const found = entries.find((item) => item.rollbackToken === rollbackToken);
            if (found) entry = found;
        }
        if (!entry) {
            throw new LvKernelError("rollback_token_not_found", "rollbackToken does not match any recorded create_card backup");
        }
        if (entry.status === "rolledBack") {
            return ok(action, {
                rolledBack: true,
                alreadyRolledBack: true,
                backupId: entry.id,
                removedCardIDs: entry.cardIDs ?? [],
                removedSourceIDs: entry.sourceIDs ?? [],
            });
        }
        const outcome = await rollbackEntry(api, entry);
        entry.rollbackResult = { ...outcome };
        if (!outcome.cardsGone) {
            entry.status = outcome.deletedDocID ? "failed" : "failed";
            entry.error = `rollback incomplete; remaining card ids: ${outcome.remainingCardIDs.join(", ")}`;
            backupsByToken.set(entry.rollbackToken, entry);
            await saveJournalEntryBestEffort(api, entry);
            throw new LvKernelError("rollback_incomplete", entry.error);
        }
        entry.status = "rolledBack";
        entry.rolledBackAt = Date.now();
        backupsByToken.set(entry.rollbackToken, entry);
        backupsById.set(entry.id, entry);
        await saveJournalEntryBestEffort(api, entry);
        return ok(action, {
            rolledBack: true,
            backupId: entry.id,
            removedCardIDs: outcome.removedCardIDs,
            removedSourceIDs: outcome.removedSourceIDs,
            deletedDocID: outcome.deletedDocID || undefined,
            deletedBlockID: outcome.deletedBlockID || undefined,
            attrsRestored: outcome.attrsRestored,
            readback: { cardsGone: outcome.cardsGone },
        });
    }

    return async (args: Record<string, any>): Promise<Record<string, any>> => {
        const input = isRecord(args) ? args : {};
        const action = cleanString(input.action, 64);
        if (!action || !(LV_CARDS_ACTIONS as readonly string[]).includes(action)) {
            return fail(action || "unknown", "invalid_action", `Unsupported action. Allowed: ${LV_CARDS_ACTIONS.join(", ")}`);
        }
        for (const key of Object.keys(input)) {
            if (!ALLOWED_ARGS.has(key)) {
                return fail(action, "invalid_arguments", `Unknown argument: ${key}`);
            }
        }
        const now = Date.now();
        try {
            switch (action) {
                case "stats":
                    return await handleStats(action);
                case "due_summary":
                    return await handleDueSummary(action);
                case "list_decks":
                    return await handleListDecks(action);
                case "search_cards":
                    return await handleSearchCards(action, input);
                case "daily_task_markdown":
                    return await handleDailyTaskMarkdown(action, input);
                case "create_card":
                    return await handleCreateCard(action, input, now);
                case "rollback_create_card":
                    return await handleRollbackCreateCard(action, input);
                default:
                    return fail(action, "invalid_action", `Unsupported action: ${action}`);
            }
        } catch (error) {
            const code = error instanceof LvKernelError ? error.code : "capability_failed";
            return fail(action, code, safeErrorMessage(error));
        }
    };
}

export async function registerLvCardsCapability(api: LvCardsKernelApi): Promise<any> {
    if (!api.agent || typeof api.agent.registerCapability !== "function") {
        throw new Error("siyuan.agent.registerCapability is unavailable");
    }
    const handler = createLvCardsHandler(api);
    return await api.agent.registerCapability(LV_CARDS_CAPABILITY_NAME, LV_CARDS_CAPABILITY_CONFIG, handler);
}

export async function unregisterLvCardsCapability(api: LvCardsKernelApi): Promise<void> {
    try {
        await api.agent?.unregisterCapability?.(LV_CARDS_CAPABILITY_NAME);
    } catch {
        // Plugin stop/error also clears registered capabilities on the kernel side.
    }
}
