/**
 * 卡片 / 卡组拖拽的纯逻辑（无 DOM、可单测）。
 *
 * 设计约束（topic#89 msg#10781）：
 * - 普通拖拽 = 从「发起拖拽时所在卡组」移出并加入目标，只移除 sourceDeckID；
 * - Ctrl/Cmd 拖拽 = 只加入，不移除；
 * - 从「全部卡组 / 搜索结果」发起（无 sourceDeckID）= 等同只加入；
 * - 先加入目标、再移除源组，任何一步失败都不能丢卡片归属。
 */

export const CARD_DRAG_MIME = "application/x-lv-cards+json";
export const DECK_DRAG_MIME = "application/x-lv-deck+json";

export interface CardDragPayload {
    kind: "cards";
    blockIDs: string[];
    /** 发起拖拽时所在卡组；空串表示「全部卡组 / 搜索结果」等无源组视图 */
    sourceDeckID: string;
}

export interface DeckDragPayload {
    kind: "deck";
    deckID: string;
}

export type DragPayload = CardDragPayload | DeckDragPayload;

function cleanIDs(ids: unknown[]): string[] {
    const out: string[] = [];
    for (const raw of ids) {
        const id = String(raw ?? "").trim();
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
}

export function buildCardDragPayload(blockIDs: string[], sourceDeckID?: string | null): CardDragPayload {
    return { kind: "cards", blockIDs: cleanIDs(blockIDs), sourceDeckID: String(sourceDeckID ?? "").trim() };
}

export function buildDeckDragPayload(deckID: string): DeckDragPayload {
    return { kind: "deck", deckID: String(deckID ?? "").trim() };
}

/** 拖拽 ghost 文案：批量显示数量，单张显示卡片摘要（msg#10809 P1-6） */
export function dragGhostLabel(blockIDs: string[], firstText = ""): string {
    const count = cleanIDs(blockIDs).length;
    if (count > 1) return `${count} 张卡片`;
    const text = String(firstText ?? "").replace(/\s+/g, " ").trim();
    return text.slice(0, 30) || "1 张卡片";
}

export function encodeDragPayload(payload: DragPayload): string {
    return JSON.stringify(payload);
}

function parseObject(raw: string): Record<string, unknown> | null {
    if (!raw) return null;
    try {
        const value = JSON.parse(raw) as unknown;
        return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

export function parseCardDragPayload(raw: string): CardDragPayload | null {
    const value = parseObject(raw);
    if (!value || value.kind !== "cards" || !Array.isArray(value.blockIDs)) return null;
    const blockIDs = cleanIDs(value.blockIDs);
    if (blockIDs.length === 0) return null;
    return { kind: "cards", blockIDs, sourceDeckID: String(value.sourceDeckID ?? "").trim() };
}

export function parseDeckDragPayload(raw: string): DeckDragPayload | null {
    const value = parseObject(raw);
    if (!value || value.kind !== "deck") return null;
    const deckID = String(value.deckID ?? "").trim();
    return deckID ? { kind: "deck", deckID } : null;
}

export type CardDropMode = "add" | "move" | "noop";

export interface CardDropPlan {
    mode: CardDropMode;
    targetDeckID: string;
    blockIDs: string[];
    /** move 时只包含发起拖拽时的 sourceDeckID；add / noop 为空 */
    removeDeckIDs: string[];
    /** 供 toast 选择文案：无源组（降级为加入）或拖回原卡组（无操作） */
    note: "no-source" | "same-deck" | null;
}

export function planCardDrop(input: {
    payload: CardDragPayload;
    targetDeckID: string;
    /** Ctrl / Cmd：只加入，不移除 */
    addOnly: boolean;
}): CardDropPlan {
    const targetDeckID = String(input.targetDeckID ?? "").trim();
    const blockIDs = cleanIDs(input.payload.blockIDs);
    const sourceDeckID = String(input.payload.sourceDeckID ?? "").trim();
    if (!targetDeckID || blockIDs.length === 0) {
        return { mode: "noop", targetDeckID, blockIDs, removeDeckIDs: [], note: null };
    }
    if (sourceDeckID && sourceDeckID === targetDeckID) {
        // 同组拖回：无论是否按 Ctrl/Cmd 都是 no-op（review msg#10807 FIX 1）
        return { mode: "noop", targetDeckID, blockIDs, removeDeckIDs: [], note: "same-deck" };
    }
    if (!input.addOnly && sourceDeckID) {
        return { mode: "move", targetDeckID, blockIDs, removeDeckIDs: [sourceDeckID], note: null };
    }
    return {
        mode: "add",
        targetDeckID,
        blockIDs,
        removeDeckIDs: [],
        note: sourceDeckID ? null : "no-source",
    };
}

export interface CardDropIO {
    add: (deckID: string, blockIDs: string[]) => Promise<void>;
    remove: (deckID: string, blockIDs: string[]) => Promise<void>;
}

export interface CardDropResult {
    ok: boolean;
    added: boolean;
    removed: boolean;
    error?: string;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error ?? "");
}

/**
 * 执行 drop：先加入目标，再移除源组。
 * - add 失败：什么都没变；
 * - remove 失败：卡片至少已在目标组，不丢归属，返回 ok=true + error 供 UI 警告。
 */
export async function executeCardDrop(plan: CardDropPlan, io: CardDropIO): Promise<CardDropResult> {
    if (plan.mode === "noop" || plan.blockIDs.length === 0) {
        return { ok: true, added: false, removed: false };
    }
    try {
        await io.add(plan.targetDeckID, plan.blockIDs);
    } catch (error) {
        return { ok: false, added: false, removed: false, error: errorMessage(error) };
    }
    if (plan.mode !== "move" || plan.removeDeckIDs.length === 0) {
        return { ok: true, added: true, removed: false };
    }
    try {
        for (const deckID of plan.removeDeckIDs) {
            await io.remove(deckID, plan.blockIDs);
        }
        return { ok: true, added: true, removed: true };
    } catch (error) {
        return { ok: true, added: true, removed: false, error: errorMessage(error) };
    }
}

export interface CardDropUndo {
    kind: "cards";
    /** 本次加入的目标组 */
    targetDeckID: string;
    /** 本次新增到目标组的卡片（原本已在目标组的卡不参与撤销移除） */
    addedBlockIDs: string[];
    /** move 时被移除的源组 */
    removedDeckIDs: string[];
    /** 需要恢复到源组的卡片 */
    movedBlockIDs: string[];
}

/** 只有真正新增了归属才提供撤销；纯 no-op 不出现撤销入口。 */
export function buildCardDropUndo(
    plan: CardDropPlan,
    result: CardDropResult,
    addedBlockIDs: string[],
): CardDropUndo | null {
    if (!result.ok || !result.added) return null;
    const added = cleanIDs(addedBlockIDs);
    if (added.length === 0 && !result.removed) return null;
    return {
        kind: "cards",
        targetDeckID: plan.targetDeckID,
        addedBlockIDs: added,
        removedDeckIDs: result.removed ? plan.removeDeckIDs : [],
        movedBlockIDs: result.removed ? cleanIDs(plan.blockIDs) : [],
    };
}

/**
 * 撤销一次 drop：先把卡片加回被移除的源组，再从目标组移除本次新增的卡。
 * 顺序保证任何一步失败都不会让卡片失去全部归属。
 */
export async function executeCardDropUndo(undo: CardDropUndo, io: CardDropIO): Promise<{ ok: boolean; error?: string }> {
    try {
        for (const deckID of undo.removedDeckIDs) {
            await io.add(deckID, undo.movedBlockIDs);
        }
    } catch (error) {
        return { ok: false, error: errorMessage(error) };
    }
    if (undo.addedBlockIDs.length === 0) return { ok: true };
    try {
        await io.remove(undo.targetDeckID, undo.addedBlockIDs);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: errorMessage(error) };
    }
}
