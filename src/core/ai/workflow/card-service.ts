import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * AI 服务与任务管线中枢（AICardService）
 * 集中管理 AI 作业状态机、批次持久化、熔断守卫、月度预算、来源禁用名单及候选卡片原子提交。
 * 纯逻辑与领域编排封装，彻底剥离原 index.ts 内联逻辑。
 */

import { lvLog } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import { attachCardSourceBacklink } from "../../block-attributes";
import { fnv1a } from "./provenance";
import { localDate } from "../../revlog";
import { estimateTokens, parseCards, parseOfflineDraftCards } from "../transport/parse";
import { AICanceledError, isAICanceled } from "../transport/errors";
import { classifyAiFailure, shouldStopAfterAiFailure, type AiFailureClass } from "../generation/degradation";
import {
    killSwitchBlock,
    normalizeKillSwitch,
    type AIKillSwitchData,
} from "../governance/kill-switch";
import {
    addDenyRule,
    isDenied,
    normalizeDenyList,
    type DenyListData,
} from "../governance/source-deny";
import {
    budgetState,
    recordEntry,
    normalizeCostLedger,
    emptyCostLedger,
    type CostLedgerData,
} from "../governance/cost-ledger";
import {
    MODEL_PRICE_SNAPSHOT,
    estimateCallCostUsd,
} from "../governance/model-registry";
import {
    createJob,
    transitionJob,
    pruneJobs,
    normalizeAIJobs,
    type AIJobsData,
    type AIJob,
} from "./jobs";
import { linkBatchToCards, normalizeAIBatches, type AIBatchesData } from "./batches";
import { serializeQaCard } from "../../flashcard-quality";
import { loadHubServices, loadAiChat } from "@/bootstrap/chunk-loaders";
import {
    findUnfinishedAIJob,
    prepareReviewableJob,
    getRecoverableJobSummaries,
    cancelAllActiveJobs,
} from "./job-recovery";
import { addRiffCards, enrollCardsDualTrack, invalidateDueCache } from "@/api/due-shared";
import type { FlashcardV2State } from "@/api/v2-contract";
import { createDocWithMd, appendBlock, setBlockAttrs, sqlQuery } from "@/api/siyuan";
import { cardsCreatedEvent, LV_EVENTS } from "@/libs/events";
import { notifyBatchCardCreation } from "@/libs/notice";
import {
    AI_BATCHES_DATA,
    AI_JOBS_DATA,
    AI_COST_LEDGER_DATA,
    AI_DENY_LIST_DATA,
    AI_KILL_SWITCH_DATA,
} from "@/bootstrap/storage-keys";
import { hasSiyuanAiApiKey, type LvCardsSettings } from "../../settings";
import { cardsAiCallConfig, resolveCardsAiEligibility, type CardsAiEligibility } from "../governance/route";
import { checkAiEgressAllowed } from "../governance/egress-guard";
import { CARDS_SECRET_SLOTS, readCardsSecretSlot, resolveSecretPresence } from "../../secrets";
import { parseRoutedCards, ROUTED_CARDS_INSTRUCTION, type RoutedCardDraft } from "./card-type-router";
import {
    createChunkJob,
    chunkJobProgress,
    planDocumentChunks,
    resumeChunkJob,
    runChunkJob,
    type ChunkJob,
    type ChunkJobStore,
    type ChunkProgress,
} from "./doc-chunking";

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

const todayDate = () => localDate(Date.now());

/**
 * SK4：密钥表不可读且只有持久化 `*Configured` 声明时，槽位里没有可用的 Key。
 * 这时拿空 Key 发请求只会得到网关/鉴权错误（常被误读成网络失败）；先引导到设置。
 */
function assertRemoteKeyReadable(
    settings: LvCardsSettings,
    presence: { value: string; via: string },
    eligibility: { local: boolean; autoFallback?: boolean },
    i18n: Record<string, any>,
): void {
    // 自动回退思源内置 AI 时不走 custom 直连，不能拿 custom 缺 Key 拦下内置通道。
    if (settings.aiMode !== "custom" || eligibility.local || eligibility.autoFallback) return;
    if (presence.value || presence.via !== "flag") return;
    const e = (i18n as any).aiElig ?? {};
    const reason = e["key-unreadable"] ?? e["not-configured"] ?? "AI 密钥当前不可读。";
    const alt = e.alt?.["key-unreadable"] ?? e.alt?.["not-configured"] ?? "请到设置 → AI 重新保存密钥，或改用内置 AI。";
    throw new Error(`${reason} ${alt}`);
}

export interface AICardServiceOptions {
    getSettings: () => LvCardsSettings;
    getI18n: () => Record<string, any>;
    getKillSwitch: () => AIKillSwitchData;
    setKillSwitch: (val: AIKillSwitchData) => void;
    getCostLedger: () => CostLedgerData;
    setCostLedger: (val: CostLedgerData) => void;
    getAIDenyList: () => DenyListData;
    setAIDenyList: (val: DenyListData) => void;
    getAIBatches: () => AIBatchesData;
    setAIBatches: (val: AIBatchesData) => void;
    getAIJobs: () => AIJobsData;
    setAIJobs: (val: AIJobsData) => void;
    saveSlot: (key: string, data: unknown) => Promise<void>;
    saveSlotOnce: (key: string, operationId: string, data: unknown) => Promise<void>;
    showNotice: (msg: string, timeout?: number, icon?: "info" | "error") => void;
    withDocLock: <T>(docId: string, action: () => Promise<T>) => Promise<T>;
    targetNotebook: () => Promise<{ id: string; name: string } | null>;
    rememberSourceFingerprint: (blockID: string, docID?: string, md?: string) => Promise<void>;
    getSecret?: (name: string) => string;
    getV2State?: () => FlashcardV2State | null;
    eventBus?: any;
    persistJobs?: (previous: AIJobsData) => Promise<void>;
    persistJobsOnce?: (operationId: string) => Promise<void>;
}

export class AICardService {
    private readonly options: AICardServiceOptions;

    private aiBatchesMutationVersion = 0;
    private costLedgerMutationVersion = 0;
    private aiDenyMutationVersion = 0;
    private aiJobsMutationVersion = 0;

    private persistedAIBatchesSnapshot: AIBatchesData | null = null;
    private persistedCostLedgerSnapshot: CostLedgerData | null = null;
    private persistedAIDenyListSnapshot: DenyListData | null = null;
    private persistedAIJobsSnapshot: AIJobsData | null = null;

    private killSwitchMutationQueue: Promise<void> = Promise.resolve();
    private aiCommitFlights = new Map<string, Promise<void>>();

    constructor(options: AICardServiceOptions) {
        this.options = options;
    }

    /** topic#136：与资格判定同口径的实时资格（含 custom 缺配置自动回退内置 AI） */
    private resolveEligibility(settings: LvCardsSettings, aiKeyPresence: { hasKey: boolean }): CardsAiEligibility {
        return resolveCardsAiEligibility(settings, {
            hasKey: aiKeyPresence.hasKey,
            hasSiyuanKey: hasSiyuanAiApiKey(),
        });
    }

    public aiProviderTargets(): string[] {
        const settings = this.options.getSettings();
        const presence = resolveSecretPresence(this.options, "aiKey", settings.aiKey, settings.aiKeyConfigured);
        const eligibility = this.resolveEligibility(settings, presence);
        const mode = eligibility.effectiveMode;
        const targets = [
            `provider:${mode}:${mode === "custom" ? settings.aiEndpoint : "siyuan"}`,
        ];
        // 自动回退时不把未生效的 custom 模型登记成目标；既有显式 siyuan/custom 口径保持不变。
        if (settings.aiModel && (mode === "custom" || !eligibility.autoFallback)) targets.push(`model:${settings.aiModel}`);
        return targets;
    }

    public isSourceDenied(kind: "doc" | "notebook", id: string): boolean {
        const denyList = this.options.getAIDenyList();
        return isDenied(denyList, kind === "doc" ? { docId: id } : { notebookId: id }).denied;
    }

    public async onDenySource(kind: "doc" | "notebook", id: string): Promise<void> {
        const denyList = this.options.getAIDenyList();
        const previous = normalizeDenyList(cloneStore(denyList));
        const next = addDenyRule(denyList, kind, id, Date.now());
        const version = ++this.aiDenyMutationVersion;
        this.options.setAIDenyList(next);

        try {
            await this.options.saveSlot(AI_DENY_LIST_DATA, next);
            this.persistedAIDenyListSnapshot = cloneStore(next);
            lvLog("info", `[ai-deny] +${kind}:${id}`);
            const i18n = this.options.getI18n();
            this.options.showNotice((i18n as any).aiWizard?.deniedToast ?? tx(i18n, "c1254_cards_0250", "已加入禁止外发名单"), 3000, "info");
        } catch {
            if (version === this.aiDenyMutationVersion) {
                this.options.setAIDenyList(cloneStore(this.persistedAIDenyListSnapshot ?? previous));
            }
            this.options.showNotice(this.options.getI18n().storageWriteFail ?? tx(this.options.getI18n(), "c1254_cards_0251", "写入失败"), 6000, "error");
        }
    }

    public async clearCostLedger(): Promise<void> {
        const costLedger = this.options.getCostLedger();
        const previous = cloneStore(this.persistedCostLedgerSnapshot ?? costLedger);
        const next = emptyCostLedger();
        const version = ++this.costLedgerMutationVersion;
        this.options.setCostLedger(next);

        try {
            await this.options.saveSlot(AI_COST_LEDGER_DATA, next);
            if (version === this.costLedgerMutationVersion) {
                this.persistedCostLedgerSnapshot = next;
            }
            const i18n = this.options.getI18n();
            this.options.showNotice(i18n.settingsSaved, 2000, "info");
        } catch (e) {
            if (version === this.costLedgerMutationVersion) {
                this.options.setCostLedger(cloneStore(this.persistedCostLedgerSnapshot ?? previous));
            }
            throw e;
        }
    }

    public async cancelPendingAiJobs(): Promise<number> {
        const aiJobs = this.options.getAIJobs();
        const result = cancelAllActiveJobs(aiJobs.jobs);
        if (result.modified) {
            aiJobs.jobs = result.jobs;
            const version = this.aiJobsMutationVersion;
            const next = cloneStore(aiJobs);
            void this.options.saveSlot(AI_JOBS_DATA, next).then(() => {
                this.persistedAIJobsSnapshot = cloneStore(next);
            }).catch(() => {
                if (version === this.aiJobsMutationVersion && this.persistedAIJobsSnapshot) {
                    this.options.setAIJobs(cloneStore(this.persistedAIJobsSnapshot));
                }
            });
        }
        return result.canceledCount;
    }

    public async mutateKillSwitch(mutate: (next: AIKillSwitchData) => void): Promise<AIKillSwitchData> {
        const operation = this.killSwitchMutationQueue.then(async () => {
            const previous = cloneStore(this.options.getKillSwitch());
            const next = normalizeKillSwitch(cloneStore(this.options.getKillSwitch()));
            mutate(next);
            try {
                await this.options.saveSlot(AI_KILL_SWITCH_DATA, next);
                this.options.setKillSwitch(next);
                return this.options.getKillSwitch();
            } catch (error) {
                this.options.setKillSwitch(previous);
                throw error;
            }
        });
        this.killSwitchMutationQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }

    public upsertAIJob(job: AIJob): void {
        const aiJobs = this.options.getAIJobs();
        this.aiJobsMutationVersion += 1;
        aiJobs.jobs = pruneJobs([...aiJobs.jobs.filter(existing => existing.id !== job.id), job]);
    }

    public async persistAIJobs(previous: AIJobsData): Promise<void> {
        if (this.options.persistJobs) {
            return this.options.persistJobs(previous);
        }
        const version = this.aiJobsMutationVersion;
        const next = cloneStore(this.options.getAIJobs());
        try {
            await this.options.saveSlot(AI_JOBS_DATA, next);
            this.persistedAIJobsSnapshot = cloneStore(next);
        } catch (error) {
            if (version === this.aiJobsMutationVersion) {
                this.options.setAIJobs(cloneStore(this.persistedAIJobsSnapshot ?? previous));
            }
            throw error;
        }
    }

    public async persistAIJobsOnce(operationId: string): Promise<void> {
        if (this.options.persistJobsOnce) {
            return this.options.persistJobsOnce(operationId);
        }
        const next = cloneStore(this.options.getAIJobs());
        const version = this.aiJobsMutationVersion;
        try {
            await this.options.saveSlotOnce(AI_JOBS_DATA, operationId, next);
            this.persistedAIJobsSnapshot = cloneStore(next);
        } catch (error) {
            if (version === this.aiJobsMutationVersion && this.persistedAIJobsSnapshot) {
                this.options.setAIJobs(cloneStore(this.persistedAIJobsSnapshot));
            }
            throw error;
        }
    }

    public getUnfinishedAIJob(): { id: string; done: number; total: number; failed: { index: number; q: string; error: string }[] } | null {
        return findUnfinishedAIJob(this.options.getAIJobs().jobs);
    }

    public async getReviewableAIJob(jobId: string) {
        const job = this.options.getAIJobs().jobs.find(item => item.id === jobId);
        if (!job) return null;
        const i18n = this.options.getI18n();
        const prepared = prepareReviewableJob(job, i18n.unknown ?? "未知来源");
        if (!prepared) return null;
        if (prepared.resumed) {
            this.upsertAIJob(prepared.job);
            await this.persistAIJobs(this.persistedAIJobsSnapshot ?? this.options.getAIJobs());
        }
        return prepared.view;
    }

    public getRecoverableAIJobs(): {
        id: string; status: string; pending: number; failed: number; created: number; source: string;
        canReview: boolean; needsWriteCheck: boolean; deckID: string;
    }[] {
        const i18n = this.options.getI18n();
        return getRecoverableJobSummaries(this.options.getAIJobs().jobs, i18n.unknown ?? "未知来源");
    }

    public async generate(
        source: string,
        cfg: {
            count: number;
            language: string;
            type: "qa" | "cloze";
            /**
             * WO-08：卡型路由。`auto` = 让模型按内容自动选 3.9 原生卡型并直出结构化草稿；
             * 缺省/`qa`/`cloze` 保持既有「问答/挖空」行为不变（旧宿主、旧测试零影响）。
             */
            route?: "auto" | "qa" | "cloze";
        },
        opts?: { signal?: AbortSignal; provenance?: { notebookIds?: string[]; docIds?: string[] } },
    ): Promise<{
        cards: { q: string; a: string; d?: number }[];
        jobId: string;
        gen?: { mode: "siyuan" | "custom"; modelId: string | null; templateHash: string };
        offlineDraft?: boolean;
        /** WO-08：仅 `route:"auto"` 时返回，供向导按卡型入库 */
        typedCards?: RoutedCardDraft[];
        /** WO-08：结构化解析被拒绝的条目（UI 明示，不静默丢弃） */
        typedRejected?: { index: number; reason: string }[];
        typedWarnings?: string[];
        /** SK4：本次请求用量（估算 token），向导展示 */
        usage?: { tokens: number; est: boolean };
    }> {
        const { checkEligibility, assembleGeneratePrompt, evaluateRefusal } = await loadHubServices();
        const settings = this.options.getSettings();
        const i18n = this.options.getI18n();
        const costLedger = this.options.getCostLedger();
        const denyList = this.options.getAIDenyList();
        const killSwitch = this.options.getKillSwitch();

        // 1. 月度 token 预算检查
        const budget = budgetState(costLedger, {
            enabled: settings.aiCostBudgetEnabled,
            monthlyTokenCap: settings.aiCostMonthlyCap,
        });

        // 2. 来源级禁止外发规则
        const prov = opts?.provenance;
        const denyHit = [
            ...(prov?.docIds ?? []).map(docId => ({ docId })),
            ...(prov?.notebookIds ?? []).map(notebookId => ({ notebookId })),
        ].map(p => isDenied(denyList, p)).some(v => v.denied);

        const aiKeyPresence = resolveSecretPresence(this.options, "aiKey", settings.aiKey, settings.aiKeyConfigured);
        const resolvedAiKey = aiKeyPresence.value;
        const resolvedFallbackKey = settings.aiFallbackKey || readCardsSecretSlot(this.options, CARDS_SECRET_SLOTS.aiFallbackKey);

        // 2.5 外发硬门禁：加密笔记本一律不外发（禁止外发名单上面已并入资格判定，避免提示文案两套）
        const egress = await checkAiEgressAllowed(
            { notebookIDs: prov?.notebookIds ?? [], docIDs: prov?.docIds ?? [], label: "AI 制卡来源" },
            { i18n, denyList: null },
        );
        if (!egress.ok) {
            throw new Error(egress.message);
        }

        // 3. 前置可用性检查：按 describeAiRoute() 真实去向判资格（3.9 多 Provider/本地端点免 Key）
        // topic#136：custom 缺配置但内置 AI 可用时按有效模式 siyuan 执行（不改写用户设置）。
        const eligibility = this.resolveEligibility(settings, aiKeyPresence);
        const effectiveMode = eligibility.effectiveMode;
        const effectiveModelId = effectiveMode === "custom" ? settings.aiModel : "";
        assertRemoteKeyReadable(settings, aiKeyPresence, eligibility, i18n);
        const budgetExceeded = budget.exceeded;
        const elig = checkEligibility({
            hasMaterial: source.trim().length > 0,
            aiConfigured: eligibility.configured,
            online: typeof navigator !== "undefined" ? navigator.onLine : undefined,
            sensitive: denyHit,
            costExceeded: budgetExceeded,
        });
        if (!elig.ok) {
            const e = (i18n as any).aiElig;
            const b = elig.block!;
            // custom 远端端点缺 Key：文案点名「自定义 AI 未配置 Key」并给出切换内置 AI 的出口；
            // 不静默改用户选择的 aiMode，也不发起任何外部请求。
            const messageKey = settings.aiMode === "custom" && eligibility.reason === "key-missing"
                ? "custom-key-missing"
                : b.reason;
            throw new Error(`${e[messageKey] ?? e[b.reason]} ${e.alt?.[messageKey] ?? e.alt?.[b.reason]}`);
        }

        // 4. 熔断前置
        const killReason = killSwitchBlock(killSwitch, [...this.aiProviderTargets(), "task:cards-generate"]);
        if (killReason) {
            const e = (i18n as any).aiKill;
            throw new Error(killReason === "consent-revoked" ? e.consentRevoked : e.targetDisabled);
        }

        // 5. 提示词流水线组装
        const assembled = assembleGeneratePrompt({
            task: "cards-generate",
            customTemplate: settings.aiPromptTemplate,
            defaultSystem: i18n.aiSystemPrompt,
            userTemplate: i18n.aiUserPrompt,
            source,
            cfg,
            typeClozeHint: i18n.aiTypeClozeHint,
            typeQaHint: i18n.aiTypeQaHint,
            guardClause: (i18n as any).aiInjectionGuard,
            untrustedLabel: (i18n as any).aiUntrustedLabel,
            modelId: effectiveModelId,
        });

        // WO-08：`route:"auto"` 时才追加卡型路由契约；旧路径的提示词逐字节不变。
        const routed = cfg.route === "auto";
        const system = routed ? `${assembled.system}\n${ROUTED_CARDS_INSTRUCTION}` : assembled.system;
        const user = assembled.user;
        lvLog("info", "[ai-pipeline] " + assembled.audit.modelId);
        if (assembled.needsBatching) {
            throw new Error(i18n.aiTooLong);
        }

        const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        let job = createJob(jobId, { type: effectiveMode, label: source.slice(0, 50), excerpt: source.slice(0, 200) }, cfg);
        job = transitionJob(job, { type: "GENERATE_START" }).job;

        const beforeJobStart = normalizeAIJobs(cloneStore(this.options.getAIJobs()));
        this.upsertAIJob(job);
        await this.persistAIJobs(beforeJobStart);

        let fallbackNotified = false;
        let offlineDraft = false;
        try {
            const aiChat = await loadAiChat();
            if (opts?.signal?.aborted) {
                throw new AICanceledError();
            }
            const raw = await aiChat(
                cardsAiCallConfig(settings, eligibility, {
                    apiKey: resolvedAiKey,
                    fallbackEndpoint: settings.aiFallbackEndpoint || undefined,
                    fallbackApiKey: resolvedFallbackKey || undefined,
                    fallbackModel: settings.aiFallbackModel || undefined,
                }),
                system,
                user,
                {
                    signal: opts?.signal,
                    // 第 5 级离线规则草稿：允许作为草稿返回，但必须显式标注来源，绝不冒充 AI 成功
                    allowOfflineDraft: true,
                    onOfflineDraft: () => { offlineDraft = true; },
                    onProvider: p => {
                        if (p === "fallback" && !fallbackNotified) {
                            fallbackNotified = true;
                            const deg = (i18n as any).aiDegrad;
                            this.options.showNotice(`${deg.usedFallback}（${deg.mayCost}）`, 3000, "info");
                        }
                    },
                },
            );

            let parsed: ReturnType<typeof parseCards>;
            let parseFailedDetail = "";
            let typedCards: RoutedCardDraft[] | undefined;
            let typedRejected: { index: number; reason: string }[] | undefined;
            let typedWarnings: string[] | undefined;
            if (offlineDraft) {
                // 离线规则草稿没有卡型信息：按问答草稿处理，绝不冒充「已路由」。
                parsed = parseOfflineDraftCards(raw).slice(0, cfg.count);
            } else if (routed) {
                const routedResult = parseRoutedCards(raw, { limit: cfg.count });
                typedCards = routedResult.cards;
                typedRejected = routedResult.rejected;
                typedWarnings = routedResult.warnings;
                if (typedCards.length > 0) {
                    // 兼容既有候选列表：结构化草稿同时给出等价问答视图（仅供预览/勾选）
                    parsed = typedCards.map(card => ({ q: card.question, a: card.answer })).slice(0, cfg.count);
                } else {
                    // 模型没按卡型契约输出：退回严格问答解析，避免整批「0 张」
                    try {
                        parsed = parseCards(raw).slice(0, cfg.count);
                    } catch {
                        parsed = [];
                        parseFailedDetail = raw.slice(0, 60);
                    }
                }
            } else {
                try {
                    parsed = parseCards(raw).slice(0, cfg.count);
                } catch {
                    parsed = [];
                    parseFailedDetail = raw.slice(0, 60);
                }
            }

            if (parsed.length === 0) {
                const refusal = evaluateRefusal({ "format-failure": parseFailedDetail || "empty" });
                const dict = (i18n as any).aiRefusal;
                const parts = [
                    dict?.kind?.[refusal.kind] ?? (i18n as any).aiWizard?.emptyResult ?? "AI returned no cards",
                    ...refusal.nextKeys.map(k => dict?.next?.[k.replace("aiRefusal.next.", "")]).filter(Boolean),
                ];
                if (typedRejected && typedRejected.length > 0) {
                    parts.push(typedRejected.slice(0, 2).map(item => item.reason).join("；"));
                }
                throw new Error(parts.join("；"));
            }

            if (offlineDraft) {
                this.options.showNotice(
                    (i18n as any).aiWizard?.offlineDraftNotice ?? tx(i18n, "c1254_cards_0252", "AI 通道不可用，已生成离线草稿（非 AI 生成），请逐条核对"),
                    5000,
                    "info",
                );
            }

            job = transitionJob(job, {
                type: "GENERATE_OK",
                candidates: parsed.map(c => ({ q: c.q, a: c.a, d: c.d, keep: true, status: "pending" as const })),
            }).job;

            const beforeJobReady = normalizeAIJobs(cloneStore(this.options.getAIJobs()));
            this.upsertAIJob(job);
            await this.persistAIJobs(beforeJobReady);

            // 批次元数据与用量账本记录
            const aiBatches = this.options.getAIBatches();
            const previousBatches = normalizeAIBatches(cloneStore(aiBatches));
            const batchesVersion = ++this.aiBatchesMutationVersion;
            const batchID = `ai-${Date.now().toString(36)}`;
            aiBatches.batches.push({
                id: batchID,
                date: todayDate(),
                deckID: "",
                blockIDs: [],
                tokens: estimateTokens(system) + estimateTokens(user) + estimateTokens(raw),
                pin: {
                    mode: effectiveMode,
                    modelId: assembled.audit.modelId,
                    templateHash: fnv1a(system),
                    sourceHash: fnv1a(source),
                    pinnedAt: Date.now(),
                },
            });

            if (aiBatches.batches.length > 200) {
                aiBatches.batches = aiBatches.batches.slice(-200);
            }

            // 批次 ↔ 作业绑定：落盘阶段据此把 deckID/blockIDs 回填（统计页 AI 质量面板依赖）
            job = { ...job, batchID };
            this.upsertAIJob(job);

            const batchesSnapshot = cloneStore(aiBatches);
            try {
                await this.options.saveSlot(AI_BATCHES_DATA, batchesSnapshot);
                if (batchesVersion === this.aiBatchesMutationVersion) {
                    this.persistedAIBatchesSnapshot = cloneStore(batchesSnapshot);
                }
            } catch {
                if (batchesVersion === this.aiBatchesMutationVersion) {
                    this.options.setAIBatches(cloneStore(this.persistedAIBatchesSnapshot ?? previousBatches));
                }
                this.options.showNotice(i18n.storageWriteFail, 6000, "error");
            }
            await this.persistAIJobsOnce(`${job.id}:batch:${batchID}`).catch(() => {
                // 批次绑定写失败只影响统计回填，不能连累本次生成结果
            });

            // 用量入账
            const tokensIn = estimateTokens(system) + estimateTokens(user);
            const tokensOut = estimateTokens(raw);
            const currentCostLedger = this.options.getCostLedger();
            const previousCostLedger = normalizeCostLedger(cloneStore(currentCostLedger));
            const costVersion = ++this.costLedgerMutationVersion;
            const nextCostLedger = recordEntry(currentCostLedger, {
                at: Date.now(),
                task: "cards-generate",
                mode: effectiveMode,
                modelId: assembled.audit.modelId,
                tokens: tokensIn + tokensOut,
                est: true,
                costUsd: assembled.audit.modelId
                    ? estimateCallCostUsd(assembled.audit.modelId, tokensIn, tokensOut)
                    : null,
                algorithm: "chars/4",
                priceVersion: MODEL_PRICE_SNAPSHOT,
            });

            this.options.setCostLedger(nextCostLedger);
            const costSnapshot = cloneStore(nextCostLedger);
            try {
                await this.options.saveSlot(AI_COST_LEDGER_DATA, costSnapshot);
                if (costVersion === this.costLedgerMutationVersion) {
                    this.persistedCostLedgerSnapshot = cloneStore(costSnapshot);
                }
            } catch {
                if (costVersion === this.costLedgerMutationVersion) {
                    this.options.setCostLedger(cloneStore(this.persistedCostLedgerSnapshot ?? previousCostLedger));
                }
                this.options.showNotice(i18n.storageWriteFail, 6000, "error");
            }

            // 预算预警
            if (budgetState(nextCostLedger, { enabled: settings.aiCostBudgetEnabled, monthlyTokenCap: settings.aiCostMonthlyCap }).warn) {
                this.options.showNotice((i18n as any).aiCost?.warn ?? "AI cost budget warning", 3000, "info");
            }

            return {
                cards: parsed,
                jobId,
                gen: {
                    mode: effectiveMode,
                    modelId: assembled.audit.modelId,
                    templateHash: fnv1a(system),
                },
                offlineDraft,
                /** SK4：本次实际用量（估算，与账本同口径），供向导展示 */
                usage: { tokens: tokensIn + tokensOut, est: true },
                ...(routed ? { typedCards, typedRejected, typedWarnings } : {}),
            };
        } catch (e) {
            job = transitionJob(job, isAICanceled(e)
                ? { type: "CANCEL" }
                : { type: "GENERATE_FAIL", error: sanitizeLvUserError(e) }).job;
            this.upsertAIJob(job);
            const failedJobSnapshot = cloneStore(this.options.getAIJobs());
            const failedJobVersion = this.aiJobsMutationVersion;
            await this.options.saveSlot(AI_JOBS_DATA, failedJobSnapshot).then(() => {
                if (failedJobVersion === this.aiJobsMutationVersion) {
                    this.persistedAIJobsSnapshot = cloneStore(failedJobSnapshot);
                }
            }).catch(() => {});
            throw e;
        }
    }

    /**
     * WO-08 ②③④：复习陪练/坏卡改写的 AI 出口（**唯一**出口，杜绝 UI 绕过治理）。
     *
     * 与 `generate` 共用同一套门禁：来源禁止外发 + 加密本硬门 → 资格判定（本机端点免 Key）
     * → 熔断 → 月度预算；调用后再记用量账本。未配置/被禁/超预算一律抛明确原因，
     * 绝不返回假成功。本方法不写卡、不建作业、不改任何评分或排期。
     */
    public async coachChat(input: {
        task: "hint" | "feynman" | "error-cause" | "card-repair";
        system: string;
        user: string;
        provenance?: { notebookIds?: string[]; docIds?: string[]; blockIDs?: string[] };
        signal?: AbortSignal;
    }): Promise<{ text: string; modelId: string | null; task: string }> {
        const { checkEligibility } = await loadHubServices();
        const settings = this.options.getSettings();
        const i18n = this.options.getI18n();
        const costLedger = this.options.getCostLedger();
        const denyList = this.options.getAIDenyList();
        const killSwitch = this.options.getKillSwitch();

        const budget = budgetState(costLedger, {
            enabled: settings.aiCostBudgetEnabled,
            monthlyTokenCap: settings.aiCostMonthlyCap,
        });
        const prov = input.provenance;
        const denyHit = [
            ...(prov?.docIds ?? []).map(docId => ({ docId })),
            ...(prov?.notebookIds ?? []).map(notebookId => ({ notebookId })),
        ].map(item => isDenied(denyList, item)).some(result => result.denied);

        // 加密本/禁止外发硬门（与制卡同一实现，label 区分场景便于用户理解）
        const egress = await checkAiEgressAllowed(
            {
                notebookIDs: prov?.notebookIds ?? [],
                docIDs: prov?.docIds ?? [],
                blockIDs: prov?.blockIDs ?? [],
                label: "AI 复习陪练",
            },
            { i18n, denyList: null },
        );
        if (!egress.ok) throw new Error(egress.message);

        const aiKeyPresence = resolveSecretPresence(this.options, "aiKey", settings.aiKey, settings.aiKeyConfigured);
        const resolvedAiKey = aiKeyPresence.value;
        const resolvedFallbackKey = settings.aiFallbackKey || readCardsSecretSlot(this.options, CARDS_SECRET_SLOTS.aiFallbackKey);
        const eligibility = this.resolveEligibility(settings, aiKeyPresence);
        const effectiveMode = eligibility.effectiveMode;
        const effectiveModelId = effectiveMode === "custom" ? (settings.aiModel || null) : null;
        assertRemoteKeyReadable(settings, aiKeyPresence, eligibility, i18n);
        const elig = checkEligibility({
            hasMaterial: Boolean(String(input.system ?? "").trim() && String(input.user ?? "").trim()),
            aiConfigured: eligibility.configured,
            online: typeof navigator !== "undefined" ? navigator.onLine : undefined,
            sensitive: denyHit,
            costExceeded: budget.exceeded,
        });
        if (!elig.ok) {
            const e = (i18n as any).aiElig;
            const block = elig.block!;
            const messageKey = settings.aiMode === "custom" && eligibility.reason === "key-missing"
                ? "custom-key-missing"
                : block.reason;
            throw new Error(`${e[messageKey] ?? e[block.reason]} ${e.alt?.[messageKey] ?? e.alt?.[block.reason]}`);
        }
        const killReason = killSwitchBlock(killSwitch, [...this.aiProviderTargets(), `task:${input.task}`]);
        if (killReason) {
            const e = (i18n as any).aiKill;
            throw new Error(killReason === "consent-revoked" ? e.consentRevoked : e.targetDisabled);
        }

        const aiChat = await loadAiChat();
        if (input.signal?.aborted) throw new AICanceledError();
        const raw = await aiChat(
            cardsAiCallConfig(settings, eligibility, {
                apiKey: resolvedAiKey,
                fallbackEndpoint: settings.aiFallbackEndpoint || undefined,
                fallbackApiKey: resolvedFallbackKey || undefined,
                fallbackModel: settings.aiFallbackModel || undefined,
            }),
            input.system,
            input.user,
            { signal: input.signal, allowOfflineDraft: false },
        );
        const text = String(raw ?? "").trim();
        if (!text) {
            throw new Error((i18n as any).aiWizard?.emptyResult ?? "AI 没有返回内容");
        }
        // 用量入账（只记 token/模型/任务，不含材料明文）
        const modelId = effectiveModelId;
        await this.recordExternalUsage({
            task: `coach-${input.task}`,
            mode: effectiveMode,
            modelId,
            tokensIn: estimateTokens(input.system) + estimateTokens(input.user),
            tokensOut: estimateTokens(text),
        }).catch(() => {
            // 记账失败不影响本次会话结果（下次会继续累计）
        });
        return { text, modelId, task: input.task };
    }

    /**
     * WO-08 ①：长文档分块生成（按标题切块 → 逐块请求 → 进度 → 失败续跑 → 不重复建卡）。
     *
     * - 每块一次真实请求，块数与单块长度都有上限（`planDocumentChunks`）；
     * - 已完成块的产出随作业落盘，续跑不重发；失败块单独重试；
     * - 作业表（`ChunkJob`）由调用方注入存储（向导用 localStorage），本方法不碰 localStorage；
     * - 返回的 `chunkJob` 可直接交给 `native-commit` 的 `onlyKeys`/`skipKeys` 做幂等入库。
     */
    public async generateChunked(
        source: string,
        cfg: { count: number; language: string; type: "qa" | "cloze"; route?: "auto" | "qa" | "cloze" },
        opts: {
            signal?: AbortSignal;
            provenance?: { notebookIds?: string[]; docIds?: string[] };
            chunk?: {
                maxCharsPerChunk?: number;
                maxChunks?: number;
                minCharsPerChunk?: number;
                store?: ChunkJobStore;
                /** false=忽略上次未完成的作业，重新规划（默认续跑） */
                resume?: boolean;
                onProgress?: (progress: ChunkProgress, job: ChunkJob) => void;
            };
        } = {},
    ): Promise<{
        cards: { q: string; a: string; d?: number }[];
        typedCards: RoutedCardDraft[];
        jobId: string;
        chunkJob: ChunkJob;
        progress: ChunkProgress;
        stopped: "finished" | "max-requests" | "aborted" | "failed";
        warnings: string[];
        /** SK4：终止失败类别（额度耗尽/认证/隐私等）；调用方据此展示动作，且不得再自动请求 */
        failure?: { cls: AiFailureClass; detail: string };
        /** SK4：本批成功块累计用量（估算 token） */
        usage?: { tokens: number; est: boolean };
    }> {
        const i18n = this.options.getI18n();
        const plan = planDocumentChunks(source, opts.chunk ?? {});
        if (plan.chunks.length === 0) {
            throw new Error(i18n.aiTooLong);
        }
        const store = opts.chunk?.store;
        const fingerprint = `doc:${fnv1a(source)}`;
        let job: ChunkJob | null = null;
        if (store && opts.chunk?.resume !== false) {
            const saved = store.load();
            // 只续跑「同一份材料 + 同一套分块」的作业，避免拿旧作业套新内容
            if (saved && saved.sourceLabel === fingerprint && saved.chunks.length === plan.chunks.length) {
                job = resumeChunkJob(saved).job;
            }
        }
        if (!job) {
            job = createChunkJob(plan, {
                jobId: `chunk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                sourceLabel: fingerprint,
            });
        }
        store?.save(job);

        // 每块要几张：总张数按块数摊平，避免「长文档 × 每块全量」把预算/账本打爆
        const perChunk = Math.max(1, Math.ceil(cfg.count / Math.max(1, Math.min(plan.chunks.length, job.chunks.length))));
        const maxRequests = Math.max(1, Math.ceil(cfg.count / perChunk));

        // 已完成的块先回填（续跑不重发）；typed 草稿与普通问答卡共用一套内容键去重
        const collected: RoutedCardDraft[] = [];
        const plain: { key: string; q: string; a: string }[] = [];
        const seen = new Set<string>();
        const ingest = (outputs: unknown[] | undefined) => {
            for (const raw of outputs ?? []) {
                const item = raw as any;
                if (!item || typeof item !== "object" || typeof item.key !== "string" || seen.has(item.key)) continue;
                if (item.__plain === true) {
                    plain.push({ key: item.key, q: String(item.q ?? ""), a: String(item.a ?? "") });
                } else if (Array.isArray(item.blocks)) {
                    collected.push(item as RoutedCardDraft);
                } else {
                    continue;
                }
                seen.add(item.key);
            }
        };
        for (const chunk of job.chunks) {
            if (chunk.status === "done") ingest(chunk.outputs);
        }

        const warnings = [...plan.warnings];
        let lastJobId = "";
        let failure: { cls: AiFailureClass; detail: string } | undefined;
        let usageTokens = 0;
        const result = await runChunkJob(job, {
            signal: opts.signal,
            maxRequests,
            shouldStop: shouldStopAfterAiFailure,
            onProgress: (current, progress) => {
                store?.save(current);
                opts.chunk?.onProgress?.(progress, current);
            },
            generate: async (chunk) => {
                let res: Awaited<ReturnType<AICardService["generate"]>>;
                try {
                    res = await this.generate(chunk.text, { ...cfg, count: perChunk }, {
                        signal: opts.signal,
                        provenance: opts.provenance,
                    });
                } catch (e) {
                    // SK4：记录失败类别供界面呈现；终止类由 shouldStop 立刻停手。
                    failure = { cls: classifyAiFailure(e).cls, detail: e instanceof Error ? e.message : String(e ?? "") };
                    throw e;
                }
                usageTokens += res.usage?.tokens ?? 0;
                lastJobId = res.jobId;
                if (res.typedRejected && res.typedRejected.length > 0) {
                    warnings.push(`「${chunk.title || `第 ${chunk.index + 1} 块`}」有 ${res.typedRejected.length} 条被拒绝：${res.typedRejected.slice(0, 2).map(item => item.reason).join("；")}`);
                }
                if (res.typedWarnings && res.typedWarnings.length > 0) warnings.push(...res.typedWarnings);
                const outputs: unknown[] = [];
                const freshKeys: string[] = [];
                for (const draft of res.typedCards ?? []) {
                    if (seen.has(draft.key)) continue;
                    seen.add(draft.key);
                    collected.push(draft);
                    outputs.push(draft);
                    freshKeys.push(draft.key);
                }
                // 自动卡型时 res.cards 只是 typedCards 的预览投影：不能再按普通卡重复计一遍
                const plainSource = (res.typedCards && res.typedCards.length > 0) ? [] : res.cards;
                for (const card of plainSource) {
                    const key = `plain:${fnv1a(`${card.q}\u0001${card.a}`)}`;
                    if (seen.has(key)) continue;
                    const item = { __plain: true, key, q: card.q, a: card.a };
                    seen.add(key);
                    plain.push({ key, q: card.q, a: card.a });
                    outputs.push(item);
                    freshKeys.push(key);
                }
                // 去重后的键才是本块「真正新增」的卡（任务要求：不重复建卡）
                return { cardKeys: freshKeys, outputs };
            },
        });
        store?.save(result.job);
        // SK4：取消后绝不把部分结果交给调用方（否则可能被当作成功候选落卡）。
        if (result.stopped === "aborted" || opts.signal?.aborted) {
            throw new AICanceledError();
        }
        const cards = [
            ...collected.map(draft => ({ q: draft.question, a: draft.answer })),
            ...plain.map(item => ({ q: item.q, a: item.a })),
        ];
        return {
            cards,
            typedCards: collected,
            jobId: lastJobId,
            chunkJob: result.job,
            progress: chunkJobProgress(result.job),
            stopped: result.stopped,
            warnings,
            ...(failure ? { failure } : {}),
            ...(usageTokens > 0 ? { usage: { tokens: usageTokens, est: true } } : {}),
        };
    }

    public async createAICards(
        cards: { q: string; a: string; origIndex: number }[],
        deckID: string,
        deckName: string,
        jobId: string,
        sourceMeta?: { docId?: string; label?: string },
    ) {
        const operationID = jobId || `cards:${deckID}:${cards.map(card => card.origIndex).join(",")}`;
        const existing = this.aiCommitFlights.get(operationID);
        if (existing) return existing;
        const operation = this.createAICardsOnce(cards, deckID, deckName, jobId, sourceMeta);
        this.aiCommitFlights.set(operationID, operation);
        operation.finally(() => {
            if (this.aiCommitFlights.get(operationID) === operation) this.aiCommitFlights.delete(operationID);
        }).catch(() => {});
        return operation;
    }

    private async createAICardsOnce(
        cards: { q: string; a: string; origIndex: number }[],
        deckID: string,
        _deckName: string,
        jobId: string,
        sourceMeta?: { docId?: string; label?: string },
    ) {
        const i18n = this.options.getI18n();
        const { findAiCardGateIssues, buildAiCardMarker, buildAiCardBlockMarkdown } = await loadHubServices();
        const qualityIssues = findAiCardGateIssues(cards);
        if (qualityIssues.some(issues => issues.length > 0)) {
            throw new Error((i18n as any).aiWizard?.qualityBlocked ?? "质量门禁拦截");
        }
        try {
            for (const card of cards) serializeQaCard(card.q, card.a);
        } catch {
            throw new Error((i18n as any).aiWizard?.invalidDraft ?? "卡片格式错误");
        }

        const nb = await this.options.targetNotebook();
        if (!nb) {
            throw new Error(i18n.onboardingNoNotebook);
        }
        // 落盘目标门禁：加密笔记本不能作为 AI 制卡落点（3.9 加密本跨接口写入语义不稳定）
        const targetEgress = await checkAiEgressAllowed({ notebookIDs: [nb.id], label: "AI 制卡落点" }, { i18n });
        if (!targetEgress.ok) {
            throw new Error(targetEgress.message);
        }

        const aiJobs = this.options.getAIJobs();
        let job: AIJob | undefined = jobId ? aiJobs.jobs.find(j => j.id === jobId) : undefined;
        const date = todayDate();
        let docID = job?.targetDocID;
        if (!docID) {
            docID = (await createDocWithMd(nb.id, `/小驴闪卡/AI 制卡/${date}`, "")) ?? undefined;
            if (!docID) {
                throw new Error(i18n.quickCardFail);
            }
            await new Promise(r => setTimeout(r, 120));
        }

        if (job) {
            if (job.targetDocID !== docID) {
                job = { ...job, targetDocID: docID };
                this.upsertAIJob(job);
                await this.persistAIJobsOnce(`${job.id}:doc:${docID}`);
            }
            job = transitionJob(job, { type: "COMMIT_START", deckID }).job;
            this.upsertAIJob(job);
            await this.persistAIJobsOnce(`${job.id}:commit-start:${deckID}`);
        }

        const blockIDs: string[] = [];
        await this.options.withDocLock(docID, async () => {
            for (const card of cards) {
                const candidate = job?.candidates[card.origIndex];
                if (candidate?.status === "created" && candidate.blockID) {
                    blockIDs.push(candidate.blockID);
                    await this.options.rememberSourceFingerprint(candidate.blockID, docID);
                    continue;
                }

                const marker = buildAiCardMarker(job?.id, card.origIndex);
                let blockID = "";
                if (marker) {
                    try {
                        const escapedDoc = docID.replace(/'/g, "''");
                        const escapedMarker = marker.replace(/'/g, "''");
                        const rows = await sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND markdown LIKE '%${escapedMarker}%' LIMIT 1`);
                        blockID = String(rows[0]?.id ?? "");
                    } catch {}
                }

                let cardMarkdown = buildAiCardBlockMarkdown(card.q, card.a, marker);
                if (sourceMeta?.docId) {
                    cardMarkdown = attachCardSourceBacklink(cardMarkdown, sourceMeta.docId, sourceMeta.label || "原笔记");
                }

                if (!blockID) {
                    let ids = await appendBlock("markdown", cardMarkdown, docID);
                    blockID = ids[0] ?? "";
                    if (!blockID && job?.targetDocID) {
                        const recreatedDocID = (await createDocWithMd(nb.id, `/小驴闪卡/AI 制卡/${date}`, "")) ?? "";
                        if (recreatedDocID) {
                            docID = recreatedDocID;
                            job = { ...job, targetDocID: docID };
                            this.upsertAIJob(job);
                            await new Promise(r => setTimeout(r, 120));
                            ids = await appendBlock("markdown", cardMarkdown, docID);
                            blockID = ids[0] ?? "";
                        }
                    }
                }

                if (!blockID) throw new Error(i18n.quickCardFail);
                blockIDs.push(blockID);

                if (sourceMeta?.docId) {
                    void setBlockAttrs(blockID, {
                        "custom-lv-source-doc": sourceMeta.docId,
                    }).catch(() => {});
                }

                await new Promise(r => setTimeout(r, 60));
                await enrollCardsDualTrack({
                    v2State: this.options.getV2State?.() ?? null,
                    deckID,
                    blockIDs: [blockID],
                    legacyAddFn: addRiffCards,
                });
                // 传 undefined 让指纹记录直读内核实际落盘块内容，杜绝因超级块/反链规范化差异触发虚假篡改告警
                await this.options.rememberSourceFingerprint(blockID, docID);

                if (job) {
                    const r = transitionJob(job, { type: "CARD_CREATED", index: card.origIndex, blockID });
                    if (r.ok) {
                        job = r.job;
                        this.upsertAIJob(job);
                        await this.persistAIJobsOnce(`${job.id}:card:${card.origIndex}:${blockID}`);
                    }
                }
            }
        });

        if (job) {
            for (let idx = 0; idx < job.candidates.length; idx++) {
                if (job.candidates[idx].status === "pending") {
                    const r = transitionJob(job, { type: "CARD_SKIPPED", index: idx });
                    if (r.ok) { job = r.job; }
                }
            }
            this.upsertAIJob(job);
            await this.persistAIJobsOnce(`${job.id}:skipped`);
            const done = transitionJob(job, { type: "COMMIT_DONE" });
            if (done.ok) {
                job = done.job;
                this.upsertAIJob(job);
                await this.persistAIJobsOnce(`${job.id}:done`);
            }
        }

        invalidateDueCache();
        // 批次回填：生成期只记 token/pin，落盘后才有 deckID/blockIDs（统计页 AI 质量面板据此取数）
        await this.backfillAiBatch(job, deckID, blockIDs);
        try {
            if (this.options.eventBus) {
                this.options.eventBus.emit(LV_EVENTS.cardsCreated, cardsCreatedEvent({
                    deckID, count: blockIDs.length, blockIDs,
                }));
            }
        } catch {}

        notifyBatchCardCreation(i18n.deckAdded?.replace("${n}", String(blockIDs.length)) ?? `已将 ${blockIDs.length} 张卡片加入卡组`);
    }

    /**
     * 把本次落盘的 deckID/blockIDs 回填到生成期登记的批次（幂等；缺 batchID 的旧作业直接跳过）。
     * 失败只提示不回滚卡片：批次统计是可重建数据，制卡结果不能因统计写失败而丢。
     */
    private async backfillAiBatch(
        job: AIJob | undefined,
        deckID: string,
        blockIDs: string[],
    ): Promise<void> {
        const batchID = job?.batchID;
        if (!batchID || blockIDs.length === 0) return;
        const i18n = this.options.getI18n();
        const aiBatches = this.options.getAIBatches();
        const previous = normalizeAIBatches(cloneStore(aiBatches));
        const version = ++this.aiBatchesMutationVersion;
        if (!linkBatchToCards(aiBatches, batchID, deckID, blockIDs)) return;
        const snapshot = cloneStore(aiBatches);
        try {
            await this.options.saveSlot(AI_BATCHES_DATA, snapshot);
            if (version === this.aiBatchesMutationVersion) {
                this.persistedAIBatchesSnapshot = cloneStore(snapshot);
            }
        } catch {
            if (version === this.aiBatchesMutationVersion) {
                this.options.setAIBatches(cloneStore(this.persistedAIBatchesSnapshot ?? previous));
            }
            this.options.showNotice(i18n.storageWriteFail, 6000, "error");
        }
    }

    /**
     * 外部 AI 调用（属性拟题等不走 generate 的入口）的用量登记：只记 token/模型/任务，
     * 不含任何材料明文，供预算拦截与用量面板读取。
     */
    public async recordExternalUsage(input: {
        task: string;
        mode: string;
        modelId?: string | null;
        tokensIn: number;
        tokensOut: number;
    }): Promise<void> {
        const tokensIn = Math.max(0, Math.round(Number(input.tokensIn) || 0));
        const tokensOut = Math.max(0, Math.round(Number(input.tokensOut) || 0));
        if (tokensIn + tokensOut <= 0) return;
        const i18n = this.options.getI18n();
        const currentCostLedger = this.options.getCostLedger();
        const previousCostLedger = normalizeCostLedger(cloneStore(currentCostLedger));
        const costVersion = ++this.costLedgerMutationVersion;
        const modelId = input.modelId ? String(input.modelId) : null;
        const nextCostLedger = recordEntry(currentCostLedger, {
            at: Date.now(),
            task: input.task,
            mode: input.mode === "custom" ? "custom" : "siyuan",
            modelId,
            tokens: tokensIn + tokensOut,
            est: true,
            costUsd: modelId ? estimateCallCostUsd(modelId, tokensIn, tokensOut) : null,
            algorithm: "chars/4",
            priceVersion: MODEL_PRICE_SNAPSHOT,
        });
        this.options.setCostLedger(nextCostLedger);
        const costSnapshot = cloneStore(nextCostLedger);
        try {
            await this.options.saveSlot(AI_COST_LEDGER_DATA, costSnapshot);
            if (costVersion === this.costLedgerMutationVersion) {
                this.persistedCostLedgerSnapshot = cloneStore(costSnapshot);
            }
        } catch {
            if (costVersion === this.costLedgerMutationVersion) {
                this.options.setCostLedger(cloneStore(this.persistedCostLedgerSnapshot ?? previousCostLedger));
            }
            this.options.showNotice(i18n.storageWriteFail, 6000, "error");
        }
    }
}

export function createAICardService(options: AICardServiceOptions): AICardService {
    return new AICardService(options);
}
