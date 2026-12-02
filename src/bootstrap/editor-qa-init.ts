/**
 * 编辑器问答装饰与闪卡业务中枢集成（Editor QA & Flashcard Actions）
 *
 * 唯一悬浮胶囊（#lv-shared-block-capsule）与菜单（.lv-bam）已完全交由全生态底座 lvBlockAssistant 接管；
 * 本模块仅保留纯闪卡业务逻辑：
 * - Alt+Q 免侵入属性问答制卡（含防重复入组保护与 data-flashcard-source="false" 守卫）
 * - 划词挖空制卡 / 图片遮挡卡 / 卡包移出与刷新唯一胶囊状态徽标
 */

import { isBlockElementReadOnly, isCardEditorBlock } from "@/core/editor-qa-service";
import { loadQuestionAttrDialog, loadOcclusionEditor, loadSuperblockCardDialog } from "@/bootstrap/chunk-loaders";
import { lvBlockAssistant } from "@/libs/notice";
import { findActiveProtyleBlockElement, findFloatingPillAnchor, resolveCompactBlockAnchor } from "@/core/block-dom-utils";
import { lvLog } from "@/libs/log";
import {
    sqlQuery,
    setBlockAttrs,
    getBlockAttrs,
    getBlockMarkdown,
    getChildBlocks,
    updateBlock,
    deleteBlock,
    flushTransaction,
} from "@/api/siyuan";
import { getRiffDecks, createRiffDeck, getRiffCardsByBlockIDs, type RiffDeck } from "@/api/riff";
import {
    extractCardQuestionAttr,
    extractCardAnswerAttr,
    extractAttrQaSubtype,
    extractAttrQaHint,
    extractAttrQaBidi,
    buildAttrQaSubtypeAttrs,
    buildAttrQaClearAttrs,
    isBlockFlashcardExcluded,
    isBlockV2FlashcardSource,
    type AttrQaSubtype,
} from "@/core/block-attributes";
import { addRiffCards, enrollCardsDualTrack, formatRiffCardEntryError } from "@/api/due-shared";
import { removeCardsFromDeckFlow } from "@/core/card-operations";
import { validateCardEntry } from "@/core/card-entry-gate";
import { parseSuperBlockMarkdown } from "@/core/flashcard-quality";
import {
    parseRiffBlocksResponse,
    buildSuperblockMarkdown,
    cleanSubBlockMarkdown,
    resolveNextSiblingCandidateFromDom,
    collectSuperblockCandidateBlockIDs,
} from "@/core/superblock-card";
import { svelteDialog, bindMobileVisualViewport } from "@/libs/dialog";
import { buildOcclusionEditorDialogArgs } from "@/bootstrap/dialog-openers";
import { CARDS_SECRET_SLOTS, readCardsSecretSlot } from "@/core/secrets";

export { parseRiffBlocksResponse };

function isDocumentRootElement(el: Element | null): boolean {
    if (!el) return true;
    return el.classList.contains("protyle-wysiwyg")
        || el.classList.contains("protyle-title")
        || el.getAttribute("data-type") === "NodeDocument";
}

function findContentBlockFromNode(node: Node | null): HTMLElement | null {
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    if (!el) return null;
    const candidate = el.closest?.(".protyle-wysiwyg [data-node-id]") as HTMLElement | null;
    if (!candidate || isDocumentRootElement(candidate)) return null;
    return candidate;
}

export function resolveActiveEditorContentBlockId(options: { fallbackToFirstBlock?: boolean } = {}): string {
    if (typeof document === "undefined") return "";
    // 1. 优先从实时文本选区 / 光标（document.getSelection）解析正文块，规避 activeElement 命中根文档容器
    const sel = document.getSelection();
    if (sel && sel.rangeCount > 0) {
        const fromAnchor = findContentBlockFromNode(sel.anchorNode);
        if (fromAnchor) return fromAnchor.getAttribute("data-node-id") || "";
        const range = sel.getRangeAt(0);
        const fromRange = findContentBlockFromNode(range.commonAncestorContainer);
        if (fromRange) return fromRange.getAttribute("data-node-id") || "";
    }

    // 2. 次优从 activeElement 向上寻找正文块（排除文档根节点与文档标题）
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement) {
        const fromActive = findContentBlockFromNode(activeEl);
        if (fromActive) return fromActive.getAttribute("data-node-id") || "";
    }

    // 3. 多选块选中态（优先激活分屏）
    const activeSelectedEls = document.querySelectorAll(".layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg--select[data-node-id]");
    const selectedEls = activeSelectedEls.length > 0
        ? activeSelectedEls
        : document.querySelectorAll(".protyle-wysiwyg--select[data-node-id]");
    for (let i = 0; i < selectedEls.length; i++) {
        const el = selectedEls[i];
        if (!isDocumentRootElement(el)) {
            const id = el.getAttribute("data-node-id") || "";
            if (id) return id;
        }
    }

    // 4. 若光标在文档标题或根编辑器游离态，回退当前活动编辑器内的首个正文块
    const inTitleOrRoot = (activeEl instanceof HTMLElement && (
        Boolean(activeEl.closest(".protyle-title"))
        || activeEl.classList.contains("protyle-title__input")
        || activeEl.classList.contains("protyle-wysiwyg")
    ));
    if (options.fallbackToFirstBlock || inTitleOrRoot) {
        const activeProtyle = (activeEl instanceof HTMLElement ? activeEl.closest(".protyle") : null)
            || document.querySelector(".layout__wnd--active .protyle:not(.fn__none)")
            || document.querySelector(".protyle:not(.fn__none)");
        const focusBlock = activeProtyle?.querySelector(".protyle-wysiwyg [data-node-id]:focus-within:not(.protyle-title)");
        if (focusBlock && !isDocumentRootElement(focusBlock)) {
            return focusBlock.getAttribute("data-node-id") || "";
        }
        const blocks = activeProtyle?.querySelectorAll(".protyle-wysiwyg > [data-node-id]") ?? [];
        for (let i = 0; i < blocks.length; i++) {
            const blk = blocks[i];
            if (!isDocumentRootElement(blk)) {
                const id = blk.getAttribute("data-node-id") || "";
                if (id) return id;
            }
        }
    }
    return "";
}

function isBlockActionPluginAlive(plugin: any): boolean {
    return Boolean(plugin)
        && !plugin.isUnloaded
        && !plugin.isUnloading
        && !plugin.disposerRegistry?.isDisposed;
}

async function loadAvailableDecks(v2State: any): Promise<RiffDeck[]> {
    try {
        const list = v2State === "Active"
            ? await import("@/api/v2-adapter").then(m => m.listDecksDualTrack("Active"))
            : await getRiffDecks();
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

async function resolveOrCreateDefaultDeck(v2State: any, knownDecks?: RiffDeck[]): Promise<RiffDeck | null> {
    const allDecks = Array.isArray(knownDecks) && knownDecks.length > 0
        ? knownDecks
        : await loadAvailableDecks(v2State);
    const existing = allDecks.find((d: any) => d?.name === "小驴闪卡") || allDecks[0];
    if (existing?.id) return existing;
    try {
        if (v2State === "Active") {
            const v2Created = await import("@/api/v2-adapter").then(m => m.createReviewSetOrRiffDeck(v2State, "小驴闪卡")).catch(() => null);
            if (v2Created?.id) return v2Created;
        }
        const created = await createRiffDeck("小驴闪卡");
        return created?.id ? created : null;
    } catch {
        return null;
    }
}

export async function verifyAndEnsureEnrolled(params: {
    blockID: string;
    deckID: string;
    deckName: string;
    enrollResult: unknown;
    v2State: any;
}): Promise<{ ok: boolean; reason?: string }> {
    const { blockID, deckID, deckName, enrollResult, v2State } = params;
    if (enrollResult === false || (enrollResult && typeof enrollResult === "object" && (enrollResult as any).ok === false)) {
        return { ok: false, reason: `未能将卡片加入卡组「${deckName}」` };
    }
    if (enrollResult && typeof enrollResult === "object" && (enrollResult as any).enrolled === false) {
        return { ok: false, reason: `未能将卡片加入卡组「${deckName}」` };
    }
    if (v2State === "Active") {
        if (!enrollResult || typeof enrollResult !== "object") {
            return { ok: false, reason: `V2 制卡未返回有效结果，未能加入卡组「${deckName}」` };
        }
        const data = enrollResult as any;
        const srcCount = Array.isArray(data.sources) ? data.sources.length : 0;
        const cardCount = Array.isArray(data.cards) ? data.cards.length : 0;
        const sidCount = Array.isArray(data.sourceIDs) ? data.sourceIDs.length : 0;
        const cidCount = Array.isArray(data.cardIDs) ? data.cardIDs.length : 0;
        if (srcCount === 0 && cardCount === 0 && sidCount === 0 && cidCount === 0) {
            return { ok: false, reason: `V2 制卡未生成有效卡源，未能加入卡组「${deckName}」` };
        }
        return { ok: true };
    }

    const probeBlockInDeck = async (): Promise<{ reachable: boolean; confirmed: boolean }> => {
        const [attrsRes, riffRes] = await Promise.all([
            getBlockAttrs(blockID).catch((e) => ({ __probeErr: e })),
            getRiffCardsByBlockIDs([blockID]).catch((e) => ({ __probeErr: e })),
        ]);
        const hasAttrs = Boolean(attrsRes && typeof attrsRes === "object" && !("__probeErr" in attrsRes));
        const hasRiff = Boolean(riffRes && typeof riffRes === "object" && !("__probeErr" in riffRes) && "blocks" in riffRes);
        if (!hasAttrs && !hasRiff) {
            return { reachable: false, confirmed: false };
        }
        if (hasAttrs) {
            const rawDecks = String((attrsRes as Record<string, unknown>)["custom-riff-decks"] || "").trim();
            if (rawDecks.split(",").map(s => s.trim()).filter(Boolean).includes(deckID)) {
                return { reachable: true, confirmed: true };
            }
        }
        if (hasRiff) {
            const parsed = parseRiffBlocksResponse((riffRes as any).blocks, blockID);
            if (parsed.deckIDs.includes(deckID)) {
                return { reachable: true, confirmed: true };
            }
        }
        return { reachable: true, confirmed: false };
    };

    const firstProbe = await probeBlockInDeck();
    if (!firstProbe.reachable || firstProbe.confirmed) {
        return { ok: true };
    }

    // 实证发现入组尚未落盘：主动刷盘并补调一次 addRiffCards 后复核
    try {
        await flushTransaction().catch(() => {});
        await addRiffCards(deckID, [blockID]);
    } catch {
        // 交由复核统一报错
    }
    const secondProbe = await probeBlockInDeck();
    if (!secondProbe.reachable || secondProbe.confirmed) {
        return { ok: true };
    }
    return {
        ok: false,
        reason: `卡片未能真实加入卡组「${deckName}」（内核未确认入组），请重试或检查块状态`,
    };
}

export interface AltQDuplicateCheckInput {
    domAttrs?: Record<string, string>;
    targetDeckID?: string;
    existingDeckIDs?: string[];
    isInV2Index?: boolean;
}

export interface AltQDuplicateCheckResult {
    excluded: boolean;
    alreadyCard: boolean;
    duplicateInTargetDeck: boolean;
    existingDeckIDs: string[];
}

export function checkAltQDuplicateCard(input: AltQDuplicateCheckInput): AltQDuplicateCheckResult {
    const attrs = input.domAttrs ?? {};
    if (isBlockFlashcardExcluded(attrs)) {
        return {
            excluded: true,
            alreadyCard: false,
            duplicateInTargetDeck: false,
            existingDeckIDs: [],
        };
    }
    const deckSet = new Set<string>(
        (input.existingDeckIDs ?? []).map(d => String(d || "").trim()).filter(Boolean),
    );
    const rawDecks = String(attrs["custom-riff-decks"] || "").trim();
    for (const d of rawDecks.split(",").map(s => s.trim()).filter(Boolean)) {
        deckSet.add(d);
    }
    const existingDeckIDs = Array.from(deckSet);
    const alreadyCard = existingDeckIDs.length > 0
        || isBlockV2FlashcardSource(attrs)
        || Boolean(input.isInV2Index);
    const targetDeckID = String(input.targetDeckID || "").trim();
    const duplicateInTargetDeck = Boolean(
        (targetDeckID && deckSet.has(targetDeckID))
        || (alreadyCard && !targetDeckID),
    );
    return {
        excluded: false,
        alreadyCard,
        duplicateInTargetDeck,
        existingDeckIDs,
    };
}

export function setupEditorQaIntegration(_plugin: any) {
    const onCardTitleSaved = (ev: Event) => {
        const blockId = (ev as CustomEvent)?.detail?.blockId;
        if (typeof blockId === "string" && blockId) {
            lvBlockAssistant.refreshCapsule(blockId);
        } else {
            lvBlockAssistant.refreshCapsule();
        }
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("flashcard-title-saved", onCardTitleSaved);
    }
    return {
        scan: () => {
            lvBlockAssistant.refreshCapsule();
        },
        dispose: () => {
            if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
                document.removeEventListener("flashcard-title-saved", onCardTitleSaved);
            }
        },
    };
}

export async function openPluginBlockActionCenter(plugin: any, blockID: string, anchor: HTMLElement): Promise<void> {
    if (!lvBlockAssistant.isEnabled() || !isBlockActionPluginAlive(plugin)) {
        return;
    }
    const targetAnchor = resolveCompactBlockAnchor(blockID, anchor, true) || findFloatingPillAnchor(blockID) || document.body;
    lvBlockAssistant.openMenu(blockID, targetAnchor);
}

function collectSuperBlockSubBlocksFromDom(sbContainer: Element): HTMLElement[] {
    return Array.from(sbContainer.children).filter((child): child is HTMLElement => {
        if (
            child.classList.contains("protyle-action")
            || child.classList.contains("protyle-attr")
            || child.classList.contains("protyle-gutters")
        ) {
            return false;
        }
        return child.hasAttribute("data-node-id")
            || child.hasAttribute("data-type")
            || child.classList.contains("p")
            || child.classList.contains("li")
            || child.classList.contains("list");
    });
}

function extractDomAttrsFromBlockEl(el: Element | null): Record<string, string> {
    const domAttrs: Record<string, string> = {};
    try {
        const attrs = el?.attributes;
        if (attrs) {
            for (let i = 0; i < attrs.length; i++) {
                const a = attrs[i];
                if (a && (a.name.startsWith("custom-") || a.name === "data-flashcard-source")) {
                    domAttrs[a.name] = a.value;
                }
            }
        }
    } catch {}
    return domAttrs;
}

function extractCleanPreviewTextFromElement(el: Element | null, isSuperBlock = false): string {
    if (!el) return "";
    try {
        const clone = el.cloneNode(true) as Element;
        clone.querySelectorAll(".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill").forEach((n) => n.remove());
        if (isSuperBlock) {
            const children = collectSuperBlockSubBlocksFromDom(clone);
            const parts = children
                .map((child) => (child.textContent ?? "").replace(/\s+/g, " ").trim())
                .filter(Boolean);
            if (parts.length > 0) {
                return parts.join("\n").slice(0, 2000);
            }
        }
        const editable = clone.querySelector('[contenteditable="true"]');
        return (editable?.textContent ?? clone.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, isSuperBlock ? 2000 : 300);
    } catch {
        return "";
    }
}

interface QaBlockScopeSnapshot {
    blockID: string;
    domAttrs: Record<string, string>;
    existingDeckIDs: Set<string>;
    isInV2Index: boolean;
    isAlreadyCard: boolean;
    currentQ: string;
    currentA: string;
    currentSubtype: AttrQaSubtype | null;
    currentHint: string;
    currentBidi: boolean;
    previewText: string;
    excluded: boolean;
}

async function resolveQaBlockScopeSnapshot(
    plugin: any,
    id: string,
    el: Element | null,
    isSuperBlock: boolean,
): Promise<QaBlockScopeSnapshot> {
    const domAttrs = extractDomAttrsFromBlockEl(el);
    let previewText = extractCleanPreviewTextFromElement(el, isSuperBlock);
    let excluded = isBlockFlashcardExcluded(domAttrs);

    if (!excluded && (!previewText || previewText === "(空内容块)")) {
        try {
            const safeId = id.replace(/'/g, "''");
            const rows = await Promise.race([
                sqlQuery(`SELECT content, markdown, ial FROM blocks WHERE id = '${safeId}' LIMIT 1`),
                new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 250)),
            ]);
            if (rows && rows[0]) {
                if (isBlockFlashcardExcluded(rows[0].ial)) {
                    excluded = true;
                }
                previewText = (rows[0].content || rows[0].markdown || "").replace(/\s+/g, " ").trim().slice(0, isSuperBlock ? 2000 : 300);
            }
        } catch {}
    }
    if (!previewText) previewText = "(空内容块)";

    const existingDeckIDs = new Set<string>();
    const rawDecks = String(domAttrs["custom-riff-decks"] || "").trim();
    for (const d of rawDecks.split(",").map(s => s.trim()).filter(Boolean)) {
        existingDeckIDs.add(d);
    }
    let isInV2Index = Boolean(plugin?.v2SourceIndex?.hasBlock?.(id));
    if (isInV2Index && typeof plugin?.v2SourceIndex?.getEntriesForBlock === "function") {
        try {
            for (const entry of plugin.v2SourceIndex.getEntriesForBlock(id) ?? []) {
                if (typeof entry?.deckID === "string" && entry.deckID.trim()) {
                    existingDeckIDs.add(entry.deckID.trim());
                }
            }
        } catch {}
    }
    if (existingDeckIDs.size === 0) {
        try {
            const { blocks } = await Promise.race([
                getRiffCardsByBlockIDs([id]),
                new Promise<{ blocks: any }>((resolve) => setTimeout(() => resolve({ blocks: [] }), 250)),
            ]);
            const parsedRiff = parseRiffBlocksResponse(blocks, id);
            for (const d of parsedRiff.deckIDs) {
                existingDeckIDs.add(d);
            }
            if (parsedRiff.hasCardRecord) {
                isInV2Index = true;
            }
        } catch {}
    }

    const currentQ = extractCardQuestionAttr(domAttrs);
    const currentA = extractCardAnswerAttr(domAttrs);
    const currentSubtype = extractAttrQaSubtype(domAttrs);
    const currentHint = extractAttrQaHint(domAttrs);
    const currentBidi = currentSubtype === "dual" ? extractAttrQaBidi(domAttrs) : true;
    const dupState = checkAltQDuplicateCard({
        domAttrs,
        existingDeckIDs: Array.from(existingDeckIDs),
        isInV2Index,
    });

    return {
        blockID: id,
        domAttrs,
        existingDeckIDs,
        isInV2Index,
        isAlreadyCard: dupState.alreadyCard,
        currentQ,
        currentA,
        currentSubtype,
        currentHint,
        currentBidi,
        previewText,
        excluded,
    };
}

export async function openPluginCardQuestionDialog(plugin: any, blockID?: string): Promise<void> {
    let targetId = (blockID ?? "").trim();
    if (targetId && typeof document !== "undefined") {
        const explicitEl = findActiveProtyleBlockElement(targetId);
        if (explicitEl && isDocumentRootElement(explicitEl)) {
            targetId = "";
        }
    }
    if (!targetId) {
        targetId = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: false });
    }
    if (!targetId) {
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock ?? "请将光标置于要提问的笔记段落中", 2500, "info");
        return;
    }

    const activeBlockForGuard = typeof document !== "undefined"
        ? findActiveProtyleBlockElement(targetId)
        : null;
    if (isBlockElementReadOnly(activeBlockForGuard)) {
        plugin.showNotice("当前文档处于只读锁定状态，已拦截写入操作", 2400, "info");
        return;
    }
    if (isBlockFlashcardExcluded(activeBlockForGuard)) {
        plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
        return;
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? "检测到思源闪卡 V2 存在同步分歧（LegacyDiverged），请先在思源原生闪卡面板完成迁移后再写入"
            : "思源闪卡 V2 正在迁移准备中（Preparing），暂受写保护，请稍后再试";
        plugin.showNotice(tip, 3600, "error");
        return;
    }

    lvLog("info", `[attr-qa] opening question dialog for block: ${targetId}`);

    try {
        plugin.showNotice(plugin.i18n.cardQuestionOpening ?? "正在打开免侵入属性问答设置…", 800, "info");

        const isTargetSuperBlock = Boolean(
            activeBlockForGuard
            && (activeBlockForGuard.getAttribute("data-type") === "NodeSuperBlock" || activeBlockForGuard.classList.contains("sb")),
        );
        const enclosingSuperBlockEl = activeBlockForGuard
            ? (isTargetSuperBlock
                ? activeBlockForGuard
                : (activeBlockForGuard.closest?.('[data-type="NodeSuperBlock"], .sb') as HTMLElement | null))
            : null;
        const safeSuperBlockEl = enclosingSuperBlockEl && !isDocumentRootElement(enclosingSuperBlockEl)
            ? enclosingSuperBlockEl
            : null;
        const superBlockId = safeSuperBlockEl?.getAttribute("data-node-id") || "";

        let sbSnap: QaBlockScopeSnapshot | null = null;
        let paraSnap: QaBlockScopeSnapshot | null = null;
        let superblockScopeProp: any = null;
        let primarySnap: QaBlockScopeSnapshot;

        if (safeSuperBlockEl && superBlockId) {
            const subBlocks = collectSuperBlockSubBlocksFromDom(safeSuperBlockEl);
            let paragraphEl: HTMLElement | null = isTargetSuperBlock ? null : activeBlockForGuard;
            if (isTargetSuperBlock && typeof document !== "undefined") {
                const anchorEl = findContentBlockFromNode(document.getSelection()?.anchorNode ?? null);
                if (anchorEl && anchorEl !== safeSuperBlockEl && safeSuperBlockEl.contains(anchorEl)) {
                    paragraphEl = anchorEl;
                } else {
                    paragraphEl = subBlocks[0] ?? null;
                }
            }
            const paragraphId = paragraphEl?.getAttribute("data-node-id") || "";
            sbSnap = await resolveQaBlockScopeSnapshot(plugin, superBlockId, safeSuperBlockEl, true);
            if (isTargetSuperBlock && sbSnap.excluded) {
                plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                return;
            }
            if (paragraphId && paragraphId !== superBlockId) {
                paraSnap = await resolveQaBlockScopeSnapshot(plugin, paragraphId, paragraphEl, false);
                if (!isTargetSuperBlock && paraSnap.excluded) {
                    plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                    return;
                }
            }
            const childHasOwnAttrQa = Boolean(!isTargetSuperBlock && paraSnap && (paraSnap.currentQ || paraSnap.currentA));
            const defaultScope: "superblock" | "paragraph" = (!sbSnap.excluded && !childHasOwnAttrQa)
                ? "superblock"
                : (paraSnap ? "paragraph" : "superblock");

            const toDialogSnap = (snap: QaBlockScopeSnapshot) => ({
                blockID: snap.blockID,
                initialQuestion: snap.currentQ,
                initialAnswer: snap.currentA,
                initialSubtype: snap.currentSubtype,
                initialHint: snap.currentHint,
                initialBidi: snap.currentBidi,
                isAlreadyCard: snap.isAlreadyCard,
                existingDeckIDs: Array.from(snap.existingDeckIDs),
                previewText: snap.previewText,
            });

            primarySnap = (defaultScope === "superblock" ? sbSnap : paraSnap) ?? sbSnap;
            superblockScopeProp = {
                superBlockID: superBlockId,
                paragraphBlockID: paraSnap?.blockID || "",
                subBlockCount: Math.max(subBlocks.length, 1),
                defaultScope,
                superblockData: toDialogSnap(sbSnap),
                paragraphData: paraSnap ? toDialogSnap(paraSnap) : null,
            };
        } else {
            primarySnap = await resolveQaBlockScopeSnapshot(plugin, targetId, activeBlockForGuard, false);
            if (primarySnap.excluded) {
                plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                return;
            }
        }

        const initialTargetId = primarySnap.blockID;
        const QuestionAttrComp = await loadQuestionAttrDialog();
        if (!QuestionAttrComp) throw new Error("加载问答弹窗组件失败");

        const v2State = plugin?.flashcardV2?.state ?? null;
        let resolvedDecks: RiffDeck[] = [];
        const loadDecksPromise = loadAvailableDecks(v2State).then((decks) => {
            resolvedDecks = decks;
            try {
                document.dispatchEvent(new CustomEvent("lv-cards:decks-updated", { detail: { blockID: initialTargetId, decks } }));
            } catch {}
            return decks;
        }).catch(() => [] as RiffDeck[]);

        const resolveScopeSnapshot = (id: string): QaBlockScopeSnapshot => {
            if (sbSnap && sbSnap.blockID === id) return sbSnap;
            if (paraSnap && paraSnap.blockID === id) return paraSnap;
            return primarySnap;
        };

        const initialDecks: RiffDeck[] = [];
        let dialogHandle: { close: () => void } | null = null;
        dialogHandle = svelteDialog({
            title: plugin.i18n.cardQuestionTitle ?? "设置属性问答卡 (问题 · 自定义答案)",
            component: QuestionAttrComp,
            width: "min(860px, 94vw)",
            props: {
                blockID: initialTargetId,
                initialQuestion: primarySnap.currentQ,
                initialAnswer: primarySnap.currentA,
                initialSubtype: primarySnap.currentSubtype,
                initialHint: primarySnap.currentHint,
                initialBidi: primarySnap.currentBidi,
                isAlreadyCard: primarySnap.isAlreadyCard,
                existingDeckIDs: Array.from(primarySnap.existingDeckIDs),
                decksLoading: true,
                previewText: primarySnap.previewText,
                superblockScope: superblockScopeProp,
                decks: initialDecks,
                t: plugin.i18n,
                aiSettings: {
                    aiMode: plugin.settings.aiMode,
                    aiEndpoint: plugin.settings.aiEndpoint,
                    aiKey: plugin.settings.aiKey || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.aiKey),
                    aiModel: plugin.settings.aiModel,
                    aiSensitiveTerms: plugin.settings.aiSensitiveTerms,
                    killSwitch: plugin.killSwitch,
                    aiTargets: typeof plugin.aiProviderTargets === "function" ? plugin.aiProviderTargets() : [],
                    costLedger: plugin.costLedger,
                    aiCostBudgetEnabled: plugin.settings.aiCostBudgetEnabled,
                    aiCostMonthlyCap: plugin.settings.aiCostMonthlyCap,
                },
                onSave: async (payload: { question: string; answer?: string; targetDeckID?: string; subtype?: AttrQaSubtype; hint?: string; bidi?: boolean; targetBlockID?: string; scope?: "superblock" | "paragraph" }) => {
                    const saveTargetId = String(payload.targetBlockID || initialTargetId).trim();
                    const saveEl = typeof document !== "undefined"
                        ? findActiveProtyleBlockElement(saveTargetId)
                        : null;
                    if (isBlockElementReadOnly(saveEl)) {
                        plugin.showNotice("当前目标块处于只读锁定状态，已拦截写入操作", 2400, "info");
                        return false;
                    }
                    if (isBlockFlashcardExcluded(saveEl)) {
                        plugin.showNotice("当前目标块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                        return false;
                    }
                    const scopeSnap = resolveScopeSnapshot(saveTargetId);
                    if (scopeSnap.excluded) {
                        plugin.showNotice("当前目标块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                        return false;
                    }

                    const subtype: AttrQaSubtype = payload.subtype ?? (payload.question.trim() ? "recite" : "direct");
                    const newQ = payload.question.trim();
                    const newA = (payload.answer ?? "").trim();
                    const newHint = (payload.hint ?? "").trim();
                    if (subtype === "direct" && !newA) {
                        plugin.showNotice("直接问答型必须填写背面答案", 2000, "info");
                        return false;
                    }
                    if (subtype !== "direct" && !newQ) {
                        plugin.showNotice("提问内容不能为空", 2000, "info");
                        return false;
                    }
                    const patch = buildAttrQaSubtypeAttrs({
                        subtype,
                        question: newQ,
                        answer: newA,
                        hint: newHint,
                        bidi: payload.bidi,
                    });

                    try {
                        await setBlockAttrs(saveTargetId, patch as any);
                    } catch {
                        await new Promise(r => setTimeout(r, 80));
                        await setBlockAttrs(saveTargetId, patch as any);
                    }

                    // 防止 loadDecksPromise 仍在异步飞行时用户提前点击保存导致 targetDeckID 为空
                    const loadedDecks = resolvedDecks.length > 0 ? resolvedDecks : await loadDecksPromise;
                    let targetDeckID = String(payload.targetDeckID || "").trim();
                    const scopeExistingArr = Array.from(scopeSnap.existingDeckIDs);
                    const saveDup = checkAltQDuplicateCard({
                        domAttrs: scopeSnap.domAttrs,
                        targetDeckID,
                        existingDeckIDs: scopeExistingArr,
                        isInV2Index: scopeSnap.isInV2Index,
                    });

                    let skippedDuplicateEnroll = false;
                    let enrolledDeckName = "";
                    const resolveDeckName = (id: string, fallbackObj?: unknown): string => {
                        const matched = loadedDecks.find((d: any) => d?.id === id);
                        if (matched?.name) return matched.name;
                        const fbName = (fallbackObj as any)?.name;
                        if (typeof fbName === "string" && fbName.trim()) return fbName.trim();
                        return "小驴闪卡";
                    };

                    if (targetDeckID) {
                        if (saveDup.duplicateInTargetDeck) {
                            skippedDuplicateEnroll = true;
                            enrolledDeckName = resolveDeckName(targetDeckID);
                        } else {
                            try {
                                const enrollResult = await enrollCardsDualTrack({
                                    v2State,
                                    deckID: targetDeckID,
                                    blockIDs: [saveTargetId],
                                    mode: "basic",
                                    legacyAddFn: addRiffCards,
                                });
                                enrolledDeckName = resolveDeckName(targetDeckID, enrollResult);
                                const verified = await verifyAndEnsureEnrolled({
                                    blockID: saveTargetId,
                                    deckID: targetDeckID,
                                    deckName: enrolledDeckName,
                                    enrollResult,
                                    v2State,
                                });
                                if (!verified.ok) {
                                    plugin.showNotice(verified.reason || "入组校验未通过，未写入目标卡组", 3500, "error");
                                    return false;
                                }
                                scopeSnap.existingDeckIDs.add(targetDeckID);
                                scopeSnap.isAlreadyCard = true;
                                plugin?.v2SourceIndex?.markBlockAdded?.(saveTargetId, "", "basic", targetDeckID);
                            } catch (deckErr: any) {
                                lvLog("warn", `[attr-qa] addRiffCards fallback: ${deckErr?.message || String(deckErr)}`);
                                plugin.showNotice(formatRiffCardEntryError(deckErr, plugin.i18n, deckErr?.message || "入组失败"), 3500, "error");
                                return false;
                            }
                        }
                    } else if (!scopeSnap.isAlreadyCard || scopeSnap.existingDeckIDs.size === 0) {
                        try {
                            const defaultDeck = await resolveOrCreateDefaultDeck(v2State, loadedDecks);
                            if (defaultDeck?.id) {
                                targetDeckID = defaultDeck.id;
                                enrolledDeckName = defaultDeck.name || "小驴闪卡";
                            }
                            if (!targetDeckID) {
                                plugin.showNotice(plugin.i18n.deckJoinFail ?? "默认卡组不可用，入组失败", 3500, "error");
                                return false;
                            }
                            const enrollResult = await enrollCardsDualTrack({
                                v2State,
                                deckID: targetDeckID,
                                blockIDs: [saveTargetId],
                                mode: "basic",
                                legacyAddFn: addRiffCards,
                            });
                            enrolledDeckName = resolveDeckName(targetDeckID, enrollResult);
                            const verified = await verifyAndEnsureEnrolled({
                                blockID: saveTargetId,
                                deckID: targetDeckID,
                                deckName: enrolledDeckName,
                                enrollResult,
                                v2State,
                            });
                            if (!verified.ok) {
                                plugin.showNotice(verified.reason || "入组校验未通过，未写入目标卡组", 3500, "error");
                                return false;
                            }
                            scopeSnap.existingDeckIDs.add(targetDeckID);
                            scopeSnap.isAlreadyCard = true;
                            plugin?.v2SourceIndex?.markBlockAdded?.(saveTargetId, "", "basic", targetDeckID);
                        } catch (deckErr: any) {
                            lvLog("warn", `[attr-qa] addRiffCards fallback: ${deckErr?.message || String(deckErr)}`);
                            plugin.showNotice(formatRiffCardEntryError(deckErr, plugin.i18n, deckErr?.message || "入组失败"), 3500, "error");
                            return false;
                        }
                    } else {
                        skippedDuplicateEnroll = true;
                        const firstExisting = Array.from(scopeSnap.existingDeckIDs)[0] || "";
                        enrolledDeckName = firstExisting ? resolveDeckName(firstExisting) : "目标卡组";
                    }

                    lvBlockAssistant.refreshCapsule(saveTargetId);
                    try {
                        document.dispatchEvent(new CustomEvent("flashcard-title-saved", { detail: { blockId: saveTargetId, question: newQ, answer: newA, subtype, deckID: targetDeckID } }));
                    } catch {}
                    if (skippedDuplicateEnroll) {
                        plugin.showNotice(`该块已在卡组「${enrolledDeckName || "目标卡包"}」中，已保留现有卡片并更新问答属性`, 2200, "info");
                    } else {
                        plugin.showNotice(`已保存并加入卡组「${enrolledDeckName || "小驴闪卡"}」`, 2400, "info");
                    }
                },
                onClear: async (clearBlockID?: string) => {
                    const clearTargetId = String(clearBlockID || initialTargetId).trim();
                    await setBlockAttrs(clearTargetId, buildAttrQaClearAttrs());
                    try {
                        await removePluginCardsFromDeck(plugin, [clearTargetId]);
                    } catch {}
                    const clearSnap = resolveScopeSnapshot(clearTargetId);
                    clearSnap.existingDeckIDs.clear();
                    clearSnap.isAlreadyCard = false;
                    plugin?.v2SourceIndex?.markBlockRemoved?.(clearTargetId);
                    lvBlockAssistant.refreshCapsule(clearTargetId);
                    try {
                        document.dispatchEvent(new CustomEvent("flashcard-title-saved", { detail: { blockId: clearTargetId, question: "", answer: "" } }));
                    } catch {}
                    plugin.showNotice(plugin.i18n.cardQuestionCleared ?? "已清空闪卡问题并移出卡组", 2000, "info");
                },
                onClose: () => dialogHandle?.close(),
            },
        });
    } catch (err: any) {
        plugin.showNotice(err?.message || "打开设置失败", 3000, "error");
    }
}

export function openPluginActiveBlockQuestionDialog(plugin: any): void {
    const blockID = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: false });

    if (blockID) {
        setTimeout(() => { void openPluginCardQuestionDialog(plugin, blockID); }, 60);
    } else {
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock ?? "请将光标置于要提问的笔记段落中，正在为您打开快速制卡", 2500, "info");
        void plugin.openQuickCard();
    }
}

export function openPluginActiveBlockActionCenter(plugin: any): void {
    if (!lvBlockAssistant.isEnabled()) {
        return;
    }
    const blockID = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: true });

    if (!blockID) {
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock ?? "请将光标置于要操作的笔记块中", 2500, "info");
        return;
    }

    const targetEl = findActiveProtyleBlockElement(blockID);
    const safeTarget = (targetEl && !isDocumentRootElement(targetEl)) ? targetEl : null;
    const anchor = findFloatingPillAnchor(blockID)
        || resolveCompactBlockAnchor(blockID, safeTarget, true)
        || document.body;
    void openPluginBlockActionCenter(plugin, blockID, anchor);
}

export function makePluginClozeCard(plugin: any, blockID: string, range?: Range | null, text?: string): void {
    const targetEl = typeof document !== "undefined" ? findActiveProtyleBlockElement(blockID) : null;
    if (isBlockElementReadOnly(targetEl)) {
        plugin.showNotice("当前文档处于只读锁定状态，已拦截写入操作", 2400, "info");
        return;
    }
    if (isBlockFlashcardExcluded(targetEl)) {
        plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
        return;
    }
    let useRange = range ?? null;
    let useText = (text ?? "").trim();
    if (!useRange || !useText) {
        const sel = document.getSelection();
        if (sel && sel.rangeCount > 0) {
            const live = sel.getRangeAt(0);
            const liveText = live.toString().trim();
            if (liveText) {
                useRange = live.cloneRange();
                useText = liveText;
            }
        }
    }
    if (!useRange || !useText) {
        plugin.showNotice("未划选挖空文本，正在为您打开免侵入属性问答制卡", 2500, "info");
        setTimeout(() => { void openPluginCardQuestionDialog(plugin, blockID); }, 80);
        return;
    }
    const sel = document.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(useRange);
    let ok = false;
    try {
        ok = document.execCommand("insertText", false, `==${useText}==`);
    } catch {
        ok = false;
    }
    if (!ok) {
        plugin.showNotice(plugin.i18n.clozeFail, 2500, "error");
        return;
    }
    plugin.openDeckPicker([blockID]);
    lvBlockAssistant.refreshCapsule(blockID);
}

export async function openPluginOcclusionEditor(plugin: any, blockID: string, deckID: string): Promise<void> {
    const targetEl = typeof document !== "undefined" ? findActiveProtyleBlockElement(blockID) : null;
    if (isBlockElementReadOnly(targetEl)) {
        plugin.showNotice("当前文档处于只读锁定状态，已拦截写入操作", 2400, "info");
        return;
    }
    if (isBlockFlashcardExcluded(targetEl)) {
        plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
        return;
    }
    const OcclusionEditor = await loadOcclusionEditor();
    svelteDialog(buildOcclusionEditorDialogArgs(plugin.i18n, OcclusionEditor, blockID, async () => {
        await enrollCardsDualTrack({
            v2State: plugin?.flashcardV2?.state ?? null,
            deckID,
            blockIDs: [blockID],
            mode: "occlusion",
            legacyAddFn: addRiffCards,
        });
        await plugin.rememberSourceFingerprint(blockID);
        plugin?.v2SourceIndex?.markBlockAdded?.(blockID, "", "image-occlusion", deckID);
        lvBlockAssistant.refreshCapsule(blockID);
        plugin.showNotice((plugin.i18n as any).occlusion?.occlusionSaved ?? "遮挡卡保存成功", 2000, "info");
    }));
}

export async function removePluginCardsFromDeck(
    plugin: any,
    blockIDs: string[],
    deckID?: string,
): Promise<{ success: boolean; removedCount: number; error?: string }> {
    try {
        const v2State = plugin?.flashcardV2?.state ?? null;
        const result = await removeCardsFromDeckFlow(
            blockIDs,
            plugin.cardRelations,
            (mutator) => plugin.cardRelationsMutations(mutator),
            {
                ...(deckID ? { deckID } : {}),
                v2State,
            },
        );
        if (!result.hadCards) {
            const msg = plugin.i18n.deckNotCard ?? "该块还不是闪卡";
            plugin.showNotice(msg, 2000, "info");
            return { success: false, removedCount: 0, error: msg };
        }
        for (const id of result.cardIDs) {
            if (!(v2State === "Active" && deckID)) {
                plugin?.v2SourceIndex?.markBlockRemoved?.(id);
            }
            lvBlockAssistant.refreshCapsule(id);
        }
        plugin.showNotice(plugin.i18n.deckRemoved.replace("${n}", String(result.removedCount)), 2000, "info");
        return { success: true, removedCount: result.removedCount };
    } catch (e: any) {
        const msg = formatRiffCardEntryError(e, plugin.i18n, e?.message ?? String(e));
        plugin.showNotice(msg, 3000, "error");
        return { success: false, removedCount: 0, error: msg };
    }
}

export interface MakeSuperblockCardResult {
    ok: boolean;
    blockID?: string;
    deckID?: string;
    reason?: string;
}

async function readBlockSourceMarkdown(blockID: string, el?: HTMLElement | null): Promise<string> {
    try {
        const md = await getBlockMarkdown(blockID);
        if (typeof md === "string" && md.trim()) {
            return cleanSubBlockMarkdown(md) || md.trim();
        }
    } catch {}
    try {
        const safeId = blockID.replace(/'/g, "''");
        const rows = await Promise.race([
            sqlQuery(`SELECT markdown, content FROM blocks WHERE id = '${safeId}' LIMIT 1`),
            new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 250)),
        ]);
        const row = rows?.[0];
        const raw = String(row?.markdown || row?.content || "").trim();
        if (raw) return cleanSubBlockMarkdown(raw) || raw;
    } catch {}
    const domText = (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    return domText;
}

/**
 * 一键「超级块制卡」（支持多块合并、已有超级块直入、单块弹窗构建 3 大高频场景）
 */
export async function makePluginSuperblockCard(
    plugin: any,
    blockID?: string,
    batchIDs?: string[],
): Promise<MakeSuperblockCardResult> {
    const targetIDs = collectSuperblockCandidateBlockIDs({
        blockID,
        batchIDs,
        resolveBlockElement: (id) => findActiveProtyleBlockElement(id),
    });
    if (targetIDs.length === 0) {
        const activeId = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: false });
        if (activeId) targetIDs.push(activeId);
    }
    if (targetIDs.length === 0) {
        plugin.showNotice("请将光标置于或选中要制作超级块闪卡的笔记块", 2500, "info");
        return { ok: false, reason: "no-block" };
    }

    // 1. 统一安全门禁：只读锁定 / V2 写保护 / data-flashcard-source="false"
    const domById = new Map<string, HTMLElement | null>();
    for (const id of targetIDs) {
        const el = typeof document !== "undefined" ? findActiveProtyleBlockElement(id) : null;
        domById.set(id, el);
        if (isBlockElementReadOnly(el)) {
            plugin.showNotice("当前文档处于只读锁定状态，已拦截写入操作", 2400, "info");
            return { ok: false, reason: "readonly" };
        }
        if (isBlockFlashcardExcluded(el)) {
            plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
            return { ok: false, reason: "excluded-source" };
        }
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? "检测到思源闪卡 V2 存在同步分歧（LegacyDiverged），请先在思源原生闪卡面板完成迁移后再写入"
            : "思源闪卡 V2 正在迁移准备中（Preparing），暂受写保护，请稍后再试";
        plugin.showNotice(tip, 3600, "error");
        return { ok: false, reason: "v2-protected" };
    }

    // 补充核查内核 attrs 中的排除标记（防 DOM 未渲染属性漏判）
    for (const id of targetIDs) {
        try {
            const attrs = await getBlockAttrs(id);
            if (isBlockFlashcardExcluded(attrs)) {
                plugin.showNotice("当前块已标记为非闪卡来源（data-flashcard-source=false），已跳过制卡", 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        } catch {}
    }

    const v2State = plugin?.flashcardV2?.state ?? null;

    const runWithPickedDeck = async (
        executor: (deck: { id: string; name: string }) => Promise<MakeSuperblockCardResult>,
    ): Promise<MakeSuperblockCardResult> => {
        const decks = await loadAvailableDecks(v2State);
        if (decks.length === 0) {
            const created = await resolveOrCreateDefaultDeck(v2State, []);
            if (!created?.id) {
                plugin.showNotice(plugin.i18n?.deckJoinFail ?? "默认卡组不可用，入组失败", 3500, "error");
                return { ok: false, reason: "no-deck" };
            }
            return executor({ id: created.id, name: created.name || "小驴闪卡" });
        }
        if (decks.length === 1) {
            return executor({ id: decks[0].id, name: decks[0].name || "小驴闪卡" });
        }

        return new Promise<MakeSuperblockCardResult>((resolve) => {
            let settled = false;
            const finish = (res: MakeSuperblockCardResult) => {
                if (!settled) {
                    settled = true;
                    resolve(res);
                }
            };
            const openPicker = typeof plugin?.openDeckPicker === "function"
                ? (ids: string[], opts: any) => plugin.openDeckPicker(ids, opts)
                : (ids: string[], opts: any) => import("@/bootstrap/dialog-actions").then(m => m.openPluginDeckPicker(plugin, ids, opts));

            void Promise.resolve(openPicker([], {
                skipAdd: true,
                decks,
                onPicked: async (deckID: string, deckName?: string) => {
                    const matchedName = deckName || decks.find(d => d.id === deckID)?.name || "小驴闪卡";
                    const res = await executor({ id: deckID, name: matchedName });
                    finish(res);
                    if (!res.ok) {
                        throw new Error(res.reason || "超级块入组失败");
                    }
                },
            })).catch((err: any) => {
                plugin.showNotice(err?.message || "打开卡组选择器失败", 3000, "error");
                finish({ ok: false, reason: err?.message || "deck-picker-error" });
            });
        });
    };

    const enrollAndVerifyBlock = async (targetBlockId: string, deck: { id: string; name: string }): Promise<void> => {
        const enrollResult = await enrollCardsDualTrack({
            v2State,
            deckID: deck.id,
            blockIDs: [targetBlockId],
            mode: "quick",
            legacyAddFn: addRiffCards,
        });
        const verified = await verifyAndEnsureEnrolled({
            blockID: targetBlockId,
            deckID: deck.id,
            deckName: deck.name,
            enrollResult,
            v2State,
        });
        if (!verified.ok) {
            throw new Error(verified.reason || "入组校验未通过");
        }
        plugin?.v2SourceIndex?.markBlockAdded?.(targetBlockId, "", "basic", deck.id);
        lvBlockAssistant.refreshCapsule(targetBlockId);
    };

    // ── 场景①：选中多个块（batchIDs.length >= 2）──────────────────────
    if (targetIDs.length >= 2) {
        const firstId = targetIDs[0];
        const restIds = targetIDs.slice(1);
        const markdowns: string[] = [];
        for (const id of targetIDs) {
            const md = await readBlockSourceMarkdown(id, domById.get(id));
            if (!md) {
                plugin.showNotice("选中的块中包含空内容块，无法合并为超级块闪卡", 2600, "info");
                return { ok: false, reason: "empty-block" };
            }
            markdowns.push(md);
        }

        const originalFirstMarkdown = markdowns[0];
        let sbMarkdown = "";
        try {
            sbMarkdown = buildSuperblockMarkdown(markdowns, "col");
        } catch (e: any) {
            plugin.showNotice(e?.message || "无法构建超级块结构", 2800, "error");
            return { ok: false, reason: "invalid-superblock" };
        }

        const decision = validateCardEntry({
            blockID: "superblock-draft",
            markdown: sbMarkdown,
            exists: true,
        });
        if (!decision.ok) {
            plugin.showNotice("合并后的超级块缺少有效题干或答案内容，已取消制卡", 2800, "info");
            return { ok: false, reason: decision.issue || "invalid-card" };
        }

        return runWithPickedDeck(async (deck) => {
            try {
                await updateBlock("markdown", sbMarkdown, firstId);
            } catch (writeErr: any) {
                const msg = writeErr?.message || "写入超级块失败";
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            try {
                await enrollAndVerifyBlock(firstId, deck);
            } catch (enrollErr: any) {
                // 写入已改首块但入组失败：立即尝试将首块回滚为原正文，且严禁删除 restIds！
                try {
                    await updateBlock("markdown", originalFirstMarkdown, firstId);
                } catch {}
                const msg = formatRiffCardEntryError(enrollErr, plugin.i18n ?? {}, enrollErr?.message || "超级块入组失败");
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            // 仅在超级块写入 + 真实入组均确认成功后，安全清理后续旧块
            for (const oldId of restIds) {
                try {
                    await deleteBlock(oldId);
                } catch {}
            }
            plugin.showNotice(`已合并 ${targetIDs.length} 个块为超级块闪卡并加入卡组「${deck.name}」`, 2600, "info");
            return { ok: true, blockID: firstId, deckID: deck.id };
        });
    }

    // ── 场景② & ③：单块判定 ──────────────────────────────────────────
    const primaryId = targetIDs[0];
    const primaryEl = domById.get(primaryId) ?? null;
    const primaryMarkdown = await readBlockSourceMarkdown(primaryId, primaryEl);
    const isDomSuperBlock = Boolean(
        primaryEl?.getAttribute("data-type") === "NodeSuperBlock"
        || primaryEl?.classList?.contains("sb"),
    );
    const parsedSb = parseSuperBlockMarkdown(primaryMarkdown);
    const isMarkdownSuperBlock = /^\{\{\{(?:row|col)\b/i.test(primaryMarkdown.trim());

    if (isDomSuperBlock || isMarkdownSuperBlock || parsedSb) {
        // 场景②：当前块已是超级块，校验包含 >= 2 个子块
        let childCount = 0;
        try {
            const children = await getChildBlocks(primaryId);
            if (Array.isArray(children) && children.length > 0) {
                childCount = children.length;
            }
        } catch {}
        if (childCount === 0 && primaryEl) {
            const domChildren = Array.from(primaryEl.children).filter(
                c => !c.classList.contains("protyle-action") && (c.hasAttribute("data-node-id") || c.hasAttribute("data-type")),
            );
            childCount = domChildren.length;
        }
        if (childCount === 0 && parsedSb) {
            childCount = 1 + parsedSb.answers.length;
        }
        if (childCount < 2) {
            plugin.showNotice("当前超级块不足 2 个子块，至少需要 1 个正面题干块和 1 个背面答案块才能制卡", 2800, "info");
            return { ok: false, reason: "insufficient-subblocks" };
        }
        if (primaryEl) {
            const excludedChild = primaryEl.querySelector('[data-flashcard-source="false"]');
            if (excludedChild) {
                plugin.showNotice("超级块内包含标记为非闪卡来源的子块，已跳过制卡", 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        }

        const sbDecision = validateCardEntry({
            blockID: primaryId,
            markdown: primaryMarkdown,
            exists: true,
        });
        if (!sbDecision.ok && !parsedSb) {
            plugin.showNotice("当前超级块题干或答案内容为空，无法制卡", 2600, "info");
            return { ok: false, reason: sbDecision.issue || "invalid-card" };
        }

        return runWithPickedDeck(async (deck) => {
            try {
                await enrollAndVerifyBlock(primaryId, deck);
                plugin.showNotice(`已将超级块制成闪卡并加入卡组「${deck.name}」`, 2400, "info");
                return { ok: true, blockID: primaryId, deckID: deck.id };
            } catch (enrollErr: any) {
                const msg = formatRiffCardEntryError(enrollErr, plugin.i18n ?? {}, enrollErr?.message || "超级块入组失败");
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }
        });
    }

    // ── 场景③：选中单个普通块，弹出轻量对话框 ─────────────────────────
    if (!primaryMarkdown) {
        plugin.showNotice("当前块内容为空，请先输入正面题干内容", 2500, "info");
        return { ok: false, reason: "empty-block" };
    }

    const domNext = resolveNextSiblingCandidateFromDom(primaryEl);
    let nextSibling: { id: string; preview: string; markdown: string; excluded?: boolean } | null = null;
    if (domNext?.id) {
        let excluded = domNext.isExcluded;
        if (!excluded) {
            try {
                const nextAttrs = await getBlockAttrs(domNext.id);
                if (isBlockFlashcardExcluded(nextAttrs)) excluded = true;
            } catch {}
        }
        const nextMd = excluded ? "" : await readBlockSourceMarkdown(domNext.id);
        nextSibling = {
            id: domNext.id,
            preview: domNext.text || nextMd,
            markdown: nextMd || domNext.text,
            excluded,
        };
    }

    const SuperblockCardComp = await loadSuperblockCardDialog();
    if (!SuperblockCardComp) {
        plugin.showNotice("加载超级块制卡弹窗失败", 3000, "error");
        return { ok: false, reason: "dialog-load-failed" };
    }

    let resolvedDecks: RiffDeck[] = [];
    const loadDecksPromise = loadAvailableDecks(v2State).then((decks) => {
        resolvedDecks = decks;
        try {
            document.dispatchEvent(new CustomEvent("lv-cards:decks-updated", { detail: { blockID: primaryId, decks } }));
        } catch {}
        return decks;
    }).catch(() => [] as RiffDeck[]);

    const resolveTargetDeck = async (requestedDeckID?: string): Promise<{ id: string; name: string }> => {
        const list = resolvedDecks.length > 0 ? resolvedDecks : await loadDecksPromise;
        const cleanId = String(requestedDeckID || "").trim();
        if (cleanId) {
            const found = list.find(d => d.id === cleanId);
            return { id: cleanId, name: found?.name || "小驴闪卡" };
        }
        const fallback = await resolveOrCreateDefaultDeck(v2State, list);
        if (!fallback?.id) {
            throw new Error(plugin.i18n?.deckJoinFail ?? "默认卡组不可用，入组失败");
        }
        return { id: fallback.id, name: fallback.name || "小驴闪卡" };
    };

    const mobile = typeof plugin?.isMobileHost === "function"
        ? Boolean(plugin.isMobileHost())
        : (typeof window !== "undefined" && (window.innerWidth || 1200) <= 640);
    let dialogHandle: { close: () => void; dialog: { element: HTMLElement } } | null = null;
    let unbindVv: (() => void) | null = null;

    dialogHandle = svelteDialog({
        title: "超级块制卡（正面 · 背面）",
        component: SuperblockCardComp,
        width: mobile ? "100vw" : "min(580px, 94vw)",
        props: {
            blockID: primaryId,
            frontPreview: primaryMarkdown,
            nextSibling,
            decks: [],
            decksLoading: true,
            t: plugin.i18n ?? {},
            onWrapWithAnswer: async (payload: { frontText: string; backAnswer: string; deckID?: string }) => {
                try {
                    const sbMarkdown = buildSuperblockMarkdown([payload.frontText, payload.backAnswer], "col");
                    const decision = validateCardEntry({ blockID: "superblock-draft", markdown: sbMarkdown, exists: true });
                    if (!decision.ok) {
                        plugin.showNotice("超级块内容格式无效，请检查正面与背面内容", 2800, "info");
                        return false;
                    }
                    const deck = await resolveTargetDeck(payload.deckID);
                    await updateBlock("markdown", sbMarkdown, primaryId);
                    try {
                        await enrollAndVerifyBlock(primaryId, deck);
                    } catch (enrollErr) {
                        try { await updateBlock("markdown", primaryMarkdown, primaryId); } catch {}
                        throw enrollErr;
                    }
                    plugin.showNotice(`已包裹为超级块闪卡并加入卡组「${deck.name}」`, 2400, "info");
                    return true;
                } catch (err: any) {
                    const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, err?.message || "超级块制卡失败");
                    plugin.showNotice(msg, 3500, "error");
                    return false;
                }
            },
            onMergeNext: async (payload: { frontText: string; deckID?: string }) => {
                if (!nextSibling?.id || nextSibling.excluded) {
                    plugin.showNotice("下一相邻块不可用或已排除闪卡来源", 2600, "info");
                    return false;
                }
                const nextEl = typeof document !== "undefined" ? findActiveProtyleBlockElement(nextSibling.id) : null;
                if (isBlockElementReadOnly(nextEl)) {
                    plugin.showNotice("下一相邻块处于只读锁定状态，已拦截合并", 2600, "info");
                    return false;
                }
                try {
                    const nextMd = (nextSibling.markdown || "").trim() || await readBlockSourceMarkdown(nextSibling.id, nextEl);
                    const sbMarkdown = buildSuperblockMarkdown([payload.frontText, nextMd], "col");
                    const decision = validateCardEntry({ blockID: "superblock-draft", markdown: sbMarkdown, exists: true });
                    if (!decision.ok) {
                        plugin.showNotice("合并后的超级块缺少有效内容，已取消", 2800, "info");
                        return false;
                    }
                    const deck = await resolveTargetDeck(payload.deckID);
                    await updateBlock("markdown", sbMarkdown, primaryId);
                    try {
                        await enrollAndVerifyBlock(primaryId, deck);
                    } catch (enrollErr) {
                        try { await updateBlock("markdown", primaryMarkdown, primaryId); } catch {}
                        throw enrollErr;
                    }
                    await deleteBlock(nextSibling.id).catch(() => {});
                    plugin.showNotice(`已并入下一相邻块合成超级块闪卡并加入卡组「${deck.name}」`, 2600, "info");
                    return true;
                } catch (err: any) {
                    const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, err?.message || "合并超级块失败");
                    plugin.showNotice(msg, 3500, "error");
                    return false;
                }
            },
            onClose: () => dialogHandle?.close(),
        },
        callback: () => {
            unbindVv?.();
            unbindVv = null;
        },
    });
    if (mobile && dialogHandle?.dialog?.element) {
        dialogHandle.dialog.element.classList.add("lv-mobile-sheet-dialog");
        dialogHandle.dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
        unbindVv = bindMobileVisualViewport(dialogHandle.dialog.element);
    }

    return { ok: true, blockID: primaryId };
}

export { isCardEditorBlock };
