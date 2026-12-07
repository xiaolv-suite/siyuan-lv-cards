/**
 * AT-4 due 共享缓存实例（进程级单例）：badge 心跳、总览刷新、挑战/配对进场、
 * 每日提醒等轻量读取统一走这里；复习会话的 loadQueue 带本场 reviewedIDs 且逐卡变化，
 * 保持直连不经缓存。条目按 scope key（""=全部卡包，"deck:x"，"notebook:y"，"tree:z"）隔离。
 * 失效时机（invalidate）：appendRevlog（插件/原生评分漏斗）、cards-created、改期（batchSetRiffCardsDueTime）。
 */
import { fetchSyncPost } from "siyuan";
import { addRiffCards as kernelAddRiffCards, getRiffDueCardsForScope, type RiffDueCard, type RiffDueCardsData } from "./riff";
import { createDueCache } from "../libs/due-cache";
import * as siyuanApi from "./siyuan";
import { flushTransaction, getBlockAttrs, getBlockMarkdown, SQL_QUERY_CHUNK_SIZE, SQL_QUERY_CONCURRENCY, sqlQuery } from "./siyuan";
import { hasQuestionContent, parseSuperBlockMarkdown, validateFlashcardMarkdown } from "../core/flashcard-quality";
import { hasDelimitedQa } from "../core/delimited-qa";
import { validateCardEntries, type CardEntryDecision } from "../core/card-entry-gate";
import { isBlockFlashcardExcluded } from "../core/block-attributes";
import { mapChunksOrdered } from "../core/query-chunks";
import { resolveV2Track, type FlashcardV2State } from "./v2-contract";
import {
    hasV2TransportAvailable,
    isV2Active,
    queryCardsDualTrack,
    summarizeV2OverviewDualTrack,
} from "./v2-adapter";
import { requestWithPolicy } from "../libs/request";
import { unwrapKernelData } from "../libs/kernel-response";

let dueV2StateProvider: (() => FlashcardV2State | null) | null = null;

export interface ActiveReviewSessionSnapshot {
    scopeKey?: string;
    reviewedIDs: string[];
    skippedIDs: string[];
    remainingCards?: RiffDueCard[];
}

let activeReviewSessionProvider: (() => ActiveReviewSessionSnapshot | null) | null = null;

export function setDueV2StateProvider(provider: (() => FlashcardV2State | null) | null): void {
    dueV2StateProvider = provider;
}

export function setActiveReviewSessionProvider(provider: (() => ActiveReviewSessionSnapshot | null) | null): void {
    activeReviewSessionProvider = provider;
}

function buildDueDataFromCards(cards: RiffDueCard[]): RiffDueCardsData {
    const newCount = cards.filter(c => c.state === 0).length;
    return {
        cards,
        unreviewedCount: cards.length,
        unreviewedNewCardCount: newCount,
        unreviewedOldCardCount: cards.length - newCount,
    };
}

export function resolveDueV2State(explicit?: FlashcardV2State | null): FlashcardV2State | null {
    if (explicit !== undefined) return explicit;
    if (dueV2StateProvider) {
        try {
            return dueV2StateProvider();
        } catch {
            // ignore provider failure
        }
    }
    try {
        const g = (globalThis as any).__lvCardsPlugin;
        if (g?.flashcardV2?.state) return g.flashcardV2.state as FlashcardV2State;
    } catch {
        // ignore global lookup failure
    }
    return null;
}

function normalizeDueScopeKey(scope?: string): string {
    return !scope || scope === "all" ? "" : scope;
}

function filterCardsForScope(cards: readonly RiffDueCard[], scopeKey: string): RiffDueCard[] {
    const norm = normalizeDueScopeKey(scopeKey);
    if (!norm) return [...cards];
    if (norm.startsWith("deck:")) {
        const deckId = norm.slice(5);
        return cards.filter(c => c.deckID === deckId);
    }
    return [];
}

/** Track A + V2 只读双轨到期汇总：V2 Active 下严禁调 startSession 写库，改走 summarizeReviewSets + queryCards */
export async function getDueCardsDualTrack(
    scopeKey = "",
    v2State?: FlashcardV2State | null,
): Promise<RiffDueCardsData> {
    const resolvedState = resolveDueV2State(v2State);
    const activeSession = activeReviewSessionProvider?.() ?? null;
    if (!isV2Active(resolvedState) || !hasV2TransportAvailable()) {
        // v3.8.12 致命坑防护：活跃复习会话期间严禁传 reviewedCards: [] 调 getRiffDueCards，
        // 否则会立即清空内核 reviewCardCache / skipCardCache
        if (activeSession) {
            const excluded = new Set([...activeSession.reviewedIDs, ...activeSession.skippedIDs]);
            if (activeSession.reviewedIDs.length > 0) {
                const res = await getRiffDueCardsForScope(scopeKey, activeSession.reviewedIDs);
                const filtered = (res.cards ?? []).filter(c => !excluded.has(c.cardID));
                return buildDueDataFromCards(filtered);
            }
            const reqScope = normalizeDueScopeKey(scopeKey);
            const sessScope = normalizeDueScopeKey(activeSession.scopeKey);
            const canDeriveFromSession =
                reqScope === sessScope ||
                (sessScope === "" && reqScope.startsWith("deck:"));
            if (canDeriveFromSession) {
                const baseCards = activeSession.remainingCards ?? [];
                const scopedCards = reqScope === sessScope
                    ? [...baseCards]
                    : filterCardsForScope(baseCards, reqScope);
                return buildDueDataFromCards(scopedCards.filter(c => !excluded.has(c.cardID)));
            }
            // reviewedIDs === [] 期间任何跨 scope 查询（无论 skippedIDs 是否为空）：
            // 绝不 fall-through 到 getRiffDueCardsForScope 发空 reviewedCards:[]，也不冒借他组/全库/文档卡片
            const peekFn = typeof (dueCache as any).peek === "function" ? (dueCache as any).peek : null;
            const cached = (peekFn?.(scopeKey) ?? (reqScope !== scopeKey ? peekFn?.(reqScope) : undefined)) as RiffDueCardsData | undefined;
            if (cached) {
                return buildDueDataFromCards((cached.cards ?? []).filter(c => !excluded.has(c.cardID)));
            }
            return buildDueDataFromCards([]);
        }
        return getRiffDueCardsForScope(scopeKey);
    }

    const now = Date.now();
    const deckId = scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "";
    const rootId = scopeKey.startsWith("doc:") ? scopeKey.slice(4) : "";
    const PAGE_SIZE = 200;
    const MAX_PAGES = 20;
    const fetchAllPages = async () => {
        const allBlocks: any[] = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
            const res = await queryCardsDualTrack({
                v2State: resolvedState,
                deckID: deckId || undefined,
                rootID: rootId || undefined,
                page,
                pageSize: PAGE_SIZE,
                includeSuspended: false,
                sortBy: "due",
            });
            const blocks = res?.blocks ?? [];
            allBlocks.push(...blocks);
            if (blocks.length < PAGE_SIZE || page >= Number(res?.pageCount ?? 1)) {
                break;
            }
        }
        return { blocks: allBlocks };
    };
    const [overview, queried] = await Promise.all([
        summarizeV2OverviewDualTrack(resolvedState).catch(() => null),
        fetchAllPages().catch(() => null),
    ]);

    if (!overview && !queried) {
        return getRiffDueCardsForScope(scopeKey);
    }

    const cards: RiffDueCard[] = [];
    for (const blk of queried?.blocks ?? []) {
        const rc = blk.riffCard as any;
        if (!rc || rc.suspended) continue;
        if (typeof rc.buriedUntil === "number" && rc.buriedUntil > now) continue;
        const dueMs = typeof rc.due === "number" ? rc.due : Number(rc.due);
        const isDue = rc.state === 0 || !Number.isFinite(dueMs) || dueMs <= now;
        if (!isDue) continue;
        cards.push({
            cardID: String(rc.cardID || rc.id || blk.id),
            deckID: String(rc.deckID || deckId),
            blockID: String(blk.id),
            lapses: Number(rc.lapses ?? 0),
            reps: Number(rc.reps ?? 0),
            state: Number(rc.state ?? 0),
            lastReview: 0,
            nextDues: {},
        });
    }

    const scopedSummaryDue = deckId
        ? overview?.perDeckSummary?.[deckId]?.due
        : overview?.dueCount;
    const unreviewedCount = typeof scopedSummaryDue === "number" && scopedSummaryDue >= 0
        ? scopedSummaryDue
        : cards.length;
    const newInCards = cards.filter(c => c.state === 0).length;
    const unreviewedNewCardCount = !deckId && overview
        ? overview.newCount
        : Math.min(unreviewedCount, newInCards);
    const unreviewedOldCardCount = !deckId && overview
        ? overview.oldCount
        : Math.max(0, unreviewedCount - unreviewedNewCardCount);

    return {
        cards,
        unreviewedCount,
        unreviewedNewCardCount,
        unreviewedOldCardCount,
    };
}

export const dueCache = createDueCache<RiffDueCardsData>({ fetcher: key => getDueCardsDualTrack(key) });

/** 今日到期总数（全部卡包）：badge/提醒走共享缓存，与总览等并发读取合并为一次内核请求 */
export const cachedDueCount = async (v2State?: FlashcardV2State | null): Promise<number> => {
    const useShared = v2State === undefined || v2State === resolveDueV2State();
    const data = useShared ? await dueCache.get("") : await getDueCardsDualTrack("", v2State);
    return data?.unreviewedCount ?? 0;
};

/** 今日到期块 ID 清单：保留共享缓存读取错误，让依赖它的界面展示重试而非空结果。 */
export const cachedDueBlockIDs = async (scope = "", v2State?: FlashcardV2State | null): Promise<string[]> => {
    const useShared = v2State === undefined || v2State === resolveDueV2State();
    const data = useShared ? await dueCache.get(scope) : await getDueCardsDualTrack(scope, v2State);
    return (data.cards ?? []).map(card => card.blockID).filter((id): id is string => Boolean(id));
};

/** 任何改变内核 due 的事实（评分/建卡/改期）发生后调用：下一次读取立即拉新 */
export const invalidateDueCache = () => dueCache.invalidate();

/** 活跃复习会话期间本地扣减已跳过/已复习卡片，避免 invalidateDueCache 后发空 reviewedCards:[] 清空内核 skipCardCache */
export const deductCardsFromDueCache = (cardIDs: readonly string[]) => {
    const removeSet = new Set(cardIDs.filter(Boolean));
    if (removeSet.size === 0) return;
    if (typeof (dueCache as any).updateAll === "function") {
        (dueCache as any).updateAll((data: RiffDueCardsData) => {
            const nextCards = (data?.cards ?? []).filter(c => !removeSet.has(c.cardID));
            return buildDueDataFromCards(nextCards);
        });
    }
};

/** 制卡统一入口（index.ts 全部建卡路径经此）：成功后新卡即时到期，同步失效共享缓存 */
export class RiffCardEntryGateError extends Error {
    readonly decisions: CardEntryDecision[];

    constructor(decisions: CardEntryDecision[]) {
        const rejected = decisions.filter(decision => !decision.ok);
        const details = rejected.slice(0, 12).map(decision => `${decision.blockID || "?"} (${decision.issue ?? "invalid"})`).join(", ");
        const remaining = rejected.length > 12 ? `, +${rejected.length - 12}` : "";
        super(`Flashcard entry blocked: ${details}${remaining}`);
        this.name = "RiffCardEntryGateError";
        this.decisions = rejected;
    }
}

/** Convert the shared gate failure into a host-localized message at UI edges. */
export const riffCardEntryIssueKey = (issue: CardEntryDecision["issue"]): string => {
    if (issue === "empty-card") return "qualityEmpty";
    if (issue === "missing-answer") return "qualityMissingAnswer";
    if (issue === "missing-question") return "qualityMissingQuestion";
    if (issue === "invalid-markup") return "qualityInvalidMarkup";
    if (issue === "invalid-occlusion") return "qualityInvalidOcclusion";
    if (issue === "missing-block") return "qualityMissingBlock";
    if (issue === "excluded-source") return "qualityExcludedSource";
    return "qualityInvalidMarkup";
};

/** 主包与各 UI 分包各自打包了这个类，跨包抛出的错误 instanceof 不成立，按名称和字段识别。 */
const isRiffCardEntryGateError = (error: unknown): error is RiffCardEntryGateError =>
    error instanceof RiffCardEntryGateError
    || (error instanceof Error && error.name === "RiffCardEntryGateError" && Array.isArray((error as RiffCardEntryGateError).decisions));

export const formatRiffCardEntryError = (error: unknown, i18n: Record<string, any>, fallback?: string): string => {
    if (!isRiffCardEntryGateError(error)) return error instanceof Error ? error.message : String(error);
    const first = error.decisions[0];
    const key = riffCardEntryIssueKey(first?.issue);
    if (first?.issue === "excluded-source") {
        return i18n[key] ?? i18n.editor?.[key] ?? "该块已标记为非闪卡来源（data-flashcard-source=\"false\"），已跳过制卡。";
    }
    return i18n[key] ?? i18n.editor?.[key] ?? fallback ?? i18n.qualityInvalidMarkup ?? i18n.editor?.qualityInvalidMarkup ?? "卡片结构无效，请先修复后再入组。";
};

async function validateRiffCardEntries(blockIDs: string[]): Promise<CardEntryDecision[]> {
    const uniqueIDs = [...new Set(blockIDs.map(id => String(id ?? "")))];
    const queryIDs = uniqueIDs.filter(Boolean);
    const markdownByID = new Map<string, string>();
    const typeByID = new Map<string, string>();
    const excludedByID = new Set<string>();
    let remainingIDs = [...queryIDs];

    // 新块刚写入时 SQL 索引尚未提交（实测立即查询为 0 行，内核批量提交间隔可达数秒）：
    // 首轮未查齐就请内核立即提交索引再查一次。
    for (let attempt = 0; attempt < 2; attempt++) {
        const chunks = Array.from({ length: Math.ceil(remainingIDs.length / SQL_QUERY_CHUNK_SIZE) }, (_, index) =>
            remainingIDs.slice(index * SQL_QUERY_CHUNK_SIZE, (index + 1) * SQL_QUERY_CHUNK_SIZE),
        );
        const rowsByChunk = await mapChunksOrdered(chunks, ids => {
            const safeIDs = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            return sqlQuery(`SELECT id, type, markdown, ial FROM blocks WHERE id IN (${safeIDs})`);
        }, SQL_QUERY_CONCURRENCY);
        const rows = rowsByChunk.flat();
        for (const row of rows) {
            if (row?.id) {
                const rid = String(row.id);
                markdownByID.set(rid, String(row.markdown ?? ""));
                if (typeof row.type === "string" && row.type) {
                    typeByID.set(rid, row.type);
                }
                if (isBlockFlashcardExcluded(row.ial)) {
                    excludedByID.add(rid);
                }
            }
        }
        remainingIDs = queryIDs.filter(id => !markdownByID.has(id));
        if (remainingIDs.length === 0 || attempt > 0) break;
        try {
            await flushTransaction();
        } catch {
            await new Promise(r => setTimeout(r, 300));
        }
    }

    // 仍查不到的块直接读 kramdown：块存在就拿到真实内容，块不存在则内核报错，按缺失处理
    for (const id of remainingIDs) {
        try {
            const markdown = await getBlockMarkdown(id);
            if (typeof markdown === "string") markdownByID.set(id, markdown);
        } catch {
            // 块不存在：保持缺失，由门禁判为 missing-block
        }
    }

    // 思源 SQLite blocks 表中 type='s' 超级块的 markdown 列会剥离外层 {{{row / }}}，
    // 导致普通文本形态被误判为 missing-answer（要求 ==答案== 挖空）。
    // 对所有 type='s' 超级块或初步校验未通过的非排除块，补读保留了 {{{row ... }}} 的真实 Kramdown。
    const superblockRefreshIDs = uniqueIDs.filter(id => {
        if (!markdownByID.has(id) || excludedByID.has(id)) return false;
        if (typeByID.get(id) === "s") return true;
        const md = markdownByID.get(id) ?? "";
        if (hasDelimitedQa(md) || parseSuperBlockMarkdown(md)) return false;
        return validateFlashcardMarkdown(md) !== null;
    });
    if (superblockRefreshIDs.length > 0) {
        const getKramdownFn = Object.prototype.hasOwnProperty.call(siyuanApi, "getBlockKramdown") && typeof (siyuanApi as any).getBlockKramdown === "function"
            ? (siyuanApi as any).getBlockKramdown as (id: string) => Promise<string>
            : null;
        for (const id of superblockRefreshIDs) {
            try {
                let resolved = "";
                if (getKramdownFn) {
                    const rawKramdown = await getKramdownFn(id);
                    if (typeof rawKramdown === "string" && parseSuperBlockMarkdown(rawKramdown)) {
                        resolved = rawKramdown;
                    }
                }
                if (!resolved) {
                    const md = await getBlockMarkdown(id);
                    if (typeof md === "string" && md.trim()) resolved = md;
                }
                if (resolved) markdownByID.set(id, resolved);
            } catch {
                // 保持原有 markdown
            }
        }
    }

    // 仅凭 markdown 尚不足以直接放行的块（含属性问答 custom-riff-title、阶梯列表 custom-lv-card-type、
    // 考试选择题 custom-exam-type、图片遮挡 lv-occlusion、块备注 memo 等），补查块属性再交给门禁联合判定。
    const attrCandidates = uniqueIDs.filter(id => {
        if (!markdownByID.has(id)) return false;
        if (excludedByID.has(id)) return false;
        const markdown = markdownByID.get(id) ?? "";
        if (hasDelimitedQa(markdown)) return false;
        return validateFlashcardMarkdown(markdown) !== null || !hasQuestionContent(markdown);
    });
    const attrChunks = Array.from({ length: Math.ceil(attrCandidates.length / SQL_QUERY_CONCURRENCY) }, (_, index) =>
        attrCandidates.slice(index * SQL_QUERY_CONCURRENCY, (index + 1) * SQL_QUERY_CONCURRENCY),
    );
    const attrsByID = new Map<string, Record<string, string>>();
    const attrsByChunk = await mapChunksOrdered(attrChunks, ids => Promise.all(ids.map(async id => {
        try {
            return [id, (await getBlockAttrs(id)) ?? {}] as const;
        } catch {
            return [id, {}] as const;
        }
    })), SQL_QUERY_CONCURRENCY);
    for (const entries of attrsByChunk.flat()) attrsByID.set(entries[0], entries[1]);

    return validateCardEntries(uniqueIDs.map(blockID => {
        const mergedAttrs = excludedByID.has(blockID)
            ? { ...(attrsByID.get(blockID) ?? {}), "data-flashcard-source": "false" }
            : attrsByID.get(blockID);
        return {
            blockID,
            markdown: markdownByID.get(blockID) ?? "",
            exists: markdownByID.has(blockID),
            attrs: mergedAttrs,
        };
    }));
}

export const addRiffCards = async (deckID: string, blockIDs: string[]) => {
    const uniqueBlockIDs = [...new Set(blockIDs.map(id => String(id ?? "")).filter(Boolean))];
    if (uniqueBlockIDs.length > 0) {
        const decisions = await validateRiffCardEntries(uniqueBlockIDs);
        if (decisions.some(decision => !decision.ok)) throw new RiffCardEntryGateError(decisions);
    }
    let r: any;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
            await new Promise(res => setTimeout(res, 200 * attempt));
        }
        try {
            r = await kernelAddRiffCards(deckID, uniqueBlockIDs);
            break;
        } catch (e: any) {
            const msg = String(e?.message ?? "");
            if (attempt < 2 && (msg.includes("metadata is not ready") || msg.includes("not ready"))) {
                continue;
            }
            throw e;
        }
    }
    invalidateDueCache();
    return r;
};

function makeEnrollOpId(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {}
    return `lv-enroll-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface EnrollCardsDualTrackOptions {
    v2State?: FlashcardV2State | null;
    deckID: string;
    blockIDs: string[];
    mode?: "quick" | "basic" | "cloze" | "occlusion";
    /** 兼容测试 mock：允许调用方传入自身作用域内的 addRiffCards 绑定 */
    legacyAddFn?: (deckID: string, blockIDs: string[]) => Promise<unknown>;
}

/**
 * 统一双轨制卡入组网关（Alt+Q / AI 制卡 / 外部桥接 / 快捷制卡 / 导入共用）：
 * - Track A（Legacy / null / Unknown）：直走经典 Riff `addRiffCards`，0 次 V2 请求；
 * - Track B（Preparing / LegacyDiverged）：写入保护拦截，防止制造跨端同步分歧；
 * - Track C（Active）：经结构门禁校验后走 V2 `createQuickSources` + `setReviewSetMemberships`（按需回退兼容层）。
 */
export const enrollCardsDualTrack = async (options: EnrollCardsDualTrackOptions): Promise<unknown> => {
    const { v2State, deckID, blockIDs, legacyAddFn = addRiffCards } = options;
    const track = resolveV2Track(v2State);
    if (track === "track-b") {
        const msg = v2State === "LegacyDiverged"
            ? "检测到思源闪卡 V2 存在旧版同步写入分歧（LegacyDiverged），已拦截入组以防损坏事件日志，请先在原生闪卡完成迁移。"
            : "思源闪卡 V2 正在迁移准备中（Preparing），写入操作暂受保护，请稍后重试。";
        throw new Error(msg);
    }

    const uniqueBlockIDs = [...new Set(blockIDs.map(id => String(id ?? "")).filter(Boolean))];
    if (track !== "track-c" || typeof fetchSyncPost !== "function") {
        return legacyAddFn(deckID, uniqueBlockIDs);
    }
    if (uniqueBlockIDs.length === 0) {
        return null;
    }

    const decisions = await validateRiffCardEntries(uniqueBlockIDs);
    if (decisions.some(decision => !decision.ok)) {
        throw new RiffCardEntryGateError(decisions);
    }

    try {
        const createResp: any = await requestWithPolicy(
            () => (fetchSyncPost as any)("/api/flashcard/createQuickSources", {
                operationID: makeEnrollOpId(),
                blockIDs: uniqueBlockIDs,
                createdAt: Date.now(),
            }),
            { timeoutMs: 4000, readOnly: false, retries: 0 },
        );
        const createdData = unwrapKernelData<any>(createResp);
        const sourceIDs: string[] = [];
        if (Array.isArray(createdData?.sourceIDs)) {
            for (const rawSid of createdData.sourceIDs) {
                const sid = String(rawSid ?? "").trim();
                if (sid && !sourceIDs.includes(sid)) sourceIDs.push(sid);
            }
        }
        if (Array.isArray(createdData?.sources)) {
            for (const s of createdData.sources) {
                const sid = String(s?.id ?? s?.sourceID ?? s ?? "").trim();
                if (sid && !sourceIDs.includes(sid)) sourceIDs.push(sid);
            }
        }
        const cardIDs: string[] = [];
        if (Array.isArray(createdData?.cardIDs)) {
            for (const rawCid of createdData.cardIDs) {
                const cid = String(rawCid ?? "").trim();
                if (cid && !cardIDs.includes(cid)) cardIDs.push(cid);
            }
        }
        if (Array.isArray(createdData?.cards)) {
            for (const c of createdData.cards) {
                const cid = String(c?.id ?? c?.cardID ?? c ?? "").trim();
                if (cid && !cardIDs.includes(cid)) cardIDs.push(cid);
            }
        }
        if (sourceIDs.length === 0 && cardIDs.length === 0) {
            throw new Error("V2 createQuickSources returned 0 sources");
        }
        if (deckID && cardIDs.length > 0) {
            const membershipResp: any = await requestWithPolicy(
                () => (fetchSyncPost as any)("/api/flashcard/setReviewSetMemberships", {
                    operationID: makeEnrollOpId(),
                    reviewSetID: deckID,
                    cardIDs,
                    mode: "include",
                    changedAt: Date.now(),
                }),
                { timeoutMs: 4000, readOnly: false, retries: 0 },
            );
            unwrapKernelData<any>(membershipResp);
        }
        invalidateDueCache();
        return createdData;
    } catch (err) {
        // V2 Active 严禁静默回退到 Classic Riff addRiffCards，否则会直接制造 LegacyDiverged 状态分歧！
        throw err instanceof Error ? err : new Error(String(err ?? "V2 card enrollment failed"));
    }
};
