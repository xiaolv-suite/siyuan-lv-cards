/**
 * 闪卡对话框与辅助界面动作集（Dialog Actions）
 * 统管设置中心、卡包选择器、快速制卡、引导、命令面板、AI向导、标记制卡、挑战/配对/演练游戏与动态看板等弹窗。
 */

import {
    svelteDialog,
    confirmDialogBool,
    bindMobileVisualViewport,
} from "@/libs/dialog";
import { resolvePortalRoot, safeCopyText } from "@/libs/core/lv-window-bus";
import { lvLog, lvLogDump } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import {
    getNotebooks,
    createDocWithMd,
    sqlQuery,
    flushTransaction,
    exportMdContent,
    appendBlock,
    setBlockAttrs,
    getBlockDocMap,
    deleteBlock,
    getBlockMarkdown,
    SQL_QUERY_CHUNK_SIZE,
} from "@/api/siyuan";
import { getAllEditor } from "siyuan";
import { addRiffCards, enrollCardsDualTrack, formatRiffCardEntryError, invalidateDueCache } from "@/api/due-shared";
import { notifyBatchCardCreation, showMessage } from "@/libs/notice";
import { safeNodeContains, openBlockById, lvSurfaceStack, sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { resolveReceiptZ, reserveSiyuanZ } from "@/libs/layer-z";
import { getRiffCardsByBlockIDs } from "@/api/riff";
import { validateCardEntry } from "@/core/card-entry-gate";
import { attachCardSourceBacklink } from "@/core/block-attributes";
import { fetchV2CardBlockIDs } from "@/api/v2-adapter";
import { buildDualMarkerBlocks } from "@/core/dual-cards";
import { executeQuickCardCreation, removeCardsFromDeckFlow } from "@/core/card-operations";
import { serializeQaCard } from "@/core/flashcard-quality";
import { isSelectableModel } from "@/core/ai-model-registry";
import { describeCardsAiRoute, resolveCardsAiEligibility } from "@/core/ai-route";
import { normalizeSettings, normalizeReviewEngine, stripSecretsForStorage, hasSiyuanAiApiKey, type LvCardsSettings } from "@/core/settings";
import { CARDS_SECRET_SLOTS, readCardsSecretSlot, readSecretSlotBoundFields, resolveSecretPresence, bindCardsSecretSlots, type CardsSecretField } from "@/core/secrets";
import { normalizeRevlog, mergeRevlog, localDate } from "@/core/revlog";
import { budgetState } from "@/core/ai-cost-ledger";
import { normalizeObLedger, normalizeLedger } from "@/core/import-ledgers";
import { disableTarget, enableTarget, revokeConsent, grantConsent } from "@/core/ai-kill-switch";
import { detectFlashcardV2Result } from "@/api/v2-detect";
import { LV_EVENTS, gatewayChangedEvent } from "@/libs/events";
import {
    buildRepairDrillDialogArgs,
    buildChallengeDialogArgs,
    buildPairingDialogArgs,
} from "@/bootstrap/dialog-openers";
import {
    loadDeckPicker,
    loadQuickCard,
    loadQuickCardEmbedded,
    loadOnboarding,
    loadSettingsPanel,
    loadPaletteView,
    loadAIWizard,
    loadAIWizardEmbedded,
    loadMarkerCards,
    loadChallengeMode,
    loadPairingGame,
    loadRepairDrill,
    loadHubServices,
    loadDialogsComp,
} from "@/bootstrap/chunk-loaders";
import {
    OB_LEDGER_DATA,
    ANKI_LEDGER_DATA,
    REVLOG_DATA,
} from "@/bootstrap/storage-keys";
import { TAB_DASHBOARD, TAB_REVIEW } from "@/bootstrap/tab-constants";
import { PALETTE_LEGACY_COMMAND_IDS } from "@/core/palette-navigation";
import type { PaletteCommand } from "@/core/palette";
import type { ExamPlan } from "@/core/exam";

const noop = () => {};
const sampleBusyHosts = new WeakSet<object>();
const sampleWsBusyHosts = new WeakSet<object>();

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

const todayDate = () => localDate(Date.now());

/**
 * WO-12 制卡增强面板（公式局部挖空 / 双向双卡）。
 *
 * 必须在 shell 侧打开：svelteDialog 的挂载器由 dialogs chunk 安装（chunk-loaders.loadDialogsModule），
 * hub chunk 直接调 svelteDialog 会抛 `dialogs chunk mounter is unavailable`。
 * 组件本身也放在 dialogs chunk（chunks/dialogs.ts 注册），与本 chunk 的 svelte 实例同源。
 */
export async function openPluginFormulaDualTool(plugin: any, mode: "formula" | "dual" = "formula"): Promise<void> {
    try {
        const Comp = await loadDialogsComp("FormulaDualTool")();
        svelteDialog({
            title: mode === "dual" ? (plugin?.i18n?.formulaDualTitleDual ?? "双向双卡（::: / ??）") : (plugin?.i18n?.formulaDualTitleFormula ?? "公式局部挖空"),
            component: Comp,
            props: { initialMode: mode === "dual" ? "dual" : "formula", t: plugin?.i18n ?? {} },
            width: "min(760px, 94vw)",
        });
    } catch (e) {
        reportDialogOpenFailure(plugin, "formula-dual-tool", e);
        throw e;
    }
}

export function reportDialogOpenFailure(plugin: any, kind: string, error: unknown): void {
    const detail = sanitizeLvUserError(error);
    lvLog("error", `[dialog] ${kind} open failed: ${detail}`);
    const prefix = plugin.i18n.chunkLoadFailedDetail;
    plugin.showNotice(`${prefix}\n${detail}`, 4000, "error");
}

/**
 * 3.9 加密本准入的统一预检（制卡落点 / 素材来源）。
 *
 * 返回空串表示放行；返回文案表示「已确认落在加密本」。预检本身读失败时一律放行，
 * 交给内核最终校验——不能因为一次笔记本列表读取失败就让用户完全无法制卡。
 */
async function encryptedNotebookReason(plugin: any, notebookID?: string): Promise<string> {
    const id = String(notebookID ?? "").trim();
    if (!id) return "";
    let result: { ok: boolean } | null = null;
    try {
        result = await plugin?.checkEncryptedNotebook?.(id) ?? null;
    } catch {
        return "";
    }
    if (!result || result.ok) return "";
    return plugin.encryptedNotebookBlockedText?.(result)
        || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。";
}

export async function openPluginPalette(plugin: any): Promise<void> {
    if (plugin.paletteState === undefined) return;
    if (plugin.paletteState) {
        (plugin.paletteState.element?.querySelector("input") as HTMLInputElement | null)?.focus();
        return;
    }
    const state: NonNullable<typeof plugin.paletteState> = {};
    plugin.paletteState = state;
    const release = () => {
        if (plugin.paletteState === state) plugin.paletteState = null;
    };
    try {
        const createView = await loadPaletteView();
        if (plugin.paletteState !== state) return;
        const available: Record<string, boolean> = {
            [PALETTE_LEGACY_COMMAND_IDS.blockActionCenter]: typeof plugin.openActiveBlockActionCenter === "function",
            "dynamic-board": typeof plugin.openOrCreateDynamicBoardDoc === "function",
            [PALETTE_LEGACY_COMMAND_IDS.ankiExport]: typeof plugin.openAnkiExport === "function",
            [PALETTE_LEGACY_COMMAND_IDS.printSheet]: typeof plugin.openPrintSheet === "function",
            [PALETTE_LEGACY_COMMAND_IDS.templateEditor]: typeof plugin.openTemplateEditor === "function",
            [PALETTE_LEGACY_COMMAND_IDS.externalImport]: typeof plugin.openExternalImport === "function",
            [PALETTE_LEGACY_COMMAND_IDS.presentationPrivacy]: typeof plugin.togglePresentationPrivacy === "function",
            [PALETTE_LEGACY_COMMAND_IDS.repairLegacyExamCards]: typeof plugin.legacyExamRepairOp === "function",
        };
        const runners: Record<string, () => void> = {
            review: () => plugin.openTabOf(TAB_REVIEW),
            "cram-session": () => plugin.openTabOf(TAB_REVIEW, { cram: true }),
            cram: () => plugin.openTabOf(TAB_REVIEW, { cram: true }),
            wizard: () => plugin.openAIWizard(),
            quick: () => plugin.openQuickCard(),
            pairing: () => plugin.openPairing(),
            drill: () => plugin.openRepairDrill(),
            settings: () => plugin.openSettingsDialog(),
            imports: () => plugin.openSettingsDialog(undefined, "imports"),
            overview: () => plugin.openTabOf(TAB_DASHBOARD),
            manage: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "manage" }),
            authoring: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "authoring" }),
            goals: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "goals" }),
            inbox: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "inbox" }),
            exam: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "exam" }),
            maintenance: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "maintenance" }),
            "dynamic-board": () => plugin.openOrCreateDynamicBoardDoc(),
            // T-P0-06：原顶层 17 命令迁移到 ⌥K 命令面板的执行器
            [PALETTE_LEGACY_COMMAND_IDS.blockActionCenter]: () => plugin.openActiveBlockActionCenter?.(),
            [PALETTE_LEGACY_COMMAND_IDS.openExam]: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "exam" }),
            [PALETTE_LEGACY_COMMAND_IDS.cramNew]: () => plugin.openTabOf(TAB_REVIEW, { scope: "new" }),
            [PALETTE_LEGACY_COMMAND_IDS.challenge]: () => { void plugin.openChallenge?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.markerCards]: () => { void plugin.openMarkerCards?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.ankiExport]: () => { void plugin.openAnkiExport?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.printSheet]: () => { void plugin.openPrintSheet?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.templateEditor]: () => { void plugin.openTemplateEditor?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.externalImport]: () => { void plugin.openExternalImport?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.presentationPrivacy]: () => plugin.togglePresentationPrivacy?.(),
            [PALETTE_LEGACY_COMMAND_IDS.sampleWorkspace]: () => { void plugin.createSampleWorkspace?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.openHelp]: () => { void plugin.openHelpDoc?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.diagnostics]: () => { void plugin.copyDiagnostics?.(); },
            [PALETTE_LEGACY_COMMAND_IDS.repairLegacyExamCards]: () => { void plugin.legacyExamRepairOp?.("interactive"); },
        };
        const handle = svelteDialog({
            ...createView({ modules: plugin.settings.modules, uiMode: plugin.settings.uiMode, i18n: plugin.i18n, available },
                (cmd: PaletteCommand) => {
                    if (plugin.paletteState !== state) return;
                    state.close?.();
                    release();
                    runners[cmd.id]?.();
                }, release),
            callback: release,
        });
        state.close = handle.close;
        state.element = handle.dialog.element;
    } catch (e) {
        if (plugin.paletteState === state) {
            release();
            reportDialogOpenFailure(plugin, plugin.i18n.cmdPalette, e);
        }
    }
}

export async function openPluginDeckPicker(plugin: any, blockIDs: string[], opts: { skipAdd?: boolean; decks?: any[] | null; title?: string; onPicked?: (deckID: string, deckName?: string) => void | Promise<void> } = {}): Promise<void> {
    const DeckPicker = await loadDeckPicker();
    svelteDialog({
        title: opts.title ?? plugin.i18n.deckPickerTitle,
        component: DeckPicker,
        width: "min(420px, 92vw)",
        props: {
            newNamePlaceholder: plugin.i18n.deckNewName,
            firstDeckNamePlaceholder: plugin.i18n.deckNewNameFirst,
            emptyDeckText: plugin.i18n.deckEmpty,
            retryLabel: plugin.i18n.refresh,
            confirmLabel: plugin.i18n.deckConfirm,
            loadingLabel: plugin.i18n.deckLoading,
            busyLabel: plugin.i18n.deckSaving,
            ...(opts.decks ? { decks: opts.decks } : {}),
            deckParentMap: plugin.settings?.deckParentMap,
            deckOrderMap: plugin.settings?.deckOrderMap,
            i18n: plugin.i18n,
            getV2State: () => plugin.flashcardV2?.state ?? null,
            onBeforeConfirm: async () => {
                // 3.9 加密本准入：所有“加入卡组/遮挡制卡”都从这里进，先统一拦（skipAdd 也要拦）。
                let encrypted: { ok: boolean } | null = null;
                try {
                    encrypted = await plugin.checkEncryptedBlocks?.(blockIDs) ?? null;
                } catch {
                    // 预检失败放行，交给内核最终校验；不能因一次读失败让用户完全无法制卡。
                }
                if (encrypted && !encrypted.ok) {
                    const reason = plugin.encryptedNotebookBlockedText?.(encrypted)
                        || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。";
                    plugin.showNotice(reason, 3400, "error");
                    throw new Error(reason);
                }
                if (opts.skipAdd) return;
                // 标记符制卡等「先选卡组、后建卡」的入口会带空 blockIDs 进来：
                // 直接拼 `WHERE id IN ()` 会被内核判为 SQL 语法错误，整条制卡链路当场失败。
                if (blockIDs.length === 0) return true;
                try {
                    await flushTransaction();
                } catch {
                    await new Promise(r => setTimeout(r, 300));
                }
                // 单块 ≤64 且带显式 LIMIT，避免批量制卡/入组校验被内核默认 64 行截断。
                const uniqueIDs = [...new Set(blockIDs.map(id => String(id ?? "")).filter(Boolean))];
                const rows: any[] = [];
                for (let offset = 0; offset < uniqueIDs.length; offset += SQL_QUERY_CHUNK_SIZE) {
                    const chunk = uniqueIDs.slice(offset, offset + SQL_QUERY_CHUNK_SIZE);
                    const escapedIDs = chunk.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
                    const part = await sqlQuery(`SELECT id, markdown, ial FROM blocks WHERE id IN (${escapedIDs}) LIMIT ${chunk.length}`);
                    if (Array.isArray(part)) rows.push(...part);
                }
                const rowsById = new Map(rows.map((row: any) => [String(row.id), row]));
                const invalidIds: string[] = [];
                for (const id of blockIDs) {
                    const row: any = rowsById.get(id);
                    const markdown = String(row?.markdown ?? "");
                    const ial = String(row?.ial ?? "");
                    const attrs: Record<string, string> = {};
                    for (const m of ial.matchAll(/([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
                        attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
                    }
                    const occlusionValid = await plugin.hasValidOcclusionCard(id, markdown);
                    const decision = validateCardEntry({
                        blockID: id,
                        markdown,
                        attrs,
                        exists: Boolean(row),
                        occlusionValid,
                        allowLegacyFormat: true,
                    });
                    if (!decision.ok) invalidIds.push(id);
                }
                if (invalidIds.length > 0) {
                    const reason = plugin.i18n.flashcardNeedsAnswer;
                    plugin.showNotice(reason, 3000, "error");
                    throw new Error(reason);
                }
                const { checkDuplicateCards } = await loadHubServices();
                const dupes = await checkDuplicateCards(blockIDs, plugin?.flashcardV2?.state ?? null);
                if (dupes > 0) {
                    return confirmDialogBool({
                        title: plugin.i18n.dupTitle,
                        content: `<div class="b3-typography">${plugin.i18n.dupConfirm.replace("${n}", String(dupes))}</div>`,
                    });
                }
                return true;
            },
            onConfirm: async (deckID: string, deckName?: string) => {
                if (!opts.skipAdd) {
                    try {
                        await enrollCardsDualTrack({
                            v2State: plugin?.flashcardV2?.state ?? null,
                            deckID,
                            blockIDs,
                            // 与上面 onBeforeConfirm 的门禁同口径：选择器放行的存量/自由回忆块，
                            // 入组阶段不能再按 missing-answer 拦一次。
                            allowLegacyFormat: true,
                            legacyAddFn: (targetDeckID: string, ids: string[]) =>
                                addRiffCards(targetDeckID, ids, { allowLegacyFormat: true }),
                        });
                        await Promise.all(blockIDs.map(id => plugin.rememberSourceFingerprint(id)));
                    } catch (error) {
                        const errText = formatRiffCardEntryError(error, plugin.i18n);
                        plugin.showNotice(errText, 3000, "error");
                        throw new Error(errText);
                    }
                    notifyBatchCardCreation(plugin.i18n.deckAdded.replace("${n}", String(blockIDs.length)));
                }
                await opts.onPicked?.(deckID, deckName);
                return true;
            },
            onClose: noop,
        },
    });
}

export async function createQuickCard(
    plugin: any,
    markdown: string,
    deckID: string,
    _deckName: string,
    q?: string,
    a?: string,
    docID?: string,
    options?: { sourceDocID?: string; sourceBlockID?: string; sourceTitle?: string; backlink?: boolean; inPlace?: boolean; examAttrs?: Record<string, string> },
) {
    const nb = await plugin.targetNotebook();
    if (!nb) throw new Error(plugin.i18n.onboardingNoNotebook);
    // 3.9 加密本准入：制卡落点是加密本时，不允许写入（属性/卡组/资源都会落到加密本）。
    let encryptedTarget: { ok: boolean } | null = null;
    try {
        encryptedTarget = await plugin.checkEncryptedNotebook?.(nb.id) ?? null;
    } catch {
        // 预检失败交给内核最终校验。
    }
    if (encryptedTarget && !encryptedTarget.ok) {
        throw new Error(plugin.encryptedNotebookBlockedText?.(encryptedTarget)
            || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    }
    const created = await executeQuickCardCreation({
        nbId: nb.id,
        markdown,
        deckID,
        qualityErrorMessage: plugin.i18n.flashcardNeedsAnswer,
        q,
        a,
        docID,
        sourceDocID: options?.sourceDocID,
        sourceBlockID: options?.sourceBlockID,
        sourceTitle: options?.sourceTitle,
        backlink: options?.backlink,
        inPlaceDocID: options?.inPlace && options.sourceDocID ? options.sourceDocID : undefined,
        examAttrs: options?.examAttrs,
        v2State: plugin?.flashcardV2?.state ?? null,
        mutateKnowledgeObjects: (mutator: any) => plugin.knowledgeObjectsMutations(mutator),
    });
    // WO-11：制卡成功统一回执条（定位原块 / 立即试刷 / 8 秒撤销）。
    // 回执条自身承载成功语义，避免「toast + 回执条」双提示；挂载失败才退回普通提示。
    //
    // 稳定性约束（P1 真机抖动）：
    //  1. 回执必须在「卡已建成」后**立刻**挂出——所有旁路副作用（来源指纹、知识对象、笔记同步）
    //     都放在它后面并用 try/catch 兜住，任何一个旁路抛错都不能让回执消失；
    //  2. 回执挂 document.body（不挂在 quick-card 弹窗内），弹窗关闭/重渲染不会连带卸载；
    //  3. 每次展示写一条 lvLog，便于真机按 `#lv-card-receipt` 与日志双重定位。
    const receipt = showCardReceipt(plugin, {
        blockID: created.blockID,
        docID: created.docID,
        deckID,
    });
    try {
        await plugin.rememberSourceFingerprint(created.blockID, created.docID, markdown);
    } catch (e: any) {
        // 来源指纹是旁路增强：失败只记诊断，绝不回收执条/不回滚已建成的卡
        lvLog("warn", `[receipt] rememberSourceFingerprint failed: ${e?.message || e}`);
    }
    if (!receipt) {
        plugin.showNotice(options?.inPlace ? (plugin.i18n.quickCardDocInPlaceDone) : plugin.i18n.quickCardDone, 2000, "info");
    } else {
        lvLog("info", `[receipt] quick-card created block=${created.blockID} deck=${deckID || "-"} undo=${CARD_RECEIPT_UNDO_MS}ms`);
    }
    return created;
}

// ---------------------------------------------------------------------------
// WO-11：统一制卡回执条
//   · 定位原块：按块 ID 打开文档并定位（只读动作，不改任何数据）
//   · 立即试刷：只刷本次这张卡（原生 practice 模式，不写 revlog、不打乱排期）
//   · 8 秒撤销：走既有删除链路回滚 V2 卡源 + 卡组归属（0 孤儿），超时后不再提供
// 控制器与 DOM 分离：控制器是纯状态机（可单测 8 秒窗口与三动作），DOM 只是渲染层。
// ---------------------------------------------------------------------------

/** 撤销窗口：与「拖拽排序 8 秒撤销」同一手感 */
export const CARD_RECEIPT_UNDO_MS = 8_000;

/** 撤销窗口结束后的宽限：回执自动收起，避免 fixed 高 z-index 常驻挡住底部操作 */
export const CARD_RECEIPT_GRACE_MS = 4_000;

const CARD_RECEIPT_STYLE_ID = "lv-card-receipt-style";
const CARD_RECEIPT_NODE_ID = "lv-card-receipt";

export interface CardReceiptTarget {
    blockID: string;
    docID?: string;
    deckID?: string;
    /** 批量制卡（Alt+Q 多块 / AI 批量）：同一回执覆盖的全部块；blockID 是首个/定位块。 */
    blockIDs?: string[];
    /** 本次新建块的 markdown 快照：撤销前比对，正文被改过就只回滚卡片、不删块 */
    markdownSnapshot?: string;
    /**
     * 是否允许撤销时删除原块。默认 true（快速制卡新建的块由插件所有）；
     * 挖空等「卡片挂在用户自己的现有块上」的入口必须传 false——撤销只回滚卡片与归属，绝不删用户正文。
     */
    deleteBlockOnUndo?: boolean;
}

/** 回执覆盖的块 ID（去重、保持 blockID 在首位）；单块与批量共用同一条撤销链路。 */
function receiptBlockIDs(target: CardReceiptTarget): string[] {
    const ids = [String(target.blockID || "").trim(), ...(target.blockIDs ?? []).map(id => String(id ?? "").trim())];
    return [...new Set(ids.filter(Boolean))];
}

export interface UndoCreatedCardResult {
    deletedBlock: boolean;
    keptBlock: boolean;
    /** deleted=块已删；edited=正文被改过只回滚卡片；card-only=只回滚卡片（调用方要求保留原块） */
    mode: "deleted" | "edited" | "card-only";
}

export interface CardReceiptSnapshot {
    blockID: string;
    /** 撤销截止时间（ms） */
    deadline: number;
    /** 当前是否仍可撤销（8 秒窗口内且未关闭/未忙） */
    undoOffered: boolean;
    busy: boolean;
    closed: boolean;
    /** 8 秒撤销窗口是否已结束（回执仍在，但倒计时轮询已停止） */
    expired: boolean;
    remainingMs: number;
}

export interface CardReceiptPorts {
    now: () => number;
    schedule: (fn: () => void, ms: number) => unknown;
    cancel: (handle: unknown) => void;
    /** 定位原块（打开文档并跳转） */
    locate: (target: CardReceiptTarget) => void | Promise<void>;
    /** 立即试刷（只针对本次卡） */
    tryNow: (target: CardReceiptTarget) => void | Promise<void>;
    /** 撤销本次制卡（V2 源/卡组归属回滚） */
    undo: (target: CardReceiptTarget) => Promise<void>;
    notify?: (message: string, level: "info" | "error") => void;
    onChange?: (state: CardReceiptSnapshot) => void;
    /** 宿主词条（缺失/测试时回退中文兜底） */
    i18n?: any;
}

/**
 * 回执条状态机：三动作 + 8 秒撤销窗口。
 * 幂等约束：撤销成功后回执关闭，重复点撤销是空操作（绝不二次删除）；
 * 超时后 `canUndo` 变 false，撤销动作被拒并提示窗口已结束。
 */
export class CardReceiptController {
    private readonly ports: CardReceiptPorts;
    private target: CardReceiptTarget;
    private deadline = 0;
    private timer: unknown = null;
    private expired = false;
    private busy = false;
    private closed = true;

    constructor(ports: CardReceiptPorts, target?: CardReceiptTarget) {
        this.ports = ports;
        this.target = target ?? { blockID: "" };
    }

    show(target: CardReceiptTarget): void {
        this.clearTimer();
        this.target = target;
        this.deadline = this.ports.now() + CARD_RECEIPT_UNDO_MS;
        this.expired = false;
        this.busy = false;
        this.closed = false;
        this.timer = this.ports.schedule(() => {
            this.timer = null;
            this.expired = true;
            // 8 秒窗口结束：快照置 expired，view 收到后停掉 250ms 倒计时轮询；
            // 一次性 timeout 触发后即不存在，不会再空转。
            this.emit();
        }, CARD_RECEIPT_UNDO_MS);
        this.emit();
    }

    /** 8 秒窗口内、未关闭、无在途动作时才提供撤销 */
    get canUndo(): boolean {
        if (this.closed || this.busy || this.expired || !this.target.blockID) return false;
        return this.ports.now() < this.deadline;
    }

    get isClosed(): boolean {
        return this.closed;
    }

    snapshot(): CardReceiptSnapshot {
        return {
            blockID: this.target.blockID,
            deadline: this.deadline,
            undoOffered: this.canUndo,
            busy: this.busy,
            closed: this.closed,
            expired: this.expired,
            remainingMs: Math.max(0, this.deadline - this.ports.now()),
        };
    }

    /** 定位原块：成功/失败都不留在回执上，避免遮挡编辑器 */
    async locate(): Promise<boolean> {
        if (this.closed || this.busy) return false;
        this.busy = true;
        this.emit();
        try {
            await this.ports.locate(this.target);
            return true;
        } catch (e: any) {
            this.ports.notify?.(e?.message || tx(this.ports.i18n, "c1254_cards_0271", "无法定位原块"), "error");
            return false;
        } finally {
            this.busy = false;
            this.close();
        }
    }

    /** 立即试刷：只针对本次卡；关闭回执避免重复触发 */
    async tryNow(): Promise<boolean> {
        if (this.closed || this.busy) return false;
        this.busy = true;
        this.emit();
        try {
            await this.ports.tryNow(this.target);
            return true;
        } catch (e: any) {
            this.ports.notify?.(e?.message || tx(this.ports.i18n, "c1254_cards_0272", "试刷失败"), "error");
            return false;
        } finally {
            this.busy = false;
            this.close();
        }
    }

    /** 撤销：窗口内一次性，成功后关闭；失败保留回执让用户重试 */
    async undo(): Promise<boolean> {
        if (this.closed || this.busy) return false;
        if (!this.canUndo) {
            this.ports.notify?.(tx(this.ports.i18n, "c1254_cards_0273", "撤销窗口已结束（8 秒）"), "info");
            this.close();
            return false;
        }
        this.busy = true;
        this.emit();
        let failed = false;
        try {
            await this.ports.undo(this.target);
            return true;
        } catch (e: any) {
            failed = true;
            this.ports.notify?.(e?.message || tx(this.ports.i18n, "c1254_cards_0274", "撤销失败，请稍后重试"), "error");
            return false;
        } finally {
            this.busy = false;
            // 失败时保留回执（可重试），成功才关闭
            if (!failed && !this.closed) this.close();
            else this.emit();
        }
    }

    close(): void {
        this.clearTimer();
        this.closed = true;
        this.emit();
    }

    /** 渲染层倒计时刷新：只广播剩余时间，不改状态 */
    tick(): void {
        if (!this.closed) this.emit();
    }

    destroy(): void {
        this.clearTimer();
        this.closed = true;
    }

    private clearTimer(): void {
        if (this.timer !== null) {
            this.ports.cancel(this.timer);
            this.timer = null;
        }
    }

    private emit(): void {
        try {
            this.ports.onChange?.(this.snapshot());
        } catch {}
    }
}

/**
 * 撤销一次刚创建的快速卡：卡组归属 → V2 卡源 → 新建块。
 * 顺序固定（先解除归属再删源，最后删块），任何一步都能保证「不留孤儿卡源」。
 * 块正文若已被用户改动，只回滚卡片与归属并保留正文——绝不吞掉用户的编辑。
 */
export async function undoJustCreatedCard(plugin: any, target: CardReceiptTarget): Promise<UndoCreatedCardResult> {
    const blockIDs = receiptBlockIDs(target);
    if (blockIDs.length === 0) throw new Error("缺少块 ID，无法撤销");
    const v2State = plugin?.flashcardV2?.state ?? null;
    const v2 = v2State === "Active" ? await import("@/api/v2-adapter") : null;

    if (target.deckID) {
        if (v2) {
            await v2.removeV2CardsByBlockIDs({ blockIDs, deckID: target.deckID });
        } else {
            await removeCardsFromDeckFlow(
                blockIDs,
                plugin?.cardRelations ?? { relations: [], version: 1 },
                (mutator: any) => Promise.resolve(plugin?.cardRelationsMutations?.(mutator)),
                { deckID: target.deckID, v2State },
            );
        }
    }
    if (v2) {
        // 不带 deckID = 删除卡源（内核连带删卡），卡组归属上行已解除，0 孤儿
        await v2.removeV2CardsByBlockIDs({ blockIDs });
    }

    // 卡片挂在用户自己的现成块上（划词挖空等）：只回滚卡片与归属，绝不删用户正文
    if (target.deleteBlockOnUndo === false) {
        invalidateDueCache();
        return { deletedBlock: false, keptBlock: true, mode: "card-only" };
    }

    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    const expected = String(target.markdownSnapshot ?? "").trim();
    let deleted = 0;
    let kept = 0;
    for (const blockID of blockIDs) {
        // 单块新建卡：正文被用户改过就保留正文；批量（AI 新块）没有逐块快照时按新块处理。
        if (expected && blockID === target.blockID) {
            let current = "";
            try {
                current = String(await getBlockMarkdown(blockID) ?? "");
            } catch {
                current = "";
            }
            if (normalize(current) && normalize(current) !== normalize(expected)) {
                kept += 1;
                continue;
            }
        }
        try {
            await deleteBlock(blockID);
            deleted += 1;
        } catch {
            kept += 1;
        }
    }
    invalidateDueCache();
    if (deleted > 0 && kept > 0) return { deletedBlock: true, keptBlock: true, mode: "edited" };
    if (kept > 0) return { deletedBlock: false, keptBlock: true, mode: "edited" };
    return { deletedBlock: true, keptBlock: false, mode: "deleted" };
}

/**
 * 立即试刷本次卡：优先用原生 practice 模式只刷这一张（不写 revlog、不打乱排期），
 * 拿不到卡 ID 或内核不支持时退化为「突击」复习（同样不写复习记录）。
 */
export async function tryJustCreatedCard(plugin: any, target: CardReceiptTarget): Promise<"native" | "legacy" | "unavailable"> {
    const blockIDs = receiptBlockIDs(target);
    if (blockIDs.length === 0) return "unavailable";
    const readLegacyCardIDs = async (): Promise<string[]> => {
        try {
            const res = await getRiffCardsByBlockIDs(blockIDs);
            return ((res as any)?.blocks ?? [])
                .map((block: any) => String(block?.id ?? "").trim())
                .filter(Boolean);
        } catch {
            return [];
        }
    };
    let cardIDs: string[] = [];
    let v2Adapter: any = null;
    try {
        v2Adapter = await import("@/api/v2-adapter");
        if (typeof v2Adapter?.probeCardsByBlocks === "function") {
            const probe = await v2Adapter.probeCardsByBlocks(blockIDs, {
                v2State: plugin?.flashcardV2?.state ?? null,
                fallbackOnEmpty: true,
            });
            cardIDs = (probe?.cards ?? [])
                .map((card: any) => String(card?.cardID ?? "").trim())
                .filter(Boolean);
        } else {
            cardIDs = await readLegacyCardIDs();
        }
    } catch {
        cardIDs = await readLegacyCardIDs();
    }
    if (cardIDs.length > 0) {
        try {
            const opener = v2Adapter ?? await import("@/api/v2-adapter");
            if (typeof opener?.openNativeV2ReviewTab === "function" && opener.openNativeV2ReviewTab({ cardIDs, reviewMode: "practice" })) return "native";
        } catch { /* 原生试刷不可用时回落突击模式 */ }
    }
    if (typeof plugin?.openReviewTab === "function") {
        plugin.openReviewTab({ cram: true });
        plugin.showNotice?.(tx(plugin?.i18n, "c1254_cards_0275", "已进入突击模式试刷（不写复习记录、不影响排期）"), 2600, "info");
        return "legacy";
    }
    return "unavailable";
}

function ensureCardReceiptStyle(): void {
    if (typeof document === "undefined" || document.getElementById(CARD_RECEIPT_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = CARD_RECEIPT_STYLE_ID;
    style.textContent = `
#${CARD_RECEIPT_NODE_ID} {
    position: fixed;
    left: 50%;
    bottom: calc(var(--lv-space-unit, 4px) * 6 + env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: calc(var(--lv-space-unit, 4px) * 3);
    flex-wrap: wrap;
    max-width: min(680px, calc(100vw - 24px));
    padding: calc(var(--lv-space-unit, 4px) * 2 + var(--lv-space-hairline, 1px)) calc(var(--lv-space-unit, 4px) * 3);
    border-radius: var(--lv-r-pill, 999px);
    background: var(--lv-color-surface, Canvas);
    color: var(--lv-color-text, CanvasText);
    border: 1px solid var(--lv-border, currentColor);
    box-shadow: var(--lv-shadow-2, 0 6px 24px color-mix(in srgb, black 18%, transparent));
    font-size: var(--lv-type-control-size, 13px);
    box-sizing: border-box;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 160px;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-title {
    font-weight: var(--lv-fw-semibold, 600);
    line-height: var(--lv-lh-tight, 1.25);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-sub {
    color: var(--lv-color-text-muted, color-mix(in srgb, currentColor 70%, transparent));
    font-size: var(--lv-type-meta-size, 12px);
    line-height: var(--lv-lh-tight, 1.25);
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-actions {
    display: inline-flex;
    align-items: center;
    gap: calc(var(--lv-space-unit, 4px) * 1 + var(--lv-space-hairline, 1px));
    flex-wrap: wrap;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn {
    min-height: 44px;
    padding: 0 calc(var(--lv-space-unit, 4px) * 3);
    border-radius: var(--lv-r-pill, 999px);
    border: 1px solid var(--lv-border, currentColor);
    background: transparent;
    color: var(--lv-color-text, CanvasText);
    font-size: var(--lv-type-control-size, 13px);
    font-weight: var(--lv-fw-semibold, 600);
    cursor: pointer;
    touch-action: manipulation;
    transition: background var(--lv-dur-1, 120ms) var(--lv-ease, ease-out), border-color var(--lv-dur-1, 120ms) var(--lv-ease, ease-out), color var(--lv-dur-1, 120ms) var(--lv-ease, ease-out);
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn:hover:not(:disabled) {
    border-color: var(--lv-color-brand, currentColor);
    color: var(--lv-color-brand, currentColor);
    background: color-mix(in srgb, var(--lv-color-brand, currentColor) 8%, transparent);
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn:focus-visible {
    outline: 2px solid var(--lv-color-brand, currentColor);
    outline-offset: 2px;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn:disabled {
    opacity: 0.45;
    cursor: default;
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn--undo {
    border-color: var(--lv-primary-border, var(--lv-border, currentColor));
    color: var(--lv-color-brand, currentColor);
    background: var(--lv-primary-soft, transparent);
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-btn--undo:disabled {
    background: transparent;
    color: var(--lv-color-text-muted, currentColor);
    border-color: var(--lv-border, currentColor);
}
#${CARD_RECEIPT_NODE_ID} .lv-receipt-close {
    min-width: 32px;
    min-height: 44px;
    border: none;
    background: transparent;
    color: var(--lv-color-text-muted, currentColor);
    font-size: var(--lv-type-control-size, 13px);
    cursor: pointer;
    border-radius: var(--lv-r-pill, 999px);
}
@media (max-width: 780px) {
    #${CARD_RECEIPT_NODE_ID} {
        left: 12px;
        right: 12px;
        transform: none;
        max-width: none;
        border-radius: var(--lv-r-lg, 14px);
    }
    #${CARD_RECEIPT_NODE_ID} .lv-receipt-actions { width: 100%; justify-content: space-between; }
    #${CARD_RECEIPT_NODE_ID} .lv-receipt-btn { flex: 1 1 auto; }
}
`;
    document.head.appendChild(style);
}

interface CardReceiptViewHandle {
    update: (state: CardReceiptSnapshot) => void;
    destroy: () => void;
}

interface ActiveCardReceipt {
    controller: CardReceiptController;
    view: CardReceiptViewHandle;
}

/**
 * 当前挂载中的回执单例。回执条自带 8s timeout 与 250ms 轮询：
 * 换新/卸载必须显式销毁旧实例，8s 到期由 view 收到 expired 后停止轮询，
 * 否则 interval 会在 DOM 移除或窗口结束后继续空转。
 */
let activeCardReceipt: ActiveCardReceipt | null = null;

/** 销毁当前回执：停 8s timeout、停 250ms 轮询并移除 DOM；幂等。 */
function disposeActiveCardReceipt(): void {
    const active = activeCardReceipt;
    if (!active) return;
    activeCardReceipt = null;
    try { active.controller.destroy(); } catch {}
    try { active.view.destroy(); } catch {}
}

/** 插件 onunload 显式收口：回执条不得把 interval 带出插件生命周期。 */
export function destroyCardReceipt(): void {
    disposeActiveCardReceipt();
}

function mountCardReceiptBar(controller: CardReceiptController, target: CardReceiptTarget, anchorEl?: HTMLElement | null): CardReceiptViewHandle {
    if (typeof document === "undefined") {
        return { update: () => {}, destroy: () => {} };
    }
    const portalRoot = resolvePortalRoot(anchorEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null));
    const ownerDoc = portalRoot.ownerDocument ?? document;
    ensureCardReceiptStyle();
    ownerDoc.getElementById(CARD_RECEIPT_NODE_ID)?.remove();

    const root = ownerDoc.createElement("div");
    root.id = CARD_RECEIPT_NODE_ID;
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    root.setAttribute("data-lv-card-receipt", target.blockID);

    const count = receiptBlockIDs(target).length;
    const main = document.createElement("div");
    main.className = "lv-receipt-main";
    const title = document.createElement("span");
    title.className = "lv-receipt-title";
    title.textContent = count > 1 ? `已创建 ${count} 张闪卡` : "已创建闪卡";
    const sub = document.createElement("span");
    sub.className = "lv-receipt-sub";
    sub.textContent = "8 秒内可撤销；撤销会一并回滚卡组归属与卡源";
    main.append(title, sub);

    const actions = document.createElement("div");
    actions.className = "lv-receipt-actions";
    const locateBtn = document.createElement("button");
    locateBtn.type = "button";
    locateBtn.className = "lv-receipt-btn";
    locateBtn.textContent = "定位原块";
    locateBtn.setAttribute("aria-label", "定位原块");
    const tryBtn = document.createElement("button");
    tryBtn.type = "button";
    tryBtn.className = "lv-receipt-btn";
    tryBtn.textContent = "立即试刷";
    tryBtn.setAttribute("aria-label", "立即试刷本次卡");
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "lv-receipt-btn lv-receipt-btn--undo";
    undoBtn.textContent = "撤销";
    undoBtn.setAttribute("aria-label", "撤销本次制卡（8 秒内有效）");
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "lv-receipt-close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "关闭回执");
    actions.append(locateBtn, tryBtn, undoBtn, closeBtn);

    root.append(main, actions);
    // F-01 动态层级：回执条跟随宿主/已打开对话框收敛并预留 siyuan.zIndex，
    // 不压过任何原生确认框；Esc 仲裁登记为低优先级 card，关闭/替换/销毁时清理。
    const receiptZ = resolveReceiptZ();
    root.style.zIndex = String(receiptZ);
    reserveSiyuanZ(receiptZ);
    portalRoot.appendChild(root);
    const receiptSurfaceId = `lv_card_receipt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let releaseReceiptSurface: (() => void) | null = lvSurfaceStack.push({
        id: receiptSurfaceId,
        type: "card",
        layer: "notice-card",
        dismiss: () => {
            try { controller.close(); } catch { /* ignore */ }
            return true;
        },
    });
    const releaseSurface = () => {
        const pop = releaseReceiptSurface;
        releaseReceiptSurface = null;
        if (pop) {
            try { pop(); } catch { /* ignore */ }
        }
    };

    locateBtn.addEventListener("click", () => { void controller.locate(); });
    tryBtn.addEventListener("click", () => { void controller.tryNow(); });
    undoBtn.addEventListener("click", () => { void controller.undo(); });
    closeBtn.addEventListener("click", () => controller.close());

    // 可见倒计时：每 250ms 刷新按钮文案（撤销 (7s)…），8 秒窗口不允许“看不见在走”
    const ticker = setInterval(() => controller.tick(), 250);
    const stopTicker = () => clearInterval(ticker);

    // 过期宽限：8 秒窗口结束后再停留 4 秒自动收起；hover/聚焦时暂停，离开后重新计时。
    // 只作用于 view 层，不改变 CardReceiptController 的 8 秒 expired 语义。
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let expired = false;
    const clearGrace = () => {
        if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
    };
    const scheduleGrace = () => {
        clearGrace();
        if (!expired) return;
        graceTimer = setTimeout(() => {
            graceTimer = null;
            let hovered = false;
            try { hovered = root.matches(":hover"); } catch { /* 非浏览器环境忽略 */ }
            if (!expired || hovered || root.contains(document.activeElement)) return;
            controller.close();
        }, CARD_RECEIPT_GRACE_MS);
    };
    root.addEventListener("pointerenter", clearGrace);
    root.addEventListener("pointerleave", scheduleGrace);
    root.addEventListener("focusin", clearGrace);
    root.addEventListener("focusout", scheduleGrace);

    return {
        update: (state) => {
            const offered = state.undoOffered && !state.busy;
            const seconds = Math.max(0, Math.ceil(state.remainingMs / 1000));
            undoBtn.disabled = !offered;
            locateBtn.disabled = state.busy;
            tryBtn.disabled = state.busy;
            undoBtn.textContent = offered ? `撤销 (${seconds}s)` : "已过撤销窗口";
            sub.textContent = offered
                ? `8 秒内可撤销（剩 ${seconds} 秒）；撤销会一并回滚卡组归属与卡源`
                : "撤销窗口已结束：卡片已保留，可在卡组管理中调整";
            if (state.closed) {
                clearGrace();
                stopTicker();
                releaseSurface();
                root.remove();
                return;
            }
            if (state.expired) {
                // 8 秒窗口结束：先停 250ms 轮询，保留定位/立即试刷，4 秒宽限后自动收起。
                stopTicker();
                if (!expired) {
                    expired = true;
                    scheduleGrace();
                }
                return;
            }
            if (expired) {
                expired = false;
                clearGrace();
            }
        },
        destroy: () => {
            clearGrace();
            stopTicker();
            releaseSurface();
            root.remove();
        },
    };
}

/**
 * 制卡成功后的统一回执条。返回控制器（可单测/可主动关闭），无法挂载时返回 null。
 * 同一时刻只保留一条回执：新回执先销毁旧实例（停 8s timeout + 250ms 轮询 + 移除 DOM）再挂载。
 */
export function showCardReceipt(plugin: any, target: CardReceiptTarget): CardReceiptController | null {
    if (typeof document === "undefined" || !document.body) return null;
    // 旧回执必须先销毁：仅 remove DOM 会让旧 8s timeout 与 250ms interval 继续空转。
    disposeActiveCardReceipt();
    let view: CardReceiptViewHandle | null = null;
    let controller!: CardReceiptController;
    controller = new CardReceiptController({
        now: () => Date.now(),
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        locate: async (t) => {
            const ok = await openBlockById(t.blockID, t.docID).catch(() => false);
            if (!ok) showMessage(tx(plugin?.i18n, "c1254_cards_0276", "无法定位原块（可能已被移动或删除），卡片仍在卡组中"), 3000, "info");
        },
        tryNow: async (t) => {
            const mode = await tryJustCreatedCard(plugin, t);
            if (mode === "unavailable") showMessage(tx(plugin?.i18n, "c1254_cards_0277", "卡片索引尚未就绪，稍后可在卡组中直接试刷"), 3000, "info");
        },
        undo: async (t) => {
            const res = await undoJustCreatedCard(plugin, t);
            plugin?.v2SourceIndex?.markBlockRemoved?.(t.blockID);
            const toast = res.mode === "edited"
                ? "已撤销本次制卡（正文已改动，已保留）"
                : res.mode === "card-only"
                    ? "已撤销本次制卡（正文保留，挖空标记未改动）"
                    : "已撤销本次制卡";
            showMessage(toast, 2400, "info");
        },
        notify: (message, level) => showMessage(message, level === "error" ? 3200 : 2400, level),
        i18n: plugin?.i18n,
        onChange: (state) => {
            view?.update(state);
            if (!state.closed) return;
            // 用户关闭 / 定位、试刷、撤销完成：回执已关，显式销毁本实例，绝不留下空转 interval。
            if (activeCardReceipt?.controller === controller) {
                disposeActiveCardReceipt();
            } else {
                view?.destroy();
            }
        },
    }, target);
    const mounted = mountCardReceiptBar(controller, target);
    view = mounted;
    activeCardReceipt = { controller, view: mounted };
    controller.show(target);
    // 撤销前比对正文：快照取创建完成后的块正文（含反链），避免把「我们自己的反链」误判成用户改动
    void Promise.resolve()
        .then(() => getBlockMarkdown(target.blockID))
        .then((md) => { target.markdownSnapshot = String(md ?? target.markdownSnapshot ?? ""); })
        .catch(() => {});
    return controller;
}

export async function createQuickCardView(plugin: any, embedded = false, prefillQ = "") {
    const view: { Component: any; mount?: (comp: any, target: HTMLElement, props: Record<string, any>) => { destroy(): void } } = embedded
        ? await loadQuickCardEmbedded()
        : { Component: await loadQuickCard() };
    const activeDoc = await loadCurrentDoc().catch(() => null);
    return {
        Component: view.Component,
        ...(view.mount ? { mount: view.mount } : {}),
        props: {
            i18n: plugin.i18n,
            activeDoc: activeDoc ? { name: activeDoc.name, docId: activeDoc.docId } : null,
            initialDeckID: plugin.settings.lastQuickCardDeck ?? "",
            initialQ: prefillQ,
            deckParentMap: plugin.settings?.deckParentMap,
            deckOrderMap: plugin.settings?.deckOrderMap,
            getDeckTreeLayout: () => ({
                parentMap: plugin.settings?.deckParentMap,
                orderMap: plugin.settings?.deckOrderMap,
            }),
            getV2State: () => plugin.flashcardV2?.state ?? null,
            onDeckUsed: (deckID: string) => {
                if (!deckID || plugin.settings.lastQuickCardDeck === deckID) return;
                plugin.settings.lastQuickCardDeck = deckID;
                plugin.saveSettingsSoon();
            },
            onCreate: (markdown: string, deckID: string, deckName: string, q?: string, a?: string, docID?: string, options?: any) =>
                createQuickCard(plugin, markdown, deckID, deckName, q, a, docID, options),
            onClose: noop,
        },
    };
}

export async function openPluginQuickCard(plugin: any, prefillQ = ""): Promise<void> {
    try {
        const mobile = plugin.isMobileHost();
        const view = await createQuickCardView(plugin, mobile, prefillQ);
        let unbindVv: (() => void) | null = null;
        let beforeClose: (() => boolean | "keep") | null = null;
        const { close, dialog } = svelteDialog({
            title: plugin.i18n.quickCardTitle,
            component: view.Component,
            width: mobile ? "100vw" : "min(620px, 94vw)",
            height: mobile ? "100dvh" : "min(820px, calc(100vh - 48px))",
            onBeforeDismiss: () => beforeClose?.(),
            props: {
                ...view.props,
                onClose: () => close(),
                registerBeforeClose: (fn: (() => boolean | "keep") | null) => { beforeClose = fn; },
            },
            callback: () => {
                unbindVv?.();
                unbindVv = null;
            },
        });
        if (mobile) {
            dialog.element.classList.add("lv-mobile-sheet-dialog");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
            unbindVv = bindMobileVisualViewport(dialog.element);
        }
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.quickCardTitle, e);
    }
}

/**
 * 选区制卡只有在「最终来源文档就是选区所在原文」且「反链未取消」时，才把选区块 ID 作为来源块传出。
 * 用户改选了其它笔记作为来源时，旧的选区块不属于该笔记，传递它会把反链指向错误文档。
 */
export function resolveSelectionSourceBlockID(
    selectionBlockID: string,
    selectionDocID: string,
    options?: { sourceDocID?: string; backlink?: boolean },
): string | undefined {
    if (!selectionBlockID || !selectionDocID) return undefined;
    if (!options?.sourceDocID || options.sourceDocID !== selectionDocID) return undefined;
    if (options.backlink === false) return undefined;
    return selectionBlockID;
}

export async function openPluginQuickCardFromSelection(plugin: any, blockID: string, selectionText: string): Promise<void> {
    // 3.9 加密本准入：选区来源块在加密本时，整个制卡入口直接拦（连输入框都不打开）。
    let encrypted: { ok: boolean } | null = null;
    try {
        encrypted = await plugin.checkEncryptedBlocks?.([blockID]) ?? null;
    } catch {
        // 预检失败放行，交给内核最终校验。
    }
    if (encrypted && !encrypted.ok) {
        plugin.showNotice(plugin.encryptedNotebookBlockedText?.(encrypted)
            || tx(plugin.i18n, "c1254_cards_0278", "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。"), 3400, "error");
        return;
    }
    try {
        const mobile = plugin.isMobileHost();
        const [view, selectionDocID] = await Promise.all([
            createQuickCardView(plugin, false, selectionText),
            getBlockDocMap([blockID]).then(map => map.get(blockID)?.rootID ?? "").catch(() => ""),
        ]);
        let unbindVv: (() => void) | null = null;
        let beforeClose: (() => boolean | "keep") | null = null;
        const { close, dialog } = svelteDialog({
            title: plugin.i18n.quickCardTitle,
            component: view.Component,
            width: mobile ? "100vw" : "min(620px, 94vw)",
            height: mobile ? "100dvh" : "min(820px, calc(100vh - 48px))",
            onBeforeDismiss: () => beforeClose?.(),
            props: {
                ...view.props,
                activeDoc: await loadCurrentDoc().then(d => d ? { name: d.name, docId: d.docId ?? "" } : null).catch(() => null),
                onClose: () => close(),
                registerBeforeClose: (fn: (() => boolean | "keep") | null) => { beforeClose = fn; },
                onCreate: (markdown: string, deckID: string, deckName: string, q?: string, a?: string, docID?: string, options?: any) =>
                    createQuickCard(plugin, markdown, deckID, deckName, q, a, docID, {
                        ...options,
                        sourceBlockID: resolveSelectionSourceBlockID(blockID, selectionDocID, options),
                        sourceDocID: options?.sourceDocID,
                    }),
            },
            callback: () => {
                unbindVv?.();
                unbindVv = null;
            },
        });
        if (mobile) {
            dialog.element.classList.add("lv-mobile-sheet-dialog");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
            unbindVv = bindMobileVisualViewport(dialog.element);
        }
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.quickCardTitle, e);
    }
}

export async function openPluginOnboarding(plugin: any): Promise<void> {
    try {
        const Onboarding = await loadOnboarding();
        let closeOnboardingDialog = () => {};
        const { dialog } = svelteDialog({
            title: plugin.i18n.onboardingTitle,
            component: Onboarding,
            width: "min(560px, 94vw)",
            props: {
                i18n: plugin.i18n,
                applyPersona: async (id: "exam" | "notes" | "language") => {
                    const { PERSONA_PRESETS } = await loadHubServices();
                    const preset = PERSONA_PRESETS.find(p => p.id === id);
                    if (!preset) return;
                    plugin.settings = {
                        ...plugin.settings,
                        modules: { ...plugin.settings.modules, ...preset.modules },
                        ...preset.params,
                        persona: id,
                    };
                    await plugin.saveSettingsNow();
                },
                createSampleCards: (nbId: string) => createSampleCards(plugin, nbId),
                openHelp: () => { closeOnboardingDialog(); void openPluginHelpDoc(plugin); },
                openSampleDoc: (docId: string) => { closeOnboardingDialog(); plugin.openSiYuanTarget(docId); },
                openReview: () => { closeOnboardingDialog(); plugin.openTabOf(TAB_REVIEW); },
                onClose: () => plugin.markOnboarded(),
            },
        });
        closeOnboardingDialog = () => dialog.destroy();
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.onboardingTitle, e);
    }
}

export async function createSampleCards(plugin: any, nbId: string): Promise<string | null> {
    if (sampleBusyHosts.has(plugin)) return null;
    sampleBusyHosts.add(plugin);
    try {
        // 3.9 加密本准入：示例工作区要建文档 + 批量入组，加密本会半途失败留下半成品。
        const encrypted = await plugin.checkEncryptedNotebook?.(nbId);
        if (encrypted && !encrypted.ok) {
            throw new Error(plugin.encryptedNotebookBlockedText?.(encrypted)
                || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
        }
        const { createOnboardingSampleCards } = await loadHubServices();
        return await createOnboardingSampleCards(nbId, plugin.i18n, plugin?.flashcardV2?.state ?? null);
    } finally {
        sampleBusyHosts.delete(plugin);
    }
}

export async function openPluginSettingsDialog(plugin: any, onSaved?: () => void, initialSection?: "imports"): Promise<void> {
    try {
        const mobile = plugin.isMobileHost();
        const [SettingsPanel, hubSvc] = await Promise.all([
            loadSettingsPanel(),
            loadHubServices(),
            typeof plugin.ensureTier2Loaded === "function" ? plugin.ensureTier2Loaded().catch(() => {}) : Promise.resolve(),
        ]);

        let unbindVv: (() => void) | null = null;
        let beforeClose: (() => boolean | "keep") | null = null;
        const { close, dialog } = svelteDialog({
            title: plugin.i18n.settingsTitle,
            component: SettingsPanel,
            width: mobile ? "100vw" : "min(620px, 94vw)",
            height: mobile ? "100dvh" : "min(860px, calc(100vh - 48px))",
            onBeforeDismiss: () => beforeClose?.(),
            callback: () => {
                unbindVv?.();
                unbindVv = null;
            },
            props: {
                initialSection,
                ctx: {
                    i18n: plugin.i18n,
                    settings: plugin.settings,
                    close: () => close(),
                    registerBeforeClose: (fn: (() => boolean | "keep") | null) => {
                        beforeClose = fn;
                    },
                    // WO-11：复习引擎切换即时生效——只落这一个字段（不牵动其它未保存改动），
                    // 失败也不阻断：设置页保存时会再落一次。
                    onReviewEngineChange: (mode: "plugin" | "native") => {
                        try {
                            plugin.settings.reviewEngine = normalizeReviewEngine(mode);
                            if (typeof plugin.saveSettingsSoon === "function") plugin.saveSettingsSoon();
                            else void plugin.saveSettingsNow?.();
                        } catch {}
                    },
                    save: async (s: LvCardsSettings & { __clearSecrets?: Partial<Record<CardsSecretField, boolean>> }) => {
                        const previous = plugin.settings;
                        const clearFlags = s.__clearSecrets || {};
                        delete (s as any).__clearSecrets;

                        const secretUpdates: Partial<Record<(typeof CARDS_SECRET_SLOTS)[CardsSecretField], string>> = {};
                        const resolveNextSecret = (field: CardsSecretField): { key: string; configured: boolean } => {
                            const slot = CARDS_SECRET_SLOTS[field];
                            const typed = typeof s[field] === "string" ? s[field].trim() : "";
                            if (clearFlags[field]) {
                                secretUpdates[slot] = "";
                                return { key: "", configured: false };
                            }
                            if (typed) {
                                secretUpdates[slot] = typed;
                                return { key: typed, configured: true };
                            }
                            // topic#108：没输入新 Key 时只看真实槽位/明文，不再把上一次的 *Configured 抄一遍；
                            // 槽位空且无明文 = 未配置（用户会看到提示，而不是假「已绑定」）。
                            const existing = readCardsSecretSlot(plugin, slot) || (typeof previous?.[field] === "string" ? previous[field] : "");
                            return { key: existing, configured: Boolean(existing) };
                        };

                        const nextAiKey = resolveNextSecret("aiKey");
                        const nextFallbackKey = resolveNextSecret("aiFallbackKey");
                        const nextAnkiKey = resolveNextSecret("ankiClientKey");

                        let bindOk = false;
                        if (Object.keys(secretUpdates).length > 0) {
                            const bindRes = await bindCardsSecretSlots({ updates: secretUpdates, plugin });
                            if (!bindRes.ok && !bindRes.readOnlyFallback) {
                                throw new Error(`保存安全密钥失败：${bindRes.reason}`);
                            }
                            bindOk = bindRes.ok;
                        }

                        if (!plugin.secretSlotBound) plugin.secretSlotBound = {};
                        for (const field of ["aiKey", "aiFallbackKey", "ankiClientKey"] as const) {
                            if (clearFlags[field]) {
                                plugin.secretSlotBound[field] = false;
                            } else if (secretUpdates[CARDS_SECRET_SLOTS[field]]) {
                                plugin.secretSlotBound[field] = bindOk;
                            }
                        }

                        // 本次真正提交了槽位写入（输入新 Key 或清空）时，*Configured 只能由 setSecrets 结果决定：
                        // 读回校验失败 → false，明文保留在内存里走可重试路径，绝不假报已绑定。
                        const applySecretResult = (
                            field: CardsSecretField,
                            configuredField: "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured",
                            result: { key: string; configured: boolean },
                        ) => {
                            const submitted = Object.prototype.hasOwnProperty.call(secretUpdates, CARDS_SECRET_SLOTS[field]);
                            s[field] = result.key;
                            s[configuredField] = result.configured && (!submitted || bindOk);
                        };
                        applySecretResult("aiKey", "aiKeyConfigured", nextAiKey);
                        applySecretResult("aiFallbackKey", "aiFallbackKeyConfigured", nextFallbackKey);
                        applySecretResult("ankiClientKey", "ankiClientKeyConfigured", nextAnkiKey);

                        plugin.settings = s;
                        try {
                            await plugin.saveSettingsNow();
                        } catch (e) {
                            plugin.settings = previous;
                            plugin.setupBadgeTimer();
                            throw e;
                        }
                        plugin.showNotice(plugin.i18n.settingsSaved, 2000, "info");
                        onSaved?.();
                    },
                    resolveSecret: (field: CardsSecretField) => {
                        const slot = CARDS_SECRET_SLOTS[field];
                        return readCardsSecretSlot(plugin, slot) || String(plugin.settings?.[field] || "");
                    },
                    // topic#108：设置页初值以真实槽位为准；只有密钥表读不到时才让旧 flag 兜底
                    resolveSecretPresence: (field: CardsSecretField) => {
                        const configuredField = `${field}Configured` as "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured";
                        return resolveSecretPresence(plugin, field, plugin.settings?.[field], plugin.settings?.[configuredField]);
                    },
                    exportRevlog: () => { void loadHubServices().then(h => h.exportRevlogJson(plugin.revlog, todayDate())); },
                    clearRevlog: () => plugin.sessionService.clearRevlog(),
                    costLedger: {
                        export: () => { void loadHubServices().then(h => h.exportAiCostLedger(plugin.costLedger, todayDate())); },
                        clear: () => plugin.aiCardService.clearCostLedger(),
                        monthUsed: () => budgetState(plugin.costLedger, { enabled: false, monthlyTokenCap: 0 }).monthUsed,
                    },
                    backup: {
                        export: () => {
                            void Promise.all([
                                // WO-01 交接：分片态 revlog 落盘只有 {sharded:true}，手动备份必须先排空
                                // 待写队列、再把内存合并态覆盖进快照，否则导出的备份里复习明细是空的。
                                plugin.ensureTier2Loaded()
                                    .then(() => plugin.storageCoordinator?.flush?.())
                                    .then(() => plugin.readAllStores())
                                    .then((stores: Record<string, unknown>) => {
                                        const next: Record<string, unknown> = { ...(stores ?? {}) };
                                        const revlogKey = Object.keys(next).find(key => /revlog/i.test(key) && !/csv/i.test(key)) ?? REVLOG_DATA;
                                        next[revlogKey] = cloneStore(plugin.revlog);
                                        return next;
                                    }),
                                loadHubServices(),
                            ]).then(([stores, h]) => {
                                h.exportAllBackupBundle(stores as Record<string, unknown>, todayDate());
                            }).catch((e: any) => {
                                lvLog("error", `exportBackup failed: ${sanitizeLvUserError(e)}`);
                                plugin.showNotice(plugin.i18n.backupExportFail ?? tx(plugin.i18n, "c1254_cards_0279", "备份导出失败"), 3000, "error");
                            });
                        },
                        restore: (text: string) => plugin.sessionService.restoreBackupFromFile(text),
                    },
                    obLedger: {
                        load: async () => plugin.obLedger,
                        save: async (entries: unknown) => {
                            const previous = plugin.obLedger;
                            const next = normalizeObLedger(entries);
                            try {
                                await plugin.storageCoordinator.save(OB_LEDGER_DATA, next);
                                plugin.obLedger = next;
                            } catch (e) {
                                plugin.obLedger = previous;
                                throw e;
                            }
                        },
                    },
                    ankiLedger: {
                        load: async () => plugin.ankiLedger,
                        save: async (entries: unknown) => {
                            const previous = plugin.ankiLedger;
                            const next = normalizeLedger(entries);
                            try {
                                await plugin.storageCoordinator.save(ANKI_LEDGER_DATA, next);
                                plugin.ankiLedger = next;
                            } catch (e) {
                                plugin.ankiLedger = previous;
                                throw e;
                            }
                        },
                    },
                    rememberSourceFingerprint: (blockID: string, rootID?: string, markdown?: string) => plugin.rememberSourceFingerprint(blockID, rootID, markdown),
                    killswitch: {
                        snapshot: () => plugin.killSwitch,
                        stopCurrent: async () => {
                            const targets = plugin.aiProviderTargets();
                            await plugin.cancelPendingAiJobs();
                            return plugin.mutateKillSwitch((next: any) => {
                                for (const t of targets) disableTarget(next, t, Date.now());
                            });
                        },
                        resumeAll: async () => {
                            const targets = plugin.aiProviderTargets();
                            return plugin.mutateKillSwitch((next: any) => {
                                const toEnable = new Set<string>(targets);
                                for (const t of next.disabledTargets || []) {
                                    if (typeof t === "string" && (t.startsWith("provider:") || t.startsWith("model:"))) {
                                        toEnable.add(t);
                                    }
                                }
                                for (const t of toEnable) enableTarget(next, t, Date.now());
                            });
                        },
                        revoke: async () => {
                            await plugin.cancelPendingAiJobs();
                            return plugin.mutateKillSwitch((next: any) => revokeConsent(next, Date.now()));
                        },
                        grant: async () => {
                            return plugin.mutateKillSwitch((next: any) => grantConsent(next, Date.now()));
                        },
                    },
                    redetectV2: async () => {
                        const result = await detectFlashcardV2Result({ force: true, attempts: 3 });
                        if (result.transient) {
                            throw new Error("宿主仍在后台加载闪卡，请稍后重试");
                        }
                        const prevState = plugin.flashcardV2?.state ?? null;
                        plugin.flashcardV2 = result.status;
                        const state = plugin.flashcardV2 ? plugin.flashcardV2.state : "N/A (<3.9.0)";
                        if ((plugin.flashcardV2?.state ?? null) !== prevState) {
                            invalidateDueCache();
                            plugin.refreshDueBadge?.();
                        }
                        plugin.settings.gatewayState = state;
                        plugin.saveSettingsSoon();
                        try {
                            (plugin.eventBus as any).emit(LV_EVENTS.gatewayChanged, gatewayChangedEvent(state));
                        } catch {}
                        return state;
                    },
                    getV2Status: () => plugin.flashcardV2 ? plugin.flashcardV2.state : "N/A (<3.9.0)",
                    getSuspendedCount: () => plugin.suspendToday.cardIDs.length,
                    restoreAllSuspended: async () => {
                        const ids = [...plugin.suspendToday.cardIDs];
                        if (ids.length === 0) return;
                        try {
                            await plugin.suspendTodayMutations.unsuspend(ids);
                            plugin.showNotice(plugin.i18n.settingsSaved, 2000, "info");
                        } catch {
                            plugin.toastStorageFail();
                        }
                    },
                    testAnkiClient: async (url?: string, key?: string) => {
                        const effectiveKey = key || readCardsSecretSlot(plugin, CARDS_SECRET_SLOTS.ankiClientKey) || plugin.settings.ankiClientKey;
                        const { probeAnkiConnection } = await loadHubServices();
                        return probeAnkiConnection(url ?? plugin.settings.ankiClientUrl, effectiveKey, plugin.i18n);
                    },
                    storageStats: () => hubSvc.computeStorageStats({
                        settingsVersion: plugin.settings.version,
                        revlogCount: plugin.revlog.entries.length,
                        suspendTodayCount: plugin.suspendToday.cardIDs.length,
                        examPlansCount: plugin.examPlans.plans.length,
                        aiBatchesCount: plugin.aiBatches.batches.length,
                        aiJobsCount: plugin.aiJobs.jobs.length,
                        knowledgeObjectsCount: plugin.knowledgeObjects.objects.length,
                        relationsCount: plugin.cardRelations.relations.length,
                        errorTagsCount: plugin.errorTags.tags.length,
                        inboxCount: plugin.inbox.items.length,
                        learningGoalsCount: plugin.learningGoals.goals.length,
                        entryContextsCount: plugin.entryContexts.contexts.length,
                        contentLifecyclesCount: plugin.contentLifecycles.lifecycles.length,
                        killSwitchDisabledCount: plugin.killSwitch.disabledTargets.length,
                        killSwitchQuarantinedCount: plugin.killSwitch.quarantinedJobs.length,
                        storageLastWrite: plugin.storageLastWrite,
                    }),
                    generateExamReport: (plan: ExamPlan) => writeExamReportDoc(plugin, plan),
                    exportSettings: () => {
                        // 导出只写「槽位确认存在」的绑定状态；未提供证据的旧 flag 不再随文件旅行
                        const boundFields = readSecretSlotBoundFields(plugin);
                        void loadHubServices().then(h => h.exportSettingsJson(stripSecretsForStorage(plugin.settings, { boundFields }), todayDate()));
                    },
                    getNotebooks: async () => {
                        try {
                            return await getNotebooks();
                        } catch {
                            return [];
                        }
                    },
                    importSettings: async (fileText: string) => {
                        let parsed: unknown;
                        try {
                            parsed = JSON.parse(fileText);
                        } catch {
                            throw new Error(plugin.i18n.settingsBadJson || "设置文件不是合法的 JSON 格式");
                        }
                        const previous = plugin.settings;
                        const next = normalizeSettings(parsed as any);
                        plugin.settings = next;
                        try {
                            await plugin.saveSettingsNow();
                        } catch (e) {
                            plugin.settings = previous;
                            plugin.setupBadgeTimer();
                            throw e;
                        }
                    },
                    exportRevlogCsv: () => { void loadHubServices().then(h => h.exportRevlogToCsv(plugin.revlog, todayDate())); },
                    openDynamicBoardDoc: () => openOrCreateDynamicBoardDoc(plugin),
                    openOnboarding: () => { close(); void plugin.openOnboarding(); },
                    presentationPrivacy: plugin.presentationPrivacyController ? {
                        isEnabled: () => plugin.presentationPrivacyController.getState().enabled,
                        toggle: () => plugin.togglePresentationPrivacy(),
                    } : undefined,
                    importRevlogCsv: async (fileText: string) => {
                        const { parseRevlogCsv } = await loadHubServices();
                        const imported = parseRevlogCsv(fileText);
                        const previous = plugin.revlog;
                        const next = normalizeRevlog(cloneStore(previous));
                        const result = mergeRevlog(next, imported);
                        const version = ++plugin.revlogMutationVersion;
                        plugin.revlog = next;
                        plugin.refreshDueBadge();
                        await plugin.storageCoordinator.save(REVLOG_DATA, cloneStore(next)).then(() => {
                            if (version === plugin.revlogMutationVersion) plugin.persistedRevlogSnapshot = cloneStore(next);
                        }).catch((error: any) => {
                            if (version === plugin.revlogMutationVersion) {
                                plugin.revlog = cloneStore(plugin.persistedRevlogSnapshot ?? previous);
                                plugin.refreshDueBadge();
                            }
                            throw error;
                        });
                        return result;
                    },
                    importRevlogMerge: async (fileText: string, onFork?: "skip" | "preferImport") => {
                        let imported: unknown;
                        try {
                            imported = JSON.parse(fileText);
                        } catch {
                            throw new Error("导入数据格式无效，不是合法的 JSON 文件");
                        }
                        const previous = plugin.revlog;
                        const next = normalizeRevlog(cloneStore(previous));
                        const result = mergeRevlog(next, imported, { onFork });
                        const version = ++plugin.revlogMutationVersion;
                        plugin.revlog = next;
                        plugin.refreshDueBadge();
                        await plugin.storageCoordinator.save(REVLOG_DATA, cloneStore(next)).then(() => {
                            if (version === plugin.revlogMutationVersion) plugin.persistedRevlogSnapshot = cloneStore(next);
                        }).catch((error: any) => {
                            if (version === plugin.revlogMutationVersion) {
                                plugin.revlog = cloneStore(plugin.persistedRevlogSnapshot ?? previous);
                                plugin.refreshDueBadge();
                            }
                            throw error;
                        });
                        return result;
                    },
                },
            },
        });
        dialog.element.classList.add("lv-dialog--settings");
        if (mobile) {
            dialog.element.classList.add("lv-mobile-sheet-dialog");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
            unbindVv = bindMobileVisualViewport(dialog.element);
        }
        const ensureSettingsFocused = () => {
            if (!dialog.element.isConnected) return;
            const openDialogs = document.querySelectorAll(".b3-dialog--open");
            if (openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== dialog.element && !safeNodeContains(dialog.element, openDialogs[openDialogs.length - 1])) {
                return;
            }
            if (safeNodeContains(dialog.element, document.activeElement)) return;
            const target = (dialog.element.querySelector(
                ".lv-settings input:not([disabled]):not([type='hidden']), .lv-settings button:not([disabled]), .b3-dialog__close, button:not([disabled]), [tabindex]:not([tabindex='-1'])",
            ) as HTMLElement | null) ?? dialog.element;
            if (target === dialog.element && dialog.element.tabIndex < 0) {
                dialog.element.tabIndex = -1;
            }
            try { target.focus({ preventScroll: true }); } catch {}
        };
        ensureSettingsFocused();
        if (typeof queueMicrotask === "function") queueMicrotask(ensureSettingsFocused);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(ensureSettingsFocused);
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.settingsTitle, e);
    }
}

export async function loadCurrentDoc(plugin?: any): Promise<{ name: string; content: string; docId?: string } | null> {
    const editors: any[] = (getAllEditor() as any) ?? [];
    if (editors.length === 0) return null;
    const active = editors.find(e => e?.headElement?.classList?.contains("item--focus")) ?? editors[editors.length - 1];
    const rootID: string = active?.protyle?.block?.rootID ?? "";
    if (!rootID) return null;
    // 3.9 加密本准入（WO-03 交接）：加密本的正文读不出来，硬送去 AI 制卡只会得到空卡或报错。
    // 预检本身失败（读笔记本列表/块归属出错）时放行，交给内核最终校验，不能因此阻塞正常读文档。
    let encryptedDoc: { ok: boolean } | null = null;
    try {
        encryptedDoc = await plugin?.checkEncryptedBlocks?.([rootID]) ?? null;
    } catch {
        encryptedDoc = null;
    }
    if (encryptedDoc && !encryptedDoc.ok) {
        throw new Error(plugin.encryptedNotebookBlockedText?.(encryptedDoc)
            || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    }
    const md = await exportMdContent(rootID);
    return { name: md.hPath, content: md.content, docId: rootID };
}

export async function loadNotebookMaterial(nbId: string, plugin?: any): Promise<string> {
    // 3.9 加密本准入：整本素材读取会跨接口读块索引与资源，加密本一律前置拦截。
    // 预检失败放行（内核最终校验兜底），不能让一次读失败把 AI 向导整条素材通道打死。
    let encryptedNb: { ok: boolean } | null = null;
    try {
        encryptedNb = await plugin?.checkEncryptedNotebook?.(nbId) ?? null;
    } catch {
        encryptedNb = null;
    }
    if (encryptedNb && !encryptedNb.ok) {
        throw new Error(plugin.encryptedNotebookBlockedText?.(encryptedNb)
            || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    }
    const { queryNotebookMaterialText } = await loadHubServices();
    return queryNotebookMaterialText(nbId, (sql) => sqlQuery(sql));
}

export async function createAIWizardView(
    plugin: any,
    initialSource = "",
    onCreated?: () => void,
    initialSources: { label: string; content: string; docId?: string; nbId?: string; inboxId?: string }[] = [],
    onImportComplete?: (ids: string[]) => void,
    recoveryJobId?: string,
    embedded = false,
) {
    const [view, hubSvc] = await Promise.all([
        (embedded
            ? loadAIWizardEmbedded()
            : loadAIWizard().then(Component => ({ Component }))),
        loadHubServices(),
    ]) as [{ Component: any; mount?: (comp: any, target: HTMLElement, props: Record<string, any>) => { destroy(): void } }, Awaited<ReturnType<typeof loadHubServices>>];
    const Component = view.Component;
    const recoveryJob = recoveryJobId ? await plugin.aiCardService.getReviewableAIJob(recoveryJobId) : null;
    if (recoveryJobId && !recoveryJob) {
        throw new Error((plugin.i18n as any).recoveryCenter?.aiReviewUnavailable ?? "This AI review can no longer be restored safely.");
    }
    // WO-03 交接：AI 资格判定收敛到单一事实源（本机端点免 Key、3.9 多 Provider 路由链）。
    // topic#108：Key 存在性以真实槽位/明文为准，旧 flag 只在密钥表不可读时兜底。
    // topic#136：custom 缺配置且思源内置 AI 可用时，有效模式自动回退 siyuan（不改写 settings.aiMode）。
    const resolveAiPresenceNow = () => resolveSecretPresence(plugin, "aiKey", plugin.settings?.aiKey, plugin.settings?.aiKeyConfigured);
    const resolveAiEligibilityNow = () => {
        const presence = resolveAiPresenceNow();
        return resolveCardsAiEligibility(
            {
                aiMode: plugin.settings?.aiMode,
                aiEndpoint: plugin.settings?.aiEndpoint,
                aiKey: presence.value,
            },
            { hasKey: presence.hasKey, hasSiyuanKey: hasSiyuanAiApiKey() },
        );
    };
    const aiEligibility = resolveAiEligibilityNow();
    const aiConfigured = aiEligibility.configured;
    const aiKeyMissing = plugin.settings?.aiMode === "custom"
        && aiEligibility.reason === "key-missing";
    return {
        Component,
        ...(view.mount ? { mount: view.mount } : {}),
        props: {
            i18n: plugin.i18n,
            aiConfigured,
            aiMode: plugin.settings?.aiMode,
            aiEffectiveMode: aiEligibility.effectiveMode,
            aiAutoFallback: aiEligibility.autoFallback === true,
            aiFallbackReason: aiEligibility.fallbackReason ?? "",
            aiKeyMissing,
            // 显式用户动作：切到内置 AI 并立即保存；不静默改选择，也不代替用户确认外发
            switchToSiyuanAi: async () => {
                const previousMode = plugin.settings.aiMode;
                plugin.settings.aiMode = "siyuan";
                try {
                    await plugin.saveSettingsNow();
                    return true;
                } catch (e) {
                    plugin.settings.aiMode = previousMode;
                    throw e;
                }
            },
            getV2State: () => plugin.flashcardV2?.state ?? null,
            deckParentMap: plugin.settings?.deckParentMap,
            deckOrderMap: plugin.settings?.deckOrderMap,
            openSettings: () => { void plugin.openSettingsDialog(); },
            initialSource,
            initialSources,
            describeRoute: () => {
                const eligibilityNow = resolveAiEligibilityNow();
                return describeCardsAiRoute(
                    {
                        aiMode: plugin.settings?.aiMode,
                        aiEndpoint: plugin.settings?.aiEndpoint,
                        aiModel: plugin.settings?.aiModel,
                    },
                    {
                        effectiveMode: eligibilityNow.effectiveMode,
                        hasKey: resolveAiPresenceNow().hasKey,
                        hasSiyuanKey: hasSiyuanAiApiKey(),
                    },
                );
            },
            onImportComplete: onImportComplete ?? onCreated,
            recoveryJob,
            loadCurrentDoc: () => loadCurrentDoc(plugin),
            loadNotebookMaterial: (nbId: string) => loadNotebookMaterial(nbId, plugin),
            // 3.9 加密本准入（WO-03 交接）：加密本素材读不出、卡也写不进，直接在向导里隐藏。
            loadNotebooks: async () => {
                const list = await getNotebooks();
                return list.filter((nb: any) => !(plugin.encryptedNotebooks?.isEncryptedNotebookID?.(nb.id)));
            },
            openDocById: (docId: string) => { plugin.openSiYuanTarget(docId); },
            generate: (source: string, cfg: any, opts: any) => plugin.aiCardService.generate(source, cfg, opts),
            onCreate: async (cards: any, deckID: string, deckName: string, jobId: string, sourceMeta?: any) => {
                // AI 批量制卡：createAICards 内部在批次结束时派发 cards-created（带真实 blockIDs）。
                // 用一次性监听捕获，不改变 card-service 的返回契约（它返回 void）。
                const captured: string[] = [];
                const bus: any = plugin?.eventBus;
                const onCardsCreated = (payload: any) => {
                    // SiYuan EventBus 监听器收到的是 CustomEvent，载荷在 detail；兼容直接传对象的实现。
                    const blockIDs = payload?.detail?.blockIDs ?? payload?.blockIDs;
                    if (Array.isArray(blockIDs)) {
                        for (const id of blockIDs) {
                            const blockID = String(id ?? "").trim();
                            if (blockID && !captured.includes(blockID)) captured.push(blockID);
                        }
                    }
                };
                try { bus?.on?.(LV_EVENTS.cardsCreated, onCardsCreated); } catch {}
                try {
                    const r = await plugin.aiCardService.createAICards(cards, deckID, deckName, jobId, sourceMeta);
                    // AI 落盘块由插件新建，撤销允许连块删除；已存在的续跑块也仍由本插件文档所有。
                    if (captured.length > 0) {
                        showCardReceipt(plugin, {
                            blockID: captured[0],
                            blockIDs: captured,
                            deckID,
                            deleteBlockOnUndo: true,
                        });
                    }
                    if (onCreated) {
                        try { onCreated(); } catch {}
                    }
                    return r;
                } finally {
                    try { bus?.off?.(LV_EVENTS.cardsCreated, onCardsCreated); } catch {}
                }
            },
            // 自动卡型入库（ai-wizard 内置 commitTypedCards）：同样给出统一回执；原地已有块一律 false。
            onCardsCreated: (blockIDs: string[], deckID: string) => {
                const ids = [...new Set((blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
                if (ids.length === 0) return;
                showCardReceipt(plugin, { blockID: ids[0], blockIDs: ids, deckID, deleteBlockOnUndo: true });
            },
            getUnfinishedJob: () => plugin.aiCardService.getUnfinishedAIJob(),
            isSourceDenied: (kind: any, id: string) => plugin.aiCardService.isSourceDenied(kind, id),
            onDenySource: (kind: any, id: string) => { plugin.aiCardService.onDenySource(kind, id); },
            sensitiveTerms: plugin.settings.aiSensitiveTerms,
            modelTrustKnown: () => {
                // 有效模式为 siyuan（含自动回退）时不校验 custom 模型是否登记
                const eligibilityNow = resolveAiEligibilityNow();
                return eligibilityNow.effectiveMode === "siyuan" || isSelectableModel(plugin.settings.aiModel);
            },
            previewBudget: (source: string, cfg: any) => {
                // 预算预览与 generate 同口径：回退时按 siyuan、不拿 custom 模型名计价
                const eligibilityNow = resolveAiEligibilityNow();
                return hubSvc.buildBudgetPreview({
                    source,
                    cfg,
                    promptTemplate: plugin.settings.aiPromptTemplate,
                    aiMode: eligibilityNow.effectiveMode,
                    aiModel: eligibilityNow.effectiveMode === "custom" ? plugin.settings.aiModel : "",
                    i18n: plugin.i18n,
                });
            },
            onClose: noop,
        },
    };
}

export async function openPluginAIWizard(plugin: any, initialSource = "", onCreated?: () => void): Promise<void> {
    try {
        const mobile = plugin.isMobileHost();
        const view = await createAIWizardView(plugin, initialSource, onCreated);
        let unbindVv: (() => void) | null = null;
        let closeWizardDialog = () => {};
        const baseOpenDocById = view.props.openDocById;
        view.props.openDocById = (docId: string) => {
            closeWizardDialog();
            baseOpenDocById?.(docId);
        };
        view.props.openSettings = () => {
            closeWizardDialog();
            void plugin.openSettingsDialog();
        };
        const { dialog } = svelteDialog({
            title: plugin.i18n.aiWizardTitle,
            component: view.Component,
            width: mobile ? "100vw" : "min(860px, 94vw)",
            height: mobile ? "100dvh" : undefined,
            props: view.props,
            callback: () => {
                unbindVv?.();
                unbindVv = null;
            },
        });
        closeWizardDialog = () => dialog.destroy();
        if (mobile) {
            dialog.element.classList.add("lv-mobile-sheet-dialog");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-mobile-sheet-dialog");
            unbindVv = bindMobileVisualViewport(dialog.element);
        }
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.aiWizardTitle, e);
    }
}

export async function openPluginMarkerCards(plugin: any): Promise<void> {
    if (!plugin.settings.markerEnabled) {
        plugin.showNotice(plugin.i18n.markerDisabled, 2500, "info");
        return;
    }
    const editors: any[] = (getAllEditor() as any) ?? [];
    const active = editors.find((e: any) => e?.protyle?.element?.classList?.contains("protyle--focus")) ||
        editors[editors.length - 1];
    const rootID: string = active?.protyle?.block?.rootID ?? "";
    if (!rootID) {
        plugin.showNotice(plugin.i18n.markerNoDoc, 2500, "error");
        return;
    }
    plugin.openDeckPicker([], {
        title: plugin.i18n.markerPickDeck ?? "选择制卡卡组",
        // 这里只是「先选卡组」，卡还没建出来：不能再跑一遍块门禁（空 ID 列表会拼出
        // `WHERE id IN ()` 的 SQL 错误），入组统一在下面 onCreate 里对真实块执行。
        skipAdd: true,
        onPicked: async (deckID: string) => {
            // 3.9 加密本准入：源文档在加密本里时，扫描与回写属性都会被内核拒绝。
            try {
                const encrypted = await plugin.checkEncryptedBlocks?.([rootID]);
                if (encrypted && !encrypted.ok) {
                    const reason = plugin.encryptedNotebookBlockedText?.(encrypted)
                        || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。";
                    plugin.showNotice(reason, 3400, "error");
                    return;
                }
            } catch {
                // 预检失败交给内核最终校验
            }
            const safe = rootID.replace(/'/g, "''");
            const [rows, { extractMarkerCardItems }] = await Promise.all([
                sqlQuery(`SELECT id, markdown FROM blocks WHERE root_id='${safe}' AND type IN ('p','h','i','b') ORDER BY sort, id LIMIT 2000`),
                loadHubServices(),
            ]);
            const { items } = extractMarkerCardItems(rows);
            if (items.length === 0) {
                plugin.showNotice(plugin.i18n.markerNone, 2500, "info");
                return;
            }
            const MarkerCards = await loadMarkerCards();
            let markerDialog: { close: () => void } | null = null;
            markerDialog = svelteDialog({
                title: plugin.i18n.markerTitle,
                component: MarkerCards,
                width: "min(680px, 92vw)",
                props: {
                    i18n: plugin.i18n,
                    items,
                    // 组件成功后要自关弹窗；不传会在面板里抛 "t.onClose is not a function"
                    onClose: () => markerDialog?.close(),
                    onCreate: async (picked: any[]) => {
                        const nb = await plugin.targetNotebook();
                        if (!nb) throw new Error(plugin.i18n.onboardingNoNotebook);
                        // 3.9 加密本准入：卡片落点是加密本时，属性/卡组/资源都会写不进去。
                        const encryptedReason = await encryptedNotebookReason(plugin, nb.id);
                        if (encryptedReason) throw new Error(encryptedReason);
                        const today = localDate(Date.now());
                        const docID = await createDocWithMd(nb.id, `小驴闪卡/标记制卡/${today}`, "");
                        if (!docID) throw new Error(plugin.i18n.quickCardFail);
                        const qaIds: string[] = [];
                        /** WO-12：双向双卡的派生块（失败时只回滚这些，整块卡是用户原文，永不删） */
                        const dualIds: string[] = [];
                        const appendedIDs: string[] = [];
                        const appendDerived = async (markdown: string, label: string): Promise<string> => {
                            const text = String(markdown ?? "");
                            // 空块会在派生文档里留「有块无卡」的垃圾，也会把整批入组门禁带崩，必须提前拦住
                            if (!text.trim()) throw new Error(`${label}派生块内容为空，已中止（不写空块）`);
                            let ids = await appendBlock("markdown", text, docID);
                            if (!ids?.length) {
                                // 3.9 同一文档连发 append 偶发空返回：先 flush 事务再重试一次，仍失败就抛错
                                try { await flushTransaction(); } catch { /* flush 旁路 */ }
                                ids = await appendBlock("markdown", text, docID);
                            }
                            const blockID = String(ids?.[0] ?? "").trim();
                            if (!blockID) throw new Error(`${label}落块失败：内核没有返回块 ID（已中止，先回滚本次已写块）`);
                            appendedIDs.push(blockID);
                            // 6807 实测：同一文档连发 append 时，若上一笔事务未落盘，新的块会拿到相同 sort，
                            // 表现就是「反向块丢失 + 多一个空段落」。每写一块就 flush，保证下一块拿到正确 sort。
                            try { await flushTransaction(); } catch { /* flush 旁路 */ }
                            return blockID;
                        };
                        try {
                            await plugin.hostBridge.withDocLock(docID, async () => {
                                for (const it of picked.filter((p: any) => p.kind === "qa")) {
                                    // WO-12：`:::` / `??` 是双向语法，一次制卡要落「正反两块」，
                                    // 每块各自建源、各自排期（正块只遮蔽背面，反块只遮蔽正面，互不串答案）。
                                    const dual = it.reversed
                                        ? buildDualMarkerBlocks(it.front, it.back, it.dualFormat === "double-question" ? "double-question" : "triple-colon")
                                        : null;
                                    if (dual) {
                                        const pair: string[] = [];
                                        for (let index = 0; index < dual.blocks.length; index += 1) {
                                            // 双卡块必须是「一整段纯文本 + ==答案==」：一旦套 {{{row}}} 超级块
                                            // 包装，内核会按 superblock/quick 模板渲染，正面能否遮住 == 答案取决于
                                            // 模板而不是 cloze 语义（真机上可能正面泄题）。来源改用块属性留痕。
                                            const blockID = await appendDerived(
                                                dual.blocks[index],
                                                `${index === 0 ? "正向卡" : "反向卡"}(源块 ${it.blockID})`,
                                            );
                                            pair.push(blockID);
                                            await setBlockAttrs(blockID, {
                                                "custom-lv-source-doc": rootID,
                                                "custom-lv-source-block": it.blockID,
                                                "custom-lv-dual-card": "true",
                                                "custom-lv-dual-variant": dual.variantKeys[index],
                                            }).catch(() => {});
                                        }
                                        qaIds.push(...pair);
                                        dualIds.push(...pair);
                                        continue;
                                    }
                                    const rawQa = serializeQaCard(it.front, it.back);
                                    const cardMarkdown = attachCardSourceBacklink(rawQa, it.blockID, "原笔记");
                                    const blockID = await appendDerived(cardMarkdown, `问答卡(源块 ${it.blockID})`);
                                    qaIds.push(blockID);
                                    await setBlockAttrs(blockID, { "custom-lv-source-doc": rootID }).catch(() => {});
                                }
                            });
                        } catch (error) {
                            // 落块阶段的半成品必须清掉，绝不能留「一块没卡」的孤儿
                            for (const id of appendedIDs.splice(0)) await deleteBlock(id).catch(() => {});
                            throw error;
                        }
                        const wholeIds = picked.filter((p: any) => p.kind === "whole").map((p: any) => p.blockID);
                        const enroll = (blockIDs: string[]) => enrollCardsDualTrack({
                            v2State: plugin?.flashcardV2?.state ?? null,
                            deckID,
                            blockIDs,
                            // `？`/`?` 结尾整块卡天然没有 ==挖空==，必须与卡组选择器同口径放行
                            allowLegacyFormat: true,
                            legacyAddFn: addRiffCards,
                        });
                        try {
                            if (dualIds.length > 0) {
                                await enroll(dualIds);
                                // 回读校验：有块无卡等于骗用户，必须报错并回滚
                                const blockSet = await fetchV2CardBlockIDs(dualIds).catch(() => null);
                                if (blockSet) {
                                    const missing = dualIds.filter((id) => !blockSet.has(id));
                                    if (missing.length > 0) {
                                        throw new Error(`双向双卡建卡失败：${missing.join("、")} 没有生成卡片`);
                                    }
                                }
                            }
                            const otherIds = [...qaIds.filter((id) => !dualIds.includes(id)), ...wholeIds];
                            if (otherIds.length > 0) await enroll(otherIds);
                        } catch (error) {
                            for (const id of appendedIDs.splice(0)) await deleteBlock(id).catch(() => {});
                            const detail = sanitizeLvUserError(error);
                            const scope = dualIds.length > 0 ? `双向双卡${dualIds.length}块` : `块${qaIds.length}个`;
                            throw new Error(`标记制卡入组失败（decks=${deckID}，${scope}）：${detail}`);
                        }
                        const allCardIds = [...qaIds, ...wholeIds];
                        if (allCardIds.length > 0) {
                            await Promise.all(allCardIds.map((id) => plugin.rememberSourceFingerprint(id, docID)));
                            plugin.showNotice(plugin.i18n.deckAdded.replace("${n}", String(allCardIds.length)), 2000, "info");
                        }
                    },
                },
            });
        },
    });
}

export async function openPluginChallenge(plugin: any): Promise<void> {
    try {
        const ChallengeMode = await loadChallengeMode();
        svelteDialog(buildChallengeDialogArgs(plugin.i18n, ChallengeMode, () => plugin.flashcardV2?.state ?? null));
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.challengeModeTitle ?? "限时挑战", e);
    }
}

export async function openPluginPairing(plugin: any): Promise<void> {
    try {
        const PairingGame = await loadPairingGame();
        svelteDialog(buildPairingDialogArgs(
            plugin.i18n,
            PairingGame,
            () => plugin.flashcardV2?.state ?? null,
            plugin.settings?.deckParentMap,
            plugin.settings?.deckOrderMap,
        ));
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.pairingTitle ?? "配对挑战", e);
    }
}

export async function openPluginRepairDrill(plugin: any): Promise<void> {
    try {
        const Drill = await loadRepairDrill();
        svelteDialog(buildRepairDrillDialogArgs(plugin.i18n, Drill));
    } catch (e) {
        reportDialogOpenFailure(plugin, plugin.i18n.repairDrillTitle ?? "修卡演练", e);
    }
}

/** 使用帮助文档的人可读路径：创建时**不带**前导 `/`，查找时补前导 `/`（`getIDsByHPath` 口径） */
const HELP_DOC_HPATH = "小驴闪卡/使用帮助";

/**
 * A4（发版前 P1）帮助文档幂等：`openPluginHelpDoc` 以前无条件 `createDocWithMd`，每点一次就多一篇
 * 《使用帮助》（同名文档 SIYUAN 允许并存），用户文档树里堆一串副本。
 * 现在先按 hpath 查已有文档，命中就直接打开；同一插件的并发展开也去重成一次建库，
 * 连点两次只建 1 篇。建完拿不到 ID 时再查一次，避免「点了没反应」。
 */
const helpDocInflight = new WeakMap<object, Promise<string | null>>();

const HELP_DOC_ALIASES = ["05-小驴闪卡", "05-小驴闪卡 · 记忆与复习", "06-小驴闪卡 (siyuan-lv-cards)"];

function helpDocCandidatePaths(): string[] {
    const paths = [`/${HELP_DOC_HPATH}`];
    for (const alias of HELP_DOC_ALIASES) {
        paths.push(`/${HELP_DOC_HPATH.replace(/^小驴闪卡\//, `${alias}/`)}`);
    }
    return paths;
}

async function ensureHelpDocID(notebookID: string): Promise<string | null> {
    const { findDocIDByHPath } = await import("@/api/siyuan");
    // createDocWithMd 会被生态别名目录重定向到 /05-小驴闪卡/...；查重必须覆盖同一组别名，
    // 否则别名工作区每点一次帮助仍新建一篇重名文档（A4 幂等回归）。
    for (const path of helpDocCandidatePaths()) {
        const existing = await findDocIDByHPath(notebookID, path);
        if (existing) return existing;
    }
    const { helpMarkdown } = await loadHubServices();
    const lang = (window as any).siyuan?.languages?.lang ?? "zh_CN";
    const created = await createDocWithMd(notebookID, HELP_DOC_HPATH, helpMarkdown(lang));
    if (created) return created;
    for (const path of helpDocCandidatePaths()) {
        const found = await findDocIDByHPath(notebookID, path);
        if (found) return found;
    }
    return null;
}

export async function openPluginHelpDoc(plugin: any): Promise<void> {
    try {
        const nb = await plugin.targetNotebook();
        if (!nb) {
            plugin.showNotice(plugin.i18n.onboardingNoNotebook, 2500, "error");
            return;
        }
        const encryptedReason = await encryptedNotebookReason(plugin, nb.id);
        if (encryptedReason) {
            plugin.showNotice(encryptedReason, 3400, "error");
            return;
        }
        let pending = helpDocInflight.get(plugin);
        if (!pending) {
            pending = ensureHelpDocID(nb.id).finally(() => {
                helpDocInflight.delete(plugin);
            });
            helpDocInflight.set(plugin, pending);
        }
        const docID = await pending;
        if (!docID) {
            plugin.showNotice(plugin.i18n.quickCardFail, 2500, "error");
            return;
        }
        plugin.openSiYuanTarget(docID);
    } catch (e: any) {
        plugin.showNotice(sanitizeLvUserError(e), 3000, "error");
    }
}

export async function createSampleWorkspace(plugin: any): Promise<void> {
    if (sampleWsBusyHosts.has(plugin)) return;
    sampleWsBusyHosts.add(plugin);
    try {
        const nb = await plugin.targetNotebook();
        if (!nb) {
            plugin.showNotice(plugin.i18n.onboardingNoNotebook, 2500, "error");
            return;
        }
        // 3.9 加密本准入：示例工作区要建文档 + 批量入组，加密本会半途失败留下半成品。
        const encryptedReason = await encryptedNotebookReason(plugin, nb.id);
        if (encryptedReason) {
            plugin.showNotice(encryptedReason, 3400, "error");
            return;
        }
        const { createFullSampleWorkspace } = await loadHubServices();
        const res = await createFullSampleWorkspace(nb.id, plugin.i18n, plugin?.flashcardV2?.state ?? null);
        const msg = res.alreadyExisted
            ? ((plugin.i18n as any).sampleExists ?? plugin.i18n.sampleDone.replace("${n}", "0"))
            : plugin.i18n.sampleDone.replace("${n}", res.createdCount);
        plugin.showNotice(msg, 2500, "info");
        plugin.openSiYuanTarget(res.docID);
    } catch (e: any) {
        plugin.showNotice(sanitizeLvUserError(e), 3000, "error");
    } finally {
        sampleWsBusyHosts.delete(plugin);
    }
}

export async function openOrCreateDynamicBoardDoc(plugin: any): Promise<string> {
    const nb = await plugin.targetNotebook();
    if (!nb) {
        plugin.showNotice(plugin.i18n.onboardingNoNotebook, 2500, "error");
        throw new Error(plugin.i18n.onboardingNoNotebook);
    }
    const { DYNAMIC_BOARD_DOC_PATH, buildDynamicBoardMarkdown } = await loadHubServices();
    const docPath = DYNAMIC_BOARD_DOC_PATH;
    const { findDocIDByHPath } = await import("@/api/siyuan");
    let docID = await findDocIDByHPath(nb.id, docPath);
    if (!docID) {
        const md = buildDynamicBoardMarkdown();
        docID = await createDocWithMd(nb.id, docPath, md);
    }
    if (!docID) {
        plugin.showNotice(plugin.i18n.quickCardFail, 2500, "error");
        throw new Error(plugin.i18n.quickCardFail);
    }
    plugin.openSiYuanTarget(docID);
    plugin.showNotice((plugin.i18n as any).dynamicBoardOpened ?? tx(plugin.i18n, "c1254_cards_0280", "已打开《闪卡动态看板与错题本》"), 2500, "info");
    return docID;
}

export async function buildExamReportMarkdown(plugin: any, plan: ExamPlan): Promise<string> {
    const { renderExamReportMarkdown, queryNotebookBlockIDs } = await loadHubServices();
    let inScope: ((e: { deckID?: string; blockID?: string }) => boolean) | undefined;
    if (plan.scopeKind === "deck") {
        inScope = e => e.deckID === plan.scopeId;
    } else if (plan.scopeKind === "notebook" && plan.scopeId) {
        const window = plugin.revlog.entries.filter((e: any) => e.rating > 0);
        const ids = await queryNotebookBlockIDs(plan.scopeId, [...new Set(window.map((e: any) => e.blockID).filter(Boolean))] as string[], (sql) => sqlQuery(sql));
        inScope = e => ids.has(e.blockID ?? "");
    }
    return renderExamReportMarkdown({
        plan,
        entries: plugin.revlog.entries,
        inScopeFilter: inScope,
    });
}

export async function generateExamReport(plugin: any, plan: ExamPlan): Promise<void> {
    const md = await buildExamReportMarkdown(plugin, plan);
    if (await safeCopyText(md, typeof document !== "undefined" ? document : null)) {
        plugin.showNotice(plugin.i18n.examReportCopied, 2500, "info");
    } else {
        plugin.showNotice(plugin.i18n.diagFail, 3000, "error");
    }
}

export async function writeExamReportDoc(plugin: any, plan: ExamPlan): Promise<void> {
    const nb = await plugin.targetNotebook();
    if (!nb) {
        plugin.showNotice(plugin.i18n.onboardingNoNotebook, 2500, "error");
        throw new Error(plugin.i18n.onboardingNoNotebook);
    }
    const md = await buildExamReportMarkdown(plugin, plan);
    const date = todayDate();
    const docID = await createDocWithMd(nb.id, `/小驴闪卡/考试复盘/${plan.name}-${date}`, md);
    if (!docID) throw new Error(plugin.i18n.quickCardFail);
    plugin.showNotice(plugin.i18n.examReportWritten, 2000, "info");
    plugin.openSiYuanTarget(docID);
}

export async function writeReportDoc(plugin: any, md: string): Promise<void> {
    const nb = await plugin.targetNotebook();
    if (!nb) {
        throw new Error(plugin.i18n.onboardingNoNotebook);
    }
    const docID = await createDocWithMd(nb.id, `小驴闪卡/学习报告/${todayDate()}`, md);
    if (!docID) {
        throw new Error(plugin.i18n.quickCardFail);
    }
    plugin.showNotice((plugin.i18n as any).dashboard?.reportWritten ?? docID, 2500, "info");
    plugin.openSiYuanTarget(docID);
}

export async function copyDiagnostics(plugin: any): Promise<void> {
    try {
        const text = JSON.stringify(await getDiagnostics(plugin), null, 2);
        if (await safeCopyText(text, typeof document !== "undefined" ? document : null)) {
            plugin.showNotice(plugin.i18n.diagCopied, 2000, "info");
        } else {
            plugin.showNotice(plugin.i18n.diagFail, 3000, "error");
        }
    } catch {
        plugin.showNotice(plugin.i18n.diagFail, 3000, "error");
    }
}

export async function getDiagnostics(plugin: any): Promise<Record<string, unknown>> {
    const [{ kernelVersion }, { computeStorageStats, probeAnkiConnection }] = await Promise.all([
        import("@/api/siyuan"),
        loadHubServices(),
    ]);
    const stats = computeStorageStats({
        settingsVersion: plugin.settings.version,
        revlogCount: plugin.revlog.entries.length,
        suspendTodayCount: plugin.suspendToday.cardIDs.length,
        examPlansCount: plugin.examPlans.plans.length,
        aiBatchesCount: plugin.aiBatches.batches.length,
        aiJobsCount: plugin.aiJobs.jobs.length,
        knowledgeObjectsCount: plugin.knowledgeObjects.objects.length,
        relationsCount: plugin.cardRelations.relations.length,
        errorTagsCount: plugin.errorTags.tags.length,
        inboxCount: plugin.inbox.items.length,
        learningGoalsCount: plugin.learningGoals.goals.length,
        entryContextsCount: plugin.entryContexts.contexts.length,
        contentLifecyclesCount: plugin.contentLifecycles.lifecycles.length,
        killSwitchDisabledCount: plugin.killSwitch.disabledTargets.length,
        killSwitchQuarantinedCount: plugin.killSwitch.quarantinedJobs.length,
        storageLastWrite: plugin.storageLastWrite,
    });
    const ankiOnline = await probeAnkiConnection(plugin.settings.ankiClientUrl, plugin.settings.ankiClientKey, plugin.i18n);
    return {
        version: plugin.version || "2027.1.1",
        kernel: await kernelVersion().catch(() => "unknown"),
        ankiOnline,
        storage: stats,
        recentLogs: lvLogDump(),
    };
}
