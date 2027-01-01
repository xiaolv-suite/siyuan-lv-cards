import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 宿主领域委托控制器（Host Delegates）
 *
 * 承接从 src/index.ts 剥离的真实业务委托（内容生命周期队列、考试计划同步、收件箱来源与入库闭环、
 * 学习目标持久化队列、入口返回点路由），以 WeakMap 为每个宿主实例维护独立串行队列，
 * 避免膨胀主入口行数同时保持 100% 强类型契约与零空壳假桩。
 */

import { lvLog } from "@/libs/log";
import { exportMdContent, sqlQuery, SQL_QUERY_CHUNK_SIZE } from "@/api/siyuan";
import { createSnapshotMutationQueue } from "@/core/snapshot-mutation-queue";
import { ensureLifecycle, transition, type ContentLifecyclesData, type ContentState } from "@/core/content-lifecycle";
import { type ExamPlan, type ExamPlansData } from "@/core/exam";
import {
    createExamPlansChangedNotice,
    EXAM_PLANS_PUBLISH_RPC,
    isKernelPluginRunning,
    persistThenNotify,
} from "@/core/exam-plan-sync";
import { normalizeInbox, removeInboxItem, type InboxData } from "@/core/inbox";
import { type LearningGoal, type LearningGoalsData } from "@/core/learning-goal";
import { parseReturnPoint } from "@/core/palette-navigation";
import { LV_EVENTS } from "@/libs/events";
import {
    confirmProgressiveExtract,
    createProgressiveReadingStore,
    dismissProgressiveExtract,
    findProgressiveExtract,
    ingestProgressiveExtract,
    installReadingPositionBridge,
    markProgressivePromoted,
    promoteProgressiveExtract,
    restoreProgressiveExtract,
    setProgressiveDemoted,
    setProgressivePinned,
    setProgressivePriority,
    type ProgressiveQueueData,
    type ProgressiveReadingStore,
    type ReadingPosition,
    type ReadingPositionInput,
} from "@/core/incremental-learning";
import { validateCardEntry } from "@/core/card-entry-gate";
import {
    CONTENT_LIFECYCLES_DATA,
    EXAM_PLANS_DATA,
    INBOX_DATA,
    LEARNING_GOALS_DATA,
    PROGRESSIVE_QUEUE_DATA,
    READING_POSITIONS_DATA,
} from "@/bootstrap/storage-keys";
import { TAB_DASHBOARD } from "@/bootstrap/tab-constants";
import type { TabRegistrarHost } from "@/bootstrap/tab-host";

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

export interface InboxSourceEntry {
    label: string;
    content: string;
    docId?: string;
    inboxId: string;
}

export interface HostDelegates {
    contentLifecyclesMutations: (mutate: (next: ContentLifecyclesData) => void) => Promise<ContentLifecyclesData>;
    transitionContentState: (blockID: string, to: ContentState, reason: string) => Promise<boolean>;
    subscribeExamPlans: (cb: () => void) => () => void;
    saveExamPlan: (plan: ExamPlan) => Promise<ExamPlansData>;
    deleteExamPlan: (id: string) => Promise<ExamPlansData>;
    mutateInbox: (mutate: (next: InboxData) => number | boolean | void) => Promise<void>;
    loadInboxSources: (blockIDs: string[]) => Promise<InboxSourceEntry[]>;
    completeInboxCards: (blockIDs: string[]) => void;
    saveLearningGoal: (goal: LearningGoal) => Promise<LearningGoalsData>;
    removeLearningGoal: (id: string) => Promise<LearningGoalsData>;
    returnToEntryPoint: (returnPoint: string) => void;
    // ---- WO-09 渐进阅读（队列与断点各自独立持久化，不与 FSRS 共用键） ----
    mutateProgressiveQueue: (mutate: (next: ProgressiveQueueData) => number | boolean | void) => ProgressiveQueueData;
    getProgressiveQueue: () => ProgressiveQueueData;
    subscribeProgressiveQueue: (cb: () => void) => () => void;
    getReadingPosition: (docId: string) => ReadingPosition | null;
    saveReadingPosition: (input: ReadingPositionInput) => ReadingPosition | null;
    promoteProgressiveExtract: (id: string) => Promise<{ ok: boolean; message?: string; blockID?: string }>;
}

/** 渐进阅读通道：交给 hub 收件箱面板的适配器（可选注入，未接入时面板自动隐藏）。 */
export interface ProgressiveChannel {
    get: () => ProgressiveQueueData;
    subscribe: (cb: () => void) => () => void;
    setPinned: (id: string, pinned: boolean) => ProgressiveQueueData;
    setDemoted: (id: string, demoted: boolean) => ProgressiveQueueData;
    setPriority: (id: string, priority: number) => ProgressiveQueueData;
    confirm: (id: string) => ProgressiveQueueData;
    dismiss: (id: string) => ProgressiveQueueData;
    restore: (id: string) => ProgressiveQueueData;
    promote: (id: string) => Promise<{ ok: boolean; message?: string; blockID?: string }>;
}

const delegateCache = new WeakMap<TabRegistrarHost, HostDelegates>();
const progressiveStoreCache = new WeakMap<TabRegistrarHost, ProgressiveReadingStore>();
const progressiveListenerCache = new WeakMap<TabRegistrarHost, Set<() => void>>();

/**
 * 渐进阅读 store（每宿主一份）：队列与断点分别落盘，写入失败各自回滚。
 * 启动期由 storage-loader 用已读到的内容 hydrate，因此正常路径不会二次读盘。
 */
export function getProgressiveReadingStore(plugin: TabRegistrarHost): ProgressiveReadingStore {
    const cached = progressiveStoreCache.get(plugin);
    if (cached) return cached;

    const listeners = progressiveListenerCache.get(plugin) ?? new Set<() => void>();
    progressiveListenerCache.set(plugin, listeners);
    const notify = () => {
        for (const cb of Array.from(listeners)) {
            try {
                cb();
            } catch (error) {
                lvLog("warn", `[progressive-reading] listener failed: ${sanitizeLvUserError(error)}`);
            }
        }
    };

    const store = createProgressiveReadingStore({
        loadQueue: async () => {
            const { readPluginJsonFile } = await import("@/api/plugin-json-file");
            const raw = await readPluginJsonFile(plugin.name, PROGRESSIVE_QUEUE_DATA);
            return plugin.storageCoordinator?.readShardedSlot
                ? plugin.storageCoordinator.readShardedSlot(PROGRESSIVE_QUEUE_DATA, raw)
                : raw;
        },
        loadPositions: async () => {
            const { readPluginJsonFile } = await import("@/api/plugin-json-file");
            const raw = await readPluginJsonFile(plugin.name, READING_POSITIONS_DATA);
            return plugin.storageCoordinator?.readShardedSlot
                ? plugin.storageCoordinator.readShardedSlot(READING_POSITIONS_DATA, raw)
                : raw;
        },
        saveQueue: (data) => plugin.storageCoordinator.save(PROGRESSIVE_QUEUE_DATA, data),
        savePositions: (data) => plugin.storageCoordinator.save(READING_POSITIONS_DATA, data),
        onQueueChanged: notify,
        onPositionsChanged: notify,
    });
    progressiveStoreCache.set(plugin, store);
    return store;
}

/**
 * 启动期注入：把已加载的两个存储槽灌进 store，并安装跨分片的阅读断点桥。
 * 只 hydrate 不写盘；后续用户操作才落盘。
 */
export function hydrateProgressiveReading(plugin: TabRegistrarHost, loaded: Record<string, unknown>): void {
    const store = getProgressiveReadingStore(plugin);
    store.hydrate(loaded[PROGRESSIVE_QUEUE_DATA], loaded[READING_POSITIONS_DATA]);
    installReadingPositionBridge({
        get: (docId) => (store.ready() ? store.readPosition(docId) : null),
        save: (input) => {
            // 未加载完成前绝不落盘，避免用空的 0 覆盖用户已有断点
            if (!store.ready()) return;
            store.savePosition(input);
        },
    });
    installProgressiveIngestListener(plugin);
}

const progressiveIngestInstalled = new WeakSet<TabRegistrarHost>();

/**
 * 粗摘录统一入口：监听生态既有的 `lv-cards:incremental-extract` 事件（文档温故画布
 * 「摘录选中」与小驴拾遗高亮都走它），把摘录同时放进渐进阅读队列。
 * 事件原有消费者（创建渐进摘录文档 + 进收件箱）不受影响；队列只是旁路增强。
 * 同一 requestId 天然幂等，重复投递只入队一次。
 */
export function installProgressiveIngestListener(plugin: TabRegistrarHost): () => void {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
    if (progressiveIngestInstalled.has(plugin)) return () => {};
    progressiveIngestInstalled.add(plugin);
    const handler = (event: Event) => {
        const detail = (event as CustomEvent<Record<string, unknown>>)?.detail;
        if (!detail || typeof detail !== "object") return;
        const content = String(detail.text ?? detail.content ?? detail.front ?? "").trim();
        if (!content) return;
        const store = getProgressiveReadingStore(plugin);
        if (!store.ready()) return;
        const requestId = String(detail.requestId ?? "").trim();
        const sourceBlockId = String(detail.sourceBlockId ?? "").trim();
        const sourceDocId = String(detail.sourceDocId ?? detail.docId ?? "").trim();
        const sourceTitle = String(detail.sourceTitle ?? detail.docTitle ?? "").trim();
        try {
            store.mutateQueueSync((queue) => ingestProgressiveExtract(queue, {
                content,
                // 画布摘录的 requestId 以 read: 前缀标记来源，其余按拾遗高亮处理
                source: requestId.startsWith("read:") ? "document-review" : "glean",
                ...(requestId ? { requestId } : {}),
                ...(sourceBlockId ? { sourceBlockId } : {}),
                ...(sourceDocId ? { sourceDocId } : {}),
                ...(sourceTitle ? { sourceTitle } : {}),
                ...(Array.isArray(detail.tags) ? { tags: detail.tags as string[] } : {}),
            }).accepted);
        } catch (error) {
            lvLog("warn", `[progressive-reading] queue ingest failed: ${sanitizeLvUserError(error)}`);
        }
    };
    window.addEventListener("lv-cards:incremental-extract", handler);
    const dispose = () => {
        window.removeEventListener("lv-cards:incremental-extract", handler);
        progressiveIngestInstalled.delete(plugin);
    };
    const registry = (plugin as unknown as { disposerRegistry?: { register?: (fn: () => void) => void } }).disposerRegistry;
    registry?.register?.(dispose);
    return dispose;
}

/** hub 收件箱面板的渐进阅读通道（纯同步读 + 后台落盘，与收件箱同一交互语义） */
export function createProgressiveChannel(plugin: TabRegistrarHost): ProgressiveChannel {
    const delegates = getHostDelegates(plugin);
    return {
        get: () => delegates.getProgressiveQueue(),
        subscribe: (cb) => delegates.subscribeProgressiveQueue(cb),
        setPinned: (id, pinned) => delegates.mutateProgressiveQueue((queue) => setProgressivePinned(queue, id, pinned)),
        setDemoted: (id, demoted) => delegates.mutateProgressiveQueue((queue) => setProgressiveDemoted(queue, id, demoted)),
        setPriority: (id, priority) => delegates.mutateProgressiveQueue((queue) => setProgressivePriority(queue, id, priority)),
        confirm: (id) => delegates.mutateProgressiveQueue((queue) => confirmProgressiveExtract(queue, id)),
        dismiss: (id) => delegates.mutateProgressiveQueue((queue) => dismissProgressiveExtract(queue, id)),
        restore: (id) => delegates.mutateProgressiveQueue((queue) => restoreProgressiveExtract(queue, id)),
        promote: (id) => delegates.promoteProgressiveExtract(id),
    };
}

export function getHostDelegates(plugin: TabRegistrarHost): HostDelegates {
    const cached = delegateCache.get(plugin);
    if (cached) return cached;

    const rawContentLifecyclesQueue = createSnapshotMutationQueue<ContentLifecyclesData>(
        () => plugin.contentLifecycles,
        (current) => ({
            version: 1,
            lifecycles: current.lifecycles.map((item) => ({
                ...item,
                history: item.history.map((entry) => ({ ...entry })),
            })),
        }),
        (next) => plugin.storageCoordinator.save(CONTENT_LIFECYCLES_DATA, next),
        (next) => {
            plugin.contentLifecycles = next;
        },
    );

    const contentLifecyclesMutations = async (
        mutate: (next: ContentLifecyclesData) => void,
    ): Promise<ContentLifecyclesData> => {
        if (!plugin.tier2Ready) {
            await plugin.ensureTier2Loaded();
        }
        return rawContentLifecyclesQueue(mutate);
    };

    const transitionContentState = async (
        blockID: string,
        to: ContentState,
        reason: string,
    ): Promise<boolean> => {
        let changed = false;
        await contentLifecyclesMutations((next) => {
            changed = transition(ensureLifecycle(next, blockID), to, reason, Date.now());
            if (!changed) throw new Error("invalid content lifecycle transition");
        });
        return changed;
    };

    const examPlansQueue = createSnapshotMutationQueue<ExamPlansData>(
        () => plugin.examPlans,
        (current) => ({ version: 1, plans: current.plans.map((plan) => ({ ...plan })) }),
        (next) => plugin.storageCoordinator.save(EXAM_PLANS_DATA, next),
        (next) => {
            plugin.examPlans = next;
        },
    );

    const persistExamPlansAndNotify = (mutate: (plans: ExamPlansData) => void): Promise<ExamPlansData> =>
        persistThenNotify(
            () => examPlansQueue(mutate),
            async () => {
                if (!plugin.kernel?.rpc || !isKernelPluginRunning(plugin.kernel?.state?.code)) return;
                const notice = createExamPlansChangedNotice(plugin.examPlansSourceID, ++plugin.examPlansSequence);
                await plugin.kernel.rpc.call[EXAM_PLANS_PUBLISH_RPC](notice);
            },
            (error) => lvLog("warn", `[exam-plans-sync] notification failed: ${sanitizeLvUserError(error)}`),
        );

    const subscribeExamPlans = (cb: () => void): (() => void) => {
        const handler = () => cb();
        (plugin.eventBus as any).on(LV_EVENTS.storesChanged, handler);
        return () => (plugin.eventBus as any).off(LV_EVENTS.storesChanged, handler);
    };

    const saveExamPlan = (plan: ExamPlan): Promise<ExamPlansData> =>
        persistExamPlansAndNotify((plans) => {
            const i = plans.plans.findIndex((x) => x.id === plan.id);
            if (i >= 0) plans.plans[i] = plan;
            else plans.plans.push(plan);
        });

    const deleteExamPlan = (id: string): Promise<ExamPlansData> =>
        persistExamPlansAndNotify((plans) => {
            plans.plans = plans.plans.filter((plan) => plan.id !== id);
        });

    const mutateInbox = async (mutate: (next: InboxData) => number | boolean | void): Promise<void> => {
        if (!plugin.tier2Ready) {
            await plugin.ensureTier2Loaded();
        }
        const previous = cloneStore(plugin.persistedInboxSnapshot ?? normalizeInbox(cloneStore(plugin.inbox)));
        const changed = mutate(plugin.inbox);
        if (changed === false || changed === 0) return;
        const version = ++plugin.inboxMutationVersion;
        plugin.notifyInboxChanged();
        const next = cloneStore(plugin.inbox);
        void plugin.storageCoordinator.save(INBOX_DATA, next).then(() => {
            plugin.persistedInboxSnapshot = cloneStore(next);
        }).catch(() => {
            if (version === plugin.inboxMutationVersion) {
                plugin.inbox = previous;
                plugin.notifyInboxChanged();
            }
            plugin.showStorageFail();
        });
    };

    const loadInboxSources = async (blockIDs: string[]): Promise<InboxSourceEntry[]> => {
        if (blockIDs.length === 0) return [];
        // 单块 ≤64 且带显式 LIMIT，避免批量来源读取被内核默认 64 行截断。
        const uniqueIDs = [...new Set(blockIDs.map((id) => String(id ?? "")).filter(Boolean))];
        const rows: any[] = [];
        for (let offset = 0; offset < uniqueIDs.length; offset += SQL_QUERY_CHUNK_SIZE) {
            const chunk = uniqueIDs.slice(offset, offset + SQL_QUERY_CHUNK_SIZE);
            const ids = chunk.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");
            const part = await sqlQuery(`SELECT id, type, content, root_id FROM blocks WHERE id IN (${ids}) LIMIT ${chunk.length}`);
            if (Array.isArray(part)) rows.push(...part);
        }
        const byID = new Map(rows.map((r: any) => [String(r.id), {
            type: String(r.type ?? ""),
            content: String(r.content ?? "").trim(),
            rootID: String(r.root_id ?? ""),
        }]));
        for (const [id, item] of byID) {
            if (item.type === "d") item.content = (await exportMdContent(id)).content;
        }
        return blockIDs.flatMap((id) => {
            const item = byID.get(id);
            if (!item?.content) return [];
            const label = item.content.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim().slice(0, 40) || id.slice(0, 8);
            return [{ label, content: item.content, docId: item.rootID || undefined, inboxId: id }];
        });
    };

    const completeInboxCards = (blockIDs: string[]): void => {
        const unique = [...new Set(blockIDs.filter(Boolean))];
        if (unique.length === 0) return;
        void mutateInbox((inbox) => {
            let changed = 0;
            for (const id of unique) if (removeInboxItem(inbox, id)) changed++;
            return changed;
        });
        for (const id of unique) {
            void transitionContentState(id, "candidate", "收件箱入选")
                .then(() => transitionContentState(id, "reviewed", "向导逐张确认"))
                .then(() => transitionContentState(id, "stocked", "制卡入库"))
                .catch(() => { /* 生命周期旁路失败由持久化错误提示承接 */ });
        }
    };

    const rawLearningGoalsQueue = createSnapshotMutationQueue<LearningGoalsData>(
        () => plugin.learningGoals,
        (current) => ({
            version: 1,
            goals: current.goals.map((goal) => ({
                ...goal,
                materialBlockIDs: [...goal.materialBlockIDs],
                criteriaHistory: goal.criteriaHistory?.map((item) => ({ ...item })),
            })),
        }),
        (next) => plugin.storageCoordinator.save(LEARNING_GOALS_DATA, next),
        (next) => {
            plugin.learningGoals = next;
        },
    );

    const mutateLearningGoals = async (mutate: (next: LearningGoalsData) => void): Promise<LearningGoalsData> => {
        if (!plugin.tier2Ready) {
            await plugin.ensureTier2Loaded();
        }
        return rawLearningGoalsQueue(mutate);
    };

    const saveLearningGoal = (goal: LearningGoal): Promise<LearningGoalsData> =>
        mutateLearningGoals((next) => {
            const g: LearningGoal = {
                ...goal,
                updatedAt: Date.now(),
                materialBlockIDs: [...goal.materialBlockIDs],
                criteriaHistory: goal.criteriaHistory?.map((item) => ({ ...item })),
            };
            if (!g.id) g.id = `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const i = next.goals.findIndex((x) => x.id === g.id);
            if (i >= 0) next.goals[i] = g;
            else next.goals.push(g);
        });

    const removeLearningGoal = (id: string): Promise<LearningGoalsData> =>
        mutateLearningGoals((next) => {
            next.goals = next.goals.filter((goal) => goal.id !== id);
        });

    const returnToEntryPoint = (returnPoint: string): void => {
        const target = parseReturnPoint(returnPoint);
        if (target.type === "doc") {
            plugin.openSiYuanTarget(target.docId);
        } else if (target.type === "hub") {
            plugin.openTabOf(TAB_DASHBOARD, { tab: target.tab });
        }
    };

    // ---- WO-09 渐进阅读：队列/断点读写与「确认后转标准卡」闭环 ----
    const progressiveStore = getProgressiveReadingStore(plugin);
    const progressiveListeners = (): Set<() => void> => {
        let set = progressiveListenerCache.get(plugin);
        if (!set) {
            set = new Set<() => void>();
            progressiveListenerCache.set(plugin, set);
        }
        return set;
    };

    const getProgressiveQueue = (): ProgressiveQueueData => progressiveStore.queue();

    const subscribeProgressiveQueue = (cb: () => void): (() => void) => {
        const listeners = progressiveListeners();
        listeners.add(cb);
        return () => {
            listeners.delete(cb);
        };
    };

    const mutateProgressiveQueue = (
        mutate: (next: ProgressiveQueueData) => number | boolean | void,
    ): ProgressiveQueueData => progressiveStore.mutateQueueSync(mutate);

    const getReadingPosition = (docId: string): ReadingPosition | null =>
        progressiveStore.ready() ? progressiveStore.readPosition(docId) : null;

    const saveReadingPosition = (input: ReadingPositionInput): ReadingPosition | null =>
        progressiveStore.ready() ? progressiveStore.savePosition(input) : null;

    /**
     * 确认后的粗摘录 → 标准 V2 卡：promoteProgressiveExtract 产出契约 →
     * createCardsExternalAtomicCard 走既有幂等入库管线（含入组/来源回写）→
     * markProgressivePromoted 回写卡片 ID 并退出队列。任一步失败都不改队列状态。
     */
    const promoteProgressive = async (id: string): Promise<{ ok: boolean; message?: string; blockID?: string }> => {
        if (!plugin.tier2Ready) {
            try {
                await plugin.ensureTier2Loaded();
            } catch {
                /* 继续用已就绪的内存快照 */
            }
        }
        if (!progressiveStore.ready()) {
            try {
                await progressiveStore.ensureLoaded();
            } catch {
                /* ensureLoaded 内部已兜底 */
            }
        }
        if (!progressiveStore.ready()) {
            return { ok: false, message: "渐进阅读数据尚未加载完成，请稍后重试" };
        }
        const extract = findProgressiveExtract(progressiveStore.queue(), id);
        if (!extract) return { ok: false, message: "队列条目不存在" };
        if (extract.status !== "confirmed") return { ok: false, message: "请先点「确认可转卡」，再转入复习" };

        const plan = promoteProgressiveExtract(extract, { confirmedByUser: true });
        if (!plan.ok) return { ok: false, message: (plan as { message: string }).message };

        // 结构门禁：粗摘录必须已经是可复习的卡（挖空/问答），否则先精炼，绝不把散文塞进 FSRS
        const gate = validateCardEntry({
            blockID: "progressive-draft",
            markdown: plan.plan.markdown,
            attrs: plan.plan.attrs,
        });
        if (!gate.ok) {
            return { ok: false, message: "这条摘录还不能复习：请先精炼成问答或挖空（例如把答案用 ==答案== 标出），再转标准卡。" };
        }

        try {
            const { createCardsExternalAtomicCard } = await import("@/bootstrap/ecosystem-setup");
            const receipt = await createCardsExternalAtomicCard(plugin, {
                content: plan.plan.markdown,
                ...(extract.sourceBlockId ? { sourceBlockId: extract.sourceBlockId } : {}),
                ...(extract.sourceDocId ? { sourceDocId: extract.sourceDocId } : {}),
                ...(extract.sourceTitle ? { sourceTitle: extract.sourceTitle } : {}),
                // requestId 与队列条目绑定：重复点击由入库台账天然幂等
                requestId: `progressive:${extract.id}`,
                cardAttrs: plan.plan.attrs,
            });
            if (!receipt.ok) return { ok: false, message: receipt.message || "转卡失败" };
            progressiveStore.mutateQueueSync((queue) => markProgressivePromoted(queue, id, receipt.data.blockID));
            return { ok: true, blockID: receipt.data.blockID };
        } catch (error) {
            return { ok: false, message: sanitizeLvUserError(error) };
        }
    };

    const delegates: HostDelegates = {
        contentLifecyclesMutations,
        transitionContentState,
        subscribeExamPlans,
        saveExamPlan,
        deleteExamPlan,
        mutateInbox,
        loadInboxSources,
        completeInboxCards,
        saveLearningGoal,
        removeLearningGoal,
        returnToEntryPoint,
        mutateProgressiveQueue,
        getProgressiveQueue,
        subscribeProgressiveQueue,
        getReadingPosition,
        saveReadingPosition,
        promoteProgressiveExtract: promoteProgressive,
    };

    delegateCache.set(plugin, delegates);
    return delegates;
}
