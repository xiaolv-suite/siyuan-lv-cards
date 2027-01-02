<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
  import { safeCopyText } from "@/libs/core/lv-window-bus";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount } from "svelte";
    import { fade } from "svelte/transition";
    import { showMessage } from "@/libs/notice";
    import { type RiffDeck } from "@/api/riff";
    import { createReviewSetOrRiffDeck, fetchV2CardBlockIDs, listDecksDualTrack } from "@/api/v2-adapter";
    import * as dueSharedApi from "@/api/due-shared";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import { classifyAiFailure, failureActionFor, isAICanceled, type AiFailureAction, type AiFailureClass } from "@/api/ai";
    import { buildDeckOptionList, type DeckOrderMap, type DeckParentMap } from "@/core/deck-tree";
    import { lintAICards } from "@/core/ai-lint";
    import { checkAiEgressAllowed, resolveAiEgressHost } from "@/core/ai-egress-guard";
    import { maskSensitive, scanSensitive, type SensitiveHit } from "@/core/ai-sensitive";
    import { scoreBatch, type Scorecard } from "@/core/ai-quality-scorecard";
    import { proposeCardSplits, validateQaDraft } from "@/core/flashcard-quality";
    import { renderUnifiedCardFace } from "@/core/card-face";
    import { findAiCardGateIssues, inspectAiCandidates, selectImportableAiCandidates, type AiCardGateIssue } from "@/core/ai-card-gate";
    import { planReview, type ReviewPlan } from "@/core/ai-review-strategy";
    import { appendVersion, type CardProvenance, type ProvenanceVersion } from "@/core/ai-provenance";
    import { commitRoutedCards, describeCommitOutcome, type NativeCommitIO } from "@/core/ai/workflow/native-commit";
    import { routedTypeLabel, summarizeRoutedCards, type RoutedCardDraft } from "@/core/ai/workflow/card-type-router";
    import { createLocalChunkJobStore, type ChunkProgress } from "@/core/ai/workflow/doc-chunking";
    import { getMotionDuration } from "./kit/motion";
    import LvIcon from "./kit/LvIcon.svelte";
    import { extractDroppedBlockText } from "@/core/drag-drop";
    import { createLvAiProgressTracker, ensureLvAiThinkingReady, mountLvAiThinkingCard, type LvAiProgressTracker } from "@/libs/lv-notice-kit";

    /** BU-36 分层预算报告（宿主 assembleGeneratePrompt 纯函数产出） */
    interface BudgetPreview {
        budgetTokens: number;
        budgetSource: "model-registry" | "task-default";
        modelId: string | null;
        totalTokens: number;
        sourceTokens: number;
        needsBatching: boolean;
        layers: { key: string; tokens: number; originalTokens?: number; truncated?: boolean; dropped?: boolean }[];
    }
    import LvChip from "./kit/LvChip.svelte";
    import LvSteps from "./kit/LvSteps.svelte";
    import { getBridgeSafely, getCommonSnippetsSafely, type CommonSnippet } from "@/libs/ecosystem-bridge-kit";

    const hasCommonBridge = $derived(Boolean(getBridgeSafely("common")));
    let commonSnippets = $state<CommonSnippet[]>([]);
    let commonLoading = $state(false);

    async function loadCommonSnippets() {
        if (commonLoading) return;
        commonLoading = true;
        try {
            commonSnippets = await getCommonSnippetsSafely();
            if (commonSnippets.length === 0) {
                showMessage(tx("c1252_cards_0231", "小驴常用语中暂无可用收藏或最近素材"), 2000, "info");
            }
        } finally {
            commonLoading = false;
        }
    }

    let thinkingMountEl = $state<HTMLDivElement | null>(null);
    let aiThinkingReady = $state(false);

    function appendCommonSnippet(snip: CommonSnippet) {
        const title = snip.title || "常用语素材";
        addSource(title, snip.content);
        showMessage(tx("c1252_cards_0232", "已引入素材「${p1}」", { p1: title }), 2000, "info");
    }

    let { i18n, initialSource = "", initialSources = [], loadCurrentDoc, loadNotebookMaterial, loadNotebooks, generate, onCreate, onCreateTyped, onCardsCreated, onClose, closeLabel, embedded = false, aiConfigured, aiMode, aiEffectiveMode, aiAutoFallback = false, aiFallbackReason = "", aiKeyMissing = false, switchToSiyuanAi, openSettings, onImportComplete, getUnfinishedJob, openDocById, isSourceDenied, onDenySource, sensitiveTerms = "", modelTrustKnown, previewBudget, recoveryJob = null, getV2State, deckParentMap, deckOrderMap, describeRoute }: {
        i18n: any;
        getV2State?: () => FlashcardV2State | null;
        /** 卡组树父子映射；用于原生 select 的层级缩进。 */
        deckParentMap?: DeckParentMap;
        /** 卡组树同级排序；用于原生 select 的展示顺序。 */
        deckOrderMap?: DeckOrderMap;
        aiConfigured?: boolean;
        /** topic#108：当前 AI 模式（custom 缺 Key 时提供「切到内置 AI」出口） */
        aiMode?: "siyuan" | "custom";
        /** topic#136：有效模式（custom 缺配置自动回退内置 AI 时为 siyuan） */
        aiEffectiveMode?: "siyuan" | "custom";
        /** topic#136：是否由 custom 缺配置自动回退到思源内置 AI */
        aiAutoFallback?: boolean;
        aiFallbackReason?: "key-missing" | "endpoint-missing" | "";
        /** topic#108：custom 远端端点但没有 Key（由宿主按真实槽位派生） */
        aiKeyMissing?: boolean;
        /** topic#108：显式用户动作——切到内置 AI 并保存；返回是否成功 */
        switchToSiyuanAi?: () => Promise<boolean> | boolean;
        openSettings?: () => void;
        /** 预填材料（leech 改写联动） */
        initialSource?: string;
        /** 带有来源身份的预填材料（收件箱联动）；正文仍由用户在本次发送前核对 */
        initialSources?: { label: string; content: string; docId?: string; nbId?: string; inboxId?: string }[];
        /** 本次请求的真实去向（只读复用 describeAiRoute；不传则沿用静态端点说明） */
        describeRoute?: () => { label: string; leavesDevice?: boolean; blockedReason?: string };
        /** 调用方实现：构造 prompt → 调 AI → 解析卡片（ADR-7：返回 cards + jobId 供断点续传）；第三参为取消信号（AQ-14）+ 来源 provenance（BW-9 禁止外发判定）；gen 为生成环境快照（BU-15） */
        generate: (source: string, cfg: { count: number; language: string; type: "qa" | "cloze"; route?: "auto" }, opts?: { signal?: AbortSignal; provenance?: { notebookIds?: string[]; docIds?: string[] } }) => Promise<{
            cards: { q: string; a: string; d?: number }[];
            jobId: string;
            gen?: { mode: "siyuan" | "custom"; modelId: string | null; templateHash: string };
            offlineDraft?: boolean;
            /** WO-08：自动卡型路由结果（仅 route:"auto" 时返回） */
            typedCards?: RoutedCardDraft[];
            typedRejected?: { index: number; reason: string }[];
            typedWarnings?: string[];
            /** SK4：分块作业的终止失败（额度耗尽等）与本次用量 */
            failure?: { cls: AiFailureClass; detail: string };
            usage?: { tokens: number; est: boolean };
        }>;
        /**
         * WO-08：自动卡型入库通道（宿主可注入；不注入时向导用内置原生创建网关直建，
         * 目标文档固定落在「小驴闪卡/AI 制卡」下，不改用户原文）。
         */
        onCreateTyped?: (cards: RoutedCardDraft[], deckID: string, jobId: string) => Promise<{ created: number; skipped: number; failed: number } | void>;
        /** 自动卡型入库成功后的真实块 ID 回传（宿主据此挂统一 8 秒撤销回执；不传则不显示） */
        onCardsCreated?: (blockIDs: string[], deckID: string) => void;
        /** ADR-7：逐卡提交——卡片携带 origIndex 指向作业 candidates 原位（✕ 移除后仍正确），第五参为来源文档元数据 */
        onCreate: (cards: { q: string; a: string; origIndex: number }[], deckID: string, deckName: string, jobId: string, sourceMeta?: { docId?: string; label?: string }) => Promise<void>;
        onClose: () => void;
        closeLabel?: string;
        embedded?: boolean;
        /** 正式入库完成后才回传仍保留在来源清单中的收件箱材料 ID */
        onImportComplete?: (inboxIDs: string[]) => void;
        /** 载入当前打开文档（M2·FR6 输入源扩展；不可用时返回 null）；docId 供回源（T02） */
        loadCurrentDoc?: () => Promise<{ name: string; content: string; docId?: string } | null>;
        /** 载入笔记本范围材料（M2·FR6 扩展） */
        loadNotebookMaterial?: (nbId: string) => Promise<string>;
        /** 可选的已打开笔记本列表（用于笔记本范围材料入口） */
        loadNotebooks?: () => Promise<{ id: string; name: string }[]>;
        /** T02 来源清单：按文档 ID 回源跳转（可选——旧宿主不传则不显示回源按钮） */
        openDocById?: (docId: string) => void;
        /** BW-9：来源是否已登记禁止外发（可选——旧宿主不传则不做载入前拦截，generate 侧仍硬阻断） */
        isSourceDenied?: (kind: "doc" | "notebook", id: string) => boolean;
        /** BW-9：登记禁止外发规则（宿主落盘 + 提示；向导侧移除该来源条目） */
        onDenySource?: (kind: "doc" | "notebook", id: string) => void;
        /** BU-8：自定义敏感词（逗号分隔；空=只用内置模式） */
        sensitiveTerms?: string;
        /** BU-14：模型是否可信（登记 active 或内核网关）；不传=按未登记从严 */
        modelTrustKnown?: () => boolean;
        /** BU-36：上下文包分层预算预览（宿主纯函数，零网络；不传=不显示该区） */
        previewBudget?: (source: string, cfg: { count: number; language: string; type: "qa" | "cloze" }) => BudgetPreview | null;
        /** 未完成的 AI 导入（ADR-7 恢复入口）；null=无；failed=失败明细供导出 */
        getUnfinishedJob?: () => { id: string; done: number; total: number; failed: { index: number; q: string; error: string }[] } | null;
        recoveryJob?: { id: string; sourceLabel: string; candidates: { q: string; a: string; d?: number; origIndex: number }[] } | null;
    } = $props();
    const t = $derived(i18n);
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });
    // topic#108：只响应用户点击；切换后不改写 aiConfigured（内置 AI 是否真的可用仍由服务端资格判定）
    let switchedToSiyuanAi = $state(false);
    let switchingAiMode = $state(false);
    async function handleSwitchToSiyuanAi() {
        if (!switchToSiyuanAi || switchingAiMode) return;
        switchingAiMode = true;
        try {
            const ok = await switchToSiyuanAi();
            if (ok) {
                switchedToSiyuanAi = true;
                showMessage(tx("aiConfiguredSwitchedToSiyuan", "已切换到内置 AI 并保存"), 2400, "info");
            } else {
                showMessage(tx("aiSwitchFailed", "切换失败，请稍后重试"), 2400, "error");
            }
        } catch (e: any) {
            showMessage(tx("aiSwitchFailed", "切换失败，请稍后重试") + "：" + (sanitizeLvUserError(e)), 3000, "error");
        } finally {
            switchingAiMode = false;
        }
    }

    /** T02 来源清单（docs/13 §4）：分条记账——标签/字数/单条移除/文档来源可回源 */
    interface WizardSource {
        id: string;
        label: string;
        content: string;
        docId?: string;
        nbId?: string;
        inboxId?: string;
        /** 剪贴板/粘贴来源=未验证（BU-14 审阅计划因子） */
        unverified?: boolean;
    }
    // svelte-ignore state_referenced_locally -- embedded loads create a fresh component for each source request.
    let sourceSeq = initialSources.length;
    // svelte-ignore state_referenced_locally -- initial inbox provenance is seeded once per wizard instance.
    let sources = $state<WizardSource[]>(initialSources.map((src, i) => ({ ...src, id: `src-${i + 1}` })));
    // BW-9：来源被登记禁止外发后，审核页仍可能保留已生成候选；重生成时给出明确原因。
    let deniedSourceKind = $state<"doc" | "notebook" | null>(null);

    // CF-01: 编辑器块拖拽落入 AI 分析材料
    let isDraggingOver = $state(false);

    function onDragOver(e: DragEvent) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        isDraggingOver = true;
    }
    function onDragLeave() {
        isDraggingOver = false;
    }
    function onDrop(e: DragEvent) {
        e.preventDefault();
        isDraggingOver = false;
        const dropped = extractDroppedBlockText(e.dataTransfer);
        if (dropped && dropped.text) {
            source = source ? `${source}\n\n${dropped.text}` : dropped.text;
            showMessage(tx("c1252_cards_0233", "已成功从编辑器拖入分析材料"), 1800, "info");
        }
    }

    function addSource(label: string, content: string, docId?: string, nbId?: string): void {
        // BW-9：已登记禁止外发的来源在载入前拦截（generate 侧另有硬阻断兜底）
        if (docId && isSourceDenied?.("doc", docId)) {
            errorMsg = t.aiWizard.srcDenied;
            return;
        }
        if (nbId && isSourceDenied?.("notebook", nbId)) {
            errorMsg = t.aiWizard.srcDeniedNb;
            return;
        }
        deniedSourceKind = null;
        sources = [...sources, { id: `src-${++sourceSeq}`, label, content, docId, nbId }];
        source = source ? `${source}\n\n${content}` : content;
    }

    /** 移除来源条目：正文尽力删首次出现（用户已手动编辑则只移条目） */
    function removeSource(id: string): void {
        const entry = sources.find((s) => s.id === id);
        if (entry && source.includes(entry.content)) {
            const idx = source.indexOf(entry.content);
            source = (source.slice(0, idx) + source.slice(idx + entry.content.length)).replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
        }
        sources = sources.filter((s) => s.id !== id);
    }

    /** BW-9：登记禁止外发（宿主落盘）并移除该来源条目——本会话不再载入（addSource 有拦截） */
    function denySource(src: WizardSource) {
        if (src.docId) {
            deniedSourceKind = "doc";
            onDenySource?.("doc", src.docId);
        } else if (src.nbId) {
            deniedSourceKind = "notebook";
            onDenySource?.("notebook", src.nbId);
        }
        removeSource(src.id);
    }

    /** BW-9：本次发送的来源 provenance（载入清单去重；生成侧据此判 deny 规则） */
    function provenance(): { notebookIds: string[]; docIds: string[] } {
        const nb = [...new Set(sources.map(s => s.nbId).filter(Boolean))] as string[];
        const doc = [...new Set(sources.map(s => s.docId).filter(Boolean))] as string[];
        return { notebookIds: nb, docIds: doc };
    }

    /** ADR-7 恢复入口：打开时检查未完成导入 */
    let resume = $state<{ id: string; done: number; total: number; failed: { index: number; q: string; error: string }[] } | null>(null);

    let step = $state(1);
    // 初值语义：leech 改写预填只在打开时注入一次
    // svelte-ignore state_referenced_locally
    let source = $state(initialSource || initialSources.map(src => src.content).join("\n\n"));
    let count = $state(10);
    let language = $state("中文");
    let cardType = $state<"qa" | "cloze" | "auto">("qa");
    /** WO-08：自动卡型路由草稿（`route:"auto"` 时由宿主返回；空数组=普通问答/挖空流程） */
    let typedCards = $state<RoutedCardDraft[]>([]);
    let typedRejected = $state<{ index: number; reason: string }[]>([]);
    let typedWarnings = $state<string[]>([]);
    /** WO-08：长文档分块生成进度（仅分块路径有值；null=未走分块） */
    let chunkProgress = $state<ChunkProgress | null>(null);
    let chunkResumeNote = $state("");
    const typedSummary = $derived(summarizeRoutedCards(typedCards));
    const typedMode = $derived(typedCards.length > 0);
    /** 卡面预览模板：自动模式按问答卡面渲染（草稿内容随卡型变化，预览只作粗略核对） */
    const faceTemplate = $derived(cardType === "auto" ? "qa" : cardType);
    let decks: RiffDeck[] = $state([]);
    const deckOptions = $derived(buildDeckOptionList(decks, deckParentMap, deckOrderMap));
    let selected = $state("");
    let newName = $state("");

    type PromptFocus = "core" | "compare" | "cause" | "exam" | "practice";
    let promptFocus = $state<PromptFocus>("core");

    const FOCUS_OPTIONS = [
        { id: "core" as const, label: "🎯 核心概念与定义", desc: "围绕核心专有名词与精准定义设问，确保单空唯一指向性", instruction: "优先围绕材料中的核心概念、专有名词与精确定义提问，确保单空唯一指向性。" },
        { id: "compare" as const, label: "🔍 易错对比与辨析", desc: "重点针对容易混淆的概念、属性异同点设问，强化概念辨析", instruction: "重点针对材料中容易混淆的概念、容易混淆的属性进行对比设问，强化概念辨析。" },
        { id: "cause" as const, label: "🧩 原理机制与因果", desc: "重点考察底层原理、发生条件、因果逻辑与逐步演进过程", instruction: "重点考察知识点的底层原理、发生条件、因果逻辑与逐步演进过程。" },
        { id: "exam" as const, label: "💡 考试高频考点速记", desc: "以考试常考重点风格为主，题干明确紧凑，答案精炼，适合快速自测", instruction: "以考试高频出题风格为主，题干明确紧凑，答案精炼，适合快速自测。" },
        { id: "practice" as const, label: "📝 实战应用与案例分析", desc: "结合具体应用场景或案例分析提问，考察知识点在实际场景中的运用", instruction: "结合具体场景或应用案例设问，考察知识点在实际场景中的具体运用。" },
    ];

    const DEMO_PRESETS = [
        {
            label: "网络协议 (TCP握手)",
            text: `TCP 是面向连接的、可靠的传输层协议。
TCP 建立连接需要进行三次握手：
1. 客户端发送 SYN 报文（同步序列号 seq=x），进入 SYN_SENT 状态；
2. 服务端收到后回复 SYN + ACK 报文（seq=y, ack=x+1），进入 SYN_RCVD 状态；
3. 客户端收到后发送 ACK 报文（ack=y+1），双方进入 ESTABLISHED 状态。
三次握手的主要目的是确认双方的发送与接收能力均正常，并同步双方的初始序列号（ISN）。`,
        },
        {
            label: "记忆科学 (间隔记忆)",
            text: `现代间隔重复算法旨在科学预测记忆衰减并安排最优复习时机。
其核心基于记忆稳定性与可提取性模型：
1. 记忆稳定性：指在未复习状态下，记忆保留率从 100% 衰减至 90% 所经过的时间（天数）。
2. 可提取性：指某一时间点能成功回忆起知识点的概率，随时间推移按负幂函数衰减。
3. 评分级别：遗忘 (1), 困难 (2), 良好 (3), 简单 (4)。每次评分后根据当前难度与稳定性动态计算下一轮最佳复习间隔。`,
        },
    ];

    function fillDemoPreset(idx: number) {
        const item = DEMO_PRESETS[idx];
        if (item) {
            source = item.text;
            showMessage(tx("c1252_cards_0234", "已填入示例：「${p1}」", { p1: item.label }), 1800, "info");
        }
    }

    function cleanSourceText() {
        if (!source.trim()) return;
        source = source.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        showMessage(tx("c1252_cards_0235", "已规整多余换行与空格"), 1500, "info");
    }

    let candidateFilter = $state("");
    const visibleCandidates = $derived.by(() => {
        const q = candidateFilter.trim().toLowerCase();
        return candidates
            .map((c, candIndex) => ({ c, candIndex }))
            .filter(({ c }) => !q || c.q.toLowerCase().includes(q) || c.a.toLowerCase().includes(q));
    });

    /** T-P1-05（E-03/04/05）：候选不再一律全选——默认只勾选通过质量检查的高信心候选，并给清晰的三档开关。 */
    function setAllKeep(keep: boolean) {
        if (creating || regenBusy !== null) return;
        candidates = candidates.map(c => ({ ...c, keep }));
    }
    function selectHighConfidence() {
        if (creating || regenBusy !== null) return;
        candidates = candidates.map((c, i) => ({ ...c, keep: highConfidence[i] === true }));
    }

    /** T03 片二：审阅状态——已选(keep)≠已审(review)；入库只取 已选+已接受 */
    let candidates: { q: string; a: string; d?: number; keep: boolean; origIndex: number; review: "pending" | "accepted" | "verified" | "needsCheck"; edited?: boolean; typedKey?: string; typedType?: string }[] = $state([]);
    /** 本批候选是否来自第 5 级本地规则离线草稿（非 AI 生成），需在预览页显式标注 */
    let offlineDraftBatch = $state(false);
    let draftIssues = $derived(candidates.map(c => validateQaDraft(c.q, c.a)));
    let gateIssues: AiCardGateIssue[][] = $derived(inspectAiCandidates(candidates));
    let acceptedCount = $derived(selectImportableAiCandidates(candidates).length);
    const canImport = $derived(acceptedCount > 0 && (decks.some(d => d.id === selected) || !!newName.trim()));
    /** 编辑已接受卡 → 退回未审（修改后需重新核对，docs/13 §5；标记已编辑需重新接受，对齐 R54 规范） */
    function touchCandidate(i: number) {
        if (creating || regenBusy !== null) return;
        if (candidates[i]) {
            candidates[i] = { ...candidates[i], review: "pending", edited: true };
            candidates = [...candidates];
        }
    }
    function setReview(i: number, review: "accepted" | "verified" | "needsCheck" | "pending") {
        if (creating || regenBusy !== null) return;
        if (review === "accepted" && draftIssues[i]?.length) {
            errorMsg = t.aiWizard.invalidDraft;
            return;
        }
        if (review === "accepted" && gateIssues[i]?.length) {
            errorMsg = t.aiWizard.qualityBlocked;
            return;
        }
        if (review === "accepted") {
            recordUserVersion(i); // BU-15：接受即留痕用户当前文本（编辑后接受=用户版本）
        }
        candidates[i] = { ...candidates[i], review, edited: false };
        candidates = [...candidates];
    }
    function acceptAll() {
        if (creating || regenBusy !== null) return;
        const hasBlockedCard = candidates.some((c, i) => c.keep && gateIssues[i].length > 0);
        candidates = candidates.map((c, i) => (c.keep && c.review !== "verified" && draftIssues[i].length === 0 && gateIssues[i].length === 0 ? { ...c, review: "accepted", edited: false } : c));
        errorMsg = hasBlockedCard ? t.aiWizard.qualityBlocked : "";
    }
    /** AQ-16 预览 lint：随 candidates（含编辑）响应式重算（批内重复/过长/过短） */
    let lintWarnings: string[][] = $derived.by(() => lintAICards(candidates.map(c => ({ q: c.q, a: c.a }))));
    /**
     * lint 提示 id → 文案：`ai-lint` 的历史 id 是 `short-q`，早期 UI 按 `tooshort` 匹配导致
     * 「内容过短」一直显示原始 id。这里做单一映射表并同时兼容两种写法，未知 id 原样透出。
     */
    const LINT_LABELS: Record<string, "lintDup" | "lintLong" | "lintShort"> = {
        duplicate: "lintDup",
        overlong: "lintLong",
        "short-q": "lintShort",
        tooshort: "lintShort",
    };
    function lintLabel(warn: string): string {
        const key = LINT_LABELS[warn];
        return key ? (t.aiWizard?.[key] ?? warn) : warn;
    }
    /** BU-13 质量评分卡：随候选（含编辑）响应式重算；综合分仅审阅提示 */
    let scorecards: Scorecard[] = $derived(scoreBatch(candidates.map(c => ({ q: c.q, a: c.a, source }))));
    let candidateSplits = $derived(candidates.map(c => proposeCardSplits({ question: c.q, answer: c.a, template: faceTemplate })));
    /** 高信心候选：结构校验/高置信门禁/lint 全过，且质量综合分 ≥ 70（与审阅提示同一口径）。 */
    let allGateIssues: AiCardGateIssue[][] = $derived(findAiCardGateIssues(candidates.map(c => ({ q: c.q, a: c.a }))));
    let highConfidence: boolean[] = $derived(candidates.map((_, i) =>
        (draftIssues[i]?.length ?? 0) === 0
        && (allGateIssues[i]?.length ?? 0) === 0
        && (lintWarnings[i]?.length ?? 0) === 0
        && (scorecards[i]?.composite ?? 0) >= 70
    ));

    /** 生成时按同一口径计算默认保留态：问题卡默认不勾选，避免一键批量入库垃圾卡。 */
    function highConfidenceFor(list: { q: string; a: string }[], sourceText: string): boolean[] {
        const drafts = list.map(c => validateQaDraft(c.q, c.a));
        const gates = findAiCardGateIssues(list);
        const lints = lintAICards(list);
        const scores = scoreBatch(list.map(c => ({ q: c.q, a: c.a, source: sourceText })));
        return list.map((_, i) =>
            (drafts[i]?.length ?? 0) === 0
            && (gates[i]?.length ?? 0) === 0
            && (lints[i]?.length ?? 0) === 0
            && (scores[i]?.composite ?? 0) >= 70
        );
    }

    /** T-P1-05（E-03）：左侧原文对照——按候选题干/答案命中的片段优先展示。 */
    function buildSourceExcerpt(src: string, c: { q: string; a: string } | undefined): string {
        if (!src || !c) return "";
        const terms = Array.from(new Set((`${c.q} ${c.a}`.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])));
        if (terms.length === 0) return "";
        const segments = src.split(/\n+|(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean);
        let best = "";
        let bestScore = 0;
        for (const seg of segments) {
            const low = seg.toLowerCase();
            let score = 0;
            for (const term of terms) {
                if (low.includes(term)) score += Math.min(term.length, 8);
            }
            if (score > bestScore) {
                best = seg;
                bestScore = score;
            }
        }
        return bestScore >= 2 ? best.slice(0, 600) : "";
    }

    function splitCandidate(i: number) {
        if (creating || regenBusy !== null || !candidates[i]) return;
        const splits = candidateSplits[i];
        if (!splits || splits.length < 2) return;
        recordUserVersion(i);
        const base = candidates[i];
        let nextOrig = candidates.reduce((m, item) => Math.max(m, item.origIndex), 0);
        const expanded = splits.map((draft, idx) => ({
            q: draft.q,
            a: draft.a,
            d: base.d,
            keep: base.keep,
            origIndex: idx === 0 ? base.origIndex : ++nextOrig,
            review: "pending" as const,
            edited: true,
        }));
        const baseProv = provOf(i);
        const expandedProv: CardProvenance[] = expanded.map((item, idx) =>
            idx === 0 ? baseProv : { index: item.origIndex, versions: [{ at: Date.now(), via: "user", q: item.q, a: item.a }] },
        );
        candidates = [...candidates.slice(0, i), ...expanded, ...candidates.slice(i + 1)];
        prov = [...candidates.slice(0, i).map((_, idx) => provOf(idx)), ...expandedProv, ...candidates.slice(i + 1).map((_, idx) => provOf(i + 1 + idx))];
        errorMsg = "";
    }
    /** BU-14 审阅计划：按因子就高不就低（模型登记/来源可信/批量均分/问题卡占比） */
    let reviewPlan: ReviewPlan | null = $derived.by(() => {
        if (candidates.length === 0) {
            return null;
        }
        const comps = scorecards.map(s => s.composite);
        const avg = comps.reduce((a, b) => a + b, 0) / comps.length;
        const problemRatio = comps.filter(c => c < 70).length / comps.length;
        return planReview({
            taskRisk: "low", // 当前在册任务仅制卡（低风险）；扩展任务登记时随任务声明
            modelTrust: modelTrustKnown?.() === true ? "known" : "unknown",
            sourceTrust: sources.some(s => s.unverified) ? "unverified" : "trusted",
            avgComposite: avg,
            problemRatio,
            totalCards: candidates.length,
        });
    });
    /** BU-15 版本链（会话内）：生成记 ai 版（带 gen 快照）、接受/重生前记 user 版 */
    let prov: CardProvenance[] = $state([]);

    function provOf(i: number): CardProvenance {
        return prov[i] ?? { index: candidates[i]?.origIndex ?? i, versions: [] };
    }
    /** 记 user 版本（与链尾同文则跳过——防重复留痕） */
    function recordUserVersion(i: number) {
        const c = candidates[i];
        if (!c) {
            return;
        }
        const last = provOf(i).versions[provOf(i).versions.length - 1];
        if (last && last.q === c.q && last.a === c.a) {
            return;
        }
        prov[i] = appendVersion(provOf(i), { at: Date.now(), via: "user", q: c.q, a: c.a });
        prov = [...prov];
    }
    /** 记 ai 版本（生成快照必带——gen 缺失时 appendVersion 会整条剔除，此处兜底不发） */
    function recordAIVersion(i: number, card: { q: string; a: string }, gen: { mode: "siyuan" | "custom"; modelId: string | null; templateHash: string }) {
        prov[i] = appendVersion(provOf(i), { at: Date.now(), via: "ai", q: card.q, a: card.a, gen });
        prov = [...prov];
    }
    /** BU-15：回到某历史版本（置回待审——内容变更须重新核对） */
    function restoreVersion(i: number, v: ProvenanceVersion) {
        if (creating || regenBusy !== null || !candidates[i]) return;
        recordUserVersion(i);
        candidates[i] = { ...candidates[i], q: v.q, a: v.a, review: "pending", edited: true };
        candidates = [...candidates];
    }
    function removeCandidate(i: number) {
        if (creating || regenBusy !== null) return;
        const remainingVersions = candidates.map((_, index) => provOf(index)).filter((_, index) => index !== i);
        candidates = candidates.filter((_, index) => index !== i);
        prov = remainingVersions;
        previewIdx = previewIdx === i ? null : previewIdx !== null && previewIdx > i ? previewIdx - 1 : previewIdx;
        compareIdx = compareIdx === i ? null : compareIdx !== null && compareIdx > i ? compareIdx - 1 : compareIdx;
        previewAnswerMap = Object.fromEntries(Object.entries(previewAnswerMap)
            .filter(([index]) => Number(index) !== i)
            .map(([index, shown]) => [Number(index) > i ? Number(index) - 1 : Number(index), shown]));
    }
    /** ADR-7：当前预览对应的作业 ID（导入按 candidates 下标断点记账；重生替换内容不换绑定） */
    let currentJobId = $state("");
    let restoredCandidates = $state(false);
    let busy = $state(false);
    let creating = $state(false);
    let errorMsg = $state("");

    $effect(() => {
        if (!busy || !thinkingMountEl) return;
        const handle = mountLvAiThinkingCard(thinkingMountEl, {
            scenario: "question-gen",
            defaultIcon: "✨",
            cancelLabel: "取消生成",
            onCancel: cancelGeneration,
        });
        // CK_AI 分包晚于 busy 就绪时 mountLvAiThinkingCard 只能返回 no-op（element 为 null）；
        // 订阅就绪信号，分包加载完成后重跑本 effect 补挂思考卡与「取消生成」。
        if (!handle.element) void aiThinkingReady;
        return () => handle.destroy();
    });

    /** 将网络/服务端错误转换为稳定、可操作的提示；不把响应正文或 URL 原样展示。 */
    function aiErrorText(err: unknown, forcedCls?: AiFailureClass): string {
        const verdict = classifyAiFailure(err);
        const cls = forcedCls ?? verdict.cls;
        const v = { ...verdict, cls };
        const dict = (t as any).aiError ?? {};
        const raw = err instanceof Error ? err.message : String(err ?? "");
        // 思源网关未配置时，部分版本只返回 "Field [msg] is required"；
        // 不把宿主内部校验细节直接展示给用户，改成可操作的配置/手工制卡提示。
        if (/Field \[msg\] is required/i.test(raw)) {
            const eligibility = (t as any).aiElig ?? {};
            return [eligibility["not-configured"], eligibility.alt?.["not-configured"]].filter(Boolean).join(" ")
                || (dict.unknown ?? raw.slice(0, 300));
        }
        if (/HTTP 404/i.test(raw)) {
            return dict.endpoint ?? "AI 基础地址（Base URL）或模型不存在 (HTTP 404)。请核对设置中的 API 地址是否缺少 /v1，或模型名称是否拼写正确。";
        }
        const key = cls === "rate-limit" ? "rateLimit"
            : cls === "server" ? "server"
            : cls === "auth" ? "auth"
            : cls === "quota" ? "quota"
            : cls === "privacy" ? "privacy"
            : cls === "parse" ? "parse"
            : cls === "network" ? "network"
            : cls === "canceled" ? "canceled" : "unknown";
        // 前置 eligibility、停用开关和格式拒答会用本地化的可操作说明，
        // 它们不属于网络错误分类；保留原文，避免把“未配置/预算超限”抹成笼统失败。
        const text = v.cls === "unknown"
            ? raw.slice(0, 300)
            : (dict[key] ?? raw);
        if (v.cls === "rate-limit" && v.retryAfterMs && dict.retryAfter) {
            return `${text} ${dict.retryAfter.replace("${n}", String(Math.ceil(v.retryAfterMs / 1000)))}`;
        }
        return text;
    }

    // SK4：失败动作随消息一起给出——临时失败给「重试」，配额/认证给「设置」，取消不给任何动作。
    // 动作只在 errorMsg 仍是这条 AI 错误时展示，避免其它校验提示沿用旧按钮。
    let aiFailure = $state<{ action: AiFailureAction; cls: AiFailureClass; message: string } | null>(null);
    let aiRetryRegen = $state<number | null>(null);
    let usageLine = $state("");
    function noteAiFailure(err: unknown, regenIndex: number | null = null): string {
        const v = classifyAiFailure(err);
        const message = aiErrorText(err, v.cls);
        aiFailure = { action: failureActionFor(v.cls), cls: v.cls, message };
        aiRetryRegen = regenIndex;
        return message;
    }
    function retryAi() {
        if (busy || creating || regenBusy !== null) return;
        const index = aiRetryRegen;
        aiFailure = null;
        if (index !== null) void regenerateCard(index);
        else void run();
    }

    function errorMessage(err: unknown): string {
        return err instanceof Error ? err.message : String(err ?? "");
    }

    let loadDocBusy = $state(false);
    // 异步来源/牌组请求在宿主销毁后可能迟到；生命周期标记阻断状态写回。
    let disposed = false;
    // T02：生成前预览确认（docs/13 §4）——确认后才真正外发
    let previewOpen = $state(false);
    let preflightConsent = $state(false);
    /** 第二波：预检展示真实去向链（由调用方用 describeAiRoute 提供；只读、零网络） */
    const aiRouteInfo = $derived(describeRoute?.() ?? null);
    /** BU-36：打开预览时的分层预算报告（随打开时点计算一次；关闭即清） */
    let budgetPv = $state<BudgetPreview | null>(null);
    $effect(() => {
        const material = source;
        const cfg = { count, language, type: faceTemplate };
        if (previewOpen) {
            preflightConsent = false;
            sensOverride = false;
            budgetPv = previewBudget?.(material.trim(), cfg) ?? null;
        }
    });
    function openPreview() {
        previewOpen = true;
        preflightConsent = false;
        budgetPv = previewBudget?.(source.trim(), { count, language, type: faceTemplate }) ?? null;
    }
    // T02：来源分条查看原文（单开）
    let viewSrc = $state<string | null>(null);
    // T03：候选审核——来源依据折叠 + 逐卡卡面预览（单开）
    // T-P1-05：生成预览态默认展开左侧原文对照栏（宽屏并排，窄屏上下堆叠）。
    let sourceOpen = $state(true);
    let previewIdx = $state<number | null>(null);
    let compareIdx = $state<number | null>(null);
    let previewAnswerMap = $state<Record<number, boolean>>({});
    const compareExcerpt = $derived(
        compareIdx !== null && candidates[compareIdx]
            ? buildSourceExcerpt(source, candidates[compareIdx])
            : "",
    );

    /** BU-8：发送前敏感扫描（预览打开时随材料响应式重算；命中只显示打码样本，处置权在用户） */
    let sensOverride = $state(false);
    let sensHits: SensitiveHit[] = $derived(previewOpen ? scanSensitive(source, parseTerms(sensitiveTerms)) : []);
    function parseTerms(raw: string): string[] {
        return (raw ?? "").split(/[,，;；]/).map(s => s.trim()).filter(Boolean);
    }
    function sensLabel(id: string): string {
        const dict = (t as any).aiSens as Record<string, string> | undefined;
        if (id.startsWith("custom:")) {
            return `${t.aiWizard.sensCustom}:${id.slice("custom:".length)}`;
        }
        return dict?.[id] ?? id;
    }
    /** 脱敏后继续：材料原地替换为脱敏文本（用户可在编辑区再核对），命中随之清零 */
    function maskAndContinue() {
        const r = maskSensitive(source, parseTerms(sensitiveTerms));
        source = r.masked;
        sensOverride = false;
    }

    /** BU-13/14 标签映射：维度/层级/说明/建议 i18n（缺键回退机器键，不阻塞显示） */
    function dimLabel(key: string): string {
        return (t.aiScore?.dim as any)?.[key] ?? key;
    }
    function levelLabel(level: string): string {
        return (t.aiScore?.level as any)?.[level] ?? level;
    }
    function noteText(noteKey?: string): string {
        if (!noteKey) { return ""; }
        return (t.aiScore?.note as any)?.[noteKey.replace("aiScore.note.", "")] ?? "";
    }
    function fixText(fixKey?: string): string {
        if (!fixKey) { return ""; }
        return (t.aiScore?.fix as any)?.[fixKey.replace("aiScore.fix.", "")] ?? "";
    }
    /** BU-14 因子标签（planReview factors 形如 "modelTrust:unknown"） */
    function factorLabel(factor: string): string {
        const key = factor.split(":")[0];
        return (t.aiReview?.factor as any)?.[key] ?? factor;
    }
    function planText(plan: ReviewPlan): string {
        const dict = t.aiReview?.plan as any;
        if (!dict) { return plan.decision; }
        if (plan.decision === "sample" && plan.sampleSize && dict.sample) {
            return typeof dict.sample === "string" ? dict.sample.replace("${n}", String(plan.sampleSize)) : String(dict.sample);
        }
        return dict[plan.decision] ?? plan.decision;
    }

    // 笔记本范围源（M2·FR6 扩展）
    let nbOptions = $state<{ id: string; name: string }[]>([]);
    let nbId = $state("");
    let nbLoading = $state(false);
    let nbError = $state("");
    /** 被隐藏的加密笔记本数量（3.9 加密本不参与 AI 外发，下拉里不出现） */
    let nbHiddenCount = $state(0);

    async function loadNotebookOptions() {
        if (!loadNotebooks || nbLoading) {
            return;
        }
        nbLoading = true;
        nbError = "";
        try {
            const list = await loadNotebooks();
            const gate = resolveAiEgressHost()?.encryptedNotebooks;
            const isEncrypted = (id: string) => {
                try {
                    return gate?.isEncryptedNotebookID?.(id) === true;
                } catch {
                    return false;
                }
            };
            nbHiddenCount = list.filter(n => isEncrypted(n.id)).length;
            nbOptions = list.filter(n => !isEncrypted(n.id));
            if (!disposed && nbOptions.length > 0 && !nbId) {
                nbId = nbOptions[0].id;
            }
        } catch (e: unknown) {
            if (!disposed) {
                nbError = errorMessage(e);
            }
        } finally {
            if (!disposed) {
                nbLoading = false;
            }
        }
    }

    async function loadNotebookContent() {
        if (loadDocBusy || !loadNotebookMaterial || !nbId) {
            errorMsg = t.aiWizard.noNotebook;
            return;
        }
        const requestNbId = nbId;
        loadDocBusy = true;
        try {
            // 加密本门禁（读本/选本）：即使下拉缓存未预热，这里也做一次权威判定
            const gate = await checkAiEgressAllowed({ notebookIDs: [requestNbId], label: t.aiWizard.loadNotebook });
            if (!gate.ok) {
                nbError = gate.message;
                return;
            }
            const material = await loadNotebookMaterial(requestNbId);
            if (disposed || requestNbId !== nbId) {
                return;
            }
            if (material) {
                addSource(nbOptions.find((n) => n.id === requestNbId)?.name ?? t.aiWizard.loadNotebook, material, undefined, requestNbId);
                errorMsg = "";
            } else {
                errorMsg = t.aiWizard.noDoc;
            }
        } catch (e: unknown) {
            if (disposed) {
                return;
            }
            errorMsg = errorMessage(e);
        } finally {
            if (!disposed) {
                loadDocBusy = false;
            }
        }
    }

    async function loadActiveDoc() {
        if (loadDocBusy || !loadCurrentDoc) {
            return;
        }
        loadDocBusy = true;
        try {
            const doc = await loadCurrentDoc();
            if (disposed) {
                return;
            }
            if (doc?.content) {
                // 加密本门禁（读文档）：文档根块归属加密本时不载入，也不进来源清单
                if (doc.docId) {
                    const gate = await checkAiEgressAllowed({ blockIDs: [doc.docId], label: doc.name || t.aiWizard.loadDoc });
                    if (!gate.ok) {
                        errorMsg = gate.message;
                        return;
                    }
                }
                addSource(doc.name || t.aiWizard.loadDoc, doc.content, doc.docId);
            } else {
                errorMsg = t.aiWizard.noDoc;
            }
        } catch (e: unknown) {
            if (disposed) {
                return;
            }
            errorMsg = errorMessage(e);
        } finally {
            if (!disposed) {
                loadDocBusy = false;
            }
        }
    }

    /** 载入选中文字（防御式：选区在思源主文档同 window，通常可取到；🧪 真机确认） */
    function loadSelection() {
        try {
            const sel = window.getSelection()?.toString().trim();
            if (sel) {
                addSource(t.aiWizard.srcSelection, sel);
                errorMsg = "";
            } else {
                errorMsg = t.aiWizard.noSelection;
            }
        } catch {
            errorMsg = t.aiWizard.noSelection;
        }
    }

    /** 剪贴板导入（298）：粘贴字幕/讲义直通向导（权限拒绝时降级提示）；剪贴板来源=未验证（BU-14 审阅强度因子） */
    async function loadClipboard() {
        if (busy || loadDocBusy) return;
        loadDocBusy = true;
        try {
            const text = (await navigator.clipboard.readText()).trim();
            if (disposed) {
                return;
            }
            if (text) {
                addSource(t.aiWizard.srcClipboard, text);
                sources[sources.length - 1] = { ...sources[sources.length - 1], unverified: true };
                sources = [...sources];
                errorMsg = "";
            } else {
                errorMsg = t.aiWizard.noClipboard;
            }
        } catch {
            if (disposed) {
                return;
            }
            errorMsg = t.aiWizard.noClipboardPerm;
        } finally {
            if (!disposed) loadDocBusy = false;
        }
    }

    onMount(async () => {
        // 首次打开 AI 向导即预载思考卡所在分包（CK_AI），避免首次生成时 chunk 尚未就绪。
        void ensureLvAiThinkingReady().finally(() => {
            if (!disposed) aiThinkingReady = true;
        });
        // Unknown write outcomes are shown as a warning only; they are never replayed here.
        resume = getUnfinishedJob?.() ?? null;
        if (recoveryJob) {
            // T-P1-05：恢复的候选也按高信心口径默认勾选，不强制全选。
            const recoveryKeep = highConfidenceFor(recoveryJob.candidates, source);
            candidates = recoveryJob.candidates.map((candidate, i) => ({
                ...candidate,
                keep: typeof (candidate as { keep?: boolean }).keep === "boolean" ? Boolean((candidate as { keep?: boolean }).keep) : recoveryKeep[i] === true,
                review: "pending" as const,
            }));
            currentJobId = recoveryJob.id;
            restoredCandidates = true;
            offlineDraftBatch = false;
            compareIdx = candidates.length > 0 ? 0 : null;
            step = 2;
        }
        // T02：预填材料（leech 改写联动）记入来源清单
        if (initialSource.trim()) {
            sources = [...sources, { id: `src-${++sourceSeq}`, label: t.aiWizard.srcInitial, content: initialSource }];
        }
        try {
            const v2State = getV2State
                ? getV2State()
                : (Object.prototype.hasOwnProperty.call(dueSharedApi, "resolveDueV2State")
                    ? (dueSharedApi as any).resolveDueV2State()
                    : ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null));
            const loadedDecks = await listDecksDualTrack(v2State);
            if (disposed) {
                return;
            }
            decks = [...loadedDecks, ...decks.filter(deck => !loadedDecks.some(loaded => loaded.id === deck.id))];
            if (decks.length > 0 && !decks.some(deck => deck.id === selected)) {
                selected = decks[0].id;
            }
        } catch (e: unknown) {
            if (disposed) {
                return;
            }
            errorMsg = errorMessage(e);
        }
        await loadNotebookOptions();
    });

    // 生成请求守卫（AQ-14）：换源/重生/关闭向导即取消旧请求；晚到响应只接受最后一次
    let genSeq = 0;
    let genCtrl: AbortController | null = null;
    let regenTracker: LvAiProgressTracker | null = null;
    let regenProgress = $state<{ elapsedSec: number; stageText: string; stageIcon: string }>({
        elapsedSec: 0,
        stageText: "📖 正在快速阅读与理解笔记素材上下文…",
        stageIcon: "📖",
    });

    function cancelGeneration() {
        genSeq += 1; // 使在途响应失效
        genCtrl?.abort();
        genCtrl = null;
        regenTracker?.dispose();
        regenTracker = null;
        busy = false;
        regenBusy = null;
    }

    onDestroy(() => {
        disposed = true;
        // 外部销毁（宿主关闭对话框/插件卸载）也必须取消在途 AI 请求与定时器。
        genSeq += 1;
        regenTracker?.dispose();
        regenTracker = null;
        genCtrl?.abort();
        genCtrl = null;
    });

    /** 关闭向导：先取消在途请求再回调宿主（取消不触发 fallback、不写回已关闭向导） */
    function closeWizard() {
        if (creating) return;
        cancelGeneration();
        onClose();
    }

    async function run() {
        if (!source.trim() || busy || creating || loadDocBusy || regenBusy !== null) {
            return;
        }
        const seq = ++genSeq;
        genCtrl = new AbortController();
        const myCtrl = genCtrl;
        busy = true;
        errorMsg = "";
        aiFailure = null;
        aiRetryRegen = null;
        usageLine = "";
        offlineDraftBatch = false;
        try {
            const focusInstruction = FOCUS_OPTIONS.find(f => f.id === promptFocus)?.instruction;
            const payloadSource = (promptFocus !== "core" && focusInstruction)
                ? `${source.trim()}\n\n【出题要求与侧重点】：${focusInstruction}`
                : source.trim();
            // BW-9：随请求携带来源 provenance（generate 侧判 deny 规则——UI 拦截不可绕过的硬门）
            const routed = cardType === "auto";
            const cfg = { count, language, type: routed ? "qa" as const : (cardType as "qa" | "cloze"), ...(routed ? { route: "auto" as const } : {}) };
            // WO-08：长文档优先走「按标题分块」（每块一次请求、有上限与进度、失败可续跑）；
            // 门限取保守值，短材料仍走原来的单次请求，行为不变。
            const chunkService = (globalThis as any)?.__lvCardsPlugin?.aiCardService;
            const useChunked = Boolean(chunkService?.generateChunked) && payloadSource.length > 12000;
            let generated: Awaited<ReturnType<typeof generate>>;
            const chunkWarnings: string[] = [];
            if (useChunked) {
                chunkProgress = null;
                chunkResumeNote = "";
                const store = createLocalChunkJobStore();
                try {
                    const saved = store.load();
                    if (saved && saved.chunks.some(chunk => chunk.status === "done" || chunk.status === "failed")) {
                        chunkResumeNote = "检测到未完成的分块作业：将从中断处续跑，已完成的块不会重复请求。";
                    }
                } catch {
                    // 读不到旧作业就重新规划
                }
                const result = await chunkService.generateChunked(payloadSource, cfg, {
                    signal: myCtrl.signal,
                    provenance: provenance(),
                    chunk: {
                        store,
                        onProgress: (snapshot: ChunkProgress) => { chunkProgress = snapshot; },
                    },
                });
                generated = {
                    cards: result.cards,
                    jobId: result.jobId,
                    gen: undefined,
                    offlineDraft: false,
                    ...(routed ? { typedCards: result.typedCards, typedRejected: [], typedWarnings: result.warnings } : {}),
                    ...(result.failure ? { failure: result.failure } : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                };
                chunkWarnings.push(...result.warnings);
                if (result.stopped === "max-requests") {
                    chunkWarnings.push("已达到单次分块请求上限，剩余块可在下次「生成」时续跑。");
                }
            } else {
                generated = await generate(payloadSource, cfg, { signal: myCtrl.signal, provenance: provenance() });
            }
            const { cards, jobId, gen, offlineDraft, typedCards: routedCards, typedRejected: rejected, typedWarnings: routedWarnings } = generated;
            if (seq !== genSeq) {
                return; // 旧请求：候选与步骤不写回
            }
            usageLine = generated.usage
                ? (t.aiWizard.usageLine ?? "").replace("${n}", String(generated.usage.tokens))
                : "";
            // SK4：分块里的终止失败（额度耗尽等）明确呈现，绝不伪装成完整成功；
            // 已完成的块只作为候选，未确认不会写卡。
            if (generated.failure) {
                errorMsg = aiErrorText(new Error(generated.failure.detail), generated.failure.cls);
                aiFailure = { action: failureActionFor(generated.failure.cls), cls: generated.failure.cls, message: errorMsg };
                aiRetryRegen = null;
            }
            if (cards.length === 0) {
                if (generated.failure) {
                    return; // 停在当前步骤：展示原因与动作，保留原输入
                }
                errorMsg = t.aiWizard.emptyResult;
                aiFailure = { action: "source", cls: "unknown", message: errorMsg };
                return; // 材料问题：保留原输入，不提示去设置
            }
            prov = []; // 仅生成成功后替换旧草稿的版本链，失败/取消仍可返回旧候选。
            previewIdx = null;
            previewAnswerMap = {};
            restoredCandidates = false;
            typedCards = routed ? (routedCards ?? []) : [];
            typedRejected = routed ? (rejected ?? []) : [];
            typedWarnings = routed ? [...(routedWarnings ?? []), ...chunkWarnings] : chunkWarnings;
            // 自动模式下若模型没吐出结构化草稿，退回问答流程（typedCards 为空即普通候选）
            // T-P1-05：默认只勾选通过质量检查的高信心候选，问题卡默认不选。
            const autoKeep = highConfidenceFor(cards, source);
            candidates = cards.map((c, i) => ({
                ...c,
                keep: autoKeep[i] === true,
                origIndex: i,
                review: "pending",
                ...(typedCards[i] ? { typedKey: typedCards[i].key, typedType: typedCards[i].type } : {}),
            }));
            compareIdx = null;
            compareIdx = candidates.length > 0 ? 0 : null;
            offlineDraftBatch = offlineDraft === true;
            // BU-15：生成候选记 ai 版本（gen 缺失=旧宿主，不留痕不阻塞）
            if (gen) {
                cards.forEach((c, i) => recordAIVersion(i, c, gen));
            }
            // ADR-7：绑定本次作业，导入时按候选下标断点记账
            currentJobId = jobId;
            step = 2;
        } catch (e: unknown) {
            if (seq !== genSeq || isAICanceled(e)) {
                return; // 取消/被新请求取代：静默，草稿保留可重试
            }
            errorMsg = noteAiFailure(e);
        } finally {
            if (seq === genSeq) {
                busy = false;
                genCtrl = null;
            }
        }
    }

    /** 单卡重新生成（296）：同源同参 count=1，替换该张、保留勾选态 */
    let regenBusy = $state<number | null>(null);
    async function regenerateCard(i: number) {
        if (regenBusy !== null || busy || creating) {
            return;
        }
        if (!source.trim()) {
            errorMsg = deniedSourceKind === "notebook" ? t.aiWizard.srcDeniedNb : deniedSourceKind === "doc" ? t.aiWizard.srcDenied : t.aiWizard.sourceEmptyHint;
            return;
        }
        const targetOrigIndex = candidates[i]?.origIndex;
        if (targetOrigIndex === undefined) {
            return;
        }
        const seq = ++genSeq;
        genCtrl = new AbortController();
        const myCtrl = genCtrl;
        regenTracker?.dispose();
        regenTracker = createLvAiProgressTracker({
            scenario: "question-gen",
            onUpdate: (st) => {
                if (!disposed && seq === genSeq) {
                    regenProgress = {
                        elapsedSec: st.elapsedSec,
                        stageText: st.stageText,
                        stageIcon: st.stageIcon,
                    };
                }
            },
        });
        const initProgress = regenTracker.getState();
        regenProgress = {
            elapsedSec: initProgress.elapsedSec,
            stageText: initProgress.stageText,
            stageIcon: initProgress.stageIcon,
        };
        regenBusy = i;
        errorMsg = "";
        aiFailure = null;
        aiRetryRegen = null;
        recordUserVersion(i); // BU-15：重生前留痕当前文本（用户改过未接受也不丢）
        try {
            const focusInstruction = FOCUS_OPTIONS.find(f => f.id === promptFocus)?.instruction;
            const payloadSource = (promptFocus !== "core" && focusInstruction)
                ? `${source.trim()}\n\n【出题要求与侧重点】：${focusInstruction}`
                : source.trim();
            // 重生成仅替换候选内容：currentJobId 保持原绑定（下标对位不变；作业记录中该卡为旧文本，已知边界）
            const { cards, gen, offlineDraft } = await generate(payloadSource, { count: 1, language, type: cardType === "auto" ? "qa" as const : cardType }, { signal: myCtrl.signal, provenance: provenance() });
            if (seq !== genSeq) {
                return;
            }
            if (cards.length > 0) {
                // 列表允许在请求期间删除/重排其他卡；用稳定 origIndex 找回目标，避免迟到响应覆盖错卡。
                const targetIndex = candidates.findIndex((c) => c.origIndex === targetOrigIndex);
                if (targetIndex < 0) {
                    return;
                }
                const keep = candidates[targetIndex].keep;
                // 重生成仅替换内容：保持 origIndex 与作业 candidates 对位（内容为新生成，已知边界）
                candidates[targetIndex] = { ...cards[0], keep, origIndex: targetOrigIndex, review: "pending" };
                candidates = [...candidates];
                if (offlineDraft === true) offlineDraftBatch = true;
                if (gen) {
                    recordAIVersion(targetIndex, cards[0], gen); // BU-15：重生成记新 ai 版（链上可对比新旧）
                }
                errorMsg = "";
            } else {
                errorMsg = t.aiWizard.emptyResult;
            }
        } catch (e: unknown) {
            if (seq !== genSeq || isAICanceled(e)) {
                return;
            }
            errorMsg = noteAiFailure(e, i);
        } finally {
            if (seq === genSeq) {
                genCtrl = null;
                regenTracker?.dispose();
                regenTracker = null;
                if (!disposed) {
                    regenBusy = null;
                }
            }
        }
    }

    /**
     * WO-08：内置自动卡型入库网关。
     * 只写插件自建文档（`/小驴闪卡/AI 制卡/<日期>`）与 V2 卡源，不碰用户原文 Markdown；
     * 建源失败会回滚该卡的卡源与块，单卡失败不中断整批（结果里如实计数）。
     */
    async function commitTypedCards(drafts: RoutedCardDraft[], deckID: string, jobId: string) {
        const [siyuanApi, native, pluginTypes, v2client, dueShared, riffApi, reportWriter] = await Promise.all([
            import("@/api/siyuan"),
            import("@/api/native-source-create"),
            import("@/api/v2-plugin-types"),
            import("@/api/v2-client"),
            import("@/api/due-shared"),
            import("@/api/riff"),
            import("@/core/report-writer"),
        ]);
        const notebooks = (await loadNotebooks?.()) ?? [];
        const target = reportWriter.resolveTargetNotebook(notebooks);
        if (!target) throw new Error(t.onboardingNoNotebook ?? "请先选择目标笔记本");
        const stamp = new Date();
        const date = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, "0")}-${String(stamp.getDate()).padStart(2, "0")}`;
        const newOp = () => (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
        const transport = {
            mutateEntities: (payload: any) => v2client.mutateFlashcardEntities(payload),
            reconcileSource: (payload: any) => v2client.reconcileFlashcardSource(payload),
            setReviewSetMemberships: (payload: any) => v2client.setFlashcardReviewSetMemberships(payload),
        };
        let docID = "";
        const io: NativeCommitIO = {
            ensureDoc: async () => {
                if (docID) return docID;
                docID = (await siyuanApi.createDocWithMd(target.id, `/小驴闪卡/AI 制卡/${date}`, "")) ?? "";
                if (!docID) throw new Error(t.quickCardFail ?? "快速制卡失败");
                await new Promise(resolve => setTimeout(resolve, 120));
                return docID;
            },
            appendBlock: async (markdown: string, parentID: string) => {
                const ids = await siyuanApi.appendBlock("markdown", markdown, parentID);
                return ids?.[0] ?? "";
            },
            setBlockAttrs: (blockID: string, attrs: Record<string, string>) => siyuanApi.setBlockAttrs(blockID, attrs),
            findBlockByMarker: async (marker: string, parentID: string) => {
                const escapedMarker = marker.replace(/'/g, "''");
                const escapedDoc = parentID.replace(/'/g, "''");
                const rows = await siyuanApi.sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND markdown LIKE '%${escapedMarker}%' LIMIT 1`);
                return String((rows as any[])?.[0]?.id ?? "");
            },
            hasCardSource: async (blockIDs: readonly string[]) => {
                try {
                    const set = await fetchV2CardBlockIDs(blockIDs);
                    return set.size > 0;
                } catch {
                    // 内核不可达时按「没有卡源」继续，最终由建源接口的幂等/报错兜底
                    return false;
                }
            },
            createBasic: async (input) => {
                const created = await native.createNativeBasicSource(input);
                return { sourceID: created.sourceID, cardIDs: created.cardIDs };
            },
            createAdvanced: async (input) => {
                const created = await native.createNativeAdvancedSource({
                    sourceID: input.sourceID,
                    blockIDs: input.blockIDs,
                    mode: input.mode as any,
                    ...(input.correctOptionIndexes ? { correctOptionIndexes: input.correctOptionIndexes } : {}),
                });
                return { sourceID: created.sourceID, cardIDs: created.cardIDs };
            },
            createPlugin: async (input) => {
                const created = await pluginTypes.createPluginCardSource(transport as any, {
                    typeName: input.typeName,
                    blockIDs: input.blockIDs,
                    reviewSetIDs: input.reviewSetIDs,
                    pluginData: input.pluginData,
                });
                return { sourceID: created.sourceID, cardIDs: created.cardIDs };
            },
            enrollCards: (cardIDs: readonly string[], targetDeck: string) => native.enrollNativeCardsIntoReviewSets(cardIDs, [targetDeck]),
            enrollQuick: async (blockIDs: readonly string[], targetDeck: string) => {
                await dueShared.enrollCardsDualTrack({
                    v2State: getV2State ? getV2State() : null,
                    deckID: targetDeck,
                    blockIDs: [...blockIDs],
                    legacyAddFn: riffApi.addRiffCards,
                });
            },
            removeSource: async (sourceID: string) => {
                await v2client.manageFlashcardSourceLifecycle({
                    operationID: newOp(),
                    sourceID,
                    action: "delete",
                    changedAt: Date.now(),
                });
            },
            removeBlock: async (blockID: string) => {
                await siyuanApi.deleteBlock(blockID);
            },
        };
        const outcome = await commitRoutedCards(drafts, io, { jobId, deckID });
        if (outcome.created.length === 0 && outcome.failed.length > 0) {
            throw new Error(`自动卡型入库失败：${outcome.failed[0].error}`);
        }
        if (outcome.failed.length > 0) {
            showMessage(tx("c1252_cards_0236", "部分自动卡型未能入库（${p1} 张）：${p2}", { p1: outcome.failed.length, p2: outcome.failed[0].error }), 6000, "error");
        }
        // 自动卡型成功落盘：把真实 blockIDs 交给宿主挂统一回执（8 秒撤销 / 定位 / 试刷）。
        const createdBlockIDs = outcome.created.flatMap(item => item.blockIDs ?? []).filter(Boolean);
        if (createdBlockIDs.length > 0) {
            onCardsCreated?.(createdBlockIDs, deckID);
        }
        return { created: outcome.created.length, skipped: outcome.skipped.length, failed: outcome.failed.length, summary: describeCommitOutcome(outcome) };
    }

    async function importCards() {
        // ADR-7：origIndex 随候选对象存续（✕ 移除后仍指向作业 candidates 原位）
        // T03：入库口径 = 已选 + 已接受（待核实/未审不入库）
        const picked = selectImportableAiCandidates(candidates).map(c => ({ q: c.q, a: c.a, origIndex: c.origIndex }));
        if (picked.length === 0 || creating || busy || regenBusy !== null) {
            return;
        }
        if ((!selected || !decks.some(d => d.id === selected)) && !newName.trim()) {
            errorMsg = t.quickCardNeedDeck;
            return;
        }
        creating = true;
        errorMsg = "";
        try {
            let deckID = selected;
            let deckName = decks.find(d => d.id === deckID)?.name ?? "";
            if (newName.trim()) {
                const v2State = getV2State
                    ? getV2State()
                    : (typeof (dueSharedApi as any).resolveDueV2State === "function"
                        ? (dueSharedApi as any).resolveDueV2State()
                        : ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null));
                const deck = await createReviewSetOrRiffDeck(v2State, newName.trim());
                if (deck) {
                    deckID = deck.id;
                    deckName = deck.name;
                    decks = [...decks, deck];
                    selected = deckID;
                }
                newName = "";
            }
            if (!deckID) {
                errorMsg = t.quickCardNeedDeck;
                return;
            }
            const primaryDocSource = sources.find(s => s.docId);
            const sourceMeta = primaryDocSource ? { docId: primaryDocSource.docId, label: primaryDocSource.label } : undefined;
            // WO-08：自动卡型草稿走原生卡型入库（只建插件自建文档与 V2 卡源）；
            // 没有结构化草稿（模型退回问答）时保持原 QA 入库路径不变。
            const typedKeys = picked.map(card => candidates.find(c => c.origIndex === card.origIndex)?.typedKey).filter((key): key is string => Boolean(key));
            const typedDrafts = typedMode ? typedCards.filter(draft => typedKeys.includes(draft.key)) : [];
            if (typedDrafts.length > 0) {
                if (onCreateTyped) {
                    await onCreateTyped(typedDrafts, deckID, currentJobId);
                } else {
                    await commitTypedCards(typedDrafts, deckID, currentJobId);
                }
            } else {
                await onCreate(picked, deckID, deckName, currentJobId, sourceMeta);
            }
            if (disposed) {
                return;
            }
            const inboxIDs = sources.map(src => src.inboxId).filter((id): id is string => Boolean(id));
            if (inboxIDs.length > 0) {
                onImportComplete?.(inboxIDs);
            }
            cancelGeneration();
            typedCards = [];
            typedRejected = [];
            typedWarnings = [];
            if (embedded) {
                candidates = [];
                prov = [];
                currentJobId = "";
                restoredCandidates = false;
                previewIdx = null;
                previewAnswerMap = {};
                step = 1;
            }
            onClose();
        } catch (e: unknown) {
            if (disposed) {
                return;
            }
            errorMsg = aiErrorText(e);
            aiFailure = null;
        } finally {
            if (!disposed) {
                creating = false;
            }
        }
    }

    function onKeydown(e: KeyboardEvent) {
        if (isImeComposing(e)) return;
        if (creating) return;
        if (e.key === "Escape") {
            if (previewOpen) {
                e.preventDefault();
                previewOpen = false;
                sensOverride = false;
                preflightConsent = false;
            } else if (step === 2) {
                e.preventDefault();
                step = 1;
            } else {
                e.preventDefault();
                closeWizard();
            }
            return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            if (step === 1) {
                if (previewOpen && preflightConsent && !busy && (sensHits.length === 0 || sensOverride)) {
                    e.preventDefault();
                    previewOpen = false;
                    sensOverride = false;
                    preflightConsent = false;
                    void run();
                } else if (!previewOpen && source.trim() && !busy && !loadDocBusy) {
                    e.preventDefault();
                    openPreview();
                }
            } else if (step === 2) {
                if (canImport && !creating && !busy && regenBusy === null) {
                    e.preventDefault();
                    void importCards();
                }
            }
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class:lv-aiwiz-embedded={embedded} class="lv-aiwiz b3-typography">
    {#if resume}
        <!-- A write outcome may be unknown, so recovery requires inspection rather than replay. -->
        <div class="lv-aiwiz-resume" role="status">
            <span class="fn__flex-1">{t.aiWizard.resumeHint.replace("${done}", String(resume.done)).replace("${total}", String(resume.total))}</span>
            <span class="lv-aiwiz-resume-note">{t.aiWizard.resumeUnknown}</span>
            {#if resume.failed.length > 0}
                <button
                    class="b3-button b3-button--small"
                    title={t.aiWizard.resumeCopyFailed}
                    onclick={(e: Event) => {
                        const lines = resume.failed.map(f => `#${f.index + 1} [${f.error}] ${f.q}`);
                        const ownerDoc = e.currentTarget instanceof HTMLElement ? e.currentTarget.ownerDocument : undefined;
                        void safeCopyText(lines.join("\n"), ownerDoc).then((ok) => {
                            if (ok) showMessage(t.aiWizard.resumeCopied, 1500, "info");
                        });
                    }}
                >{t.aiWizard.resumeCopyFailed}({resume.failed.length})</button>
            {/if}
        </div>
    {/if}
    <div class="lv-ob-head">
        <LvSteps steps={[t.aiWizard.stepCfg, t.aiWizard.stepPreview]} current={step - 1} />
        <!-- 关闭走对话框头部的 × 与 Esc（svelteDialog 自带），不再重复内嵌关闭钮 -->
    </div>

    {#if step === 1}
        <div class="lv-aiwiz-step" transition:fade={{ duration: getMotionDuration("normal") }}>
            {#if aiAutoFallback && aiConfigured !== false && !embedded}
                <div class="lv-aiwiz-config-notice" role="status" data-ai-effective-mode={aiEffectiveMode ?? "siyuan"}>
                    <div class="lv-aiwiz-config-notice-copy">
                        <LvIcon name="zap" size={15} />
                        <div>
                            <strong>{aiFallbackReason === "endpoint-missing"
                                ? (t.aiAutoFallbackEndpointTitle ?? "当前自动使用思源内置 AI（原自定义端点未填写）")
                                : (t.aiAutoFallbackKeyTitle ?? "当前自动使用思源内置 AI（原自定义端点缺 Key）")}</strong>
                            <p>{t.aiAutoFallbackDesc ?? "自定义端点、模型与已保存设置保持不变；补全自定义配置后会自动恢复自定义直连，也可在设置中手动切到内置 AI。"}</p>
                        </div>
                    </div>
                </div>
            {/if}
            {#if aiConfigured === false && !embedded}
                <div class="lv-aiwiz-config-notice" role="status">
                    <div class="lv-aiwiz-config-notice-copy">
                        <LvIcon name={switchedToSiyuanAi ? "check" : "warning"} size={15} />
                        <div>
                            {#if switchedToSiyuanAi}
                                <strong>{t.aiConfiguredSwitchedToSiyuan ?? "已切换到内置 AI 并保存"}</strong>
                                <p>{t.aiConfiguredSwitchedToSiyuanHint ?? "若仍提示未配置，请在思源「设置 → AI」启用内置 AI 后重试；你的自定义端点与模型没有被清空。"}</p>
                            {:else if aiMode === "custom" && aiKeyMissing}
                                <strong>{t.aiCustomKeyMissingTitle ?? "custom 未配置 Key"}</strong>
                                <p>{t.aiCustomKeyMissingDesc ?? "当前为自定义 AI，但安全槽位中没有 API Key。可先切到内置 AI，或填写 Key 后重试；本次不会静默外发。"}</p>
                            {:else}
                                <strong>{t.aiNotConfiguredTitle ?? "尚未配置 AI 模型或 API 密钥"}</strong>
                                <p>{t.aiNotConfiguredDesc ?? "请先在设置中选择思源内置 AI 或填写自定义服务商密钥后再生成；也可随时切换回「手工制卡」离线制卡。"}</p>
                            {/if}
                        </div>
                    </div>
                    <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap">
                        {#if !switchedToSiyuanAi && aiMode === "custom" && aiKeyMissing && switchToSiyuanAi}
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-primary"
                                disabled={switchingAiMode}
                                onclick={handleSwitchToSiyuanAi}
                            >
                                <LvIcon name="zap" size={13} />
                                <span>{switchingAiMode ? (t.aiSwitching ?? "切换中…") : (t.aiSwitchToSiyuan ?? "切到内置 AI")}</span>
                            </button>
                        {/if}
                        {#if !switchedToSiyuanAi && openSettings}
                            <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={() => openSettings?.()}>
                                <LvIcon name="settings" size={13} />
                                <span>{t.aiNotConfiguredAction ?? "前往设置配置"}</span>
                            </button>
                        {/if}
                    </div>
                </div>
            {/if}
            <!-- T02 完整工作面（docs/13 §4）：左=来源清单与载入，右=材料编辑与参数 -->
            <div class="lv-wb">
                <div class="lv-wb-side">
                    <!-- 来源载入卡片 -->
                    <div class="lv-side-card">
                        <div class="lv-side-head">
                            <LvIcon name="inbox" size={13} />
                            <span>{t.aiWizard.source}</span>
                        </div>
                        <div class="lv-side-actions">
                            {#if loadCurrentDoc}
                                <button class="b3-button b3-button--small lv-wb-load" disabled={busy || loadDocBusy} onclick={loadActiveDoc}>
                                    <LvIcon name="book" size={13} /> <span>{t.aiWizard.loadDoc}</span>
                                </button>
                            {/if}
                            <button class="b3-button b3-button--small lv-wb-load" disabled={busy || loadDocBusy} onclick={loadSelection}>
                                <LvIcon name="edit" size={13} /> <span>{t.aiWizard.loadSelection}</span>
                            </button>
                            <button class="b3-button b3-button--small lv-wb-load" disabled={busy || loadDocBusy} onclick={loadClipboard}>
                                <LvIcon name="inbox" size={13} /> <span>{t.aiWizard.loadClipboard}</span>
                            </button>
                            {#if loadNotebookMaterial}
                                <div class="lv-wb-nb-card">
                                    <span class="lv-side-sublabel">{tx("c1252_cards_0053", "指定笔记本载入：")}</span>
                                    <div class="lv-wb-nb-row">
                                        <select class="b3-select lv-wb-nb-select" bind:value={nbId} disabled={loadDocBusy || nbLoading || nbOptions.length === 0} aria-label={t.aiWizard.loadNotebook}>
                                            {#if nbOptions.length === 0}<option value="">{nbLoading ? t.aiWizard.loadingNotebooks : t.aiWizard.noNotebookAvailable}</option>{/if}
                                            {#each nbOptions as n (n.id)}<option value={n.id}>{n.name}</option>{/each}
                                        </select>
                                        <button class="b3-button b3-button--small lv-btn-primary lv-wb-nb-btn" disabled={busy || loadDocBusy || nbLoading || nbOptions.length === 0 || !nbId} onclick={loadNotebookContent} title="载入笔记本全部内容">
                                            <LvIcon name="cards" size={12} /> <span>{nbLoading ? "…" : "载入"}</span>
                                        </button>
                                    </div>
                                    {#if nbHiddenCount > 0}
                                        <span class="ft__smaller" style="color: var(--lv-color-text-muted); line-height: 1.4;">
                                            {tx("c1252_cards_0054", "已隐藏")} {nbHiddenCount} {tx("c1252_cards_0055", "个加密笔记本（加密本内容不参与 AI 外发）")}
                                        </span>
                                    {/if}
                                    {#if nbError}
                                        <span class="ft__smaller" style="color: var(--lv-color-danger); line-height: 1.4;" role="alert" aria-live="assertive">{nbError}</span>
                                        <button class="b3-button b3-button--small" disabled={nbLoading} onclick={loadNotebookOptions}>{t.dashboard.refresh}</button>
                                    {/if}
                                </div>
                            {/if}
                        </div>
                    </div>

                    <!-- 示例材料快速试用卡片 -->
                    <div class="lv-side-card">
                        <div class="lv-side-head">
                            <LvIcon name="lightbulb" size={13} />
                            <span>{tx("c1252_cards_0056", "快速填入示例")}</span>
                        </div>
                        <div class="lv-side-demo-grid">
                            {#each DEMO_PRESETS as p, idx (p.label)}
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--outline lv-wb-demo-btn"
                                    onclick={() => fillDemoPreset(idx)}
                                    title={`填入「${p.label}」示例文本`}
                                >
                                    <span>{p.label}</span>
                                </button>
                            {/each}
                        </div>
                    </div>

                    {#if hasCommonBridge}
                        <div class="lv-side-card">
                            <div class="lv-side-head">
                                <LvIcon name="book" size={13} />
                                <span>{tx("c1252_cards_0057", "小驴常用素材")}</span>
                            </div>
                            <div class="lv-side-actions">
                                {#if commonSnippets.length === 0}
                                    <button
                                        type="button"
                                        class="b3-button b3-button--small lv-wb-load"
                                        disabled={commonLoading}
                                        onclick={loadCommonSnippets}
                                        title="从小驴常用语中拉取收藏或最近素材"
                                    >
                                        <LvIcon name="refresh" size={12} />
                                        <span>{commonLoading ? "正在拉取…" : "获取常用语与收藏"}</span>
                                    </button>
                                {:else}
                                    <div class="lv-side-demo-grid">
                                        {#each commonSnippets.slice(0, 4) as snip (snip.id)}
                                            <button
                                                type="button"
                                                class="b3-button b3-button--small b3-button--outline lv-wb-demo-btn"
                                                onclick={() => appendCommonSnippet(snip)}
                                                title={snip.content}
                                            >
                                                <LvIcon name="flag" size={11} />
                                                <span>{snip.title || snip.content.slice(0, 10)}</span>
                                            </button>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        </div>
                    {/if}

                    {#if sources.length > 0}
                        <div class="lv-side-card">
                            <div class="lv-side-head">
                                <LvIcon name="list" size={13} />
                                <span>{t.aiWizard.srcLedger} ({sources.length})</span>
                            </div>
                            <div class="lv-wb-chips">
                                {#each sources as src (src.id)}
                                    <div class="lv-wb-chip">
                                        <!-- T02：点标签查看该条原文（只读展开，不影响合并编辑） -->
                                        <button class="lv-wb-view" title={t.aiWizard.viewSource} onclick={() => (viewSrc = viewSrc === src.id ? null : src.id)}>{src.label} · {src.content.length}</button>
                                        {#if src.docId && openDocById}
                                            <button class="lv-wb-icon" title={t.aiWizard.openSource} aria-label={t.aiWizard.openSource} onclick={() => openDocById?.(src.docId!)}>↗</button>
                                        {/if}
                                        {#if (src.docId || src.nbId) && onDenySource}
                                            <!-- BW-9：一键登记禁止外发（落盘规则 + 移除该来源） -->
                                            <button class="lv-wb-icon" disabled={busy} title={t.aiWizard.denySource} aria-label={t.aiWizard.denySource} onclick={() => denySource(src)}><LvIcon name="ban" size={13} /></button>
                                        {/if}
                                        <button class="lv-wb-icon" disabled={busy} title={t.aiWizard.srcRemove} aria-label={t.aiWizard.srcRemove} onclick={() => removeSource(src.id)}><LvIcon name="close" size={13} /></button>
                                    </div>
                                    {#if viewSrc === src.id}
                                        <div class="ft__smaller lv-wb-srcview">{src.content}</div>
                                    {/if}
                                {/each}
                            </div>
                        </div>
                    {/if}
                </div>
                <div class="lv-wb-main">
                    <div class="lv-wb-header">
                        <span class="lv-wb-title">
                            <LvIcon name="edit" size={13} />
                            <strong>{tx("c1252_cards_0058", "待分析笔记材料")}</strong>
                        </span>
                        <div class="fn__flex-1"></div>
                        {#if source.trim()}
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                onclick={cleanSourceText}
                                title="一键清理连续多余空行与空格"
                            >
                                <LvIcon name="refresh" size={12} /> <span>{tx("c1252_cards_0059", "规整格式")}</span>
                            </button>
                            <button
                                type="button"
                                class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                onclick={() => (source = "")}
                                aria-label={t.aiWizard.sourceClear}
                                title={t.aiWizard.sourceClear}
                            >
                                <LvIcon name="trash" size={12} /> <span>{t.aiWizard.sourceClear}</span>
                            </button>
                        {/if}
                    </div>
                    <textarea
                        class="b3-text-field fn__block lv-wb-textarea"
                        class:lv-drag-over={isDraggingOver}
                        rows="9"
                        bind:value={source}
                        disabled={busy}
                        spellcheck="false"
                        placeholder={t.aiWizard.sourceEditHint}
                        aria-label={t.aiWizard.sourceEditHint}
                        ondragover={onDragOver}
                        ondragleave={onDragLeave}
                        ondrop={onDrop}
                    ></textarea>
                    {#if source}
                        <!-- 材料可读可改：裁剪即编辑，生成以此处内容为准 -->
                        <div class="ft__smaller ft__on-surface lv-wb-meter-row">
                            <span class="lv-wb-meter-pill">
                                <LvIcon name="code" size={12} />
                                <span>{source.length} {tx("c1252_cards_0060", "字符 · ≈")} {Math.ceil(source.length / 4)} tokens</span>
                            </span>
                            <div class="fn__flex-1"></div>
                            <span class="lv-wb-meter-note">{tx("c1252_cards_0061", "支持从编辑器拖拽块直接追加")}</span>
                        </div>
                    {:else}
                        <!-- R53 §3.9 空态：图标圈 + 一句话 + 指引 + 示例按钮 -->
                        <div class="lv-wb-empty">
                            <div class="lv-wb-empty-icon" aria-hidden="true"><LvIcon name="zap" size={24} /></div>
                            <div class="lv-wb-empty-text">{t.aiWizard.sourceEmptyHint}</div>
                            <div class="lv-wb-empty-actions">
                                <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={() => fillDemoPreset(0)}>
                                    <LvIcon name="lightbulb" size={12} /> <span>{tx("c1252_cards_0062", "填入示例材料快速试用")}</span>
                                </button>
                            </div>
                        </div>
                    {/if}
                    <div class="lv-aiwiz-params-card">
                        <!-- 第一行：三大核心维度（出题侧重 / 题型 / 目标卡包） -->
                        <div class="lv-params-major-row">
                            <div class="lv-param-item lv-param-item--focus">
                                <span class="lv-param-label">{tx("c1252_cards_0063", "出题侧重")}</span>
                                <select class="b3-select fn__block lv-param-select" bind:value={promptFocus} disabled={busy} aria-label="出题侧重">
                                    {#each FOCUS_OPTIONS as opt (opt.id)}
                                        <option value={opt.id}>{opt.label}</option>
                                    {/each}
                                </select>
                            </div>
                            <div class="lv-param-item lv-param-item--type">
                                <span class="lv-param-label">{t.aiWizard.cardType}</span>
                                <select class="b3-select fn__block lv-param-select" bind:value={cardType} disabled={busy} aria-label={t.aiWizard.cardType}>
                                    <option value="qa">{tx("c1252_cards_0064", "问答卡 (QA)")}</option>
                                    <option value="cloze">{tx("c1252_cards_0065", "挖空卡 (Cloze)")}</option>
                                    <option value="auto">{tx("c1252_cards_0066", "自动（多卡型直出）")}</option>
                                </select>
                            </div>
                            {#if decks.length > 0}
                                <div class="lv-param-item lv-param-item--deck">
                                    <span class="lv-param-label">{tx("c1252_cards_0067", "入库卡组")}</span>
                                    <select class="b3-select fn__block lv-param-select" bind:value={selected} disabled={busy} aria-label="目标卡组" title={deckOptions.find(d => d.id === selected)?.name ?? "目标卡组"}>
                                        {#each deckOptions as d (d.id)}
                                            <option value={d.id}>{d.label}</option>
                                        {/each}
                                    </select>
                                </div>
                            {/if}
                        </div>
                        <!-- 第二行：辅助规格参数与侧重说明 -->
                        <div class="lv-params-minor-row">
                            <div class="lv-param-item lv-param-item--count">
                                <span class="lv-param-label">{t.aiWizard.count}</span>
                                <select class="b3-select lv-param-select-sm" bind:value={count} disabled={busy} aria-label={t.aiWizard.count}>
                                    {#each [5, 10, 15, 20] as n (n)}<option value={n}>{n} {tx("c1252_cards_0012", "张")}</option>{/each}
                                </select>
                            </div>
                            <div class="lv-param-item lv-param-item--lang">
                                <span class="lv-param-label">{t.aiWizard.language}</span>
                                <select class="b3-select lv-param-select-sm" bind:value={language} disabled={busy} aria-label={t.aiWizard.language}>
                                    <option value="中文">{tx("c1252_cards_0068", "中文")}</option>
                                    <option value="English">English</option>
                                </select>
                            </div>
                            <div class="lv-param-desc fn__flex-1">
                                <LvIcon name="lightbulb" size={13} />
                                <span>{FOCUS_OPTIONS.find(f => f.id === promptFocus)?.desc}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
            {#if errorMsg}
                <div class="fn__flex" style="align-items: center; gap: var(--lv-sp-2); flex-wrap: wrap; margin-bottom: var(--lv-sp-2)">
                    <div class="ft__smaller" style="color: var(--lv-color-danger); max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65);" role="alert" aria-live="assertive">{errorMsg}</div>
                    {#if aiFailure && errorMsg === aiFailure.message && aiFailure.action !== "none"}
                        {#if aiFailure.action === "retry"}
                            <button class="b3-button b3-button--text" disabled={busy || creating || regenBusy !== null} onclick={retryAi}>{t.aiError?.retry ?? "重试"}</button>
                        {:else if aiFailure.action === "settings" && openSettings}
                            <button class="b3-button b3-button--text" onclick={() => openSettings?.()}>{t.aiError?.openSettings ?? "打开 AI 设置"}</button>
                        {/if}
                    {/if}
                </div>
            {/if}
            {#if previewOpen}
                <!-- T02 AI 请求预检确认（docs/13 §4 & R54 原型规范）：实际片段/参数/估算/知情同意 → 确认后才发送 -->
                <div class="lv-notice" style="display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 3)">
                    <div class="lv-eyebrow">{t.aiWizard.preflightTitle}</div>
                    <div class="ft__smaller" style="line-height: var(--lv-lh-meta); color: var(--lv-color-text-muted)">{t.aiWizard.preflightNotice}</div>
                    <div style="background: var(--lv-color-surface-subtle); border-radius: 6px; padding: var(--lv-sp-2); max-height: 120px; overflow: auto; white-space: pre-wrap; font-size: var(--lv-type-control-size)">{source.trim().slice(0, 600)}{source.trim().length > 600 ? "…" : ""}</div>
                    <div class="ft__smaller ft__on-surface" style="font-variant-numeric: tabular-nums; max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65);">
                        {t.aiWizard.previewParams.replace("${n}", String(count)).replace("${lang}", language).replace("${type}", cardType === "auto" ? "自动卡型路由（按内容选原生卡型）" : cardType === "qa" ? t.aiWizard.typeQa : t.aiWizard.typeCloze)}
                        · {t.aiWizard.preflightScopeDetail.replace("${chars}", String(source.trim().length))}
                        · ≈ {Math.ceil(source.trim().length / 4)} tokens {t.aiWizard.previewTokens}
                    </div>
                    <div class="ft__smaller ft__on-surface">{t.aiWizard.previewEndpoint}</div>
                    {#if aiRouteInfo}
                        <div class="ft__smaller ft__on-surface" role="note">{t.aiWizard.preflightRoute.replace("${route}", aiRouteInfo.label)}</div>
                        {#if aiRouteInfo.blockedReason}
                            <div class="ft__smaller" style="color: var(--lv-color-warning)" role="note">{t.aiWizard.preflightRouteBlocked.replace("${reason}", aiRouteInfo.blockedReason)}</div>
                        {/if}
                    {/if}
                    {#if budgetPv}
                        <!-- BU-36：上下文包分层预览（发送前可见截断与预算来源，不静默裁剪） -->
                        <div style="border: 1px solid var(--lv-border); border-radius: 6px; padding: calc(var(--lv-space-unit) * 4); display: flex; flex-direction: column; gap: 4px">
                            <div class="lv-eyebrow">{t.aiWizard.budgetTitle} · {budgetPv.totalTokens}/{budgetPv.budgetTokens}</div>
                            {#each budgetPv.layers as layer (layer.key)}
                                <div class="fn__flex ft__smaller" style="gap: calc(var(--lv-space-unit) * 4); align-items: baseline">
                                    <span style="min-width: 72px">{layer.key === "system" ? t.aiWizard.budgetSystem : t.aiWizard.budgetMaterial}</span>
                                    <span class="ft__on-surface">{layer.tokens}</span>
                                    {#if layer.truncated || layer.dropped}
                                        <span style="color: var(--lv-color-warning)">{layer.dropped ? t.aiWizard.budgetDropped : t.aiWizard.budgetTruncated}</span>
                                    {/if}
                                </div>
                            {/each}
                            <div class="ft__smaller ft__on-surface">
                                {budgetPv.budgetSource === "model-registry"
                                    ? t.aiWizard.budgetFromRegistry.replace("${m}", budgetPv.modelId ?? "")
                                    : t.aiWizard.budgetFromDefault}
                            </div>
                            {#if budgetPv.needsBatching}
                                <div class="ft__smaller" style="color: var(--lv-color-danger)">{t.aiTooLong}</div>
                            {/if}
                        </div>
                    {/if}
                    {#if sensHits.length > 0 && !sensOverride}
                        <!-- BU-8：发送前敏感扫描——命中打码样本展示，处置权在用户 -->
                        <div style="border: 1px solid var(--lv-color-warning); border-radius: 6px; padding: calc(var(--lv-space-unit) * 4); display: flex; flex-direction: column; gap: 6px">
                            <div class="ft__smaller" style="font-weight: var(--lv-fw-semibold)">{t.aiWizard.sensTitle}</div>
                            <div class="fn__flex fn__flex-wrap" style="gap: calc(var(--lv-space-unit) * 3)">
                                {#each sensHits as h (h.id)}
                                    <span class="ft__smaller" style="border: 1px solid var(--lv-border); border-radius: 4px; padding: var(--lv-space-hairline) calc(var(--lv-space-unit) * 3)">{sensLabel(h.id)} ×{h.count}（{h.sample}）</span>
                                {/each}
                            </div>
                            <div class="ft__smaller ft__on-surface">{t.aiWizard.sensNote}</div>
                            <div class="fn__flex" style="gap: var(--lv-sp-2); justify-content: flex-end">
                                <button class="b3-button b3-button--small" onclick={maskAndContinue}>{t.aiWizard.sensMask}</button>
                                <button class="b3-button b3-button--small" onclick={() => (sensOverride = true)}>{t.aiWizard.sensOverride}</button>
                            </div>
                        </div>
                    {/if}
                    <label class="fn__flex ft__smaller ft__on-surface" style="gap: var(--lv-sp-2); align-items: center; margin: var(--lv-sp-1) 0; cursor: pointer">
                        <input type="checkbox" bind:checked={preflightConsent} />
                        <span><strong>{t.aiWizard.preflightConsent}</strong></span>
                    </label>
                    <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2)">
                        <button class="b3-button b3-button--small" onclick={() => { previewOpen = false; sensOverride = false; preflightConsent = false; }}>{t.aiWizard.preflightCancel}</button>
                        <button class="b3-button lv-btn-primary" disabled={busy || loadDocBusy || !preflightConsent || (sensHits.length > 0 && !sensOverride)} onclick={() => { previewOpen = false; sensOverride = false; preflightConsent = false; run(); }}>
                            {busy ? t.aiWizard.generating : t.aiWizard.preflightConfirm}
                        </button>
                    </div>
                </div>
            {/if}
            {#if busy}
                <div bind:this={thinkingMountEl} style="margin: var(--lv-sp-3) 0;"></div>
            {/if}
            {#if busy && chunkProgress}
                <!-- WO-08：长文档分块进度（每块一次请求，失败块可续跑） -->
                <div class="lv-notice lv-chunk-progress" data-lv="chunk-progress" role="status" aria-live="polite">
                    <div class="fn__flex between" style="align-items: center; gap: var(--lv-sp-2); flex-wrap: wrap">
                        <span class="ft__smaller">
                            {tx("c1252_cards_0069", "长文档分块生成：")}{chunkProgress.done}/{chunkProgress.total} {tx("c1252_cards_0070", "块完成")}
                            {#if chunkProgress.failed > 0}{tx("c1252_cards_0071", "· 失败")} {chunkProgress.failed} {tx("c1252_cards_0072", "块（下次可续跑）")}{/if}
                        </span>
                        <span class="ft__smaller ft__on-surface">{chunkProgress.percent}%</span>
                    </div>
                    <div class="lv-chunk-progress__track" aria-hidden="true">
                        <div class="lv-chunk-progress__fill" style={`width: ${Math.max(0, Math.min(100, chunkProgress.percent))}%`}></div>
                    </div>
                    {#if chunkResumeNote}
                        <div class="ft__smaller ft__on-surface">{chunkResumeNote}</div>
                    {/if}
                </div>
            {/if}
            <div class="fn__flex lv-aiwiz-actions" style="justify-content: flex-end; gap: var(--lv-sp-2)">
                <button
                    class="b3-button b3-button--cancel"
                    aria-keyshortcuts="Escape"
                    title={`${closeLabel ?? window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
                    onclick={closeWizard}
                >{closeLabel ?? window.siyuan?.languages?.cancel ?? "取消"}</button>
                <button
                    class="b3-button lv-btn-primary"
                    disabled={busy || loadDocBusy || !source.trim()}
                    aria-busy={busy}
                    aria-keyshortcuts="Control+Enter Meta+Enter"
                    title={`${busy ? t.aiWizard.generating : t.aiWizard.generate} (Ctrl+Enter)`}
                    onclick={openPreview}
                >
                    {busy ? t.aiWizard.generating : `${t.aiWizard.generate} →`}
                </button>
            </div>
        </div>
    {:else}
        <div class="lv-aiwiz-step" transition:fade={{ duration: getMotionDuration("normal") }}>
            {#if restoredCandidates}
                <div class="lv-aiwiz-resume" role="status">
                    {t.aiWizard.recoveredCandidates.replace("${source}", recoveryJob?.sourceLabel ?? "")}
                </div>
            {/if}
            {#if offlineDraftBatch}
                <div class="lv-notice" role="status" style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: var(--lv-sp-2); padding: 6px 10px">
                    <LvChip tone="warn">{t.aiWizard.offlineDraft}</LvChip>
                    <span class="ft__smaller ft__on-surface">{t.aiWizard.offlineDraftHint}</span>
                </div>
            {/if}
            {#if typedWarnings.length > 0}
                <div class="ft__smaller ft__on-surface" style="margin-bottom: var(--lv-sp-2)" role="status">{typedWarnings.slice(0, 2).join("；")}</div>
            {/if}
            {#if usageLine}
                <div class="ft__smaller ft__on-surface" style="margin-bottom: var(--lv-sp-2); font-variant-numeric: tabular-nums" role="status">{usageLine}</div>
            {/if}
            {#if typedMode}
                <!-- WO-08：自动卡型路由结果（按内容选 3.9 原生卡型，直出结构化草稿） -->
                <div class="lv-notice" role="status" style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: var(--lv-sp-2); padding: 6px 10px" data-lv="typed-routing-summary">
                    <LvChip tone="primary">{tx("c1252_cards_0073", "自动卡型")} {typedCards.length} {tx("c1252_cards_0012", "张")}</LvChip>
                    {#each Object.entries(typedSummary) as [type, count] (type)}
                        <LvChip tone="default">{routedTypeLabel(type as any)} × {count}</LvChip>
                    {/each}
                    <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0074", "将直出 3.9 原生卡型（分组挖空/选择/有序/超级块/属性问答等），不改你的笔记原文。")}</span>
                </div>
                {#if typedRejected.length > 0}
                    <div class="ft__smaller" style="color: var(--lv-color-warning); margin-bottom: var(--lv-sp-2)" role="status">
                        {tx("c1252_cards_0075", "有")} {typedRejected.length} {tx("c1252_cards_0076", "条未能按卡型解析（已跳过）：")}{typedRejected.slice(0, 2).map(item => item.reason).join("；")}
                    </div>
                {/if}
            {/if}
            <div class="fn__flex" style="align-items: center; gap: var(--lv-sp-2); margin-bottom: var(--lv-sp-2)">
                <button
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={creating}
                    aria-keyshortcuts="Escape"
                    title={`${t.aiWizard.back} (Esc)`}
                    onclick={() => { cancelGeneration(); step = 1; }}
                >← {t.aiWizard.back}</button>
                <!-- T03：已选≠已审——选中决定集合，接受决定入库资格 -->
                <LvChip tone="default">{t.aiWizard.selCount.replace("${n}", String(candidates.filter(c => c.keep).length))}</LvChip>
                <LvChip tone="primary">{t.aiWizard.accCount.replace("${n}", String(acceptedCount))}</LvChip>
                <div class="fn__flex-1"></div>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={creating || regenBusy !== null}
                    onclick={() => setAllKeep(true)}
                    title="全选全部候选卡"
                    data-lv="ai-select-all"
                >
                    <LvIcon name="check" size={12} />
                    <span>{t.aiWizard.selectAll ?? "全选"}</span>
                </button>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={creating || regenBusy !== null}
                    onclick={() => setAllKeep(false)}
                    title="取消全选"
                    data-lv="ai-clear-all"
                >
                    <span>{t.aiWizard.clearAll ?? "取消全选"}</span>
                </button>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={creating || regenBusy !== null}
                    onclick={selectHighConfidence}
                    title="仅勾选通过质量检查的高信心卡"
                    data-lv="ai-select-high-confidence"
                >
                    <span>{t.aiWizard.selectHighConfidence ?? "仅选高信心"}</span>
                </button>
                <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={creating || regenBusy !== null} onclick={acceptAll}><LvIcon name="check" size={12} /> <span>{t.aiWizard.acceptAll}</span></button>
                <!-- T03：来源依据折叠（审核时可对照，不离开本屏） -->
                <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => (sourceOpen = !sourceOpen)} aria-pressed={sourceOpen}><span>{t.aiWizard.sourceFold}</span> <LvIcon name={sourceOpen ? "chevron-up" : "chevron-down"} size={13} /></button>
            </div>
            {#if candidates.length > 0}
                <div class="ft__smaller ft__on-surface" role="status" data-lv="ai-auto-keep-hint" style="margin-bottom: var(--lv-sp-2)">{t.aiWizard.autoKeepHint ?? "默认仅勾选高信心候选，请对照左侧原文逐张确认。"}</div>
            {/if}
            {#if candidates.length > 3}
                <div class="lv-candidate-search-row">
                    <input
                        class="b3-text-field fn__block lv-candidate-search-input"
                        placeholder="在已生成的卡片中过滤关键字..."
                        bind:value={candidateFilter}
                        aria-label="搜索候选卡片"
                    />
                </div>
            {/if}
            {#if reviewPlan}
                <!-- BU-14 审阅计划：按因子就高不就低；建议性横幅，不代审不阻断（block 档在制卡任务不会出现） -->
                <div class="lv-notice" style="display: flex; align-items: center; gap: calc(var(--lv-space-unit) * 3); flex-wrap: wrap; margin-bottom: var(--lv-sp-2); padding: 6px 10px">
                    <span class="ft__smaller" style="font-weight: var(--lv-fw-semibold)">{planText(reviewPlan)}</span>
                    {#each reviewPlan.factors as f (f)}
                        <span class="ft__smaller" style="border: 1px solid var(--lv-border); border-radius: 4px; padding: 0 calc(var(--lv-space-unit) * 3)">{factorLabel(f)}</span>
                    {/each}
                    {#if reviewPlan.decision === "sample" && reviewPlan.sampleSize}
                        <span class="ft__smaller ft__on-surface">{t.aiReview?.sampleHint ?? ""}</span>
                    {/if}
                </div>
            {/if}
            <div class="lv-aiwiz-compare" class:lv-aiwiz-compare--single={!sourceOpen} data-lv="ai-preview-compare">
                {#if sourceOpen}
                    <aside class="lv-card2 lv-aiwiz-source-pane" aria-label={t.aiWizard.sourcePaneTitle ?? "原文对照"} data-lv="ai-source-pane">
                        <div class="fn__flex between" style="align-items: center; gap: var(--lv-sp-2); margin-bottom: 6px">
                            <div class="lv-eyebrow">{t.aiWizard.sourcePaneTitle ?? "原文对照"}</div>
                            {#if compareIdx !== null && candidates[compareIdx]}
                                <span class="ft__smaller ft__on-surface">#{compareIdx + 1}</span>
                            {/if}
                        </div>
                        {#if compareExcerpt}
                            <div class="ft__smaller lv-aiwiz-source-excerpt" data-lv="ai-source-excerpt">{compareExcerpt}</div>
                        {/if}
                        <div class="ft__smaller lv-aiwiz-source-full" data-lv="ai-source-full">{source}</div>
                    </aside>
                {/if}
                <div class="lv-aiwiz-review-main">
            <div class="lv-aiwiz-list">
                {#each visibleCandidates as { c, candIndex } (c.origIndex)}
                    <div class="lv-card2 lv-aiwiz-card" onfocusin={() => { compareIdx = candIndex; }}>
                        <label class="fn__flex" style="gap: var(--lv-sp-2); align-items: center">
                            <input type="checkbox" bind:checked={c.keep} disabled={creating || regenBusy !== null} />
                            <b class="ft__smaller">#{candIndex + 1}</b>
                            {#if c.typedType}
                                <LvChip tone="primary">{routedTypeLabel(c.typedType as any)}</LvChip>
                            {/if}
                            {#if c.d}
                                <LvChip tone={c.d === 3 ? "error" : c.d === 2 ? "warn" : "default"}>{c.d === 3 ? t.aiWizard.diffHard : c.d === 2 ? t.aiWizard.diffMid : t.aiWizard.diffEasy}</LvChip>
                            {/if}
                            {#each lintWarnings[candIndex] ?? [] as warn (warn)}
                                <LvChip tone="warn">{lintLabel(warn)}</LvChip>
                            {/each}
                            {#each draftIssues[candIndex] ?? [] as issue (issue)}
                                <LvChip tone="error">{issue === "empty-question" ? t.aiWizard.missingQuestion : issue === "empty-answer" ? t.aiWizard.missingAnswer : t.aiWizard.invalidMarkup}</LvChip>
                            {/each}
                            {#each gateIssues[candIndex] ?? [] as issue (issue)}
                                <LvChip tone="error">{issue === "duplicate-question" ? t.aiWizard.qualityDuplicate : issue === "answer-in-question" ? t.aiWizard.qualityLeak : issue === "multiple-questions" ? t.aiWizard.qualityMultiple : t.aiWizard.qualityTemplate}</LvChip>
                            {/each}
                            {#each scorecards[candIndex]?.dimensions ?? [] as dim (dim.key)}
                                {#if dim.score >= 1 && dim.key !== "cognitive" && dim.key !== "difficulty"}
                                    <!-- BU-13：问题维度 chip（1=提示 warn / 2=问题 error），点「卡面预览」看说明与建议 -->
                                    <LvChip tone={dim.score >= 2 ? "error" : "warn"}>{dimLabel(dim.key)} · {dim.score}</LvChip>
                                {/if}
                            {/each}
                            <div class="fn__flex-1"></div>
                            {#if scorecards[candIndex]?.assertionReport && scorecards[candIndex].assertionReport.unsupportedCount > 0}
                                <LvChip tone="warn">{t.aiWizard.assertionUnsupportedCount.replace("${n}", String(scorecards[candIndex].assertionReport.unsupportedCount))}</LvChip>
                            {/if}
                            {#if gateIssues[candIndex].length > 0}<LvChip tone="error">{t.aiWizard.qualityBlockStatus}</LvChip>{:else if c.review === "accepted"}<LvChip tone="primary">{t.aiWizard.reviewAccepted}</LvChip>{:else if c.review === "verified"}<LvChip tone="primary">{t.aiWizard.reviewVerified}</LvChip>{:else if c.review === "needsCheck"}<LvChip tone="warn">{t.aiWizard.reviewNeedsCheck}</LvChip>{:else if c.edited}<LvChip tone="warn">{t.aiWizard.editedReaccept}</LvChip>{/if}
                            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" title={t.aiWizard.cardPreview} onclick={() => { previewIdx = previewIdx === candIndex ? null : candIndex; compareIdx = candIndex; sourceOpen = true; }}><LvIcon name="eye" size={12} /> <span>{t.aiWizard.cardPreview}</span></button>
                            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" class:lv-aiwiz-regen-spinning={regenBusy === candIndex} title={restoredCandidates ? t.aiWizard.recoveredRegenHint : t.aiWizard.regenerate} aria-label={restoredCandidates ? t.aiWizard.recoveredRegenHint : t.aiWizard.regenerate} disabled={creating || regenBusy !== null || restoredCandidates || typedMode} onclick={() => regenerateCard(candIndex)}><span class:lv-aiwiz-regen-spin={regenBusy === candIndex}><LvIcon name="refresh" size={13} /></span></button>
                            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" title={t.aiWizard.removeCandidate} aria-label={t.aiWizard.removeCandidate} disabled={creating || regenBusy !== null} onclick={() => removeCandidate(candIndex)}><LvIcon name="close" size={13} /></button>
                        </label>
                        {#if regenBusy === candIndex}
                            <div class="lv-ai-thinking lv-ai-thinking--compact" role="status" aria-live="polite" style="margin: var(--lv-sp-2) 0; background: color-mix(in srgb, var(--b3-theme-surface) 95%, transparent); border: 1px solid var(--lv-border); border-radius: var(--lv-r-card, 12px);">
                                <div class="lv-ai-thinking__title">{tx("c1252_cards_0077", "正在重新生成 #")}{candIndex + 1}</div>
                                <div class="lv-ai-thinking__glow">
                                    <span class="lv-ai-thinking__icon">{regenProgress.stageIcon}</span>
                                </div>
                                <div class="lv-ai-thinking__stage">{regenProgress.stageText}</div>
                                <div class="lv-ai-thinking__timer">{tx("c1252_cards_0078", "已思考")} <b>{regenProgress.elapsedSec}</b> {tx("c1252_cards_0079", "秒")}</div>
                                <div class="lv-ai-thinking__progress"><div class="lv-ai-thinking__bar"></div></div>
                                <button type="button" class="b3-button b3-button--cancel lv-ai-thinking__cancel" onclick={cancelGeneration}>
                                    {tx("c1252_cards_0080", "取消生成")}
                                </button>
                            </div>
                        {/if}
                        <textarea class="b3-text-field fn__block" rows="2" bind:value={c.q} oninput={() => touchCandidate(candIndex)} disabled={creating || regenBusy !== null || typedMode} readonly={typedMode} placeholder={t.quickCardQ} aria-label={t.quickCardQ} spellcheck="false"></textarea>
                        <textarea class="b3-text-field fn__block" rows="2" bind:value={c.a} oninput={() => touchCandidate(candIndex)} disabled={creating || regenBusy !== null || typedMode} readonly={typedMode} placeholder={t.quickCardA} aria-label={t.quickCardA} spellcheck="false"></textarea>
                        {#if scorecards[candIndex]?.assertionReport && scorecards[candIndex].assertionReport.unsupportedCount > 0}
                            {@const unsupportedList = scorecards[candIndex].assertionReport.assertions.filter(a => a.status === "unsupported").map(a => a.text)}
                            <div class="ft__smaller" style="margin-top: 4px; padding: 4px 8px; border-radius: 4px; background: var(--lv-warn-soft); color: var(--lv-color-on-warning-soft); line-height: 1.5;" role="status">
                                {tx("c1252_cards_0081", "⚠️ 答案中有")} {scorecards[candIndex].assertionReport.unsupportedCount} {tx("c1252_cards_0082", "处表述在来源材料中未找到直接依据")}{#if unsupportedList.length > 0}：「{unsupportedList.slice(0, 2).join("；")}」{/if}{tx("c1252_cards_0083", "，建议对照来源核实或修改。")}
                            </div>
                        {/if}
                        <div class="fn__flex" style="gap: calc(var(--lv-space-unit) * 3); margin-top: 6px; flex-wrap: wrap;">
                            <button class="b3-button b3-button--small {c.review === 'accepted' ? 'lv-btn-primary' : ''}" disabled={creating || regenBusy !== null || draftIssues[candIndex].length > 0 || gateIssues[candIndex].length > 0} onclick={() => setReview(candIndex, "accepted")}>{c.review === "accepted" ? t.aiWizard.reviewAccepted : t.aiWizard.acceptVer}</button>
                            <button class="b3-button b3-button--small {c.review === 'verified' ? 'lv-btn-primary' : ''}" disabled={creating || regenBusy !== null} onclick={() => setReview(candIndex, "verified")}>{t.aiWizard.markVerified}</button>
                            <button class="b3-button b3-button--small {c.review === 'needsCheck' ? 'lv-btn-primary' : ''}" disabled={creating || regenBusy !== null} onclick={() => setReview(candIndex, "needsCheck")}>{t.aiWizard.markNeedsCheck}</button>
                            {#if (candidateSplits[candIndex]?.length ?? 0) >= 2}
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                    disabled={creating || regenBusy !== null || typedMode}
                                    title="将复合问答一键拆分为多张独立原子候选卡"
                                    onclick={() => splitCandidate(candIndex)}
                                >
                                    <LvIcon name="zap" size={12} />
                                    <span>{tx("c1252_cards_0084", "拆成")} {candidateSplits[candIndex].length} {tx("c1252_cards_0012", "张")}</span>
                                </button>
                            {/if}
                            <div class="fn__flex-1"></div>
                            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" title={t.aiWizard.compareSource ?? "对照原文"} onclick={() => { compareIdx = candIndex; sourceOpen = true; }}><LvIcon name="book" size={12} /> <span>{t.aiWizard.compareSource ?? "对照原文"}</span></button>
                            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" title={t.aiWizard.cardPreview} onclick={() => { previewIdx = previewIdx === candIndex ? null : candIndex; compareIdx = candIndex; sourceOpen = true; }}><LvIcon name="eye" size={12} /> <span>{t.aiWizard.cardPreview}</span></button>
                        </div>
                        {#if previewIdx === candIndex}
                            {@const rendered = renderUnifiedCardFace({ question: c.q, answer: c.a, template: faceTemplate, answerLabel: t.cardDetail?.answer ?? t.quickCardPreviewBack ?? "参考答案" })}
                            <!-- T03：实际卡面预览（接入统一卡面渲染管线，与复习端渲染一致） -->
                            <div class="lv-card2" style="padding: calc(var(--lv-space-unit) * 9) calc(var(--lv-space-unit) * 10); margin-top: 8px">
                                <div class="fn__flex between" style="align-items: center; margin-bottom: 8px">
                                    <div class="lv-eyebrow">{previewAnswerMap[candIndex] ? t.quickCardPreviewBack : t.quickCardPreviewFront}</div>
                                    <button class="b3-button b3-button--small lv-btn-ghost" onclick={() => (previewAnswerMap[candIndex] = !previewAnswerMap[candIndex])}>
                                        {previewAnswerMap[candIndex] ? t.quickCardHideAnswer : t.quickCardShowAnswer}
                                    </button>
                                </div>
                                <div class="lv-unified-face b3-typography" style="padding: var(--lv-sp-2) 0">
                                    {@html previewAnswerMap[candIndex] ? rendered.answerHtml : rendered.questionHtml}
                                </div>
                                {#if scorecards[candIndex]}
                                        <!-- BU-13：八维度评分卡（可解释问题 + 修复建议；综合分仅审阅提示，不入库资格由「已接受」决定） -->
                                        <div style="border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); padding-top: 12px; margin-top: calc(var(--lv-space-unit) * 6)">
                                            <div class="lv-eyebrow">{t.aiScore.title} · {scorecards[candIndex].composite}</div>
                                            <div style="margin-top: calc(var(--lv-space-unit) * 3); display: flex; flex-direction: column; gap: 4px">
                                                {#each scorecards[candIndex].dimensions as dim (dim.key)}
                                                    <div class="fn__flex" style="gap: calc(var(--lv-space-unit) * 4); align-items: baseline">
                                                        <span class="ft__smaller" style="min-width: 88px">{dimLabel(dim.key)}</span>
                                                        {#if dim.level}
                                                            <LvChip tone="default">{levelLabel(dim.level)}</LvChip>
                                                        {/if}
                                                        {#if dim.score > 0}
                                                            <span class="ft__smaller" style="color: var(--lv-color-warning)">{noteText(dim.noteKey)}</span>
                                                        {/if}
                                                        {#if dim.suggestKey}
                                                            <span class="ft__smaller ft__on-surface">{fixText(dim.suggestKey)}</span>
                                                        {/if}
                                                    </div>
                                                {/each}
                                            </div>
                                        </div>
                                    {/if}
                                    {#if scorecards[candIndex]?.assertionReport}
                                        {@const rep = scorecards[candIndex].assertionReport}
                                        <!-- BU-10 & docs/48：逐断言来源依据核验 -->
                                        <div style="border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); padding-top: 12px; margin-top: calc(var(--lv-space-unit) * 6)">
                                        <div class="fn__flex between" style="align-items: center; margin-bottom: 8px">
                                            <div class="lv-eyebrow">{t.aiWizard.assertionTitle}</div>
                                            <span class="ft__smaller ft__on-surface">{t.aiWizard.sourceTrustScore}: <strong>{rep.sourceTrustScore}%</strong></span>
                                        </div>
                                        <div style="display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 3)">
                                            {#each rep.assertions as ass, assertionIndex (assertionIndex)}
                                                <div class="lv-card2" style="padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 6); font-size: 12px; display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 2); border: 1px solid var(--lv-border); border-left: 3px solid {ass.status === 'supported' ? 'var(--lv-color-success)' : ass.status === 'partial' ? 'var(--lv-color-brand)' : 'var(--lv-color-warning)'}">
                                                    <div class="fn__flex between" style="align-items: baseline; gap: var(--lv-sp-2)">
                                                        <span style="font-weight: var(--lv-fw-medium); flex: 1">{ass.text}</span>
                                                        <LvChip tone={ass.status === "supported" ? "default" : ass.status === "partial" ? "primary" : "warn"}>
                                                            {ass.status === "supported" ? t.aiWizard.assertionSupported : ass.status === "partial" ? t.aiWizard.assertionPartial : t.aiWizard.assertionUnsupported}
                                                        </LvChip>
                                                    </div>
                                                    {#if ass.matchedSourceExcerpt}
                                                        <div class="ft__smaller ft__on-surface" style="padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline)) calc(var(--lv-space-unit) * 4); border-radius: 4px; background: var(--lv-surface-hover); opacity: 0.9; font-style: italic">
                                                            “{ass.matchedSourceExcerpt}”
                                                        </div>
                                                    {/if}
                                                </div>
                                            {/each}
                                        </div>
                                    </div>
                                {/if}
                                {#if (prov[candIndex]?.versions.length ?? 0) > 0}
                                    <!-- BU-15：版本链（ai 生成/user 编辑双轨；回到任意历史版本） -->
                                    <div style="border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); padding-top: 12px; margin-top: calc(var(--lv-space-unit) * 6)">
                                        <div class="lv-eyebrow">{t.aiScore.versions} · {prov[candIndex].versions.length}</div>
                                        <div style="margin-top: calc(var(--lv-space-unit) * 3); display: flex; flex-direction: column; gap: 4px">
                                            {#each [...prov[candIndex].versions].reverse() as v, vi (prov[candIndex].versions.length - 1 - vi)}
                                                <div class="fn__flex" style="gap: calc(var(--lv-space-unit) * 4); align-items: center">
                                                    <LvChip tone={v.via === "ai" ? "default" : "primary"}>{v.via === "ai" ? t.aiScore.viaAI : t.aiScore.viaUser}</LvChip>
                                                    <span class="ft__smaller" style="flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{v.q.slice(0, 40)}</span>
                                                    {#if v.q !== c.q || v.a !== c.a}
                                                        <button class="b3-button b3-button--small" disabled={creating || regenBusy !== null} onclick={() => restoreVersion(candIndex, v)}>{t.aiScore.restore}</button>
                                                    {/if}
                                                </div>
                                            {/each}
                                        </div>
                                    </div>
                                {/if}
                            </div>
                        {/if}
                    </div>
                {/each}
            </div>
                </div>
            </div>
            {#if errorMsg}
                <div class="fn__flex" style="align-items: center; gap: var(--lv-sp-2); flex-wrap: wrap; margin-bottom: var(--lv-sp-2)">
                    <div class="ft__smaller" style="color: var(--lv-color-danger); max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65);" role="alert" aria-live="assertive">{errorMsg}</div>
                    {#if aiFailure && errorMsg === aiFailure.message && aiFailure.action !== "none"}
                        {#if aiFailure.action === "retry"}
                            <button class="b3-button b3-button--text" disabled={busy || creating || regenBusy !== null} onclick={retryAi}>{t.aiError?.retry ?? "重试"}</button>
                        {:else if aiFailure.action === "settings" && openSettings}
                            <button class="b3-button b3-button--text" onclick={() => openSettings?.()}>{t.aiError?.openSettings ?? "打开 AI 设置"}</button>
                        {/if}
                    {/if}
                </div>
            {/if}
            {#if busy}
                <div class="ft__smaller ft__on-surface" role="status" style="margin-bottom: var(--lv-sp-2)">{t.aiWizard.generating}</div>
            {/if}
            <div class="fn__flex lv-aiwiz-actions lv-aiwiz-actions--step2" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-2)">
                <button
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={creating}
                    aria-keyshortcuts="Escape"
                    title={`${t.aiWizard.back} (Esc)`}
                    onclick={() => { cancelGeneration(); step = 1; }}
                >
                    <LvIcon name="chevron-left" size={12} /> <span>{t.aiWizard.back}</span>
                </button>
                <input
                    class="b3-text-field"
                    style="width: 180px"
                    placeholder={t.deckNewName}
                    aria-label={t.deckNewName}
                    bind:value={newName}
                    disabled={creating}
                    spellcheck="false"
                    autocomplete="off"
                    onkeydown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === "Enter" && canImport && !creating && regenBusy === null) {
                            e.preventDefault();
                            importCards();
                        }
                    }}
                />
                <select class="b3-select" style="max-width: 240px" bind:value={selected} disabled={creating || decks.length === 0} aria-label={t.deckPickerTitle}>
                    {#each deckOptions as d (d.id)}<option value={d.id}>{d.label}</option>{/each}
                </select>
                {#if decks.length === 0}
                    <span class="ft__smaller ft__on-surface">{t.quickCardNeedDeck}</span>
                {/if}
                <button
                    class="b3-button lv-btn-primary"
                    disabled={creating || regenBusy !== null || !canImport}
                    aria-busy={creating}
                    aria-keyshortcuts="Control+Enter Meta+Enter"
                    title={`${t.aiWizard.importReviewed} (Ctrl+Enter)`}
                    onclick={importCards}
                >
                    <LvIcon name="check" size={13} />
                    <span>{creating ? "…" : t.aiWizard.createAcceptedN.replace("${n}", String(acceptedCount))}</span>
                </button>
            </div>
        </div>
    {/if}
</div>

<style>
    .lv-aiwiz {
        padding: var(--lv-sp-4);
        /* 宽度交给对话框（860px 三栏工作台），不再自限 680 —— T02 来源/编辑/参数需要横向空间 */
        height: 100%;
        overflow: auto;
        box-sizing: border-box;

        :global(.lv-drag-over) {
            border-color: var(--b3-theme-primary) !important;
            background: color-mix(in srgb, var(--b3-theme-primary) 8%, transparent) !important;
            box-shadow: 0 0 0 2px color-mix(in srgb, var(--b3-theme-primary) 30%, transparent) !important;
        }

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .b3-text-field,
        .b3-select {
            touch-action: manipulation;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-color: var(--lv-color-brand);
            }
        }
    }
    .lv-aiwiz.lv-aiwiz-embedded {
        height: auto;
        overflow: visible;
        padding: 0;
        container: lv-aiwiz / inline-size;
    }
    @container lv-aiwiz (max-width: 740px) {
        .lv-wb { grid-template-columns: 1fr; }
    }
    .lv-aiwiz .lv-ob-head {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-aiwiz-resume {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        margin-bottom: var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-primary-softer, transparent);
        font-size: var(--lv-type-control-size);
    }
    .lv-aiwiz-resume-note {
        flex: 1 1 100%;
        min-width: 0;
        color: var(--lv-color-text-muted);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-aiwiz-config-notice {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-3);
        margin-bottom: var(--lv-sp-3);
        padding: 10px 14px;
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 35%, transparent);
        border-left: 3px solid var(--lv-color-warning);
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
    }
    .lv-aiwiz-config-notice-copy {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        flex: 1 1 260px;
        min-width: 0;
        color: var(--lv-color-warning);
        strong { display: block; font-size: var(--lv-type-control-size); color: var(--lv-color-text); }
        p { margin: 2px 0 0; font-size: var(--lv-type-meta-size); color: var(--lv-color-text-muted); line-height: 1.5; }
    }
    .lv-aiwiz-compare {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: var(--lv-sp-3);
        align-items: start;
    }
    .lv-aiwiz-compare--single { grid-template-columns: minmax(0, 1fr); }
    .lv-aiwiz-source-pane { position: sticky; top: 0; max-height: 52vh; overflow: auto; }
    .lv-aiwiz-source-excerpt { padding: 6px 8px; border-left: 3px solid var(--b3-theme-primary); background: var(--lv-surface-hover); white-space: pre-wrap; margin-bottom: 6px; }
    .lv-aiwiz-source-full { white-space: pre-wrap; line-height: 1.6; }
    .lv-aiwiz-list {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        max-height: 46vh;
        max-height: 46dvh;
        overflow: auto;
        margin-bottom: var(--lv-sp-2);
    }
    .lv-aiwiz-card {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        padding: var(--lv-sp-4);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        content-visibility: auto;
        contain-intrinsic-size: 0 160px;
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-1.5px);
            border-color: var(--lv-border-strong);
            box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        }
    }

    /* T02 完整工作面（docs/13 §4）：左=来源清单与载入，右=材料编辑与参数 */
    .lv-wb {
        display: grid;
        grid-template-columns: 240px minmax(0, 1fr);
        gap: var(--lv-sp-4);
        margin-bottom: var(--lv-sp-3);
        @media (max-width: 760px) { grid-template-columns: 1fr; }
    }
    .lv-wb-side { display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 2); align-items: stretch; }
    .lv-wb-side .lv-wb-load {
        width: 100%;
        text-align: left;
        /* 宿主 .b3-button 是 inline-flex 居中——覆盖对齐，文字靠左（text-align 对 flex 不生效） */
        justify-content: flex-start;
    }
    /* 笔记本载入组：卡片式堆叠，下拉与按钮各自拥有充足宽度 */
    .lv-wb-nb-card {
        display: flex;
        flex-direction: column;
        gap: 4px;
        width: 100%;
    }
    .lv-wb-nb-row {
        display: flex;
        gap: 4px;
        align-items: center;
    }
    .lv-wb-nb-select {
        flex: 1;
        min-width: 0;
        height: 28px;
        line-height: 26px;
        font-size: var(--lv-type-control-size);
        padding: 0 6px;
        box-sizing: border-box;
    }
    .lv-wb-nb-btn {
        flex: none;
        height: 28px;
        padding: 0 8px;
    }
    .lv-wb-chips { display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 2); margin-top: var(--lv-sp-1); }
    .lv-wb-chip {
        display: flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        font-size: var(--lv-type-meta-size);
        padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline)) calc(var(--lv-space-unit) * 3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-compact);
        background: var(--lv-surface-hover);
    }
    /* 来源条目动作（回源/禁止外发/移除）：统一 ghost 图形钮，muted→hover 强调 */
    .lv-wb-icon {
        flex: none;
        width: 28px;
        height: 28px;
        min-width: 28px;
        min-height: 28px;
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: none;
        background: transparent;
        border-radius: var(--lv-r-m, 6px);
        color: var(--lv-color-text-muted);
        opacity: 0.8;
        font-size: var(--lv-type-control-size);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: opacity var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);
        &:hover { opacity: 1; background: var(--lv-primary-soft); color: var(--lv-color-brand); }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
        @media (max-width: 540px) {
            width: 32px;
            height: 32px;
            min-width: 32px;
            min-height: 32px;
        }
    }
    .lv-wb-srcview {
        white-space: pre-wrap;
        max-height: 140px;
        overflow: auto;
        padding: calc(var(--lv-space-unit) * 4);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-compact);
        margin: calc((calc(var(--lv-space-unit) * 1)) * -1) 0 calc(var(--lv-space-unit) * 2);
    }
    /* 材料空态（R53 §3.9）：图标圈 + 指引 */
    .lv-wb-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 17) calc(var(--lv-space-unit) * 10);
        text-align: center;
    }
    .lv-wb-empty-icon {
        width: 48px;
        height: 48px;
        border-radius: var(--lv-r-circle);
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-title-size);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--lv-color-brand) 6%, transparent);
        border: 1px solid var(--lv-primary-border);
    }
    .lv-wb-empty-text {
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    /* T02：来源条目标签 = 查看原文按钮 */
    .lv-wb-view {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-align: left;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        padding: 0;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        &:hover { color: var(--lv-color-brand); }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    /* ① 左侧栏分组卡片化与排版对齐 */
    .lv-side-card {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 10px 12px;
        background: color-mix(in srgb, var(--lv-color-text) 3%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
    }
    .lv-side-head {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: var(--lv-type-smaller-size);
        font-weight: 600;
        color: var(--lv-color-text-muted);
        letter-spacing: 0.3px;
    }
    .lv-side-actions {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    .lv-side-sublabel {
        font-size: 12px;
        color: var(--lv-color-text-muted);
    }
    .lv-side-demo-grid {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
    }
    .lv-wb-demo-btn {
        flex: 1 1 calc(50% - 3px);
        min-width: 0;
        max-width: 100%;
        text-align: center;
        justify-content: center;
        font-size: 12px;
        padding: 4px 6px;
        white-space: normal;
        word-break: keep-all;
        line-height: 1.3;
    }

    .lv-wb-header {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: 6px;
    }
    .lv-wb-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text);
    }
    .lv-wb-textarea {
        font-size: var(--lv-type-control-size);
        line-height: 1.6;
        min-height: 200px;
        max-height: 400px;
        resize: vertical;
    }
    .lv-wb-meter-row {
        margin-top: 6px;
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
    }
    .lv-wb-meter-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 2px 8px;
        background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
        border-radius: var(--lv-r-pill);
    }
    .lv-wb-meter-note {
        color: var(--lv-color-text-muted);
    }
    .lv-wb-empty-actions {
        margin-top: 10px;
    }

    /* ② 参数区两行结构化布局 */
    .lv-aiwiz-params-card {
        margin-top: var(--lv-sp-3);
        padding: 12px 14px;
        background: color-mix(in srgb, var(--lv-color-text) 3%, var(--lv-color-surface));
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    .lv-params-major-row {
        display: grid;
        grid-template-columns: minmax(180px, 1.4fr) minmax(130px, 1fr) minmax(180px, 1.5fr);
        gap: var(--lv-sp-3);
        align-items: start;
        width: 100%;

        @media (max-width: 800px) {
            grid-template-columns: 1fr;
        }
    }
    .lv-params-minor-row {
        display: flex;
        align-items: flex-end;
        gap: var(--lv-sp-3);
        flex-wrap: wrap;
        width: 100%;
    }
    .lv-param-item {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
    }
    .lv-param-item--count,
    .lv-param-item--lang {
        flex: none;
    }
    .lv-param-label {
        font-size: 12px;
        color: var(--lv-color-text-muted);
        font-weight: 500;
        white-space: nowrap;
    }
    .lv-param-select {
        height: 30px;
        line-height: 28px;
        padding: 0 8px;
        font-size: var(--lv-type-control-size);
        width: 100%;
        box-sizing: border-box;
    }
    .lv-param-select-sm {
        height: 30px;
        line-height: 28px;
        padding: 0 8px;
        font-size: var(--lv-type-control-size);
        min-width: 90px;
        box-sizing: border-box;
    }
    .lv-param-desc {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--b3-theme-primary);
        font-size: var(--lv-type-smaller-size);
        line-height: 1.4;
        padding: 5px 10px;
        background: color-mix(in srgb, var(--b3-theme-primary) 8%, transparent);
        border-radius: var(--b3-border-radius);
        min-height: 30px;
        box-sizing: border-box;
    }
    .lv-candidate-search-row {
        margin-bottom: var(--lv-sp-2);
    }
    .lv-candidate-search-input {
        height: 28px;
        font-size: var(--lv-type-smaller-size);
    }
    .lv-aiwiz-regen-spin {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        animation: lvAiWizSpin 1s linear infinite;
    }
    @keyframes lvAiWizSpin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-aiwiz-regen-spin {
            animation: none;
        }
    }

    @media (max-width: 640px) {
        .lv-aiwiz:not(.lv-aiwiz-embedded) {
            padding: var(--lv-sp-3) var(--lv-sp-3) 0;
            display: flex;
            flex-direction: column;
            min-height: 0;

            .lv-aiwiz-step {
                flex: 1 1 auto;
                display: flex;
                flex-direction: column;
                min-height: 0;
            }
        }
        .lv-wb-textarea {
            min-height: 132px;
            font-size: 16px;
        }
        .lv-aiwiz-list {
            max-height: none;
            overflow: visible;
        }
        .lv-aiwiz-actions {
            position: sticky;
            bottom: 0;
            z-index: var(--lv-z-card-control);
            flex-wrap: wrap;
            background: var(--lv-color-surface);
            border-top: 1px solid var(--lv-border);
            padding: var(--lv-sp-2) 0 max(var(--lv-sp-2), env(safe-area-inset-bottom, 0px));
            margin-top: var(--lv-sp-2);

            .b3-button {
                min-height: 44px;
            }
            .lv-btn-primary {
                flex: 1 1 auto;
            }
        }
        .lv-aiwiz-actions--step2 {
            input.b3-text-field,
            select.b3-select {
                flex: 1 1 130px;
                min-width: 0;
                width: auto !important;
                max-width: none !important;
            }
        }
    }
.lv-chunk-progress {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
        margin: 0 0 var(--lv-sp-2);
        padding: var(--lv-sp-2);
    }
    .lv-chunk-progress__track {
        height: 6px;
        border-radius: var(--lv-r-pill, 999px);
        background: var(--lv-color-surface-subtle);
        overflow: hidden;
    }
    .lv-chunk-progress__fill {
        height: 100%;
        border-radius: var(--lv-r-pill, 999px);
        background: var(--lv-color-brand);
        transition: width var(--lv-motion-fast, 160ms) ease;
    }
    /* 闪卡-22：AI 制卡向导（制卡工作台 AI 模式）粗指针/窄屏全部可点控件 ≥44×44；桌面细指针不改。 */
    @media (max-width: 680px), (pointer: coarse) {
        .lv-aiwiz {
            button,
            .b3-button {
                min-height: 44px !important;
                min-width: 44px !important;
            }
            select.b3-select,
            input.b3-text-field {
                min-height: 44px !important;
            }
        }
    }
</style>
