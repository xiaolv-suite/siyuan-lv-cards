<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    type StudioSource = { label: string; content: string; docId?: string; nbId?: string; inboxId?: string };
    type InboxRequest = { id: number; sources: StudioSource[]; onImportComplete: (ids: string[]) => void };
    type ViewMount = (component: any, target: HTMLElement, props: Record<string, any>) => { destroy(): void };
    type LoadedView = { Component: any; props: Record<string, any>; mount?: ViewMount };

    let {
        i18n,
        aiConfigured = false,
        aiEffectiveMode = undefined,
        aiAutoFallback = false,
        aiFallbackReason = undefined,
        openSettings,
        loadWizard,
        loadQuickCard,
        openDrill,
        openOnboarding,
        inboxRequest,
        extractRequest = null,
        isActive = false,
        manualRequest = 0,
        aiRequest = 0,
        recoveryJobId = "",
    }: {
        i18n: any;
        aiConfigured?: boolean;
        /** topic#136：当前有效 AI 模式（custom 缺配置自动回退时为 siyuan） */
        aiEffectiveMode?: "siyuan" | "custom";
        /** topic#136：是否由 custom 缺配置自动回退到思源内置 AI */
        aiAutoFallback?: boolean;
        aiFallbackReason?: "key-missing" | "endpoint-missing";
        openSettings?: () => void;
        loadWizard?: (sources?: StudioSource[], onImportComplete?: (ids: string[]) => void, recoveryJobId?: string) => Promise<LoadedView>;
        loadQuickCard?: () => Promise<LoadedView>;
        openDrill?: () => void;
        openOnboarding: () => void;
        inboxRequest?: InboxRequest | null;
        /** WO-09：用户确认过的粗摘录 → 送 AI 精炼再制卡（未注入时行为与旧版一致） */
        extractRequest?: InboxRequest | null;
        isActive?: boolean;
        manualRequest?: number;
        aiRequest?: number;
        recoveryJobId?: string;
    } = $props();

    // The hub keeps this component mounted when navigation changes, so an unfinished draft stays in memory.
    let mode = $state<"manual" | "ai">("manual");
    let QuickCard = $state<any>(null);
    let quickCardProps = $state<Record<string, any>>({});
    let quickCardMount = $state<ViewMount | null>(null);
    let quickCardHost = $state<HTMLElement | null>(null);
    let AIWizard = $state<any>(null);
    let aiWizardProps = $state<Record<string, any>>({});
    let aiWizardMount = $state<ViewMount | null>(null);
    let aiWizardHost = $state<HTMLElement | null>(null);
    let loading = $state(false);
    let error = $state("");
    let pendingRequest = $state<InboxRequest | null>(null);
    let pendingRecoveryJobId = $state("");
    let handledInboxRequest = 0;
    let handledExtractRequest = 0;
    let wizardRun = $state(0);
    let handledManualRequest = 0;
    let handledAiRequest = 0;
    let initialLoadStarted = false;
    let disposed = false;
    let pendingMode = $state<"manual" | "ai" | null>(null);
    // The hub chunk and dialogs chunk have separate Svelte runtimes. Keep the
    // returned handles outside reactive state; only the host DOM node is reactive.
    let quickCardHandle: { destroy(): void } | null = null;
    let aiWizardHandle: { destroy(): void } | null = null;

    $effect(() => {
        const host = quickCardHost;
        const Component = QuickCard;
        const mount = quickCardMount;
        if (!host || !Component || !mount) return;
        quickCardHandle?.destroy();
        quickCardHandle = mount(Component, host, {
            ...quickCardProps,
            embedded: true,
            onClose: () => (mode = "manual"),
        });
        return () => {
            quickCardHandle?.destroy();
            quickCardHandle = null;
        };
    });

    $effect(() => {
        const host = aiWizardHost;
        const Component = AIWizard;
        const mount = aiWizardMount;
        if (!host || !Component || !mount) return;
        aiWizardHandle?.destroy();
        aiWizardHandle = mount(Component, host, {
            ...aiWizardProps,
            embedded: true,
            closeLabel: i18n.hubStudioReturnManual ?? "返回手工制卡",
            onClose: () => (mode = "manual"),
        });
        return () => {
            aiWizardHandle?.destroy();
            aiWizardHandle = null;
        };
    });

    onDestroy(() => {
        disposed = true;
        quickCardHandle?.destroy();
        aiWizardHandle?.destroy();
    });

    async function startManual() {
        error = "";
        mode = "manual";
        if (!QuickCard) {
            if (loading) { pendingMode = "manual"; return; }
            if (!loadQuickCard) {
                error = i18n.hubStudioManualUnavailable ?? "手工制卡暂不可用，请重新打开插件后重试。";
                return;
            }
            loading = true;
            try {
                const view = await loadQuickCard();
                if (disposed) return;
                QuickCard = view.Component;
                quickCardProps = view.props;
                quickCardMount = view.mount ?? null;
            } catch (e: any) {
                if (disposed) return;
                error = sanitizeLvUserError(e);
            } finally {
                if (!disposed) loading = false;
            }
        }
    }

    async function startAI(sources?: StudioSource[], onImportComplete?: (ids: string[]) => void) {
        error = "";
        if (AIWizard && (!sources || sources.length === 0) && !onImportComplete) {
            mode = "ai";
            return;
        }
        mode = "ai";
        if (loading) { pendingMode = "ai"; return; }
        if (!loadWizard) {
            error = i18n.hubStudioAIUnavailable ?? "AI 制卡暂不可用，可先使用手工制卡。";
            return;
        }
        loading = true;
        try {
            const view = await loadWizard(sources, onImportComplete);
            if (disposed) return;
            AIWizard = view.Component;
            aiWizardProps = view.props;
            aiWizardMount = view.mount ?? null;
            wizardRun++;
        } catch (e: any) {
            if (disposed) return;
            error = sanitizeLvUserError(e);
        } finally {
            if (!disposed) loading = false;
        }
    }

    async function startRecovery(jobId: string) {
        error = "";
        mode = "ai";
        if (!loadWizard) {
            error = i18n.hubStudioAIUnavailable ?? "AI 制卡暂不可用，可先使用手工制卡。";
            return;
        }
        if (loading) return;
        loading = true;
        try {
            const view = await loadWizard(undefined, undefined, jobId);
            if (disposed) return;
            AIWizard = view.Component;
            aiWizardProps = view.props;
            aiWizardMount = view.mount ?? null;
            wizardRun++;
            pendingRecoveryJobId = "";
        } catch (e: any) {
            if (disposed) return;
            error = sanitizeLvUserError(e);
        } finally {
            if (!disposed) loading = false;
        }
    }

    function requestRecovery(jobId: string) {
        if (AIWizard || loading) {
            pendingRecoveryJobId = jobId;
            mode = "ai";
            return;
        }
        void startRecovery(jobId);
    }

    function applyPendingRequest() {
        const request = pendingRequest;
        if (!request) return;
        pendingRequest = null;
        void startAI(request.sources, request.onImportComplete);
    }

    $effect(() => {
        if (pendingRecoveryJobId && !AIWizard && !loading) {
            const jobId = pendingRecoveryJobId;
            pendingRecoveryJobId = "";
            void startRecovery(jobId);
        }
    });

    $effect(() => {
        const request = pendingMode;
        if (!request || loading) return;
        pendingMode = null;
        if (request === "manual") void startManual();
        else void startAI();
    });

    $effect(() => {
        const request = pendingRequest;
        if (request && !AIWizard && !loading) {
            pendingRequest = null;
            void startAI(request.sources, request.onImportComplete);
        }
    });

    $effect(() => {
        if (isActive && !initialLoadStarted && manualRequest <= 0 && aiRequest <= 0 && !inboxRequest) {
            initialLoadStarted = true;
            void startManual();
        }
    });

    $effect(() => {
        const request = manualRequest;
        if (request > 0 && request !== handledManualRequest) {
            handledManualRequest = request;
            void startManual();
        }
    });

    $effect(() => {
        const request = aiRequest;
        if (request > 0 && request !== handledAiRequest) {
            handledAiRequest = request;
            if (recoveryJobId) requestRecovery(recoveryJobId);
            else void startAI();
        }
    });

    $effect(() => {
        const request = inboxRequest;
        if (!request || request.id === handledInboxRequest) return;
        handledInboxRequest = request.id;
        error = "";
        mode = "ai";
        if (AIWizard || loading) {
            pendingRequest = request;
        } else {
            void startAI(request.sources, request.onImportComplete);
        }
    });

    // WO-09：渐进阅读里「确认过的粗摘录」由宿主转成精炼请求，复用同一套 AI 制卡通道；
    // 未注入 extractRequest 时完全不改变工作台行为。
    $effect(() => {
        const request = extractRequest;
        if (!request || request.id === handledExtractRequest) return;
        handledExtractRequest = request.id;
        error = "";
        mode = "ai";
        if (AIWizard || loading) {
            pendingRequest = request;
        } else {
            void startAI(request.sources, request.onImportComplete);
        }
    });

    function onKeydown(e: KeyboardEvent) {
        // 2026-11-21 走查修复：常驻面板（hub 仅以 hidden 切换）的全局快捷键原先无可见性守卫，
        // 在 hub 任意页签按 1/2 会在后台静默切模式并吞键。非激活态直接放行。
        if (!isActive) return;
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
        if (e.target instanceof HTMLSelectElement) return;
        if (e.key === "1" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            void startManual();
        } else if (e.key === "2" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            void startAI();
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="lv-r54-workbench lv-studio">
    <div class="lv-studio-heading">
        <div class="lv-eyebrow">{i18n.hubStudioEyebrow ?? "制卡工作台"}</div>
        <h2>{mode === "manual" ? (i18n.hubStudioManualTitle ?? "先写一张清楚的卡") : (i18n.aiWizardTitle ?? "AI 制卡")}</h2>
        <p>
            {mode === "manual"
                ? (i18n.hubStudioManualDesc ?? "先写一个清楚的问题，再补上可以核对的答案。")
                : aiConfigured
                    ? (aiAutoFallback
                        ? (aiFallbackReason === "endpoint-missing"
                            ? (i18n.aiAutoFallbackEndpointTitle ?? "当前自动使用思源内置 AI（原自定义端点未填写）")
                            : (i18n.aiAutoFallbackKeyTitle ?? "当前自动使用思源内置 AI（原自定义端点缺 Key）"))
                        : (i18n.hubStudioAIConfiguredHint ?? "生成前仍可检查材料、来源和外发范围。"))
                    : (i18n.hubStudioAIHint ?? "AI 尚未配置也可先手工制卡；生成前会提示配置条件。")}
        </p>
    </div>
    <div class="lv-studio-toolbar">
        <div class="lv-studio-modes" role="group" aria-label={i18n.hubStudioModeLabel ?? "制卡方式"}>
            <button
                class="b3-button lv-studio-mode-btn"
                class:lv-studio-mode-active={mode === "manual"}
                aria-pressed={mode === "manual"}
                aria-keyshortcuts="1"
                title={`${i18n.hubStudioManualKicker ?? "手工制卡"} (1)`}
                disabled={loading}
                onclick={startManual}
            >
                <LvIcon name="edit" size={13} />
                <span>{i18n.hubStudioManualKicker ?? "手工制卡"}</span>
            </button>
            <button
                class="b3-button lv-studio-mode-btn"
                class:lv-studio-mode-active={mode === "ai"}
                aria-pressed={mode === "ai"}
                aria-keyshortcuts="2"
                title={`${i18n.hubStudioAICicker ?? "AI 辅助"} (2)`}
                disabled={loading}
                onclick={() => startAI()}
            >
                <LvIcon name="zap" size={13} />
                <span>{i18n.hubStudioAICicker ?? "AI 辅助"}</span>
            </button>
        </div>
        <div class="lv-studio-tools">
            {#if openDrill}
                <button
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    title={i18n.authoringDrillOpen ?? "修卡演练"}
                    aria-label={i18n.authoringDrillOpen ?? "修卡演练"}
                    onclick={() => openDrill?.()}
                >
                    <LvIcon name="graduation" size={13} />
                    <span>{i18n.authoringDrillOpen ?? "修卡演练"}</span>
                </button>
            {/if}
            <button
                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                title={i18n.hubStudioOnboarding ?? "上手与示例"}
                aria-label={i18n.hubStudioOnboarding ?? "上手与示例"}
                onclick={openOnboarding}
            >
                <LvIcon name="lightbulb" size={13} />
                <span>{i18n.hubStudioOnboarding ?? "上手与示例"}</span>
            </button>
        </div>
    </div>

    {#if mode === "ai" && aiConfigured && aiAutoFallback}
        <div class="lv-studio-ai-notice" role="status" data-ai-effective-mode={aiEffectiveMode ?? "siyuan"}>
            <div class="lv-studio-ai-notice-copy">
                <LvIcon name="zap" size={15} />
                <div>
                    <strong>{aiFallbackReason === "endpoint-missing"
                        ? (i18n.aiAutoFallbackEndpointTitle ?? "当前自动使用思源内置 AI（原自定义端点未填写）")
                        : (i18n.aiAutoFallbackKeyTitle ?? "当前自动使用思源内置 AI（原自定义端点缺 Key）")}</strong>
                    <p>{i18n.aiAutoFallbackDesc ?? "自定义端点、模型与已保存设置保持不变；补全自定义配置后会自动恢复自定义直连，也可在设置中手动切到内置 AI。"}</p>
                </div>
            </div>
            {#if openSettings}
                <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={() => openSettings?.()}>
                    <LvIcon name="settings" size={13} />
                    <span>{i18n.aiNotConfiguredAction ?? "前往设置配置"}</span>
                </button>
            {/if}
        </div>
    {:else if mode === "ai" && !aiConfigured}
        <div class="lv-studio-ai-notice" role="status">
            <div class="lv-studio-ai-notice-copy">
                <LvIcon name="warning" size={15} />
                <div>
                    <strong>{i18n.aiNotConfiguredTitle ?? "尚未配置 AI 模型或 API 密钥"}</strong>
                    <p>{i18n.aiNotConfiguredDesc ?? "请先在设置中选择思源内置 AI 或填写自定义服务商密钥后再生成；也可随时切换回「手工制卡」离线制卡。"}</p>
                </div>
            </div>
            {#if openSettings}
                <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={() => openSettings?.()}>
                    <LvIcon name="settings" size={13} />
                    <span>{i18n.aiNotConfiguredAction ?? "前往设置配置"}</span>
                </button>
            {/if}
        </div>
    {/if}

    {#if error}<div class="lv-studio-error" role="alert" aria-live="assertive">{i18n.hubStudioLoadError ?? "工作台打开失败"}：{error}</div>{/if}

    {#if pendingRecoveryJobId}
        <div class="lv-studio-replace" role="status">
            <div class="lv-studio-replace-copy">
                <strong>{i18n.hubStudioRecoveryReplaceTitle ?? "恢复审核会替换当前 AI 草稿"}</strong>
                <p>{i18n.hubStudioRecoveryReplaceBody ?? "当前草稿仍保留在此工作台。确认后才载入已保存的候选卡。"}</p>
            </div>
            <button class="b3-button lv-btn-primary" disabled={loading} onclick={() => startRecovery(pendingRecoveryJobId)}>{i18n.hubStudioRecoveryReplaceAction ?? "载入候选审核"}</button>
            <button class="b3-button b3-button--text" disabled={loading} onclick={() => (pendingRecoveryJobId = "")}>{i18n.hubStudioKeepDraft ?? "保留当前草稿"}</button>
        </div>
    {/if}

    {#if mode === "manual" && loading && !QuickCard}
        <div class="lv-studio-loading" role="status" aria-busy="true">{i18n.hubStudioLoading ?? "正在打开手工制卡…"}</div>
    {/if}

    {#if mode === "ai" && loading && !AIWizard}
        <div class="lv-studio-loading" role="status" aria-busy="true">{i18n.hubStudioLoading ?? "正在打开…"}</div>
    {/if}

    {#if QuickCard}
        <section hidden={mode !== "manual"} class="lv-studio-tool">
            {#if quickCardMount}
                <div bind:this={quickCardHost}></div>
            {:else}
                <QuickCard {...quickCardProps} embedded={true} onClose={() => (mode = "manual")} />
            {/if}
        </section>
    {/if}

    {#if AIWizard}
        <section hidden={mode !== "ai"} class="lv-studio-tool">
            {#if pendingRequest}
                <div class="lv-studio-replace" role="status">
                    <div class="lv-studio-replace-copy">
                        <strong>{i18n.hubStudioReplaceTitle ?? "收件箱材料已就绪"}</strong>
                        <p>{i18n.hubStudioReplaceBody?.replace("${n}", String(pendingRequest.sources.length)) ?? `将载入 ${pendingRequest.sources.length} 条来源，并替换当前 AI 草稿。`}</p>
                    </div>
                    <button class="b3-button lv-btn-primary" disabled={loading} onclick={applyPendingRequest}>{i18n.hubStudioReplaceAction ?? "替换并载入"}</button>
                    <button class="b3-button b3-button--text" onclick={() => (pendingRequest = null)}>{i18n.hubStudioKeepDraft ?? "保留当前草稿"}</button>
                </div>
            {/if}
            {#key wizardRun}
                {#if aiWizardMount}
                    <div bind:this={aiWizardHost}></div>
                {:else}
                    <AIWizard
                        {...aiWizardProps}
                        embedded={true}
                        closeLabel={i18n.hubStudioReturnManual ?? "返回手工制卡"}
                        onClose={() => (mode = "manual")}
                    />
                {/if}
            {/key}
        </section>
    {/if}
</div>

<style>
    .lv-studio {
        width: 100%;
        box-sizing: border-box;
        max-width: 1120px;
        margin: 0 auto;
        padding: var(--lv-sp-5);
        container: lv-studio / inline-size;

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }
    .lv-studio-tool[hidden] { display: none !important; }
    .lv-studio-tool { min-width: 0; }
    .lv-studio-heading { margin: 0 0 var(--lv-sp-4); }
    .lv-studio-heading h2 { margin: calc(var(--lv-space-unit) * 2) 0 calc(var(--lv-space-unit) * 2 + var(--lv-space-hairline)); font-size: var(--lv-type-display-size); font-weight: var(--lv-fw-heading); letter-spacing: -0.025em; line-height: var(--lv-lh-body); text-wrap: balance; }
    .lv-studio-heading p { margin: 0; color: var(--lv-color-text-muted); font-size: var(--lv-type-body-size); line-height: 1.65; max-width: 48em; text-wrap: pretty; }
    .lv-studio-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--lv-sp-3); margin-bottom: var(--lv-sp-3); }
    .lv-studio-modes {
        display: inline-flex;
        gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
        padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
        border-radius: var(--lv-r-pill);
        background: color-mix(in srgb, var(--lv-color-text) 7%, transparent);
        border: 1px solid var(--lv-border);
    }
    .lv-studio-modes .b3-button {
        min-height: 36px;
        padding: 0 calc(var(--lv-space-unit) * 9);
        border: none;
        border-radius: var(--lv-r-pill);
        background: transparent;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-emphasis);
        white-space: nowrap;
        flex-shrink: 0;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: color var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);
    }
    .lv-studio-modes .b3-button:focus-visible {
        outline: none;
        box-shadow: var(--lv-focus-ring);
    }
    .lv-studio-modes .b3-button:hover:not(:disabled) {
        color: var(--lv-color-text);
        background: color-mix(in srgb, var(--lv-color-text) 4%, transparent);
    }
    .lv-studio-modes .lv-studio-mode-active {
        background: var(--lv-color-surface);
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-bold);
        box-shadow: var(--lv-shadow-1);
    }
    .lv-studio-tools { display: flex; align-items: center; gap: var(--lv-sp-2); }
    .lv-studio-tools .b3-button {
        min-height: 34px;
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 6);
        white-space: nowrap;
        flex-shrink: 0;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-studio-replace {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: calc(var(--lv-space-unit) * 5);
        margin: 0 0 calc(var(--lv-space-unit) * 7);
        padding: calc(var(--lv-space-unit) * 6) calc(var(--lv-space-unit) * 7);
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 30%, transparent);
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
        box-shadow: var(--lv-shadow-card);

        button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }
    .lv-studio-replace-copy { flex: 1 1 220px; min-width: 0; }
    .lv-studio-replace-copy strong { display: block; max-width: 48em; text-wrap: pretty; }
    .lv-studio-replace p { margin: calc(var(--lv-space-unit) * 2) 0 0; color: var(--lv-color-text-muted); font-size: var(--lv-type-control-size); line-height: 1.5; max-width: 48em; text-wrap: pretty; }
    .lv-studio-ai-notice {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-3);
        margin: 0 0 var(--lv-sp-3);
        padding: 10px 14px;
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 35%, transparent);
        border-left: 3px solid var(--lv-color-warning);
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
    }
    .lv-studio-ai-notice-copy {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        flex: 1 1 260px;
        min-width: 0;
        color: var(--lv-color-warning);
        strong { display: block; font-size: var(--lv-type-control-size); color: var(--lv-color-text); }
        p { margin: 2px 0 0; font-size: var(--lv-type-meta-size); color: var(--lv-color-text-muted); line-height: 1.5; }
    }
    .lv-studio-error {
        margin: calc(var(--lv-space-unit) * 6) 0;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-danger-border);
        border-left: 3px solid var(--lv-color-danger);
        border-radius: var(--lv-r-m);
        background: var(--lv-danger-soft);
        color: var(--lv-color-on-danger-soft);
        overflow-wrap: anywhere;
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-studio-loading { padding: calc(var(--lv-space-unit) * 9) 0; color: var(--lv-color-text-muted); font-size: var(--lv-type-body-size); }
    @media (max-width: 680px) {
        .lv-studio { padding: 6px 8px !important; }
        .lv-studio-heading { display: none !important; }
        .lv-studio-toolbar { align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 8px !important; }
        .lv-studio-modes .b3-button { min-height: 44px !important; min-width: 44px !important; padding: 0 12px !important; font-size: 12px !important; }
        .lv-studio-tools { margin-left: auto; gap: 4px; }
        .lv-studio-tools .b3-button { min-height: 44px !important; min-width: 44px !important; padding: 0 10px !important; font-size: 12px !important; }
        .lv-studio-replace { align-items: stretch; }
        .lv-studio-replace button { flex: 1 1 140px; min-height: 44px !important; min-width: 44px !important; }
        .lv-studio-ai-notice .b3-button { min-height: 44px !important; min-width: 44px !important; }
    }
    @container lv-studio (max-width: 680px) {
        .lv-studio { padding: 6px 8px !important; }
        .lv-studio-heading { display: none !important; }
        .lv-studio-toolbar { align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 8px !important; }
        .lv-studio-modes .b3-button { min-height: 44px !important; min-width: 44px !important; padding: 0 12px !important; font-size: 12px !important; }
        .lv-studio-tools { margin-left: auto; gap: 4px; }
        .lv-studio-tools .b3-button { min-height: 44px !important; min-width: 44px !important; padding: 0 10px !important; font-size: 12px !important; }
        .lv-studio-replace { align-items: stretch; }
        .lv-studio-replace button { flex: 1 1 140px; min-height: 44px !important; min-width: 44px !important; }
        .lv-studio-ai-notice .b3-button { min-height: 44px !important; min-width: 44px !important; }
    }
    @media (pointer: coarse) {
        .lv-studio .b3-button { min-height: 44px; min-width: 44px; }
    }
</style>
