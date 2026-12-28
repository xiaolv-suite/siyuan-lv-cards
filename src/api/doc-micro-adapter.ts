/**
 * R57 文档内伴生微复习浮窗适配层：
 * - 只读到期计数（queryCards 两次：includeConflicts false/true 差分，绝不 startSession）
 * - doc:<rootID> normal 会话（复用 loadDueQueueDualTrack 默认 200/500；不写 sessionState）
 * - 评分/跳过/完成包装（复用主复习同一 v2-adapter 端点与评分语义）
 * - 卡面数据装载（RenderModel + 块 DOM + 遮挡/多块 face plan；交互题型标记走完整复习深链）
 */
import {
    loadDueQueueDualTrack,
    reviewCardDualTrack,
    finishV2SessionSafe,
    skipV2SessionCardSafe,
    fetchV2RenderModelSafe,
    isV2Active,
    hasV2TransportAvailable,
    type DualTrackDueCard,
    type DualTrackDueResult,
} from "./v2-adapter";
import { queryFlashcards } from "./v2-client";
import { getBlockAttrs, getBlockDOM } from "./siyuan";
import type { Rating } from "./riff";
import type { FlashcardV2State } from "./v2-contract";
import {
    applyV2ClozeMaskToHtml,
    buildV2FacePlan,
    buildV2FallbackFaceHtml,
    buildV2SuperblockClozeFaces,
    resolveV2BlockID,
} from "@/core/v2-face-renderer";
import { maskMarkedAnswersForQuestion, resolveReviewFaceKind } from "@/core/card-face";
import { extractCardAnswerAttr, extractCardQuestionAttr } from "@/core/block-attributes";
import { parseInteractiveQuiz } from "@/core/quiz-interactive";
import {
    compileDocDueQuery,
    normalizeDocMicroCount,
    type DocMicroCount,
} from "@/core/doc-micro-review";

export interface DocMicroDueCountResult extends DocMicroCount {
    supported: boolean;
}

const EMPTY_COUNT: DocMicroCount = normalizeDocMicroCount(0, 0);

function requestLane(latestKey: string | undefined, suffix: string): { latestKey: string; retries: number } | undefined {
    if (!latestKey) return undefined;
    return { latestKey: `${latestKey}:${suffix}`, retries: 0 };
}

/**
 * 只读徽章计数（绝不调用 startSession / reviewCard / mutate）：
 * - clean query（includeConflicts:false）拿当前可复习精确 total；
 * - all query（includeConflicts:true）拿含冲突 total，差值作为 conflictCount（内核冲突口径兜底）。
 * - cap 200：eligible > cap 时徽章显示 200+；不扫描全库、不分页。
 */
export async function previewDocDueCountDualTrack(params: {
    v2State?: FlashcardV2State | null;
    rootID: string;
    now?: number;
    cap?: number;
    latestKey?: string;
}): Promise<DocMicroDueCountResult> {
    const rootID = String(params?.rootID ?? "").trim();
    if (!rootID || !isV2Active(params?.v2State) || !hasV2TransportAvailable()) {
        return { supported: false, ...EMPTY_COUNT };
    }
    const now = params.now ?? Date.now();
    const query = compileDocDueQuery(rootID, now);
    const baseOptions = {
        now,
        includeInactive: false,
        includeSuspended: true,
        includeBuried: true,
        includePaused: true,
        groupBySource: false,
        limit: 1,
        offset: 0,
        includeTotal: true,
    };
    const [cleanRes, allRes] = await Promise.all([
        queryFlashcards(
            { query, options: { ...baseOptions, includeConflicts: false } },
            requestLane(params.latestKey, "clean"),
        ),
        queryFlashcards(
            { query, options: { ...baseOptions, includeConflicts: true } },
            requestLane(params.latestKey, "all"),
        ),
    ]);
    const cleanTotal = Number(cleanRes?.total);
    const allTotal = Number(allRes?.total);
    const eligible = Number.isFinite(cleanTotal) && cleanTotal >= 0
        ? cleanTotal
        : (Array.isArray(cleanRes?.cards) ? cleanRes.cards.length : 0);
    const all = Number.isFinite(allTotal) && allTotal >= 0
        ? allTotal
        : (Array.isArray(allRes?.cards) ? allRes.cards.length : 0);
    const conflicts = Math.max(0, all - eligible);
    return { supported: true, ...normalizeDocMicroCount(eligible, conflicts, params.cap) };
}

export interface DocMicroQueueResult extends DualTrackDueResult {
    supported: boolean;
    rootID: string;
}

/** 打开 doc scope normal 会话；失败/不支持返回 supported:false，不伪造成功。 */
export async function loadDocMicroQueue(params: {
    v2State?: FlashcardV2State | null;
    rootID: string;
    now?: number;
    sessionID?: string;
}): Promise<DocMicroQueueResult> {
    const rootID = String(params?.rootID ?? "").trim();
    if (!rootID || !isV2Active(params?.v2State) || !hasV2TransportAvailable()) {
        return {
            cards: [],
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            supported: false,
            rootID,
        };
    }
    const now = params.now ?? Date.now();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const res = await loadDueQueueDualTrack({
        v2State: params.v2State,
        scopeKey: `doc:${rootID}`,
        reviewedIDs: [],
        isCram: false,
        now,
        reviewDayStart: dayStart.getTime(),
        reviewDayEnd: dayStart.getTime() + 86_400_000,
        ...(params.sessionID ? { sessionID: params.sessionID } : {}),
    });
    return { ...res, supported: true, rootID };
}

export async function rateDocMicroCard(params: {
    v2State?: FlashcardV2State | null;
    card: DualTrackDueCard;
    rating: Rating;
    reviewedIDs?: string[];
    durationMs?: number;
    operationID?: string;
}): Promise<{ buriedSiblingIDs: string[]; leechTagged: boolean; operationID?: string; eventID?: string; nextStateRevisionID?: string }> {
    return reviewCardDualTrack({
        v2State: params.v2State,
        card: params.card,
        rating: params.rating,
        reviewedIDs: params.reviewedIDs ?? [],
        isCram: false,
        durationMs: params.durationMs ?? 0,
        operationID: params.operationID,
    });
}

export async function skipDocMicroCard(params: {
    v2State?: FlashcardV2State | null;
    card: DualTrackDueCard;
    sessionID?: string;
}): Promise<boolean> {
    if (!params?.card || !params.v2State) return false;
    return skipV2SessionCardSafe({
        v2State: params.v2State,
        sessionID: params.card.v2SessionID || params.sessionID || "",
        cardID: params.card.cardID,
    });
}

export async function finishDocMicroSession(params: {
    v2State?: FlashcardV2State | null;
    sessionID?: string;
    status?: "completed" | "abandoned";
}): Promise<void> {
    await finishV2SessionSafe(params.v2State, params.sessionID, { status: params.status ?? "completed" });
}

export interface DocMicroFace {
    frontHtml: string;
    fullHtml: string;
    attrs: Record<string, string>;
    interactive: boolean;
    renderModel: any;
}

/**
 * 装载当前卡面：优先 RenderModel + 块 DOM（复用主复习 face plan / 遮挡遮罩 / 多块拼接），
 * 其次共享 V2 fallback face；检测到交互题型（选择/判断/填空/打字/听写等）标记 interactive，
 * 交组件引导「在完整复习中打开」，不做不完整的作答器。不写任何卡片/块/Markdown。
 */
export async function fetchDocMicroFace(card: DualTrackDueCard): Promise<DocMicroFace | null> {
    if (!card?.cardID) return null;
    const model = await fetchV2RenderModelSafe(card.cardID).catch(() => null);
    const modelBlockID = resolveV2BlockID(model) || String((card as any).blockID || "").trim();
    const blockID = modelBlockID || String((card as any).v2SourceID || card.cardID || "").trim();
    let dom = "";
    let attrs: Record<string, string> = {};
    if (blockID) {
        const [domRes, attrsRes] = await Promise.all([
            getBlockDOM(blockID).catch(() => ""),
            getBlockAttrs(blockID).catch(() => ({})),
        ]);
        dom = domRes || "";
        attrs = attrsRes || {};
    }
    let frontHtml = "";
    let fullHtml = "";
    if (!dom) {
        const fallback = buildV2FallbackFaceHtml(model ?? card);
        if (fallback) {
            frontHtml = fallback.frontHtml || "";
            fullHtml = fallback.hasBack
                ? `${fallback.frontHtml}<hr class="lv-v2-face-sep"/>${fallback.backHtml}`
                : frontHtml;
        }
    } else {
        const safeAttrs = attrs || {};
        const customQ = extractCardQuestionAttr(safeAttrs);
        const customA = extractCardAnswerAttr(safeAttrs);
        const faceKind = resolveReviewFaceKind(dom, safeAttrs, customQ, customA);
        frontHtml = maskMarkedAnswersForQuestion(dom, customQ, customA, safeAttrs, faceKind);
        fullHtml = dom;
        if (model) {
            const facePlan = buildV2FacePlan(model, { optionOrder: (card as any).v2OptionOrder });
            const planKind = resolveReviewFaceKind(dom, safeAttrs, customQ, customA, facePlan.activeOcclusionIDs);
            if (planKind === "superblock-cloze") {
                const grouped = buildV2SuperblockClozeFaces(dom, facePlan.activeOcclusionIDs);
                if (grouped) {
                    frontHtml = grouped.frontHtml;
                    fullHtml = grouped.answerHtml;
                }
            } else if (faceKind === "native") {
                const refIDs = [...new Set([...facePlan.frontRefIDs, ...facePlan.backRefIDs])]
                    .filter((id) => id && id !== blockID)
                    .slice(0, 20);
                const refDomMap = new Map<string, string>([[blockID, dom]]);
                if (refIDs.length > 0) {
                    const fetched = await Promise.all(
                        refIDs.map(async (id) => [id, await getBlockDOM(id).catch(() => "")] as const),
                    );
                    for (const [id, d] of fetched) if (d) refDomMap.set(id, d);
                }
                if (facePlan.revealMode === "steps" && facePlan.backRefIDs.length > 0) {
                    const frontRaw = facePlan.frontRefIDs.map((id) => refDomMap.get(id)).filter(Boolean).join("\n") || dom;
                    const frontMasked = facePlan.activeOcclusionIDs.length > 0
                        ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, false)
                        : maskMarkedAnswersForQuestion(frontRaw, customQ, customA, safeAttrs, faceKind);
                    const frontRevealed = facePlan.activeOcclusionIDs.length > 0
                        ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, true)
                        : frontRaw;
                    const backBlocks = facePlan.backRefIDs.map((id) => refDomMap.get(id) ?? "").filter(Boolean);
                    frontHtml = frontMasked;
                    fullHtml = [frontRevealed, ...backBlocks].join('<hr class="lv-v2-face-sep"/>');
                } else if (facePlan.isMultiBlock && (facePlan.backRefIDs.length > 0 || facePlan.frontRefIDs.length > 1)) {
                    const frontRaw = facePlan.frontRefIDs.map((id) => refDomMap.get(id)).filter(Boolean).join("\n") || dom;
                    const backRaw = facePlan.backRefIDs.map((id) => refDomMap.get(id)).filter(Boolean).join("\n");
                    const fullRaw = [frontRaw, backRaw].filter(Boolean).join('<hr class="lv-v2-face-sep"/>');
                    frontHtml = facePlan.activeOcclusionIDs.length > 0
                        ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, false)
                        : maskMarkedAnswersForQuestion(frontRaw, customQ, customA, safeAttrs, faceKind);
                    fullHtml = facePlan.activeOcclusionIDs.length > 0
                        ? applyV2ClozeMaskToHtml(fullRaw, facePlan.activeOcclusionIDs, true)
                        : fullRaw;
                } else if (facePlan.activeOcclusionIDs.length > 0) {
                    frontHtml = applyV2ClozeMaskToHtml(dom, facePlan.activeOcclusionIDs, false);
                    fullHtml = applyV2ClozeMaskToHtml(dom, facePlan.activeOcclusionIDs, true);
                }
            }
        }
    }
    if (!frontHtml) return null;
    const quiz = parseInteractiveQuiz({ domHtml: fullHtml || frontHtml, attrs });
    const variantKey = String((card as any).v2VariantKey ?? "").toLowerCase();
    const interactive = Boolean(quiz && quiz.hasInteractiveWidgets)
        || /^(choice|judge|fill|typing|dictation|mixed|quiz|exam|interactive)/.test(variantKey);
    return { frontHtml, fullHtml: fullHtml || frontHtml, attrs, interactive, renderModel: model };
}
