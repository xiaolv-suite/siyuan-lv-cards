<script lang="ts">
    import { onMount } from "svelte";
    import { safeCopyText } from "@/libs/core/lv-window-bus";
    import { tx } from "@/libs/i18n-tx";
    import type { App } from "siyuan";
    import { getRiffDecks, getRiffCards, type RiffDeck } from "@/api/riff";
    import { listDecksDualTrack, summarizeV2OverviewDualTrack, getV2MigrationNotice, hasV2TransportAvailable, fetchV2CardBlockIDs, fetchV2StatisticsSafe, queryCardsDualTrack } from "@/api/v2-adapter";
    import { normalizeReviewEngine, type ReviewEngineMode } from "@/core/settings";
    import { type FlashcardV2State } from "@/api/v2-contract";
    import { dueCache } from "@/api/due-shared";
    import { isSessionLive, type EndReason } from "@/core/session-state";
    import { requestDocReview } from "@/core/doc-review-intent";
import { presentationPrivacy, subscribePresentationPrivacy, presentationFilterTargetName } from "@/core/presentation-privacy";
    import { decideTodayAction } from "@/core/today-decision";
    import { sqlQuery } from "@/api/siyuan";
    import { buildDocReviewQuerySql, parseDocReviewItem } from "@/core/document-review";
    import { type MigrationStatus } from "@/api/flashcardV2";
    import { calcStreak, lastNDays, localDate, type RevlogData } from "@/core/revlog";
    import { computeWeekOverview } from "@/core/report-writer";
    import { showMessage } from "@/libs/notice";
    import { friendlyError } from "@/api/errors";
    import { retryOnSyncLock } from "@/core/sync-retry";
    import { findDormantKnowledgeBlocks, type DormantKnowledgeCandidate } from "@/core/dormant-knowledge";
    import { loadPinnedDeckIds, sortDecksWithPins, clusterDecksBySlash, getDeckEcosystemBadge } from "@/core/deck-management";
    import { getBridgeSafely, openExamModuleSafely } from "@/libs/ecosystem-bridge-kit";
    import LvPage from "./kit/LvPage.svelte";
    import LvSection from "./kit/LvSection.svelte";
    import LvStat from "./kit/LvStat.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvError from "./kit/LvError.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import LvSegmented from "./kit/LvSegmented.svelte";
    import { lvConfirm } from "./kit/lvConfirm";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";
    import TodayLoadPlan from "./today-load-plan.svelte";
    import SmartDeckDialog from "./SmartDeckDialog.svelte";
    import type { SmartDeckRule } from "@/core/smart-deck";
    import { buildTodayLoadSummary, buildWeekLoadPlan, buildWeekLoadPlanFromV2Stats, countOverdueCards, type WeekLoadPlan } from "@/core/weekly-load-plan";
    import type { ForecastCardInput } from "@/core/forecast";

    let pageRootEl = $state<HTMLElement | null>(null);

    export interface DashboardCtx {
        i18n: Record<string, any>;
        app: App;
        /** 2026-12-10 走查修复（P1-1）：功能模块开关，用于裁剪复习/制卡入口 */
        modules?: Record<string, boolean> | null;
        openDoc?: (id: string, zoomIn?: boolean) => void;
        getRevlog: () => RevlogData;
        getV2Status: () => MigrationStatus | null;
        getV2State?: () => FlashcardV2State | null;
        getV2SourceBlockIDs?: () => ReadonlySet<string> | undefined;
        getDailyTargets: () => { new: number; review: number };
        openReview: (options?: { scope?: string; cram?: boolean; smartDeckId?: string }) => void;
        /** 启动指定卡包/范围复习 */
        openReviewScope?: (scopeKey: string, cram?: boolean) => void;
        /** R56 智能牌组规则与保存（宿主设置持久化；缺省时入口隐藏） */
        getSmartDecks?: () => SmartDeckRule[];
        saveSmartDecks?: (rules: SmartDeckRule[]) => Promise<void> | void;
        getDeckParentMap?: () => Record<string, string>;
        /** 空库时的直接制卡入口；与上手引导并列，避免新用户只能先看说明。 */
        openQuickCard?: () => void;
        openManagerDeck?: (deckID: string, deckName: string) => void;
        openManager: () => void;
        openOnboarding: () => void;
        /** T-P1-09：30 秒可逆体验沙盒（默认关闭；仅按沙盒标记清理） */
        isSandboxActive?: () => boolean;
        enterSandbox?: () => Promise<void> | void;
        clearSandbox?: () => Promise<void> | void;
        getAIBatches: () => { id: string; date: string; deckID: string; blockIDs: string[]; tokens?: number }[];
        getLeechCards: () => { blockID: string; lapses: number }[];
        rewriteWithAI: (blockID: string) => void;
        writeReportDoc: (md: string) => Promise<void>;
        getExamCountdown: () => { name: string; days: number } | null;
        /** 订阅会话完成事件（549）：复习结束后跨页签刷新总览，返回取消函数 */
        onSessionFinished?: (cb: () => void) => () => void;
        /** 订阅评分事件（AT-11）：原生/插件两路评分统一经此失效统计缓存，返回取消函数 */
        onReviewed?: (cb: () => void) => () => void;
        /** 订阅跨前端存储重载事件：同步/其他窗口写入后刷新当前总览 */
        onStoresChanged?: (cb: () => void) => () => void;
        /** 文档维度覆盖（AQ-12）：块归属查内核后聚合；null=查询失败隐藏 */
        getDocCoverage?: () => Promise<{ docs: { docID: string; title: string; seen: number }[]; unattributed: number } | null>;
        /** 未完成的 AI 导入（ADR-7）：null=无 */
        getUnfinishedAIJob?: () => { id: string; done: number; total: number } | null;
        /** 打开 AI 向导（未完成导入的续传入口在其中） */
        openAIWizard?: () => void;
        /** 热力图范围周数（439） */
        getHeatmapWeeks: () => number;
        /** BJ-1：能力分布统计（基于已登记知识对象实例；口径=插件侧标注覆盖） */
        getCapabilityShare?: () => { cap: string; count: number; pct: number }[];
        /** BJ-4：错误原因分布统计（遗忘卡标注；口径=当日或全量） */
        getErrorReasonStats?: () => { reason: string; count: number }[];
        /** T01 今日行动 hero（docs/39 批 2）：当日会话状态（续场判断；可缺省） */
        getSessionState?: () => { date: string; reviewedIDs?: string[]; skippedIDs?: string[]; counters: { new: number; review: number; forget: number; skip: number }; endReason?: EndReason | null; completed?: boolean };
        /** 清空/重置本场未完成会话进度 */
        clearSessionState?: () => void;
        /** T01 可用时间（docs/40）：hero 选择落偏好，复习开场默认预算 */
        getSessionBudget?: () => number;
        setSessionBudget?: (min: number) => void;
        /** T01 深度统计展开态持久化 */
        getDeepStatsOpen?: () => boolean;
        setDeepStatsOpen?: (open: boolean) => void;
        /** T08 待处理聚合（docs/40 批 5 简化版） */
        getInboxOpenCount?: () => number;
        getSuspendedCount?: () => number;
        getMaintenanceDebtCount?: () => number;
        restoreSuspendedToday?: () => Promise<number>;
        /** 直达 hub 其他页签（收件箱等） */
        openHubTab?: (id: string) => void;
        /** 打开卡组选择弹窗（选择卡组后直接进入该卡组复习）；缺省时回退到卡组页签/我的卡组定位 */
        openDeckPicker?: () => void;
        /** 沉睡知识批量收纳进材料收件箱 */
        enrollDormantBlocks?: (blockIDs: string[]) => Promise<number>;
        /** 把可信的今日到期数同步给 Hub 导航；读取开始/失败时传 null，避免显示过期数字。 */
        onDueCount?: (count: number | null) => void;
        /** WO-11：复习引擎形态（缺省时回落到宿主 settings.reviewEngine，再回落到 plugin） */
        getReviewEngine?: () => ReviewEngineMode | string | null | undefined;
        /** WO-11：引擎切换的宿主落盘钩子；缺省时由宿主单例 settings 直接持久化 */
        onReviewEngineChange?: (mode: ReviewEngineMode) => void;
    }

    let { ctx }: { ctx: DashboardCtx } = $props();
    const t = $derived(ctx.i18n);
    /** 2026-12-10 走查修复（P1-1）：模块开关未传时视为全开 */
    const moduleOn = (id: string) => !ctx.modules || ctx.modules[id] !== false;

    let loading = $state(true);
    let sandboxBusy = $state(false);
    const sandboxActive = $derived(ctx.isSandboxActive?.() ?? false);
    async function handleEnterSandbox() {
        if (sandboxBusy || !ctx.enterSandbox) return;
        sandboxBusy = true;
        try {
            await ctx.enterSandbox();
            await refresh();
        } finally {
            sandboxBusy = false;
        }
    }
    async function handleClearSandbox() {
        if (sandboxBusy || !ctx.clearSandbox) return;
        sandboxBusy = true;
        try {
            await ctx.clearSandbox();
            await refresh();
        } finally {
            sandboxBusy = false;
        }
    }
    let smartDeckRules = $state<SmartDeckRule[]>([]);
    let smartDeckV2State = $state<FlashcardV2State | null>(null);
    let showSmartDeckDialog = $state(false);
    const txSmart = $derived.by(() => (key: string, fallback: string): string => {
        const value = t && typeof t === "object" ? (t as Record<string, unknown>)[key] : undefined;
        return typeof value === "string" && value ? value : fallback;
    });
    let decks: RiffDeck[] = $state([]);
    let pinnedDeckIds = $state<string[]>(loadPinnedDeckIds());
    let showAllEmptyDecks = $state(false);
    let showAllClusters = $state(false);
    const activeDecks = $derived(decks.filter(d => (d.size ?? 0) > 0));
    const emptyDecks = $derived(decks.filter(d => (d.size ?? 0) === 0));
    const displayedDecks = $derived.by(() => {
        const base = (activeDecks.length > 0 && !showAllEmptyDecks) ? activeDecks : decks;
        return sortDecksWithPins(base, pinnedDeckIds);
    });
    // CF-02: 今日卡组列表按斜杠分级树状聚类与折叠
    let collapsedClusters = $state<Set<string>>(new Set());
    function toggleCluster(prefix: string) {
        const next = new Set(collapsedClusters);
        if (next.has(prefix)) {
            next.delete(prefix);
        } else {
            next.add(prefix);
        }
        collapsedClusters = next;
    }
    const clusteredDecks = $derived(clusterDecksBySlash(displayedDecks));
    const visibleClusters = $derived(showAllClusters ? clusteredDecks : clusteredDecks.slice(0, 8));
    let dueCount = $state(0);
    let newCount = $state(0);
    /** 冲突卡口径（与总览待学口径同源）：内核 startSession 不会把未解决冲突的卡片排入复习队列。 */
    let conflictCards = $state(0);
    let conflictDueCount = $state(0);
    // T01（docs/39 批 2）：今日行动 hero——当日未收场会话可「继续本场」；深度统计默认展开
    let sessReps = $state(0);
    let sessLive = $state(false);
    // T01 可用时间（docs/40）：hero 选择，落偏好并在复习开场生效
    let sessionBudget = $state(15);
    const BUDGET_CHOICES = [0, 5, 15, 30, 60] as const;
    // WO-11：复习引擎双形态（小驴沉浸工作台 / 思源 3.9 原生复习伴侣）。
    // 事实源是宿主 settings.reviewEngine（设置页与首页共用同一字段），切换即时落盘、即时生效。
    let reviewEngine = $state<ReviewEngineMode>("plugin");
    const REVIEW_ENGINE_OPTIONS: { value: string; label: string; title?: string }[] = [
        { value: "plugin", label: "小驴工作台", title: "小驴沉浸工作台复习：卡片、统计与打卡都在插件内完成" },
        { value: "native", label: "思源原生", title: "思源 3.9 原生复习：评分事件仍回流插件统计与打卡（伴侣模式）" },
    ];

    /** 宿主插件单例（index.ts onload 挂在 window.__lvCardsPlugin）；测试/独立挂载时可能不存在 */
    function hostPlugin(): any {
        try {
            return (globalThis as any)?.__lvCardsPlugin ?? null;
        } catch {
            return null;
        }
    }

    function readReviewEngine(): ReviewEngineMode {
        try {
            const fromCtx = ctx.getReviewEngine?.();
            if (fromCtx != null) return normalizeReviewEngine(fromCtx);
        } catch {}
        return normalizeReviewEngine(hostPlugin()?.settings?.reviewEngine);
    }

    /**
     * 切换复习引擎：先落本地（即时生效），再持久化到宿主 settings。
     * 持久化失败只提示不阻断——下次进入仍读到旧值，用户可重试。
     */
    function switchReviewEngine(raw: string): void {
        const next = normalizeReviewEngine(raw);
        if (next === reviewEngine) return;
        reviewEngine = next;
        let persisted = false;
        try {
            if (typeof ctx.onReviewEngineChange === "function") {
                ctx.onReviewEngineChange(next);
                persisted = true;
            } else {
                const host = hostPlugin();
                if (host?.settings) {
                    host.settings.reviewEngine = next;
                    if (typeof host.saveSettingsSoon === "function") {
                        host.saveSettingsSoon();
                        persisted = true;
                    } else if (typeof host.saveSettingsNow === "function") {
                        void Promise.resolve(host.saveSettingsNow()).catch(() => {});
                        persisted = true;
                    }
                }
            }
        } catch {
            persisted = false;
        }
        const text = next === "native"
            ? "复习引擎已切换到「思源 3.9 原生复习」：评分会回流小驴统计与打卡，不重复记账"
            : "复习引擎已切换到「小驴沉浸工作台」";
        showMessage(persisted ? text : text + tx(t, "c1254_cards_0253", "（设置未能保存，请重试）"), persisted ? 2400 : 3600, "info");
    }

    /**
     * 复习开场统一入口。
     * 引擎分流只有一处：宿主 `openTabOf`（WO-11 中央入口，按 settings.reviewEngine 决定
     * 原生复习面板还是插件工作台，并在打不开/范围不支持时回退并提示）。
     * 首页只负责把范围传对该入口，同时把 UI 状态对齐到宿主事实源。
     */
    function startReview(options: { deckID?: string; cram?: boolean } = {}): void {
        const { deckID, cram = false } = options;
        // 以宿主 settings 为唯一事实源：设置页刚改过、本页还没重挂载时也不会用旧的形态开场
        const engine = readReviewEngine();
        if (engine !== reviewEngine) reviewEngine = engine;
        if (deckID) {
            if (ctx.openReviewScope) ctx.openReviewScope(`deck:${deckID}`, cram);
            else ctx.openReview({ scope: `deck:${deckID}`, cram });
            return;
        }
        if (cram) {
            if (ctx.openReviewScope) ctx.openReviewScope("all", true);
            else ctx.openReview({ scope: "all", cram: true });
            return;
        }
        ctx.openReview();
    }
    // 本地日期跨午夜后驱动页眉与本周视图重算；避免长时间驻留时“今日”停在前一天。
    let dayTick = $state(Date.now());
    let dayBoundaryTimer: ReturnType<typeof setTimeout> | null = null;
    // T08 待处理聚合（docs/40 批 5 简化版）：疑问/暂停/续传
    let inboxOpen = $state(0);
    let suspended = $state(0);
    let suspendedRestoreBusy = $state(false);
    let suspendedRestoreError = $state("");
    let dormantCount = $state(0);
    let dormantCandidates = $state<DormantKnowledgeCandidate[]>([]);
    let dormantAwakening = $state(false);
    let dormantOffset = $state(0);
    let dormantHasMore = $state(false);
    let dormantLoading = $state(false);
    let dormantSeq = 0;

    async function scanDormantKnowledge(targetOffset = dormantOffset) {
        const seq = ++dormantSeq;
        dormantLoading = true;
        try {
            let offset = Math.max(0, targetOffset);
            let foundCandidates: DormantKnowledgeCandidate[] = [];
            let hasMore = false;
            const pageLimit = 10;
            const sqlBatch = 30;
            // 若前 30 条均为代码块/行内代码等号或已制卡块，最多顺延 3 批继续探测，防止代码块饿死休眠扫描
            for (let attempt = 0; attempt < 3; attempt++) {
                const rows = await sqlQuery(
                    `SELECT id, type, markdown, ial FROM blocks WHERE type != 'c' AND markdown GLOB '*==*==*' AND ial NOT LIKE '%custom-riff-decks%' AND ial NOT LIKE '%custom-lv-question%' ORDER BY updated DESC LIMIT ${sqlBatch} OFFSET ${offset}`,
                );
                if (seq !== dormantSeq) return;
                if (!Array.isArray(rows) || rows.length === 0) {
                    hasMore = false;
                    break;
                }
                const mapped = rows.map((r: any) => ({
                    id: String(r.id ?? ""),
                    type: r.type ? String(r.type) : undefined,
                    markdown: String(r.markdown ?? ""),
                    ial: typeof r.ial === "string" ? r.ial : (r.ial ? JSON.stringify(r.ial) : ""),
                }));
                // 3.9 V2 新卡不写旧 IAL：索引之外再用 queryCards(blockID) 精确补齐。
                let v2SourceBlockIDs = ctx.getV2SourceBlockIDs?.();
                if (ctx.getV2State?.() === "Active") {
                    const queried = await fetchV2CardBlockIDs(mapped.map(b => b.id)).catch(() => new Set<string>());
                    if (queried.size > 0) {
                        const merged = new Set(v2SourceBlockIDs ?? []);
                        for (const id of queried) merged.add(id);
                        v2SourceBlockIDs = merged;
                    }
                }
                const candidates = findDormantKnowledgeBlocks(mapped, pageLimit, v2SourceBlockIDs);
                if (candidates.length > 0 || rows.length < sqlBatch) {
                    foundCandidates = candidates;
                    hasMore = rows.length >= sqlBatch;
                    break;
                }
                offset += sqlBatch;
            }
            if (seq !== dormantSeq) return;
            dormantOffset = offset;
            dormantCandidates = foundCandidates;
            dormantCount = foundCandidates.length;
            dormantHasMore = hasMore;
        } catch {
            if (seq === dormantSeq) {
                dormantCandidates = [];
                dormantCount = 0;
                dormantHasMore = false;
            }
        } finally {
            if (seq === dormantSeq) dormantLoading = false;
        }
    }

    function nextDormantBatch() {
        if (dormantLoading) return;
        void scanDormantKnowledge(dormantOffset + 30);
    }

    function prevDormantBatch() {
        if (dormantLoading || dormantOffset <= 0) return;
        void scanDormantKnowledge(Math.max(0, dormantOffset - 30));
    }

    async function awakenDormantKnowledge() {
        if (dormantAwakening || dormantCandidates.length === 0) return;
        dormantAwakening = true;
        try {
            if (ctx.enrollDormantBlocks) {
                const count = await ctx.enrollDormantBlocks(dormantCandidates.map(c => c.blockID));
                showMessage(t.dashboard.dormantEnrolled.replace("${n}", String(count)), 2500, "info");
                dormantCount = 0;
                dormantCandidates = [];
                ctx.openHubTab?.("inbox");
            } else if (ctx.openHubTab) {
                ctx.openHubTab("inbox");
            } else if (ctx.openQuickCard) {
                ctx.openQuickCard();
            }
        } catch (e: any) {
            showMessage(friendlyError(e, t), 3000, "error");
        } finally {
            dormantAwakening = false;
        }
    }
    // 页眉日期（R53 .page-head eyebrow 口径）：本地日期 YYYY.MM.DD
    function heroDateText(): string {
        void dayTick;
        const d = new Date();
        return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`;
    }
    let oldCount = $state(0);
    let streak = $state(0);
    let todayReview = $state(0);
    let dueDocCount = $state(0);
    /** 未完成的 AI 导入（ADR-7）：null=无 */
    let unfinishedAI = $state<{ id: string; done: number; total: number } | null>(null);
    let totalCards = $state(0);
    let heat: { date: string; stat: { new: number; review: number; forget: number } }[] = $state([]);
    let errorMsg = $state("");
    let syncWaitingMsg = $state("");
    let hasLoadedSnapshot = $state(false);
    let lastSuccessfulAt = $state(0);
    let examChip = $state<{ name: string; days: number } | null>(null);
    let targets = $state({ new: 0, review: 0 });
    let overdueCount = $state(0);
    let weekLoad = $state<WeekLoadPlan | null>(null);
    let weekLoadLoading = $state(false);

    /** 数字滚动统一由 LvStat 的 animate 承担（reduced-motion 直落） */
    function targetPct(): number {
        const target = targets.review;
        if (target <= 0) {
            return -1;
        }
        return Math.min(100, Math.round((todayReview / target) * 100));
    }

    const todayDecision = $derived.by(() => {
        // 宿主的本地存储 getter 本身不是响应式源，每次成功快照和跨日后重新判定。
        void lastSuccessfulAt;
        void dayTick;
        const revlog = ctx.getRevlog();
        const lastEntry = revlog?.entries?.[revlog.entries.length - 1];
        const daysGap = lastEntry?.ts ? Math.floor((Date.now() - lastEntry.ts) / 86400000) : null;
        const maintDebt = ctx.getMaintenanceDebtCount ? ctx.getMaintenanceDebtCount() : 0;
        return decideTodayAction({
            dueCount,
            unknownDue: Boolean(errorMsg),
            hasLiveSession: sessLive,
            sessionReviewedCount: sessReps,
            daysGap,
            inboxCount: inboxOpen,
            maintenanceDebtCount: maintDebt,
            suspendedCount: suspended,
        }, t);
    });

    const todayLoadSummary = $derived(buildTodayLoadSummary({
        dueCount,
        newCount,
        reviewCount: oldCount,
        overdueCount,
        dailyNewTarget: targets.new,
    }));
    const canReviewToday = $derived(moduleOn("review") && todayLoadSummary.dueCount > 0 && !errorMsg);

    function heroActionLabel(): string {
        if (totalCards === 0 && ctx.openQuickCard) return t.cmdQuickCard ?? "快速制卡";
        return todayDecision.primaryActionLabel;
    }

    async function discardSessionPrompt() {
        const ok = await lvConfirm({
            title: t.dashboard?.resumeBannerResetTitle ?? tx(t, "c1254_cards_0254", "重置本场进度"),
            content: t.dashboard?.resumeBannerResetContent ?? tx(t, "c1254_cards_0255", "确定放弃今天未完成的本次复习会话进度吗？已提交的复习卡片和遗忘曲线不会丢失，仅重置本场的未完成卡池。"),
        });
        if (ok) {
            ctx.clearSessionState?.();
            sessLive = false;
            sessReps = 0;
            showMessage(t.dashboard?.resumeBannerResetDone ?? tx(t, "c1254_cards_0256", "已重置复习会话进度"), 2000, "info");
        }
    }

    const hasExamBridge = $derived(Boolean(getBridgeSafely("exam")));

    function startReviewDeck(deckID: string) {
        startReview({ deckID });
    }

    function startCramDeck(deckID: string) {
        startReview({ deckID, cram: true });
    }

    function startGlobalCram() {
        startReview({ cram: true });
    }

    function heroAction(): void {
        if (todayDecision.actionDisabled) return;
        if (totalCards === 0 && ctx.openQuickCard) {
            ctx.openQuickCard();
            return;
        }
        if (todayDecision.primaryAction === "continue-review" || todayDecision.primaryAction === "start-review") {
            startReview();
        } else if (todayDecision.primaryAction === "open-inbox") {
            if (ctx.openHubTab) ctx.openHubTab("inbox");
            else ctx.openManager();
        } else if (todayDecision.primaryAction === "open-maintenance") {
            if (ctx.openHubTab) ctx.openHubTab("maintenance");
            else ctx.openManager();
        } else if (todayDecision.primaryAction === "open-library") {
            ctx.openManager();
        }
    }

    async function restoreSuspendedToday() {
        if (suspendedRestoreBusy || !ctx.restoreSuspendedToday) return;
        suspendedRestoreBusy = true;
        suspendedRestoreError = "";
        try {
            suspended = await ctx.restoreSuspendedToday();
        } catch (e) {
            const detail = friendlyError(e, t);
            suspendedRestoreError = t.dashboard.todoSuspendedFailed.replace("${error}", detail);
        } finally {
            suspendedRestoreBusy = false;
        }
    }

    async function copyTodayTask() {
        const prefix = t.dashboard?.dailyTaskPrefix ?? "记忆复习";
        const isComplete = dueCount === 0;
        const taskText = isComplete
            ? `- [x] ${prefix}：今日已无待复习闪卡`
            : `- [ ] ${prefix}：今日待复习 ${dueCount} 张闪卡`;
        if (await safeCopyText(taskText, typeof document !== "undefined" ? document : null)) {
            showMessage(t.dashboard.dailyTaskCopied, 2500, "info");
        } else {
            showMessage(taskText, 4000, "info");
        }
    }

    /** 本周星期一至星期日的本地记录；未来日期和未知记录保持为空，不补造学习量。 */
    function weekOverview() {
        void dayTick;
        return computeWeekOverview({ heat, localDateKey: localDate });
    }
    const currentWeek = $derived(weekOverview());
    const weekDateLabel = $derived.by(() => {
        const format = (date: Date) => date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        return t.dashboard.weekSubtitle
            .replace("${start}", format(currentWeek.start))
            .replace("${end}", format(currentWeek.end));
    });

    async function loadWeekLoad(seq: number, v2State: FlashcardV2State | null): Promise<void> {
        weekLoadLoading = true;
        try {
            const today = new Date();
            const cards: ForecastCardInput[] = [];
            let overdueOverride: number | undefined;
            const useV2 = v2State === "Active" && hasV2TransportAvailable();
            let v2Plan: WeekLoadPlan | null = null;
            if (useV2) {
                const stats = await fetchV2StatisticsSafe().catch(() => null);
                if (seq !== refreshSeq) return;
                if (stats) {
                    const pastDue = Number((stats as any).dashboard?.pastDue);
                    if (Number.isFinite(pastDue) && pastDue >= 0) overdueOverride = pastDue;
                    // V2 统计口径直接按日桶建预测：pastDue 滚入首日、futureDue 不截断。
                    v2Plan = buildWeekLoadPlanFromV2Stats(stats, { today, horizonDays: 7 });
                }
            }
            if (!v2Plan && cards.length === 0) {
                let page = 1;
                let pageCount = 1;
                do {
                    const r = useV2
                        ? await queryCardsDualTrack({ v2State, page, pageSize: 100 })
                        : await getRiffCards("", page, 100);
                    if (!r || typeof r !== "object") break;
                    pageCount = Math.max(1, Number((r as any).pageCount ?? 1));
                    for (const b of ((r as any).blocks ?? [])) {
                        const blockRec = b as unknown as { riffCard?: { due?: unknown; state?: unknown }; RiffCard?: { due?: unknown; state?: unknown } };
                        const rc = blockRec.riffCard ?? blockRec.RiffCard;
                        if (rc) cards.push({ due: String(rc.due ?? ""), state: Number(rc.state ?? 0) });
                    }
                    page += 1;
                } while (page <= pageCount && page <= 10);
            }
            if (seq !== refreshSeq) return;
            overdueCount = overdueOverride ?? countOverdueCards(cards, today);
            weekLoad = v2Plan ?? buildWeekLoadPlan(cards, { today, dailyNewTarget: targets.new });
        } catch {
            if (seq !== refreshSeq) return;
            overdueCount = 0;
            weekLoad = null;
        } finally {
            if (seq === refreshSeq) weekLoadLoading = false;
        }
    }

    /** AR-6：刷新 generation——手动刷新/session-finished/reviewed 并发时旧响应不覆盖新状态 */
    let refreshSeq = 0;
    let reviewedTimer: ReturnType<typeof setTimeout> | null = null;

    /** AT-11：评分高频（连刷几张）时合并为一次刷新，保留用户当前页不闪动 */
    function scheduleRefresh() {
        if (reviewedTimer) {
            clearTimeout(reviewedTimer);
        }
        reviewedTimer = setTimeout(() => {
            reviewedTimer = null;
            refresh();
        }, 800);
    }

    async function refresh() {
        const seq = ++refreshSeq;
        loading = true;
        errorMsg = "";
        syncWaitingMsg = "";
        ctx.onDueCount?.(null);
        try {
            const v2State = ctx.getV2Status?.()?.state ?? null;
            smartDeckV2State = v2State ?? ctx.getV2State?.() ?? null;
            smartDeckRules = ctx.getSmartDecks?.() ?? [];
            const v2MigNotice = getV2MigrationNotice(v2State);
            if (v2MigNotice && !errorMsg) {
                // 非阻断提示：迁移分歧/准备态明确告知用户
                showMessage(v2MigNotice, 4500, "info");
            }
            let deckList: RiffDeck[] = [];
            let due: { unreviewedCount: number; unreviewedNewCardCount: number; unreviewedOldCardCount: number };
            const retryOpts = {
                delaysMs: [1200, 2500] as const,
                isCancelled: () => seq !== refreshSeq,
                onRetry: (attempt: number, total: number) => {
                    if (seq === refreshSeq) {
                        syncWaitingMsg = `思源正在应用同步改动，自动等待重试（${attempt}/${total}）...`;
                    }
                },
            };
            if (v2State === "Active" && hasV2TransportAvailable()) {
                deckList = await retryOnSyncLock(() => listDecksDualTrack(v2State), retryOpts);
                if (seq !== refreshSeq) return;
                const overview = await retryOnSyncLock(() => summarizeV2OverviewDualTrack(v2State, deckList), retryOpts);
                if (seq !== refreshSeq) return;
                due = {
                    unreviewedCount: overview.dueCount,
                    unreviewedNewCardCount: overview.newCount,
                    unreviewedOldCardCount: overview.oldCount,
                };
                conflictCards = Number(overview.conflictCards ?? 0) || 0;
                conflictDueCount = Number(overview.conflictDueCount ?? 0) || 0;
                totalCards = overview.totalCards > 0
                    ? overview.totalCards
                    : deckList.reduce((acc, d) => acc + (d.size ?? 0), 0);
            } else {
                const [rawDecks, riffDue, cardsIndex] = await retryOnSyncLock(
                    () => Promise.all([
                        getRiffDecks(),
                        dueCache.get(""), // AT-4：与 badge/挑战/配对等并发读取共享缓存，评分后经 invalidate 拉新
                        // 2026-11-21 走查修复（候选⑫定案）：「卡片总数」改用内核卡片索引 total——
                        // 原 Σ(卡包 size) 会重复计入组关系且恒含测试卡包（评审工作区曾虚高至 1,420 vs 真实 6）。
                        getRiffCards("", 1, 1),
                    ]),
                    retryOpts,
                );
                if (seq !== refreshSeq) return;
                deckList = rawDecks;
                due = riffDue;
                conflictCards = 0;
                conflictDueCount = 0;
                totalCards = (typeof cardsIndex?.total === "number" && cardsIndex.total > 0)
                    ? cardsIndex.total
                    : (deckList.reduce((acc, d) => acc + (d.size ?? 0), 0) || (cardsIndex?.total ?? 0));
            }
            syncWaitingMsg = "";
            decks = deckList.filter(d => {
                if ((d.size ?? 0) > 0) return true;
                return totalCards === 0 && !/^(lv-exam-preflight-|lv-dbg|e2e-)/i.test(d.name || "");
            });
            const revlog = ctx.getRevlog();
            streak = calcStreak(revlog);
            heat = lastNDays(revlog, 7);
            const todayKey = localDate(Date.now());
            const todayStat = revlog.days[todayKey];
            const reviewedToday = (todayStat?.new ?? 0) + (todayStat?.review ?? 0);
            todayReview = reviewedToday;
            unfinishedAI = ctx.getUnfinishedAIJob?.() ?? null;
            dueCount = due?.unreviewedCount ?? 0;
            ctx.onDueCount?.(dueCount);
            newCount = due?.unreviewedNewCardCount ?? 0;
            try {
                const docRows = await sqlQuery(buildDocReviewQuerySql());
                if (seq !== refreshSeq) return;
                const docItems = (Array.isArray(docRows) ? docRows : []).map(r => parseDocReviewItem(r));
                dueDocCount = docItems.filter(d => d.isDue).length;
            } catch {
                if (seq !== refreshSeq) return;
                dueDocCount = 0;
            }
            const sess = ctx.getSessionState?.();
            const d = new Date();
            const localToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            sessLive = isSessionLive(sess, localToday);
            sessReps = sessLive ? sess!.counters.new + sess!.counters.review + sess!.counters.forget : 0;
            sessionBudget = ctx.getSessionBudget?.() ?? 15;
            inboxOpen = ctx.getInboxOpenCount?.() ?? 0;
            suspended = ctx.getSuspendedCount?.() ?? 0;
            oldCount = due.unreviewedOldCardCount;
            examChip = ctx.getExamCountdown();
            targets = ctx.getDailyTargets();
            hasLoadedSnapshot = true;
            lastSuccessfulAt = Date.now();
            loading = false;
            void loadWeekLoad(seq, v2State);
            void scanDormantKnowledge();
        } catch (e: unknown) {
            if (seq === refreshSeq) {
                errorMsg = friendlyError(e, t);
            }
        } finally {
            if (seq === refreshSeq) {
                syncWaitingMsg = "";
                loading = false;
            }
        }
    }

    // ---- 演示私密模式：卡组名/来源路径/日期在投屏与录屏时按单例状态脱敏 ----
    let privacyRev = $state(0);
    const privacyActive = $derived.by(() => {
        privacyRev;
        return presentationPrivacy.getState().enabled;
    });
    function presentDeckName(name: string): string {
        if (!privacyActive) return name;
        return presentationFilterTargetName(name);
    }

    onMount(() => {
        const unsubPrivacy = subscribePresentationPrivacy(() => { privacyRev += 1; });
        reviewEngine = readReviewEngine();
        smartDeckRules = ctx.getSmartDecks?.() ?? [];
        smartDeckV2State = ctx.getV2State?.() ?? ctx.getV2Status?.()?.state ?? null;
        refresh();
        const scheduleDayBoundary = () => {
            const now = new Date();
            const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            const delay = Math.max(1_000, next.getTime() - now.getTime() + 50);
            dayBoundaryTimer = setTimeout(() => {
                dayBoundaryTimer = null;
                dayTick = Date.now();
                void refresh();
                scheduleDayBoundary();
            }, delay);
        };
        scheduleDayBoundary();
        // 会话完成联动（549）+ 评分联动（AT-11）：跨页签失效总览缓存
        const offFinished = ctx.onSessionFinished?.(() => refresh());
        const offReviewed = ctx.onReviewed?.(() => scheduleRefresh());
        const offStores = ctx.onStoresChanged?.(() => scheduleRefresh());
        return () => {
            unsubPrivacy();
            refreshSeq += 1;
            offFinished?.();
            offReviewed?.();
            offStores?.();
            if (reviewedTimer) {
                clearTimeout(reviewedTimer);
                reviewedTimer = null;
            }
            if (dayBoundaryTimer) {
                clearTimeout(dayBoundaryTimer);
                dayBoundaryTimer = null;
            }
        };
    });

    function onDeckMenuToggle(e: Event) {
        const el = e.currentTarget as HTMLDetailsElement;
        el.querySelector("summary")?.setAttribute("aria-expanded", String(el.open));
        if (!el.open) return;
        pageRootEl?.querySelectorAll<HTMLDetailsElement>(".lv-today-deck details[open]").forEach((other) => {
            if (other !== el) other.open = false;
        });
    }

    function onWindowClick(e: MouseEvent) {
        const target = e.target as Element | null;
        if (!target?.closest || target.closest(".lv-more-btn")) return;
        pageRootEl?.querySelector<HTMLDetailsElement>(".lv-today-deck details[open]")?.removeAttribute("open");
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (!shouldHandleWindowShortcut(e, pageRootEl)) return;
        if (e.key === "Escape") {
            const openMenu = pageRootEl?.querySelector<HTMLDetailsElement>(".lv-today-deck details[open]");
            if (openMenu) {
                e.preventDefault();
                openMenu.open = false;
                openMenu.querySelector<HTMLElement>("summary")?.focus();
                return;
            }
        }
        if ((e.key === " " || e.key === "Enter") && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!todayDecision.actionDisabled && (!loading || hasLoadedSnapshot)) {
                e.preventDefault();
                heroAction();
            }
        } else if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!loading) {
                e.preventDefault();
                void refresh();
            }
        } else if (e.key === "m" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            ctx.openManager();
        } else if ((e.key === "c" || e.key === "n") && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (ctx.openQuickCard) {
                e.preventDefault();
                ctx.openQuickCard();
            }
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onWindowClick} />

<LvPage bind:rootEl={pageRootEl} eyebrow={`今日概览 · ${heroDateText()}`} title={t.dashboard.title}>
    {#snippet actions()}
        <div class="lv-dashboard-action-group">
            <button
                class="b3-button b3-button--small b3-button--outline lv-btn-action"
                data-testid="dashboard-refresh-btn"
                disabled={loading}
                title={`${loading ? t.dashboard.loading : t.dashboard.refresh} (r)`}
                aria-keyshortcuts="r"
                onclick={refresh}
            >
                <LvIcon name="refresh" size={13} />
                <span>{loading ? t.dashboard.loading : t.dashboard.refresh}</span>
            </button>
        </div>
    {/snippet}

    {#if examChip}
        <div class="lv-glass lv-exam-banner" style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;">
            <div style="display: inline-flex; flex-wrap: wrap; align-items: center; gap: calc(var(--lv-space-unit) * 4); min-width: 0;">
                <LvChip tone={examChip.days <= 7 ? "error" : "warn"}><LvIcon name="graduation" size={14} /> {examChip.name} · {t.exam.daysLeft.replace("${n}", String(examChip.days))}</LvChip>
                <span class="ft__smaller ft__on-surface">{t.exam.examChipHint}</span>
            </div>
            <div style="display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center;">
                {#if hasExamBridge}
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => openExamModuleSafely("practice")} title="打开小驴考试做题练习台">
                        <LvIcon name="graduation" size={12} />
                        <span>{tx(t, "c1254_cards_0257", "考试台")}</span>
                    </button>
                {/if}
                <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={() => ctx.openHubTab?.("learning")}>
                    <LvIcon name="zap" size={12} />
                    <span>{t.exam?.startToday ?? "冲刺复习"}</span>
                </button>
            </div>
        </div>
    {/if}

    {#if loading && !hasLoadedSnapshot}
        {#if syncWaitingMsg}
            <div class="lv-refresh-status" role="status" aria-live="polite" data-testid="dashboard-sync-waiting">{syncWaitingMsg}</div>
        {/if}
        <!-- 感知性能：骨架对位真实布局（hero + 四瓦片），加载完成不跳动 -->
        <div class="lv-loading" aria-busy="true">
            <div class="lv-skeleton lv-sk-hero"></div>
            <div class="lv-sk-tiles">
                {#each [0, 1, 2, 3] as i (i)}
                    <div class="lv-skeleton lv-sk-tile"></div>
                {/each}
            </div>
        </div>
    {:else if errorMsg && !hasLoadedSnapshot}
        <LvError message={errorMsg} onretry={refresh} retryLabel={t.dashboard.refresh} />
    {:else if totalCards === 0}
        {#if errorMsg}<LvError message={errorMsg} onretry={refresh} retryLabel={t.dashboard.refresh} />{/if}
        {#if loading}<div class="lv-refresh-status" role="status" aria-live="polite">{syncWaitingMsg || t.dashboard.refreshing || t.dashboard.loading}</div>{/if}
        <section class="lv-first-use" aria-labelledby="lv-first-use-title">
            <div class="lv-eyebrow">{t.hubPrimaryToday ?? "今日"}</div>
            <h2 id="lv-first-use-title">{t.dashboard.emptyStateTitle}</h2>
            <p class="lv-first-use-lead">{t.dashboard.emptyStateDesc ?? t.dashboard.onboardingHint}</p>
            <div class="lv-empty-note-card">
                <div class="lv-empty-note-icon"><LvIcon name="lightbulb" size={20} /></div>
                <div class="lv-empty-note-content">
                    <strong>{t.dashboard.emptyGuideTitle}</strong>
                    <p>{t.dashboard.emptyGuideDesc}</p>
                </div>
            </div>
            <div class="lv-first-use-actions">
                {#if ctx.openHubTab}
                <button class="b3-button lv-btn-primary" onclick={() => ctx.openHubTab?.("marketplace")}>
                    <LvIcon name="star" size={14} /> {tx(t, "c1254_cards_0258", "前往卡组集市一键导入刷卡")}
                </button>
                {/if}
                {#if ctx.openQuickCard}
                <button class="b3-button {ctx.openHubTab ? 'b3-button--outline' : 'lv-btn-primary'}" disabled={!ctx.openQuickCard} aria-describedby={!ctx.openQuickCard ? "lv-first-use-title" : undefined} onclick={() => ctx.openQuickCard?.()}>{t.dashboard.emptyStateCreate ?? t.cmdQuickCard ?? "新建闪卡"}</button>
                {/if}
                <button class="b3-button b3-button--outline lv-first-use-tour-btn" onclick={ctx.openOnboarding}>{t.dashboard.emptyGuideTour ?? t.dashboard.emptyStateTry ?? t.dashboard.onboardingStart}</button>
                {#if ctx.enterSandbox}
                <button class="b3-button b3-button--outline" data-testid="sandbox-enter-dashboard" disabled={sandboxBusy} onclick={handleEnterSandbox}>
                    {sandboxBusy ? tx(t, "sandboxEntering", "正在创建沙盒…") : tx(t, "sandboxEnter", "进入 30 秒体验沙盒")}
                </button>
                {/if}
            </div>
            <div class="lv-first-use-steps">
                <div><span>1</span><p>{t.dashboard.emptyStepSource}</p></div>
                <div><span>2</span><p>{t.dashboard.emptyStepQuestion}</p></div>
                <div><span>3</span><p>{t.dashboard.emptyStepRecall}</p></div>
            </div>
        </section>
    {:else}
        {#if loading}
            <div class="lv-refresh-status" role="status" aria-live="polite">{t.dashboard.refreshing ?? t.dashboard.loading}</div>
        {/if}
        {#if errorMsg}
            <LvError message={errorMsg} onretry={refresh} retryLabel={t.dashboard.refresh} />
        {/if}
        {#if !errorMsg || hasLoadedSnapshot}
        {#if sandboxActive && ctx.clearSandbox}
            <div class="lv-card2" role="status" data-testid="sandbox-active-dashboard" style="display:flex;align-items:center;justify-content:space-between;gap:var(--lv-sp-2);flex-wrap:wrap;margin-bottom:var(--lv-sp-3);padding:calc(var(--lv-space-unit) * 3) var(--lv-sp-4);">
                <span><strong>{tx(t, "sandboxActiveTitle", "30 秒体验沙盒进行中")}</strong> · {tx(t, "sandboxActiveHint", "仅含示例数据，可一键清空且不留残留")}</span>
                <button type="button" class="b3-button b3-button--outline" data-testid="sandbox-clear-dashboard" disabled={sandboxBusy} onclick={handleClearSandbox}>
                    {sandboxBusy ? tx(t, "sandboxClearing", "正在清空…") : tx(t, "sandboxClear", "一键清空沙盒")}
                </button>
            </div>
        {/if}
        {#if errorMsg && hasLoadedSnapshot}
            <div class="lv-notice lv-notice--warn" role="status">
                {t.dashboard.staleData.replace("${time}", new Date(lastSuccessfulAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}
            </div>
        {/if}

        <!-- AI 写入状态可能未知；所有入口统一进入恢复中心核对。 -->
        {#if unfinishedAI}
            <button
                class="lv-card2 lv-unfinished-ai"
                onclick={() => ctx.openHubTab ? ctx.openHubTab("recovery") : ctx.openAIWizard?.()}
            >
                <span><LvIcon name="timer" size={15} /> {t.dashboard.unfinishedAI
                    .replace("${done}", String(unfinishedAI.done))
                    .replace("${total}", String(unfinishedAI.total))}</span>
            </button>
        {/if}

        <!-- AR-8 错误态优先级：首次加载失败（无任何成功数据）时只显示错误+重试，
             不同时展示「空库→引导」误导与全 0 统计；有旧数据时横幅叠加旧值可见（标注上次刷新） -->
        <!-- T01 今日行动 + 本周节奏左右均衡主卡（合并原重复复习提示条，有未完成进度时就地提供重置） -->
        <div class="lv-hero">
            <div class="lv-hero-text">
                <div class="lv-hero-badge-row">
                    <span class="lv-tag lv-tag--brand">{todayDecision.tag}</span>
                </div>
                <div class="lv-hero-title">
                    {totalCards === 0 ? (t.dashboard.emptyHeroTitle ?? t.dashboard.heroStartTitle) : todayDecision.title}
                </div>
                <p class="lv-hero-desc">
                    {todayDecision.summary}
                </p>
                <div class="lv-hero-meta">
                    <span class="lv-hero-kicker">{t.dashboard.heroPaceLabel}</span>
                    <div class="lv-hero-budget-pill">
                        <span class="lv-hero-budget-label"><LvIcon name="timer" size={13} /> {t.dashboard.heroTimeBudget}</span>
                        <select
                            class="b3-select lv-hero-budget-select"
                            aria-label={t.dashboard.heroTimeBudget}
                            value={String(sessionBudget)}
                            onchange={(e) => ctx.setSessionBudget?.(Number((e.currentTarget as HTMLSelectElement).value))}
                        >
                            {#each BUDGET_CHOICES as m (m)}
                                <option value={String(m)}>{m === 0 ? t.dashboard.heroTimeOff : t.dashboard.heroTimeMin.replace("${n}", String(m))}</option>
                            {/each}
                        </select>
                    </div>
                    <!-- WO-11：复习引擎双形态开关（切换即时落盘、即时生效；桌面与 390 都可操作） -->
                    <div class="lv-hero-engine-pill" title={t.dashboard.reviewEngineTitle}>
                        <span class="lv-hero-budget-label"><LvIcon name="cards" size={13} /> {t.dashboard.reviewEngineLabel}</span>
                        <LvSegmented
                            ariaLabel={t.dashboard.reviewEngineLabel}
                            options={REVIEW_ENGINE_OPTIONS}
                            value={reviewEngine}
                            onchange={switchReviewEngine}
                        />
                    </div>
                </div>
                <div class="lv-hero-cta">
                    <button
                        class="b3-button lv-btn-primary"
                        disabled={todayDecision.actionDisabled || (loading && !hasLoadedSnapshot)}
                        title={`${heroActionLabel()} (Space / Enter)`}
                        aria-keyshortcuts="Space Enter"
                        aria-label={heroActionLabel()}
                        onclick={heroAction}
                    >
                        {heroActionLabel()}
                    </button>
                    {#if todayDecision.primaryAction === "start-review" || todayDecision.primaryAction === "continue-review"}
                        {#if sessLive && sessReps > 0 && ctx.clearSessionState}
                            <button
                                type="button"
                                class="b3-button lv-btn-ghost lv-btn-tool"
                                onclick={discardSessionPrompt}
                                title="重置本场未完成进度，从头开始新的复习会话"
                            >
                                <span>{t.dashboard?.resumeBannerReset ?? "重置本场"}</span>
                            </button>
                        {/if}
                        {#if dueCount > 0 && decks.length > 0}
                            <button
                                type="button"
                                class="b3-button lv-btn-ghost lv-btn-tool"
                                title={t.dashboard?.pickDeckReviewTitle ?? "选择卡组开始复习"}
                                onclick={() => {
                                    if (ctx.openDeckPicker) {
                                        ctx.openDeckPicker();
                                        return;
                                    }
                                    if (ctx.openHubTab) {
                                        ctx.openHubTab("decks");
                                        return;
                                    }
                                    const el = document.getElementById("sec-today-decks");
                                    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
                                }}
                            >
                                <span>{t.dashboard?.dueBannerPickDeck ?? "选择卡组"}</span>
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="b3-button lv-btn-ghost lv-btn-tool"
                            onclick={copyTodayTask}
                            title={t.dashboard.copyDailyTaskTitle}
                        >
                            <LvIcon name="check" size={13} />
                            <span>{t.dashboard?.copyDailyTask ?? "复制待办"}</span>
                        </button>
                    {:else}
                        {#if moduleOn("review")}
                        <button
                            type="button"
                            class="b3-button lv-btn-ghost lv-btn-tool"
                            onclick={() => startReview()}
                        >
                            <LvIcon name="cards" size={13} />
                            <span>{tx(t, "c1254_cards_0259", "自由复习")}</span>
                        </button>
                        {/if}
                        {#if moduleOn("create")}
                        <button
                            type="button"
                            class="b3-button lv-btn-ghost lv-btn-tool"
                            onclick={() => ctx.openQuickCard ? ctx.openQuickCard() : ctx.openHubTab?.("authoring")}
                        >
                            <LvIcon name="plus" size={13} />
                            <span>{tx(t, "c1254_cards_0260", "制作新卡")}</span>
                        </button>
                        {/if}
                    {/if}
                </div>
            </div>

            <div class="lv-hero-week" aria-label={t.dashboard.weekTitle}>
                <div class="lv-hero-week-head">
                    <span class="lv-hero-week-streak">
                        <LvIcon name="flame" size={14} />
                        <span>{t.dashboard.streak ?? "连续学习"} <b>{streak}</b> {t.dashboard.streakUnit ?? "天"}</span>
                    </span>
                    {#if targetPct() >= 0}
                        <span class="lv-hero-week-meta">{t.dashboard.heroRingLabel} {targetPct()}%</span>
                    {:else}
                        <span class="lv-hero-week-meta">{weekDateLabel}</span>
                    {/if}
                </div>
                <div class="lv-today-week-grid" role="list" aria-label={t.dashboard.weekDaysLabel}>
                    {#each currentWeek.days as day (day.index)}
                        {@const label = t.dashboard.weekdays[day.index]}
                        <div class="lv-today-week-day" class:lv-today-week-day-active={day.active} class:lv-today-week-day-today={day.today} class:lv-today-week-day-future={day.future} role="listitem" aria-label={t.dashboard.weekDayAria.replace("${weekday}", label).replace("${date}", String(day.date.getDate())).replace("${state}", day.active ? t.dashboard.weekDayActivity.replace("${review}", String(day.reviews)).replace("${new}", String(day.newCards)) : day.future ? t.dashboard.weekFuture : t.dashboard.weekDayEmpty)}>
                            <span class="lv-week-day-label">{label}</span>
                            <i aria-hidden="true">
                                {#if day.active}
                                    <LvIcon name="check" size={12} />
                                {:else if day.today}
                                    {day.date.getDate()}
                                {:else}
                                    ·
                                {/if}
                            </i>
                        </div>
                    {/each}
                </div>
                <div class="lv-today-week-summary">
                    <span>{t.dashboard.weekActiveDays.replace("${n}", String(currentWeek.activeDays))}</span>
                    <strong>{(currentWeek as any).totalRatings ?? currentWeek.reviews} <small>{t.dashboard.weekReviews}</small></strong>
                </div>
            </div>
        </div>

        {#if conflictCards > 0}
            <div class="lv-notice lv-notice--warn lv-conflict-notice" role="status" data-testid="dashboard-conflict-notice">
                <span>{t.dashboard.conflictBlockedNotice.replace("${conflict}", String(conflictCards)).replace("${due}", String(conflictDueCount))}</span>
            </div>
        {/if}

        <div class="lv-today-stats" role="region" aria-label={t.dashboard.todayStatsAriaLabel ?? "今日关键学习指标"}>
            <div class="lv-stat-cell">
                <LvStat label={t.dashboard.todayDue} detail={t.dashboard.dueCountDetail} value={dueCount} tone="primary" animate />
            </div>
            <div class="lv-stat-cell">
                <LvStat label={t.dashboard.newCards} detail={t.dashboard.newCardsDetail} value={newCount} tone="warn" animate />
            </div>
            <div class="lv-stat-cell">
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div
                    class="lv-stat-clickable"
                    style="cursor: pointer;"
                    onclick={() => {
                        // 先落待处理意图，再打开复习页；复习页懒加载时 onMount 会补消费，
                        // 已挂载时由事件监听器立即消费，避免首次点击丢事件。
                        requestDocReview();
                        ctx.openReview?.();
                        window.dispatchEvent(new CustomEvent("lv-start-doc-review"));
                    }}
                    title="点击开启整篇文档间隔温故"
                >
                    <LvStat label={t.docReviewDue ?? "待温故文档"} detail="整篇文档间隔温故" value={dueDocCount} tone="primary" animate />
                </div>
            </div>
            <div class="lv-stat-cell">
                <LvStat label={t.dashboard.reviewCards} detail={t.dashboard.reviewCardsDetail} value={oldCount} tone="primary" animate />
            </div>
            <div class="lv-stat-cell">
                <LvStat
                    label={t.dashboard.todayDone}
                    detail={targets.review > 0 ? `目标达成率 ${targetPct()}%` : t.dashboard.dueCountDetail}
                    value={todayReview}
                    denom={targets.review > 0 ? String(targets.review) : ""}
                    tone="data"
                    progress={targetPct()}
                    animate
                />
            </div>
        </div>

        <TodayLoadPlan
            i18n={t}
            summary={todayLoadSummary}
            forecast={weekLoad}
            loading={loading && !hasLoadedSnapshot}
            forecastLoading={weekLoadLoading}
            weekdays={t.dashboard.weekdays}
            canReview={canReviewToday}
            onStartReview={() => startReview()}
        />

        {#snippet deckItem(deck: RiffDeck, nested: boolean)}
            {@const eco = getDeckEcosystemBadge(deck.name)}
            {@const shownDeckName = presentDeckName(nested ? deck.name.replace(/^[^/]+\//, "") : deck.name)}
            {@const canReview = moduleOn("review")}
            <div class="lv-today-deck" class:lv-today-deck--nested={nested} class:lv-today-deck--has-cards={(deck.size ?? 0) > 0} class:lv-today-deck--pinned={pinnedDeckIds.includes(deck.id)}>
                <button
                    type="button"
                    class="lv-today-deck-main-btn"
                    aria-label={`${shownDeckName}, ${t.dashboard.deckCardCount.replace("${n}", String(deck.size ?? 0))}`}
                    onclick={() => ctx.openManagerDeck?.(deck.id, deck.name)}
                >
                    <span class="lv-deck-icon-badge" aria-hidden="true">
                        <LvIcon name={pinnedDeckIds.includes(deck.id) ? "star" : "book"} size={15} />
                    </span>
                    <span class="lv-today-deck-name">{shownDeckName}</span>
                </button>
                <span class="lv-today-deck-count">{t.dashboard.deckCardCount.replace("${n}", String(deck.size ?? 0))}</span>
                {#if eco}
                    <span class="lv-eco"><LvIcon name={eco.icon} size={10} /> {eco.label}</span>
                {/if}
                <div class="lv-today-deck-actions">
                    {#if canReview}
                    <button
                        type="button"
                        class="b3-button b3-button--small lv-btn-primary lv-deck-quick-btn"
                        disabled={(deck.size ?? 0) === 0}
                        title={(deck.size ?? 0) === 0 ? "卡组暂无可复习卡片" : `开始复习卡组「${shownDeckName}」`}
                        onclick={() => startReviewDeck(deck.id)}
                    >
                        <LvIcon name="cards" size={13} /> {(deck.size ?? 0) === 0 ? "暂无卡片" : t.dashboard.openReview}
                    </button>
                    {/if}
                    <details ontoggle={onDeckMenuToggle}>
                        <summary class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn lv-more-btn" aria-label={t.dashboard.moreActions} aria-haspopup="menu" aria-expanded="false">
                            <LvIcon name="list" size={14} />
                        </summary>
                        <div class="lv-more-menu">
                            {#if canReview}
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn"
                                disabled={(deck.size ?? 0) === 0}
                                title={t.dashboard.cramDeckTip}
                                onclick={() => startCramDeck(deck.id)}
                                data-testid={`dashboard-cram-deck-${deck.id}`}
                            >
                                <LvIcon name="zap" size={13} /> {t.dashboard.cramDeck}
                            </button>
                            {/if}
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn"
                                title={t.dashboard.manageDeckTip}
                                onclick={() => ctx.openManagerDeck ? ctx.openManagerDeck(deck.id, deck.name) : ctx.openHubTab?.("decks")}
                            >
                                <LvIcon name="edit" size={13} /> {t.dashboard.manageDeck}
                            </button>
                        </div>
                    </details>
                </div>
            </div>
        {/snippet}

        {#if ctx.openManagerDeck && decks.length > 0}
            <LvSection id="sec-today-decks" title={t.dashboard.decksToday}>
                {#snippet actions()}
                    <div class="lv-today-decks-head-actions">
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            title={t.dashboard.cramAll}
                            onclick={startGlobalCram}
                            data-testid="dashboard-start-cram-btn"
                        >
                            <LvIcon name="zap" size={13} /> <span>{t.dashboard.cramAll}</span>
                        </button>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            disabled={!(smartDeckV2State === "Active" && reviewEngine !== "native")}
                            title={smartDeckV2State !== "Active"
                                ? txSmart("c1254_cards_0003", "智能牌组需要思源 3.9+ 闪卡 V2 引擎")
                                : reviewEngine === "native"
                                    ? txSmart("c1254_cards_0004", "当前为思源原生复习引擎，请切换为小驴沉浸工作台后使用智能牌组")
                                    : txSmart("c1254_cards_0002", "按规则创建临时复习集，不移动卡片；评分正常写入记忆排期")}
                            onclick={() => {
                                smartDeckRules = ctx.getSmartDecks?.() ?? [];
                                smartDeckV2State = ctx.getV2State?.() ?? ctx.getV2Status?.()?.state ?? null;
                                showSmartDeckDialog = true;
                            }}
                            data-testid="dashboard-smart-decks-btn"
                        >
                            <LvIcon name="target" size={13} /> <span>{txSmart("c1254_cards_0001", "智能牌组")}</span>
                        </button>
                        <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => ctx.openHubTab?.("decks")}>
                            <LvIcon name="cards" size={13} /> <span>{t.hubTabDecks ?? "卡组管理"}</span>
                        </button>
                        <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => ctx.openManager()}>
                            <LvIcon name="search" size={13} /> <span>{t.dashboard.decksViewAll ?? t.hubTabManage}</span>
                        </button>
                    </div>
                {/snippet}

                <div class="lv-today-decks-list">
                    {#each visibleClusters as cluster (cluster.prefix)}
                        {#if cluster.isGroup}
                            <div class="lv-deck-cluster">
                                <button
                                    type="button"
                                    class="lv-deck-cluster-head"
                                    onclick={() => toggleCluster(cluster.prefix)}
                                    aria-expanded={!collapsedClusters.has(cluster.prefix)}
                                >
                                    <span class="lv-cluster-arrow">
                                        <LvIcon name={collapsedClusters.has(cluster.prefix) ? "chevron-right" : "chevron-down"} size={13} />
                                    </span>
                                    <LvIcon name="book" size={14} />
                                    <strong class="lv-cluster-name">{cluster.prefix}</strong>
                                    <span class="lv-cluster-meta ft__smaller ft__on-surface">
                                        {cluster.decks.length} 个子卡组 · 共 {cluster.totalSize} 张
                                    </span>
                                </button>
                                {#if !collapsedClusters.has(cluster.prefix)}
                                    <div class="lv-deck-cluster-items">
                                        {#each cluster.decks as deck (deck.id)}
                                            {@render deckItem(deck, true)}
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        {:else}
                            {#each cluster.decks as deck (deck.id)}
                                {@render deckItem(deck, false)}
                            {/each}
                        {/if}
                    {/each}
                </div>
                {#if clusteredDecks.length > 8}
                    <div class="lv-empty-decks-bar" style="margin-bottom: var(--lv-sp-2);">
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            onclick={() => (showAllClusters = !showAllClusters)}
                        >
                            <LvIcon name={showAllClusters ? "chevron-up" : "chevron-down"} size={12} />
                            <span>{showAllClusters ? "收起多余卡组分组" : `其余 ${clusteredDecks.length - 8} 个卡组分组已折叠，点击展开全部 (${clusteredDecks.length})`}</span>
                        </button>
                    </div>
                {/if}
                {#if activeDecks.length > 0 && emptyDecks.length > 0}
                    <div class="lv-empty-decks-bar">
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            onclick={() => (showAllEmptyDecks = !showAllEmptyDecks)}
                        >
                            <LvIcon name={showAllEmptyDecks ? "chevron-up" : "chevron-down"} size={12} />
                            <span>{showAllEmptyDecks ? "收起无卡片的空卡组" : `其余 ${emptyDecks.length} 个空卡组已折叠，点击展开`}</span>
                        </button>
                    </div>
                {/if}
            </LvSection>
        {/if}

        <!-- T08 待处理与恢复：有待办才展开卡片，空态只用一行静默底栏，不堆空盒子 -->
        {#if inboxOpen === 0 && suspended === 0 && !unfinishedAI && dormantCount === 0 && dormantOffset === 0}
            <div class="lv-todo-quiet">
                <div class="lv-todo-quiet-left">
                    <LvIcon name="check" size={14} />
                    <span>{t.dashboard.todoNone}</span>
                </div>
                {#if ctx.openHubTab}
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => ctx.openHubTab?.("recovery")}>
                        <LvIcon name="inbox" size={12} />
                        <span>{t.hubTabRecovery ?? "待处理与恢复"}</span>
                    </button>
                {/if}
            </div>
        {:else}
            <LvSection title={t.dashboard.todoTitle}>
                {#snippet actions()}
                    {#if ctx.openHubTab}
                        <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" onclick={() => ctx.openHubTab?.("recovery")}>
                            <span>{t.hubTabRecovery ?? "待处理与恢复"}</span>
                        </button>
                    {/if}
                {/snippet}
                {#if inboxOpen > 0}
                    <div class="lv-todo-row">
                        <span>{t.dashboard.todoInbox.replace("${n}", String(inboxOpen))}</span>
                        {#if ctx.openHubTab}<button class="b3-button b3-button--small" onclick={() => ctx.openHubTab?.("inbox")}>{t.dashboard.todoAct}</button>{/if}
                    </div>
                {/if}
                {#if suspended > 0}
                    <div class="lv-todo-row">
                        <span>{t.dashboard.todoSuspended.replace("${n}", String(suspended))}</span>
                        {#if ctx.restoreSuspendedToday}
                            <button class="b3-button b3-button--small" disabled={suspendedRestoreBusy} aria-busy={suspendedRestoreBusy} onclick={restoreSuspendedToday}>{suspendedRestoreBusy ? t.dashboard.todoSuspendedSaving : t.dashboard.todoSuspendedAct}</button>
                        {/if}
                    </div>
                    {#if suspendedRestoreError}
                        <div class="lv-todo-error">
                            <LvError message={suspendedRestoreError} onretry={suspendedRestoreBusy ? undefined : restoreSuspendedToday} retryLabel={t.dashboard.todoSuspendedRetry} />
                        </div>
                    {/if}
                {/if}
                {#if unfinishedAI}
                    <div class="lv-todo-row">
                        <span>{t.dashboard.todoAI.replace("${n}", String(unfinishedAI.total - unfinishedAI.done))}</span>
                        {#if ctx.openHubTab}<button class="b3-button b3-button--small" onclick={() => ctx.openHubTab?.("recovery")}>{t.dashboard.todoAIAct}</button>
                        {:else if ctx.openAIWizard}<button class="b3-button b3-button--small" onclick={() => ctx.openAIWizard?.()}>{t.dashboard.todoAIAct}</button>{/if}
                    </div>
                {/if}
                {#if dormantCount > 0 || dormantOffset > 0}
                    <div class="lv-todo-row">
                        <span>
                            {dormantCount > 0
                                ? (t.dashboard.todoDormant ? t.dashboard.todoDormant.replace("${n}", String(dormantCount)) : `发现 ${dormantCount} 处包含重点高亮但尚未制卡的沉睡知识`)
                                : "本批暂无更多沉睡高亮"}
                        </span>
                        <div class="fn__flex" style="gap: var(--lv-sp-1); align-items: center;">
                            {#if dormantOffset > 0}
                                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={dormantLoading} onclick={prevDormantBatch}>
                                    <span>上一批</span>
                                </button>
                            {/if}
                            {#if dormantHasMore}
                                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={dormantLoading} onclick={nextDormantBatch}>
                                    <span>换一批</span>
                                </button>
                            {/if}
                            {#if dormantCount > 0}
                                <button class="b3-button b3-button--small lv-btn-primary" disabled={dormantAwakening} onclick={awakenDormantKnowledge}>
                                    <LvIcon name="lightbulb" size={12} />
                                    <span>{dormantAwakening ? (t.dashboard?.todoSuspendedSaving ?? "收纳中…") : (t.dashboard.todoDormantAct ?? "去唤醒")}</span>
                                </button>
                            {/if}
                        </div>
                    </div>
                {/if}
            </LvSection>
        {/if}

        <!-- 分析类重型卡片已整体迁入独立「统计」菜单；今日页仅保留轻量紧凑直达入口 -->
        {#if ctx.openHubTab}
            <div class="lv-today-stats-entry" data-testid="dashboard-view-stats-entry">
                <div class="lv-today-stats-entry-info">
                    <span class="lv-today-stats-entry-icon" aria-hidden="true"><LvIcon name="chart" size={16} /></span>
                    <div class="lv-today-stats-entry-text">
                        <strong>{t.hubPrimaryStats ?? "统计"}</strong>
                        <small>{t.dashboard.viewStatsHint}</small>
                    </div>
                </div>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-stats-entry"
                    data-testid="dashboard-view-stats-btn"
                    onclick={() => ctx.openHubTab?.("stats")}
                >
                    <span>{t.dashboard.viewStats ?? "查看学习统计"} →</span>
                </button>
            </div>
        {/if}
    {/if}
        {/if}
</LvPage>

{#if showSmartDeckDialog}
    <SmartDeckDialog
        t={t}
        v2State={smartDeckV2State}
        reviewEngine={reviewEngine}
        decks={decks}
        rules={smartDeckRules}
        deckParentMap={ctx.getDeckParentMap?.() ?? {}}
        onSave={async (nextRules) => {
            await ctx.saveSmartDecks?.(nextRules);
            smartDeckRules = nextRules;
        }}
        onStart={(rule) => {
            showSmartDeckDialog = false;
            ctx.openReview({ smartDeckId: rule.id });
        }}
        onClose={() => (showSmartDeckDialog = false)}
    />
{/if}

<style lang="scss">
    .lv-exam-banner {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        margin-bottom: var(--lv-sp-4);
    }

    // 规则三：统计优先指标通栏（竖分割线替代卡片包裹，44px大数字与小标签）
    .lv-today-stats {
        display: flex;
        align-items: stretch;
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        margin-bottom: var(--lv-sp-4);
        overflow: hidden;
    }
    .lv-today-stats .lv-stat-cell {
        flex: 1;
        min-width: 0;
        display: flex;
        position: relative;

        &:not(:last-child) {
            border-right: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        }
    }
    :global(.lv-today-stats .lv-stat-cell .lv-card2) {
        flex: 1;
        min-width: 0;
        padding: calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 7);
        border-radius: 0;
        background: transparent;
        border: none;
        box-shadow: none;

        &:hover {
            transform: none;
            box-shadow: none;
            background: color-mix(in srgb, var(--lv-color-canvas) 50%, transparent);
        }
    }

    // Hero 右侧内嵌本周节奏小面板（填平右侧大片空白，保持首屏紧凑呼吸感）
    .lv-hero-week {
        flex: 0 0 min(100%, 356px);
        min-width: 0;
        box-sizing: border-box;
        padding: 12px 14px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-surface) 70%, transparent);
        border: 1px solid var(--lv-border);
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    .lv-hero-week-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        font-size: var(--lv-type-meta-size);
    }
    .lv-hero-week-streak {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        color: var(--lv-color-text);
        font-weight: var(--lv-fw-medium);
        b {
            font-weight: var(--lv-fw-bold);
            font-variant-numeric: tabular-nums;
            color: var(--lv-color-brand);
        }
    }
    .lv-hero-week-meta {
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }

    .lv-today-week-grid {
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        gap: 6px;
        margin: 0;
    }
    .lv-today-week-day {
        display: flex;
        min-width: 0;
        align-items: center;
        flex-direction: column;
        gap: 4px;
        padding: 6px 2px;
        border-radius: var(--lv-r-s);
        background: color-mix(in srgb, var(--lv-color-canvas) 65%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        cursor: default;
        transition: border-color var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease);

        .lv-week-day-label {
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-semibold);
            letter-spacing: 0.02em;
        }

        i {
            display: grid;
            width: 22px;
            height: 22px;
            place-items: center;
            border-radius: var(--lv-r-circle);
            background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
            font-size: var(--lv-type-meta-size);
            font-style: normal;
            transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);
        }

        &.lv-today-week-day-today {
            border-color: var(--lv-color-brand);
            background: color-mix(in srgb, var(--lv-color-brand) 8%, var(--lv-color-surface));
            i {
                background: var(--lv-primary-soft);
                color: var(--lv-color-brand);
                font-weight: var(--lv-fw-bold);
            }
        }

        &.lv-today-week-day-active i {
            background: var(--lv-color-data) !important;
            color: var(--lv-color-on-brand) !important;
            font-weight: var(--lv-fw-bold);
            outline: none !important;
        }

        &.lv-today-week-day-future {
            opacity: 0.55;
        }
    }
    .lv-today-week-summary { display: flex; align-items: center; justify-content: space-between; gap: var(--lv-sp-2); font-size: var(--lv-type-meta-size); color: var(--lv-color-text-muted); }
    .lv-today-week-summary strong { font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--lv-color-data-text); }
    .lv-today-week-summary small { color: var(--lv-color-text-muted); font-size: var(--lv-type-meta-size); font-weight: var(--lv-fw-normal); }
    @media (max-width: 780px) {
        .lv-hero-week {
            display: none;
        }
    }
    .lv-empty-decks-bar {
        display: flex;
        justify-content: center;
        margin-top: var(--lv-sp-2);
    }
    .lv-first-use {
        max-width: 860px;
        margin: calc(var(--lv-space-unit) * 18) auto;
        padding: clamp(calc(var(--lv-space-unit) * 11), 4vw, calc(var(--lv-space-unit) * 21));
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        background: var(--lv-color-surface);
        text-align: center;
    }
    .lv-first-use h2 { margin: calc(var(--lv-space-unit) * 4) 0; font-size: var(--lv-type-display-size); line-height: var(--lv-lh-body); }
    .lv-first-use > p { max-width: 560px; margin: 0 auto; color: var(--lv-color-text-muted); font-size: var(--lv-type-body-size); line-height: var(--lv-lh-relaxed); }
    .lv-empty-note-card {
        display: flex;
        align-items: flex-start;
        gap: calc(var(--lv-space-unit) * 4);
        max-width: 600px;
        margin: calc(var(--lv-space-unit) * 8) auto 0;
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 6);
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-primary-soft);
        text-align: left;
    }
    .lv-empty-note-icon {
        font-size: var(--lv-type-heading-size);
        line-height: 1.2;
        flex-shrink: 0;
    }
    .lv-empty-note-content strong {
        display: block;
        color: var(--lv-color-brand);
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-semibold);
        margin-bottom: calc(var(--lv-space-unit) * 1);
    }
    .lv-empty-note-content p {
        margin: 0;
        color: var(--lv-color-text);
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-reading);
        opacity: 0.9;
    }
    .lv-first-use-actions { display: flex; justify-content: center; flex-wrap: wrap; gap: var(--lv-sp-2); margin: calc(var(--lv-space-unit) * 11) 0 calc(var(--lv-space-unit) * 13); }
    .lv-first-use-actions button { min-height: 44px; }
    .lv-first-use-actions :global(.lv-btn-primary) {
        box-shadow: 0 0 0 0 color-mix(in srgb, var(--lv-color-brand) 40%, transparent);
        animation: lv-pulse-glow 2.4s infinite cubic-bezier(0.4, 0, 0.6, 1);
    }
    @keyframes lv-pulse-glow {
        0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--lv-color-brand) 40%, transparent); }
        50% { box-shadow: 0 0 0 6px color-mix(in srgb, var(--lv-color-brand) 0%, transparent); }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-first-use-actions :global(.lv-btn-primary) { animation: none; }
    }
    .lv-first-use-steps {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: var(--lv-sp-3);
        text-align: left;
    }
    .lv-first-use-steps > div {
        display: flex;
        min-width: 0;
        align-items: center;
        gap: var(--lv-sp-3);
        padding: calc(var(--lv-space-unit) * 5) calc(var(--lv-space-unit) * 6);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-2px);
            border-color: var(--lv-primary-border);
            box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        }
    }
    .lv-first-use-steps span {
        display: grid;
        width: 32px;
        height: 32px;
        flex: none;
        place-items: center;
        border-radius: var(--lv-r-circle);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-bold);
        border: 1px solid var(--lv-primary-border);
        box-shadow: var(--lv-shadow-1);
    }
    .lv-dashboard-action-group {
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 3);
        flex-wrap: wrap;
    }
    .lv-btn-action {
        display: inline-flex;
        align-items: center;
        min-height: 32px;
        white-space: nowrap;
        gap: calc(var(--lv-space-unit) * 2 + var(--lv-space-hairline));
        font-size: var(--lv-type-control-size);
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 5);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        color: var(--lv-color-text-muted);
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

        &:hover:not(:disabled) {
            color: var(--lv-color-brand);
            border-color: var(--lv-color-brand);
            background: color-mix(in srgb, var(--lv-color-brand) 6%, var(--lv-color-surface));
        }

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-hero-budget-pill {
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        height: 30px;
        min-height: 30px;
        padding: 0 calc(var(--lv-space-unit) * 4);
        border-radius: var(--lv-r-pill);
        background: color-mix(in srgb, var(--lv-color-text) 5%, transparent);
        border: 1px solid var(--lv-border);
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text);
        box-sizing: border-box;

        .lv-hero-budget-label {
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
            white-space: nowrap;
        }
        .lv-hero-budget-select {
            border: none !important;
            outline: none !important;
            background: transparent !important;
            font-size: var(--lv-type-meta-size) !important;
            font-weight: var(--lv-fw-semibold) !important;
            color: var(--lv-color-brand) !important;
            padding: 0 calc(var(--lv-space-unit) * 1) !important;
            height: auto !important;
            min-height: unset !important;
            line-height: normal !important;
            box-shadow: none !important;
            cursor: pointer;

            &:focus-visible {
                outline: 2px solid var(--lv-color-focus, var(--lv-color-brand)) !important;
                outline-offset: 2px !important;
                border-radius: var(--lv-r-xs) !important;
            }
        }
    }
    /* WO-11：复习引擎开关——与可用时间胶囊同排、可换行；390 下整行铺满且保持 44px 触达 */
    .lv-hero-engine-pill {
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        min-height: 30px;
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
        border-radius: var(--lv-r-pill);
        background: color-mix(in srgb, var(--lv-color-text) 5%, transparent);
        border: 1px solid var(--lv-border);
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text);
        box-sizing: border-box;
        max-width: 100%;
        flex-wrap: wrap;
        row-gap: calc(var(--lv-space-unit) * 1);

        .lv-hero-budget-label {
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
            white-space: nowrap;
            padding-inline-start: calc(var(--lv-space-unit) * 2);
        }
        :global(.lv-seg) {
            background: transparent;
            border-color: transparent;
            padding: 0;
        }
    }
    @media (max-width: 780px) {
        .lv-hero-engine-pill {
            width: 100%;
            justify-content: space-between;
        }
        /* topic#203（孙堃 msg#23143）：引擎分段视觉收至 32px，借透明 ::after 保留 44px 纵向触控热区 */
        .lv-hero-engine-pill :global(.lv-seg-item) {
            position: relative;
            min-height: 32px;
            height: 32px;
        }
        .lv-hero-engine-pill :global(.lv-seg-item)::after {
            content: "";
            position: absolute;
            inset: -6px 0;
            border-radius: inherit;
        }
    }
    .lv-first-use-steps p {
        margin: 0;
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-lh-reading, 1.65);
        max-width: 48em;
        text-wrap: pretty;
    }
    .lv-refresh-status { margin: 0 0 var(--lv-sp-2); color: var(--lv-color-text-muted); font-size: var(--lv-type-control-size); }
    .lv-today-decks-list {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr));
        gap: var(--lv-sp-3);
    }
    .lv-deck-cluster {
        grid-column: 1 / -1;
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-deck-cluster-head {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: transparent;
        border: none;
        padding: 4px 8px;
        cursor: pointer;
        text-align: left;
        color: var(--lv-color-text);
        border-radius: var(--b3-border-radius);
        width: fit-content;
        &:hover {
            background: color-mix(in srgb, var(--lv-color-brand) 8%, transparent);
            color: var(--lv-color-brand);
        }
    }
    .lv-cluster-arrow {
        display: inline-flex;
        align-items: center;
    }
    .lv-cluster-meta {
        margin-left: 6px;
        font-variant-numeric: tabular-nums;
        color: var(--lv-color-text-muted);
    }
    .lv-deck-cluster-items {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr));
        gap: var(--lv-sp-3);
        padding-left: var(--lv-sp-3);
        border-left: 2px dashed color-mix(in srgb, var(--lv-color-brand) 30%, transparent);
    }
    .lv-today-deck--nested {
        background: color-mix(in srgb, var(--b3-theme-surface) 90%, var(--b3-theme-surface-lighter));
    }

    .lv-today-deck {
        min-width: 0;
        min-height: 56px;
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 6);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        text-align: left;
        cursor: default;
        &--pinned {
            border-color: color-mix(in srgb, var(--lv-color-warning) 40%, var(--lv-border));
            .lv-deck-icon-badge {
                color: var(--lv-color-warning);
            }
        }
        transition: transform var(--lv-dur-2) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease);

        &:hover {
            transform: translateY(-2px);
            border-color: var(--lv-primary-border);
            box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        }

        &.lv-today-deck--has-cards {
            border-color: color-mix(in srgb, var(--lv-color-brand) 18%, var(--lv-border));
            &:hover {
                border-color: var(--lv-primary-border);
                box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
            }
        }

        .lv-today-deck-main-btn {
            display: flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 3);
            min-width: 0;
            flex: 0 1 auto;
            background: transparent;
            border: none;
            padding: 0;
            cursor: pointer;
            text-align: left;
            color: inherit;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:hover .lv-today-deck-name {
                color: var(--lv-color-brand);
            }
            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-radius: var(--lv-r-m);
            }
        }
        .lv-today-deck-name {
            min-width: 0;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            font-size: var(--lv-type-body-size);
            font-weight: var(--lv-fw-semibold);
        }
        .lv-today-deck-actions {
            display: flex;
            flex-wrap: nowrap;
            align-items: center;
            gap: var(--lv-sp-2);
            margin-left: auto;
            min-width: 0;
            max-width: 100%;
            flex-shrink: 0;
        }
        .lv-deck-quick-btn {
            border-radius: var(--lv-r-pill);
            padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline)) calc(var(--lv-space-unit) * 5);
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-semibold);
            color: var(--lv-color-brand);
            border-color: var(--lv-primary-border);
            white-space: nowrap;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

            &:hover:not(:disabled) {
                background: var(--lv-primary-soft);
                border-color: var(--lv-color-brand);
            }

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }

            &:disabled {
                color: var(--lv-color-text-muted) !important;
                border-color: var(--lv-border) !important;
                background: transparent !important;
                opacity: 0.65;
            }
        }
        .lv-deck-icon-badge {
            width: 32px;
            height: 32px;
            border-radius: var(--lv-r-notice);
            background: color-mix(in srgb, var(--lv-color-brand) 10%, var(--lv-color-surface));
            color: var(--lv-color-brand);
            border: 1px solid color-mix(in srgb, var(--lv-color-brand) 18%, transparent);
            display: grid;
            place-items: center;
            flex-shrink: 0;
            box-shadow: 0 1px 3px color-mix(in srgb, var(--lv-color-brand) 12%, transparent);
        }
        .lv-today-deck-count {
            font-size: var(--lv-type-caption-size);
            color: var(--lv-color-text-muted);
            background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
            padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline)) calc(var(--lv-space-unit) * 4);
            border-radius: var(--lv-r-pill);
            font-variant-numeric: tabular-nums;
            font-weight: var(--lv-fw-medium);
            white-space: nowrap;
        }
    }
    .lv-today-deck:focus-visible { outline: 2px solid var(--lv-color-brand); outline-offset: 2px; }

    @container lv-hub (max-width: 840px) {
        :global(.lv-hero) {
            flex-direction: column;
            align-items: stretch;
        }
        .lv-hero-week {
            flex: 1 1 auto;
            width: 100%;
        }
    }
    @container lv-hub (max-width: 780px) {
        .lv-today-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .lv-today-stats .lv-stat-cell:nth-child(2n) { border-right: none; }
        .lv-today-stats .lv-stat-cell:nth-child(-n+2) { border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); }
    }
    .lv-today-decks-head-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-1);
        align-items: center;
    }

    @container lv-hub (max-width: 560px) {
        .lv-first-use-steps { grid-template-columns: 1fr; }
    }

    .lv-todo-quiet {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: 10px 14px;
        margin: var(--lv-sp-3) 0 var(--lv-sp-4);
        background: color-mix(in srgb, var(--lv-color-text) 3%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);

        .lv-todo-quiet-left {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            color: var(--lv-color-text);
        }
    }
    .lv-today-stats-entry {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-3);
        padding: 12px 16px;
        margin: var(--lv-sp-3) 0 var(--lv-sp-2);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        flex-wrap: wrap;
    }
    .lv-today-stats-entry-info {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
    }
    .lv-today-stats-entry-icon {
        width: 30px;
        height: 30px;
        border-radius: 9px;
        display: grid;
        place-items: center;
        flex: none;
        background: var(--lv-indigo-soft, var(--lv-primary-soft));
        color: var(--lv-indigo-accent-strong, var(--lv-color-brand));
        border: 1px solid var(--lv-indigo-border, var(--lv-primary-border));
    }
    .lv-today-stats-entry-text {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;

        strong {
            font-size: 13px;
            font-weight: 600;
            color: var(--lv-color-text);
        }
        small {
            font-size: var(--lv-type-meta-size);
            color: var(--lv-color-text-muted);
        }
    }
    .lv-btn-stats-entry {
        border-radius: var(--lv-r-pill);
        padding: 4px 14px;
        min-height: 32px;
        font-size: 12px;
        font-weight: 600;
        color: var(--lv-indigo-accent-strong, var(--lv-color-brand));
        border-color: var(--lv-indigo-border, var(--lv-primary-border));
        background: var(--lv-indigo-soft, var(--lv-primary-soft));
        white-space: nowrap;

        &:hover {
            background: var(--lv-indigo-accent, var(--lv-color-brand));
            border-color: var(--lv-indigo-accent, var(--lv-color-brand));
            color: var(--lv-color-on-brand);
        }
    }

    /* T08 待处理行（docs/40 批 5）：行式布局 + 右侧动作 */
    .lv-todo-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        font-size: var(--lv-type-body-size);
        /* R52 .row：16px 行距 + 发丝分隔线（末行无线） */
        padding: var(--lv-sp-4) 0;
        border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
    }
    .lv-todo-row:last-child { border-bottom: none; }
    .lv-todo-error { margin-top: var(--lv-sp-2); }
    .lv-unfinished-ai {
        display: block;
        width: 100%;
        text-align: left;
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        border: 1px dashed var(--lv-primary-border, var(--lv-color-brand));
        border-radius: var(--lv-r-m);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        margin-bottom: var(--lv-sp-3);
        cursor: pointer;
        &:hover { background: var(--lv-primary-softer, transparent); }
    }
    .lv-loading {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        .lv-sk-hero { height: 172px; border-radius: var(--lv-r-l); }
        .lv-sk-tiles { display: flex; gap: var(--lv-sp-3); }
        .lv-sk-tile { flex: 1; height: 96px; border-radius: var(--lv-r-m); }
        @container lv-hub (max-width: 740px) {
            .lv-sk-tiles { flex-wrap: wrap; }
            .lv-sk-tile { flex: 1 1 40%; }
        }
    }
    @container lv-hub (max-width: 620px) {
        .lv-first-use { margin: var(--lv-sp-3) 0; }
        .lv-first-use-steps { grid-template-columns: 1fr; gap: 0; }
        .lv-first-use-steps > div { padding: var(--lv-sp-2) 0; }
    }

    @media (max-width: 780px) {
        .lv-today-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .lv-today-stats .lv-stat-cell:nth-child(2n) { border-right: none; }
        .lv-today-stats .lv-stat-cell:nth-child(-n+2) { border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); }
    }
    /* A-C-03：390 移动仪表盘关键控件 ≥44px 触控目标（刷新/可用时间/开始复习/工具钮/卡组主钮）
       全局 index.scss 的 .lv-cards-root/.lv-hero-cta 规则特异性更高（3 类）且加载在后，这里用 !important 锁定实测尺寸。 */
    @media (max-width: 780px), (pointer: coarse) {
        .lv-btn-action {
            min-height: 44px !important;
        }
        /* topic#203（孙堃 msg#23143）：可用时间胶囊收为 30px 紧凑展示胶囊（消除 145×46px 视觉膨胀），主按钮/刷新/开始复习/卡组按钮保持 ≥44px */
        .lv-hero-budget-pill {
            height: 30px !important;
            min-height: 30px !important;
        }
        .lv-hero-budget-pill .lv-hero-budget-select {
            height: 28px !important;
            min-height: 28px !important;
            padding-top: 0 !important;
            padding-bottom: 0 !important;
        }
        .lv-hero-cta :global(.b3-button) {
            height: auto !important;
            min-height: 44px !important;
        }
        .lv-today-deck-main-btn {
            min-height: 44px !important;
        }
        /* F-13：「我的卡组」三枚快捷按钮（突击/复习/管理）移动与粗指针下 ≥44×44 有效热区；
           锁定 height:auto 覆盖宿主/全局 small 按钮固定 32px 高度，桌面细指针保持紧凑布局。 */
        .lv-deck-quick-btn {
            min-height: 44px !important;
            height: auto !important;
            min-width: 44px;
        }
        /* topic#149：Hub 今日页 6 个入口（突击快刷/卡组管理/闪卡明细/待处理与恢复/去唤醒/查看学习统计）
           在移动与粗指针下补齐 ≥44×44 真实盒模型热区；桌面细指针保持 32px 紧凑。
           Svelte 作用域哈希保证 .lv-btn-tool 仅命中 dashboard 自身按钮。 */
        .lv-btn-tool,
        .lv-todo-row .b3-button,
        .lv-btn-stats-entry {
            min-height: 44px !important;
            height: auto !important;
            min-width: 44px;
        }
    }
    @media (max-width: 680px) {
        .lv-first-use {
            padding: 12px !important;
            margin: 4px 0 0 !important;
        }
        .lv-first-use h2 {
            margin: 4px 0 6px;
        }
        .lv-first-use > .lv-eyebrow,
        .lv-first-use .lv-empty-note-card,
        .lv-first-use .lv-first-use-steps,
        .lv-first-use .lv-first-use-tour-btn {
            display: none !important;
        }
        .lv-first-use-actions {
            margin: 10px 0 0 !important;
            gap: 6px;
            flex-direction: column;
            align-items: stretch;
        }
        .lv-first-use-actions button {
            width: 100%;
            justify-content: center;
        }
    }
    @media (max-width: 560px) {
        .lv-first-use-steps { grid-template-columns: 1fr; }
    }
</style>
