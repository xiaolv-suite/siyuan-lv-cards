import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { createLinkedTimeoutSignal } from "@/libs/core/lv-http";
// W5-B2 路径 C 二轮：主包启动时把内联的 lv-notice-kit 写入 canonical sharedSlots，供 chunks/libs.js 复用
// （side-effect 导入，必须先于任何懒分包加载求值；不新增 window 字符串全局键）。
import "@/libs/notice-kit-shell-share";
import "./index.scss";
import { tx } from "@/libs/i18n-tx";
import { Plugin, type subMenu } from "siyuan";
import * as siyuanNamespace from "siyuan";
if (typeof window !== "undefined") { (window as any).__lvSiyuan = siyuanNamespace; (globalThis as any).__lvSiyuan = siyuanNamespace; }
import {
    SETTINGS_DATA, SUSPEND_TODAY_DATA, KNOWLEDGE_OBJECTS_DATA, CARD_RELATIONS_DATA,
    INBOX_DATA, LEARNING_GOALS_DATA, ENTRY_CONTEXTS_DATA, SESSION_STATE_DATA, CONTENT_LIFECYCLES_DATA,
    SOURCE_HEALTH_DATA, AI_KILL_SWITCH_DATA, TIER1_STORE_KEYS, TIER2_STORE_KEYS, ALL_STORE_KEYS,
} from "@/bootstrap/storage-keys";
import { TAB_DASHBOARD, TAB_REVIEW, registerDashboardTab, registerReviewTab } from "@/bootstrap/tab-registrars"; import type { TabHostPlugin } from "@/bootstrap/tab-host";
import { loadHubMount, loadReviewMount, loadHubServices, mountChunkFallback, loadDialogsModule, loadEditorQaModule, loadDialogExtrasModule } from "@/bootstrap/chunk-loaders";
import { loadChunk } from "@/libs/chunk-loader";
import { openPluginTab } from "@/bootstrap/tab-openers"; import { createEditorMenuListeners } from "@/bootstrap/editor-menu-listeners";
// WO-13：双向导出 / 模板设计器 / 外部导入（只读导出 + V2 实体写入，绝不改用户 Markdown）
// 低频动作已随 dialogs chunk 懒加载（主包瘦身）；入口经 chunk-loaders 取同一实现。
import { createBadgeReminderService, type BadgeReminderService } from "@/bootstrap/badge-reminder-service"; import { createSessionLifecycleService, type SessionLifecycleService } from "@/bootstrap/session-lifecycle";
import { setupEcosystemIntegrations, registerCardsLaunchpad, handleCardsQuickAction, receiveCardsExtract, createCardsExternalAtomicCard, setupPluginMenusAndCommands, buildPluginTopbarMenuProps } from "@/bootstrap/ecosystem-setup";
import { setupLifecycleDisposers } from "@/bootstrap/disposer-setup"; import { TopbarController } from "@/bootstrap/topbar-controller"; import { appendPluginTopbarMenuItems } from "@/bootstrap/topbar-menu";
import { setupDocMicroReview, type DocMicroController } from "@/bootstrap/doc-micro-host";
import { doFallbackSaveBlockContentVersion, rememberPluginSourceFingerprint, tagPluginErrorReason, getPluginRevlogBlockIndex, reconcilePluginSourceHealthForScan, acknowledgePluginSourceHealth } from "@/bootstrap/maintenance-fallback";
import { applyBlockActionPreferences, defaultSettings, normalizeSettings, normalizeReviewEngine, stripSecretsForStorage, hasSiyuanAiApiKey, type LvCardsSettings } from "@/core/settings"; import { resolveCardsAiEligibility } from "@/core/ai-route"; import { emptyRevlog, localDate, type RevlogData } from "@/core/revlog";
import type { RevlogMigrationReport } from "@/core/revlog-shards";
import { CARDS_SECRET_SLOTS, readCardsSecretSlot, readCardsSecretSlotState, readSecretSlotBoundFields, bindCardsSecretSlots, type CardsSecretField, type CardsSecretSlot } from "@/core/secrets";
import { type SuspendTodayData } from "@/core/suspend-today"; import { type ExamPlansData } from "@/core/exam";
import { type AIKillSwitchData, emptyKillSwitch } from "@/core/ai-kill-switch"; import { type KnowledgeObjectsData, emptyKnowledgeObjects } from "@/core/knowledge-objects";
import { type CardRelationsData, emptyCardRelations } from "@/core/card-relations"; import { type ErrorTagsData, emptyErrorTags, type ErrorReason } from "@/core/error-reasons";
import { type InboxData, emptyInbox, addInboxItem } from "@/core/inbox"; import { type LearningGoalsData, emptyGoals } from "@/core/learning-goal";
import { type EntryContextData, emptyEntryContexts, type EntryKind } from "@/core/entry-context"; import { type ContentLifecyclesData, emptyLifecycles } from "@/core/content-lifecycle";
import { type SourceHealthData, emptySourceHealth } from "@/core/source-health-store"; import { type AIJobsData, emptyAIJobs } from "@/core/ai-jobs";
import { type AIBatchesData } from "@/core/ai-batches"; import { type ContentVersionsData, emptyContentVersions, appendVersion } from "@/core/content-versions";
import { type MaintenanceRepairJournal } from "@/core/maintenance-repair"; import { type MigrationStatus, detectFlashcardV2Result, type V2DetectResult } from "@/api/v2-detect";
import { invalidateDueCache, setDueV2StateProvider } from "@/api/due-shared";
// WO-11：复习引擎双形态的中央分流——native 形态下所有「打开复习」统一走 3.9 原生复习面板
import { listDecksDualTrack, openNativeV2ReviewTab } from "@/api/v2-adapter";
import { V2SourceIndex } from "@/core/v2-source-index";
import { type SessionState } from "@/core/session-state"; import { type CostLedgerData, emptyCostLedger } from "@/core/ai-cost-ledger";
import { type DenyListData, emptyDenyList } from "@/core/ai-source-deny"; import { type LedgerEntry, type ObLedgerEntry } from "@/core/import-ledgers";
import { createDisposerRegistry, type DisposerRegistry } from "@/core/disposer-registry";
import { type PersistQueue } from "@/libs/persist"; import { type StorageCoordinator } from "@/core/storage-coordinator";
import { setupStorageInfrastructure, AiJobsPersistenceCoordinator } from "@/bootstrap/storage-setup";
import { createHostBridge, type HostBridge } from "@/api/host-bridge";
import { createPluginContext, type IPluginContext } from "@/core/plugin-context"; import { createAICardService, type AICardService } from "@/core/ai-card-service";
import { createMaintenanceService, type MaintenanceService } from "@/core/maintenance-service"; import { createReviewCoordinator, type ReviewCoordinator } from "@/core/review-coordinator";
import { createDeckExamSyncService, type DeckExamSyncService } from "@/core/deck-exam-sync-service"; import { createMcpCardsSyncService, type McpCardsSyncService } from "@/core/mcp-card-sync"; import { createMobileDialogController, type MobileDialogController } from "@/bootstrap/mobile-dialog-controller";
import { presentationPrivacy } from "@/core/presentation-privacy"; import { createSnapshotMutationQueue } from "@/core/snapshot-mutation-queue";
import { maybeWriteWeeklyReport } from "@/features/weekly-report-service";
import { createSuspendTodayMutations } from "@/core/suspend-today-persistence"; import { lvLog } from "@/libs/log"; import { lvLaunchpad, lvNotify, lvSnapshotVault } from "@/libs/notice";
import { registerDoctorChecks } from "@/libs/lv-en-wire";
import { budgetState } from "@/core/ai/governance/cost-ledger";
import { setupPluginFlashcardTypes } from "@/bootstrap/plugin-types-setup";
import { getNotebooks, getBlockDOM, setBlockAttrs, sqlQuery, getBlockDocMap } from "@/api/siyuan"; import { resolveTargetNotebook } from "@/core/report-writer";
import { createEncryptedNotebookGate, encryptedNotebookBlockedMessage, isEncryptedNotebookBlocked, type EncryptedCheckResult } from "@/core/encrypted-notebook";
import { buildStarredAttrs } from "@/core/block-attributes"; import { hasImageContent } from "@/core/flashcard-quality";
import { LV_EVENTS, settingsChangedEvent, storesChangedEvent } from "@/libs/events"; import { applyTier1PluginStores, applyTier2PluginStores, applyAllPluginStores } from "@/bootstrap/storage-loader";
import type { ExtractEnvelope } from "@/core/incremental-learning"; import type { IntakeInput } from "@/core/external-card-intake";
import { clearCardsBridgeCallerProof, initCardsBridgeCallerProof } from "@/core/bridge-caller-proof";
import { PLUGIN_VERSION } from "@/core/lvcards-package";
import { disposeWave4CanaryShim, initWave4CanaryShim } from "@/libs/wave4-canary-shim";
import { SANDBOX_TOPBAR_ID, isSandboxActive } from "@/core/sandbox-mode";

function safePerfMark(name: string): void { if (typeof performance !== "undefined" && typeof performance.mark === "function") { try { performance.mark(name); } catch {} } }
function safePerfMeasure(name: string, startMark: string, endMark: string): void { if (typeof performance !== "undefined" && typeof performance.measure === "function") { try { performance.measure(name, startMark, endMark); } catch {} } }
function cloneStore<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }

// T-W1-03：editor-qa / dialog-extras 为低频懒 chunk；主包只保留加载器与薄转发，不静态内联实现。
type EditorQaModule = Awaited<ReturnType<typeof loadEditorQaModule>>;
type DialogExtrasModule = Awaited<ReturnType<typeof loadDialogExtrasModule>>;
let editorQaModulePromise: Promise<EditorQaModule> | null = null;
let dialogExtrasModulePromise: Promise<DialogExtrasModule> | null = null;
let dialogExtrasModuleLoaded: DialogExtrasModule | null = null;
function ensureEditorQaModule(): Promise<EditorQaModule> {
    if (!editorQaModulePromise) {
        editorQaModulePromise = loadEditorQaModule().catch((err) => { editorQaModulePromise = null; throw err; });
    }
    return editorQaModulePromise;
}
function ensureDialogExtrasModule(): Promise<DialogExtrasModule> {
    if (dialogExtrasModuleLoaded) return Promise.resolve(dialogExtrasModuleLoaded);
    if (!dialogExtrasModulePromise) {
        dialogExtrasModulePromise = loadDialogExtrasModule().then((mod) => {
            dialogExtrasModuleLoaded = mod;
            return mod;
        }).catch((err) => { dialogExtrasModulePromise = null; throw err; });
    }
    return dialogExtrasModulePromise;
}
function loadedDialogExtrasModule(): DialogExtrasModule | null {
    if (dialogExtrasModuleLoaded) return dialogExtrasModuleLoaded;
    if (typeof window !== "undefined") {
        const mod = (window as unknown as { __lvChunks?: Record<string, unknown> }).__lvChunks?.["siyuan-lv-cards:dialog-extras"];
        if (mod) {
            dialogExtrasModuleLoaded = mod as DialogExtrasModule;
            return dialogExtrasModuleLoaded;
        }
    }
    return null;
}
async function reportDialogOpenFailureLazy(plugin: any, title: string, err: unknown): Promise<void> {
    const loaded = loadedDialogExtrasModule();
    if (loaded) { loaded.reportDialogOpenFailure(plugin, title, err); return; }
    try {
        const mod = await ensureDialogExtrasModule();
        mod.reportDialogOpenFailure(plugin, title, err);
    } catch (loadErr) {
        lvLog("error", `[dialog-extras] report failed (${title}): ${loadErr instanceof Error ? loadErr.message : String(loadErr)}`);
    }
}

/**
 * WO-11：一次「打开复习」的引擎分流结果。
 * native = 交给思源 3.9 原生复习面板（评分事件仍回流插件统计/打卡）；
 * plugin = 插件沉浸工作台（默认，也是所有无法无损映射到原生语义时的回退）。
 */
export type ReviewEngineLaunch =
    | { kind: "native"; reviewSetIDs?: string[]; reviewMode: "normal" | "practice" }
    | { kind: "plugin"; reason: "engine-plugin" | "mobile" | "entry-context" | "unsupported-scope" };

/**
 * 解析复习引擎分流（纯函数，零副作用，单测与 `openTabOf` 共用）。
 *
 * 只有「全部范围」与「单个卡组」能无损映射到原生复习（`reviewSetIDs`）：
 *  - 笔记本范围 / 单卡范围在 3.9 原生面板没有对应过滤条件，硬送过去会静默变全库复习；
 *  - 带入口上下文（`entry`，要回跳到来源文档/hub）必须留在插件页，否则返回点丢失；
 *  - 移动端沿用插件全屏复习弹窗（`openReviewMobileDialog`）的既有形态，不改 390 交互。
 * 这几种情况都返回 plugin 并由调用方给出明确提示，绝不「假装切换成功」。
 */
export function resolveReviewEngineLaunch(
    rawEngine: unknown,
    options?: Record<string, unknown> | null,
    env?: { isMobile?: boolean },
): ReviewEngineLaunch {
    if (normalizeReviewEngine(rawEngine) !== "native") return { kind: "plugin", reason: "engine-plugin" };
    if (env?.isMobile) return { kind: "plugin", reason: "mobile" };
    if (options && options.entry) return { kind: "plugin", reason: "entry-context" };
    const scope = typeof options?.scope === "string" ? options.scope.trim() : "";
    const reviewMode: "normal" | "practice" = options?.cram === true ? "practice" : "normal";
    if (!scope || scope === "all") return { kind: "native", reviewMode };
    if (scope.startsWith("deck:")) {
        const deckID = scope.slice("deck:".length).trim();
        return deckID ? { kind: "native", reviewSetIDs: [deckID], reviewMode } : { kind: "plugin", reason: "unsupported-scope" };
    }
    return { kind: "plugin", reason: "unsupported-scope" };
}

export default class LvCardsPlugin extends Plugin implements TabHostPlugin {
    public static readonly TIER1_KEYS = TIER1_STORE_KEYS; public static readonly TIER2_KEYS = TIER2_STORE_KEYS;
    public static readonly STORE_KEYS = ALL_STORE_KEYS; public static readonly TOPBAR_ICON_ID = TopbarController.TOPBAR_ICON_ID;

    public readonly hostBridge: HostBridge = createHostBridge({ pluginName: "siyuan-lv-cards" });

    private readonly storageInfra = setupStorageInfrastructure(this);
    public readonly persist: PersistQueue = this.storageInfra.persist;
    public readonly storageCoordinator: StorageCoordinator = this.storageInfra.storageCoordinator;
    private readonly aiJobsCoordinator = new AiJobsPersistenceCoordinator();

    public disposerRegistry: DisposerRegistry = createDisposerRegistry();
    public readonly aiCardService: AICardService = createAICardService({
        getSettings: () => this.settings, getI18n: () => this.i18n, getKillSwitch: () => this.killSwitch,
        setKillSwitch: (v) => { this.killSwitch = v; }, getCostLedger: () => this.costLedger, setCostLedger: (v) => { this.costLedger = v; },
        getAIDenyList: () => this.aiDenyList, setAIDenyList: (v) => { this.aiDenyList = v; }, getAIBatches: () => this.aiBatches,
        setAIBatches: (v) => { this.aiBatches = v; }, getAIJobs: () => this.aiJobs, setAIJobs: (v) => { this.aiJobs = v; },
        saveSlot: (k, d) => this.storageCoordinator.save(k, d), saveSlotOnce: (k, id, d) => this.storageCoordinator.saveOnce(k, id, d),
        showNotice: (m, t, i) => this.showNotice(m, t, i), withDocLock: (d, a) => this.hostBridge.withDocLock(d, a),
        targetNotebook: () => this.targetNotebook(), rememberSourceFingerprint: (b, d, m) => this.rememberSourceFingerprint(b, d, m),
        getSecret: (name: string) => (this as any).getSecret?.(name) ?? "",
        getV2State: () => this.flashcardV2?.state ?? null,
        eventBus: this.eventBus, persistJobs: (p) => this.persistAIJobs(p), persistJobsOnce: (id) => this.persistAIJobsOnce(id),
    });

    public readonly maintenanceService: MaintenanceService = createMaintenanceService({
        getRepairJournal: () => this.repairJournal, setRepairJournal: (j) => { this.repairJournal = j; },
        saveJournal: (k, j) => (this.storageCoordinator ? this.storageCoordinator.save(k, j) : this.persist.save(k, j)),
        getContentVersions: () => this.contentVersions, setContentVersions: (cv) => { this.contentVersions = cv; },
        saveContentVersions: (k, cv) => (this.storageCoordinator ? this.storageCoordinator.save(k, cv) : this.persist.save(k, cv)),
        getSourceHealth: () => this.sourceHealth, sourceHealthMutations: async (m) => { await this.sourceHealthMutations(m); },
        ensureTier2Loaded: () => this.ensureTier2Loaded(), hasValidOcclusionCard: (b, m) => this.hasValidOcclusionCard(b, m),
        loadHubServices, getI18n: () => this.i18n, saveMarkdown: (b, m, r) => this.saveBlockContentVersion(b, m, r),
    });

    public readonly reviewCoordinator: ReviewCoordinator = createReviewCoordinator({
        getEntryContexts: () => this.entryContexts, setEntryContexts: (v) => { this.entryContexts = v; },
        saveEntryContexts: () => this.saveEntryContexts(), openReviewTab: (opts) => this.openReviewTab(opts),
    });

    public readonly deckExamSyncService: DeckExamSyncService = createDeckExamSyncService({
        getKernel: () => (this as any).kernel, getEventBus: () => this.eventBus, getSourceID: () => this.examPlansSourceID,
        reloadExamPlans: (f) => this.reloadLocalStoresBounded(f),
    });

    /** MCP 写后广播监听：收到内核通知即失效到期缓存、刷新顶栏/索引并让页面重读卡组与队列。 */
    public readonly mcpCardSyncService: McpCardsSyncService = createMcpCardsSyncService({
        getKernel: () => (this as any).kernel,
        invalidateDueCache,
        refreshDueBadge: () => this.refreshDueBadge(),
        refreshV2SourceIndexSoon: () => this.refreshV2SourceIndexSoon(),
        emitStoresChanged: () => {
            try { (this.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent()); } catch { /* ignore */ }
        },
    });

    public readonly mobileDialogController: MobileDialogController = createMobileDialogController({
        plugin: this, getDeps: () => ({ loadHubMount, loadReviewMount, mountChunkFallback, loadHubServices }),
        getI18n: () => this.i18n, ensureTier2Loaded: () => this.ensureTier2Loaded(),
        reportDialogOpenFailure: (t, e) => this.reportDialogOpenFailure(t, e),
    });

    public readonly badgeReminderService: BadgeReminderService = createBadgeReminderService(this);
    public readonly sessionService: SessionLifecycleService = createSessionLifecycleService(this);
    public docMicroController: DocMicroController | null = null;
    public editorMenuListeners!: ReturnType<typeof createEditorMenuListeners>;

    public settings: LvCardsSettings = defaultSettings(); public revlog: RevlogData = emptyRevlog();
    public saveRevlogTimer: ReturnType<typeof setTimeout> | null = null; public flashcardV2: MigrationStatus | null = null;
    public v2DetectTimer: ReturnType<typeof setTimeout> | null = null; private v2StartupRetryRounds = 0;
    public readonly v2SourceIndex = new V2SourceIndex();
    /** 3.9 加密笔记本准入：块/笔记本 → 加密本统一拦截（IO 注入，便于单测）。 */
    public readonly encryptedNotebooks = createEncryptedNotebookGate({
        listNotebooks: () => getNotebooks(),
        blockNotebooks: async (blockIDs) => {
            const docMap = await getBlockDocMap([...blockIDs]);
            const out = new Map<string, string>();
            for (const [id, info] of docMap) {
                if (info.notebookID) out.set(id, info.notebookID);
            }
            return out;
        },
    });
    public readonly blockQidCache = new Map<string, string>();
    public readonly wrongQuestionBlockMap = new Map<string, string>();
    public topbarController: TopbarController | null = null; public sandboxTopbarElement: HTMLElement | null = null; public badgeTimer: ReturnType<typeof setInterval> | null = null;
    public badgeTimerUnsub: (() => void) | null = null; public presentationPrivacyController = presentationPrivacy;
    public onboardingTimer: ReturnType<typeof setTimeout> | null = null;
    public paletteState: { close?: () => void; element?: HTMLElement } | null | undefined = null;
    public docSyncTimer: ReturnType<typeof setTimeout> | null = null; public settingsSaveTimer: ReturnType<typeof setTimeout> | null = null;
    public persistedSettingsSnapshot: LvCardsSettings | null = null; public settingsMutationVersion = 0;
    public sessionState: SessionState = { date: "", reviewedIDs: [], skippedIDs: [], counters: { new: 0, review: 0, forget: 0, skip: 0 }, quizTotal: 0, quizCorrect: 0 };
    public persistedSessionStateSnapshot: SessionState | null = null; public persistedInboxSnapshot: InboxData | null = null;
    public revlogMutationVersion = 0; public persistedRevlogSnapshot: RevlogData | null = null;
    public revlogMigrationReport: RevlogMigrationReport | null = null;
    public readonly starredCardIds = new Set<string>();
    public readonly pendingLegacyStarredCards = new Set<string>();
    public cachedRevlogVersion = -1; public cachedReviewedBlockIDs: Set<string> | null = null; public cachedLapsesMap: Record<string, number> | null = null;
    public externalIntake: any = null; public inboxMutationVersion = 0; public errorTagMutationVersion = 0;
    public persistedErrorTagsSnapshot: ErrorTagsData | null = null; public sessionMutationVersion = 0;
    public suspendToday: SuspendTodayData = { date: "", cardIDs: [] }; public killSwitch: AIKillSwitchData = emptyKillSwitch();
    public examPlans: ExamPlansData = { version: 1, plans: [] }; public readonly examPlansSourceID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    public examPlansSequence = 0; public cachedExamLinkage: { name: string; days: number; source: string } | null = null;
    public isEditorQaServiceStarted = false; private editorQaInitGeneration = 0; public editorQaService?: { dispose: () => void };
    /** 3.9 插件卡型是否注册成功（验收断言 / 启动日志用；<3.9 恒 false） */
    public nativeTypesRegistered = false;
    public aiBatches: AIBatchesData = { version: 1, batches: [] }; public aiJobs: AIJobsData = emptyAIJobs();
    public aiDenyList: DenyListData = emptyDenyList(); public costLedger: CostLedgerData = emptyCostLedger();
    public obLedger: ObLedgerEntry[] = []; public ankiLedger: LedgerEntry[] = [];
    public contentVersions: ContentVersionsData = emptyContentVersions(); public knowledgeObjects: KnowledgeObjectsData = emptyKnowledgeObjects();
    public cardRelations: CardRelationsData = emptyCardRelations(); public errorTags: ErrorTagsData = emptyErrorTags();
    public inbox: InboxData = emptyInbox(); public learningGoals: LearningGoalsData = emptyGoals();
    public entryContexts: EntryContextData = emptyEntryContexts(); public contentLifecycles: ContentLifecyclesData = emptyLifecycles();
    public sourceHealth: SourceHealthData = emptySourceHealth(); public repairJournal: MaintenanceRepairJournal = { schema: 1, entries: [] };
    public isUnloading = false; public isUnloaded = false; public lastDue = 0; public reloadTimer: ReturnType<typeof setTimeout> | null = null;
    public secretSlotBound: Partial<Record<CardsSecretField, boolean>> = {};
    public reloadInFlight = false; public reloadQueued = false; public storageLastWrite: Record<string, number> = {};
    public pendingHubRequest: { tab: string; focusBlockID?: string } | null = null;

    public sourceHealthMutations = createSnapshotMutationQueue<SourceHealthData>(() => this.sourceHealth, current => cloneStore(current), next => this.storageCoordinator.save(SOURCE_HEALTH_DATA, next), next => { this.sourceHealth = next; });
    public suspendTodayMutations = createSuspendTodayMutations(() => this.suspendToday, data => this.storageCoordinator.save(SUSPEND_TODAY_DATA, data), data => { this.suspendToday = data; });
    public knowledgeObjectsMutations = createSnapshotMutationQueue<KnowledgeObjectsData>(() => this.knowledgeObjects, current => cloneStore(current), next => this.storageCoordinator.save(KNOWLEDGE_OBJECTS_DATA, next), next => { this.knowledgeObjects = next; });
    public cardRelationsMutations = createSnapshotMutationQueue<CardRelationsData>(() => this.cardRelations, current => cloneStore(current), next => this.storageCoordinator.save(CARD_RELATIONS_DATA, next), next => { this.cardRelations = next; });

    constructor(options?: any) {
        super(options);
        this.initLifecycleDisposers();
        void [this.mutateInbox, this.mutateKillSwitch, this.cancelPendingAiJobs, this.getMaintenanceRepairController, this.clearCostLedger, this.exportCostLedger, this.restoreBackupFromFile];
    }

    private initLifecycleDisposers(): void { setupLifecycleDisposers(this); }

    public get pluginContext(): IPluginContext {
        return createPluginContext({
            name: this.name, displayName: (this as any).displayName ?? "小驴闪卡", i18n: this.i18n, hostBridge: this.hostBridge,
            storage: {
                loadData: (k) => this.loadData(k), saveData: (k, d) => this.storageCoordinator.save(k, d),
                ensureTier2Loaded: () => this.storageCoordinator.ensureTier2Loaded(), dumpData: () => this.storageCoordinator.dumpData(),
                restoreData: (d) => this.storageCoordinator.restoreData(d), flush: () => this.storageCoordinator.flush(),
                get isTier2Ready() { return this.storageCoordinator.isTier2Ready; },
            },
            eventBus: this.eventBus, getIsUnloading: () => this.isUnloading, getSettings: () => this.settings, saveSettingsNow: () => this.saveSettingsNow(),
        });
    }

    public showNotice(message: string, timeout = 2500, icon?: "info" | "error"): void {
        // 注意：用户触发的业务回执一律照常送达（hostBridge 是唯一出口）；
        // `suppressNotifications` 只收敛「自动旁路提示」（兄弟卡埋藏、积压预警等），见各调用点的判定。
        this.hostBridge.showNotice(message, timeout, icon);
    }

    /** EN-wire Wave 1b：仓级只读探针（只报状态/槽位名，不含用户正文）。 */
    private registerEnwireDoctor(): void {
        registerDoctorChecks([
            {
                id: "cards-v2-write-state",
                title: "闪卡 V2 写入态",
                run: () => {
                    const state = this.flashcardV2?.state ?? "Unknown";
                    const status = state === "Active" ? "ok" : state === "Unknown" ? "skipped" : "warn";
                    return {
                        id: "cards-v2-write-state",
                        title: "闪卡 V2 写入态",
                        status,
                        summary: state === "Active" ? "V2 已激活，评分/制卡写入可用"
                            : state === "Unknown" ? "V2 状态尚未探测"
                            : `V2 状态 ${state}，评分/制卡写入受保护`,
                        safeForExport: true,
                    };
                },
            },
            {
                id: "cards-storage-readonly",
                title: "本地存储只读槽",
                run: () => {
                    const slots = this.storageCoordinator?.getReadOnlySlots?.() ?? [];
                    return {
                        id: "cards-storage-readonly",
                        title: "本地存储只读槽",
                        status: slots.length > 0 ? "warn" : "ok",
                        summary: slots.length > 0 ? `读取失败已锁定只读：${slots.join(", ")}` : "本地存储可写",
                        safeForExport: true,
                    };
                },
            },
            {
                id: "cards-ai-key",
                title: "闪卡 AI Key 状态",
                run: () => {
                    const custom = this.settings.aiMode === "custom";
                    const hasKey = Boolean(readCardsSecretSlot(this, CARDS_SECRET_SLOTS.aiKey));
                    // topic#136：custom 缺 Key（且非本机免 Key 端点）但思源内置 AI 可用时按有效模式判 ok
                    const eligibility = resolveCardsAiEligibility(
                        {
                            aiMode: this.settings.aiMode,
                            aiEndpoint: this.settings.aiEndpoint,
                            aiKey: this.settings.aiKey || readCardsSecretSlot(this, CARDS_SECRET_SLOTS.aiKey),
                        },
                        { hasKey: hasKey || Boolean(String(this.settings.aiKey ?? "").trim()), hasSiyuanKey: hasSiyuanAiApiKey() },
                    );
                    let status: "ok" | "warn" = "ok";
                    let summary = "使用思源内置 AI";
                    if (custom) {
                        if (eligibility.autoFallback) {
                            status = "ok";
                            summary = eligibility.fallbackReason === "endpoint-missing"
                                ? "自定义 AI 未填写端点，自动使用思源内置 AI"
                                : "自定义 AI 未绑定 Key，自动使用思源内置 AI";
                        } else if (eligibility.effectiveMode === "custom" && eligibility.configured) {
                            summary = eligibility.local ? "自定义 AI 使用本机端点（免 Key）" : (hasKey ? "自定义 AI Key 已绑定思源密钥槽" : "自定义 AI 已配置 Key");
                        } else {
                            status = "warn";
                            summary = eligibility.reason === "endpoint-missing"
                                ? "自定义 AI 模式未填写端点"
                                : "自定义 AI 模式未绑定 Key";
                        }
                    }
                    return {
                        id: "cards-ai-key",
                        title: "闪卡 AI Key 状态",
                        status,
                        summary,
                        safeForExport: true,
                    };
                },
            },
            {
                id: "cards-encrypted-target",
                title: "闪卡加密本落点",
                run: () => {
                    const cached = this.encryptedNotebooks.encryptedNotebookIDs();
                    const hit = Boolean(this.settings.targetNotebookId) && cached.includes(this.settings.targetNotebookId);
                    return {
                        id: "cards-encrypted-target",
                        title: "闪卡加密本落点",
                        status: cached.length === 0 ? "skipped" : hit ? "fail" : "ok",
                        summary: cached.length === 0 ? "加密本缓存未加载，暂无法判定" : hit ? "制卡落点指向加密本" : "制卡落点不是加密本",
                        safeForExport: true,
                    };
                },
            },
            {
                id: "cards-ai-budget",
                title: "闪卡 AI 月度预算",
                run: () => {
                    const budget = budgetState(this.costLedger, {
                        enabled: this.settings.aiCostBudgetEnabled,
                        monthlyTokenCap: this.settings.aiCostMonthlyCap,
                    });
                    return {
                        id: "cards-ai-budget",
                        title: "闪卡 AI 月度预算",
                        status: !budget.active ? "skipped" : budget.exceeded ? "fail" : budget.warn ? "warn" : "ok",
                        summary: !budget.active ? "未启用月度 token 预算"
                            : budget.exceeded ? `本月已用 ${budget.monthUsed}/${budget.cap} tokens，已超预算`
                            : budget.warn ? `本月已用 ${budget.monthUsed}/${budget.cap} tokens，接近上限`
                            : `本月已用 ${budget.monthUsed}/${budget.cap} tokens`,
                        safeForExport: true,
                    };
                },
            },
        ]);
    }

    public async onload(): Promise<void> {
        if (typeof document !== "undefined" && document.head && typeof document.head.appendChild === "function") {
            void loadChunk("diary-footprint").catch(() => undefined);
        }
        safePerfMark("siyuan-lv-cards-onload-start");
        initCardsBridgeCallerProof(this);
        this.isUnloading = false;
        this.isUnloaded = false;
        this.autoOnboardingTriggered = false;
        this.isEditorQaServiceStarted = false;
        this.editorQaInitGeneration += 1;
        if (this.disposerRegistry.isDisposed) {
            this.disposerRegistry = createDisposerRegistry();
            this.initLifecycleDisposers();
        }
        this.disposerRegistry.register(() => {
            this.isUnloading = true;
            this.isUnloaded = true;
        });
        // 启动接入不阻塞 onload：有 runtime 共享、缺失/异常静默降级。
        void initWave4CanaryShim({
            pluginId: this.name || "siyuan-lv-cards",
            pluginVersion: PLUGIN_VERSION,
            kitVersion: PLUGIN_VERSION,
        }).catch(() => undefined);
        this.disposerRegistry.register(() => disposeWave4CanaryShim());
        const self = this;
        this.topbarController = new TopbarController({
            i18n: this.i18n,
            // 活引用注入：settings/revlog/examPlans 会在 Tier1 加载、设置保存回滚、撤销等时机被整体替换，
            // 构造时捕获初始对象会导致 doneToday 恒 0、activePlan 恒 undefined、开关读不到用户选择。
            get settings() { return self.settings; },
            get revlog() { return self.revlog; },
            get examPlans() { return self.examPlans; },
            getSettings: () => this.settings,
            getRevlog: () => this.revlog,
            getExamPlans: () => this.examPlans,
            addIcons: (svg) => this.addIcons(svg), addTopBar: (opts) => this.addTopBar(opts),
            removeTopBar: (id) => (this as any).removeTopBar(id), openTabOf: (tab) => this.openTabOf(tab),
            openReviewTab: () => this.openTabOf(TAB_REVIEW),
            hasDueCards: () => this.lastDue > 0,
            showTopbarMenu: (menu) => this.showTopbarMenu(menu), showMessage: (msg, timeout, type) => this.showNotice(msg, timeout, type),
            setTopbarEntryPinned: (pinned) => this.syncTopbarEntryPinned(pinned),
            onDueCountChanged: (newDue) => { this.lastDue = newDue; try { this.registerLaunchpadEntry(); } catch {} },
            getV2State: () => this.flashcardV2?.state ?? null,
        }, TopbarController.ICON_SVG);
        setDueV2StateProvider(() => this.flashcardV2?.state ?? null);
        this.addIcons(TopbarController.ICON_SVG);

        registerDashboardTab(this, { loadHubMount, loadReviewMount, mountChunkFallback, loadHubServices });
        registerReviewTab(this, { loadHubMount, loadReviewMount, mountChunkFallback, loadHubServices });
        this.initEditorQaService();
        this.editorMenuListeners = createEditorMenuListeners(this);
        setupPluginMenusAndCommands(this);

        await this.applyTier1Stores(await this.readTier1Stores());
        this.syncSandboxTopbar();
        const readOnlyTier1 = this.storageCoordinator.getReadOnlySlots();
        if (readOnlyTier1.length > 0) {
            this.showNotice(
                tx(this.i18n, "c1254_cards_0243", "读取本地存储失败（${keys}），已锁定只读防止覆盖原始数据", { keys: readOnlyTier1.join(", ") }),
                5000,
                "error",
            );
        }
        safePerfMark("siyuan-lv-cards-tier1-ready");
        safePerfMeasure("siyuan-lv-cards-tier1-load", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-tier1-ready");
        this.registerEnwireDoctor();

        setupEcosystemIntegrations(this);
        // 3.9 一等公民卡型（attr-qa / exam-quiz / sequence）：宿主缺 registerFlashcardType 时静默跳过，
        // 注册 disposer 由 disposerRegistry 在 onunload/uninstall 统一反注册，绝不残留半注册状态。
        try {
            this.nativeTypesRegistered = setupPluginFlashcardTypes(this);
        } catch (err) {
            lvLog("error", `[plugin-types] setup failed: ${sanitizeLvUserError(err)}`);
            this.nativeTypesRegistered = false;
        }
        this.bindExamPlansSync();
        this.bindMcpCardsSync();

        if (typeof window !== "undefined") (window as any).__lvCardsPlugin = this;
        this.eventBus.on("ws-main", this.sessionService.onWsMain);
        this.disposerRegistry.register(() => { this.eventBus.off("ws-main", this.sessionService.onWsMain); });

        safePerfMark("siyuan-lv-cards-onload-end");
        safePerfMeasure("siyuan-lv-cards-onload", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-onload-end");
        this.scheduleTier2Load();
    }

    /** 把设置里的块动作偏好同步进块助手仓储（disabledActionIds 过去 0 处消费） */
    public syncBlockActionPreferences(): void {
        try {
            applyBlockActionPreferences(this.settings?.blockActionPreferences);
        } catch (e) {
            lvLog("warn", `[block-actions] preference sync skipped: ${sanitizeLvUserError(e)}`);
        }
    }

    public onLayoutReady(): void {
        safePerfMark("siyuan-lv-cards-layoutready-start");
        // 开关已开启的用户（含升级前就保存 true 的）启动即钉住顶栏入口；关闭则收回罗盘。
        this.topbarController?.applyTopbarVisibility(true);
        // 启动竞态：过去先 refreshDueBadge() 再探 V2，首刷必然在 V2 状态未知时发一次无意义的 V1 请求，
        // 拿到旧口径角标后再被探测结果覆盖（顶栏闪一下两位数）。改为等 V2 探测落定再首刷，
        // 探测异常/超时用兜底定时器保证角标最终一定刷出来。
        this.setupBadgeTimer();
        this.paintFirstBadgeAfterV2Probe();
        void this.refreshStarredCardIDsFromAttrs().catch(() => {});
        // 加密本缓存先预热一份，块菜单/块助手可用同步判定即时置灰；读失败时下一次入口再试。
        void getNotebooks().then(list => this.encryptedNotebooks.prime(list)).catch(() => {});
        const refreshEncryptedNotebooks = () => {
            this.encryptedNotebooks.invalidate();
            void getNotebooks().then(list => this.encryptedNotebooks.prime(list)).catch(() => {});
        };
        for (const ev of ["opened-notebook", "closed-notebook", "sync-end"] as const) {
            this.eventBus.on(ev, refreshEncryptedNotebooks);
            this.disposerRegistry.register(() => this.eventBus.off(ev, refreshEncryptedNotebooks));
        }
        void this.maybeWriteWeeklyReportOnStartup();
        this.syncBlockActionPreferences();
        if (!this.docMicroController) {
            this.docMicroController = setupDocMicroReview(this);
        }
        safePerfMark("siyuan-lv-cards-layoutready-end");
        safePerfMeasure("siyuan-lv-cards-layoutready", "siyuan-lv-cards-layoutready-start", "siyuan-lv-cards-layoutready-end");
        safePerfMeasure("siyuan-lv-cards-startup-total", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-layoutready-end");
    }

    /** 首刷角标：V2 探测落定后（或兜底 4s 到点）只刷一次，避免发无意义 V1 请求与顶栏数字闪变 */
    private paintFirstBadgeAfterV2Probe(): void {
        let painted = false;
        const paint = () => {
            if (painted || this.isUnloading || this.isUnloaded) return;
            painted = true;
            this.refreshDueBadge();
        };
        const fallback = setTimeout(paint, 4000);
        this.disposerRegistry.register(() => clearTimeout(fallback));
        void this.refreshV2StateOnStartup().then(() => {
            clearTimeout(fallback);
            paint();
        }).catch(() => {
            paint();
        });
    }

    /**
     * 周报调度：`weeklyReportEnabled` 过去只有设置项与写文档服务、0 处调用（假开关）。
     * 启动 Tier1 就绪后补一次幂等写入（幂等键 = 上周一，失败不推进、次周随本轮一起补）；
     * 常驻期间每 6 小时重试一次，跨天/跨周不依赖用户手动操作。
     */
    private weeklyReportTimer: ReturnType<typeof setTimeout> | null = null;
    private async maybeWriteWeeklyReportOnStartup(): Promise<void> {
        // onLayoutReady 时 Tier1（settings/revlog）已在 onload 内加载完毕，直接尝试一次幂等写入
        try {
            await this.tryWriteWeeklyReport();
        } catch {
            // 周报是旁路：任何失败都不能影响启动
        }
        this.scheduleWeeklyReportRetry();
    }

    private scheduleWeeklyReportRetry(): void {
        if (this.weeklyReportTimer) clearTimeout(this.weeklyReportTimer);
        if (typeof setTimeout !== "function" || this.isUnloading || this.isUnloaded) return;
        this.weeklyReportTimer = setTimeout(() => {
            this.weeklyReportTimer = null;
            if (this.isUnloading || this.isUnloaded) return;
            void this.tryWriteWeeklyReport().catch(() => {}).finally(() => this.scheduleWeeklyReportRetry());
        }, 6 * 60 * 60 * 1000);
        this.disposerRegistry.register(() => {
            if (this.weeklyReportTimer) {
                clearTimeout(this.weeklyReportTimer);
                this.weeklyReportTimer = null;
            }
        });
    }

    /** 真接通周报服务：开关关着/上周已写过则零副作用返回 */
    public async tryWriteWeeklyReport(): Promise<string | null> {
        if (!this.settings?.weeklyReportEnabled) return null;
        if (this.isUnloading || this.isUnloaded) return null;
        try {
            return await maybeWriteWeeklyReport({
                settings: this.settings,
                revlog: this.revlog,
                i18n: this.i18n,
                targetNotebook: () => this.resolveWeeklyReportNotebook(),
                saveSettingsSoon: () => this.saveSettingsSoon(),
            });
        } catch (e) {
            lvLog("warn", `[weekly-report] write skipped: ${sanitizeLvUserError(e)}`);
            return null;
        }
    }

    private async resolveWeeklyReportNotebook(): Promise<{ id: string; name: string } | null> {
        try {
            const list = (await getNotebooks()) ?? [];
            const usable = list.filter(nb => nb?.id && !isEncryptedNotebookBlocked(nb as any)).map(nb => ({ id: String(nb.id), name: String(nb.name ?? "") }));
            const targetID = String(this.settings?.targetNotebookId ?? "").trim();
            const picked = resolveTargetNotebook(usable, targetID);
            if (picked) return picked;
            if (targetID) {
                this.showNotice(tx(this.i18n, "c1254_cards_0244", "目标笔记本不可用，请重新选择"), 4000, "error");
            }
        } catch {
            // 列表读取失败：退化为「无目标笔记本」，本周不写、下周补
        }
        return null;
    }

    /**
     * rc.1 起闪卡改为后台加载，getMigrationStatus 会等待加载完成。
     * 启动探测带重试；transient 时保留上一次已知状态，稍后再探，绝不把超时当成 Legacy。
     */
    private async refreshV2StateOnStartup(attempts?: number): Promise<void> {
        if (this.isUnloading || this.isUnloaded) return;
        const result = await detectFlashcardV2Result(
            attempts === undefined ? { startup: true } : { attempts },
        );
        if (this.isUnloading || this.isUnloaded) return;
        this.applyV2DetectResult(result);
        if (result.transient && this.v2StartupRetryRounds < 3) {
            this.v2StartupRetryRounds += 1;
            const delay = this.v2StartupRetryRounds === 1 ? 10000
                : this.v2StartupRetryRounds === 2 ? 30000 : 60000;
            this.scheduleV2Redetect(delay);
        } else if (!result.transient) {
            this.v2StartupRetryRounds = 0;
        }
    }

    private applyV2DetectResult(result: V2DetectResult): void {
        if (result.transient) return;
        const prevState = this.flashcardV2?.state ?? null;
        this.flashcardV2 = result.status;
        if ((result.status?.state ?? null) !== prevState) {
            invalidateDueCache();
            this.refreshDueBadge();
        }
        if (result.status?.state === "Active" && !this.isUnloading && !this.isUnloaded) {
            void this.refreshV2SourceIndexSoon();
        }
    }

    private scheduleV2Redetect(delayMs = 5000): void {
        if (this.isUnloading || this.isUnloaded) return;
        if (this.v2DetectTimer) clearTimeout(this.v2DetectTimer);
        this.v2DetectTimer = setTimeout(() => {
            this.v2DetectTimer = null;
            void this.refreshV2StateOnStartup(2);
        }, delayMs);
    }

    public async onunload(): Promise<void> {
        const unloadStart = Date.now();
        this.isUnloading = true;
        // B1：卸载入口最先冲刷持久化队列（必须早于 dispose，避免生命周期结束后 saveData 410 丢弃最后写入）。
        try {
            const flushed = await this.persist.waitAll(3000);
            if (!flushed) lvLog("warn", "[unload] persist flush deadline exceeded");
        } catch (err) {
            lvLog("warn", `[unload] persist flush failed: ${sanitizeLvUserError(err)}`);
        }
        try { disposeWave4CanaryShim(); } catch { /* ignore */ }
        // 制卡回执条自带 8s timeout 与 250ms 轮询，卸载时必须显式销毁，避免 interval 带出插件生命周期。
        const receiptExtras = loadedDialogExtrasModule();
        if (receiptExtras) receiptExtras.destroyCardReceipt();
        else if (process.env.DEV_MODE || process.env.NODE_ENV === "test") {
            void ensureDialogExtrasModule().then((m) => m.destroyCardReceipt()).catch(() => {});
        }
        clearCardsBridgeCallerProof(this);
        this.storageCoordinator.incrementLoadGeneration();
        this.cancelTier2Schedule();
        if (this.v2DetectTimer) { clearTimeout(this.v2DetectTimer); this.v2DetectTimer = null; }
        if (this.editorQaService) { this.editorQaService.dispose(); this.editorQaService = undefined; }
        this.isEditorQaServiceStarted = false;
        this.editorQaInitGeneration += 1;
        if (this.settingsSaveTimer) { clearTimeout(this.settingsSaveTimer); this.settingsSaveTimer = null; await this.saveSettingsNow(); }
        let revlogFlushError: unknown = null;
        if (this.saveRevlogTimer || this.sessionService?.hasPendingRevlogWrites?.()) {
            try {
                await this.sessionService.flushRevlogSave({ syncMeta: true });
            } catch (err) {
                revlogFlushError = err;
                lvLog("warn", `[unload] revlog shard flush failed (pending queue retained): ${sanitizeLvUserError(err)}`);
            }
        }
        this.unbindMcpCardsSync();
        this.disposerRegistry.dispose();
        this.v2SourceIndex.clear();
        setDueV2StateProvider(null);
        try { lvSnapshotVault.unregister("siyuan-lv-cards"); } catch {}
        this.pendingHubRequest = null;
        this.isUnloaded = true;
        if (typeof window !== "undefined" && (window as any).__lvCardsPlugin === this) {
            delete (window as any).__lvCardsPlugin;
        }
        try {
            await this.storageCoordinator.flush();
            lvLog("info", "[unload] storage flush done: " + (Date.now() - unloadStart) + "ms");
        } catch (err) {
            lvLog("warn", `[unload] storage flush failed: ${sanitizeLvUserError(err)}`);
        }
        /* T-W2-12：释放同步友好落盘监听/合并定时器并丢弃未落盘暂存（dispose 后不再写盘）。 */
        try { this.persist.dispose(); } catch { /* ignore */ }
        if (revlogFlushError) {
            throw revlogFlushError;
        }
    }

    public onDataChanged(files?: unknown): void { this.sessionService.handleDataChanged(files); }
    public async uninstall(): Promise<void> {
        await this.onunload();
        try {
            if (typeof localStorage !== "undefined") {
                localStorage.removeItem("lv_cards_block_action_usage");
            }
        } catch {}
    }

    public get tier2Ready(): boolean { return this.storageCoordinator.isTier2Ready; }
    public set tier2Ready(val: boolean) { this.storageCoordinator.setTier2Ready(val); }
    public get tier2LoadingPromise(): any { return this.storageCoordinator.tier2LoadingPromise; }
    public set tier2LoadingPromise(val: any) { this.storageCoordinator.tier2LoadingPromise = val; }
    public get tier2LoadGeneration(): number { return this.storageCoordinator.getLoadGeneration(); }
    public set tier2LoadGeneration(_val: number) {}
    public get tier2IdleId(): any { return this.storageCoordinator.tier2IdleId; }
    public set tier2IdleId(val: any) { this.storageCoordinator.tier2IdleId = val; }

    public ensureTier2Loaded(): Promise<void> { return this.storageCoordinator.ensureTier2Loaded(); }
    public cancelTier2Schedule(): void { this.storageCoordinator.cancelTier2Schedule(); }
    private scheduleTier2Load(): void { this.storageCoordinator.scheduleTier2Load(); }

    // safePerfMark("siyuan-lv-cards-tier2-start");
    // safePerfMark("siyuan-lv-cards-tier2-end");
    // safePerfMeasure("siyuan-lv-cards-tier2-load", "siyuan-lv-cards-tier2-start", "siyuan-lv-cards-tier2-end");

    public async readTier1Stores(): Promise<Record<string, unknown>> { return this.storageCoordinator.readTier1Stores(); }
    public async applyTier1Stores(loaded: Record<string, unknown>) { await applyTier1PluginStores(this, loaded); }
    public async readTier2Stores(): Promise<Record<string, unknown>> { return this.storageCoordinator.readTier2Stores(); }
    public async applyTier2Stores(loaded: Record<string, unknown>) { await applyTier2PluginStores(this, loaded, { loadHubServices }); }
    public async readAllStores(): Promise<Record<string, unknown>> { return this.storageCoordinator.readAllStores(); }
    public async applyLoadedStores(loaded: Record<string, unknown>) {
        await applyAllPluginStores(this, loaded, { loadHubServices });
        this.storageCoordinator.setTier2Ready(true);
    }

    // 25 Write Entrance Guards
    async dumpData(): Promise<Record<string, unknown>> { await this.ensureTier2Loaded(); return this.storageCoordinator.dumpData(); }
    async restoreData(data: Record<string, unknown>): Promise<boolean> { await this.ensureTier2Loaded(); return this.storageCoordinator.restoreData(data); }
    async saveKnowledgeObjects() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(KNOWLEDGE_OBJECTS_DATA, this.knowledgeObjects); }
    async saveCardRelations() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(CARD_RELATIONS_DATA, this.cardRelations); }
    tagErrorReason(cardID: string, reason: ErrorReason, blockID?: string) {
        void this.ensureTier2Loaded().catch((e) => lvLog("warn", sanitizeLvUserError(e)));
        tagPluginErrorReason(this, cardID, reason, blockID);
    }
    async saveInbox() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(INBOX_DATA, this.inbox); }
    private async mutateInbox(mutate: (next: InboxData) => number | boolean | void): Promise<void> {
        await this.ensureTier2Loaded(); mutate(this.inbox); return this.saveInbox();
    }
    async saveLearningGoals() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(LEARNING_GOALS_DATA, this.learningGoals); }
    async saveEntryContexts() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(ENTRY_CONTEXTS_DATA, this.entryContexts); }
    async saveContentLifecycles() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(CONTENT_LIFECYCLES_DATA, this.contentLifecycles); }
    async saveKillSwitch() { await this.ensureTier2Loaded(); return this.storageCoordinator.save(AI_KILL_SWITCH_DATA, this.killSwitch); }
    private async mutateKillSwitch(mutate: (next: AIKillSwitchData) => void): Promise<AIKillSwitchData> {
        await this.ensureTier2Loaded(); return this.aiCardService.mutateKillSwitch(mutate);
    }
    public async clearSessionState(): Promise<void> {
        await this.ensureTier2Loaded();
        const next = { date: "", reviewedIDs: [], skippedIDs: [], counters: { new: 0, review: 0, forget: 0, skip: 0 }, quizTotal: 0, quizCorrect: 0 };
        this.sessionState = next; await this.storageCoordinator.save(SESSION_STATE_DATA, next);
    }
    private async cancelPendingAiJobs(): Promise<number> { await this.ensureTier2Loaded(); return this.aiCardService.cancelPendingAiJobs(); }
    private async rememberSourceFingerprint(blockID: string, rootID?: string, markdown?: string): Promise<void> {
        await this.ensureTier2Loaded(); return rememberPluginSourceFingerprint(this, blockID, rootID, markdown);
    }
    async reconcileSourceHealthForScan(cards: any[]): Promise<void> {
        await this.ensureTier2Loaded(); return reconcilePluginSourceHealthForScan(this, cards);
    }
    async acknowledgeSourceHealth(blockID: string): Promise<void> {
        await this.ensureTier2Loaded(); return acknowledgePluginSourceHealth(this, blockID);
    }
    private async getMaintenanceRepairController() { await this.ensureTier2Loaded(); return this.maintenanceService.getController(); }
    public async saveBlockContentVersion(blockID: string, markdown: string, recovery?: any): Promise<boolean | string> {
        await this.ensureTier2Loaded?.();
        if (this.maintenanceService) return this.maintenanceService.saveBlockContentVersion(blockID, markdown, recovery);
        return doFallbackSaveBlockContentVersion(this, blockID, markdown, recovery);
    }
    async acceptContentVersion(blockID: string, at: number): Promise<void> { await this.ensureTier2Loaded(); return this.maintenanceService.acceptContentVersion(blockID, at); }
    private async clearCostLedger(): Promise<void> { await this.ensureTier2Loaded(); return this.aiCardService.clearCostLedger(); }
    private async exportCostLedger(): Promise<void> {
        await this.ensureTier2Loaded();
        const { exportAiCostLedger } = await loadHubServices();
        exportAiCostLedger(this.costLedger, localDate(Date.now()));
    }
    private async restoreBackupFromFile(text: string) { await this.ensureTier2Loaded(); return this.sessionService.restoreBackupFromFile(text); }
    private async persistAIJobs(previous: AIJobsData): Promise<void> {
        await this.ensureTier2Loaded();
        return this.aiJobsCoordinator.persist(this, previous);
    }
    private async persistAIJobsOnce(operationId: string): Promise<void> {
        await this.ensureTier2Loaded();
        return this.aiJobsCoordinator.persistOnce(this, operationId);
    }

    private autoOnboardingTriggered = false;
    private maybeOpenOnboardingOnFlashcardsOpen(): void {
        if (!this.settings.onboarded && !this.autoOnboardingTriggered && !this.isUnloading) {
            this.autoOnboardingTriggered = true;
            this.onboardingTimer = setTimeout(() => {
                this.onboardingTimer = null;
                if (!this.settings.onboarded && !this.isUnloading) {
                    void this.openOnboarding();
                }
            }, 150);
        }
    }

    // 8 UI Entrance Guards
    public openTabOf(type: string, data?: Record<string, unknown>) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openTabOf failed: ${err}`); });
        // WO-11：复习相关入口（openReviewTab / openReviewScope / 顶栏直达 / 命令面板 / 生态桥 /
        // 今日页 hero 与卡组卡）全部收敛到这里按 settings.reviewEngine 分流，避免每个调用点各自判断。
        if (type === TAB_REVIEW || type === "review") {
            const launch = resolveReviewEngineLaunch(this.settings?.reviewEngine, data, { isMobile: this.isMobileHost() });
            // 分流诊断：真机复验时用这条日志判定「这一次点击到底走没走中央入口」，
            // 避免把历史遗留的插件复习页签误判成「按钮没分流」。
            lvLog("info", `[review-engine] openTabOf(review) engine=${normalizeReviewEngine(this.settings?.reviewEngine)} `
                + `scope=${String(data?.scope ?? "") || "all"} cram=${data?.cram === true} => ${launch.kind}`
                + `${launch.kind === "plugin" ? `(${launch.reason})` : ""}`);
            if (launch.kind === "native") {
                if (launch.reviewSetIDs?.length) {
                    const opened = openNativeV2ReviewTab({
                        reviewSetIDs: launch.reviewSetIDs,
                        reviewMode: launch.reviewMode,
                    });
                    if (opened) {
                        this.noteNativeColdStart();
                        return;
                    }
                    this.showNotice(tx(this.i18n, "c1254_cards_0245", "当前内核不支持打开原生复习面板，已回退到小驴工作台复习"), 3200, "info");
                } else {
                    // 「全部范围」不能直接把空范围交给内核：3.9 实测 startSession 在无 reviewSetIDs 时
                    // 直接返回 `flashcard entity was not found: scheduler preset []`（面板空白）。
                    // 改为传「全部复习集并集」，原生面板才能真正起会话。
                    void this.openNativeAllScopeReview(launch.reviewMode);
                    return;
                }
            } else if (launch.reason === "unsupported-scope") {
                // 原生面板没有笔记本/单卡范围，硬送会静默变全库复习：留在工作台并说明原因
                this.showNotice(tx(this.i18n, "c1254_cards_0246", "原生复习暂不支持按笔记本或单卡范围，已用工作台复习"), 3000, "info");
            } else if (launch.reason === "mobile") {
                // A5-2（发版前 P1）：移动端没有思源原生复习面板，设置里选了「思源原生」也会静默回退，
                // 用户会以为开关没生效。这里明确说明回退与原因（桌面端才生效）。
                this.showNotice(tx(this.i18n, "c1254_cards_0247", "移动端没有思源原生复习面板，已用小驴工作台复习（「思源原生」引擎仅桌面端生效）"), 3600, "info");
            }
        }
        const tab = openPluginTab(this, type, data);
        if (type === TAB_DASHBOARD) {
            this.maybeOpenOnboardingOnFlashcardsOpen();
        }
        return tab;
    }

    /**
     * WO-11：「全部范围」的原生复习（先试全局 all，确认失败再退复习集并集）。
     *
     * 为什么要双路径（6807 / 3.9.0 raw API 实测）：
     *  - 全局 all（不带 reviewSetIDs）语义最完整：包含不属于任何复习集的卡；
     *  - 但老数据/部分工作区里全局会话会被内核直接拒：
     *    `flashcard entity was not found: scheduler preset []` —— 原生页签照开、面板空白；
     *    此时带复习集 id（单集或全集并集）能 code 0 并出卡（已用 raw API 5 种 payload 对照证实）。
     * 内核不会把失败回传给 openTab，所以「全局失败」用**看面板**来判定：开完全局后 1.6s 内
     * 没有出现卡面、或出现那条内核报错 toast，就判定全局失败 → 关掉空白页签并改走并集。
     */
    private async openNativeAllScopeReview(reviewMode: "normal" | "practice"): Promise<void> {
        if (!this.nativeGlobalBroken && openNativeV2ReviewTab({ reviewMode })) {
            const outcome = await this.watchNativeOpenOutcome();
            if (outcome !== "failed") {
                this.noteNativeColdStart("global");
                return;
            }
            this.nativeGlobalBroken = true;
            this.closeBlankNativeReviewTab();
        }
        let setIDs: string[] = [];
        try {
            const decks = await listDecksDualTrack(this.flashcardV2?.state ?? null);
            setIDs = [...new Set((decks || []).map((deck) => String(deck?.id || "").trim()).filter(Boolean))];
        } catch {
            setIDs = [];
        }
        if (setIDs.length > 0) {
            if (openNativeV2ReviewTab({ reviewSetIDs: setIDs, reviewMode })) {
                this.noteNativeColdStart("review-set-union");
                return;
            }
            this.showNotice(tx(this.i18n, "c1254_cards_0245", "当前内核不支持打开原生复习面板，已回退到小驴工作台复习"), 3200, "info");
        } else {
            this.showNotice(tx(this.i18n, "c1254_cards_0248", "原生复习需要至少一个复习集；当前没有可用复习集，已用工作台复习"), 3600, "info");
        }
        openPluginTab(this, TAB_REVIEW, { scope: "all", cram: reviewMode === "practice" });
    }

    /** 本实例内记住「全局 all 会话不可用」，后续直接走并集，避免每次都先开一个空白页签 */
    private nativeGlobalBroken = false;

    /**
     * 观察刚打开的原生页签是否真的起了会话（只读 DOM，最多 1.6s）。
     * ready   = 出现卡面（`[data-type="show"]` / 卡面容器）
     * failed  = 出现内核 `scheduler preset` 报错 toast，或始终没有卡面
     * unknown = 没有 document（单测/非浏览器环境）
     */
    private watchNativeOpenOutcome(): Promise<"ready" | "failed" | "unknown"> {
        if (typeof document === "undefined") return Promise.resolve("unknown");
        const countCards = () => document.querySelectorAll('[data-type="show"], .card__main, .card__v2-session').length;
        const countPresetErrors = () => [...document.querySelectorAll(".b3-snackbar, .b3-snackbar__content")]
            .filter((el) => (el.textContent || "").includes("scheduler preset")).length;
        const baselineCards = countCards();
        const baselineErrors = countPresetErrors();
        return new Promise((resolve) => {
            const startedAt = Date.now();
            const tick = () => {
                if (countPresetErrors() > baselineErrors) {
                    resolve("failed");
                    return;
                }
                if (countCards() > baselineCards) {
                    resolve("ready");
                    return;
                }
                if (Date.now() - startedAt >= 1600) {
                    resolve("failed");
                    return;
                }
                setTimeout(tick, 120);
            };
            setTimeout(tick, 120);
        });
    }

    /** 关掉刚开出来的空白原生页签（找不到就留着，绝不误关其他页签） */
    private closeBlankNativeReviewTab(): void {
        if (typeof document === "undefined") return;
        try {
            const heads = [...document.querySelectorAll(".layout-tab-bar .item[data-type='tab-header']")]
                .filter((el) => el.classList.contains("item--focus"));
            const nativeHead = heads.find((el) => (el.getAttribute("data-initdata") || "").includes("siyuan-card"));
            (nativeHead?.querySelector(".item__close") as HTMLElement | null)?.click();
        } catch {
            // 关不掉只是多一个空白页签，不影响并集路径
        }
    }

    /**
     * WO-11：原生复习首个会话的诊断痕迹。
     *
     * 6807 实测：页面加载后第一次打开原生复习页签，老数据下内核会回
     * `flashcard entity was not found: scheduler preset []`；现在按全局/并集双路径自愈。
     * 这里只留诊断，不回退、不误报「引擎没生效」。
     */
    private noteNativeColdStart(strategy: "global" | "review-set-union" | "deck" = "deck"): void {
        lvLog("info", `[review-engine] native review tab opened (${strategy})`);
    }
    public openSetting(): void {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openSetting failed: ${err}`); });
        void this.openSettingsDialog();
    }
    public async openSettingsDialog(onSaved?: () => void, initialSection?: "imports") {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openSettingsDialog failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginSettingsDialog(this, onSaved, initialSection);
    }
    public async openDeckPicker(blockIDs: string[], opts: { skipAdd?: boolean; decks?: any[] | null; onPicked?: (deckID: string, deckName?: string) => void | Promise<void> } = {}) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openDeckPicker failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginDeckPicker(this, blockIDs, opts);
    }
    public async openQuickCard(prefillQ = "") {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openQuickCard failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginQuickCard(this, prefillQ);
    }
    public async openQuickCardFromSelection(blockID: string, selectionText: string) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openQuickCardFromSelection failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginQuickCardFromSelection(this, blockID, selectionText);
    }
    public async openOnboarding() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openOnboarding failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginOnboarding(this);
    }
    public async openHubMobileDialog(tab?: string | Record<string, unknown>) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openHubMobileDialog failed: ${err}`); });
        const res = await this.mobileDialogController.openHubMobileDialog(tab);
        this.maybeOpenOnboardingOnFlashcardsOpen();
        return res;
    }
    public openReviewMobileDialog(data?: Record<string, unknown>) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openReviewMobileDialog failed: ${err}`); });
        return this.mobileDialogController.openReviewMobileDialog(data);
    }

    // Forwarders and Business Delegations
    public fallbackSaveBlockContentVersion(blockID: string, markdown: string) {
        appendVersion(this.contentVersions, blockID, markdown, Date.now(), "editor");
        return doFallbackSaveBlockContentVersion(this, blockID, markdown);
    }
    public getDueCount(): number { return this.lastDue || (this.topbarController?.getLastDue() ?? 0); }
    public openReviewTab(options?: Record<string, unknown>): void { this.openTabOf(TAB_REVIEW, options); }
    public openDocMicroReview(): void {
        if (!this.docMicroController) this.docMicroController = setupDocMicroReview(this);
        void this.docMicroController.openPanel();
    }
    public openReviewScope(scopeKindOrKey: string, scopeIdOrCram?: string | boolean, cram = false, planId = "") { this.reviewCoordinator.openReviewScope(scopeKindOrKey, scopeIdOrCram, cram, planId); }
    public openReviewWithEntry(scope: string, cram: boolean, entry?: { entryKind: EntryKind; sourceID: string; returnPoint: string }) { this.reviewCoordinator.openReviewWithEntry(scope, cram, entry); }
    public handleQuickAction(action: string): void { handleCardsQuickAction(this, action); } public registerLaunchpadEntry(): void { registerCardsLaunchpad(this); }
    /** 顶栏直达复习开关 → 小驴罗盘钉住/收回；罗盘收敛会据此同步 display 与 data-lv-pinned */
    private syncTopbarEntryPinned(pinned: boolean): void {
        try {
            const target = pinned ? "pinned" : "docked";
            const current = lvLaunchpad.getItems().find((it: any) => it.id === "siyuan-lv-cards")?.state;
            if (current !== target) lvLaunchpad.setPluginState("siyuan-lv-cards", target);
        } catch (e) {
            lvLog("warn", `[topbar] sync launchpad pin failed: ${sanitizeLvUserError(e)}`);
        }
    }
    public ensureTopBarElement(): HTMLElement | null { return this.topbarController?.getElement() || null; }
    public refreshDueBadge(): void { this.topbarController?.refreshDueBadge(localDate(Date.now())); this.lastDue = this.topbarController?.getLastDue() ?? 0; }
    public setupBadgeTimer(): void { this.badgeReminderService.setupBadgeTimer(); } public inQuietHours(): boolean { return this.badgeReminderService.inQuietHours(); }
    public appendRevlog(entry: any): void { this.sessionService.appendRevlog(entry); } public markNativeEventHandled(keys: readonly (string | undefined | null)[], cardID?: string): void { this.sessionService.markNativeEventHandled(keys, cardID); } public rollbackRevlog(cardID?: string) { return this.sessionService.rollbackRevlog(cardID); }
    public scheduleRevlogSave() { this.sessionService.scheduleRevlogSave(); } public flushRevlogSave(options?: { syncMeta?: boolean }) { return this.sessionService.flushRevlogSave(options); }
    public async targetNotebook(): Promise<{ id: string; name: string } | null> {
        const list = await getNotebooks();
        this.encryptedNotebooks.prime(list);
        const targetID = String(this.settings.targetNotebookId ?? "").trim();
        const usable = list.filter(nb => nb?.id && !isEncryptedNotebookBlocked(nb as any)).map(nb => ({ id: String(nb.id), name: String(nb.name ?? "") }));
        const picked = resolveTargetNotebook(usable, targetID);
        if (!picked && targetID) {
            this.showNotice(tx(this.i18n, "c1254_cards_0244", "目标笔记本不可用，请重新选择"), 4000, "error");
        }
        return picked;
    }

    /** 加密笔记本准入：单本（制卡落点、复习范围）。 */
    public checkEncryptedNotebook(notebookID: string): Promise<EncryptedCheckResult> {
        return this.encryptedNotebooks.checkNotebook(notebookID);
    }

    /** 加密笔记本准入：批量块（入组、文档温故、批量操作）。 */
    public async checkEncryptedBlocks(blockIDs: readonly string[]): Promise<EncryptedCheckResult> {
        const result = await this.encryptedNotebooks.checkBlocks(blockIDs);
        if (!result.ok) return result;
        // 兜底：加密本在锁定态下 SQL 索引可能查不到 block→box，改用编辑器 DOM 的 data-notebook-id。
        const extraBlockIDs: string[] = [];
        const notebookIDs: string[] = [];
        const names: string[] = [];
        for (const blockID of blockIDs) {
            let el: Element | null = null;
            try {
                el = typeof document !== "undefined" ? document.querySelector(`.protyle-wysiwyg [data-node-id="${CSS.escape(String(blockID))}"]`) : null;
            } catch {
                el = null;
            }
            if (!el || !this.isBlockInEncryptedNotebook(el)) continue;
            const protyle = el.closest?.(".protyle") as HTMLElement | null;
            const notebookID = protyle?.getAttribute("data-notebook-id") || "";
            extraBlockIDs.push(String(blockID));
            if (notebookID && !notebookIDs.includes(notebookID)) {
                notebookIDs.push(notebookID);
                names.push(this.encryptedNotebooks.encryptedNotebookName(notebookID) || notebookID);
            }
        }
        if (extraBlockIDs.length === 0) return result;
        return { ok: false, notebookIDs, names, blockedBlockIDs: extraBlockIDs };
    }

    /** 统一提示文案；ok 时返回空串。 */
    public encryptedNotebookBlockedText(result: EncryptedCheckResult): string {
        return encryptedNotebookBlockedMessage(this.i18n, result);
    }

    /** 块菜单/块助手的同步判定：块所在 protyle 暴露 data-notebook-id（缓存未预热时放行，动作层仍会异步拦）。 */
    public isBlockInEncryptedNotebook(blockEl?: Element | null): boolean {
        try {
            const protyle = blockEl?.closest?.(".protyle") as HTMLElement | null;
            const notebookID = protyle?.getAttribute("data-notebook-id") || "";
            return this.encryptedNotebooks.isEncryptedNotebookID(notebookID);
        } catch {
            return false;
        }
    }

    /** 供复习页/选择器刷新加密标记（getNotebooks 已透传 encrypted）。 */
    public primeEncryptedNotebooks(notebooks: readonly { id: string; name: string; encrypted?: boolean; unlocked?: boolean; state?: string }[]): void {
        this.encryptedNotebooks.prime(notebooks);
    }

    public isMobileHost(): boolean {
        if ((this as any).isMobile || lvLaunchpad.isMobileFrontend()) return true;
        try { const fe = (window as any).siyuan?.getFrontend?.() ?? ""; return fe === "mobile" || fe === "browser-mobile"; } catch { return false; }
    }
    public getStarredCardIDs(): string[] {
        return [...this.starredCardIds];
    }
    public async refreshStarredCardIDsFromAttrs(): Promise<string[]> {
        try {
            const rows = await sqlQuery(
                `SELECT block_id AS id FROM attributes WHERE name = 'custom-lv-starred' AND value = 'true' LIMIT 2000`,
            );
            if (Array.isArray(rows)) {
                this.starredCardIds.clear();
                for (const row of rows) {
                    const bid = String(row?.id ?? "").trim();
                    if (bid) this.starredCardIds.add(bid);
                }
                for (const pendingId of this.pendingLegacyStarredCards) {
                    this.starredCardIds.add(pendingId);
                }
            }
        } catch { /* soft */ }
        return [...this.starredCardIds];
    }
    public async migrateLegacyStarredCards(legacyIds: string[]): Promise<{ migrated: string[]; failed: string[] }> {
        if (!Array.isArray(legacyIds) || legacyIds.length === 0) return { migrated: [], failed: [] };
        const migrated: string[] = [];
        const failed: string[] = [];
        for (const id of legacyIds) {
            const cleanId = String(id || "").trim();
            if (!cleanId) continue;
            this.starredCardIds.add(cleanId);
            try {
                await setBlockAttrs(cleanId, buildStarredAttrs(true));
                this.pendingLegacyStarredCards.delete(cleanId);
                migrated.push(cleanId);
            } catch {
                this.pendingLegacyStarredCards.add(cleanId);
                failed.push(cleanId);
            }
        }
        if (
            typeof this.storageCoordinator?.save === "function"
            && !this.storageCoordinator.isSlotReadOnly?.(SETTINGS_DATA)
        ) {
            // 槽位有值的字段显式传 true，避免「未提供证据」分支把已绑定状态写丢
            const cleaned = stripSecretsForStorage(this.settings, { boundFields: readSecretSlotBoundFields(this) });
            const payload = failed.length > 0
                ? { ...cleaned, starredCards: failed }
                : cleaned;
            try {
                await this.storageCoordinator.save(SETTINGS_DATA, payload);
            } catch {
                // settings 写盘失败时保持原配置不动
            }
        }
        return { migrated, failed };
    }
    /** 旧版考试联动卡修复（逻辑在 hub chunk）：current=当前卡，interactive=批量修复。 */
    public async legacyExamRepairOp(op: "current" | "interactive", arg?: any): Promise<any> {
        const s = await loadHubServices() as any;
        return op === "current" ? s.repairCurrentLegacyExamCard(this, arg) : s.repairLegacyExamCardsInteractive(this);
    }
    public async toggleStarCard(id: string): Promise<boolean> {
        const cleanId = String(id || "").trim();
        if (!cleanId) return false;
        const added = !this.starredCardIds.delete(cleanId);
        if (added) this.starredCardIds.add(cleanId);
        try {
            await setBlockAttrs(cleanId, buildStarredAttrs(added));
            if (!added) this.pendingLegacyStarredCards.delete(cleanId);
        } catch {}
        return added;
    }
    public async saveSettingsNow(): Promise<void> {
        this.setupBadgeTimer(); const version = ++this.settingsMutationVersion;
        this.syncBlockActionPreferences();
        const prevReminderEnabled = this.persistedSettingsSnapshot?.reminderEnabled;
        const runtimeNext = normalizeSettings(cloneStore(this.settings));
        if (prevReminderEnabled === false && runtimeNext.reminderEnabled === true) {
            try {
                lvNotify.clearCategoryMute?.("daily-review-reminder");
                lvNotify.clearCategoryMute?.("exam-milestone");
            } catch {}
        }
        const boundFields: Partial<Record<CardsSecretField, boolean>> = {};
        let bindFailed = false;
        const pendingUpdates: Partial<Record<CardsSecretSlot, string>> = {};
        const pendingFields: CardsSecretField[] = [];

        for (const field of ["aiKey", "aiFallbackKey", "ankiClientKey"] as const) {
            const slot = CARDS_SECRET_SLOTS[field];
            const configuredField = `${field}Configured` as "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured";
            const val = typeof runtimeNext[field] === "string" ? runtimeNext[field].trim() : "";
            const inSlot = readCardsSecretSlot(this, slot);
            if (val) {
                if (inSlot === val || this.secretSlotBound[field] === true) {
                    boundFields[field] = true;
                } else {
                    pendingFields.push(field);
                    pendingUpdates[slot] = val;
                }
            } else {
                // 无明文时以槽位为准（topic#108）：槽位有值 → 持久化 true；确认空 → 清掉旧 true。
                // 读不到密钥表则不填，交给 stripSecretsForStorage 的未知分支（不会盖章 true）。
                const slotState = readCardsSecretSlotState(this, slot);
                if (slotState.value) {
                    boundFields[field] = true;
                    runtimeNext[configuredField] = true;
                } else if (slotState.available) {
                    boundFields[field] = false;
                    runtimeNext[configuredField] = false;
                }
            }
        }

        if (pendingFields.length > 0) {
            const bindRes = await bindCardsSecretSlots({
                updates: pendingUpdates,
                host: (this as any).secretHost ?? (this as any).host,
                fetchFn: (this as any).secretFetchFn ?? (this as any).fetchFn,
                plugin: this,
            });
            for (const field of pendingFields) {
                const configuredField = `${field}Configured` as "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured";
                if (bindRes.ok) {
                    boundFields[field] = true;
                    this.secretSlotBound[field] = true;
                    runtimeNext[configuredField] = true;
                } else {
                    boundFields[field] = false;
                    this.secretSlotBound[field] = false;
                    runtimeNext[configuredField] = false;
                    bindFailed = true;
                }
            }
        }

        const persistedBase = stripSecretsForStorage(runtimeNext, { boundFields });
        const persistedNext = this.pendingLegacyStarredCards.size > 0
            ? { ...persistedBase, starredCards: [...this.pendingLegacyStarredCards] }
            : persistedBase;
        try {
            await this.storageCoordinator.save(SETTINGS_DATA, persistedNext);
            if (bindFailed) {
                const i18n: any = this.i18n;
                this.showNotice(String((i18n && i18n.secretBindFailedMemoryOnly) || ""), 4500, "error");
            }
            if (version === this.settingsMutationVersion) {
                this.settings = normalizeSettings(cloneStore(runtimeNext));
                this.persistedSettingsSnapshot = cloneStore(runtimeNext);
            }
            // 设置页点「确定」后立即生效：开关打开→顶栏出现可点入口；关闭→收回罗盘。
            this.topbarController?.applyTopbarVisibility();
            try { (this.eventBus as any).emit(LV_EVENTS.settingsChanged, settingsChangedEvent()); } catch {}
            this.scheduleVaultAutoBackup();
        } catch (e) {
            if (version === this.settingsMutationVersion && this.persistedSettingsSnapshot) {
                this.settings = normalizeSettings(cloneStore(this.persistedSettingsSnapshot)); this.setupBadgeTimer();
                this.topbarController?.applyTopbarVisibility();
            }
            throw e;
        }
    }
    public saveSettingsSoon() { if (this.settingsSaveTimer) clearTimeout(this.settingsSaveTimer); this.settingsSaveTimer = setTimeout(() => { this.settingsSaveTimer = null; void this.saveSettingsNow(); }, 1200); }
    public markOnboarded() { if (!this.settings.onboarded) { this.settings.onboarded = true; this.saveSettingsSoon(); } }
    public async hasValidOcclusionCard(blockID: string, markdown?: string): Promise<boolean> {
        const text = markdown ?? (await getBlockDOM(blockID)) ?? ""; return hasImageContent(text) || text.includes('data-type="img"');
    }
    public openSiYuanTarget(docOrBlockId: string, zoomIn = false): void {
        if (!docOrBlockId) return; this.mobileDialogController.closeAll();
        if (this.isMobileHost()) { this.hostBridge.openMobileFile(this.app, docOrBlockId, ["cb-get-focus", "cb-get-hl"]); return; }
        void this.hostBridge.openTab({ app: this.app, doc: zoomIn ? { id: docOrBlockId, zoomIn: true } : { id: docOrBlockId } });
    }
    public togglePresentationPrivacy() {
        const state = this.presentationPrivacyController.getState();
        if (state.enabled) {
            // 先退出再提示：退出后抑制规则已经不生效，用户一定能看到「已退出」
            this.presentationPrivacyController.exit();
            this.showNotice(String(this.i18n.presentationPrivacyTipExited), 2500, "info");
            return;
        }
        // 先提示再进入：进入后非致命通知会被抑制（防录屏泄露），开关自身的状态回执必须照常显示
        this.showNotice(String(this.i18n.presentationPrivacyTipActive), 3500, "info");
        this.presentationPrivacyController.enter("screen-sharing");
    }
    public async openOrCreateDynamicBoardDoc(): Promise<string> { const mod = await ensureDialogExtrasModule(); return mod.openOrCreateDynamicBoardDoc(this); }
    public async openCardQuestionDialog(blockID?: string) { const mod = await ensureEditorQaModule(); return mod.openPluginCardQuestionDialog(this, blockID); }
    public openActiveBlockQuestionDialog() {
        void ensureEditorQaModule().then((mod) => mod.openPluginActiveBlockQuestionDialog(this)).catch((err) => this.reportDialogOpenFailure("openActiveBlockQuestionDialog", err));
    }
    public openActiveBlockActionCenter() {
        void ensureEditorQaModule().then((mod) => mod.openPluginActiveBlockActionCenter(this)).catch((err) => this.reportDialogOpenFailure("openActiveBlockActionCenter", err));
    }
    public async openBlockActionCenter(b: string, a: HTMLElement) { const mod = await ensureEditorQaModule(); return mod.openPluginBlockActionCenter(this, b, a); }
    public async makeClozeCard(b: string, r?: Range | null, t?: string, batchIDs?: string[]) { const mod = await ensureEditorQaModule(); return mod.makePluginClozeCard(this, b, r, t, batchIDs); }
    public async openOcclusionEditor(b: string, d: string) { const mod = await ensureEditorQaModule(); return mod.openPluginOcclusionEditor(this, b, d); }
    public async makeSuperblockCard(b?: string, batchIDs?: string[]) { const mod = await ensureEditorQaModule(); return mod.makePluginSuperblockCard(this, b, batchIDs); }
    public async mergeAttrQaCard(b?: string, batchIDs?: string[]) { const mod = await ensureEditorQaModule(); return mod.makePluginMergedAttrQaCard(this, b, batchIDs); }
    public async removeCardsFromDeck(ids: string[], deckID?: string) { const mod = await ensureEditorQaModule(); return mod.removePluginCardsFromDeck(this, ids, deckID); }
    public addDocToReview(id: string) { return this.editorMenuListeners?.addDocToReview(id); }
    public removeDocFromReview(id: string) { return this.editorMenuListeners?.removeDocFromReview(id); }
    public async openAIWizard(s = "", c?: () => void) {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openAIWizard failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginAIWizard(this, s, c);
    }
    /**
     * WO-12：打开「制卡增强」面板（公式局部挖空 / ::: 双向双卡）。
     * 只允许 shell 侧调用：hub chunk 没有 dialogs chunk 的弹窗挂载器。
     */
    public async openFormulaDualTool(mode: "formula" | "dual" = "formula") {
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginFormulaDualTool(this, mode);
    }

    public async openMarkerCards() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openMarkerCards failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginMarkerCards(this);
    }
    public async openChallenge() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openChallenge failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginChallenge(this);
    }
    public async openPairing() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openPairing failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginPairing(this);
    }
    public async openRepairDrill() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openRepairDrill failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.openPluginRepairDrill(this);
    }
    public async openHelpDoc() { const mod = await ensureDialogExtrasModule(); return mod.openPluginHelpDoc(this); }
    public async createSampleWorkspace() { const mod = await ensureDialogExtrasModule(); return mod.createSampleWorkspace(this); }

    /** T-P1-09：顶栏常驻「一键清空体验沙盒」入口，仅沙盒激活时出现。 */
    public syncSandboxTopbar(): void {
        try {
            const active = isSandboxActive();
            if (active && !this.sandboxTopbarElement) {
                this.addIcons(TopbarController.ICON_SVG);
                this.sandboxTopbarElement = this.addTopBar({
                    id: SANDBOX_TOPBAR_ID,
                    icon: "iconLvCards",
                    title: String(this.i18n.sandboxTopbarClear ?? "清空体验沙盒"),
                    position: "right",
                    callback: () => { void this.clearExperienceSandbox(); },
                });
            } else if (!active && this.sandboxTopbarElement) {
                try { this.removeTopBar(SANDBOX_TOPBAR_ID); } catch { /* ignore */ }
                this.sandboxTopbarElement = null;
            }
        } catch (e) {
            lvLog("warn", "[sandbox] sync topbar failed: " + sanitizeLvUserError(e));
        }
    }

    /** T-P1-09：一键进入/清空 30 秒体验沙盒（流程在 hub 懒加载块，避免放大主包）。 */
    public async enterExperienceSandbox(): Promise<boolean> {
        const svc: any = await loadHubServices();
        return svc.runEnterSandbox(this, loadHubServices);
    }

    public async clearExperienceSandbox(): Promise<boolean> {
        const svc: any = await loadHubServices();
        return svc.runClearSandbox(this, loadHubServices);
    }

    // WO-13：命令面板入口（不与 tab 生命周期耦合；数据读取在 export-actions 内完成）
    public openAnkiExport() { return this.runDialogsExportAction("anki-export", "openAnkiExport"); }
    public openPrintSheet() { return this.runDialogsExportAction("print-sheet", "openPrintSheet"); }
    public openTemplateEditor() { return this.runDialogsExportAction("template-editor", "openTemplateEditor"); }
    public openExternalImport() { return this.runDialogsExportAction("external-import", "openExternalImport"); }
    private async runDialogsExportAction(kind: string, key: "openAnkiExport" | "openPrintSheet" | "openTemplateEditor" | "openExternalImport"): Promise<void> {
        try {
            const mod = await loadDialogsModule();
            const action = mod[key];
            if (typeof action !== "function") throw new Error(`lv dialogs chunk missing action: ${key}`);
            await action(this);
        } catch (e) {
            await reportDialogOpenFailureLazy(this, kind, e);
        }
    }
    public async copyDiagnostics() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on copyDiagnostics failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        return mod.copyDiagnostics(this);
    }
    public async openPalette() {
        void this.ensureTier2Loaded().catch((err) => { lvLog("warn", `[storage] ensureTier2Loaded on openPalette failed: ${err}`); });
        const mod = await ensureDialogExtrasModule();
        if (this.isUnloading || this.isUnloaded) return;
        return mod.openPluginPalette(this);
    }
    public showTopbarMenu(menu: subMenu) {
        appendPluginTopbarMenuItems(buildPluginTopbarMenuProps(this), menu as any);
    }
    public receiveExtract(envelope: ExtractEnvelope) { return receiveCardsExtract(this, envelope); }
    public createExternalAtomicCard(input: IntakeInput) { return createCardsExternalAtomicCard(this, input); }
    public createAICards(cards: any, deckID: string, deckName: string, jobId: string, sourceMeta?: any) {
        return this.aiCardService.createAICards(cards, deckID, deckName, jobId, sourceMeta);
    }
    public getUnfinishedAIJob() { return this.aiCardService.getUnfinishedAIJob(); }
    public aiProviderTargets(): string[] {
        return this.aiCardService.aiProviderTargets();
    }
    private inboxListeners = new Set<() => void>();
    public subscribeInbox(cb: () => void): () => void { this.inboxListeners.add(cb); return () => { this.inboxListeners.delete(cb); }; }
    public notifyInboxChanged(): void {
        for (const cb of this.inboxListeners) { try { cb(); } catch {} }
        try { (this.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent([INBOX_DATA])); } catch {}
    }
    public async addInboxItems(docIDs: string[]) { await this.mutateInbox(inbox => { for (const id of docIDs) addInboxItem(inbox, id); }); this.notifyInboxChanged(); }
    public toastStorageFail(): never { this.showStorageFail(); throw new Error(String(this.i18n.storageWriteFail)); }
    public showStorageFail() { this.showNotice(String(this.i18n.storageWriteFail), 3500, "error"); }
    public reloadLocalStoresBounded(files: string[] = [], options?: { discardPending?: boolean }) { return this.sessionService.reloadLocalStoresBounded(files, options); }
    public bindExamPlansSync() { this.deckExamSyncService.bind(); } public unbindExamPlansSync() { this.deckExamSyncService.unbind(); }
    public bindMcpCardsSync() { this.mcpCardSyncService.bind(); } public unbindMcpCardsSync() { this.mcpCardSyncService.unbind(); }
    public initEditorQaService(): void {
        if (this.isEditorQaServiceStarted) return;
        this.isEditorQaServiceStarted = true;
        const generation = ++this.editorQaInitGeneration;
        void ensureEditorQaModule().then((mod) => {
            if (!this.isEditorQaServiceStarted || generation !== this.editorQaInitGeneration || this.isUnloading || this.isUnloaded) return;
            this.editorQaService = mod.setupEditorQaIntegration(this);
            if (!this.isEditorQaServiceStarted || this.isUnloading || this.isUnloaded) {
                this.editorQaService?.dispose?.();
                this.editorQaService = undefined;
            }
        }).catch((err) => {
            if (generation === this.editorQaInitGeneration) this.isEditorQaServiceStarted = false;
            lvLog("warn", `[editor-qa] lazy chunk init failed: ${sanitizeLvUserError(err)}`);
        });
    }
    public reportDialogOpenFailure(title: string, err: unknown) {
        void reportDialogOpenFailureLazy(this, title, err);
    }
    public getRevlogBlockIndex(): { reviewedSet: Set<string>; lapsesMap: Record<string, number> } {
        return getPluginRevlogBlockIndex(this);
    }
    public scheduleVaultAutoBackup(): void {
        if (this.isUnloading || this.isUnloaded) return;
        try { lvSnapshotVault.scheduleAutoBackup("siyuan-lv-cards"); } catch {}
    }
    /**
     * 3.9 统一卡源探测：仅 V2 Active 且块索引未命中时，用 queryCards 的
     * blockID → primaryBlockID 精确定位 V2 新卡（不引入 lazy chunk 依赖）。
     */
    public async probeV2CardBlockByQuery(blockID: string): Promise<boolean | null> {
        if (this.flashcardV2?.state !== "Active" || this.isUnloading || this.isUnloaded) return null;
        const id = String(blockID || "").trim();
        if (!id || typeof fetch !== "function") return null;
        const options = {
            now: Date.now(),
            includeInactive: false,
            includeSuspended: true,
            includeBuried: true,
            includePaused: true,
            groupBySource: false,
            limit: 5,
            offset: 0,
        };
        const queryOne = async (field: "blockID" | "primaryBlockID"): Promise<boolean | null> => {
            const linked = createLinkedTimeoutSignal(null, 1500);
            try {
                const res = await fetch("/api/flashcard/queryCards", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        query: { version: 1, root: { operator: "predicate", field, comparator: "equal", value: id } },
                        options,
                    }),
                    signal: linked.signal,
                });
                if (!res.ok || this.isUnloading || this.isUnloaded) return null;
                const resp: any = await res.json();
                if (!resp || resp.code !== 0) return null;
                const cards = Array.isArray(resp.data?.cards) ? resp.data.cards : [];
                return cards.length > 0;
            } catch {
                return null;
            } finally {
                linked.cleanup();
            }
        };
        const byBlock = await queryOne("blockID");
        if (byBlock === true) return true;
        if (byBlock === null) return null;
        return queryOne("primaryBlockID");
    }

    public async refreshV2SourceIndexSoon(): Promise<void> {        if (this.flashcardV2?.state !== "Active" || this.isUnloading || this.isUnloaded) return;
        await this.v2SourceIndex.ensureFresh(async (offset, limit) => {
            if (this.isUnloading || this.isUnloaded) return null;
            if (typeof fetch !== "function") return null;
            const outer = typeof AbortController !== "undefined" ? new AbortController() : null;
            const linked = createLinkedTimeoutSignal(outer?.signal, 8000);
            const abortOnUnload = () => { try { outer?.abort(); } catch {} };
            const disposeAbort = typeof this.disposerRegistry?.register === "function"
                ? this.disposerRegistry.register(abortOnUnload)
                : null;
            try {
                const res = await fetch("/api/flashcard/queryCards", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        options: { now: Date.now(), includeInactive: false, includeSuspended: true, includeBuried: true, includePaused: true, groupBySource: true, limit, offset },
                    }),
                    signal: linked.signal,
                });
                if (!res.ok || this.isUnloading || this.isUnloaded) return null;
                const resp: any = await res.json();
                return resp && resp.code === 0 ? resp.data : null;
            } catch {
                return null;
            } finally {
                linked.cleanup();
                if (typeof disposeAbort === "function") disposeAbort();
            }
        });
    }
}
