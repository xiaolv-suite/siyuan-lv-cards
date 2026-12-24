/**
 * 卡片入组、查重、移除与标记制卡核心业务引擎（Card Operations Engine）
 * 统筹与 Riff 内核卡片生命周期的读写交互、知识对象自动派生与卡片关系图端点清理。
 */

import * as dueSharedApi from "../api/due-shared";
import { addRiffCards, invalidateDueCache } from "../api/due-shared";
import type { FlashcardV2State } from "../api/v2-contract";
import * as riffApi from "../api/riff";
import { getRiffCardsByBlockIDs, removeRiffCards } from "../api/riff";
import * as siyuanApi from "../api/siyuan";
import { appendBlock, createDocWithMd, setBlockAttrs } from "../api/siyuan";
import { withDocLock } from "../libs/lv-notice-kit";
import { attachCardSourceBacklink, buildSourceLinkAttrs } from "./block-attributes";
import { detachCard, type CardRelationsData } from "./card-relations";
import { validateCardEntry } from "./card-entry-gate";
import { extractDecksFromIal } from "./deck-management";
import { deriveInstance, registerObject, type KnowledgeObjectsData } from "./knowledge-objects";

/**
 * 校验给定块是否已经在闪卡中，返回重复卡片数量（双轨）。
 *
 * Legacy 走内核 riffCards；V2 Active 走 3.9 原生卡源探测（blockID + primaryBlockID）。
 * 只查 Legacy 会让 V2 下「已在卡组」的块被当成新卡，重复制卡并制造 0 sources。
 */
export async function checkDuplicateCards(
    blockIDs: string[],
    v2State?: FlashcardV2State | null,
): Promise<number> {
    const cleanIDs = [...new Set(blockIDs.map(id => String(id ?? "").trim()).filter(Boolean))];
    if (cleanIDs.length === 0) return 0;
    if (v2State === "Active") {
        try {
            const v2Adapter = await import("../api/v2-adapter");
            if (v2Adapter.hasV2TransportAvailable()) {
                const existing = await v2Adapter.fetchV2CardBlockIDs(cleanIDs);
                const hit = cleanIDs.filter(id => existing.has(id)).length;
                // V2 探测可用时以它为准；探测为空再回落 Legacy，避免 V2 索引延迟时漏判。
                if (hit > 0) return hit;
            }
        } catch {
            // 探测失败回落到 Legacy 查询
        }
    }
    try {
        const { blocks } = await getRiffCardsByBlockIDs(cleanIDs);
        return (blocks ?? []).filter(b => !!b.id).length;
    } catch {
        return 0;
    }
}

export interface RemoveCardsResult {
    removedCount: number;
    cardIDs: string[];
    hadCards: boolean;
    /** 删除后回读结果：false 表示卡仍在（调用方不得提示“已移除”） */
    verified?: boolean;
    /** 无 deckID 时只移出卡组、卡片本身保留（V2 卡源未删） */
    keptCard?: boolean;
    v2CardIDs?: string[];
    v2SourceIDs?: string[];
}

/** 清掉块 IAL 上的卡组归属元数据（无 deckID 清空；有 deckID 只移除该组）。 */
async function clearDeckAttr(blockIDs: readonly string[], deckID?: string): Promise<void> {
    // 不能直接读 mock 模块上不存在的导出（vitest 会抛错），与下方 legacy 探测保持同一写法。
    const getBlockAttrsFn = Object.prototype.hasOwnProperty.call(siyuanApi, "getBlockAttrs")
        ? (siyuanApi as any).getBlockAttrs as (id: string) => Promise<Record<string, string>>
        : undefined;
    if (!getBlockAttrsFn) return;
    for (const id of blockIDs) {
        try {
            const attrs = await getBlockAttrsFn(id);
            const raw = String(attrs?.["custom-riff-decks"] || "").trim();
            if (!raw) continue;
            const next = deckID
                ? raw.split(",").map(s => s.trim()).filter(d => d && d !== deckID).join(",")
                : "";
            await setBlockAttrs(id, { "custom-riff-decks": next });
        } catch {
            // 块已删除/只读时忽略：卡组归属清理不应阻断移除流程
        }
    }
}

/**
 * 从卡组中批量移除卡片，并自动清理关联的知识对象关系图端点
 */
export async function removeCardsFromDeckFlow(
    blockIDs: string[],
    cardRelations: CardRelationsData,
    mutateRelations: (mutator: (next: CardRelationsData) => void) => Promise<unknown>,
    options?: {
        deckID?: string;
        v2State?: FlashcardV2State | null;
        isDynamicDeck?: boolean;
        mode?: "automatic" | "exclude";
    },
): Promise<RemoveCardsResult> {
    const cleanInputIDs = [...new Set(blockIDs.map(id => String(id || "").trim()).filter(Boolean))];
    if (cleanInputIDs.length === 0) {
        return { removedCount: 0, cardIDs: [], hadCards: false };
    }

    if (options?.v2State === "Preparing" || options?.v2State === "LegacyDiverged") {
        const { getV2MigrationNotice } = await import("../api/v2-adapter");
        throw new Error(getV2MigrationNotice(options.v2State) ?? "V2 状态受保护，暂不允许移除卡片");
    }

    if (options?.v2State === "Active") {
        const v2Adapter = await import("../api/v2-adapter");
        if (v2Adapter.hasV2TransportAvailable()) {
            const v2Res = await v2Adapter.removeV2CardsByBlockIDs({
                blockIDs: cleanInputIDs,
                deckID: options.deckID,
                isDynamicDeck: options.isDynamicDeck,
                mode: options.mode,
                // 孙堃 Ruling（msg#13855）：无 deckID 时只解除卡组归属、保留卡源与块。
                detachOnly: !options.deckID,
            });
            if (!v2Res.hadCards) {
                return { removedCount: 0, cardIDs: [], hadCards: false };
            }
            invalidateDueCache();
            // 组内移除/无 deckID 只退组：卡片仍然存在，关系图端点必须保留，不能 detach。
            if (v2Res.verified) {
                await clearDeckAttr(cleanInputIDs, options.deckID);
            }
            return {
                removedCount: v2Res.verified ? v2Res.blockIDs.length : 0,
                cardIDs: v2Res.blockIDs,
                hadCards: true,
                verified: v2Res.verified,
                keptCard: !options.deckID,
                v2CardIDs: v2Res.cardIDs,
                v2SourceIDs: v2Res.sourceIDs,
            };
        }
    }

    const { blocks } = await getRiffCardsByBlockIDs(cleanInputIDs);
    const matchedBlocks = (blocks ?? []).filter(b => Boolean(b?.id));
    let ids = matchedBlocks.map(b => b.id);

    let getBlockAttrsFn: ((id: string) => Promise<Record<string, string>>) | undefined;
    try {
        if (Object.prototype.hasOwnProperty.call(siyuanApi, "getBlockAttrs")) {
            getBlockAttrsFn = (siyuanApi as any).getBlockAttrs;
        }
    } catch {
        getBlockAttrsFn = undefined;
    }
    const deckToIds = new Map<string, string[]>();
    const addDeckMapping = (deckID: string, id: string) => {
        const cleanDeck = String(deckID || "").trim();
        if (!cleanDeck) return;
        const list = deckToIds.get(cleanDeck) ?? [];
        if (!list.includes(id)) list.push(id);
        deckToIds.set(cleanDeck, list);
    };

    const blockById = new Map(matchedBlocks.map(b => [b.id, b]));
    if (ids.length === 0 && options?.deckID) {
        ids = [...cleanInputIDs];
    } else if (ids.length === 0 && typeof getBlockAttrsFn === "function") {
        for (const id of cleanInputIDs) {
            try {
                const attrs = await getBlockAttrsFn(id);
                const rawDecks = String(attrs?.["custom-riff-decks"] || "").trim();
                if (rawDecks) {
                    ids.push(id);
                    for (const d of rawDecks.split(",").map(s => s.trim()).filter(Boolean)) {
                        addDeckMapping(d, id);
                    }
                }
            } catch { /* ignore */ }
        }
    }

    if (ids.length === 0) {
        return { removedCount: 0, cardIDs: [], hadCards: false };
    }

    for (const id of ids) {
        const block = blockById.get(id) as any;
        const resolvedForId = new Set<string>();
        if (options?.deckID) resolvedForId.add(options.deckID);
        if (block?.ial) {
            for (const d of extractDecksFromIal(String(block.ial))) {
                resolvedForId.add(d);
            }
        }
        if (typeof block?.deckID === "string" && block.deckID.trim()) {
            resolvedForId.add(block.deckID.trim());
        }
        if (Array.isArray(block?.riffCard?.deckIDs)) {
            for (const d of block.riffCard.deckIDs) {
                if (typeof d === "string" && d.trim()) resolvedForId.add(d.trim());
            }
        }
        if (resolvedForId.size === 0 && typeof getBlockAttrsFn === "function") {
            try {
                const attrs = await getBlockAttrsFn(id);
                const rawDecks = String(attrs?.["custom-riff-decks"] || "").trim();
                for (const d of rawDecks.split(",").map(s => s.trim()).filter(Boolean)) {
                    resolvedForId.add(d);
                }
            } catch { /* ignore */ }
        }
        for (const d of resolvedForId) {
            addDeckMapping(d, id);
        }
    }

    if (deckToIds.size > 0) {
        for (const [deckID, targetIds] of deckToIds.entries()) {
            await removeRiffCards(deckID, targetIds);
        }
    } else {
        const getRiffDecksFn = Object.prototype.hasOwnProperty.call(riffApi, "getRiffDecks")
            ? (riffApi as any).getRiffDecks
            : undefined;
        if (typeof getRiffDecksFn === "function") {
            try {
                const decks = await getRiffDecksFn();
                if (Array.isArray(decks)) {
                    for (const deck of decks) {
                        const deckID = String(deck?.id || "").trim();
                        if (deckID) {
                            await removeRiffCards(deckID, ids);
                        }
                    }
                }
            } catch { /* ignore */ }
        }
    }
    invalidateDueCache();

    // 删除后回读：内核可能忽略 removeRiffCards 或卡组归属解析错误；仍命中则不得报“已移除”。
    const reread = await getRiffCardsByBlockIDs(cleanInputIDs).catch(() => null);
    const verified = Boolean(reread) && !(reread?.blocks ?? []).some(b => Boolean(b?.id));
    if (!verified) {
        return { removedCount: 0, cardIDs: [], hadCards: true, verified: false };
    }

    // BK-2：内核卡已删，关系图端点同步清理
    if (ids.some(id => cardRelations.relations.some(r => r.from === id || r.to === id))) {
        await mutateRelations(next => {
            for (const id of ids) {
                detachCard(next, id);
            }
        });
    }
    // 旧轨卡组归属同时写块 IAL；只删内核卡不清 IAL 会让界面继续显示“仍在卡组”。
    await clearDeckAttr(cleanInputIDs, options?.deckID);
    return { removedCount: ids.length, cardIDs: ids, hadCards: true, verified: true };
}

export interface QuickCardFlowInput {
    nbId: string;
    markdown: string;
    deckID: string;
    qualityErrorMessage?: string;
    q?: string;
    a?: string;
    /** 已创建的快速制卡文档；双向卡第二面复用，避免重复创建同一路径文档。 */
    docID?: string;
    /** 来源文档或来源块 ID，用于写入双向反链与属性 */
    sourceDocID?: string;
    sourceBlockID?: string;
    sourceTitle?: string;
    /** 是否在卡片正文追加可见的来源反链（默认 true，兼容既有调用；取消关联时传 false） */
    backlink?: boolean;
    /** 是否就地存入原文档（直接在原文档追加） */
    inPlaceDocID?: string;
    /** R59 题型属性（选择题/判断题/填空）：写入 custom-exam-* 块属性供复习端交互组件识别 */
    examAttrs?: Record<string, string>;
    v2State?: FlashcardV2State | null;
    mutateKnowledgeObjects?: (mutator: (next: KnowledgeObjectsData) => void) => Promise<unknown>;
}

/**
 * 执行快速问答/挖空制卡流程（写块 -> 入组 -> 派生知识对象实例）
 */
export async function executeQuickCardCreation(
    input: QuickCardFlowInput,
): Promise<{ docID: string; blockID: string }> {
    const draftAttrs = input.examAttrs || {};
    const draftDecision = validateCardEntry({
        blockID: "quick-card-draft",
        markdown: input.markdown,
        attrs: draftAttrs,
    });
    if (!draftDecision.ok) throw new Error(input.qualityErrorMessage || "quickCardInvalid");

    // 如果指定了原文档就地追加（inPlaceDocID），直接使用该文档 ID；否则在快速制卡目录下创建或复用
    const docID = input.docID ?? (input.inPlaceDocID || await createDocWithMd(input.nbId, "小驴闪卡/快速制卡", ""));
    if (!docID) {
        throw new Error("quickCardFail");
    }

    // 若指定了来源文档且不是就地追加原文档，且反链未取消、卡片尚未包含反链，则自动附带思源原生反链引用
    const cardMarkdown = (input.sourceDocID && !input.inPlaceDocID && input.backlink !== false)
        ? attachCardSourceBacklink(input.markdown, input.sourceBlockID || input.sourceDocID, input.sourceTitle)
        : input.markdown;

    const blockID = await withDocLock(docID, async () => {
        const rawIds = await appendBlock("markdown", cardMarkdown, docID);
        const ids = Array.isArray(rawIds)
            ? rawIds.map((id) => String(id ?? "").trim()).filter(Boolean)
            : [];
        if (ids.length === 0) {
            throw new Error("quickCardFail");
        }
        const blkId = ids[0];

        // 必须先写入问答/题型/阶梯列表等块属性，再调用 addRiffCards 入组门禁：
        // 门禁依赖 getBlockAttrs 读取 custom-riff-title / custom-exam-type / custom-lv-card-type，
        // 此前先入组后写属性导致问答/属性问答/阶梯列表在入组校验时全部被误拦为 missing-answer。
        const attrsToSet: Record<string, string> = {};
        if (input.sourceDocID || input.sourceBlockID || input.inPlaceDocID) {
            Object.assign(attrsToSet, buildSourceLinkAttrs(input.sourceDocID || input.inPlaceDocID, input.sourceBlockID));
        }
        if (input.examAttrs && Object.keys(input.examAttrs).length > 0) {
            for (const [k, v] of Object.entries(input.examAttrs)) {
                attrsToSet[k] = typeof v === "string" ? v.replace(/[\r\n]+/g, " ").trim() : String(v ?? "");
            }
        }
        if (Object.keys(attrsToSet).length > 0) {
            try {
                // 内核偶发把一个 markdown 拆成多块时，所有返回块都挂属性，避免选项/答案块属性丢失。
                for (const targetId of ids) {
                    await setBlockAttrs(targetId, attrsToSet);
                }
            } catch (error) {
                // 题型/答案等属性写入失败必须中止入组，并清理本次 append 的残块，避免重试产生重复半成品。
                for (const targetId of ids) {
                    try { await siyuanApi.deleteBlock?.(targetId); } catch { /* best-effort 清理 */ }
                }
                const fail = new Error("quickCardFail");
                (fail as { cause?: unknown }).cause = error;
                throw fail;
            }
        }

        const enrollFn = Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack")
            ? (dueSharedApi as any).enrollCardsDualTrack
            : undefined;
        if (typeof enrollFn === "function" && input.v2State === "Active") {
            await enrollFn({
                v2State: input.v2State,
                deckID: input.deckID,
                blockIDs: [blkId],
                legacyAddFn: addRiffCards,
            });
        } else {
            await addRiffCards(input.deckID, [blkId]);
        }
        return blkId;
    });

    if (input.q && input.mutateKnowledgeObjects) {
        try {
            const { blocks } = await getRiffCardsByBlockIDs([blockID]);
            const cardID = blocks?.[0]?.id;
            await input.mutateKnowledgeObjects(next => {
                const obj = registerObject(next, input.q!, blockID);
                if (cardID) {
                    deriveInstance(obj, {
                        cardID,
                        cardType: "cloze",
                        capability: input.a && input.q!.includes(input.a) ? "fact" : "definition",
                    });
                }
            });
        } catch {
            // 知识对象注册为旁路增强：失败不影响制卡主流程
        }
    }
    return { docID, blockID };
}
