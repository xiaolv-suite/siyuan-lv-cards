/**
 * T-P2-11 考前冲刺压缩排期：范围卡片读取 + 内核到期日写入（仅从 exam-page/hub chunk 引用，不进主入口包）。
 * - 只读双轨查询：V2 Active 走 queryCardsDualTrack（平铺单卡，笔记本按 riffCard.notebookID 过滤），
 *   旧轨走 riff getRiffCards / getNotebookRiffCards；
 * - 写入只在用户确认后调用：V2 走 setV2CardsDueSafe（回执校验），旧轨走 batchSetRiffCardsDueTime（分块）。
 */
import type { FlashcardV2State } from "@/api/v2-contract";
import { hasV2TransportAvailable, isV2Active, queryCardsDualTrack, setV2CardsDueSafe } from "@/api/v2-adapter";
import type { RiffCardsData } from "@/api/riff";
import { parseCardDue } from "@/core/forecast";
import type { ExamPlan } from "@/core/exam";
import {
    formatRiffDueCompact,
    planExamSprint,
    type ExamSprintCardInput,
    type ExamSprintMove,
    type ExamSprintPlan,
} from "@/core/exam-sprint";

const PAGE_SIZE = 200;
const MAX_PAGES = 50; // 单次最多读取 10,000 张，超出如实标记 truncated
const WRITE_CHUNK = 200;

export interface ExamScopeLoadResult {
    cards: ExamSprintCardInput[];
    track: "v2" | "v1";
    truncated: boolean;
    pagesRead: number;
}

function dueMsOf(raw: unknown): number {
    if (typeof raw === "number" && Number.isFinite(raw)) {
        return raw > 0 ? Math.round(raw) : 0;
    }
    if (typeof raw === "string" && raw.trim()) {
        const parsed = parseCardDue(raw.trim());
        return parsed ? parsed.getTime() : 0;
    }
    return 0;
}

function riffCardOf(block: any): any {
    return block?.riffCard ?? block?.RiffCard ?? null;
}

/** 读取考试计划范围内的全部卡片（V2 Active 优先；无传输能力时回落旧轨） */
export async function loadExamScopeCards(params: {
    plan: ExamPlan;
    v2State?: FlashcardV2State | null;
    now?: number;
}): Promise<ExamScopeLoadResult> {
    const plan = params.plan;
    const useV2 = isV2Active(params.v2State) && hasV2TransportAvailable();
    const scopeId = String(plan.scopeId ?? "").trim();
    const cards: ExamSprintCardInput[] = [];
    const seen = new Set<string>();
    let pageCount = 1;
    let pagesRead = 0;

    const collect = (blocks: any[]) => {
        for (const block of blocks ?? []) {
            const rc = riffCardOf(block);
            if (!rc) continue;
            const cardID = String(rc.cardID ?? rc.id ?? block?.id ?? "").trim();
            if (!cardID || seen.has(cardID)) continue;
            seen.add(cardID);
            cards.push({
                cardID,
                dueMs: dueMsOf(rc.due ?? rc.dueMs),
                suspended: Boolean(rc.suspended ?? rc.buried),
            });
        }
    };

    if (useV2) {
        const filterNotebook = plan.scopeKind === "notebook";
        for (let page = 1; page <= MAX_PAGES; page += 1) {
            const res = await queryCardsDualTrack({
                v2State: params.v2State,
                deckID: plan.scopeKind === "deck" ? scopeId : "",
                page,
                pageSize: PAGE_SIZE,
                groupBySource: false,
                includeSuspended: false,
                latestKey: "exam-sprint-cards",
            });
            pagesRead = page;
            pageCount = Math.max(1, Number(res?.pageCount ?? 1));
            const rawBlocks = Array.isArray(res?.blocks) ? res.blocks : [];
            const blocks = filterNotebook
                ? rawBlocks.filter((b: any) => String(riffCardOf(b)?.notebookID ?? "") === scopeId)
                : rawBlocks;
            collect(blocks);
            if (page >= pageCount || rawBlocks.length === 0) break;
        }
    } else {
        const riff = await import("@/api/riff");
        for (let page = 1; page <= MAX_PAGES; page += 1) {
            let res: RiffCardsData;
            if (plan.scopeKind === "notebook") {
                res = await riff.getNotebookRiffCards(scopeId, page, PAGE_SIZE);
            } else {
                res = await riff.getRiffCards(plan.scopeKind === "deck" ? scopeId : "", page, PAGE_SIZE);
            }
            pagesRead = page;
            pageCount = Math.max(1, Number(res?.pageCount ?? 1));
            const blocks = Array.isArray(res?.blocks) ? res.blocks : [];
            collect(blocks);
            if (page >= pageCount || blocks.length === 0) break;
        }
    }
    return { cards, track: useV2 ? "v2" : "v1", truncated: pageCount > MAX_PAGES, pagesRead };
}

export interface ExamSprintPreviewResult {
    plan: ExamSprintPlan;
    track: "v2" | "v1";
    truncated: boolean;
    cardsRead: number;
}

/** 读取范围卡片并生成压缩排期预览（只读，不写内核） */
export async function previewExamSprint(params: {
    plan: ExamPlan;
    v2State?: FlashcardV2State | null;
    now?: number;
    dailyCap?: number;
}): Promise<ExamSprintPreviewResult> {
    const loaded = await loadExamScopeCards(params);
    const plan = planExamSprint(params.plan, loaded.cards, { now: params.now, dailyCap: params.dailyCap });
    return { plan, track: loaded.track, truncated: loaded.truncated, cardsRead: loaded.cards.length };
}

export interface ExamSprintApplyResult {
    track: "v2" | "v1";
    applied: number;
    failed: number;
    failedCardIDs: string[];
}

/** 写入排期：仅在调用方已获得用户确认后调用。V2 按回执判定，旧轨按分块调用成功判定。 */
export async function applyExamSprintMoves(params: {
    v2State?: FlashcardV2State | null;
    moves: readonly ExamSprintMove[];
    deps?: {
        setV2CardsDueSafe?: typeof setV2CardsDueSafe;
        batchSetRiffCardsDueTime?: (cardDues: Array<{ id: string; due: string }>) => Promise<unknown>;
    };
}): Promise<ExamSprintApplyResult> {
    const moves = Array.isArray(params.moves) ? params.moves : [];
    if (moves.length === 0) {
        return { track: isV2Active(params.v2State) && hasV2TransportAvailable() ? "v2" : "v1", applied: 0, failed: 0, failedCardIDs: [] };
    }
    if (isV2Active(params.v2State) && hasV2TransportAvailable()) {
        const writer = params.deps?.setV2CardsDueSafe ?? setV2CardsDueSafe;
        const res = await writer({
            v2State: params.v2State,
            changes: moves.map((m) => ({ cardID: m.cardID, dueMs: m.toDueMs })),
        });
        const appliedSet = new Set(res?.applied ?? []);
        const failedSet = new Set<string>(res?.failed ?? []);
        for (const move of moves) {
            if (!appliedSet.has(move.cardID)) failedSet.add(move.cardID);
        }
        for (const id of appliedSet) failedSet.delete(id);
        return {
            track: "v2",
            applied: moves.filter((m) => appliedSet.has(m.cardID)).length,
            failed: failedSet.size,
            failedCardIDs: [...failedSet],
        };
    }
    const riff = await import("@/api/riff");
    const writer = params.deps?.batchSetRiffCardsDueTime ?? riff.batchSetRiffCardsDueTime;
    let applied = 0;
    let failed = 0;
    const failedCardIDs: string[] = [];
    for (let i = 0; i < moves.length; i += WRITE_CHUNK) {
        const chunk = moves.slice(i, i + WRITE_CHUNK);
        try {
            await writer(chunk.map((m) => ({ id: m.cardID, due: formatRiffDueCompact(m.toDueMs) })));
            applied += chunk.length;
        } catch {
            failed += chunk.length;
            failedCardIDs.push(...chunk.map((m) => m.cardID));
        }
    }
    return { track: "v1", applied, failed, failedCardIDs };
}
