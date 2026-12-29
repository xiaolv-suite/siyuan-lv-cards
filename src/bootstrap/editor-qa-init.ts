import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 编辑器问答装饰与闪卡业务中枢集成（Editor QA & Flashcard Actions）
 *
 * 唯一悬浮胶囊（#lv-shared-block-capsule）与菜单（.lv-bam）已完全交由全生态底座 lvBlockAssistant 接管；
 * 本模块仅保留纯闪卡业务逻辑：
 * - Alt+Q 免侵入属性问答制卡（含防重复入组保护与 data-flashcard-source="false" 守卫）
 * - 划词挖空制卡 / 图片遮挡卡 / 卡包移出与刷新唯一胶囊状态徽标
 */

import { isBlockElementReadOnly, isCardEditorBlock } from "@/core/editor-qa-service";
import { loadQuestionAttrDialog, loadOcclusionEditor, loadSuperblockCardDialog, loadClozeMarkDialog, loadDialogExtrasModule } from "@/bootstrap/chunk-loaders";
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
import { getRiffDecks, createRiffDeck, type RiffDeck } from "@/api/riff";
import { probeCardsByBlocks } from "@/api/v2-adapter";
import {
    ATTR_LV_CARD_TYPE,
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
import { addRiffCards, enrollCardsDualTrack, formatRiffCardEntryError, invalidateDueCache } from "@/api/due-shared";
import { removeCardsFromDeckFlow } from "@/core/card-operations";
import { validateCardEntry } from "@/core/card-entry-gate";
import { hasMarkedAnswer, hasQuestionContent, parseSuperBlockMarkdown } from "@/core/flashcard-quality";
import {
    parseRiffBlocksResponse,
    buildSuperblockMarkdown,
    cleanSubBlockMarkdown,
    resolveNextSiblingCandidateFromDom,
    collectSuperblockCandidateBlockIDs,
    validateMultiBlockSelectionCompatibility,
    deriveDefaultAttrQaQuestion,
} from "@/core/superblock-card";
import { svelteDialog, bindMobileVisualViewport } from "@/libs/dialog";
import { buildOcclusionEditorDialogArgs } from "@/bootstrap/dialog-openers";
import { CARDS_SECRET_SLOTS, readCardsSecretSlot } from "@/core/secrets";

function qaText(plugin: any, key: string, vars?: Record<string, string | number>): string {
    const dict = plugin?.i18n?.editorQa ?? {};
    let text = typeof dict[key] === "string" ? dict[key] : "";
    if (!text && typeof plugin?.i18n?.[key] === "string") text = plugin.i18n[key];
    if (vars) {
        for (const name of Object.keys(vars)) {
            text = text.split("${" + name + "}").join(String(vars[name]));
        }
    }
    return text;
}

export { parseRiffBlocksResponse };

/** T-W1-03：合并写入/入组失败后的补偿回滚也失败时必须显式上抛，禁止空 catch 静默。 */
export class RollbackError extends Error {
    readonly originalCause: unknown;
    readonly rollbackCause: unknown;
    constructor(action: string, originalError: unknown, rollbackError: unknown) {
        const originalMsg = originalError instanceof Error ? originalError.message : String(originalError ?? "未知错误");
        const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError ?? "未知错误");
        super(`${action}失败且回滚未完成（原错误：${originalMsg}；回滚错误：${rollbackMsg}）`);
        this.name = "RollbackError";
        this.originalCause = originalError;
        this.rollbackCause = rollbackError;
    }
}

export async function rollbackMergedBlock(
    firstId: string,
    originalTargetMarkdown: string | null | undefined,
    restorePatch: Record<string, string | null>,
    originalError: unknown,
    action: string,
): Promise<void> {
    try {
        if (originalTargetMarkdown) await updateBlock("markdown", originalTargetMarkdown, firstId);
        if (Object.keys(restorePatch).length > 0) await setBlockAttrs(firstId, restorePatch);
    } catch (rollbackError) {
        throw new RollbackError(action, originalError, rollbackError);
    }
}

/**
 * 全链路统一制卡回执（8 秒撤销 + 定位原块 + 立即试刷）。
 * 懒加载 dialog-actions，避免把对话框 chunk 拖进外壳；挂载失败只记诊断，不回滚已建成的卡。
 * 所有「卡片挂用户现成块」的入口必须传 `deleteBlockOnUndo: false`。
 */
function showCreatedCardReceipt(
    plugin: any,
    target: { blockID: string; deckID?: string; blockIDs?: string[]; deleteBlockOnUndo?: boolean },
): void {
    if (!target.blockID) return;
    void loadDialogExtrasModule()
        .then(m => m.showCardReceipt?.(plugin, target))
        .catch((e: any) => lvLog("warn", `[receipt] mount failed: ${e?.message || e}`));
}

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

/**
 * 3.9 加密本准入（块级前置拦截）。
 *
 * Alt+Q 属性问答、合并属性问答、挖空、超级块、图片遮挡、AI 拟题全部从编辑器块出发：
 * 加密本的块属性/资源/块索引读写都不稳定，必须在打开弹窗、写入任何属性之前拦掉，
 * 否则用户会先看到弹窗、点保存后才失败，甚至留下半成品属性。
 */
async function blockEncryptionBlocked(plugin: any, blockIDs: readonly string[]): Promise<boolean> {
    const ids = [...new Set(blockIDs.map(id => String(id ?? "").trim()).filter(Boolean))];
    if (ids.length === 0) return false;
    let result: { ok: boolean } | null = null;
    try {
        result = await plugin?.checkEncryptedBlocks?.(ids) ?? null;
    } catch {
        // 预检失败放行：交给内核最终校验，不能因一次读失败让用户完全无法制卡
        return false;
    }
    if (!result || result.ok) return false;
    plugin.showNotice(
        plugin.encryptedNotebookBlockedText?.(result)
        || qaText(plugin, "qaEncryptedNotebookBlocked"),
        3400,
        "error",
    );
    return true;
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
        const [attrsRes, probeRes] = await Promise.all([
            getBlockAttrs(blockID).catch((e) => ({ __probeErr: e })),
            probeCardsByBlocks([blockID], { v2State, fallbackOnEmpty: true }).catch((e) => ({ __probeErr: e })),
        ]);
        const hasAttrs = Boolean(attrsRes && typeof attrsRes === "object" && !("__probeErr" in attrsRes));
        const hasProbe = Boolean(probeRes && typeof probeRes === "object" && !("__probeErr" in probeRes) && Array.isArray((probeRes as any).cards));
        if (!hasAttrs && !hasProbe) {
            return { reachable: false, confirmed: false };
        }
        if (hasAttrs) {
            const rawDecks = String((attrsRes as Record<string, unknown>)["custom-riff-decks"] || "").trim();
            if (rawDecks.split(",").map(s => s.trim()).filter(Boolean).includes(deckID)) {
                return { reachable: true, confirmed: true };
            }
        }
        if (hasProbe) {
            for (const card of (probeRes as any).cards ?? []) {
                const decks = [
                    ...(Array.isArray(card?.reviewSetIDs) ? card.reviewSetIDs : []),
                    ...(Array.isArray(card?.raw?.riffCard?.deckIDs) ? card.raw.riffCard.deckIDs : []),
                ].map((d: unknown) => String(d ?? "").trim());
                if (decks.includes(deckID)) {
                    return { reachable: true, confirmed: true };
                }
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
            const probe = await Promise.race([
                probeCardsByBlocks([id], { v2State: plugin?.flashcardV2?.state ?? null, fallbackOnEmpty: true }),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
            ]);
            if (probe) {
                for (const card of probe.cards ?? []) {
                    for (const d of card.reviewSetIDs ?? []) {
                        if (d) existingDeckIDs.add(d);
                    }
                    if (card.hasCardRecord) isInV2Index = true;
                }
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
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock, 2500, "info");
        return;
    }

    const activeBlockForGuard = typeof document !== "undefined"
        ? findActiveProtyleBlockElement(targetId)
        : null;
    if (isBlockElementReadOnly(activeBlockForGuard)) {
        plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
        return;
    }
    if (isBlockFlashcardExcluded(activeBlockForGuard)) {
        plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
        return;
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? qaText(plugin, "qaV2LegacyDiverged")
            : qaText(plugin, "qaV2Preparing");
        plugin.showNotice(tip, 3600, "error");
        return;
    }
    if (await blockEncryptionBlocked(plugin, [targetId])) return;

    lvLog("info", `[attr-qa] opening question dialog for block: ${targetId}`);

    try {
        plugin.showNotice(plugin.i18n.cardQuestionOpening ?? qaText(plugin, "qaQuestionOpening"), 800, "info");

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
                plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
                return;
            }
            if (paragraphId && paragraphId !== superBlockId) {
                paraSnap = await resolveQaBlockScopeSnapshot(plugin, paragraphId, paragraphEl, false);
                if (!isTargetSuperBlock && paraSnap.excluded) {
                    plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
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
                plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
                return;
            }
        }

        const initialTargetId = primarySnap.blockID;
        const QuestionAttrComp = await loadQuestionAttrDialog();
        if (!QuestionAttrComp) throw new Error(qaText(plugin, "qaLoadQuestionDialogFailed"));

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
            title: plugin.i18n.cardQuestionTitle,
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
                deckParentMap: plugin.settings?.deckParentMap,
                deckOrderMap: plugin.settings?.deckOrderMap,
                t: plugin.i18n,
                aiSettings: {
                    aiMode: plugin.settings.aiMode,
                    aiEndpoint: plugin.settings.aiEndpoint,
                    aiKey: plugin.settings.aiKey || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.aiKey),
                    aiModel: plugin.settings.aiModel,
                    aiFallbackEndpoint: plugin.settings.aiFallbackEndpoint,
                    aiFallbackKey: plugin.settings.aiFallbackKey || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.aiFallbackKey),
                    aiFallbackModel: plugin.settings.aiFallbackModel,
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
                        plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
                        return false;
                    }
                    if (isBlockFlashcardExcluded(saveEl)) {
                        plugin.showNotice(qaText(plugin, "qaTargetBlockExcluded"), 2600, "info");
                        return false;
                    }
                    const scopeSnap = resolveScopeSnapshot(saveTargetId);
                    if (scopeSnap.excluded) {
                        plugin.showNotice(qaText(plugin, "qaTargetBlockExcluded"), 2600, "info");
                        return false;
                    }

                    const subtype: AttrQaSubtype = payload.subtype ?? (payload.question.trim() ? "recite" : "direct");
                    const newQ = payload.question.trim();
                    const newA = (payload.answer ?? "").trim();
                    const newHint = (payload.hint ?? "").trim();
                    if (subtype === "direct" && !newA) {
                        plugin.showNotice(qaText(plugin, "qaDirectAnswerRequired"), 2000, "info");
                        return false;
                    }
                    if (subtype !== "direct" && !newQ) {
                        plugin.showNotice(qaText(plugin, "qaQuestionRequired"), 2000, "info");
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
                                    plugin.showNotice(verified.reason || qaText(plugin, "qaEnrollVerifyFailed"), 3500, "error");
                                    return false;
                                }
                                scopeSnap.existingDeckIDs.add(targetDeckID);
                                scopeSnap.isAlreadyCard = true;
                                plugin?.v2SourceIndex?.markBlockAdded?.(saveTargetId, "", "basic", targetDeckID);
                            } catch (deckErr: any) {
                                lvLog("warn", `[attr-qa] addRiffCards fallback: ${deckErr?.message || String(deckErr)}`);
                                plugin.showNotice(formatRiffCardEntryError(deckErr, plugin.i18n, deckErr?.message || qaText(plugin, "qaEnrollFailed")), 3500, "error");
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
                                plugin.showNotice(plugin.i18n.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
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
                                plugin.showNotice(verified.reason || qaText(plugin, "qaEnrollVerifyFailed"), 3500, "error");
                                return false;
                            }
                            scopeSnap.existingDeckIDs.add(targetDeckID);
                            scopeSnap.isAlreadyCard = true;
                            plugin?.v2SourceIndex?.markBlockAdded?.(saveTargetId, "", "basic", targetDeckID);
                        } catch (deckErr: any) {
                            lvLog("warn", `[attr-qa] addRiffCards fallback: ${deckErr?.message || String(deckErr)}`);
                            plugin.showNotice(formatRiffCardEntryError(deckErr, plugin.i18n, deckErr?.message || qaText(plugin, "qaEnrollFailed")), 3500, "error");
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
                        plugin.showNotice(qaText(plugin, "qaAlreadyInDeck", { deck: enrolledDeckName || qaText(plugin, "qaTargetDeck") }), 2200, "info");
                    } else {
                        plugin.showNotice(qaText(plugin, "qaSavedJoinedDeck", { deck: enrolledDeckName || qaText(plugin, "qaDefaultDeckName") }), 2400, "info");
                        // Alt+Q 单块：卡片挂在用户现成块上，撤销只回滚卡片与归属，绝不删正文。
                        showCreatedCardReceipt(plugin, { blockID: saveTargetId, deckID: targetDeckID || undefined, deleteBlockOnUndo: false });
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
                    plugin.showNotice(plugin.i18n.cardQuestionCleared, 2000, "info");
                },
                onClose: () => dialogHandle?.close(),
            },
        });
    } catch (err: any) {
        plugin.showNotice(err?.message || qaText(plugin, "qaOpenSettingsFailed"), 3000, "error");
    }
}

export function openPluginActiveBlockQuestionDialog(plugin: any): void {
    const blockID = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: false });

    if (blockID) {
        setTimeout(() => { void openPluginCardQuestionDialog(plugin, blockID); }, 60);
    } else {
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock, 2500, "info");
        void plugin.openQuickCard();
    }
}

export function openPluginActiveBlockActionCenter(plugin: any): void {
    if (!lvBlockAssistant.isEnabled()) {
        return;
    }
    const blockID = resolveActiveEditorContentBlockId({ fallbackToFirstBlock: true });

    if (!blockID) {
        plugin.showNotice(plugin.i18n.cardQuestionNoActiveBlock, 2500, "info");
        return;
    }

    const targetEl = findActiveProtyleBlockElement(blockID);
    const safeTarget = (targetEl && !isDocumentRootElement(targetEl)) ? targetEl : null;
    const anchor = findFloatingPillAnchor(blockID)
        || resolveCompactBlockAnchor(blockID, safeTarget, true)
        || document.body;
    void openPluginBlockActionCenter(plugin, blockID, anchor);
}

// ---------------------------------------------------------------------------
// WO-11：划词挖空的 Selection/Range 原生实现（替代已废弃的 document.execCommand）
//
// 历史实现用 `document.execCommand("insertText", false, "==选区==")`：
//   1. 该 API 已废弃，各内核行为不一致，且不保证触发 Protyle 的事务落盘；
//   2. 先包 == 再弹选组，用户取消时正文里留下脏 `==`（"取消 0 残留"不成立）。
// 现在拆成「纯校验（0 副作用） → 延后写入 → 失败/取消回滚」三段：
//   · planClozeWrap：只读校验，明确拒绝跨块/折叠/已含标记的选区；
//   · applyClozeWrap：Range 原生 deleteContents + insertNode，再派发 input 交给 Protyle 落盘；
//   · revertClozeWrap：把选区快照原样放回，保证失败路径 0 残留。
// ---------------------------------------------------------------------------

export interface ClozeWrapPlanOk {
    ok: true;
    /** 判别联合的补位字段：让 `plan.reason` 在两支上都可读（成功时恒为 undefined） */
    reason?: undefined;
    /** 选区纯文本（不含 == 标记） */
    text: string;
    /** 选区所在内容块 ID（单块内才允许包裹） */
    blockID: string;
    /** 选区所在内容块元素 */
    blockEl: HTMLElement;
    /** 编辑器可编辑根（.protyle-wysiwyg），派发 input 用 */
    root: HTMLElement | null;
    /** 选区本身已经是 ==…==（无需再包一层，避免 ====…==== 脏标记） */
    alreadyWrapped: boolean;
}

export interface ClozeWrapPlanFail {
    ok: false;
    reason:
        | "no-range"
        | "collapsed"
        | "detached"
        | "empty-selection"
        | "outside-editor"
        | "cross-block"
        | "contains-cloze-mark";
}

export type ClozeWrapPlan = ClozeWrapPlanOk | ClozeWrapPlanFail;

export interface ClozeWrapHandle {
    /** 写入的纯文本（不含 == 标记） */
    text: string;
    /** 新插入的文本节点（内容为 ==文本==） */
    node: Text;
    /** 选区原始内容的克隆快照（回滚用；保留行内标记结构） */
    snapshot: DocumentFragment;
    /** 编辑器可编辑根（回滚时再派发一次 input） */
    root: HTMLElement | null;
}

/** 只读校验：能否把当前选区包成 ==…==。绝不修改 DOM。 */
export function planClozeWrap(range: Range | null | undefined): ClozeWrapPlan {
    if (!range) return { ok: false, reason: "no-range" };
    if (range.collapsed) return { ok: false, reason: "collapsed" };
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    if (!startNode || !endNode || !startNode.isConnected || !endNode.isConnected) {
        return { ok: false, reason: "detached" };
    }
    const blockEl = findContentBlockFromNode(startNode);
    const endBlockEl = findContentBlockFromNode(endNode);
    if (!blockEl || !endBlockEl) return { ok: false, reason: "outside-editor" };
    if (blockEl !== endBlockEl) return { ok: false, reason: "cross-block" };
    const text = range.toString().trim();
    if (!text) return { ok: false, reason: "empty-selection" };
    const alreadyWrapped = text.length > 4 && text.startsWith("==") && text.endsWith("==");
    // 选区里已含挖空标记却又不完整包裹：再包一层会产出 ==== 脏标记，直接拒绝（原文 0 改动）
    if (!alreadyWrapped && text.includes("==")) return { ok: false, reason: "contains-cloze-mark" };
    const root = (blockEl.closest?.(".protyle-wysiwyg") as HTMLElement | null) ?? null;
    return { ok: true, text, blockID: blockEl.getAttribute("data-node-id") || "", blockEl, root, alreadyWrapped };
}

function dispatchEditorInput(root: HTMLElement | null, data: string): void {
    if (!root) return;
    try {
        root.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data }));
    } catch {
        try {
            root.dispatchEvent(new Event("input", { bubbles: true }));
        } catch {
            // 派发失败由调用方的持久化校验兜底
        }
    }
}

/**
 * 用 Range 原生 API 把选区包成 ==文本==（不调用 execCommand）。
 * 返回 null 表示校验未通过或写入失败——此时 DOM 与用户 Markdown 均保持原样。
 */
export function applyClozeWrap(
    range: Range,
    options: { text?: string; dispatch?: boolean; root?: HTMLElement | null } = {},
): ClozeWrapHandle | null {
    const plan = planClozeWrap(range);
    if (!plan.ok) return null;
    if (plan.alreadyWrapped) return null;
    const text = String(options.text ?? plan.text).trim();
    if (!text) return null;
    if (typeof document === "undefined") return null;
    const root = options.root ?? plan.root;
    // 快照必须在改 DOM 之前取：失败时用它把原内容原样放回
    let snapshot: DocumentFragment;
    try {
        snapshot = range.cloneContents();
    } catch {
        return null;
    }
    const node = document.createTextNode(`==${text}==`);
    try {
        range.deleteContents();
        range.insertNode(node);
    } catch {
        // 半途失败：能定位到已插入节点就撤回，否则把快照塞回选区起点（两条路都不留脏 ==）
        try {
            if (node.parentNode) {
                node.remove();
                range.insertNode(snapshot.cloneNode(true));
            }
        } catch {}
        return null;
    }
    if (options.dispatch !== false) dispatchEditorInput(root, text);
    return { text, node, snapshot, root };
}

/** 回滚一次包裹：把快照按原结构放回并派发 input，让内核把这次回滚也落盘。0 残留。 */
export function revertClozeWrap(handle: ClozeWrapHandle | null): boolean {
    if (!handle) return false;
    const { node, snapshot, root, text } = handle;
    const parent = node.parentNode;
    if (!parent) return false;
    try {
        parent.insertBefore(snapshot.cloneNode(true), node);
        node.remove();
    } catch {
        return false;
    }
    dispatchEditorInput(root, text);
    return true;
}

/**
 * 写入后核对正文是否真的落盘（防止「输入事件没被 Protyle 接住」造成 DOM 有、库里没有）。
 * 只对纯文本选区做核对：含 Markdown 特殊字符时 kramdown 转义会让包含判断失真，此时跳过。
 */
async function clozeWrapPersisted(blockID: string, text: string): Promise<boolean | null> {
    if (!blockID || !text) return null;
    if (/[\\`*_[\]()#+!|<>~$%^{}]/.test(text)) return null;
    try {
        const md = String((await getBlockMarkdown(blockID)) ?? "");
        if (!md) return null;
        return md.includes(`==${text}==`);
    } catch {
        return null;
    }
}

export async function makePluginClozeCard(
    plugin: any,
    blockID: string,
    range?: Range | null,
    text?: string,
    batchIDs?: string[],
): Promise<MakeSuperblockCardResult | void> {
    const targetIDs = collectSuperblockCandidateBlockIDs({
        blockID,
        batchIDs,
        resolveBlockElement: (id) => findActiveProtyleBlockElement(id),
    });
    if (targetIDs.length === 0 && blockID) {
        targetIDs.push(blockID);
    }
    const primaryId = targetIDs[0] || blockID;
    const domById = new Map<string, HTMLElement | null>();
    for (const id of targetIDs) {
        const el = typeof document !== "undefined" ? findActiveProtyleBlockElement(id) : null;
        domById.set(id, el);
        if (isBlockElementReadOnly(el)) {
            plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
            return { ok: false, reason: "readonly" };
        }
        if (isBlockFlashcardExcluded(el) || el?.querySelector?.('[data-flashcard-source="false"]')) {
            plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
            return { ok: false, reason: "excluded-source" };
        }
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? qaText(plugin, "qaV2LegacyDiverged")
            : qaText(plugin, "qaV2Preparing");
        plugin.showNotice(tip, 3600, "error");
        return { ok: false, reason: "v2-protected" };
    }
    if (await blockEncryptionBlocked(plugin, targetIDs)) {
        return { ok: false, reason: "encrypted-notebook" };
    }

    let useRange = range ?? null;
    let useText = (text ?? "").trim();
    if ((!useRange || !useText) && typeof document !== "undefined") {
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

    // 场景 C 已改为「先选卡组、再用 Range 写入」的零残留实现，见下方 ── 场景 C ──。
    // 旧实现在这里先 execCommand 包 ==、再弹选组，取消时正文会留下脏 `==`，已废弃。

    for (const id of targetIDs) {
        try {
            const attrs = await getBlockAttrs(id);
            if (isBlockFlashcardExcluded(attrs)) {
                plugin.showNotice(qaText(plugin, "qaSelectedBlockExcluded"), 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        } catch {}
    }

    const v2State = plugin?.flashcardV2?.state ?? null;

    const enrollClozeBlock = async (targetId: string, deck: { id: string; name: string }, wasAlreadyV2Card = false) => {
        let enrollResult: unknown;
        try {
            enrollResult = await enrollCardsDualTrack({
                v2State,
                deckID: deck.id,
                blockIDs: [targetId],
                mode: "quick",
                legacyAddFn: addRiffCards,
            });
        } catch (err: any) {
            if (v2State === "Active" && wasAlreadyV2Card && String(err?.message || "").includes("0 sources")) {
                const v2Adapter = await import("@/api/v2-adapter");
                const v2Entries = typeof plugin?.v2SourceIndex?.getEntriesForBlock === "function"
                    ? plugin.v2SourceIndex.getEntriesForBlock(targetId)
                    : [];
                const existingCardIDs = (Array.isArray(v2Entries) ? v2Entries : [])
                    .map((e: any) => String(e?.cardID || "").trim())
                    .filter(Boolean);
                if (existingCardIDs.length > 0 && deck.id) {
                    await v2Adapter.setV2ReviewSetMembershipsSafe(deck.id, existingCardIDs, "include");
                    invalidateDueCache();
                    enrollResult = { sourceIDs: [targetId], cardIDs: existingCardIDs };
                } else {
                    throw err;
                }
            } else {
                throw err;
            }
        }
        const verified = await verifyAndEnsureEnrolled({
            blockID: targetId,
            deckID: deck.id,
            deckName: deck.name,
            enrollResult,
            v2State,
        });
        if (!verified.ok) {
            throw new Error(verified.reason || "入组校验未通过");
        }
        plugin?.v2SourceIndex?.markBlockAdded?.(targetId, "", "cloze", deck.id);
        lvBlockAssistant.refreshCapsule(targetId);
    };

    const pickDeckForCloze = async (
        executor: (deck: { id: string; name: string }) => Promise<MakeSuperblockCardResult>,
    ): Promise<MakeSuperblockCardResult> => {
        const decks = await loadAvailableDecks(v2State);
        if (decks.length === 0) {
            const created = await resolveOrCreateDefaultDeck(v2State, []);
            if (!created?.id) {
                plugin.showNotice(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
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
                : (ids: string[], opts: any) => loadDialogExtrasModule().then(m => m.openPluginDeckPicker(plugin, ids, opts));
            void Promise.resolve(openPicker([], {
                skipAdd: true,
                decks,
                onPicked: async (deckID: string, deckName?: string) => {
                    const matchedName = deckName || decks.find(d => d.id === deckID)?.name || "小驴闪卡";
                    const res = await executor({ id: deckID, name: matchedName });
                    finish(res);
                    if (!res.ok) {
                        throw new Error(res.reason || "挖空闪卡入组失败");
                    }
                },
            })).catch((err: any) => {
                plugin.showNotice(err?.message || qaText(plugin, "qaOpenDeckPickerFailed"), 3000, "error");
                finish({ ok: false, reason: err?.message || "deck-picker-error" });
            });
        });
    };

    const cleanupOldBlocks = async (idsToDelete: string[]) => {
        if (idsToDelete.length === 0) return;
        try {
            if (typeof plugin?.cardRelationsMutations === "function") {
                await removeCardsFromDeckFlow(
                    idsToDelete,
                    plugin.cardRelations,
                    (mutator: any) => plugin.cardRelationsMutations(mutator),
                    { v2State },
                );
            } else if (v2State === "Active") {
                const v2Adapter = await import("@/api/v2-adapter");
                await v2Adapter.removeV2CardsByBlockIDs({ blockIDs: idsToDelete });
            }
        } catch {}
        for (const oldId of idsToDelete) {
            plugin?.v2SourceIndex?.markBlockRemoved?.(oldId);
            lvBlockAssistant.refreshCapsule(oldId);
            try {
                await deleteBlock(oldId);
            } catch {}
        }
    };

    // ── 场景 C：单块 + 划词选区 → 先定卡组，再用 Selection/Range 原生 API 写 == == ──
    // 写入延后到卡组确认之后：取消选组 = 一个字节都没写（0 残留、不建空卡）；
    // 写入失败或被内核拒收（正文没落盘）就地把选区回滚，同样 0 残留。
    if (targetIDs.length <= 1 && useRange) {
        const liveRange = useRange.cloneRange();
        const plan = planClozeWrap(liveRange);
        if (!plan.ok) {
            if (plan.reason === "contains-cloze-mark") {
                plugin.showNotice(qaText(plugin, "qaSelectionHasCloze"), 3000, "info");
                return { ok: false, reason: "contains-cloze-mark" };
            }
        }
        if (plan.ok) {
            return pickDeckForCloze(async (deck) => {
                // 卡组确认后再取一次新 Range：期间用户可能切换了页签/滚动，旧 Range 由 planClozeWrap 判 detached 拒绝
                const freshRange = liveRange.cloneRange();
                const handle = plan.alreadyWrapped
                    ? null
                    : applyClozeWrap(freshRange, { text: plan.text });
                if (!plan.alreadyWrapped && !handle) {
                    plugin.showNotice(plugin.i18n?.clozeFail ?? qaText(plugin, "qaClozeFail"), 2800, "error");
                    return { ok: false, reason: "selection-wrap-failed" };
                }
                try {
                    await flushTransaction().catch(() => {});
                    const persisted = handle ? await clozeWrapPersisted(primaryId, plan.text) : null;
                    if (persisted === false) {
                        revertClozeWrap(handle);
                        plugin.showNotice(qaText(plugin, "qaClozeRollback"), 3000, "error");
                        return { ok: false, reason: "selection-not-persisted" };
                    }
                    await enrollClozeBlock(primaryId, deck);
                } catch (e: any) {
                    revertClozeWrap(handle);
                    const msg = formatRiffCardEntryError(e, plugin.i18n ?? {}, e?.message || "挖空闪卡入组失败");
                    plugin.showNotice(msg, 3000, "error");
                    return { ok: false, reason: "enroll-failed" };
                }
                lvBlockAssistant.refreshCapsule(primaryId);
                // 统一制卡回执条：挖空卡挂在用户自己的现成块上，撤销只回滚卡片与归属
                // （deleteBlockOnUndo:false），绝不删用户正文。
                showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: deck.id, deleteBlockOnUndo: false });
                return { ok: true, blockID: primaryId };
            });
        }
    }

    // ── 场景 A：多块框选挖空制卡（>= 2 块） ───────────────────────────
    if (targetIDs.length >= 2) {
        const compat = validateMultiBlockSelectionCompatibility(
            targetIDs.map(id => ({ id, el: domById.get(id) ?? null })),
        );
        if (!compat.ok) {
            plugin.showNotice(compat.message || qaText(plugin, "qaMultiClozeUnsupported"), 2800, "info");
            return { ok: false, reason: compat.reason || "incompatible-blocks" };
        }
        const firstId = compat.updateTargetId || targetIDs[0];
        const restIds = compat.deleteIds ?? targetIDs.slice(1);
        const markdowns: string[] = [];
        for (const id of targetIDs) {
            const md = await readBlockSourceMarkdown(id, domById.get(id));
            if (!md) {
                plugin.showNotice(qaText(plugin, "qaMergeClozeEmpty"), 2600, "info");
                return { ok: false, reason: "empty-block" };
            }
            markdowns.push(md);
        }

        // 若当前框选期同时存在划词文本且所在块尚未包裹 ==...==，预包裹进对应块正文
        if (useText && !useText.includes("==") && useRange) {
            for (let i = 0; i < targetIDs.length; i++) {
                const el = domById.get(targetIDs[i]);
                if (el && el.contains(useRange.commonAncestorContainer) && markdowns[i].includes(useText)) {
                    markdowns[i] = markdowns[i].replace(useText, `==${useText}==`);
                    break;
                }
            }
        }

        const originalTargetMarkdown = firstId === targetIDs[0]
            ? markdowns[0]
            : await readBlockSourceMarkdown(firstId);
        let originalFirstAttrs: Record<string, string> = {};
        try {
            originalFirstAttrs = (await getBlockAttrs(firstId)) ?? {};
        } catch {}
        const wasAlreadyV2 = Boolean(plugin?.v2SourceIndex?.hasBlock?.(firstId));

        const commitMergedCloze = async (
            finalBlocks: string[],
            deck: { id: string; name: string },
        ): Promise<MakeSuperblockCardResult> => {
            let sbMarkdown = "";
            try {
                sbMarkdown = buildSuperblockMarkdown(finalBlocks, "row");
            } catch (e: any) {
                const msg = e?.message || qaText(plugin, "qaBuildVerticalClozeFailed");
                plugin.showNotice(msg, 2800, "error");
                return { ok: false, reason: msg };
            }
            if (!hasMarkedAnswer(sbMarkdown) || !hasQuestionContent(sbMarkdown)) {
                plugin.showNotice(qaText(plugin, "qaClozeNeedMark"), 2800, "info");
                return { ok: false, reason: "missing-answer" };
            }
            const decision = validateCardEntry({ blockID: "superblock-cloze-draft", markdown: sbMarkdown, exists: true });
            if (!decision.ok) {
                plugin.showNotice(qaText(plugin, "qaClozeSuperblockInvalid"), 2800, "info");
                return { ok: false, reason: decision.issue || "invalid-card" };
            }

            const STALE_CLEAR_KEYS = [
                "custom-riff-title", "custom-lv-question", "custom-card-title",
                "custom-riff-answer", "custom-lv-answer", "custom-card-answer",
                "custom-lv-attr-subtype", "custom-lv-hint", "custom-lv-bidi",
            ];
            const stalePatch: Record<string, null> = {};
            const restorePatch: Record<string, string | null> = { [ATTR_LV_CARD_TYPE]: originalFirstAttrs[ATTR_LV_CARD_TYPE] || null };
            for (const k of STALE_CLEAR_KEYS) {
                if (originalFirstAttrs[k] !== undefined && originalFirstAttrs[k] !== "") {
                    stalePatch[k] = null;
                    restorePatch[k] = originalFirstAttrs[k];
                }
            }

            try {
                await updateBlock("markdown", sbMarkdown, firstId);
                await setBlockAttrs(firstId, { ...stalePatch, [ATTR_LV_CARD_TYPE]: "cloze" });
                await flushTransaction().catch(() => {});
            } catch (writeErr: any) {
                await rollbackMergedBlock(firstId, originalTargetMarkdown, restorePatch, writeErr, "写入挖空超级块");
                const msg = writeErr?.message || "写入挖空超级块失败";
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            try {
                await enrollClozeBlock(firstId, deck, wasAlreadyV2);
            } catch (enrollErr: any) {
                await rollbackMergedBlock(firstId, originalTargetMarkdown, restorePatch, enrollErr, "挖空超级块入组");
                const msg = formatRiffCardEntryError(enrollErr, plugin.i18n ?? {}, enrollErr?.message || "挖空超级块入组失败");
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            await cleanupOldBlocks(restIds);
            invalidateDueCache();
            plugin.refreshDueBadge?.();
            plugin.showNotice(qaText(plugin, "qaMergedCloze", { count: targetIDs.length, deck: deck.name }), 2600, "info");
            showCreatedCardReceipt(plugin, { blockID: firstId, deckID: deck.id, deleteBlockOnUndo: false });
            return { ok: true, blockID: firstId, deckID: deck.id };
        };

        if (markdowns.some(md => hasMarkedAnswer(md))) {
            return pickDeckForCloze((deck) => commitMergedCloze(markdowns, deck));
        }

        // 无现有 ==挖空== 时，先弹窗标空，点取消 100% 零副作用不改原文
        const ClozeDialogComp = await loadClozeMarkDialog();
        if (!ClozeDialogComp) {
            plugin.showNotice(qaText(plugin, "qaLoadMultiClozeFailed"), 3000, "error");
            return { ok: false, reason: "dialog-load-failed" };
        }
        let resolvedDecks: RiffDeck[] = [];
        const loadDecksPromise = loadAvailableDecks(v2State).then((decks) => {
            resolvedDecks = decks;
            try {
                document.dispatchEvent(new CustomEvent("lv-cards:decks-updated", { detail: { blockID: firstId, decks } }));
            } catch {}
            return decks;
        }).catch(() => [] as RiffDeck[]);

        return new Promise<MakeSuperblockCardResult>((resolve) => {
            let settled = false;
            const finish = (res: MakeSuperblockCardResult) => {
                if (!settled) {
                    settled = true;
                    resolve(res);
                }
            };
            const mobile = typeof plugin?.isMobileHost === "function"
                ? Boolean(plugin.isMobileHost())
                : (typeof window !== "undefined" && (window.innerWidth || 1200) <= 640);
            let dialogHandle: { close: () => void; dialog: { element: HTMLElement } } | null = null;
            let unbindVv: (() => void) | null = null;
            dialogHandle = svelteDialog({
                title: "多块合并 · 标记挖空制卡",
                component: ClozeDialogComp,
                width: mobile ? "100vw" : "min(640px, 94vw)",
                props: {
                    blockID: firstId,
                    initialBlocks: markdowns,
                    isMultiBlock: true,
                    decks: resolvedDecks,
                    decksLoading: true,
                    deckParentMap: plugin.settings?.deckParentMap,
                    deckOrderMap: plugin.settings?.deckOrderMap,
                    t: plugin.i18n ?? {},
                    onConfirm: async (payload: { blocks: string[]; deckID?: string }) => {
                        const decks = resolvedDecks.length > 0 ? resolvedDecks : await loadDecksPromise;
                        let targetDeck = payload.deckID ? decks.find(d => d.id === payload.deckID) : decks[0];
                        if (!targetDeck) {
                            const created = await resolveOrCreateDefaultDeck(v2State, decks);
                            if (!created?.id) {
                                plugin.showNotice(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
                                return false;
                            }
                            targetDeck = { id: created.id, name: created.name || "小驴闪卡" } as RiffDeck;
                        }
                        const res = await commitMergedCloze(payload.blocks, { id: targetDeck.id, name: targetDeck.name || "小驴闪卡" });
                        if (res.ok) {
                            finish(res);
                            return true;
                        }
                        return false;
                    },
                    onClose: () => dialogHandle?.close(),
                },
                callback: () => {
                    unbindVv?.();
                    unbindVv = null;
                    finish({ ok: false, reason: "cancelled" });
                },
            });
            if (mobile && dialogHandle?.dialog?.element) {
                dialogHandle.dialog.element.classList.add("lv-mobile-sheet-dialog");
                dialogHandle.dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
                unbindVv = bindMobileVisualViewport(dialogHandle.dialog.element);
            }
        });
    }

    // ── 场景 B：单块无划词选区点击块助手「挖空制卡」 ─────────────────
    const primaryEl = domById.get(primaryId) ?? null;
    const rawMd = await readBlockSourceMarkdown(primaryId, primaryEl);
    if (!rawMd) {
        plugin.showNotice(qaText(plugin, "qaEmptyBlockCloze"), 2500, "info");
        return { ok: false, reason: "empty-block" };
    }
    if (hasMarkedAnswer(rawMd)) {
        return pickDeckForCloze(async (deck) => {
            try {
                await enrollClozeBlock(primaryId, deck);
                invalidateDueCache();
                plugin.refreshDueBadge?.();
                plugin.showNotice(qaText(plugin, "qaClozeJoinedDeck", { deck: deck.name }), 2400, "info");
                showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: deck.id, deleteBlockOnUndo: false });
                return { ok: true, blockID: primaryId, deckID: deck.id };
            } catch (err: any) {
                const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, err?.message || "挖空入组失败");
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }
        });
    }

    const ClozeDialogComp = await loadClozeMarkDialog();
    if (!ClozeDialogComp) {
        plugin.showNotice(qaText(plugin, "qaLoadClozeDialogFailed"), 3000, "error");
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

    return new Promise<MakeSuperblockCardResult>((resolve) => {
        let settled = false;
        const finish = (res: MakeSuperblockCardResult) => {
            if (!settled) {
                settled = true;
                resolve(res);
            }
        };
        const mobile = typeof plugin?.isMobileHost === "function"
            ? Boolean(plugin.isMobileHost())
            : (typeof window !== "undefined" && (window.innerWidth || 1200) <= 640);
        let dialogHandle: { close: () => void; dialog: { element: HTMLElement } } | null = null;
        let unbindVv: (() => void) | null = null;
        dialogHandle = svelteDialog({
            title: "标记挖空并制卡",
            component: ClozeDialogComp,
            width: mobile ? "100vw" : "min(580px, 94vw)",
            props: {
                blockID: primaryId,
                initialBlocks: [rawMd],
                isMultiBlock: false,
                decks: resolvedDecks,
                decksLoading: true,
                deckParentMap: plugin.settings?.deckParentMap,
                deckOrderMap: plugin.settings?.deckOrderMap,
                t: plugin.i18n ?? {},
                onConfirm: async (payload: { blocks: string[]; deckID?: string }) => {
                    const editedMd = (payload.blocks[0] ?? "").trim();
                    if (!hasMarkedAnswer(editedMd) || !hasQuestionContent(editedMd)) {
                        plugin.showNotice(qaText(plugin, "qaClozeNeedMark"), 2600, "info");
                        return false;
                    }
                    const decks = resolvedDecks.length > 0 ? resolvedDecks : await loadDecksPromise;
                    let targetDeck = payload.deckID ? decks.find(d => d.id === payload.deckID) : decks[0];
                    if (!targetDeck) {
                        const created = await resolveOrCreateDefaultDeck(v2State, decks);
                        if (!created?.id) {
                            plugin.showNotice(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
                            return false;
                        }
                        targetDeck = { id: created.id, name: created.name || "小驴闪卡" } as RiffDeck;
                    }
                    try {
                        await updateBlock("markdown", editedMd, primaryId);
                        await flushTransaction().catch(() => {});
                        try {
                            await enrollClozeBlock(primaryId, { id: targetDeck.id, name: targetDeck.name || "小驴闪卡" });
                        } catch (enrollErr) {
                            try { await updateBlock("markdown", rawMd, primaryId); } catch {}
                            throw enrollErr;
                        }
                        invalidateDueCache();
                        plugin.refreshDueBadge?.();
                        plugin.showNotice(qaText(plugin, "qaClozeMadeJoinedDeck", { deck: targetDeck.name || qaText(plugin, "qaDefaultDeckName") }), 2400, "info");
                        showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: targetDeck.id, deleteBlockOnUndo: false });
                        finish({ ok: true, blockID: primaryId, deckID: targetDeck.id });
                        return true;
                    } catch (err: any) {
                        const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, err?.message || "挖空入组失败");
                        plugin.showNotice(msg, 3500, "error");
                        return false;
                    }
                },
                onClose: () => dialogHandle?.close(),
            },
            callback: () => {
                unbindVv?.();
                unbindVv = null;
                finish({ ok: false, reason: "cancelled" });
            },
        });
        if (mobile && dialogHandle?.dialog?.element) {
            dialogHandle.dialog.element.classList.add("lv-mobile-sheet-dialog");
            dialogHandle.dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
            unbindVv = bindMobileVisualViewport(dialogHandle.dialog.element);
        }
    });
}

export async function openPluginOcclusionEditor(plugin: any, blockID: string, deckID: string): Promise<void> {
    const targetEl = typeof document !== "undefined" ? findActiveProtyleBlockElement(blockID) : null;
    if (isBlockElementReadOnly(targetEl)) {
        plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
        return;
    }
    if (isBlockFlashcardExcluded(targetEl)) {
        plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
        return;
    }
    // 3.9 加密本准入：遮挡卡要写 lv-occlusion 属性与原生高级卡源，加密本一律前置拦。
    if (await blockEncryptionBlocked(plugin, [blockID])) return;
    const OcclusionEditor = await loadOcclusionEditor();
    // 移动端 390×844：遮挡编辑器与其他制卡弹窗统一走底部 sheet（保留画布可滚动）
    let unbindOcclusionVv: (() => void) | null = null;
    const occlusionHandle = svelteDialog(buildOcclusionEditorDialogArgs(plugin.i18n, OcclusionEditor, blockID, async () => {
        let enrollResult: unknown;
        try {
            enrollResult = await enrollCardsDualTrack({
                v2State: plugin?.flashcardV2?.state ?? null,
                deckID,
                blockIDs: [blockID],
                mode: "occlusion",
                legacyAddFn: addRiffCards,
            });
        } catch (err: any) {
            const raw = String(err?.message || "");
            // SVG 兼容口径：内联 SVG/Canvas 没有资源 ID，3.9 原生遮挡卡源只能绑定图片资源。
            // 旧实现会抛「未找到图片资源（assetID）」后直接关窗，用户只看到一句天书。
            const svgHint = /assetID|未找到图片资源/.test(raw)
                ? "\n当前块没有图片资源 ID（内联 SVG / Canvas / 已裁剪图片）：思源原生遮挡卡只能绑定图片资源，请改用普通图片块，或把图案导出为 PNG 后重新制卡。"
                : "";
            const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, raw || "遮挡卡入组失败") + svgHint;
            plugin.showNotice(msg, 4200, "error");
            // 绝不吞错关窗：入组失败必须把错误抛回弹窗，让用户保留已画的框并就地重试。
            // （旧实现只提示后正常返回，弹窗随即 onClose，用户刚画的遮挡框全部丢失。）
            throw new Error(msg);
        }
        await plugin.rememberSourceFingerprint(blockID);
        // 3.9 原生遮挡卡源会生成一张（或每组一张）真卡：优先把真实 cardID 记入 V2 索引。
        const firstCardID = Array.isArray((enrollResult as any)?.cardIDs)
            ? String((enrollResult as any).cardIDs[0] ?? "")
            : "";
        plugin?.v2SourceIndex?.markBlockAdded?.(blockID, firstCardID, "image-occlusion", deckID);
        lvBlockAssistant.refreshCapsule(blockID);
        plugin.showNotice((plugin.i18n as any).occlusion?.occlusionSaved ?? qaText(plugin, "qaOcclusionSaved"), 2000, "info");
        // 遮挡卡挂在用户图片块上：撤销只回滚卡片与归属，绝不删用户图片/正文。
        showCreatedCardReceipt(plugin, { blockID, deckID, deleteBlockOnUndo: false });
    }));
    const mobileHost = typeof plugin?.isMobileHost === "function"
        ? Boolean(plugin.isMobileHost())
        : (typeof window !== "undefined" && (window.innerWidth || 1200) <= 640);
    const occlusionEl = (occlusionHandle as any)?.dialog?.element as HTMLElement | undefined;
    if (mobileHost && occlusionEl) {
        occlusionEl.classList.add("lv-mobile-sheet-dialog");
        occlusionEl.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
        unbindOcclusionVv = bindMobileVisualViewport(occlusionEl);
        // 弹窗被关闭/插件卸载时解绑 visualViewport 监听，避免移动端残留监听器
        plugin.disposerRegistry?.register?.(() => {
            unbindOcclusionVv?.();
            unbindOcclusionVv = null;
        });
    }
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
            const msg = plugin.i18n.deckNotCard;
            plugin.showNotice(msg, 2000, "info");
            return { success: false, removedCount: 0, error: msg };
        }
        if (result.verified === false) {
            const msg = plugin.i18n.deckRemoveFailed;
            plugin.showNotice(msg, 3200, "error");
            return { success: false, removedCount: 0, error: msg };
        }
        for (const id of result.cardIDs) {
            if (!(v2State === "Active" && (deckID || result.keptCard))) {
                plugin?.v2SourceIndex?.markBlockRemoved?.(id);
            }
            lvBlockAssistant.refreshCapsule(id);
        }
        if (result.keptCard) {
            plugin.showNotice(plugin.i18n.deckRemovedKeepCard, 2400, "info");
        } else {
            plugin.showNotice(plugin.i18n.deckRemoved.replace("${n}", String(result.removedCount)), 2000, "info");
        }
        return { success: true, removedCount: result.removedCount };
    } catch (e: any) {
        const msg = formatRiffCardEntryError(e, plugin.i18n, sanitizeLvUserError(e));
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

export async function readBlockSourceMarkdown(blockID: string, el?: HTMLElement | null): Promise<string> {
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
        plugin.showNotice(qaText(plugin, "qaSuperblockNeedSelection"), 2500, "info");
        return { ok: false, reason: "no-block" };
    }

    // 1. 统一安全门禁：只读锁定 / V2 写保护 / data-flashcard-source="false"
    const domById = new Map<string, HTMLElement | null>();
    for (const id of targetIDs) {
        const el = typeof document !== "undefined" ? findActiveProtyleBlockElement(id) : null;
        domById.set(id, el);
        if (isBlockElementReadOnly(el)) {
            plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
            return { ok: false, reason: "readonly" };
        }
        if (isBlockFlashcardExcluded(el)) {
            plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
            return { ok: false, reason: "excluded-source" };
        }
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? qaText(plugin, "qaV2LegacyDiverged")
            : qaText(plugin, "qaV2Preparing");
        plugin.showNotice(tip, 3600, "error");
        return { ok: false, reason: "v2-protected" };
    }
    if (await blockEncryptionBlocked(plugin, targetIDs)) {
        return { ok: false, reason: "encrypted-notebook" };
    }

    // 补充核查内核 attrs 中的排除标记（防 DOM 未渲染属性漏判）
    for (const id of targetIDs) {
        try {
            const attrs = await getBlockAttrs(id);
            if (isBlockFlashcardExcluded(attrs)) {
                plugin.showNotice(qaText(plugin, "qaBlockExcluded"), 2600, "info");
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
                plugin.showNotice(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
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
                : (ids: string[], opts: any) => loadDialogExtrasModule().then(m => m.openPluginDeckPicker(plugin, ids, opts));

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
                plugin.showNotice(err?.message || qaText(plugin, "qaOpenDeckPickerFailed"), 3000, "error");
                finish({ ok: false, reason: err?.message || "deck-picker-error" });
            });
        });
    };

    const enrollAndVerifyBlock = async (targetBlockId: string, deck: { id: string; name: string }, wasAlreadyV2Card = false): Promise<void> => {
        let enrollResult: unknown;
        try {
            enrollResult = await enrollCardsDualTrack({
                v2State,
                deckID: deck.id,
                blockIDs: [targetBlockId],
                mode: "quick",
                legacyAddFn: addRiffCards,
            });
        } catch (err: any) {
            if (v2State === "Active" && wasAlreadyV2Card && String(err?.message || "").includes("0 sources")) {
                const v2Adapter = await import("@/api/v2-adapter");
                const v2Entries = typeof plugin?.v2SourceIndex?.getEntriesForBlock === "function"
                    ? plugin.v2SourceIndex.getEntriesForBlock(targetBlockId)
                    : [];
                const existingCardIDs = (Array.isArray(v2Entries) ? v2Entries : [])
                    .map((e: any) => String(e?.cardID || "").trim())
                    .filter(Boolean);
                if (existingCardIDs.length > 0 && deck.id) {
                    await v2Adapter.setV2ReviewSetMembershipsSafe(deck.id, existingCardIDs, "include");
                    invalidateDueCache();
                    enrollResult = { sourceIDs: [targetBlockId], cardIDs: existingCardIDs };
                } else {
                    throw err;
                }
            } else {
                throw err;
            }
        }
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

    const cleanupMergedDeletedBlocks = async (idsToDelete: string[]) => {
        if (idsToDelete.length === 0) return;
        try {
            if (typeof plugin?.cardRelationsMutations === "function") {
                await removeCardsFromDeckFlow(
                    idsToDelete,
                    plugin.cardRelations,
                    (mutator: any) => plugin.cardRelationsMutations(mutator),
                    { v2State },
                );
            } else if (v2State === "Active") {
                const v2Adapter = await import("@/api/v2-adapter");
                await v2Adapter.removeV2CardsByBlockIDs({ blockIDs: idsToDelete });
            }
        } catch {}
        for (const oldId of idsToDelete) {
            plugin?.v2SourceIndex?.markBlockRemoved?.(oldId);
            lvBlockAssistant.refreshCapsule(oldId);
            try {
                await deleteBlock(oldId);
            } catch {}
        }
    };

    // ── 场景①：选中多个块（batchIDs.length >= 2）──────────────────────
    if (targetIDs.length >= 2) {
        const compat = validateMultiBlockSelectionCompatibility(
            targetIDs.map(id => ({ id, el: domById.get(id) ?? null })),
        );
        if (!compat.ok) {
            plugin.showNotice(compat.message || qaText(plugin, "qaMultiSuperblockUnsupported"), 2800, "info");
            return { ok: false, reason: compat.reason || "incompatible-blocks" };
        }
        for (const id of targetIDs) {
            const el = domById.get(id);
            if (el?.querySelector?.('[data-flashcard-source="false"]')) {
                plugin.showNotice(qaText(plugin, "qaSelectedChildExcluded"), 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        }

        const firstId = compat.updateTargetId || targetIDs[0];
        const restIds = compat.deleteIds ?? targetIDs.slice(1);
        const markdowns: string[] = [];
        for (const id of targetIDs) {
            const md = await readBlockSourceMarkdown(id, domById.get(id));
            if (!md) {
                plugin.showNotice(qaText(plugin, "qaMergeSuperblockEmpty"), 2600, "info");
                return { ok: false, reason: "empty-block" };
            }
            markdowns.push(md);
        }

        const originalTargetMarkdown = firstId === targetIDs[0]
            ? markdowns[0]
            : await readBlockSourceMarkdown(firstId);
        let originalFirstAttrs: Record<string, string> = {};
        try {
            originalFirstAttrs = (await getBlockAttrs(firstId)) ?? {};
        } catch {}
        const wasAlreadyV2 = Boolean(plugin?.v2SourceIndex?.hasBlock?.(firstId));

        let sbMarkdown = "";
        try {
            sbMarkdown = buildSuperblockMarkdown(markdowns, "row");
        } catch (e: any) {
            plugin.showNotice(e?.message || qaText(plugin, "qaBuildSuperblockFailed"), 2800, "error");
            return { ok: false, reason: "invalid-superblock" };
        }

        const decision = validateCardEntry({
            blockID: "superblock-draft",
            markdown: sbMarkdown,
            exists: true,
        });
        if (!decision.ok) {
            plugin.showNotice(qaText(plugin, "qaSuperblockInvalid"), 2800, "info");
            return { ok: false, reason: decision.issue || "invalid-card" };
        }

        const STALE_SUPERBLOCK_CLEAR_KEYS = [
            "custom-riff-title",
            "custom-lv-question",
            "custom-card-title",
            "custom-riff-answer",
            "custom-lv-answer",
            "custom-card-answer",
            "custom-lv-attr-subtype",
            "custom-lv-hint",
            "custom-lv-bidi",
        ];
        const stalePatch: Record<string, null> = {};
        const restorePatch: Record<string, string | null> = { [ATTR_LV_CARD_TYPE]: originalFirstAttrs[ATTR_LV_CARD_TYPE] || null };
        for (const k of STALE_SUPERBLOCK_CLEAR_KEYS) {
            if (originalFirstAttrs[k] !== undefined && originalFirstAttrs[k] !== "") {
                stalePatch[k] = null;
                restorePatch[k] = originalFirstAttrs[k];
            }
        }

        return runWithPickedDeck(async (deck) => {
            try {
                await updateBlock("markdown", sbMarkdown, firstId);
                await setBlockAttrs(firstId, { ...stalePatch, [ATTR_LV_CARD_TYPE]: "superblock" });
                await flushTransaction().catch(() => {});
            } catch (writeErr: any) {
                await rollbackMergedBlock(firstId, originalTargetMarkdown, restorePatch, writeErr, "写入超级块");
                const msg = writeErr?.message || "写入超级块失败";
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            try {
                await enrollAndVerifyBlock(firstId, deck, wasAlreadyV2);
            } catch (enrollErr: any) {
                // 写入已改首块但入组失败：立即尝试将首块回滚为原正文与原属性，且严禁删除 restIds！
                await rollbackMergedBlock(firstId, originalTargetMarkdown, restorePatch, enrollErr, "超级块入组");
                const msg = formatRiffCardEntryError(enrollErr, plugin.i18n ?? {}, enrollErr?.message || "超级块入组失败");
                plugin.showNotice(msg, 3500, "error");
                return { ok: false, reason: msg };
            }

            // 仅在超级块写入 + 真实入组均确认成功后，安全清理后续旧块及关联残留卡
            await cleanupMergedDeletedBlocks(restIds);
            invalidateDueCache();
            plugin.refreshDueBadge?.();
            plugin.showNotice(qaText(plugin, "qaMergedSuperblock", { count: targetIDs.length, deck: deck.name }), 2600, "info");
            showCreatedCardReceipt(plugin, { blockID: firstId, deckID: deck.id, deleteBlockOnUndo: false });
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
            plugin.showNotice(qaText(plugin, "qaSuperblockNeedTwo"), 2800, "info");
            return { ok: false, reason: "insufficient-subblocks" };
        }
        if (primaryEl) {
            const excludedChild = primaryEl.querySelector('[data-flashcard-source="false"]');
            if (excludedChild) {
                plugin.showNotice(qaText(plugin, "qaSuperblockChildExcluded"), 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        }

        const sbDecision = validateCardEntry({
            blockID: primaryId,
            markdown: primaryMarkdown,
            exists: true,
        });
        if (!sbDecision.ok && !parsedSb) {
            plugin.showNotice(qaText(plugin, "qaSuperblockEmpty"), 2600, "info");
            return { ok: false, reason: sbDecision.issue || "invalid-card" };
        }

        return runWithPickedDeck(async (deck) => {
            try {
                await enrollAndVerifyBlock(primaryId, deck);
                plugin.showNotice(qaText(plugin, "qaSuperblockMade", { deck: deck.name }), 2400, "info");
                showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: deck.id, deleteBlockOnUndo: false });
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
        plugin.showNotice(qaText(plugin, "qaBlockEmptyPrompt"), 2500, "info");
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
        plugin.showNotice(qaText(plugin, "qaLoadSuperblockDialogFailed"), 3000, "error");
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
            throw new Error(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"));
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
            deckParentMap: plugin.settings?.deckParentMap,
            deckOrderMap: plugin.settings?.deckOrderMap,
            t: plugin.i18n ?? {},
            onWrapWithAnswer: async (payload: { frontText: string; backAnswer: string; deckID?: string }) => {
                try {
                    const sbMarkdown = buildSuperblockMarkdown([payload.frontText, payload.backAnswer], "row");
                    const decision = validateCardEntry({ blockID: "superblock-draft", markdown: sbMarkdown, exists: true });
                    if (!decision.ok) {
                        plugin.showNotice(qaText(plugin, "qaSuperblockFormatInvalid"), 2800, "info");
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
                    plugin.showNotice(qaText(plugin, "qaSavedJoinedDeck", { deck: deck.name }), 2400, "info");
                    showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: deck.id, deleteBlockOnUndo: false });
                    return true;
                } catch (err: any) {
                    const msg = formatRiffCardEntryError(err, plugin.i18n ?? {}, err?.message || "超级块制卡失败");
                    plugin.showNotice(msg, 3500, "error");
                    return false;
                }
            },
            onMergeNext: async (payload: { frontText: string; deckID?: string }) => {
                if (!nextSibling?.id || nextSibling.excluded) {
                    plugin.showNotice(qaText(plugin, "qaNextSiblingUnavailable"), 2600, "info");
                    return false;
                }
                const nextEl = typeof document !== "undefined" ? findActiveProtyleBlockElement(nextSibling.id) : null;
                if (isBlockElementReadOnly(nextEl)) {
                    plugin.showNotice(qaText(plugin, "qaNextSiblingReadonly"), 2600, "info");
                    return false;
                }
                try {
                    const nextMd = (nextSibling.markdown || "").trim() || await readBlockSourceMarkdown(nextSibling.id, nextEl);
                    const sbMarkdown = buildSuperblockMarkdown([payload.frontText, nextMd], "row");
                    const decision = validateCardEntry({ blockID: "superblock-draft", markdown: sbMarkdown, exists: true });
                    if (!decision.ok) {
                        plugin.showNotice(qaText(plugin, "qaMergedNextSiblingMissing"), 2800, "info");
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
                    // 并入前先清掉被吞块的旧卡关系：删块后内核会删卡，但插件侧 V2 索引与
                    // 关系图端点会留下来，形成「有卡片引用、无块」的悬空孤儿。
                    try { await removePluginCardsFromDeck(plugin, [nextSibling.id]); } catch {}
                    plugin?.v2SourceIndex?.markBlockRemoved?.(nextSibling.id);
                    await deleteBlock(nextSibling.id).catch(() => {});
                    plugin.showNotice(qaText(plugin, "qaMergedNextSibling", { deck: deck.name }), 2600, "info");
                    showCreatedCardReceipt(plugin, { blockID: primaryId, deckID: deck.id, deleteBlockOnUndo: false });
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

/**
 * 多块合并为垂直超级块并设置为属性问答闪卡：
 * 1. 先做全量只读/排除/容器兼容性与超级块结构校验；
 * 2. 先弹出轻量问答设置弹窗让用户确认/编辑问题（取消 100% 零副作用，绝不修改原文多块）；
 * 3. 用户确认后再按页面序合并为垂直超级块 {{{col ... }}}、写入属性问答标记（属性=问题，整个超级块=答案）并入组（兼容 V1/V2），失败自动回滚。
 */
export async function makePluginMergedAttrQaCard(
    plugin: any,
    blockID?: string,
    batchIDs?: string[],
): Promise<MakeSuperblockCardResult> {
    const targetIDs = collectSuperblockCandidateBlockIDs({
        blockID,
        batchIDs,
        resolveBlockElement: (id) => findActiveProtyleBlockElement(id),
    });
    if (targetIDs.length < 2) {
        await openPluginCardQuestionDialog(plugin, targetIDs[0] || blockID);
        return { ok: true, blockID: targetIDs[0] || blockID };
    }

    const domById = new Map<string, HTMLElement | null>();
    for (const id of targetIDs) {
        const el = typeof document !== "undefined" ? findActiveProtyleBlockElement(id) : null;
        domById.set(id, el);
        if (isBlockElementReadOnly(el)) {
            plugin.showNotice(qaText(plugin, "qaReadonlyDoc"), 2400, "info");
            return { ok: false, reason: "readonly" };
        }
        if (isBlockFlashcardExcluded(el) || el?.querySelector?.('[data-flashcard-source="false"]')) {
            plugin.showNotice(qaText(plugin, "qaSelectedBlockExcluded"), 2600, "info");
            return { ok: false, reason: "excluded-source" };
        }
    }
    if (plugin?.flashcardV2?.state === "LegacyDiverged" || plugin?.flashcardV2?.state === "Preparing") {
        const tip = plugin.flashcardV2.state === "LegacyDiverged"
            ? qaText(plugin, "qaV2LegacyDiverged")
            : qaText(plugin, "qaV2Preparing");
        plugin.showNotice(tip, 3600, "error");
        return { ok: false, reason: "v2-protected" };
    }
    if (await blockEncryptionBlocked(plugin, targetIDs)) {
        return { ok: false, reason: "encrypted-notebook" };
    }

    const compat = validateMultiBlockSelectionCompatibility(
        targetIDs.map(id => ({ id, el: domById.get(id) ?? null })),
    );
    if (!compat.ok) {
        plugin.showNotice(compat.message || qaText(plugin, "qaMergeAttrQaUnsupported"), 2800, "info");
        return { ok: false, reason: compat.reason || "incompatible-blocks" };
    }

    for (const id of targetIDs) {
        try {
            const attrs = await getBlockAttrs(id);
            if (isBlockFlashcardExcluded(attrs)) {
                plugin.showNotice(qaText(plugin, "qaSelectedBlockExcluded"), 2600, "info");
                return { ok: false, reason: "excluded-source" };
            }
        } catch {}
    }

    const markdowns: string[] = [];
    for (const id of targetIDs) {
        const md = await readBlockSourceMarkdown(id, domById.get(id));
        if (!md) {
            plugin.showNotice(qaText(plugin, "qaMergeAttrQaEmpty"), 2600, "info");
            return { ok: false, reason: "empty-block" };
        }
        markdowns.push(md);
    }

    let sbMarkdown = "";
    try {
        sbMarkdown = buildSuperblockMarkdown(markdowns, "row");
    } catch (e: any) {
        plugin.showNotice(e?.message || qaText(plugin, "qaBuildVerticalSuperblockFailed"), 2800, "error");
        return { ok: false, reason: "invalid-superblock" };
    }

    const draftDecision = validateCardEntry({
        blockID: "superblock-draft",
        markdown: sbMarkdown,
        exists: true,
    });
    if (!draftDecision.ok) {
        plugin.showNotice(qaText(plugin, "qaMergedInvalidCancelled"), 2800, "info");
        return { ok: false, reason: draftDecision.issue || "invalid-card" };
    }

    const firstId = compat.updateTargetId || targetIDs[0];
    const restIds = compat.deleteIds ?? targetIDs.slice(1);
    const defaultQuestion = deriveDefaultAttrQaQuestion(markdowns[0], domById.get(targetIDs[0]));
    const combinedPreviewText = targetIDs
        .map((id, idx) => {
            const el = domById.get(id);
            const t = extractCleanPreviewTextFromElement(el, false);
            return t || markdowns[idx];
        })
        .filter(Boolean)
        .join("\n")
        .slice(0, 2000);

    const QuestionAttrComp = await loadQuestionAttrDialog();
    if (!QuestionAttrComp) {
        plugin.showNotice(qaText(plugin, "qaLoadQuestionAttrFailed"), 3000, "error");
        return { ok: false, reason: "dialog-load-failed" };
    }

    const v2State = plugin?.flashcardV2?.state ?? null;
    let resolvedDecks: RiffDeck[] = [];
    const loadDecksPromise = loadAvailableDecks(v2State).then((decks) => {
        resolvedDecks = decks;
        try {
            document.dispatchEvent(new CustomEvent("lv-cards:decks-updated", { detail: { blockID: firstId, decks } }));
        } catch {}
        return decks;
    }).catch(() => [] as RiffDeck[]);

    const superblockScopeProp = {
        superBlockID: firstId,
        paragraphBlockID: "",
        subBlockCount: targetIDs.length,
        defaultScope: "superblock" as const,
        superblockData: {
            blockID: firstId,
            initialQuestion: defaultQuestion,
            initialAnswer: "",
            initialSubtype: "recite" as AttrQaSubtype,
            initialHint: "",
            initialBidi: false,
            isAlreadyCard: false,
            existingDeckIDs: [],
            previewText: combinedPreviewText,
        },
        paragraphData: null,
    };

    let dialogHandle: { close: () => void } | null = null;
    dialogHandle = svelteDialog({
        title: plugin.i18n?.menuMergeAttrQaCard ?? "合并为属性问答闪卡 (属性问 · 超级块答)",
        component: QuestionAttrComp,
        width: "min(860px, 94vw)",
        props: {
            blockID: firstId,
            initialQuestion: defaultQuestion,
            initialAnswer: "",
            initialSubtype: "recite",
            initialHint: "",
            initialBidi: false,
            isAlreadyCard: false,
            existingDeckIDs: [],
            decksLoading: true,
            previewText: combinedPreviewText,
            superblockScope: superblockScopeProp,
            decks: [],
            deckParentMap: plugin.settings?.deckParentMap,
            deckOrderMap: plugin.settings?.deckOrderMap,
            t: plugin.i18n ?? {},
            aiSettings: {
                aiMode: plugin.settings?.aiMode,
                aiEndpoint: plugin.settings?.aiEndpoint,
                aiKey: plugin.settings?.aiKey || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.aiKey),
                aiModel: plugin.settings?.aiModel,
                aiFallbackEndpoint: plugin.settings?.aiFallbackEndpoint,
                aiFallbackKey: plugin.settings?.aiFallbackKey || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.aiFallbackKey),
                aiFallbackModel: plugin.settings?.aiFallbackModel,
                aiSensitiveTerms: plugin.settings?.aiSensitiveTerms,
                killSwitch: plugin.killSwitch,
                aiTargets: typeof plugin.aiProviderTargets === "function" ? plugin.aiProviderTargets() : [],
                costLedger: plugin.costLedger,
                aiCostBudgetEnabled: plugin.settings?.aiCostBudgetEnabled,
                aiCostMonthlyCap: plugin.settings?.aiCostMonthlyCap,
            },
            onSave: async (payload: {
                question: string;
                answer?: string;
                targetDeckID?: string;
                subtype?: AttrQaSubtype;
                hint?: string;
                bidi?: boolean;
            }) => {
                const subtype: AttrQaSubtype = payload.subtype ?? (payload.question.trim() ? "recite" : "direct");
                const newQ = payload.question.trim();
                const newA = (payload.answer ?? "").trim();
                const newHint = (payload.hint ?? "").trim();
                if (subtype === "direct" && !newA) {
                    plugin.showNotice(qaText(plugin, "qaDirectAnswerRequired"), 2000, "info");
                    return false;
                }
                if (subtype !== "direct" && !newQ) {
                    plugin.showNotice(qaText(plugin, "qaQuestionRequired"), 2000, "info");
                    return false;
                }

                const originalTargetMarkdown = firstId === targetIDs[0]
                    ? markdowns[0]
                    : await readBlockSourceMarkdown(firstId);
                let originalFirstAttrs: Record<string, string> = {};
                try {
                    originalFirstAttrs = (await getBlockAttrs(firstId)) ?? {};
                } catch {}
                const wasAlreadyV2 = Boolean(plugin?.v2SourceIndex?.hasBlock?.(firstId));

                const patch: Record<string, string | null> = {
                    ...buildAttrQaSubtypeAttrs({
                        subtype,
                        question: newQ,
                        answer: newA,
                        hint: newHint,
                        bidi: payload.bidi,
                    }),
                    // 确保留空答案时不残留旧答案属性，让整个垂直超级块作为完整背面答案
                    ...(newA ? {} : {
                        "custom-riff-answer": null,
                        "custom-lv-answer": null,
                        "custom-card-answer": null,
                    }),
                };

                const rollbackFirst = async () => {
                    try {
                        if (originalTargetMarkdown) await updateBlock("markdown", originalTargetMarkdown, firstId);
                    } catch {}
                    try {
                        const restore: Record<string, string | null> = {};
                        for (const key of Object.keys(patch)) {
                            restore[key] = originalFirstAttrs[key] ?? null;
                        }
                        await setBlockAttrs(firstId, restore);
                    } catch {}
                };

                try {
                    await updateBlock("markdown", sbMarkdown, firstId);
                    await setBlockAttrs(firstId, patch);
                    await flushTransaction().catch(() => {});
                } catch (writeErr: any) {
                    await rollbackFirst();
                    plugin.showNotice(writeErr?.message || qaText(plugin, "qaMergeAttrQaWriteFailed"), 3500, "error");
                    return false;
                }

                const loadedDecks = resolvedDecks.length > 0 ? resolvedDecks : await loadDecksPromise;
                let targetDeckID = String(payload.targetDeckID || "").trim();
                let enrolledDeckName = "";
                const resolveDeckName = (id: string, fallbackObj?: unknown): string => {
                    const matched = loadedDecks.find((d: any) => d?.id === id);
                    if (matched?.name) return matched.name;
                    const fbName = (fallbackObj as any)?.name;
                    if (typeof fbName === "string" && fbName.trim()) return fbName.trim();
                    return "小驴闪卡";
                };

                if (!targetDeckID) {
                    const defaultDeck = await resolveOrCreateDefaultDeck(v2State, loadedDecks);
                    if (defaultDeck?.id) {
                        targetDeckID = defaultDeck.id;
                        enrolledDeckName = defaultDeck.name || "小驴闪卡";
                    }
                }
                if (!targetDeckID) {
                    await rollbackFirst();
                    plugin.showNotice(plugin.i18n?.deckJoinFail ?? qaText(plugin, "qaDeckJoinFail"), 3500, "error");
                    return false;
                }

                try {
                    let enrollResult: unknown;
                    try {
                        enrollResult = await enrollCardsDualTrack({
                            v2State,
                            deckID: targetDeckID,
                            blockIDs: [firstId],
                            mode: "basic",
                            legacyAddFn: addRiffCards,
                        });
                    } catch (err: any) {
                        if (v2State === "Active" && wasAlreadyV2 && String(err?.message || "").includes("0 sources")) {
                            const v2Adapter = await import("@/api/v2-adapter");
                            const v2Entries = typeof plugin?.v2SourceIndex?.getEntriesForBlock === "function"
                                ? plugin.v2SourceIndex.getEntriesForBlock(firstId)
                                : [];
                            const existingCardIDs = (Array.isArray(v2Entries) ? v2Entries : [])
                                .map((e: any) => String(e?.cardID || "").trim())
                                .filter(Boolean);
                            if (existingCardIDs.length > 0) {
                                await v2Adapter.setV2ReviewSetMembershipsSafe(targetDeckID, existingCardIDs, "include");
                                invalidateDueCache();
                                enrollResult = { sourceIDs: [firstId], cardIDs: existingCardIDs };
                            } else {
                                throw err;
                            }
                        } else {
                            throw err;
                        }
                    }
                    enrolledDeckName = resolveDeckName(targetDeckID, enrollResult);
                    const verified = await verifyAndEnsureEnrolled({
                        blockID: firstId,
                        deckID: targetDeckID,
                        deckName: enrolledDeckName,
                        enrollResult,
                        v2State,
                    });
                    if (!verified.ok) {
                        await rollbackFirst();
                        plugin.showNotice(verified.reason || qaText(plugin, "qaEnrollVerifyFailed"), 3500, "error");
                        return false;
                    }
                    plugin?.v2SourceIndex?.markBlockAdded?.(firstId, "", "basic", targetDeckID);
                } catch (deckErr: any) {
                    await rollbackFirst();
                    plugin.showNotice(formatRiffCardEntryError(deckErr, plugin.i18n ?? {}, deckErr?.message || qaText(plugin, "qaEnrollFailed")), 3500, "error");
                    return false;
                }

                // 仅当垂直超级块写入 + 属性问答写入 + 真实入组全部成功后，安全清理后续旧块
                try {
                    if (typeof plugin?.cardRelationsMutations === "function") {
                        await removeCardsFromDeckFlow(
                            restIds,
                            plugin.cardRelations,
                            (mutator: any) => plugin.cardRelationsMutations(mutator),
                            { v2State },
                        );
                    } else if (v2State === "Active") {
                        const v2Adapter = await import("@/api/v2-adapter");
                        await v2Adapter.removeV2CardsByBlockIDs({ blockIDs: restIds });
                    }
                } catch {}
                for (const oldId of restIds) {
                    plugin?.v2SourceIndex?.markBlockRemoved?.(oldId);
                    lvBlockAssistant.refreshCapsule(oldId);
                    try {
                        await deleteBlock(oldId);
                    } catch {}
                }

                lvBlockAssistant.refreshCapsule(firstId);
                invalidateDueCache();
                plugin.refreshDueBadge?.();
                try {
                    document.dispatchEvent(new CustomEvent("flashcard-title-saved", {
                        detail: { blockId: firstId, question: newQ, answer: newA, subtype, deckID: targetDeckID },
                    }));
                } catch {}
                plugin.showNotice(qaText(plugin, "qaMergedAttrQa", { count: targetIDs.length, deck: enrolledDeckName || qaText(plugin, "qaDefaultDeckName") }), 2600, "info");
                showCreatedCardReceipt(plugin, { blockID: firstId, deckID: targetDeckID, deleteBlockOnUndo: false });
                return true;
            },
            onClear: async () => {
                dialogHandle?.close();
            },
            onClose: () => dialogHandle?.close(),
        },
    });

    return { ok: true, blockID: firstId };
}

export { isCardEditorBlock };
