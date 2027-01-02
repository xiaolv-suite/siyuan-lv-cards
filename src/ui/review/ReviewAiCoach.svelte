<script lang="ts">
    /**
     * WO-08 ②③④ 复习页 AI 陪练（按需触发 · 默认不出现 · 不自动外发）。
     *
     * 设计要点（验收口径）：
     * - 组件挂载时**不发任何请求**：只有一个「AI 陪练」按钮；面板默认关闭；
     * - 用户点开面板也不会自动请求：每一阶提示、费曼自检、错因追问、坏卡改写都必须再点一次；
     * - 3 阶提示逐阶揭示，已到第 3 阶不再请求；随时可关闭（关闭后不再发新请求）；
     * - 提示内容过防泄题检查，命中答案片段时屏蔽并如实提示「已屏蔽泄题片段」；
     * - 费曼自检只显示遗漏/模糊/追问，并明说「不评分、不改排期、不入库」；
     * - 坏卡改写先出逐行 diff，用户确认才写回；写回失败回滚，成功后提供「撤销」。
     *
     * 宿主接线（review.svelte 由其他工单持有，本单只提供组件）：
     *   <ReviewAiCoach card={{cardID, blockID, question, answer, sourceAnchor}}
     *     requestHint={...} requestFeynman={...} requestErrorCause={...} repair={...} />
     */
    import { onDestroy, untrack } from "svelte";
    import LvIcon from "../kit/LvIcon.svelte";
    import {
        HINT_STAGE_LABELS,
        buildErrorCauseProbePrompt,
        buildFeynmanPrompt,
        buildHintPrompt,
        closeCoachSession,
        coachCardKey,
        createCoachSession,
        markStageRevealed,
        nextHintStage,
        openCoachSession,
        parseErrorCauseProbe,
        parseFeynmanReview,
        parseHintResponse,
        type CoachCardContext,
        type CoachPrompt,
        type ErrorCauseProbe,
        type FeynmanReview,
        type HintStage,
        type HintStageResult,
    } from "@/core/ai/workflow/coach";
    import {
        RepairPolicyError,
        applyBadCardRepair,
        applyCardSourceRewrite,
        confirmBadCardRepair,
        createBlockRepairStorage,
        planBadCardRepair,
        planCardSourceRewrite,
        rollbackBadCardRepair,
        rollbackCardSourceRewrite,
        type BadCardDiff,
        type BadCardTarget,
        type CardSourceRewritePlan,
    } from "@/core/ai/workflow/bad-card-repair";
    import type { BatchRepairTransaction } from "@/core/maintenance-repair";

    interface RepairBridge {
        loadTarget: () => Promise<BadCardTarget>;
        /** 让 AI 生成改写后的卡面 Markdown（只提出建议，不写库）；插件卡源改写时给 pluginData */
        suggest: (target: BadCardTarget, options?: { signal?: AbortSignal }) => Promise<{ afterMarkdown: string; reason?: string; pluginData?: Record<string, unknown> }>;
        readMarkdown: (blockID: string) => Promise<string | null>;
        writeMarkdown: (blockID: string, markdown: string) => Promise<void>;
        writePluginData?: (sourceID: string, pluginData: Record<string, unknown>) => Promise<void>;
    }

    let {
        card,
        i18n = null,
        requestHint,
        requestFeynman,
        requestErrorCause,
        repair,
        configured = true,
        onOpenSettings,
    }: {
        card: CoachCardContext;
        i18n?: Record<string, any> | null;
        /** 注入真实 AI 调用（返回模型原文）；不注入=未配置，面板只给明确提示，不假成功 */
        requestHint?: (payload: CoachPrompt & { stage: HintStage }, options?: { signal?: AbortSignal }) => Promise<string>;
        requestFeynman?: (payload: CoachPrompt, options?: { signal?: AbortSignal }) => Promise<string>;
        requestErrorCause?: (payload: CoachPrompt, options?: { signal?: AbortSignal }) => Promise<string>;
        repair?: RepairBridge;
        configured?: boolean;
        onOpenSettings?: () => void;
    } = $props();

    const L = $derived({
        trigger: "AI 陪练",
        title: "AI 复习陪练",
        tabHints: "提示",
        tabFeynman: "费曼自检",
        tabCause: "错因追问",
        tabRepair: "修卡",
        close: "关闭",
        notConfigured: "AI 尚未配置：不会发送任何内容。请先在设置中配置 AI 通道后再使用陪练。",
        openSettings: "前往设置",
        hintIdle: "默认不显示提示。点一下才去请求，逐阶揭示，随时可关。",
        hintFirst: "请求第 1 阶提示",
        hintNext: "再来一阶（{n}/3）",
        hintDone: "已到第 3 阶，不再请求。",
        hintBlocked: "已屏蔽 {n} 处泄题片段（提示里原本含答案）",
        hintClosed: "已关闭提示：不会再有新请求。",
        feynmanPlaceholder: "用自己的话讲一遍这张卡（讲清楚「为什么/怎么用」）",
        feynmanSubmit: "检查我的讲解",
        feynmanNote: "只指出遗漏与模糊点：不评分、不改你的评分与复习安排、不会自动入库。",
        feynmanOmissions: "遗漏",
        feynmanAmbiguities: "模糊/不准确",
        feynmanQuestions: "值得追问",
        feynmanEmpty: "没有发现明显遗漏。",
        feynmanStripped: "已丢弃 {n} 个越权字段（评分/排期）",
        causePlaceholder: "写下你刚才的作答（可留空，只做排查）",
        causeSubmit: "帮我定位错因",
        causeSuspect: "疑似错因",
        repairLoad: "生成改写建议",
        repairConfirm: "确认写回",
        repairCancel: "取消",
        repairUndo: "撤销本次改写",
        repairApplied: "已写回（可撤销）",
        repairRolledBack: "已撤销，卡面恢复原样",
        repairPolicyBlocked: "该卡来自你的笔记原文：按数据零污染规则不能原地改写，请另存为新卡或在原文手动修改。",
        repairDiff: "改动预览",
        repairNoDiff: "没有可写回的改动。",
        repairSourceMode: "本卡是插件卡源：只改卡源数据，不改笔记原文。",
        loading: "正在请求…（消耗 AI 额度）",
        cancel: "取消请求",
        genericError: "请求失败",
        egress: "内容只在你点击后发送；去向与围栏由 AI 治理层决定。",
        // 宿主可注入 i18n.reviewAiCoach.* 覆盖任一条文案；缺省用内置中文
        ...((i18n?.reviewAiCoach as Record<string, string> | undefined) ?? {}),
    });

    let panelOpen = $state(false);
    let tab = $state<"hints" | "feynman" | "cause" | "repair">("hints");
    // svelte-ignore state_referenced_locally -- 只在初始化时按当前卡建会话；卡切换由下方 $effect 重置
    let session = $state(createCoachSession(card));
    let hints = $state<HintStageResult[]>([]);
    let hintBusy = $state(false);
    let hintError = $state("");
    let hintSeq = 0;
    let hintAbort: AbortController | null = null;

    let feynmanDraft = $state("");
    let feynmanBusy = $state(false);
    let feynmanError = $state("");
    let feynmanResult = $state<FeynmanReview | null>(null);
    let feynmanSeq = 0;
    let feynmanAbort: AbortController | null = null;

    let userAnswer = $state("");
    let causeBusy = $state(false);
    let causeError = $state("");
    let probes = $state<ErrorCauseProbe[]>([]);
    let causeSeq = 0;
    let causeAbort: AbortController | null = null;

    let repairTarget = $state<BadCardTarget | null>(null);
    let repairDiff = $state<BadCardDiff | null>(null);
    let repairSourcePlan = $state<CardSourceRewritePlan | null>(null);
    let repairTransaction = $state<BatchRepairTransaction | null>(null);
    let repairSite = $state<ReturnType<typeof planBadCardRepair> | null>(null);
    let repairMode = $state<"none" | "block" | "source">("none");
    let repairBusy = $state(false);
    let repairError = $state("");
    let repairMessage = $state("");
    let repairApplied = $state(false);
    let repairSeq = 0;
    let repairAbort: AbortController | null = null;
    let repairCardKey = "";

    function abortAndInvalidateInFlight() {
        hintSeq += 1;
        hintAbort?.abort();
        hintAbort = null;
        feynmanSeq += 1;
        feynmanAbort?.abort();
        feynmanAbort = null;
        causeSeq += 1;
        causeAbort?.abort();
        causeAbort = null;
        repairSeq += 1;
        repairAbort?.abort();
        repairAbort = null;
    }

    const disposes: (() => void)[] = [];
    onDestroy(() => {
        abortAndInvalidateInFlight();
        for (const dispose of disposes) dispose();
        disposes.length = 0;
    });

    /** 卡换了：中止在途请求、递增代次并重置会话与修复状态（仍不发请求）。关闭面板时也要清，
        否则切到卡 B 再打开会带着卡 A 的 repairSourcePlan，确认/撤销可能误改 A。 */
    $effect(() => {
        /* 必须用 coach.ts 的同一 key（stripFormatting + 120 字截断）：裸 question
           带 Markdown 或超长时永远不相等。读 session/panelOpen 要用 untrack，
           否则重赋 session 会再次触发本 effect（Svelte 5 死循环 P0）。 */
        const key = coachCardKey(card);
        if (untrack(() => session.cardKey) === key) return;
        abortAndInvalidateInFlight();
        const fresh = createCoachSession(card);
        session = untrack(() => panelOpen) ? openCoachSession(fresh) : fresh;
        hints = [];
        hintBusy = false;
        hintError = "";
        feynmanDraft = "";
        feynmanBusy = false;
        feynmanError = "";
        feynmanResult = null;
        probes = [];
        causeBusy = false;
        causeError = "";
        userAnswer = "";
        repairCardKey = "";
        repairTarget = null;
        repairDiff = null;
        repairSourcePlan = null;
        repairTransaction = null;
        repairSite = null;
        repairMode = "none";
        repairBusy = false;
        repairError = "";
        repairMessage = "";
        repairApplied = false;
    });

    function togglePanel() {
        if (panelOpen) {
            panelOpen = false;
            session = closeCoachSession(session);
        } else {
            panelOpen = true;
            session = openCoachSession(session);
        }
    }

    function closePanel() {
        panelOpen = false;
        session = closeCoachSession(session);
    }

    async function requestStage(stage: HintStage) {
        if (!requestHint || hintBusy) return;
        hintBusy = true;
        hintError = "";
        hintAbort?.abort();
        const ctrl = new AbortController();
        hintAbort = ctrl;
        const seq = ++hintSeq;
        const cardKey = session.cardKey;
        try {
            const raw = await requestHint({ ...buildHintPrompt(card, stage), stage }, { signal: ctrl.signal });
            if (seq !== hintSeq || session.cardKey !== cardKey) return;
            const parsed = parseHintResponse(raw, stage, card);
            hints = [...hints.filter(item => item.stage !== stage), parsed].sort((a, b) => a.stage - b.stage);
            session = markStageRevealed(session, stage);
        } catch (e) {
            if (seq !== hintSeq || session.cardKey !== cardKey) return;
            hintError = `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === hintSeq) {
                hintAbort = null;
                hintBusy = false;
            }
        }
    }

    function revealNextStage() {
        const stage = nextHintStage(session);
        if (stage) void requestStage(stage);
    }

    function cancelHint() {
        // 只让在途响应失效，不关闭会话：用户可能只是想停这一次请求
        hintSeq += 1;
        hintAbort?.abort();
        hintAbort = null;
        hintBusy = false;
    }

    async function submitFeynman() {
        if (!requestFeynman || feynmanBusy || !feynmanDraft.trim()) return;
        feynmanBusy = true;
        feynmanError = "";
        feynmanAbort?.abort();
        const ctrl = new AbortController();
        feynmanAbort = ctrl;
        const seq = ++feynmanSeq;
        const cardKey = session.cardKey;
        try {
            const raw = await requestFeynman(buildFeynmanPrompt(card, feynmanDraft), { signal: ctrl.signal });
            if (seq !== feynmanSeq || session.cardKey !== cardKey) return;
            feynmanResult = parseFeynmanReview(raw);
        } catch (e) {
            if (seq !== feynmanSeq || session.cardKey !== cardKey) return;
            feynmanError = `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === feynmanSeq) {
                feynmanAbort = null;
                feynmanBusy = false;
            }
        }
    }

    async function submitCauseProbe() {
        if (!requestErrorCause || causeBusy) return;
        causeBusy = true;
        causeError = "";
        causeAbort?.abort();
        const ctrl = new AbortController();
        causeAbort = ctrl;
        const seq = ++causeSeq;
        const cardKey = session.cardKey;
        try {
            const raw = await requestErrorCause(buildErrorCauseProbePrompt(card, {
                userAnswer: userAnswer.trim(),
                verdict: "unknown",
            }), { signal: ctrl.signal });
            if (seq !== causeSeq || session.cardKey !== cardKey) return;
            probes = parseErrorCauseProbe(raw);
            if (probes.length === 0) causeError = L.genericError;
        } catch (e) {
            if (seq !== causeSeq || session.cardKey !== cardKey) return;
            causeError = `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === causeSeq) {
                causeAbort = null;
                causeBusy = false;
            }
        }
    }

    async function buildRepairPlan() {
        if (!repair || repairBusy) return;
        repairBusy = true;
        repairError = "";
        repairMessage = "";
        repairApplied = false;
        repairCardKey = "";
        repairTransaction = null;
        repairSourcePlan = null;
        repairSite = null;
        repairMode = "none";
        repairAbort?.abort();
        const ctrl = new AbortController();
        repairAbort = ctrl;
        const seq = ++repairSeq;
        const cardKey = session.cardKey;
        try {
            const target = await repair.loadTarget();
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairTarget = target;
            if (target.target === "user-note") {
                throw new RepairPolicyError("user-markdown-forbidden", L.repairPolicyBlocked);
            }
            const suggestion = await repair.suggest(target, { signal: ctrl.signal });
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            if (target.target === "plugin-card-source") {
                const plan = planCardSourceRewrite({
                    sourceID: target.sourceID ?? "",
                    pluginData: target.pluginData ?? {},
                    patch: suggestion.pluginData ?? {},
                });
                repairSourcePlan = plan;
                repairDiff = plan.diff;
                repairMode = "source";
                repairMessage = plan.message;
                repairCardKey = cardKey;
                return;
            }
            const plan = planBadCardRepair([target], [{
                blockID: target.blockID,
                afterMarkdown: suggestion.afterMarkdown,
                ...(suggestion.reason ? { reason: suggestion.reason } : {}),
                expectedMarkdown: target.markdown,
            }]);
            repairDiff = plan.diffs[0] ?? null;
            repairMessage = plan.message;
            repairSite = plan;
            repairMode = "block";
            repairCardKey = cardKey;
        } catch (e) {
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairError = e instanceof RepairPolicyError && e.code === "user-markdown-forbidden"
                ? L.repairPolicyBlocked
                : `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === repairSeq) {
                repairAbort = null;
                repairBusy = false;
            }
        }
    }

    async function confirmRepair() {
        if (!repair || repairBusy) return;
        const cardKey = session.cardKey;
        if (!repairCardKey || repairCardKey !== cardKey) {
            repairError = "卡片已切换，请重新生成改写建议";
            return;
        }
        repairBusy = true;
        repairError = "";
        const seq = ++repairSeq;
        try {
            if (repairSourcePlan) {
                if (!repair.writePluginData) throw new RepairPolicyError("invalid-source-data", "宿主未提供卡源写入通道");
                await applyCardSourceRewrite(repairSourcePlan, { writePluginData: repair.writePluginData });
                if (seq !== repairSeq || session.cardKey !== cardKey) return;
                repairApplied = true;
                repairMessage = L.repairApplied;
                return;
            }
            if (!repairSite) return;
            const transaction = confirmBadCardRepair(repairSite, true);
            const storage = createBlockRepairStorage({
                readMarkdown: repair.readMarkdown,
                writeMarkdown: repair.writeMarkdown,
            });
            await applyBadCardRepair(transaction, storage);
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairTransaction = transaction;
            repairApplied = true;
            repairMessage = L.repairApplied;
        } catch (e) {
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairError = `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === repairSeq) repairBusy = false;
        }
    }

    async function undoRepair() {
        if (!repair || repairBusy) return;
        const cardKey = session.cardKey;
        if (!repairCardKey || repairCardKey !== cardKey) {
            repairError = "卡片已切换，无法撤销原卡改写";
            return;
        }
        repairBusy = true;
        repairError = "";
        const seq = ++repairSeq;
        try {
            if (repairSourcePlan) {
                if (!repair.writePluginData) throw new RepairPolicyError("invalid-source-data", "宿主未提供卡源写入通道");
                await rollbackCardSourceRewrite(repairSourcePlan, { writePluginData: repair.writePluginData });
            } else if (repairTransaction) {
                const storage = createBlockRepairStorage({
                    readMarkdown: repair.readMarkdown,
                    writeMarkdown: repair.writeMarkdown,
                });
                await rollbackBadCardRepair(repairTransaction, storage);
            }
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairApplied = false;
            repairMessage = L.repairRolledBack;
        } catch (e) {
            if (seq !== repairSeq || session.cardKey !== cardKey) return;
            repairError = `${L.genericError}：${e instanceof Error ? e.message : String(e ?? "")}`;
        } finally {
            if (seq === repairSeq) repairBusy = false;
        }
    }

    const canReveal = $derived(!session.closed && nextHintStage(session) !== null);
    const nextLabel = $derived.by(() => {
        const stage = nextHintStage(session);
        return stage === 1 ? L.hintFirst : stage ? L.hintNext.replace("{n}", String(stage)) : L.hintDone;
    });
    const leaksTotal = $derived(hints.reduce((sum, item) => sum + item.leaks.length, 0));
    const safePreview = $derived(repairDiff?.lines ?? []);
</script>

<div class="lv-coach" data-lv="review-ai-coach">
    <button
        type="button"
        class="b3-button b3-button--small b3-button--outline lv-coach__trigger"
        aria-expanded={panelOpen}
        aria-label={L.trigger}
        title={L.trigger}
        onclick={togglePanel}
    >
        <LvIcon name="lightbulb" size={12} />
        <span>{L.trigger}</span>
    </button>

    {#if panelOpen}
        <section class="lv-coach__panel" aria-label={L.title}>
            <header class="lv-coach__head">
                <strong class="lv-coach__title">{L.title}</strong>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small lv-btn-ghost" aria-label={L.close} onclick={closePanel}>
                    <LvIcon name="close" size={12} /> <span>{L.close}</span>
                </button>
            </header>

            {#if !configured}
                <div class="lv-coach__notice" role="status">
                    <span>{L.notConfigured}</span>
                    {#if onOpenSettings}
                        <button type="button" class="b3-button b3-button--small" onclick={onOpenSettings}>{L.openSettings}</button>
                    {/if}
                </div>
            {:else}
                <div class="lv-coach__tabs" role="tablist">
                    <button type="button" role="tab" aria-selected={tab === "hints"} class:is-active={tab === "hints"} onclick={() => (tab = "hints")}>{L.tabHints}</button>
                    <button type="button" role="tab" aria-selected={tab === "feynman"} class:is-active={tab === "feynman"} onclick={() => (tab = "feynman")}>{L.tabFeynman}</button>
                    <button type="button" role="tab" aria-selected={tab === "cause"} class:is-active={tab === "cause"} onclick={() => (tab = "cause")}>{L.tabCause}</button>
                    {#if repair}
                        <button type="button" role="tab" aria-selected={tab === "repair"} class:is-active={tab === "repair"} onclick={() => (tab = "repair")}>{L.tabRepair}</button>
                    {/if}
                </div>

                {#if tab === "hints"}
                    <div class="lv-coach__body" role="tabpanel">
                        <p class="lv-coach__hint-text">{L.hintIdle}</p>
                        {#each hints as item (item.stage)}
                            <article class="lv-coach__stage" data-stage={item.stage}>
                                <div class="lv-coach__stage-head">
                                    <span class="lv-coach__stage-label">{HINT_STAGE_LABELS[item.stage]}</span>
                                    {#if item.leaks.length > 0}
                                        <span class="lv-coach__leak" role="status">{L.hintBlocked.replace("{n}", String(item.leaks.length))}</span>
                                    {/if}
                                </div>
                                {#each item.questions as question (question)}
                                    <div class="lv-coach__question">· {question}</div>
                                {/each}
                                {#if item.hint}
                                    <div class="lv-coach__mnemonic">{item.hint}</div>
                                {/if}
                                {#if item.targetInsight}
                                    <div class="lv-coach__insight">{item.targetInsight}</div>
                                {/if}
                            </article>
                        {/each}
                        {#if leaksTotal > 0}
                            <div class="lv-coach__notice" role="status">{L.hintBlocked.replace("{n}", String(leaksTotal))}</div>
                        {/if}
                        {#if hintError}
                            <div class="lv-coach__error" role="alert">{hintError}</div>
                        {/if}
                        <div class="lv-coach__actions">
                            {#if hintBusy}
                                <span class="lv-coach__busy">{L.loading}</span>
                                <button type="button" class="b3-button b3-button--small b3-button--cancel" onclick={cancelHint}>{L.cancel}</button>
                            {:else if canReveal}
                                <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={revealNextStage}>{nextLabel}</button>
                            {:else}
                                <span class="lv-coach__hint-text">{L.hintDone}</span>
                            {/if}
                            {#if session.requestedStages.length > 0}
                                <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={closePanel}>{L.close}</button>
                            {/if}
                        </div>
                        {#if session.closed && session.requestedStages.length > 0}
                            <p class="lv-coach__hint-text">{L.hintClosed}</p>
                        {/if}
                    </div>
                {:else if tab === "feynman"}
                    <div class="lv-coach__body" role="tabpanel">
                        <textarea
                            class="b3-text-field fn__block lv-coach__textarea"
                            rows="4"
                            bind:value={feynmanDraft}
                            placeholder={L.feynmanPlaceholder}
                            aria-label={L.feynmanPlaceholder}
                            spellcheck="false"
                            disabled={feynmanBusy}
                        ></textarea>
                        <p class="lv-coach__hint-text">{L.feynmanNote}</p>
                        <div class="lv-coach__actions">
                            <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={feynmanBusy || !feynmanDraft.trim() || !requestFeynman} onclick={submitFeynman}>
                                {feynmanBusy ? L.loading : L.feynmanSubmit}
                            </button>
                        </div>
                        {#if feynmanError}
                            <div class="lv-coach__error" role="alert">{feynmanError}</div>
                        {/if}
                        {#if feynmanResult}
                            <div class="lv-coach__result" data-lv="feynman-result">
                                {#if feynmanResult.strippedFields.length > 0}
                                    <div class="lv-coach__leak" role="status">{L.feynmanStripped.replace("{n}", String(feynmanResult.strippedFields.length))}</div>
                                {/if}
                                <div class="lv-coach__section">
                                    <span class="lv-coach__section-title">{L.feynmanOmissions}</span>
                                    {#if feynmanResult.omissions.length === 0}
                                        <span class="lv-coach__hint-text">{L.feynmanEmpty}</span>
                                    {:else}
                                        {#each feynmanResult.omissions as item (item)}
                                            <div class="lv-coach__question">· {item}</div>
                                        {/each}
                                    {/if}
                                </div>
                                {#if feynmanResult.ambiguities.length > 0}
                                    <div class="lv-coach__section">
                                        <span class="lv-coach__section-title">{L.feynmanAmbiguities}</span>
                                        {#each feynmanResult.ambiguities as item (item)}
                                            <div class="lv-coach__question">· {item}</div>
                                        {/each}
                                    </div>
                                {/if}
                                {#if feynmanResult.followUpQuestions.length > 0}
                                    <div class="lv-coach__section">
                                        <span class="lv-coach__section-title">{L.feynmanQuestions}</span>
                                        {#each feynmanResult.followUpQuestions as item (item)}
                                            <div class="lv-coach__question">· {item}</div>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        {/if}
                    </div>
                {:else if tab === "cause"}
                    <div class="lv-coach__body" role="tabpanel">
                        <textarea
                            class="b3-text-field fn__block lv-coach__textarea"
                            rows="3"
                            bind:value={userAnswer}
                            placeholder={L.causePlaceholder}
                            aria-label={L.causePlaceholder}
                            spellcheck="false"
                            disabled={causeBusy}
                        ></textarea>
                        <div class="lv-coach__actions">
                            <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={causeBusy || !requestErrorCause} onclick={submitCauseProbe}>
                                {causeBusy ? L.loading : L.causeSubmit}
                            </button>
                        </div>
                        {#if causeError}
                            <div class="lv-coach__error" role="alert">{causeError}</div>
                        {/if}
                        {#each probes as probe, probeIndex (probeIndex)}
                            <article class="lv-coach__stage">
                                <div class="lv-coach__question">{probe.question}</div>
                                {#if probe.suspectedCause}
                                    <div class="lv-coach__insight">{L.causeSuspect}：{probe.suspectedCause}</div>
                                {/if}
                                {#if probe.options.length > 0}
                                    <div class="lv-coach__chips">
                                        {#each probe.options as option (option)}
                                            <span class="lv-coach__chip">{option}</span>
                                        {/each}
                                    </div>
                                {/if}
                                {#if probe.remedy}
                                    <div class="lv-coach__hint-text">{probe.remedy}</div>
                                {/if}
                            </article>
                        {/each}
                    </div>
                {:else if tab === "repair" && repair}
                    <div class="lv-coach__body" role="tabpanel">
                        <div class="lv-coach__actions">
                            <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={repairBusy} onclick={buildRepairPlan}>
                                {repairBusy ? L.loading : L.repairLoad}
                            </button>
                            {#if repairApplied}
                                <button type="button" class="b3-button b3-button--small b3-button--cancel" disabled={repairBusy} onclick={undoRepair}>{L.repairUndo}</button>
                            {:else if repairDiff && repairDiff.lines.length > 0}
                                <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={repairBusy} onclick={confirmRepair}>{L.repairConfirm}</button>
                            {/if}
                        </div>
                        {#if repairMessage}
                            <p class="lv-coach__hint-text" role="status">{repairMessage}</p>
                        {/if}
                        {#if repairDiff?.blockID?.startsWith("lv") || repairMode === "source"}
                            <p class="lv-coach__hint-text">{L.repairSourceMode}</p>
                        {/if}
                        {#if repairError}
                            <div class="lv-coach__error" role="alert">{repairError}</div>
                        {/if}
                        {#if repairDiff}
                            <div class="lv-coach__diff" aria-label={L.repairDiff}>
                                <div class="lv-coach__section-title">{L.repairDiff}</div>
                                {#each safePreview as line, lineIndex (lineIndex)}
                                    <div class="lv-coach__diff-line" data-kind={line.kind}>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "} {line.text}</div>
                                {/each}
                                {#if repairDiff.truncated}
                                    <div class="lv-coach__hint-text">…</div>
                                {/if}
                            </div>
                        {:else if repairTarget}
                            <p class="lv-coach__hint-text">{L.repairNoDiff}</p>
                        {/if}
                    </div>
                {/if}
                <p class="lv-coach__egress">{L.egress}</p>
            {/if}
        </section>
    {/if}
</div>

<style>
    .lv-coach {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        max-width: 100%;
    }
    .lv-coach__trigger {
        align-self: flex-start;
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-1);
        min-height: 32px;
    }
    /* topic#149：移动/粗指针下 AI 陪练按钮真实盒模型 ≥44×44（需压过全局 .b3-button.b3-button--small 32px 特异性） */
    .lv-coach__panel {
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-card, 12px);
        background: var(--lv-color-surface);
        padding: var(--lv-sp-3);
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        box-shadow: var(--lv-shadow-sm, 0 1px 2px color-mix(in srgb, var(--lv-color-text) 8%, transparent));
    }
    .lv-coach__head {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
    }
    .lv-coach__title {
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-semibold, 600);
    }
    .lv-coach__tabs {
        display: flex;
        gap: var(--lv-sp-1);
        flex-wrap: wrap;
    }
    .lv-coach__tabs button {
        border: 1px solid var(--lv-border);
        background: transparent;
        border-radius: var(--lv-r-pill, 999px);
        padding: var(--lv-sp-1) var(--lv-sp-3);
        font-size: var(--lv-type-caption-size);
        min-height: 32px;
        cursor: pointer;
        color: var(--lv-color-text);
    }
    .lv-coach__tabs button.is-active {
        border-color: var(--lv-color-brand);
        color: var(--lv-color-brand);
        background: var(--lv-color-brand-soft, color-mix(in srgb, var(--lv-color-brand) 12%, transparent));
    }
    .lv-coach__body {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }
    .lv-coach__hint-text,
    .lv-coach__egress {
        margin: 0;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        line-height: var(--lv-lh-meta, 1.5);
    }
    .lv-coach__stage {
        border: 1px solid var(--lv-border);
        border-left: 3px solid var(--lv-color-brand);
        border-radius: var(--lv-r-sm, 8px);
        padding: var(--lv-sp-2);
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
        background: var(--lv-color-surface-subtle);
    }
    .lv-coach__stage-head {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
    }
    .lv-coach__stage-label {
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold, 600);
        color: var(--lv-color-brand);
    }
    .lv-coach__question {
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-lh-reading, 1.6);
    }
    .lv-coach__mnemonic {
        font-size: var(--lv-type-body-size);
        color: var(--lv-color-text);
        background: var(--lv-surface-hover);
        border-radius: var(--lv-r-sm, 8px);
        padding: var(--lv-sp-1) var(--lv-sp-2);
    }
    .lv-coach__insight {
        font-size: var(--lv-type-caption-size);
        color: var(--lv-color-text-muted);
    }
    .lv-coach__leak {
        color: var(--lv-color-warning);
        font-size: var(--lv-type-caption-size);
    }
    .lv-coach__notice {
        display: flex;
        gap: var(--lv-sp-2);
        align-items: center;
        flex-wrap: wrap;
        border: 1px dashed var(--lv-border);
        border-radius: var(--lv-r-sm, 8px);
        padding: var(--lv-sp-2);
        font-size: var(--lv-type-caption-size);
        color: var(--lv-color-text-muted);
    }
    .lv-coach__error {
        color: var(--lv-color-danger);
        font-size: var(--lv-type-caption-size);
        line-height: var(--lv-lh-meta, 1.5);
    }
    .lv-coach__actions {
        display: flex;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        align-items: center;
    }
    .lv-coach__busy {
        font-size: var(--lv-type-caption-size);
        color: var(--lv-color-text-muted);
    }
    .lv-coach__textarea {
        min-height: 88px;
        resize: vertical;
    }
    .lv-coach__result {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-sm, 8px);
        padding: var(--lv-sp-2);
    }
    .lv-coach__section {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-1);
    }
    .lv-coach__section-title {
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-semibold, 600);
        color: var(--lv-color-text-muted);
    }
    .lv-coach__chips {
        display: flex;
        gap: var(--lv-sp-1);
        flex-wrap: wrap;
    }
    .lv-coach__chip {
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill, 999px);
        padding: 0 var(--lv-sp-2);
        font-size: var(--lv-type-caption-size);
    }
    .lv-coach__diff {
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-sm, 8px);
        padding: var(--lv-sp-2);
        max-height: 260px;
        overflow: auto;
        font-family: var(--b3-font-family-code, monospace);
        font-size: var(--lv-type-caption-size);
        display: flex;
        flex-direction: column;
        gap: 1px;
    }
    .lv-coach__diff-line {
        white-space: pre-wrap;
        word-break: break-word;
        line-height: var(--lv-lh-meta, 1.5);
    }
    .lv-coach__diff-line[data-kind="add"] {
        color: var(--lv-color-success);
        background: var(--lv-success-soft, color-mix(in srgb, var(--lv-color-success) 10%, transparent));
    }
    .lv-coach__diff-line[data-kind="del"] {
        color: var(--lv-color-danger);
        background: var(--lv-danger-soft, color-mix(in srgb, var(--lv-color-danger) 10%, transparent));
    }
    @media (max-width: 740px), (pointer: coarse) {
        .lv-coach__panel {
            padding: var(--lv-sp-2);
        }
        .lv-coach__tabs button,
        .lv-coach__trigger,
        .lv-coach__actions button {
            min-height: 44px !important;
        }
        .b3-button.lv-coach__trigger {
            height: auto !important;
            min-width: 44px;
        }
    }
    @media (max-width: 420px) {
        .lv-coach__tabs {
            flex-wrap: nowrap;
            overflow-x: auto;
        }
        .lv-coach__tabs button {
            flex: 0 0 auto;
        }
    }
</style>
