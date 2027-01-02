<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    // BI-25 维护债务队列（Hub 懒加载子页）：卡面无效/重复/泄漏/过长/待审核只读诊断。
    // 「暂缓今日」=今日不学（可逆，次日恢复，不改变 due 语义）；「打开来源」回原文档。
    import { onDestroy, onMount } from "svelte";
    import LvPage from "./kit/LvPage.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvSkeleton from "./kit/LvSkeleton.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvError from "./kit/LvError.svelte";
    import { lvConfirm } from "./kit/lvConfirm";
    import LvIcon from "./kit/LvIcon.svelte";
    import { groupDebts, detectDebts, DEBT_KINDS, type DebtItem, type DebtKind } from "@/core/maintenance-queue";
    import { diffLines } from "@/core/line-diff";
    import type { SourceHealthHistoryItem } from "@/core/source-health-store";
    import MisconceptionPanel from "./misconception-panel.svelte";
    import type { MisconceptionCluster } from "@/core/misconception-cluster";
    import { proposeLegacyCardUpgrades } from "@/core/delimited-qa";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";
    import { hasV2TransportAvailable, isV2Active, listV2SchedulerPresets, openNativeV2ReviewTab } from "@/api/v2-adapter";
    import { getFlashcardEntity, inspectFlashcardInvalidSources, listFlashcardConflicts, mutateFlashcardEntities, queryFlashcards } from "@/api/v2-client";
    import { sqlQuery } from "@/api/siyuan";
    import { createPluginRevlogShardStorage } from "@/api/revlog-shard-storage";
    import { showMessage } from "@/libs/notice";
    import { loadAndMergeRevlogWithShards, resolveRevlogDeviceId } from "@/core/revlog-shards";
    import {
        GRAPH_DEFAULT_MAX_CARDS,
        GRAPH_HUB_DEGREE_LIMIT,
        buildDiffusionReviewRequest,
        expandGraphDiffusion,
        type GraphDiffusionResult,
        type GraphEdge,
    } from "@/core/graph-diffusion";
    import {
        FSRS_WEIGHT_COUNT,
        applyFsrsWeights,
        fitFsrsWeightsAsync,
        previewFsrsWeightWrite,
        type FitResult,
        type FsrsPresetIO,
        type FsrsPresetSnapshot,
        type FsrsPresetWritePreview,
        type FsrsReviewSample,
    } from "@/core/fsrs-optimizer";
    import { requestScope } from "@/libs/core/lv-async-scope";

    import type { FlashcardV2State } from "@/api/v2-contract";
    import {
        normalizeConflictGroups,
        normalizeInvalidSourcesReport,
        summarizeNativeInvalidSources,
        type NativeConflictGroup,
        type NativeInvalidSourcesReport,
    } from "@/core/native-maintenance";

    let pageRootEl = $state<HTMLElement | null>(null);

    let {
        i18n,
        maintenance,
        getV2State,
        onStartDiffusionReview,
        aiDiagnose,
    }: {
        i18n: any;
        getV2State?: () => FlashcardV2State | null;
        /** WO-12 ② 工作台按扩散集合复习（宿主不接时退回「打开首张卡」） */
        onStartDiffusionReview?: (request: { mode: "native" | "workbench"; cardIDs: string[]; blockIDs: string[] }) => void | Promise<void>;
        /** WO-12 ④ 维护 AI 诊断三个可选入口（水蛭拆卡/重复合并/来源变更分级），未接线时只提示、不自动调用 */
        aiDiagnose?: (kind: "leech-split" | "duplicate-merge" | "source-change") => Promise<string> | string | void;
        maintenance: {
            scan: () => Promise<{
                items: { blockID: string; md: string; baselineMarkdown?: string; memo?: string; state?: string; rootID?: string; occlusion?: boolean; exists?: boolean; mediaRefs?: string[]; mediaBroken?: string[]; mediaUnknown?: string[]; sourceHealthIssues?: { kind: string; detail: string }[] }[];
                sourceHealthHistory?: SourceHealthHistoryItem[];
                approximateDuplicates?: { blockIDs: [string, string]; similarity: number; method: "containment" | "ngram" }[];
                error?: string;
            }>;
            previewRepair: (proposals: { blockID: string; afterMarkdown: string; expectedMarkdown?: string; reason?: string }[]) => Promise<{
                previewID: string;
                ok: boolean;
                errors: string[];
                diffs: { blockID: string; action: string; beforeMarkdown?: string; afterMarkdown?: string; errors?: string[] }[];
                summary: { update: number; unchanged: number; rejected: number };
            }>;
            applyRepair: (previewID: string) => Promise<{ blockIDs: string[] }>;
            getLastRepairRecord?: () => {
                previewID: string;
                appliedAt: number;
                summary: { update: number; unchanged: number; rejected: number };
                diffs: { blockID: string; action: string; beforeMarkdown?: string; afterMarkdown?: string; errors?: string[] }[];
            } | null;
            rollbackLastRepair?: () => Promise<{ blockIDs: string[]; previewID: string }>;
            /** Explicitly accept the current source and move its fingerprint baseline. */
            acknowledgeSourceHealth?: (blockID: string) => Promise<void>;
            suspendToday: (blockIDs: string[]) => Promise<void>;
            unsuspendToday: (blockIDs: string[]) => Promise<void>;
            isSuspendedToday: (blockID: string) => boolean;
            openSource: (blockID: string) => Promise<void>;
            openCard: (blockID: string) => void;
            openDynamicBoardDoc?: () => void | Promise<void>;
            getMisconceptionClusters?: () => Promise<MisconceptionCluster[]>;
            /** WO-12 制卡增强面板：必须由宿主（shell）打开——hub chunk 没有 dialogs chunk 的弹窗挂载器 */
            openFormulaDualTool?: (mode: "formula" | "dual") => void | Promise<void>;
        };
    } = $props();

    const t = $derived(i18n.maintenance);
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    let scanning = $state(true);
    let scanSeq = 0;
    let errorMsg = $state("");
    let groups = $state<Record<DebtKind, DebtItem[]>>(groupDebts([]));
    let excerpts = $state<Map<string, string>>(new Map());
    let cardMap = $state<Map<string, { md: string; baselineMarkdown?: string; memo?: string; rootID?: string; mediaRefs?: string[]; mediaBroken?: string[]; mediaUnknown?: string[]; sourceHealthIssues?: { kind: string; detail: string }[] }>>(new Map());
    let sourceHistories = $state<SourceHealthHistoryItem[]>([]);
    let historyExpanded = $state(false);
    let historyLimits = $state<Record<string, number>>({});
    let approximateDuplicates = $state<{ blockIDs: [string, string]; similarity: number; method: "containment" | "ngram" }[]>([]);
    type SimilarDecision = { action: "keep"; blockID: string } | { action: "ignore" };
    const SIMILAR_DECISIONS_KEY = "lv-cards.maintenance.approximate-duplicates.v1";
    let similarDecisions = $state<Record<string, SimilarDecision>>({});
    let misconceptionClusters = $state<MisconceptionCluster[]>([]);

    // ---- V2（SiYuan 3.9 原生闪卡）维护：失效源与未解决冲突（T-NC-03 全切原生端点）----
    // 直接调 /api/flashcard/inspectInvalidSources 与 /api/flashcard/listConflicts；
    // 不再通过 queryCards 客户端扫描推断。只读展示，修复/冲突解决沿用原生管理处。
    const V2_INVALID_SAMPLE_LIMIT = 50;
    const V2_CONFLICT_PAGE_LIMIT = 100;
    let v2Invalid = $state<{ report: NativeInvalidSourcesReport; summary: ReturnType<typeof summarizeNativeInvalidSources>; scannedAt: number } | null>(null);
    let v2Conflicts = $state<{ groups: NativeConflictGroup[]; scannedAt: number } | null>(null);
    let v2InvalidBusy = $state(false);
    let v2InvalidError = $state("");
    let v2ConflictsError = $state("");
    let v2NativeSeq = 0;

    function resolveV2(): FlashcardV2State | null {
        if (getV2State) return getV2State();
        try {
            return ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null) as FlashcardV2State | null;
        } catch {
            return null;
        }
    }

    async function scanV2NativeHealth() {
        const seq = ++v2NativeSeq;
        v2InvalidError = "";
        v2ConflictsError = "";
        const v2State = resolveV2();
        if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
            // 非 V2 轨道：整块隐藏，既有 V1 扫描结果保持不变。
            v2Invalid = null;
            v2Conflicts = null;
            v2InvalidBusy = false;
            return;
        }
        v2InvalidBusy = true;
        const invalidTask = (async () => {
            const raw = await inspectFlashcardInvalidSources({});
            if (seq !== v2NativeSeq) return;
            const report = normalizeInvalidSourcesReport(raw);
            v2Invalid = { report, summary: summarizeNativeInvalidSources(report, V2_INVALID_SAMPLE_LIMIT), scannedAt: Date.now() };
        })().catch((e) => {
            if (seq === v2NativeSeq) {
                v2Invalid = null;
                v2InvalidError = sanitizeLvUserError(e);
            }
        });
        const conflictTask = (async () => {
            const raw = await listFlashcardConflicts({ limit: V2_CONFLICT_PAGE_LIMIT, offset: 0 });
            if (seq !== v2NativeSeq) return;
            v2Conflicts = { groups: normalizeConflictGroups(raw), scannedAt: Date.now() };
        })().catch((e) => {
            if (seq === v2NativeSeq) {
                v2Conflicts = null;
                v2ConflictsError = sanitizeLvUserError(e);
            }
        });
        try {
            await Promise.all([invalidTask, conflictTask]);
        } finally {
            if (seq === v2NativeSeq) v2InvalidBusy = false;
        }
    }

    type LastRepair = NonNullable<ReturnType<NonNullable<typeof maintenance.getLastRepairRecord>>>;
    let lastRepair = $state<LastRepair | null>(null);
    let lastRepairDiffOpen = $state(false);
    let rollbackBusy = $state(false);
    let rollbackError = $state("");
    let rollbackSuccess = $state("");

    function refreshLastRepair() {
        lastRepair = maintenance.getLastRepairRecord?.() ?? null;
    }
    let suspended = $state<Set<string>>(new Set());
    let live = $state("");
    type SuspendAction = { type: "suspend" | "resume"; ids: string[]; message: string; group?: DebtKind };
    let pendingAction = $state<SuspendAction | null>(null);
    let failedAction = $state<SuspendAction | null>(null);
    let actionError = $state("");
    let sourcePendingId = $state("");
    let sourceError = $state("");
    let sourceErrorId = $state("");
    let sourceHealthPendingId = $state("");
    let sourceHealthError = $state("");
    let sourceHealthErrorId = $state("");
    type RepairPreview = {
        previewID: string;
        ok: boolean;
        errors: string[];
        diffs: { blockID: string; action: string; beforeMarkdown?: string; afterMarkdown?: string; errors?: string[] }[];
        summary: { update: number; unchanged: number; rejected: number };
    };
    let repairDrafts = $state<Record<string, string>>({});
    let repairPreview = $state<RepairPreview | null>(null);
    let repairBusy = $state(false);
    let repairError = $state("");
    const repairableKinds = new Set<DebtKind>(["invalidCard", "leak", "tooLong", "sourceHealth"]);
    const repairText = (key: string, fallback: string): string => t[key] ?? fallback;

    function healthKindLabel(kind: string): string {
        return t.sourceHealthKinds?.[kind] ?? kind;
    }

    function healthDate(at?: number): { iso: string; text: string } | null {
        if (typeof at !== "number" || !Number.isFinite(at)) return null;
        const date = new Date(at);
        if (!Number.isFinite(date.getTime())) return null;
        return { iso: date.toISOString(), text: date.toLocaleString() };
    }

    function historySummary(records: SourceHealthHistoryItem["records"]): string {
        const unresolved = records.filter(record => !record.resolved).length;
        return t.sourceHealthHistoryCount.replace("${open}", String(unresolved)).replace("${resolved}", String(records.length - unresolved));
    }

    function lastHealthEvent(source: SourceHealthHistoryItem): number {
        return source.records.reduce((latest, record) => Math.max(latest, record.at, record.resolvedAt ?? record.at), 0);
    }

    function excerpt(md: string): string {
        const text = (md ?? "").replace(/==([^=]*)==/g, "$1").replace(/\s+/g, " ").trim();
        return text.length > 60 ? `${text.slice(0, 60)}…` : text;
    }

    /**
     * Keep the decision attached to the pair's IDs rather than its scan order.
     * A later scan can return the same pair in the opposite order.
     */
    function similarPairKey(blockIDs: readonly [string, string]): string {
        return [...blockIDs].map(String).sort().join("\u001f");
    }

    function loadSimilarDecisions() {
        try {
            const raw = window.localStorage.getItem(SIMILAR_DECISIONS_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
            const next: Record<string, SimilarDecision> = {};
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                if (!value || typeof value !== "object" || Array.isArray(value)) continue;
                const item = value as Record<string, unknown>;
                if (item.action === "ignore") next[key] = { action: "ignore" };
                else if (item.action === "keep" && typeof item.blockID === "string" && item.blockID) {
                    next[key] = { action: "keep", blockID: item.blockID };
                }
            }
            similarDecisions = next;
        } catch {
            // Private mode or a blocked storage API should never stop the scan.
        }
    }

    function persistSimilarDecisions() {
        try {
            window.localStorage.setItem(SIMILAR_DECISIONS_KEY, JSON.stringify(similarDecisions));
        } catch {
            // Decisions are advisory UI state; an unavailable local store is safe.
        }
    }

    function decideSimilar(candidate: { blockIDs: [string, string] }, decision: SimilarDecision) {
        const key = similarPairKey(candidate.blockIDs);
        similarDecisions = { ...similarDecisions, [key]: decision };
        persistSimilarDecisions();
        live = decision.action === "ignore" ? t.decisionIgnored : t.decisionKept;
    }

    function decisionFor(candidate: { blockIDs: [string, string] }): SimilarDecision | undefined {
        return similarDecisions[similarPairKey(candidate.blockIDs)];
    }

    function addRepairDraft(blockID: string, initialMd?: string) {
        const card = cardMap.get(blockID);
        if (!card) return;
        repairDrafts = { ...repairDrafts, [blockID]: initialMd ?? card.md };
        repairPreview = null;
        repairError = "";
    }

    function updateRepairDraft(blockID: string, value: string) {
        repairDrafts = { ...repairDrafts, [blockID]: value };
        repairPreview = null;
        repairError = "";
    }

    function removeRepairDraft(blockID: string) {
        const next = { ...repairDrafts };
        delete next[blockID];
        repairDrafts = next;
        repairPreview = null;
        repairError = "";
    }

    async function previewRepairs() {
        if (repairBusy || rollbackBusy || scanning || sourceHealthPendingId) return;
        const proposals = Object.entries(repairDrafts).map(([blockID, afterMarkdown]) => ({
            blockID,
            afterMarkdown,
            expectedMarkdown: cardMap.get(blockID)?.md,
            reason: "maintenance-manual-repair",
        }));
        if (proposals.length === 0) return;
        repairBusy = true;
        repairError = "";
        try {
            repairPreview = await maintenance.previewRepair(proposals);
        } catch (e) {
            repairPreview = null;
            repairError = sanitizeLvUserError(e);
        } finally {
            repairBusy = false;
        }
    }

    async function rollbackRepair() {
        if (rollbackBusy || repairBusy || scanning || sourceHealthPendingId || !lastRepair || !maintenance.rollbackLastRepair) return;
        const confirmText = repairText("rollbackConfirm", "确定撤销上次批量修复？卡片将恢复为修复前快照；若某张卡片已发生后续编辑，将自动阻断以保护最新内容。");
        if (!await lvConfirm({ title: repairText("confirmTitle", "请确认操作"), content: confirmText })) return;
        rollbackBusy = true;
        rollbackError = "";
        rollbackSuccess = "";
        try {
            await maintenance.rollbackLastRepair();
            rollbackSuccess = repairText("rollbackSuccess", "已成功撤销上次批量修复，卡片已恢复为修复前快照。");
            live = rollbackSuccess;
            repairPreview = null;
            refreshLastRepair();
            await runScan();
        } catch (e) {
            rollbackError = sanitizeLvUserError(e);
        } finally {
            rollbackBusy = false;
        }
    }

    async function applyRepairs() {
        if (repairBusy || rollbackBusy || scanning || sourceHealthPendingId || !repairPreview?.ok) return;
        const confirmText = repairText("repairConfirm", "将写入 ${n} 张卡片并保留修复前快照，确定继续吗？")
            .replace("${n}", String(repairPreview.summary.update));
        if (!await lvConfirm({ title: repairText("confirmTitle", "请确认操作"), content: confirmText })) return;
        repairBusy = true;
        repairError = "";
        try {
            await maintenance.applyRepair(repairPreview.previewID);
            live = repairText("repairDone", "批量修复已完成");
            repairDrafts = {};
            repairPreview = null;
            refreshLastRepair();
            await runScan();
        } catch (e) {
            repairError = sanitizeLvUserError(e);
        } finally {
            repairBusy = false;
        }
    }

    async function runScan() {
        const seq = ++scanSeq;
        scanning = true;
        repairPreview = null;
        errorMsg = "";
        // V2 失效源/冲突（原生端点）与 V1 体检并行，互不阻塞：非 V2 轨道时立即返回，不改动既有结果。
        void scanV2NativeHealth();
        try {
            const result = await maintenance.scan();
            if (seq !== scanSeq) return;
            const scannedCards = result.items;
            groups = groupDebts(detectDebts(scannedCards));
            excerpts = new Map(scannedCards.map(c => [c.blockID, excerpt(c.md)]));
            cardMap = new Map(scannedCards.map(c => [c.blockID, { md: c.md, baselineMarkdown: c.baselineMarkdown, memo: (c as any).memo, rootID: c.rootID, mediaRefs: c.mediaRefs, mediaBroken: c.mediaBroken, mediaUnknown: c.mediaUnknown, sourceHealthIssues: c.sourceHealthIssues }]));
            sourceHistories = [...(result.sourceHealthHistory ?? [])].sort((left, right) => lastHealthEvent(right) - lastHealthEvent(left));
            approximateDuplicates = result.approximateDuplicates ?? [];
            suspended = new Set(scannedCards.filter(c => maintenance.isSuspendedToday(c.blockID)).map(c => c.blockID));
            errorMsg = result.error ? i18n.scanPartial.replace("${error}", result.error) : "";
            if (maintenance.getMisconceptionClusters) {
                try {
                    misconceptionClusters = await maintenance.getMisconceptionClusters();
                } catch {
                    misconceptionClusters = [];
                }
            }
            live = t.scanned;
        } catch (e: any) {
            if (seq === scanSeq) errorMsg = sanitizeLvUserError(e);
        } finally {
            if (seq === scanSeq) scanning = false;
        }
    }

    async function runSuspendAction(action: SuspendAction) {
        if (pendingAction) return;
        pendingAction = action;
        actionError = "";
        try {
            if (action.type === "suspend") await maintenance.suspendToday(action.ids);
            else await maintenance.unsuspendToday(action.ids);
            const next = new Set(suspended);
            for (const id of action.ids) {
                if (action.type === "suspend") next.add(id);
                else next.delete(id);
            }
            suspended = next;
            live = action.message;
            failedAction = null;
        } catch (e) {
            failedAction = action;
            const detail = sanitizeLvUserError(e);
            actionError = t.actionFailed.replace("${error}", detail);
        } finally {
            pendingAction = null;
        }
    }

    function retryAction() {
        if (failedAction) void runSuspendAction(failedAction);
    }

    function suspendOne(id: string) {
        void runSuspendAction({ type: "suspend", ids: [id], message: t.suspendedToday });
    }

    function suspendGroup(kind: DebtKind) {
        const ids = groups[kind].map(d => d.blockID);
        if (ids.length === 0) return;
        void runSuspendAction({ type: "suspend", ids, group: kind, message: t.suspendedGroup.replace("${n}", String(ids.length)) });
    }

    function resumeOne(id: string) {
        void runSuspendAction({ type: "resume", ids: [id], message: t.resumedToday });
    }

    function resumeGroup(kind: DebtKind) {
        const ids = groups[kind].map(d => d.blockID).filter(id => suspended.has(id));
        if (ids.length === 0) return;
        void runSuspendAction({ type: "resume", ids, group: kind, message: t.resumedGroup.replace("${n}", String(ids.length)) });
    }

    const allDebtBlockIds = $derived.by(() => {
        const set = new Set<string>();
        for (const k of DEBT_KINDS) {
            for (const item of groups[k]) {
                set.add(item.blockID);
            }
        }
        return Array.from(set);
    });

    const unSuspendedDebtCount = $derived(
        allDebtBlockIds.filter(id => !suspended.has(id)).length
    );

    function suspendAllDebts() {
        const ids = allDebtBlockIds.filter(id => !suspended.has(id));
        if (ids.length === 0) return;
        void runSuspendAction({
            type: "suspend",
            ids,
            message: `已批量暂挂 ${ids.length} 张体检异常卡片（今日不学）`,
        });
    }

    function resumeAllDebts() {
        const ids = allDebtBlockIds.filter(id => suspended.has(id));
        if (ids.length === 0) return;
        void runSuspendAction({
            type: "resume",
            ids,
            message: `已批量恢复 ${ids.length} 张体检异常卡片`,
        });
    }

    function actionIsPending(type: SuspendAction["type"], id: string): boolean {
        return pendingAction?.type === type && pendingAction.ids.includes(id);
    }

    function groupIsPending(type: SuspendAction["type"], kind: DebtKind): boolean {
        return pendingAction?.type === type && pendingAction.group === kind;
    }

    async function openSource(blockID: string) {
        if (sourcePendingId) return;
        sourcePendingId = blockID;
        sourceError = "";
        sourceErrorId = "";
        try {
            await maintenance.openSource(blockID);
        } catch (e) {
            const detail = sanitizeLvUserError(e);
            sourceError = t.openFailed.replace("${error}", detail);
            sourceErrorId = blockID;
        } finally {
            sourcePendingId = "";
        }
    }

    async function acknowledgeSource(blockID: string) {
        const acknowledge = maintenance.acknowledgeSourceHealth;
        if (!acknowledge || sourceHealthPendingId || repairBusy || rollbackBusy || scanning) return;
        const confirmText = repairText("sourceHealthConfirm", "确认当前来源内容，并将它设为新的健康基线吗？");
        if (!await lvConfirm({ title: repairText("confirmTitle", "请确认操作"), content: confirmText })) return;
        sourceHealthPendingId = blockID;
        sourceHealthError = "";
        sourceHealthErrorId = "";
        try {
            await acknowledge(blockID);
            await runScan();
            historyExpanded = true;
            live = repairText("sourceHealthUpdated", "来源健康基线已更新");
        } catch (e) {
            const detail = sanitizeLvUserError(e);
            sourceHealthError = repairText("sourceHealthUpdateFailed", "更新来源健康基线失败：${error}").replace("${error}", detail);
            sourceHealthErrorId = blockID;
        } finally {
            sourceHealthPendingId = "";
        }
    }

    let legacyUpgradeStatus = $state("");
    async function upgradeLegacyCards() {
        if (repairBusy || rollbackBusy || scanning) return;

        // 转化卡片前严肃警示用户：完全可以不转换，原笔记直接兼容复习
        const warnText = [
            "【重要提示：您可以不进行任何转换】",
            "小驴闪卡已经完全支持直接复习思源原生闪卡、块备注及第三方插件语法（::、Q/A），在不转换的情况下也能直接正常复习！",
            "",
            "如果您希望保留笔记原本的纯净格式与排版习惯，请直接点击【取消】，无需修改任何笔记。",
            "",
            "若点击【确定】，插件将仅为您生成可审计的修改预览，在您后续二次核对并明确点击“确认写入”前，绝不会修改您的任何笔记。确定要生成预览吗？",
        ].join("\n");
        if (!await lvConfirm({ title: repairText("legacyUpgradeTitle", "旧版卡片格式说明"), content: warnText })) return;

        legacyUpgradeStatus = "";
        const candidates: Array<{ blockID: string; md: string; memo?: string }> = [];
        for (const [id, c] of cardMap.entries()) {
            candidates.push({ blockID: id, md: c.md, memo: (c as any).memo });
        }
        const proposals = proposeLegacyCardUpgrades(candidates);
        if (proposals.length === 0) {
            legacyUpgradeStatus = "未发现待规范化的存量卡片（所有闪卡均已符合标准挖空格式）";
            return;
        }
        legacyUpgradeStatus = `已找到 ${proposals.length} 张可规范化的存量闪卡，正在生成修复差异预览（核对无误前不会写入笔记）…`;
        for (const p of proposals) {
            repairDrafts[p.blockID] = p.afterMarkdown;
        }
        await previewRepairs();
    }

    // =======================================================================
    // WO-12 ② 知识图谱扩散复习（1–2 跳反链/引用；去重限深限量的硬门禁在 core 里）
    // =======================================================================
    const GRAPH_SEED_LIMIT = 5;
    let graphBusy = $state(false);
    let graphError = $state("");
    let graphInfo = $state("");
    let graphHops = $state<1 | 2>(1);
    let graphSeedCount = $state(0);
    let graphResult = $state<GraphDiffusionResult | null>(null);
    const graphCardIDs = $derived(
        graphResult ? graphResult.hits.map((hit) => hit.cardID).filter((id): id is string => Boolean(id)) : [],
    );

    /** 内核 refs 表双向邻居：block_id → def_block_id 是引用，def_block_id → block_id 是反链 */
    async function loadGraphNeighbors(nodeID: string): Promise<GraphEdge[]> {
        const escaped = String(nodeID ?? "").replace(/'/g, "''");
        const [outgoing, incoming] = await Promise.all([
            sqlQuery(`SELECT DISTINCT def_block_id AS id FROM refs WHERE block_id = '${escaped}' ORDER BY def_block_id LIMIT 200`).catch(() => []),
            sqlQuery(`SELECT DISTINCT block_id AS id FROM refs WHERE def_block_id = '${escaped}' ORDER BY block_id LIMIT 200`).catch(() => []),
        ]);
        const edges: GraphEdge[] = [];
        const seen = new Set<string>();
        for (const row of outgoing) {
            const id = String((row as Record<string, unknown>)?.id ?? "").trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            edges.push({ id, kind: "ref" });
        }
        for (const row of incoming) {
            const id = String((row as Record<string, unknown>)?.id ?? "").trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            edges.push({ id, kind: "backlink" });
        }
        return edges;
    }

    /** 扩散结果 → 原生卡片 ID（一条 SQL 查询批量解析，失败只影响「原生复习」按钮可用性） */
    async function resolveCardIDsForBlocks(blockIDs: readonly string[]): Promise<Map<string, string>> {
        const map = new Map<string, string>();
        const ids = [...new Set(blockIDs.map((id) => String(id ?? "").trim()).filter(Boolean))];
        if (ids.length === 0 || !hasV2TransportAvailable()) return map;
        try {
            const res = await queryFlashcards({
                query: {
                    version: 1,
                    root: {
                        operator: "predicate",
                        field: "blockID",
                        comparator: ids.length === 1 ? "equal" : "in",
                        value: ids.length === 1 ? ids[0] : ids,
                    },
                },
                options: {
                    now: Date.now(),
                    includeInactive: false,
                    includeSuspended: true,
                    includeBuried: true,
                    includePaused: true,
                    groupBySource: false,
                    limit: Math.max(50, ids.length * 5),
                    offset: 0,
                },
            });
            for (const raw of (res?.cards ?? []) as Array<Record<string, any>>) {
                const card = raw?.card ?? raw;
                const cardID = String(card?.id ?? raw?.cardID ?? "").trim();
                const blockID = String(raw?.blockID ?? raw?.primaryBlockID ?? card?.blockID ?? "").trim();
                if (cardID && blockID && !map.has(blockID)) map.set(blockID, cardID);
            }
        } catch {
            // 解析失败不阻断扩散：块路径照样展示，只是原生复习按钮不可用
        }
        return map;
    }

    async function runGraphDiffusion() {
        if (graphBusy) return;
        graphBusy = true;
        graphError = "";
        graphInfo = "";
        graphResult = null;
        try {
            const seeds = [...new Set(allDebtBlockIds)].slice(0, GRAPH_SEED_LIMIT).map((id) => ({ id }));
            if (seeds.length === 0) throw new Error("体检结果里还没有可作种子的卡片，请先扫描一次");
            graphSeedCount = seeds.length;
            const expanded = await expandGraphDiffusion(seeds, loadGraphNeighbors, {
                hops: graphHops,
                maxCards: GRAPH_DEFAULT_MAX_CARDS,
                hubDegreeLimit: GRAPH_HUB_DEGREE_LIMIT,
            });
            const cards = await resolveCardIDsForBlocks(expanded.hits.map((hit) => hit.nodeID));
            graphResult = {
                ...expanded,
                hits: expanded.hits.map((hit) => (cards.has(hit.nodeID) ? { ...hit, cardID: cards.get(hit.nodeID) } : hit)),
            };
            const stats = expanded.stats;
            graphInfo = [
                `以 ${seeds.length} 张弱项卡为种子`,
                `${graphHops} 跳扩散命中 ${expanded.hits.length} 个块（${cards.size} 张原生卡）`,
                stats.hubPruned.length > 0 ? `已剪枝 ${stats.hubPruned.length} 个 hub 节点` : "",
                stats.truncated ? "已达数量上限并截断，绝不全库展开" : "",
            ].filter(Boolean).join(" · ");
            live = graphInfo;
        } catch (e) {
            graphError = sanitizeLvUserError(e);
        } finally {
            graphBusy = false;
        }
    }

    async function reviewDiffusion(mode: "native" | "workbench") {
        if (!graphResult) return;
        graphError = "";
        let request: { mode: "native" | "workbench"; cardIDs: string[]; blockIDs: string[] };
        try {
            request = buildDiffusionReviewRequest(graphResult, mode);
        } catch (e) {
            graphError = sanitizeLvUserError(e);
            return;
        }
        if (mode === "native") {
            if (!openNativeV2ReviewTab({ cardIDs: request.cardIDs })) {
                graphError = "原生复习窗打开失败：需要 SiYuan 3.9 原生闪卡（V2）且当前有可复习卡片";
                return;
            }
            graphInfo = `已按扩散集合打开 3.9 原生复习：${request.cardIDs.length} 张卡（排期仍由内核独立管理）`;
            return;
        }
        if (onStartDiffusionReview) {
            await onStartDiffusionReview(request);
            graphInfo = `已把 ${request.cardIDs.length} 张卡交给工作台复习`;
            return;
        }
        const first = graphResult.hits.find((hit) => hit.cardID)?.nodeID ?? graphResult.hits[0]?.nodeID;
        if (first) maintenance.openCard(first);
        graphInfo = `工作台未接线批量复习，已打开扩散集合的首张卡（共 ${request.cardIDs.length} 张可复习）`;
    }

    // =======================================================================
    // WO-12 ④ 本地 revlog → FSRS 19 维权重优化（纯本地、不联网；写入失败回滚）
    // =======================================================================
    const FSRS_MAX_SAMPLES = 20000;
    let fsrsOpen = $state(false);
    let fsrsBusy = $state(false);
    let fsrsError = $state("");
    let fsrsInfo = $state("");
    let fsrsReviewCount = $state(0);
    let fsrsFit = $state<FitResult | null>(null);
    let fsrsPresets = $state<Array<{ id: string; name: string }>>([]);
    let fsrsPresetID = $state("");
    let fsrsPreview = $state<FsrsPresetWritePreview | null>(null);
    let fsrsApplyMsg = $state("");

    /** 读本地自建 revlog（分片 + 存量合并），绝不走网络 */
    async function readLocalReviewSamples(): Promise<FsrsReviewSample[]> {
        const storage = createPluginRevlogShardStorage({});
        const merged = await loadAndMergeRevlogWithShards({
            storage,
            deviceId: resolveRevlogDeviceId(),
            migrateLegacy: false,
        });
        const entries = Array.isArray(merged?.revlog?.entries) ? merged.revlog.entries : [];
        const samples: FsrsReviewSample[] = [];
        for (const entry of entries.slice(-FSRS_MAX_SAMPLES)) {
            const rating = Math.floor(Number(entry?.rating));
            const reviewedAt = Math.floor(Number(entry?.ts));
            const cardID = String(entry?.cardID ?? "").trim();
            if (!cardID || !Number.isFinite(rating) || rating < 1 || rating > 4) continue;
            if (!Number.isFinite(reviewedAt) || reviewedAt <= 0) continue;
            samples.push({ cardID, rating, reviewedAt });
        }
        return samples;
    }

    const fsrsFitScope = requestScope();

    async function runFsrsFit() {
        if (fsrsBusy) return;
        fsrsBusy = true;
        fsrsError = "";
        fsrsInfo = "";
        fsrsPreview = null;
        fsrsApplyMsg = "";
        const outcome = await fsrsFitScope.run(async (scopeCtx) => {
            const samples = await readLocalReviewSamples();
            if (!scopeCtx.isCurrent()) return null;
            fsrsReviewCount = samples.length;
            return fitFsrsWeightsAsync(samples, { maxRounds: 6, signal: scopeCtx.signal });
        });
        if (outcome.ok && outcome.value) {
            const fit = outcome.value;
            fsrsFit = fit;
            fsrsInfo = [
                `本地真实复习 ${fit.after.samples} 条`,
                `logLoss ${fit.before.logLoss.toFixed(4)} → ${fit.after.logLoss.toFixed(4)}`,
                `准确率 ${(fit.before.accuracy * 100).toFixed(1)}% → ${(fit.after.accuracy * 100).toFixed(1)}%`,
                fit.improved ? "拟合有改善" : "拟合没有改善（保留默认权重更稳）",
            ].join(" · ");
            live = fsrsInfo;
        } else if (!outcome.ok && outcome.reason === "error") {
            fsrsError = sanitizeLvUserError(outcome.error);
        }
        if (!fsrsFitScope.disposed) {
            fsrsBusy = false;
        }
    }

    const fsrsPresetPayloads = new Map<string, { payload: Record<string, unknown>; revisionID?: string; weightKey: string }>();
    /** 3.9 原生预设里 19 维权重的字段名以真机为准：读时探测，写回同一字段，避免凭空猜字段 */
    const FSRS_WEIGHT_KEYS = ["weights", "parameters", "fsrsWeights"] as const;

    function readPresetWeights(payload: Record<string, unknown>): { key: string; weights: number[] } | null {
        for (const key of FSRS_WEIGHT_KEYS) {
            const raw = payload?.[key];
            if (Array.isArray(raw)) return { key, weights: raw.map((w) => Number(w)) };
        }
        return null;
    }

    /** 原生预设读写端口：读全量 payload 再只替换权重字段，避免覆盖用户其它调度设置 */
    function createFsrsPresetIO(): FsrsPresetIO {
        const newID = () => `lv-fsrs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        return {
            async readPreset(presetID: string): Promise<FsrsPresetSnapshot | null> {
                const res = await getFlashcardEntity({ entityType: "schedulerPreset", entityID: presetID });
                const payload = (res?.revision?.payload ?? {}) as Record<string, unknown>;
                const found = readPresetWeights(payload);
                fsrsPresetPayloads.set(presetID, {
                    payload: JSON.parse(JSON.stringify(payload)),
                    revisionID: res?.revision?.revisionID,
                    weightKey: found?.key ?? "weights",
                });
                if (!found || found.weights.length !== FSRS_WEIGHT_COUNT) return null;
                return {
                    presetID,
                    weights: found.weights,
                    revisionID: res?.revision?.revisionID,
                    name: String(payload.name ?? ""),
                };
            },
            async writePreset(input): Promise<{ revisionID?: string }> {
                const cached = fsrsPresetPayloads.get(input.presetID);
                // 内核 payload 是严格白名单：优先用 fsrs-optimizer 清洗过的 payload
                // （已剔除 createdAt/updatedAt/revisionID 等实体框架字段），绝不把读到的整包回灌。
                const payload: Record<string, unknown> = input.payload
                    ? { ...input.payload }
                    : {
                        ...(cached?.payload ?? {}),
                        [cached?.weightKey ?? "weights"]: [...input.weights],
                    };
                if (input.name && !Object.prototype.hasOwnProperty.call(payload, "name")) payload.name = input.name;
                const res = await mutateFlashcardEntities({
                    operationID: input.operationID || newID(),
                    mutations: [{
                        entityType: "schedulerPreset",
                        entityID: input.presetID,
                        ...(input.expectedRevisionID ? { expectedRevisionID: input.expectedRevisionID } : {}),
                        updatedAt: input.updatedAt,
                        payload,
                    }],
                });
                const revisionID = (res?.revisions ?? []).find((rev) => rev?.entityType === "schedulerPreset")?.revisionID;
                return revisionID ? { revisionID } : {};
            },
        };
    }

    async function loadFsrsPresets() {
        fsrsError = "";
        try {
            const list = await listV2SchedulerPresets(getV2State?.() ?? null);
            fsrsPresets = list.map((preset) => ({ id: String(preset.id), name: String(preset.name) }));
            if (!fsrsPresetID && fsrsPresets.length > 0) fsrsPresetID = fsrsPresets[0].id;
            if (fsrsPresets.length === 0) fsrsError = "没有读到 3.9 原生调度预设（需要 V2 原生闪卡）";
        } catch (e) {
            fsrsError = sanitizeLvUserError(e);
        }
    }

    async function previewFsrsWrite() {
        if (!fsrsFit || !fsrsPresetID) return;
        fsrsError = "";
        fsrsApplyMsg = "";
        try {
            const io = createFsrsPresetIO();
            const current = await io.readPreset(fsrsPresetID);
            fsrsPreview = previewFsrsWeightWrite(current, fsrsFit.weights, fsrsPresetID);
            if (fsrsPreview.action === "skip") fsrsApplyMsg = "与当前预设权重一致，无需写入（幂等跳过）";
        } catch (e) {
            fsrsError = sanitizeLvUserError(e);
        }
    }

    async function applyFsrsWrite() {
        if (!fsrsFit || !fsrsPresetID || fsrsBusy) return;
        fsrsBusy = true;
        fsrsError = "";
        fsrsApplyMsg = "";
        try {
            const io = createFsrsPresetIO();
            const target = fsrsFit.weights;
            const cachedPreset = fsrsPresetPayloads.get(fsrsPresetID);
            const result = await applyFsrsWeights(io, {
                presetID: fsrsPresetID,
                weights: target,
                basePayload: cachedPreset?.payload,
                weightKey: cachedPreset?.weightKey,
                verify: async (snapshot) => {
                    if (!snapshot) throw new Error("回读预设失败：内核里找不到该预设");
                    const drift = snapshot.weights.some((w, i) => Math.abs(w - target[i]) > 1e-9);
                    if (drift) throw new Error("回读权重与写入值不一致");
                },
            });
            fsrsPreview = null;
            if (result.skipped) {
                fsrsApplyMsg = "权重未变化，已幂等跳过（未写入内核）";
            } else if (result.applied) {
                fsrsApplyMsg = `已写入原生预设：${fsrsPresetID}（回滚快照保留在本次会话）`;
                live = fsrsApplyMsg;
            } else {
                fsrsApplyMsg = result.rolledBack
                    ? `写入失败，已回滚到原权重：${result.error ?? "未知错误"}`
                    : `写入失败且无可回滚权重：${result.error ?? "未知错误"}`;
                fsrsError = fsrsApplyMsg;
            }
        } catch (e) {
            fsrsError = sanitizeLvUserError(e);
        } finally {
            fsrsBusy = false;
        }
    }

    // =======================================================================
    // WO-12 ① 制卡增强工具：公式局部挖空 / `:::`·`??` 原生双向双卡 —— 独立弹窗（行内展开在真机上会被宿主重渲染吞掉）
    async function openToolDialog(mode: "formula" | "dual") {
        // 维护页在 hub chunk 里，不能直接 svelteDialog（mounter 只在 dialogs chunk 安装）：
        // 统一交给宿主入口 plugin.openFormulaDualTool → dialog-actions → dialogs chunk 组件。
        const host = maintenance.openFormulaDualTool;
        if (typeof host !== "function") {
            showMessage(tx("c1252_cards_0229", "当前宿主未接线制卡增强入口，请更新插件后重试"), 3200, "error");
            return;
        }
        try {
            await host(mode);
        } catch (e) {
            showMessage(tx("c1252_cards_0230", "制卡工具打开失败：${p1}", { p1: sanitizeLvUserError(e) }), 3200, "error");
        }
    }

    // WO-12 ④ 维护 AI 诊断：拆成三个「可选入口」，默认不调用、不自动跑
    // =======================================================================
    type MaintenanceAiEntry = "leech-split" | "duplicate-merge" | "source-change";
    const MAINTENANCE_AI_ENTRIES: Array<{ id: MaintenanceAiEntry; label: string; hint: string; icon: "zap" | "cards" | "book" }> = [
        { id: "leech-split", label: "水蛭卡拆解", hint: "反复遗忘的卡拆成原子卡（需手动点击，AI 不会自动跑）", icon: "zap" },
        { id: "duplicate-merge", label: "重复卡合并", hint: "近似重复卡给出合并提案（需手动确认）", icon: "cards" },
        { id: "source-change", label: "来源变更分级", hint: "来源笔记改动的影响分级（只读建议）", icon: "book" },
    ];
    let aiBusyKind = $state<MaintenanceAiEntry | "">("");
    let aiInfo = $state("");

    async function runMaintenanceAi(kind: MaintenanceAiEntry) {
        // A3（发版前 P1）：宿主没接线时整块入口不渲染（见模板 `{#if typeof aiDiagnose === "function"}`），
        // 这里只保留防御性早退——绝不再渲染「宿主未接线」的假按钮让用户白点。
        if (aiBusyKind || typeof aiDiagnose !== "function") return;
        aiBusyKind = kind;
        aiInfo = "";
        try {
            const text = await aiDiagnose(kind);
            aiInfo = typeof text === "string" && text.trim() ? text.trim() : "AI 诊断已完成（未返回摘要）";
            live = aiInfo;
        } catch (e) {
            aiInfo = `AI 诊断失败：${sanitizeLvUserError(e)}`;
        } finally {
            aiBusyKind = "";
        }
    }

    function total(): number {
        return DEBT_KINDS.reduce((sum, k) => sum + groups[k].length, 0);
    }

    onMount(() => {
        refreshLastRepair();
        loadSimilarDecisions();
        void runScan();
    });
    onDestroy(() => { scanSeq += 1; v2NativeSeq += 1; fsrsFitScope.dispose(); });

    function onKeydown(e: KeyboardEvent) {
        if (!shouldHandleWindowShortcut(e, pageRootEl)) return;
        if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!scanning && !pendingAction && !sourceHealthPendingId && !repairBusy && !rollbackBusy) {
                e.preventDefault();
                void runScan();
            }
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<LvPage bind:rootEl={pageRootEl} eyebrow="卡片体检与修复" title={t.title} subtitle={t.queueCount.replace("${n}", String(total()))}>
    {#snippet actions()}
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            disabled={scanning || !!pendingAction || !!sourceHealthPendingId || repairBusy || rollbackBusy}
            title={t.dynamicBoardDocTip ?? "在思源笔记中打开实时 SQL 动态错题看板"}
            onclick={() => maintenance.openDynamicBoardDoc?.()}
        >
            <LvIcon name="book" size={13} /> <span>{t.dynamicBoardDocBtn ?? "动态错题看板"}</span>
        </button>
        {#if allDebtBlockIds.length > 0}
            {#if unSuspendedDebtCount > 0}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={scanning || !!pendingAction || !!sourceHealthPendingId || repairBusy || rollbackBusy}
                    title="一键将排查出的所有体检坏卡暂挂至今日不学，保护日常复习心流"
                    onclick={suspendAllDebts}
                >
                    <LvIcon name="ban" size={13} />
                    <span>{tx("c1252_cards_0001", "批量暂挂坏卡 (")}{unSuspendedDebtCount})</span>
                </button>
            {:else}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={scanning || !!pendingAction || !!sourceHealthPendingId || repairBusy || rollbackBusy}
                    title="恢复所有已暂挂的体检坏卡"
                    onclick={resumeAllDebts}
                >
                    <LvIcon name="check" size={13} />
                    <span>{tx("c1252_cards_0002", "已全部暂挂 (恢复)")}</span>
                </button>
            {/if}
        {/if}
        <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={scanning || !!pendingAction || !!sourceHealthPendingId || repairBusy || rollbackBusy} onclick={upgradeLegacyCards}>
            <LvIcon name="zap" size={13} /> <span>{tx("c1252_cards_0003", "存量格式规范化 (可选)")}</span>
        </button>
        <button
            class="b3-button b3-button--small lv-btn-primary"
            disabled={scanning || !!pendingAction || !!sourceHealthPendingId || repairBusy || rollbackBusy}
            aria-keyshortcuts="r"
            title={`${scanning ? t.scanning : t.scan} (r)`}
            onclick={runScan}
        >
            <LvIcon name="refresh" size={13} /> <span>{scanning ? t.scanning : t.scan}</span>
        </button>
    {/snippet}

    {#if legacyUpgradeStatus}
        <div class="lv-notice lv-notice--good" role="status" style="margin-bottom: var(--lv-sp-2)">
            {legacyUpgradeStatus}
        </div>
    {/if}

    <div class="lv-notice" style="margin-bottom: var(--lv-sp-3); display: flex; align-items: center; gap: 8px">
        <LvIcon name="lightbulb" size={16} />
        <span><strong>{tx("c1252_cards_0004", "无损兼容保障")}</strong>{tx("c1252_cards_0005", "：小驴闪卡已全面支持直接复习思源原生闪卡、块备注及第三方插件语法（::、Q/A），")}<strong>{tx("c1252_cards_0006", "无需修改原笔记即可直接复习")}</strong>。</span>
    </div>

    <div class="lv-maint-note ft__smaller ft__on-surface">{t.impactNote}</div>

    {#if Object.keys(repairDrafts).length > 0}
        <section class="lv-card2 lv-maint-repair" aria-labelledby="lv-maint-repair-title">
            <div class="lv-maint-group-head">
                <LvChip tone="warn">{repairText("repairTitle", "批量修复草稿")}</LvChip>
                <span id="lv-maint-repair-title" class="ft__smaller ft__on-surface">{repairText("repairNote", "先编辑并预览，确认后才会写入来源块。")}</span>
            </div>
            {#each Object.entries(repairDrafts) as [blockID, draft] (blockID)}
                <div class="lv-maint-repair-draft">
                    <div class="lv-maint-repair-draft-head"><code>{blockID}</code><button class="b3-button b3-button--small" disabled={repairBusy} onclick={() => removeRepairDraft(blockID)}>{repairText("repairRemove", "移除")}</button></div>
                    <textarea class="b3-text-field fn__block" rows="4" value={draft} disabled={repairBusy || rollbackBusy || scanning} aria-label={`${repairText("repairDraft", "修复内容")} ${blockID}`} oninput={(event) => updateRepairDraft(blockID, (event.currentTarget as HTMLTextAreaElement).value)}></textarea>
                </div>
            {/each}
            {#if repairError}<div class="lv-maint-repair-error" role="alert" aria-live="assertive">{repairError}</div>{/if}
            {#if repairPreview}
                <div class="lv-maint-repair-preview" role="status">
                    <strong>{repairText("repairPreview", "预览结果")}</strong>
                    <span>{repairText("repairSummary", "将更新 ${u} 张，保持 ${n} 张，拒绝 ${r} 张")
                        .replace("${u}", String(repairPreview.summary.update)).replace("${n}", String(repairPreview.summary.unchanged)).replace("${r}", String(repairPreview.summary.rejected))}</span>
                    {#if repairPreview.errors.length > 0}<div class="lv-maint-repair-error">{repairPreview.errors.join("；")}</div>{/if}
                    {#each repairPreview.diffs as diff (diff.blockID)}
                        <details class="lv-maint-repair-diff">
                            <summary>{diff.blockID} · {diff.action}</summary>
                            {#if diff.beforeMarkdown !== undefined}<pre><strong>{repairText("repairBefore", "修复前")}</strong>
{diff.beforeMarkdown}</pre>{/if}
                            {#if diff.afterMarkdown !== undefined}<pre><strong>{repairText("repairAfter", "修复后")}</strong>
{diff.afterMarkdown}</pre>{/if}
                        </details>
                    {/each}
                </div>
            {/if}
            <div class="lv-maint-repair-actions">
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={repairBusy || rollbackBusy || scanning || !!sourceHealthPendingId} aria-busy={repairBusy} onclick={previewRepairs}>
                    <LvIcon name="eye" size={13} />
                    <span>{repairBusy ? t.saving : repairText("repairPreviewBtn", "生成预览")}</span>
                </button>
                {#if repairPreview?.ok}
                    <button class="b3-button lv-btn-primary lv-btn-tool" disabled={repairBusy || rollbackBusy || scanning || !!sourceHealthPendingId} onclick={applyRepairs}>
                        <LvIcon name="check" size={13} />
                        <span>{repairText("repairApply", "确认写入")}</span>
                    </button>
                {/if}
            </div>
        </section>
    {/if}

    {#if lastRepair}
        <section class="lv-card2 lv-maint-repair" aria-labelledby="lv-maint-last-repair-title" style="margin-bottom: var(--lv-sp-4);">
            <div class="lv-maint-repair-draft-head">
                <div>
                    <h3 id="lv-maint-last-repair-title" style="margin: 0; font-size: 15px; font-weight: var(--lv-fw-semibold);">{repairText("lastRepairTitle", "上次批量修复记录")}</h3>
                    <span class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 2); display: block; font-variant-numeric: tabular-nums;">
                        {repairText("lastRepairApplied", "已更新 ${n} 张卡片 · ${time}").replace("${n}", String(lastRepair.summary.update)).replace("${time}", new Date(lastRepair.appliedAt).toLocaleString())}
                    </span>
                </div>
                <div style="display: flex; gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap;">
                    <button class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" onclick={() => (lastRepairDiffOpen = !lastRepairDiffOpen)}>
                        <LvIcon name="eye" size={12} />
                        <span>{lastRepairDiffOpen ? repairText("lastRepairHideDiff", "收起差异") : repairText("lastRepairViewDiff", "查看修改差异")}</span>
                    </button>
                    <button class="b3-button b3-button--small lv-btn-primary lv-btn-tool" disabled={rollbackBusy || repairBusy || scanning || !!sourceHealthPendingId} aria-busy={rollbackBusy} onclick={rollbackRepair}>
                        <LvIcon name="refresh" size={12} />
                        <span>{rollbackBusy ? repairText("rollbackRepairBusy", "正在撤销…") : repairText("rollbackRepairBtn", "撤销此次修复")}</span>
                    </button>
                </div>
            </div>
            {#if rollbackError}
                <div class="lv-maint-repair-error" role="alert" aria-live="assertive" style="margin-top: var(--lv-sp-2);">{rollbackError}</div>
            {/if}
            {#if lastRepairDiffOpen}
                <div class="lv-maint-repair-preview" style="margin-top: var(--lv-sp-3);">
                    {#each lastRepair.diffs as diff (diff.blockID)}
                        <div class="lv-maint-repair-diff">
                            <span class="ft__smaller ft__on-surface">ID {diff.blockID}</span>
                            <pre>{diff.beforeMarkdown !== undefined ? `【修复前】\n${diff.beforeMarkdown}\n\n` : ""}{tx("c1252_cards_0007", "【修复后】\\n")}{diff.afterMarkdown ?? ""}</pre>
                        </div>
                    {/each}
                </div>
            {/if}
        </section>
    {/if}
    {#if rollbackSuccess}
        <div class="lv-notice" role="status" style="color: var(--lv-color-success); margin-bottom: var(--lv-sp-4);">{rollbackSuccess}</div>
    {/if}

    {#if scanning}
        <div class="lv-maint-list">
            {#each [0, 1, 2] as i (i)}
                <LvSkeleton height={48} />
            {/each}
        </div>
    {:else}
        {#if actionError}<LvError message={actionError} onretry={failedAction && !pendingAction ? retryAction : undefined} retryLabel={t.retry} />{/if}
        {#if errorMsg}<LvError message={errorMsg} onretry={runScan} retryLabel={i18n.dashboard.refresh} />{/if}
        {#if sourceError}<LvError message={sourceError} onretry={sourceErrorId && !sourcePendingId ? () => openSource(sourceErrorId) : undefined} retryLabel={t.retry} />{/if}
        {#if sourceHealthError}<LvError message={sourceHealthError} onretry={sourceHealthErrorId && !sourceHealthPendingId ? () => acknowledgeSource(sourceHealthErrorId) : undefined} retryLabel={t.retry} />{/if}
        {#if total() === 0 && !errorMsg && !v2Invalid?.summary.sourceCount && !v2InvalidError && !v2Conflicts?.groups.length && !v2ConflictsError}<LvEmpty text={t.none} />{/if}
        {#each DEBT_KINDS as kind (kind)}
            {#if groups[kind].length > 0}
                <div class="lv-maint-group">
                    <div class="lv-maint-group-head">
                        <LvChip tone={kind === "needsReview" ? "warn" : "error"}>{(t.kinds as Record<string, string>)[kind]} {groups[kind].length}</LvChip>
                        <div class="fn__flex-1"></div>
                        {#if groups[kind].length > 0 && groups[kind].every(d => suspended.has(d.blockID))}
                            <button class="b3-button b3-button--small lv-btn-tool" disabled={!!pendingAction} aria-busy={groupIsPending("resume", kind)} onclick={() => resumeGroup(kind)}>
                                <LvIcon name="refresh" size={12} />
                                <span>{groupIsPending("resume", kind) ? t.saving : t.resumeGroup}</span>
                            </button>
                        {:else}
                            <button class="b3-button b3-button--small lv-btn-tool" disabled={!!pendingAction} aria-busy={groupIsPending("suspend", kind)} onclick={() => suspendGroup(kind)}>
                                <LvIcon name="moon" size={12} />
                                <span>{groupIsPending("suspend", kind) ? t.saving : t.suspendGroup}</span>
                            </button>
                        {/if}
                    </div>
                    {#each groups[kind] as d (d.blockID + d.kind)}
                        <div class="lv-card2 lv-maint-row">
                            <div class="lv-maint-main">
                                <div class="lv-maint-excerpt">{excerpts.get(d.blockID) || d.blockID}</div>
                                {#if kind === "sourceHealth"}
                                    {@const healthCard = cardMap.get(d.blockID)}
                                    <ul class="lv-maint-health-issues ft__smaller ft__on-surface">
                                        {#each healthCard?.sourceHealthIssues ?? [] as issue (issue.kind)}
                                            <li>{healthKindLabel(issue.kind)}: {issue.kind === "changed" && healthCard?.baselineMarkdown ? "原块内容已变更（可展开下方并排对比或直接修卡）" : issue.detail}</li>
                                        {/each}
                                    </ul>
                                    {#if healthCard?.baselineMarkdown && healthCard.baselineMarkdown !== healthCard.md}
                                        <div class="lv-maint-source-diff" role="group" aria-label="来源变更并排对比">
                                            <div class="lv-maint-similar-cards">
                                                <article class="lv-maint-similar-card">
                                                    <header class="lv-maint-similar-card-head">
                                                        <strong>{tx("c1252_cards_0008", "变更前基线")}</strong>
                                                    </header>
                                                    <pre class="lv-maint-similar-face">{healthCard.baselineMarkdown}</pre>
                                                </article>
                                                <article class="lv-maint-similar-card">
                                                    <header class="lv-maint-similar-card-head">
                                                        <strong>{tx("c1252_cards_0009", "当前来源内容")}</strong>
                                                    </header>
                                                    <pre class="lv-maint-similar-face">{healthCard.md}</pre>
                                                </article>
                                            </div>
                                            <div class="lv-maint-inline-diff">
                                                {#each diffLines(healthCard.baselineMarkdown, healthCard.md) as row, ri (ri)}
                                                    <div class="lv-maint-diff-line lv-maint-diff-{row.kind}">{row.kind === "add" ? "+ " : row.kind === "del" ? "− " : "  "}{row.text}</div>
                                                {/each}
                                            </div>
                                            <div class="lv-maint-repair-actions" style="margin-top: 6px;">
                                                <button
                                                    type="button"
                                                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                                    disabled={repairBusy}
                                                    onclick={() => addRepairDraft(d.blockID, healthCard.baselineMarkdown)}
                                                >
                                                    <LvIcon name="refresh" size={12} />
                                                    <span>{tx("c1252_cards_0010", "用基线原文恢复草稿")}</span>
                                                </button>
                                            </div>
                                        </div>
                                    {/if}
                                {:else if d.detail}<div class="ft__smaller ft__on-surface">{kind === "invalidCard" ? (t.qualityReasons?.[d.detail] ?? d.detail) : d.detail}</div>{/if}
                                {#if cardMap.has(d.blockID)}
                                    {@const card = cardMap.get(d.blockID)!}
                                    <details class="lv-maint-preview">
                                        <summary>{t.preview}</summary>
                                        <div class="lv-maint-preview-face">{card.md || d.blockID}</div>
                                        {#if card.mediaRefs?.length}
                                            <div class="ft__smaller ft__on-surface">{t.mediaRefs}: {card.mediaRefs.join(", ")}</div>
                                        {/if}
                                        {#if card.mediaBroken?.length}
                                            <div class="ft__smaller lv-maint-media-broken">{t.mediaBroken}: {card.mediaBroken.join(", ")}</div>
                                        {/if}
                                        {#if card.mediaUnknown?.length}
                                            <div class="ft__smaller ft__on-surface">{t.mediaUnknown}: {card.mediaUnknown.join(", ")}</div>
                                        {/if}
                                        {#if card.rootID}
                                            <div class="ft__smaller ft__on-surface">{t.sourceBlock}: {card.rootID}</div>
                                        {/if}
                                    </details>
                                {/if}
                            </div>
                            {#if suspended.has(d.blockID)}
                                <button class="b3-button b3-button--small lv-btn-tool" disabled={!!pendingAction} aria-busy={actionIsPending("resume", d.blockID)} onclick={() => resumeOne(d.blockID)}>
                                    <LvIcon name="refresh" size={12} />
                                    <span>{actionIsPending("resume", d.blockID) ? t.saving : t.resumeTodayBtn}</span>
                                </button>
                                <LvChip>{t.suspendedToday}</LvChip>
                            {:else}
                                <button class="b3-button b3-button--small lv-btn-tool" disabled={!!pendingAction} aria-busy={actionIsPending("suspend", d.blockID)} onclick={() => suspendOne(d.blockID)}>
                                    <LvIcon name="moon" size={12} />
                                    <span>{actionIsPending("suspend", d.blockID) ? t.saving : t.suspendTodayBtn}</span>
                                </button>
                            {/if}
                            {#if repairableKinds.has(kind)}
                                <button class="b3-button b3-button--small lv-btn-tool" disabled={repairBusy || Object.prototype.hasOwnProperty.call(repairDrafts, d.blockID)} onclick={() => addRepairDraft(d.blockID)}>
                                    <LvIcon name="zap" size={12} />
                                    <span>{repairText("repairAdd", "加入修复")}</span>
                                </button>
                            {/if}
                            {#if kind === "sourceHealth" && maintenance.acknowledgeSourceHealth && cardMap.get(d.blockID)?.sourceHealthIssues?.some(issue => issue.kind === "moved" || issue.kind === "changed" || issue.kind === "license-changed")}
                                <button class="b3-button b3-button--small lv-btn-tool" disabled={!!sourceHealthPendingId || repairBusy || rollbackBusy} aria-busy={sourceHealthPendingId === d.blockID} onclick={() => acknowledgeSource(d.blockID)}>
                                    <LvIcon name="check" size={12} />
                                    <span>{sourceHealthPendingId === d.blockID ? repairText("sourceHealthUpdating", "更新中…") : repairText("sourceHealthAcknowledge", "确认当前来源")}</span>
                                </button>
                            {/if}
                            <button class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" disabled={!!sourcePendingId} aria-busy={sourcePendingId === d.blockID} onclick={() => openSource(d.blockID)}>
                                <LvIcon name="eye" size={12} />
                                <span>{sourcePendingId === d.blockID ? t.opening : t.open}</span>
                            </button>
                            <button class="b3-button b3-button--small lv-btn-primary lv-btn-tool" onclick={() => maintenance.openCard(d.blockID)}>
                                <LvIcon name="edit" size={12} />
                                <span>{t.editCard}</span>
                            </button>
                        </div>
                    {/each}
                </div>
            {/if}
        {/each}
        {#if v2InvalidBusy || v2Invalid || v2InvalidError}
            <section class="lv-card2 lv-maint-v2" aria-labelledby="lv-maint-v2-note">
                <div class="lv-maint-group-head">
                    <LvChip tone={v2Invalid?.summary.sourceCount ? "error" : "primary"}>
                        {tx("c1252_cards_0011", "V2 失效源卡片")} {v2Invalid?.summary.cardCount ?? 0} {tx("c1252_cards_0012", "张")}
                    </LvChip>
                    {#if v2InvalidBusy}
                        <span class="ft__smaller ft__on-surface" role="status" aria-busy="true">{tx("c1252_cards_0013", "正在检测原生闪卡失效源…")}</span>
                    {:else if v2Invalid}
                        <span class="ft__smaller ft__on-surface">{v2Invalid.summary.sourceCount} {tx("maintV2InvalidSummary", "个失效源（缺失 ${missing} / 已关闭 ${closed} / 未知 ${unknown}）", { missing: v2Invalid.summary.missing, closed: v2Invalid.summary.closed, unknown: v2Invalid.summary.unknown })}</span>
                    {/if}
                    <div class="fn__flex-1"></div>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        disabled={v2InvalidBusy || scanning || !!pendingAction}
                        onclick={() => void scanV2NativeHealth()}
                    >
                        <LvIcon name="refresh" size={12} />
                        <span>{tx("c1252_cards_0016", "重新检测")}</span>
                    </button>
                </div>
                <p id="lv-maint-v2-note" class="ft__smaller ft__on-surface lv-maint-v2-note">
                    {tx("c1252_cards_0017", "原生闪卡（V2）里「卡还在、来源块已被删除」的卡片会出现在这里。检测只读，不会修改任何笔记。")}
                </p>
                {#if v2InvalidError}
                    <div class="lv-maint-repair-error" role="alert" aria-live="assertive">{tx("c1252_cards_0018", "检测 V2 失效源失败：")}{v2InvalidError}</div>
                {:else if v2Invalid && v2Invalid.summary.sourceCount === 0}
                    <p class="ft__smaller ft__on-surface">{tx("c1252_cards_0020", "未发现失效源，原生卡与来源块一一对应。")}</p>
                {:else if v2Invalid}
                    <ul class="lv-maint-v2-list">
                        {#each v2Invalid.summary.blockSamples as blockID (blockID)}
                            <li class="lv-maint-v2-item">
                                <code class="lv-maint-v2-block">{blockID}</code>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                    disabled={!!sourcePendingId}
                                    aria-busy={sourcePendingId === blockID}
                                    onclick={() => openSource(blockID)}
                                >
                                    <LvIcon name="eye" size={12} />
                                    <span>{sourcePendingId === blockID ? t.opening : "打开源块"}</span>
                                </button>
                            </li>
                        {/each}
                    </ul>
                    {#if v2Invalid.summary.hasMoreBlocks}
                        <p class="ft__smaller ft__on-surface">{tx("c1252_cards_0021", "仅列出前")} {V2_INVALID_SAMPLE_LIMIT} {tx("c1252_cards_0022", "个失效块，共")} {v2Invalid.summary.blockCount} {tx("c1252_cards_0023", "个失效块。")}</p>
                    {/if}
                {/if}
            </section>
        {/if}
        {#if v2InvalidBusy || v2Conflicts || v2ConflictsError}
            <section class="lv-card2 lv-maint-v2 lv-maint-v2-conflicts" aria-labelledby="lv-maint-v2-conflicts-note">
                <div class="lv-maint-group-head">
                    <LvChip tone={v2Conflicts?.groups.length ? "error" : "primary"}>
                        {tx("maintV2ConflictTitle", "V2 未解决冲突")} {v2Conflicts?.groups.length ?? 0} {tx("maintV2ConflictGroups", "组")}
                    </LvChip>
                    {#if v2InvalidBusy}
                        <span class="ft__smaller ft__on-surface" role="status" aria-busy="true">{tx("maintV2ConflictScanning", "正在读取原生冲突列表…")}</span>
                    {:else if v2Conflicts}
                        <span class="ft__smaller ft__on-surface">{tx("maintV2ConflictSummary", "来自原生 listConflicts · 只读展示，不自动合并")}</span>
                    {/if}
                    <div class="fn__flex-1"></div>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        disabled={v2InvalidBusy || scanning || !!pendingAction}
                        onclick={() => void scanV2NativeHealth()}
                    >
                        <LvIcon name="refresh" size={12} />
                        <span>{tx("c1252_cards_0016", "重新检测")}</span>
                    </button>
                </div>
                <p id="lv-maint-v2-conflicts-note" class="ft__smaller ft__on-surface lv-maint-v2-note">
                    {tx("maintV2ConflictNote", "原生闪卡里未解决的实体冲突组；请在思源「管理闪卡 → 冲突」中选择要保留的版本。")}
                </p>
                {#if v2ConflictsError}
                    <div class="lv-maint-repair-error" role="alert" aria-live="assertive">{tx("maintV2ConflictError", "读取 V2 冲突失败：")}{v2ConflictsError}</div>
                {:else if v2Conflicts && v2Conflicts.groups.length === 0}
                    <p class="ft__smaller ft__on-surface">{tx("maintV2ConflictNone", "未发现未解决冲突，原生卡实体一致。")}</p>
                {:else if v2Conflicts}
                    <ul class="lv-maint-v2-list">
                        {#each v2Conflicts.groups as group (`${group.entityType}:${group.entityID}`)}
                            <li class="lv-maint-v2-item">
                                <code class="lv-maint-v2-block">{group.entityType || "entity"}:{group.entityID}</code>
                                <span class="ft__smaller ft__on-surface">{group.revisions.length} {tx("maintV2ConflictRevisions", "个分支")} · {group.selectedRevisionID || "—"}</span>
                            </li>
                        {/each}
                    </ul>
                {/if}
            </section>
        {/if}
        {#if sourceHistories.length > 0}
            <details class="lv-card2 lv-maint-health-history" bind:open={historyExpanded}>
                <summary>{t.sourceHealthHistory} · {sourceHistories.length}</summary>
                {#if historyExpanded}
                    <p class="ft__smaller ft__on-surface">{t.sourceHealthHistoryNote}</p>
                    {#each sourceHistories as source (source.blockID)}
                        <details class="lv-maint-health-source">
                            <summary>
                                <span>{excerpts.get(source.blockID) || source.blockID}</span>
                                <span class="ft__smaller ft__on-surface">{historySummary(source.records)}</span>
                            </summary>
                            <code class="lv-maint-health-block">{source.blockID}</code>
                            {#if !cardMap.has(source.blockID)}<p class="ft__smaller ft__on-surface">{t.sourceHealthOutsideScan}</p>{/if}
                            <ol class="lv-maint-health-records">
                                {#each source.records.map((record, index) => ({ record, index })).slice(-(historyLimits[source.blockID] ?? 20)).reverse() as { record, index } (index)}
                                    {@const discovered = healthDate(record.at)}
                                    {@const resolved = healthDate(record.resolvedAt)}
                                    <li>
                                        <div class="lv-maint-health-record-head">
                                            <span class={record.resolved ? "lv-maint-health-resolved" : "lv-maint-health-open"}>{record.resolved ? t.sourceHealthResolved : t.sourceHealthOpen}</span>
                                            <strong>{healthKindLabel(record.kind)}</strong>
                                        </div>
                                        <div class="lv-maint-health-detail">{record.detail}</div>
                                        <div class="ft__smaller ft__on-surface">{t.sourceHealthDiscovered}: {#if discovered}<time datetime={discovered.iso}>{discovered.text}</time>{:else}{t.sourceHealthUnknownDate}{/if}</div>
                                        {#if record.resolved}
                                            <div class="ft__smaller ft__on-surface">{t.sourceHealthResolvedTime}: {#if resolved}<time datetime={resolved.iso}>{resolved.text}</time>{:else}{t.sourceHealthUnknownDate}{/if}</div>
                                        {/if}
                                    </li>
                                {/each}
                            </ol>
                            {#if source.records.length > (historyLimits[source.blockID] ?? 20)}
                                <button class="b3-button b3-button--small" onclick={() => { historyLimits = { ...historyLimits, [source.blockID]: (historyLimits[source.blockID] ?? 20) + 20 }; }}>{t.sourceHealthShowEarlier}</button>
                            {/if}
                            <div class="lv-maint-repair-actions">
                                <button class="b3-button b3-button--small" disabled={!!sourcePendingId} onclick={() => openSource(source.blockID)}>{t.open}</button>
                                {#if cardMap.has(source.blockID)}<button class="b3-button b3-button--small" onclick={() => maintenance.openCard(source.blockID)}>{t.editCard}</button>{/if}
                            </div>
                        </details>
                    {/each}
                {/if}
            </details>
        {/if}
        {#if approximateDuplicates.length > 0}
            <section class="lv-maint-group lv-maint-similar" aria-labelledby="lv-maint-similar-title">
                <div class="lv-maint-group-head">
                    <LvChip tone="warn">{t.approximateDuplicates} {approximateDuplicates.length}</LvChip>
                </div>
                <p id="lv-maint-similar-title" class="ft__smaller ft__on-surface">{t.approximateDuplicatesNote}</p>
                {#each approximateDuplicates as candidate (candidate.blockIDs.join(":"))}
                    {@const leftID = candidate.blockIDs[0]}
                    {@const rightID = candidate.blockIDs[1]}
                    {@const leftCard = cardMap.get(leftID)}
                    {@const rightCard = cardMap.get(rightID)}
                    {@const decision = decisionFor(candidate)}
                    <div class="lv-card2 lv-maint-similar-row">
                        <div class="lv-maint-main">
                            <div class="lv-maint-excerpt">{t.compareCards}</div>
                            <div class="ft__smaller ft__on-surface">{t.similarity}: {Math.round(candidate.similarity * 100)}% · {candidate.method === "containment" ? t.containment : t.ngram}</div>
                            <div class="lv-maint-similar-cards" role="group" aria-label={t.compareCards}>
                                <article class="lv-maint-similar-card">
                                    <header class="lv-maint-similar-card-head">
                                        <strong>{t.cardA}</strong>
                                        <code>{leftID}</code>
                                    </header>
                                    <pre class="lv-maint-similar-face">{leftCard?.md || leftID}</pre>
                                    {#if leftCard?.mediaRefs?.length}
                                        <div class="ft__smaller ft__on-surface">{t.mediaRefs}: {leftCard.mediaRefs.join(", ")}</div>
                                    {/if}
                                    {#if leftCard?.mediaBroken?.length}
                                        <div class="ft__smaller lv-maint-media-broken">{t.mediaBroken}: {leftCard.mediaBroken.join(", ")}</div>
                                    {/if}
                                </article>
                                <article class="lv-maint-similar-card">
                                    <header class="lv-maint-similar-card-head">
                                        <strong>{t.cardB}</strong>
                                        <code>{rightID}</code>
                                    </header>
                                    <pre class="lv-maint-similar-face">{rightCard?.md || rightID}</pre>
                                    {#if rightCard?.mediaRefs?.length}
                                        <div class="ft__smaller ft__on-surface">{t.mediaRefs}: {rightCard.mediaRefs.join(", ")}</div>
                                    {/if}
                                    {#if rightCard?.mediaBroken?.length}
                                        <div class="ft__smaller lv-maint-media-broken">{t.mediaBroken}: {rightCard.mediaBroken.join(", ")}</div>
                                    {/if}
                                </article>
                            </div>
                            {#if decision?.action === "keep"}
                                <LvChip tone="primary">{t.decisionKept}: {decision.blockID}</LvChip>
                            {:else if decision?.action === "ignore"}
                                <LvChip>{t.decisionIgnored}</LvChip>
                            {:else}
                                <LvChip tone="warn">{t.decisionPending}</LvChip>
                            {/if}
                        </div>
                        <div class="lv-maint-similar-actions">
                            <div class="lv-maint-similar-action-row">
                                <button class="b3-button b3-button--small" disabled={!!sourcePendingId} onclick={() => openSource(leftID)}>{t.open} · {t.cardA}</button>
                                <button class="b3-button b3-button--small" disabled={!!sourcePendingId} onclick={() => openSource(rightID)}>{t.open} · {t.cardB}</button>
                            </div>
                            <div class="lv-maint-similar-action-row">
                                <button class="b3-button b3-button--small" onclick={() => maintenance.openCard(leftID)}>{t.editCard} · {t.cardA}</button>
                                <button class="b3-button b3-button--small" onclick={() => maintenance.openCard(rightID)}>{t.editCard} · {t.cardB}</button>
                            </div>
                            <div class="lv-maint-similar-action-row">
                                <button class="b3-button b3-button--small" class:lv-maint-decision-active={decision?.action === "keep" && decision.blockID === leftID} onclick={() => decideSimilar(candidate, { action: "keep", blockID: leftID })}>{t.keepCard} · {t.cardA}</button>
                                <button class="b3-button b3-button--small" class:lv-maint-decision-active={decision?.action === "keep" && decision.blockID === rightID} onclick={() => decideSimilar(candidate, { action: "keep", blockID: rightID })}>{t.keepCard} · {t.cardB}</button>
                                <button class="b3-button b3-button--small" class:lv-maint-decision-active={decision?.action === "ignore"} onclick={() => decideSimilar(candidate, { action: "ignore" })}>{t.ignoreCandidate}</button>
                            </div>
                        </div>
                    </div>
                {/each}
            </section>
        {/if}
        <!-- WO-12 ② 知识图谱扩散复习：沿反链/引用 1–2 跳扩展，硬门禁在 core（hub 剪枝 + 数量上限） -->
        <section class="lv-card2 lv-maint-v2 lv-wo12" aria-labelledby="lv-wo12-graph-title">
            <div class="lv-maint-group-head">
                <LvChip tone="primary">{tx("c1252_cards_0024", "图谱扩散")}</LvChip>
                <span id="lv-wo12-graph-title" class="ft__smaller ft__on-surface">{tx("c1252_cards_0025", "以体检出来的弱项卡为种子，沿反链/引用扩散 1–2 跳；去重、限深、限量，绝不把整库拉进来")}</span>
            </div>
            <div class="lv-wo12-row">
                <label class="ft__smaller" for="lv-wo12-graph-hops">{tx("c1252_cards_0026", "扩散深度")}</label>
                <select
                    id="lv-wo12-graph-hops"
                    class="b3-select lv-wo12-select"
                    value={String(graphHops)}
                    onchange={(event) => {
                        graphHops = (event.currentTarget as HTMLSelectElement).value === "2" ? 2 : 1;
                        graphResult = null;
                    }}
                >
                    <option value="1">{tx("c1252_cards_0027", "1 跳")}</option>
                    <option value="2">{tx("c1252_cards_0028", "2 跳")}</option>
                </select>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={graphBusy || scanning || repairBusy}
                    aria-busy={graphBusy}
                    onclick={runGraphDiffusion}
                >
                    <LvIcon name="search" size={13} />
                    <span>{graphBusy ? "正在扩散…" : "按弱项卡扩散"}</span>
                </button>
                {#if graphResult}
                    <button
                        type="button"
                        class="b3-button b3-button--small lv-btn-primary lv-btn-tool"
                        disabled={graphCardIDs.length === 0}
                        title={graphCardIDs.length === 0 ? "扩散集合里没有解析到原生卡片" : "交给 3.9 原生复习窗"}
                        onclick={() => reviewDiffusion("native")}
                    >
                        <LvIcon name="learn" size={13} />
                        <span>{tx("c1252_cards_0029", "原生复习扩散集合 (")}{graphCardIDs.length})</span>
                    </button>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        disabled={graphCardIDs.length === 0}
                        onclick={() => reviewDiffusion("workbench")}
                    >
                        <LvIcon name="cards" size={13} />
                        <span>{tx("c1252_cards_0030", "工作台复习")}</span>
                    </button>
                {/if}
            </div>
            {#if graphSeedCount > 0}
                <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0031", "本次种子：体检弱项卡前")} {graphSeedCount} {tx("c1252_cards_0032", "张（超出不扩散，避免整库）")}</span>
            {/if}
            {#if graphInfo}<div class="lv-notice lv-notice--good" role="status">{graphInfo}</div>{/if}
            {#if graphError}<div class="lv-notice lv-notice--warn" role="alert">{graphError}</div>{/if}
            {#if graphResult}
                <ul class="lv-wo12-list">
                    {#each graphResult.hits.slice(0, 12) as hit (hit.nodeID)}
                        <li class="lv-wo12-hit">
                            <span class="lv-wo12-hop">{hit.hop === 1 ? "1 跳" : "2 跳"}</span>
                            <code class="lv-wo12-blockid">{hit.nodeID}</code>
                            <span class="lv-wo12-path ft__smaller">{hit.pathLabel}</span>
                            {#if hit.cardID}<LvChip tone="default">{tx("c1252_cards_0033", "可复习")}</LvChip>{/if}
                        </li>
                    {/each}
                    {#if graphResult.hits.length > 12}
                        <li class="ft__smaller ft__on-surface">{tx("c1252_cards_0034", "…另有")} {graphResult.hits.length - 12} {tx("c1252_cards_0035", "个块已截断展示（上限")} {GRAPH_DEFAULT_MAX_CARDS}{tx("c1252_cards_0036", "，hub 阈值")} {GRAPH_HUB_DEGREE_LIMIT}）</li>
                    {/if}
                </ul>
            {/if}
        </section>

        <!-- WO-12 ④ 本地 revlog FSRS 19 维权重优化：不联网，写入原生预设失败可回滚、幂等 -->
        <section class="lv-card2 lv-maint-v2 lv-wo12" aria-labelledby="lv-wo12-fsrs-title">
            <div class="lv-maint-group-head">
                <LvChip tone="primary">{tx("c1252_cards_0037", "FSRS 权重优化")}</LvChip>
                <span id="lv-wo12-fsrs-title" class="ft__smaller ft__on-surface">{tx("c1252_cards_0038", "只用本机 revlog 明细在本地拟合 19 维权重；不联网、不改用户笔记，写入原生预设失败自动回滚")}</span>
            </div>
            <div class="lv-wo12-row">
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    aria-expanded={fsrsOpen}
                    onclick={() => {
                        fsrsOpen = !fsrsOpen;
                        if (fsrsOpen) void loadFsrsPresets();
                    }}
                >
                    <LvIcon name="learn" size={13} />
                    <span>{fsrsOpen ? "收起优化器" : "打开优化器（可选）"}</span>
                </button>
            </div>
            {#if fsrsOpen}
                <div class="lv-wo12-row">
                    <button
                        type="button"
                        class="b3-button b3-button--small lv-btn-primary lv-btn-tool"
                        disabled={fsrsBusy}
                        aria-busy={fsrsBusy}
                        onclick={runFsrsFit}
                    >
                        <LvIcon name="refresh" size={13} />
                        <span>{fsrsBusy ? "本地拟合中…" : "用本机日志拟合"}</span>
                    </button>
                    <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0039", "本地复习样本")} {fsrsReviewCount} {tx("c1252_cards_0040", "条（点「用本机日志拟合」才读取；少于 200 条不拟合）")}</span>
                </div>
                {#if fsrsFit}
                    <div class="lv-wo12-metrics">
                        <div><span>logLoss</span><strong>{fsrsFit.before.logLoss.toFixed(4)} → {fsrsFit.after.logLoss.toFixed(4)}</strong></div>
                        <div><span>RMSE</span><strong>{fsrsFit.before.rmse.toFixed(4)} → {fsrsFit.after.rmse.toFixed(4)}</strong></div>
                        <div><span>{tx("c1252_cards_0041", "准确率")}</span><strong>{(fsrsFit.after.accuracy * 100).toFixed(1)}%</strong></div>
                        <div>
                            <span>{tx("c1252_cards_0042", "19 维校验")}</span>
                            <strong class={fsrsFit.validation.ok ? "lv-wo12-ok" : "lv-wo12-bad"}>
                                {fsrsFit.validation.ok ? "通过" : fsrsFit.validation.issues.join("；")}
                            </strong>
                        </div>
                    </div>
                    <div class="lv-wo12-row">
                        <select
                            class="b3-select lv-wo12-select"
                            value={fsrsPresetID}
                            aria-label="目标原生调度预设"
                            onchange={(event) => {
                                fsrsPresetID = (event.currentTarget as HTMLSelectElement).value;
                                fsrsPreview = null;
                            }}
                        >
                            {#each fsrsPresets as preset (preset.id)}
                                <option value={preset.id}>{preset.name}</option>
                            {/each}
                        </select>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            disabled={!fsrsPresetID || fsrsBusy}
                            onclick={previewFsrsWrite}
                        >
                            <LvIcon name="eye" size={13} />
                            <span>{tx("c1252_cards_0043", "预览写入差异")}</span>
                        </button>
                        {#if fsrsPreview?.action === "update"}
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-primary lv-btn-tool"
                                disabled={fsrsBusy}
                                onclick={applyFsrsWrite}
                            >
                                <LvIcon name="check" size={13} />
                                <span>{tx("c1252_cards_0044", "一键写入原生预设")}</span>
                            </button>
                        {/if}
                    </div>
                    {#if fsrsPreview}
                        <div class="lv-wo12-diff">
                            <span class="ft__smaller">{tx("c1252_cards_0045", "改动")} {fsrsPreview.changedIndexes.length} {tx("c1252_cards_0046", "维（同一输入幂等跳过）")}</span>
                            {#each fsrsPreview.diffs as diff (diff.index)}
                                <code>w[{diff.index}] {diff.before.toFixed(3)} → {diff.after.toFixed(3)}</code>
                            {/each}
                        </div>
                    {/if}
                {/if}
                {#if fsrsApplyMsg}<div class="lv-notice lv-notice--good" role="status">{fsrsApplyMsg}</div>{/if}
                {#if fsrsError}<div class="lv-notice lv-notice--warn" role="alert">{fsrsError}</div>{/if}
            {/if}
        </section>

        <!-- WO-12 ① 制卡增强：公式局部挖空 / `:::`·`??` 原生双向双卡（独立弹窗；只写派生块，不改原笔记） -->
        <section class="lv-card2 lv-maint-v2 lv-wo12" aria-labelledby="lv-wo12-tool-title">
            <div class="lv-maint-group-head">
                <LvChip tone="primary">{tx("c1252_cards_0047", "制卡增强")}</LvChip>
                <span id="lv-wo12-tool-title" class="ft__smaller ft__on-surface">{tx("c1252_cards_0048", "公式局部挖空、`:::`·`??` 正反双卡；只把派生块写进插件自有文档，原笔记一个字都不改。文档里直接写 `正面 ::: 背面`（或多行 `??`）后跑命令「扫描本文档标记符制卡」也会一次出两张独立卡。")}</span>
            </div>
            <div class="lv-wo12-row">
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    data-testid="open-formula-tool"
                    onclick={() => openToolDialog("formula")}
                >
                    <LvIcon name="zap" size={13} />
                    <span>{tx("c1252_cards_0049", "打开公式局部挖空")}</span>
                </button>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    data-testid="open-dual-tool"
                    onclick={() => openToolDialog("dual")}
                >
                    <LvIcon name="swap" size={13} />
                    <span>{tx("c1252_cards_0050", "打开双向双卡")}</span>
                </button>
            </div>
        </section>

        <!-- WO-12 ④ 维护 AI 诊断：拆成三个可选入口，只有手动点击才调用。
             A3（发版前 P1）：宿主未注入 `aiDiagnose` 时**整块不渲染**——以前会渲染 3 个「手动运行」按钮，
             点了只弹「宿主未接线」，属于假入口。接了线才显示，点了才真的调。 -->
        {#if typeof aiDiagnose === "function"}
        <section class="lv-card2 lv-maint-v2 lv-wo12" data-testid="maintenance-ai-diagnostics" aria-labelledby="lv-wo12-ai-title">
            <div class="lv-maint-group-head">
                <LvChip tone="default">{tx("c1252_cards_0051", "AI 诊断（可选入口）")}</LvChip>
                <span id="lv-wo12-ai-title" class="ft__smaller ft__on-surface">{tx("c1252_cards_0052", "拆成三个入口：点哪个才跑哪个。维护页加载与扫描都不会调用任何模型，也不替你评分或改写笔记")}</span>
            </div>
            <div class="lv-wo12-ai-grid">
                {#each MAINTENANCE_AI_ENTRIES as entry (entry.id)}
                    <div class="lv-wo12-ai-card">
                        <div class="lv-wo12-ai-head">
                            <LvIcon name={entry.icon} size={13} />
                            <strong>{entry.label}</strong>
                        </div>
                        <p class="ft__smaller ft__on-surface">{entry.hint}</p>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            disabled={!!aiBusyKind}
                            onclick={() => runMaintenanceAi(entry.id)}
                        >
                            <LvIcon name="message" size={12} />
                            <span>{aiBusyKind === entry.id ? "诊断中…" : "手动运行"}</span>
                        </button>
                    </div>
                {/each}
            </div>
            {#if aiInfo}<div class="lv-notice" role="status">{aiInfo}</div>{/if}
        </section>
        {/if}

        <!-- BT-3 误解簇交互地图：阶段 A 裁决隐藏未接线无数据源空面板（docs/54 F2 TODO-03），仅当宿主注入数据源且存在真实聚类时展示 -->
        {#if maintenance.getMisconceptionClusters && misconceptionClusters.length > 0}
            <MisconceptionPanel
                clusters={misconceptionClusters}
                i18n={i18n}
                onOpenCard={(id) => maintenance.openCard(id)}
            />
        {/if}
    {/if}
</LvPage>

<!-- AS-4 读屏播报 -->
<div class="lv-visually-hidden" aria-live="polite">{live}</div>

<style>
    :global(.lv-pagehead-actions .b3-button),
    .lv-maint-row .b3-button,
    .lv-maint-similar-row .b3-button,
    .lv-maint-repair .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-maint-note {
        margin-bottom: var(--lv-sp-3);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-maint-list { display: flex; flex-direction: column; gap: var(--lv-sp-2); }
    .lv-maint-group { margin-bottom: var(--lv-sp-4); }
    .lv-maint-group-head {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
    }
    .lv-maint-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-card), var(--lv-inset-shine);
        content-visibility: auto;
        contain-intrinsic-size: 0 60px;
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-2px);
            border-color: var(--lv-primary-border);
            box-shadow: var(--lv-shadow-card-hover), var(--lv-inset-shine);
        }
    }
    .lv-maint-main { flex: 1; min-width: 0; }
    .lv-maint-excerpt { font-size: var(--lv-type-body-size); overflow-wrap: anywhere; }
    .lv-maint-preview { margin-top: var(--lv-sp-1); }
    .lv-maint-preview summary { cursor: pointer; color: var(--lv-color-brand); font-size: var(--lv-type-caption-size); }
    .lv-maint-preview-face { margin-top: var(--lv-sp-1); padding: var(--lv-sp-2); border-radius: var(--lv-r-m); background: var(--lv-color-surface); white-space: pre-wrap; overflow-wrap: anywhere; max-width: 48em; text-wrap: pretty; }
    .lv-maint-media-broken { color: var(--lv-color-danger); overflow-wrap: anywhere; }
    .lv-maint-health-issues { margin: var(--lv-sp-1) 0 0; padding-left: var(--lv-sp-4); overflow-wrap: anywhere; }
    .lv-maint-source-diff { margin-top: var(--lv-sp-2); display: flex; flex-direction: column; gap: var(--lv-sp-2); }
    .lv-maint-inline-diff {
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-canvas);
        font-family: var(--b3-font-family-code, monospace);
        font-size: var(--lv-type-caption-size);
        max-height: 160px;
        overflow: auto;
        white-space: pre-wrap;
    }
    .lv-maint-diff-add { color: var(--lv-color-success); background: color-mix(in srgb, var(--lv-color-success) 10%, transparent); }
    .lv-maint-diff-del { color: var(--lv-color-danger); background: color-mix(in srgb, var(--lv-color-danger) 10%, transparent); text-decoration: line-through; }
    .lv-maint-health-history { margin-bottom: var(--lv-sp-4); padding: var(--lv-sp-3); }
    .lv-maint-health-history summary { cursor: pointer; color: var(--lv-color-brand); font-size: var(--lv-type-caption-size); }
    .lv-maint-health-source { padding: var(--lv-sp-2) 0; border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); }
    .lv-maint-health-source summary { overflow-wrap: anywhere; }
    .lv-maint-health-source summary span + span { margin-left: var(--lv-sp-2); }
    .lv-maint-health-block { display: block; margin-top: var(--lv-sp-2); overflow-wrap: anywhere; }
    .lv-maint-health-records { margin: var(--lv-sp-2) 0; padding-left: var(--lv-sp-4); }
    .lv-maint-health-records li { padding: var(--lv-sp-2) 0; overflow-wrap: anywhere; }
    .lv-maint-health-record-head { display: flex; flex-wrap: wrap; gap: var(--lv-sp-2); }
    .lv-maint-health-detail { margin: var(--lv-sp-1) 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .lv-maint-health-open { color: var(--lv-color-danger); }
    .lv-maint-health-resolved { color: var(--lv-color-success); }
    .lv-maint-repair { margin-bottom: var(--lv-sp-4); }
    .lv-maint-repair-draft { margin-top: var(--lv-sp-2); }
    .lv-maint-repair-draft-head { display: flex; align-items: center; justify-content: space-between; gap: var(--lv-sp-2); margin-bottom: var(--lv-sp-1); }
    .lv-maint-repair-draft textarea { resize: vertical; min-height: 84px; }
    .lv-maint-repair-actions { display: flex; flex-wrap: wrap; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3); }
    .lv-maint-repair-preview { display: flex; flex-direction: column; gap: var(--lv-sp-1); margin-top: var(--lv-sp-3); padding: var(--lv-sp-2); border: 1px solid var(--lv-border); border-radius: var(--lv-r-m); }
    .lv-maint-repair-diff summary { cursor: pointer; color: var(--lv-color-brand); }
    .lv-maint-repair-diff pre { max-height: 150px; margin: var(--lv-sp-1) 0 0; padding: var(--lv-sp-2); overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--lv-color-surface); font: inherit; }
    .lv-maint-repair-error {
        color: var(--lv-color-danger);
        margin-top: var(--lv-sp-1);
        overflow-wrap: anywhere;
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-maint-similar-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-card), var(--lv-inset-shine);
        content-visibility: auto;
        contain-intrinsic-size: 0 60px;
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-2px);
            border-color: var(--lv-primary-border);
            box-shadow: var(--lv-shadow-card-hover), var(--lv-inset-shine);
        }
    }
    .lv-maint-similar-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--lv-sp-2); margin-top: var(--lv-sp-2); }
    .lv-maint-similar-card { min-width: 0; padding: var(--lv-sp-2); border: 1px solid var(--lv-border); border-radius: var(--lv-r-m); background: var(--lv-color-surface); }
    .lv-maint-similar-card-head { display: flex; align-items: baseline; gap: var(--lv-sp-1); margin-bottom: var(--lv-sp-1); }
    .lv-maint-similar-card-head code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--lv-color-text-muted); font-size: var(--lv-type-caption-size); }
    .lv-maint-similar-face { max-height: 220px; margin: 0; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: var(--lv-lh-reading-tight); }
    .lv-maint-similar-actions { display: flex; flex-direction: column; gap: var(--lv-sp-1); }
    .lv-maint-similar-action-row { display: flex; flex-wrap: wrap; gap: var(--lv-sp-1); }
    .lv-maint-decision-active { outline: 2px solid var(--lv-color-brand); outline-offset: 1px; }
    .lv-maint-v2 {
        margin-bottom: var(--lv-sp-4);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
    }
    .lv-maint-v2-note { margin: 0 0 var(--lv-sp-2); max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65); }
    .lv-maint-v2-degraded { margin: 0 0 var(--lv-sp-2); color: var(--lv-color-warning); max-width: 48em; text-wrap: pretty; }
    .lv-maint-v2-list { list-style: none; margin: 0; padding: 0; }
    .lv-maint-v2-item {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        min-height: 40px;
        border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        content-visibility: auto;
        contain-intrinsic-size: 0 40px;
    }
    .lv-maint-v2-block {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
    }
    @media (max-width: 740px) {
        .lv-maint-row, .lv-maint-similar-row { align-items: flex-start; flex-wrap: wrap; }
        .lv-maint-row .lv-maint-main, .lv-maint-similar-row .lv-maint-main { flex: 1 1 100%; }
        .lv-maint-similar-cards { grid-template-columns: 1fr; }
        .lv-maint-similar-actions { width: 100%; }
        .lv-maint-v2-item { flex-wrap: wrap; }
        .lv-maint-v2-block { flex: 1 1 100%; }
        .lv-wo12-row { align-items: flex-start; }
        .lv-wo12-row .b3-button, .lv-wo12-select { flex: 1 1 100%; width: 100%; max-width: none; }
        .lv-wo12-ai-grid { grid-template-columns: 1fr; }
    }
    .lv-wo12 { display: flex; flex-direction: column; gap: var(--lv-sp-2); }
    .lv-wo12-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--lv-sp-2); }
    .lv-wo12-select { width: auto; min-width: 9em; max-width: 18em; }
    .lv-wo12-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--lv-sp-1); }
    .lv-wo12-hit {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-2);
        min-height: 36px;
        padding: var(--lv-sp-1) var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        content-visibility: auto;
        contain-intrinsic-size: 0 36px;
    }
    .lv-wo12-hop {
        flex: 0 0 auto;
        padding: 0 var(--lv-sp-1);
        border-radius: var(--lv-r-s);
        background: var(--lv-primary-bg, color-mix(in srgb, var(--lv-color-brand) 12%, transparent));
        color: var(--lv-color-brand);
        font-size: var(--lv-type-caption-size);
        font-variant-numeric: tabular-nums;
    }
    .lv-wo12-blockid { font-size: var(--lv-type-caption-size); overflow-wrap: anywhere; }
    .lv-wo12-path { flex: 1 1 100%; color: var(--lv-color-text-muted); overflow-wrap: anywhere; }
    .lv-wo12-metrics {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: var(--lv-sp-2);
        font-variant-numeric: tabular-nums;
    }
    .lv-wo12-metrics > div {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-hairline, 1px);
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
    }
    .lv-wo12-metrics span { font-size: var(--lv-type-caption-size); color: var(--lv-color-text-muted); }
    .lv-wo12-ok { color: var(--lv-color-success); }
    .lv-wo12-bad { color: var(--lv-color-danger); }
    .lv-wo12-diff {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-1);
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-canvas);
        font-size: var(--lv-type-caption-size);
        font-variant-numeric: tabular-nums;
    }
    .lv-wo12-ai-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--lv-sp-2); }
    .lv-wo12-ai-card {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
    }
    .lv-wo12-ai-head { display: flex; align-items: center; gap: var(--lv-sp-1); }
    .lv-wo12-ai-card p { margin: 0; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65); }
    .lv-wo12-ai-card .b3-button { align-self: flex-start; }
    .lv-visually-hidden {
        position: absolute;
        width: 1px; height: 1px; margin: calc(var(--lv-space-hairline) * -1); padding: 0;
        overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
    }
</style>
