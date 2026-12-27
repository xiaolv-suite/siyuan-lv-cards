<script lang="ts">
    import LvIcon from "../kit/LvIcon.svelte";

    interface Props {
        sessionPaused?: boolean;
        returnBanner?: { planText: string; steps: string[]; capText: string } | null;
        recovery?: any[] | null;
        endPicked?: string | null;
        returnItems?: Array<{ key: string; level: string; text: string }> | null;
        returnDismissed?: boolean;
        sessionDone?: boolean;
        hasCurrent?: boolean;
        emptyQueue?: boolean;
        reliefChoices?: Array<{ key: string }>;
        reliefOpen?: string | null;
        qualityExcludedCount?: number;
        t: any;
        onResumeSession?: () => void;
        onDismissReturnBanner?: () => void;
        onRecoveryAct?: (branch: string) => void;
        onDismissReturnCheck?: () => void;
        onReliefPick?: (key: string) => void;
        onRecheckQuality?: () => void;
        onOpenMaintenance?: () => void;
    }

    let {
        sessionPaused = false,
        returnBanner = null,
        recovery = null,
        endPicked = null,
        returnItems = null,
        returnDismissed = false,
        sessionDone = false,
        hasCurrent = false,
        emptyQueue = false,
        reliefChoices = [],
        reliefOpen = null,
        qualityExcludedCount = 0,
        t,
        onResumeSession = () => {},
        onDismissReturnBanner = () => {},
        onRecoveryAct = () => {},
        onDismissReturnCheck = () => {},
        onReliefPick = () => {},
        onRecheckQuality = () => {},
        onOpenMaintenance = () => {},
    }: Props = $props();

    // 手机端首屏保护：首屏横幅折叠为一行紧凑入口，点按展开原文信息；桌面端 CSS 不隐藏详情
    type MobileBannerKey = "recovery" | "returnTriage" | "return" | "relief" | "quality";
    let mobileOpen = $state<"" | MobileBannerKey>("");
    const showRecovery = $derived(Boolean(recovery));
    const showTriage = $derived(Boolean(returnBanner && !recovery));
    const showReturn = $derived(Boolean(returnItems && !returnDismissed && !sessionDone && hasCurrent && !emptyQueue));
    const showRelief = $derived(showReturn && reliefChoices.length > 0);
    const showQuality = $derived(qualityExcludedCount > 0 && !emptyQueue);
    const hasMobileBanners = $derived(showRecovery || showTriage || showReturn || showQuality);
    const recoveryShort = $derived(t?.review?.pauseContinue ?? t?.recovery?.resume ?? "继续本场");
    const triageShort = $derived.by(() => {
        const raw = String(t?.review?.returnTriageTitle ?? "").trim();
        return raw && !raw.includes("返场") ? raw : "返场分流";
    });
    const reliefShort = $derived.by(() => {
        const raw = String(t?.loadRelief?.title ?? "").trim();
        return raw.split(/[?？(（]/)[0].trim() || "负荷重";
    });
    const qualityShort = $derived.by(() => {
        const raw = String(t?.review?.qualityExcluded ?? "");
        const hi = raw.indexOf("${n}");
        if (hi < 0) return `${qualityExcludedCount}`;
        const before = raw.slice(0, hi).trim();
        const after = raw.slice(hi + 4).trim();
        const unitMatch = after.match(/^([张个条枚]|[A-Za-z]+)/);
        return `${before} ${qualityExcludedCount}${unitMatch ? ` ${unitMatch[1]}` : ""}`.trim();
    });
    function toggleMobile(key: MobileBannerKey) {
        mobileOpen = mobileOpen === key ? "" : key;
    }
</script>

{#if sessionPaused}
    <div class="lv-recover" role="status">
        <span>{t.review.pauseTitle}</span>
        <button class="b3-button b3-button--small lv-btn-tool" onclick={onResumeSession}>
            <LvIcon name="refresh" size={12} /> <span>{t.review.pauseContinue}</span>
        </button>
    </div>
{/if}

<!-- BI-27 返场分流（docs/13 §4 BI-27 UI 接线）：方案展示可忽略，不自动改预算/队列 -->
{#if returnBanner && !recovery}
    <div class="lv-notice lv-banner-detail" class:lv-banner-detail--open={mobileOpen === "returnTriage"} role="status">
        <div class="lv-eyebrow">{t.review.returnTriageTitle}</div>
        <div style="margin-top: calc(var(--lv-space-unit) * 2)">{returnBanner.planText}</div>
        <div class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 2)">{returnBanner.steps.join(" · ")}</div>
        <div class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 1)">{returnBanner.capText}</div>
        <div style="margin-top: calc(var(--lv-space-unit) * 3); text-align: right">
            <button class="b3-button b3-button--small" onclick={onDismissReturnBanner}>{t.review.returnDismiss}</button>
        </div>
    </div>
{/if}

<!-- BI-9：中断恢复分支（四选一，用户拍板；disabled 项带原因） -->
{#if recovery}
    <div class="lv-recover lv-banner-detail" class:lv-banner-detail--open={mobileOpen === "recovery"} role="group" aria-label={t.review.recoveryTitle}>
        <span class="lv-recover-title">{t.review.recoveryTitle}</span>
        {#if endPicked}
            <!-- BI-8：上次收工原因随横幅提示（辅助返场分流；不改变任何分支语义） -->
            <span class="ft__smaller ft__on-surface" style="opacity:.75">{t.endReason.last}{t.endReason[endPicked] ?? ""}</span>
        {/if}
        {#each recovery as opt (opt.branch)}
            <button
                class="b3-button b3-button--small"
                class:b3-button--outline={opt.branch !== "resume"}
                class:lv-btn-primary={opt.branch === "resume"}
                disabled={!opt.enabled}
                title={opt.enabled ? "" : (t.recovery[opt.disabledWhyKey?.replace("recovery.", "")] ?? opt.disabledWhyKey ?? "")}
                onclick={() => onRecoveryAct(opt.branch)}
            >{t.recovery[opt.branch]}</button>
        {/each}
    </div>
{/if}

{#if hasMobileBanners}
    <div class="lv-mobile-banner-bar" role="group" aria-label="会话提示">
        {#if showRecovery}
            <button
                type="button"
                class="lv-banner-pill"
                class:lv-banner-pill--open={mobileOpen === "recovery"}
                aria-expanded={mobileOpen === "recovery"}
                onclick={() => toggleMobile("recovery")}
                data-testid="review-banner-pill-recovery"
            >
                <LvIcon name="refresh" size={12} />
                <span class="lv-banner-pill-text">{recoveryShort}</span>
                <LvIcon name={mobileOpen === "recovery" ? "chevron-up" : "chevron-down"} size={12} />
            </button>
        {/if}
        {#if showTriage}
            <button
                type="button"
                class="lv-banner-pill"
                class:lv-banner-pill--open={mobileOpen === "returnTriage"}
                aria-expanded={mobileOpen === "returnTriage"}
                onclick={() => toggleMobile("returnTriage")}
                data-testid="review-banner-pill-triage"
            >
                <LvIcon name="target" size={12} />
                <span class="lv-banner-pill-text">{triageShort}</span>
                <LvIcon name={mobileOpen === "returnTriage" ? "chevron-up" : "chevron-down"} size={12} />
            </button>
        {/if}
        {#if showReturn}
            <button
                type="button"
                class="lv-banner-pill"
                class:lv-banner-pill--open={mobileOpen === "return"}
                class:lv-banner-pill--warn={returnItems?.some((it) => it.level === "warn")}
                aria-expanded={mobileOpen === "return"}
                onclick={() => toggleMobile("return")}
                data-testid="review-banner-pill-return"
            >
                <LvIcon name="book" size={12} />
                <span class="lv-banner-pill-text">{t.returnCheck.bannerTitle} · {returnItems?.length ?? 0}</span>
                <LvIcon name={mobileOpen === "return" ? "chevron-up" : "chevron-down"} size={12} />
            </button>
        {/if}
        {#if showRelief}
            <button
                type="button"
                class="lv-banner-pill"
                class:lv-banner-pill--open={mobileOpen === "relief"}
                aria-expanded={mobileOpen === "relief"}
                onclick={() => toggleMobile("relief")}
                data-testid="review-banner-pill-relief"
            >
                <LvIcon name="zap" size={12} />
                <span class="lv-banner-pill-text">{reliefShort} · {reliefChoices.length}</span>
                <LvIcon name={mobileOpen === "relief" ? "chevron-up" : "chevron-down"} size={12} />
            </button>
        {/if}
        {#if showQuality}
            <button
                type="button"
                class="lv-banner-pill lv-banner-pill--warn"
                class:lv-banner-pill--open={mobileOpen === "quality"}
                aria-expanded={mobileOpen === "quality"}
                onclick={() => toggleMobile("quality")}
                data-testid="review-banner-pill-quality"
            >
                <LvIcon name="warning" size={12} />
                <span class="lv-banner-pill-text">{qualityShort}</span>
                <LvIcon name={mobileOpen === "quality" ? "chevron-up" : "chevron-down"} size={12} />
            </button>
        {/if}
    </div>
{/if}

{#if showReturn}
    <!-- BI-10：长期返场检查（只读预览；不写内核，重建归 BI-28 可撤销批次） -->
    <div class="lv-return lv-banner-detail" class:lv-banner-detail--open={mobileOpen === "return"} role="status" aria-live="polite">
        <span class="lv-return-title">{t.returnCheck.bannerTitle}</span>
        {#each returnItems as it (it.key)}
            <span class="lv-chip2" class:lv-chip2--warn={it.level === "warn"} class:lv-chip2--default={it.level !== "warn"}>{it.text}</span>
        {/each}
        <button class="b3-button b3-button--text b3-button--small" onclick={onDismissReturnCheck}>{t.returnCheck.dismiss}</button>
    </div>
    <!-- BI-13：减负选择（点击展开对 due/历史的影响说明；纯建议可跳过） -->
    {#if showRelief}
        <div class="lv-return lv-relief lv-banner-detail" class:lv-banner-detail--open={mobileOpen === "relief"} role="group" aria-label={t.loadRelief.title}>
            <span class="lv-return-title">{t.loadRelief.title}</span>
            {#each reliefChoices as c (c.key)}
                <button
                    class="b3-button b3-button--small"
                    aria-expanded={reliefOpen === c.key}
                    onclick={() => onReliefPick(c.key)}
                >{t.loadRelief[c.key]}</button>
            {/each}
        </div>
        {#if reliefOpen}
            <div class="lv-return lv-relief-impact lv-banner-detail" class:lv-banner-detail--open={mobileOpen === "relief"} aria-live="polite">
                <span class="ft__smaller ft__on-surface">{t.loadRelief.impact[reliefOpen]}</span>
            </div>
        {/if}
    {/if}
{/if}

{#if showQuality}
    <div class="lv-notice lv-notice--warn lv-banner-detail lv-quality-banner" class:lv-banner-detail--open={mobileOpen === "quality"} role="status" aria-live="polite" style="display: flex; align-items: center; justify-content: space-between; gap: var(--lv-sp-2); flex-wrap: wrap;">
        <span style="font-variant-numeric: tabular-nums;">{t.review.qualityExcluded.replace("${n}", String(qualityExcludedCount))}</span>
        <div style="display: flex; gap: var(--lv-sp-2); align-items: center;">
            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={onRecheckQuality}>
                <LvIcon name="refresh" size={12} /> <span>{t.review.qualityRecheck}</span>
            </button>
            <button class="b3-button b3-button--small lv-btn-primary lv-btn-tool" onclick={onOpenMaintenance}>
                <LvIcon name="settings" size={12} /> <span>{t.review.openMaintenance ?? "前往维护中心修复"}</span>
            </button>
        </div>
    </div>
{/if}

<style lang="scss">
    .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }

    /* BI-9：恢复分支横幅 */
    .lv-recover {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        margin: 0 var(--lv-sp-5) var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        background: var(--lv-primary-softer);
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
        font-size: var(--lv-type-body-size);
    }
    /* BI-10：长期返场检查横幅（warn 项多时换行；只读预览） */
    .lv-return {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        max-width: 760px;
        margin: 0 auto var(--lv-sp-2);
        width: 100%;
        box-sizing: border-box;
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 7);
        background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 30%, transparent);
        border-radius: var(--lv-r-m);
        box-shadow: 0 1px 3px color-mix(in srgb, black 3%, transparent);
        font-size: var(--lv-type-control-size);
    }
    .lv-relief {
        button {
            border-radius: var(--lv-r-pill);
            border: 1px solid var(--lv-border);
            background: var(--lv-color-surface);
            font-size: var(--lv-type-meta-size);
            padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 5);
            color: var(--lv-color-text);
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);
            &:hover {
                border-color: var(--lv-color-brand);
                color: var(--lv-color-brand);
                background: var(--lv-primary-soft);
            }
            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }
    .lv-relief-impact span {
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-return-title {
        color: var(--lv-color-text-muted);
        margin-right: var(--lv-sp-1);
        font-weight: var(--lv-fw-semibold);
    }
    .lv-recover-title {
        color: var(--lv-color-text-muted);
        margin-right: var(--lv-sp-1);
    }

    /* 桌面与移动统一：首屏横幅默认折叠为可点开的状态胶囊，详情默认隐藏，点按展开 */
    .lv-mobile-banner-bar {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-1);
        max-width: 760px;
        margin: 0 auto var(--lv-sp-2);
        width: 100%;
        flex-wrap: wrap;
        flex: none;
    }
    .lv-banner-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex: 0 0 auto;
        min-height: 32px;
        padding: 0 10px;
        border-radius: var(--lv-r-pill);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size, 12px);
        font-weight: var(--lv-fw-medium);
        white-space: nowrap;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

        &:hover {
            border-color: var(--lv-primary-border);
            color: var(--lv-color-text);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
        &.lv-banner-pill--warn {
            border-color: color-mix(in srgb, var(--lv-color-warning) 40%, transparent);
            background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
            color: var(--lv-color-on-warning-soft, var(--lv-color-text));
        }
        &.lv-banner-pill--open {
            border-color: var(--lv-color-brand);
            color: var(--lv-color-brand);
            background: var(--lv-primary-soft);
        }
    }
    .lv-banner-pill-text {
        max-width: 220px;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .lv-banner-detail {
        display: none !important;
    }
    .lv-banner-detail.lv-banner-detail--open {
        display: flex !important;
    }

    /* 手机端：胶囊收紧为 32px 紧凑单行，::after 保持 44px 触控热区 */
    @media (max-width: 680px) {
        .lv-mobile-banner-bar {
            flex-wrap: nowrap;
            margin-bottom: var(--lv-sp-1);
            overflow-x: auto;
            scrollbar-width: none;
            -webkit-overflow-scrolling: touch;

            &::-webkit-scrollbar { display: none; }
        }
        .lv-banner-pill {
            position: relative;
            min-height: 32px;
            height: 32px;
            padding: 0 8px;
            gap: 3px;
            &::after {
                content: "";
                position: absolute;
                left: 50%;
                top: 50%;
                width: 100%;
                min-width: 44px;
                height: 44px;
                transform: translate(-50%, -50%);
            }
        }
        .lv-banner-pill-text {
            max-width: 44vw;
        }
        .lv-quality-banner {
            padding: 6px 8px;
            gap: 4px 6px;
            font-size: var(--lv-type-meta-size, 12px);
            line-height: 1.45;
            > div { gap: 4px; flex-wrap: wrap; }
            button {
                min-height: 32px;
                padding: 2px 8px;
                font-size: var(--lv-type-meta-size, 12px);
            }
        }
        .lv-recover,
        .lv-return {
            padding: var(--lv-sp-2) var(--lv-sp-3);
            gap: var(--lv-sp-1) var(--lv-sp-2);
            row-gap: var(--lv-sp-1);
        }
        .lv-return {
            border-radius: var(--lv-r-s, 10px);
            font-size: var(--lv-type-meta-size, 12px);
        }
        .lv-return button {
            min-height: 36px;
            padding: 3px 12px;
            font-size: var(--lv-type-meta-size, 12px);
        }
        .lv-relief button {
            padding: 3px 12px;
        }
        .lv-return-title,
        .lv-recover-title {
            flex: 0 0 100%;
            margin-right: 0;
            font-size: var(--lv-type-meta-size, 12px);
        }
    }
    @container (max-width: 680px) {
        .lv-mobile-banner-bar {
            flex-wrap: nowrap;
            margin-bottom: var(--lv-sp-1);
            overflow-x: auto;
            scrollbar-width: none;
            -webkit-overflow-scrolling: touch;

            &::-webkit-scrollbar { display: none; }
        }
        .lv-banner-pill {
            position: relative;
            min-height: 32px;
            height: 32px;
            padding: 0 8px;
            gap: 3px;
            &::after {
                content: "";
                position: absolute;
                left: 50%;
                top: 50%;
                width: 100%;
                min-width: 44px;
                height: 44px;
                transform: translate(-50%, -50%);
            }
        }
        .lv-banner-pill-text {
            max-width: 44vw;
        }
        .lv-quality-banner {
            padding: 6px 8px;
            gap: 4px 6px;
            font-size: var(--lv-type-meta-size, 12px);
            line-height: 1.45;
            > div { gap: 4px; flex-wrap: wrap; }
            button {
                min-height: 32px;
                padding: 2px 8px;
                font-size: var(--lv-type-meta-size, 12px);
            }
        }
    }
</style>
