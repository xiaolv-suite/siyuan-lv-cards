<script lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount, tick } from "svelte";
    import { rafThrottle } from "@/libs/throttle";
    import { openTab } from "siyuan";
    import { showMessage, notifyInline, lvActivity, lvLaunchpad, lvNotify } from "@/libs/notice";
    import { isNativeDockVisible, safeNodeContains, showDocTreeNativeMenu, toggleNativeDock } from "@/libs/lv-notice-kit";
    import {
        getRiffDecks, getRiffDueCardsForScope, reviewRiffCard, skipReviewRiffCard,
        batchSetRiffCardsDueTime, getRiffCards, getNotebookRiffCards, getTreeRiffCards,
        type RiffDueCard, type RiffDeck, type Rating,
    } from "@/api/riff";
    import {
        loadDueQueueDualTrack,
        loadSmartDeckDualTrack,
        reviewCardDualTrack,
        undoReviewDualTrackWithResult,
        skipV2SessionCardSafe,
        rescheduleV2CardsSafe,
        fetchV2RenderModelSafe,
        finishV2SessionSafe,
        listDecksDualTrack,
        queryCardsDualTrack,
        summarizeV2OverviewDualTrack,
        summarizeV2ConflictCardsSafe,
        getV2MigrationNotice,
        hasV2TransportAvailable,
        setV2CardFlag,
        manageV2CardsSafe,
        setV2ReviewSetMembershipsSafe,
        type DualTrackDueCard,
    } from "@/api/v2-adapter";
    import { getFlashcardEntity, mutateFlashcardEntities, reconcileFlashcardSource, setFlashcardEditLater } from "@/api/v2-client";
    import { PLUGIN_DATA_VERSION } from "@/api/v2-plugin-types";
    import { registerCardBlockID } from "@/core/native-events";
    import { evictCardsFromMemoryQueue } from "@/core/review-memory-queue";
    import {
        presentationPrivacy,
        subscribePresentationPrivacy,
        presentationFilterTargetName,
        presentationFilterSourcePath,
        presentationShouldMaskThumbnail,
        presentationShouldSuppressNotification,
    } from "@/core/presentation-privacy";
    import { buildV2FacePlan, applyV2ClozeMaskToHtml, buildV2SuperblockClozeFaces, resolveV2BlockID, buildV2FallbackFaceHtml, isSiyuanBlockId, matchesV2TypedAnswer } from "@/core/v2-face-renderer";
    import { buildMemoryStatusSummary } from "@/core/memory-status";
    import { type FlashcardV2State } from "@/api/v2-contract";
    import { getNotebooks, getBlockAttrs, getBlockDOM, getBlockMarkdown, updateBlock, getDoc, sqlQuery, canOpenMobileFile, openMobileFile, fetchKernelBlockBreadcrumbs, type Notebook } from "@/api/siyuan";
    import * as siyuanApi from "@/api/siyuan";
    import { isCardNew, calcStreak, isLeechCard, DEFAULT_LEECH_THRESHOLD, type RevlogData } from "@/core/revlog";
    import type { Rating1to4 } from "@/core/card-types";
    import { parseOcclusion, calculateOcclusionBox, findOcclusionTarget, buildOcclusionFromImageConfig, resolveReviewOcclusion, type OcclusionData, type V2ImageOcclusionFaceData } from "@/core/occlusion";
    import { filterReviewQueueByQuality } from "@/core/review-queue-quality";
    import { todayKey } from "@/core/exam";
    import { lvConfirm } from "./kit/lvConfirm";
    import { mergeSessionPrefs, pruneSessionPrefs, getInitialSessionVariant, resolveSessionVariantOverrides, shouldRestartTimeoutOnOverrides, type SessionVariantOption } from "@/core/session-prefs";
    import { markSessionCompleted, createSessionSnapshot, restoreSessionProgress, recordSessionEndReason, createResetSessionProgress, type EndReason } from "@/core/session-state";
    import { isLongReturn, formatReturnCheckItems, resolveI18nPath, type ReturnCheckFacts } from "@/core/return-check";
    import { formatNextDueByRating } from "@/core/due-format";
    import { clampFontScale, formatFontScalePercent, shouldInvalidateCardDerivedState, toggleCardIssue, removeCardFromQueue, computeAnswerDuration, updateSessionCountersOnRate, evaluateCardTyping, createLastAnsweredSnapshot, sliceQueueAfterCurrent, buildMemoAttributes, isCardActionBusy, createLiveAnnouncement, getNextQueueHead, canRateCurrentCard, shouldBlockRepeatRate, executeUnmakeCard, executeDeleteBlock } from "@/core/card-actions";
    import { budgetLeftSec, isBudgetExpired, formatBudgetClock, resolveBudgetEstimate, initBudgetSession } from "@/core/session-budget";
    import { resolveHeadScopeLabel, normalizeScopeKey } from "@/core/scope-preset";
    import { nominateVariant } from "@/core/question-rotation";
    import { assembleChoiceOptions, extractAnswerFromDomHtml, shuffleArray, recordChoicePick, addDistractorToPool } from "@/core/choice-options";
    import { formatSessionDuration, isEmptyQueueSession, formatTargetProgress, formatStreakMilestone, getDailyScienceTip } from "@/core/completion-metrics";
    import { ATTR_LV_STARRED, extractCardQuestionAttr, extractCardAnswerAttr } from "@/core/block-attributes";
    import { analyzeFaceRichness, extractMarkTexts, maskMarkedAnswersForQuestion, extractExpectedCardAnswer, extractV2AcceptedAnswers, parseCardAttrsMetadata, resolveRealExpectedAnswer, resolveFaceHintLabel, hasSvgOrCanvasDrawing, deriveFaceHints, isCardFaceReady, resolveReviewFaceKind, isReversedRecallAllowed, isHeadingCardHtml, buildHeadingCardDomHtml } from "@/core/card-face";
    import {
        createRatingOpStream,
        beginPendingRateOp,
        settleRateOp,
        appendRateUndoOp,
        classifyRatingWriteError,
    } from "@/core/rating-state-machine";
    import { loadReliefChoices, toggleReliefChoice, type LoadChoice } from "@/core/load-relief";
    import { recoveryOptions, resolveRecoveryAction, createRecoverySnapshotFromCounters, type RecoveryOption, type RecoverySnapshot } from "@/core/session-recovery";
    import { deriveReturnBanner } from "@/core/return-triage";
    import { applyQueuePipeline, toggleCardStar, formatStarToggleFeedback, combineExcludedCardIDs, filterActiveSessionCards, mergeQualityExcludedCardIDs } from "@/core/review-queue-pipeline";
    import type { SessionPurpose } from "@/core/session-purpose";
    import { resolveTouchSwipe, resolveMobileCardSwitch, shouldIgnoreSwipeTarget, mapSwipeActionToOutcome, extractSingleTouchCoords, extractChangedTouchCoords } from "@/core/review-gesture";
    import { playReviewSfx, createTtsSession, closeReviewAudio, shouldAutoSpeakDictation, type TtsFacetProfile, type TtsSession } from "@/core/review-audio";
    import { resolveReviewKeyAction, shouldIgnoreReviewKeydown, resolveModalKeydownAction, isAnyReviewModalOpen, resolveRatingFromShortcutAction, isInputOrEditable } from "@/core/review-shortcuts";
    import { createReviewCountdown, formatCountdown, isCountdownEligible, shouldRestartCountdownOnResume, type ReviewCountdownController } from "@/core/review-countdown";
    import { stepNextCloze, advanceClozeStep } from "@/core/cloze-stepper";
    import { handleCardContentClick, handleCardCanvasDblClick, togglePeekCard, isOverlayTarget, shouldRefreshOnPanelPointer, resolveEditorNavigationBlockId, resolveSourceBesideBlockId, createZoomedImageState, shouldRevealOnContainerClick, isEventInsideContainer, focusReviewRootOrCard, type ZoomedImageState } from "@/core/card-interactions";
    import { scheduleEditorCenterScroll } from "@/core/editor-navigation";
    import { computeKeyboardViewportState } from "@/core/viewport-keyboard";
    import { computeReschedulePreview, buildRescheduleRequest, type RescheduleRequest } from "@/core/reschedule-preview";
    import { createReviewHistorySnapshot, pushReviewHistory, popReviewHistory, purgeCardFromReviewHistory, type ReviewHistorySnapshot } from "@/core/review-history";
    import { enqueueDelayedRequeue, nextRequeueDelay, createDelayedRequeueScheduler, markAsRequeueCard, isRequeueWaiting, calculateRequeueWaitSeconds, type DelayedRequeue } from "@/core/delayed-requeue";
    import * as dueSharedApi from "@/api/due-shared";
    import { invalidateDueCache, dueCache } from "@/api/due-shared";
    import { getOtherActiveReviewSession, registerReviewSession } from "@/api/review-session-coordinator";
    import { advanceCardHint, resolveHintLevelIndicator, type HintLevel, type HintLogEntry } from "@/core/hint-ladder";
    import { renderMathIn, mathTokensPresent } from "@/libs/math-render";
    import LvLive from "./kit/LvLive.svelte";
    import LvError from "./kit/LvError.svelte";
    import { friendlyError } from "@/api/errors";
    import { retryOnSyncLock } from "@/core/sync-retry";
    import { triggerHaptic, getRatingHapticPattern } from "@/core/haptic";
    import { lvLog } from "@/libs/log";
    import { resolveCardBreadcrumbsFromRows, resolveBreadcrumbsFromHeadingNodes, buildHPathQuerySql, buildRecursiveAncestorSql, createBreadcrumbCache, type ReviewBreadcrumbChain } from "@/core/review-breadcrumbs";
    import { parseInteractiveQuiz, evaluateChoiceQuiz, evaluateJudgeQuiz, evaluateFillQuiz, resolveQuizKeyboardAction, toggleChoiceSelection, updateQuizScoreCounters, createInitialEphemeralQuizState, type InteractiveQuizData } from "@/core/quiz-interactive";
    import { isLegacyExamCard } from "@/core/legacy-exam-repair";
    import { syncReviewCheckinProgress } from "@/core/checkin-sync";
    import { ATTR_LV_DISMISSED, buildDismissAttrs, readReadingPosition, shouldBypassFsrs, writeReadingPosition, type ReadingPosition } from "@/core/incremental-learning";
    import { openExternalSourceInGlean, resolveExternalSourceTarget, type ExternalSourceTarget } from "@/core/external-source";
    import ReviewZenIsland from "./review/ReviewZenIsland.svelte";
    import ReviewDonePanel from "./review/ReviewDonePanel.svelte";
    import ReviewActionModals from "./review/ReviewActionModals.svelte";
    import ReviewHelpAndPeek from "./review/ReviewHelpAndPeek.svelte";
    import ReviewContextDrawer from "./review/ReviewContextDrawer.svelte";
    import ReviewSessionPrefs from "./review/ReviewSessionPrefs.svelte";
    import ReviewRescheduleModal from "./review/ReviewRescheduleModal.svelte";
    import ReviewToolbar from "./review/ReviewToolbar.svelte";
    import ReviewCountdownBanner from "./review/ReviewCountdownBanner.svelte";
    import ReviewRatingBar from "./review/ReviewRatingBar.svelte";
    import { isReceiptUnknownLocked, resolveUnknownReceiptCardIDAfterRefresh } from "@/core/review-rate-lock";
    import ReviewErrorTagBar from "./review/ReviewErrorTagBar.svelte";
    import ReviewReadyDashboard from "./review/ReviewReadyDashboard.svelte";
    import ReviewSessionBanners from "./review/ReviewSessionBanners.svelte";
    import ReviewCardBreadcrumbs from "./review/ReviewCardBreadcrumbs.svelte";
    import ReviewSourcePreview from "./review/ReviewSourcePreview.svelte";
    import ReviewMemoCallout from "./review/ReviewMemoCallout.svelte";
    import ReviewOcclusionOverlay from "./review/ReviewOcclusionOverlay.svelte";
    import ReviewProgressHeader from "./review/ReviewProgressHeader.svelte";
    import ReviewAnswerSection from "./review/ReviewAnswerSection.svelte";
    import ReviewRequeueWaiting from "./review/ReviewRequeueWaiting.svelte";
    import ReviewAiCoach from "./review/ReviewAiCoach.svelte";
    import ReviewCardBody from "./review/ReviewCardBody.svelte";
    import ReviewCramModal from "./review/ReviewCramModal.svelte";
    import ReviewDocumentCanvas from "./review/ReviewDocumentCanvas.svelte";
    import CardEditor from "./card-editor.svelte";
    import { buildBadCardRewritePrompt, parseBadCardRewrite } from "@/core/ai/workflow/coach";
    import { resolveCardsAiEligibility } from "@/core/ai-route";
    import { resolveSecretPresence } from "@/core/secrets";
    import { hasSiyuanAiApiKey } from "@/core/settings";
    import { buildDocReadingResume, queryDocReviewRowsWithClosedFallback, parseDocReviewItem, buildDocReviewAttrs, buildDocSnoozeAttrs, buildDocRemoveAttrs, type DocReadingResume, type DocReviewItem } from "@/core/document-review";
    import { consumeDocReviewIntent, type DocReviewResume } from "@/core/doc-review-intent";
    import { filterCramCards, CRAM_LEECH_THRESHOLD, type CramScope } from "@/core/cram-mode";
    import type { SmartDeckPreview, SmartDeckRule } from "@/core/smart-deck";
    import { allTypeSampleCards, createOnboardingSampleCards } from "@/core/workspace-samples";
    import LvIcon from "./kit/LvIcon.svelte";

    export interface ReviewSettings {
        ratingStyle: "four" | "three";
        ratingKeyScheme?: "number" | "jkl" | "both";
        timeoutMode: "off" | "reveal" | "forget";
        timeoutSeconds: number;
        randomOrder: boolean;
        burySiblings: boolean;
        cardMaxWidth: number;
        typingEnabled: boolean;
        typingStrict: boolean;
        choiceEnabled: boolean;
        /** 选择题选项乱序：复习时随机打乱 A/B/C/D 顺序，打破位置记忆 */
        shuffleChoiceOptions?: boolean;
        /** 混合题型轮换（v0.179.0）：按本场张数在翻面/打字/选择间轮换（展示层，不动调度） */
        mixedRotation: boolean;
        ttsEnabled: boolean;
        ttsRate: number;
        ttsVoice: string;
        batchLimit: number;
        dictationEnabled: boolean;
        requeueAgain: boolean;
        /** 每日复习目标（完成页进度展示） */
        dailyReviewTarget: number;
        /** 卡面字号缩放（438） */
        cardFontScale: number;
        /** 自定义卡面样式（仅作用于卡面正文内部） */
        customCardCss?: string;
        /** 评分按钮密度（441） */
        ratingDensity: "cozy" | "compact";
        /** 评分音效开关与风格（250） */
        sfxEnabled: boolean;
        sfxStyle: "chime" | "wood" | "bell";
        /** 答案揭示前隐藏卡面元信息（442） */
        hideMetaUntilAnswer: boolean;
        /** 队列倒序（431） */
        reverseOrder: boolean;
        /** 单卡作答耗时封顶秒（AQ-13） */
        answerTimeCapSec: number;
        /** 易混淆卡片遗忘次数门限 */
        leechThreshold?: number;
        /** 每日一语（375） */
        dailyTipEnabled: boolean;
        /** 联动小驴打卡目标条目 ID（可选，空=不联动） */
        checkinItemId?: string;
    }

    export interface ReviewCtx {
        i18n: any;
        getV2State?: () => FlashcardV2State | null;
        app: any;
        /** 实时读取设置（保存后热生效，无需重建面板） */
        settings: () => ReviewSettings;
        /** T01 可用时间偏好（分钟，0=不限）：复习开场默认预算（hero 选择落偏好） */
        preferredBudgetMin?: () => number;
        /** 初始范围（考试模式直达）："" 或 "deck:<id>" / "notebook:<id>" */
        initialScope?: string;
        /** 初始 cram 模式（考前：lapses 降序） */
        initialCram?: boolean;
        isCramMode?: boolean;
        /** BI-3：移动端退场（打开原笔记前判定 + 收起复习模态） */
        isMobile?: boolean;
        closeMobileReviewDialog?: () => void;
        appendRevlog: (entry: { cardID: string; deckID: string; blockID: string; rating: number; source: "plugin"; operationID?: string; eventID?: string }) => void;
        markNativeEventHandled?: (keys: readonly (string | undefined | null)[], cardID?: string) => void;
        rollbackRevlog?: (cardID?: string) => void;
        /** BJ-4：遗忘卡错误原因标注（旁路增强，支持块属性同步） */
        tagErrorReason?: (cardID: string, reason: string, blockID?: string) => void;
        /** BK-1↔BJ-2：按来源块查知识对象（提示内容优先来源） */
        getKOBySource?: (blockID: string) => { fact: string; capability: string | null } | null;
        getRevlog: () => RevlogData;
        isSuspendedToday: (cardID: string) => boolean;
        suspendToday: (cardID: string) => void | Promise<void>;
        unsuspendToday?: (cardID: string) => void | Promise<void>;
        openDashboard: (tab?: string) => void;
        /** Mobile Spec v2：手机端全屏 Dialog 宿主关闭回调（带 44x44px 关闭入口） */
        onClose?: () => void;
        onScopePersist: (scopeKey: string) => void;
        getSessionState: () => { date: string; reviewedIDs: string[]; skippedIDs: string[]; counters: { new: number; review: number; forget: number; skip: number }; endReason?: EndReason | null; completed?: boolean } | null;
        saveSessionState: (s: { date: string; reviewedIDs: string[]; skippedIDs: string[]; counters: { new: number; review: number; forget: number; skip: number }; endReason?: EndReason | null; completed?: boolean }) => void;
        clearSessionState: () => void;
        emitSessionFinished: (summary: { new: number; review: number; forget: number; skip: number }) => void;
        /** 订阅设置变更（AT-10）：保存设置后回调，超时参数立即生效，返回取消函数 */
        onSettingsChanged?: (cb: () => void) => () => void;
        /** 源上下文预览（M3）：来源块前后各 2 块（只读，不含自身） */
        getContextBlocks: (blockID: string) => Promise<{ id: string; html: string }[]>;
        /** BI-10：长期返场检查事实聚合（只读；缺省=不显示检查横幅） */
        getReturnCheckFacts?: () => Promise<ReturnCheckFacts | null>;
        /** BI-3：入口条返回（returnPoint = "doc:<id>" / "hub:<页签>"）；缺省=不显示返回按钮 */
        returnToEntry?: (returnPoint: string) => void;
        /** BI-3：显式清除入口记录（取消/重开不丢——只有用户点 × 才删） */
        dismissEntry?: (entryKind: string, sourceID: string) => void;
        /** 汲取自番茄插件：复习端就地将卡片移出卡组（不伤正文） */
        removeFromDeck?: (blockID: string, deckID?: string) => Promise<{ success: boolean; removedCount?: number; error?: string } | void>;
        /** 星标收藏卡片 ID 集合（以 custom-lv-starred 块属性为唯一事实源） */
        getStarredCardIDs?: () => string[];
        toggleStarCard?: (id: string) => Promise<boolean> | boolean;
        /** 原地快捷修卡：保存块 Markdown 并留存内容版本历史 */
        saveBlockMarkdown?: (blockID: string, markdown: string) => Promise<boolean | string>;
        /** 3.9 加密本准入：复习范围（笔记本）前置拦截；缺省=不拦截（旧宿主） */
        checkEncryptedNotebook?: (notebookID: string) => Promise<{ ok: boolean }>;
        /** 3.9 加密本准入：文档温故/批量块前置拦截 */
        checkEncryptedBlocks?: (blockIDs: readonly string[]) => Promise<{ ok: boolean }>;
        /** 3.9 加密本准入：统一提示文案 */
        encryptedNotebookBlockedText?: (result: { ok: boolean; names?: string[]; notebookIDs?: string[] }) => string;
        /** 旧版考试联动卡：预览→备份→确认修复当前卡（宿主未接线时不显示按钮） */
        repairLegacyExamCard?: (blockID: string) => Promise<{ ok: boolean; applied?: boolean; message?: string } | void>;
        /** R56 智能牌组规则（来自插件设置，只读）；缺省时智能牌组入口不可用 */
        getSmartDecks?: () => SmartDeckRule[];
        /** R56 卡组父子映射（用于规则范围展开子卡组） */
        getDeckParentMap?: () => Record<string, string>;
    }

    let { ctx, initialScope = "all", initialCram = false, initialEntry = null, initialSmartDeckId = "" }: {
        ctx: ReviewCtx;
        initialScope?: string;
        initialCram?: boolean;
        /** BI-3：本次会话入口上下文（宿主记录并传入；重开恢复用） */
        initialEntry?: { entryKind: string; sourceID: string; scopeKey: string; returnPoint: string; createdAt: number } | null;
        /** R56 智能牌组会话入口（传入规则 ID；缺省普通复习） */
        initialSmartDeckId?: string;
    } = $props();
    const t = $derived(ctx.i18n);
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = ctx.i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}|\\{${name}\\}`, "g"), String(val));
        return value;
    });
    // svelte-ignore state_referenced_locally
    const initialSmartRule = initialSmartDeckId
        // svelte-ignore state_referenced_locally
        ? (ctx.getSmartDecks?.() ?? []).find((rule) => rule.id === initialSmartDeckId) ?? null
        : null;
    let smartDeckRule = $state<SmartDeckRule | null>(initialSmartRule);
    // svelte-ignore state_referenced_locally
    let smartDeckMissing = $state(Boolean(initialSmartDeckId) && !initialSmartRule);
    let smartDeckPreview = $state<SmartDeckPreview | null>(null);
    let smartDeckTrimNotice = $state<{ actual: number; eligible: number; presetDailyLimited: boolean } | null>(null);
    // BI-3：入口条状态（× 清除后本面板不再显示；记录本身归宿主管）
    // svelte-ignore state_referenced_locally
    let entryCtx = $state(initialEntry);

    /** 会话内重现标记：lvRequeue>0 表示本卡由遗忘卡短期循环追加 */
    type QueueCard = RiffDueCard & { lvRequeue?: number; v2RepeatDue?: number; v2UndoBlocked?: boolean; v2LearnAhead?: boolean };
    let queue: QueueCard[] = $state([]);
    /** 评分 Again 后的本地延迟队列；V2 Active 时会被内核 repeatDue 校准（不写入会话快照，不参与内核调度）。 */
    let pendingRequeues: DelayedRequeue<QueueCard>[] = $state([]);
    /** 内核 getSessionQueue 标记 undoBlocked 的本轮已评分卡（移出卡包，评分保留但不可从当前会话撤销）。 */
    let v2UndoBlockedCardIDs = new Set<string>();
    let requeueNow = $state(Date.now());
    let reviewedIDs: string[] = $state([]);
    let current: QueueCard | null = $state(null);
    let showAnswer = $state(false);
    // 混合题型轮换（v0.179.0）：混合开时按本场张数提名本题形态；关时保持既有静态设置
    const answerVariant = $derived.by(() => {
        void settingsRev; // 设置保存 → settings-changed → rev++ → 出题形态立即重算
        if (eff().mixedRotation) {
            return nominateVariant(reviewedIDs.length, { typing: eff().typingEnabled, choice: eff().choiceEnabled });
        }
        return eff().typingEnabled ? "typing" : eff().choiceEnabled ? "choice" : "flip";
    });
    // 轮换提名 choice 时自动本地采样干扰项（无网络；等同手动 🎲）
    $effect(() => {
        if (answerVariant === "choice" && current && !choices && !choiceLoading && choiceFallbackMode === "none") {
            void startChoice();
        }
    });
    // BJ-2：分级提示（不自动提交评分；纯展示+日志）
    let hintLevel: HintLevel | null = $state(null);
    let hintText = $state("");
    let hintLog: HintLogEntry[] = $state([]);
    // CF-03: 按 O/E 键跳原笔记或编辑画布时挂起答题秒表
    let stopwatchSuspendedAt = $state(0);
    function suspendStopwatch() {
        if (stopwatchSuspendedAt === 0 && current) {
            stopwatchSuspendedAt = Date.now();
            stopTimeout();
        }
    }
    function resumeStopwatch() {
        if (stopwatchSuspendedAt > 0) {
            const pausedMs = Math.max(0, Date.now() - stopwatchSuspendedAt);
            cardShownAt += pausedMs;
            stopwatchSuspendedAt = 0;
            if (shouldRestartCountdownOnResume(showAnswer, faceReady)) {
                restartTimeout();
            }
        }
    }

    // CF-10: 长按/快捷键临时透视答案（只动视觉层，松开恢复）
    let isPeekingAnswer = $state(false);

    // CF-11: 今日目标达成即时彩带与粒子微动效
    let showTargetCelebration = $state(false);
    let targetCelebrationTimer: ReturnType<typeof setTimeout> | null = null;
    function triggerTargetCelebration() {
        if (targetCelebrationTimer) clearTimeout(targetCelebrationTimer);
        showTargetCelebration = true;
        announce(t.review?.targetCelebration ?? "今日复习目标达成！干得漂亮！", "polite");
        targetCelebrationTimer = setTimeout(() => {
            showTargetCelebration = false;
            targetCelebrationTimer = null;
        }, 3200);
    }

    // BJ-4：遗忘卡错误原因标注（评分后可选旁路动作；标签走 i18n errReasons 段）
    let showErrTags = $state(false);
    let errTagCardID = $state("");
    let errTagBlockID = $state("");
    let errTagged = $state(false);
    let currentRiffTitle = $state("");
    let currentRiffAnswer = $state("");
    let currentCardAttrs = $state<Record<string, string> | null>(null);
    // custom-exam-id 是考试题库的题目身份；零拷贝时卡片块就是该题块，闪卡不得改写/删除题目数据。
    // qid/card-qid 只是推送联动键（独立卡块也会有），不能据此判定原块归考试所有。
    const isExternalExamSource = $derived(Boolean(currentCardAttrs?.["custom-exam-id"]));
    let cardHtml = $state("");
    const legacyExamCard = $derived(Boolean(currentCardAttrs && isLegacyExamCard(currentCardAttrs, cardHtml)));
    let v2NextDues = $state<Record<string, string> | null>(null);
    let v2CustomMaskedHtml = $state("");
    let v2CustomAnswerHtml = $state("");
    let v2ActiveOcclusionIDs = $state<string[]>([]);
    let v2StepBackBlocks = $state<string[]>([]);
    let v2StepRevealed = $state(0);
    let activeV2SessionID = "";
    const effectiveCardHtml = $derived(v2CustomAnswerHtml || cardHtml);
    const reviewFaceKind = $derived(resolveReviewFaceKind(
        cardHtml, currentCardAttrs, currentRiffTitle, currentRiffAnswer, v2ActiveOcclusionIDs,
    ));
    let maskedCardHtml = $derived.by(() => {
        if (v2StepBackBlocks.length > 0 && !showAnswer) {
            const revealedParts = v2StepBackBlocks.slice(0, v2StepRevealed);
            const remaining = v2StepBackBlocks.length - v2StepRevealed;
            const frontBase = v2CustomMaskedHtml || cardHtml;
            const sep = revealedParts.length > 0 ? '<hr class="lv-v2-face-sep"/>' : "";
            const stepHint = remaining > 0
                ? `<div class="lv-v2-step-placeholder">… 还有 ${remaining} 条待揭示（按 Space 逐条揭示）</div>`
                : "";
            return `${frontBase}${sep}${revealedParts.join("\n")}${stepHint}`;
        }
        if (v2CustomMaskedHtml) {
            return v2CustomMaskedHtml;
        }
        if (v2ActiveOcclusionIDs.length > 0) {
            return applyV2ClozeMaskToHtml(cardHtml, v2ActiveOcclusionIDs, false);
        }
        return maskMarkedAnswersForQuestion(cardHtml, currentRiffTitle, currentRiffAnswer, currentCardAttrs, reviewFaceKind);
    });
    const memoryStatus = $derived(
        current
            ? buildMemoryStatusSummary({
                state: current.state,
                reps: current.reps,
                lapses: current.lapses,
                stability: (current as any).stability,
                difficulty: (current as any).difficulty,
                retrievability: (current as any).retrievability,
                lastReview: current.lastReview,
                leechThreshold: eff().leechThreshold,
            })
            : null,
    );
    let canReverseRecall = $derived(isReversedRecallAllowed(currentCardAttrs, cardHtml, currentRiffTitle, currentRiffAnswer));
    $effect(() => {
        if (!canReverseRecall && reversedRecall) {
            reversedRecall = false;
        }
    });
    const isCurrentSequence = $derived(reviewFaceKind === "sequence");

    // ---------------------------------------------------------------------
    // WO-08：复习页 AI 陪练（按需触发）。默认只渲染一个按钮，挂载/翻面都不发请求；
    // 所有请求走宿主 AICardService.coachChat（资格/熔断/预算/加密本/禁止外发同一套门禁）。
    // ---------------------------------------------------------------------
    function coachHost(): any {
        try {
            return (globalThis as any)?.__lvCardsPlugin ?? null;
        } catch {
            return null;
        }
    }
    function plainTextFromHtml(html: string): string {
        try {
            const holder = document.createElement("template");
            holder.innerHTML = html ?? "";
            holder.content.querySelectorAll(".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill").forEach(node => node.remove());
            return (holder.content.textContent ?? "").replace(/\s+/g, " ").trim();
        } catch {
            return "";
        }
    }
    const coachCard = $derived.by(() => {
        const question = (currentRiffTitle || plainTextFromHtml(maskedCardHtml || effectiveCardHtml || "")).slice(0, 600);
        const answer = String(currentRiffAnswer || extractExpectedCardAnswer(effectiveCardHtml || "", currentRiffTitle, currentRiffAnswer) || "").slice(0, 2000);
        return {
            cardID: current?.cardID ?? "",
            blockID: current?.blockID ?? "",
            question,
            answer,
        };
    });
    const coachConfigured = $derived.by(() => {
        void settingsRev;
        const plugin = coachHost();
        if (!plugin?.aiCardService?.coachChat) return false;
        try {
            // topic#108：只传 flag 会把「槽位已空但旧声明 true」当成已配置，改为传真实槽位/明文
            const aiPresence = resolveSecretPresence(
                plugin as any,
                "aiKey",
                plugin.settings?.aiKey,
                plugin.settings?.aiKeyConfigured,
            );
            return resolveCardsAiEligibility(
                {
                    aiMode: plugin.settings?.aiMode,
                    aiEndpoint: plugin.settings?.aiEndpoint,
                    aiKey: aiPresence.value,
                },
                { hasKey: aiPresence.hasKey, hasSiyuanKey: hasSiyuanAiApiKey() },
            ).configured;
        } catch {
            return false;
        }
    });
    async function coachRequest(
        task: "hint" | "feynman" | "error-cause" | "card-repair",
        payload: { system: string; user: string },
        opts?: { signal?: AbortSignal },
    ): Promise<string> {
        const service = coachHost()?.aiCardService;
        if (!service?.coachChat) throw new Error(t?.review?.aiNotConfigured ?? "AI 尚未配置");
        const result = await service.coachChat({
            task,
            system: payload.system,
            user: payload.user,
            // 只带块级归属（不读取/外发笔记正文）：由 egress-guard 解析块→文档→笔记本，
            // 命中加密本或禁止外发名单一律阻断
            provenance: current?.blockID ? { blockIDs: [current.blockID] } : {},
            ...(opts?.signal ? { signal: opts.signal } : {}),
        });
        return result?.text ?? "";
    }
    /**
     * A5-1（发版前 P1）：3.9 插件卡型（`plugin:*`）的 AI 修卡落点。
     *
     * 旧桥只认「插件自建块（custom-lv-ai-card）/ 用户笔记原文」两种落点：attr-qa、考试题、有序卡
     * 这类原生插件卡源既没有那个块属性、也不是用户原文，点「生成改写建议」100% 被 user-note 红线
     * 拦掉，还错说「该卡来自你的笔记原文」。现在显式识别 `plugin:<ns>:<type>` 卡源，只改卡源
     * `pluginData` 里的文字字段（question/answer/hint/stem/analysis/title），卡型/模板/选项/答案键
     * 一律不交给模型，原件 Markdown 一个字都不动。
     */
    const PLUGIN_REPAIR_EDITABLE_KEYS = ["question", "answer", "hint", "stem", "analysis", "title"] as const;
    function newRepairOperationID(): string {
        return `lv-repair-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
    /**
     * 当前卡是否是 3.9 插件卡源；是则返回卡源实体 ID。
     * 队列卡（v2-adapter）通常已带 v2SourceType/v2SourceID；原生会话队列卡可能没带，
     * 这时补一次 render model 读取来确认（只读，不写任何东西）。
     */
    async function resolvePluginCardSource(): Promise<{ sourceID: string; sourceType: string } | null> {
        const card = current as any;
        const cardID = String(card?.cardID ?? "").trim();
        let renderModel: any = null;
        if (!String(card?.v2SourceType ?? "").startsWith("plugin:") && cardID && (card?.isV2Card || (ctx.getV2State?.() ?? null) === "Active")) {
            renderModel = await fetchV2RenderModelSafe(cardID).catch(() => null);
        }
        const sourceType = String(card?.v2SourceType ?? renderModel?.source?.sourceType ?? "").trim();
        if (!sourceType.startsWith("plugin:")) return null;
        const sourceID = String(card?.v2SourceID ?? renderModel?.source?.id ?? "").trim();
        if (!sourceID) return null;
        return { sourceID, sourceType };
    }
    /** 读卡源实体（含 revisionID，用于乐观锁） */
    async function readPluginCardSource(sourceID: string): Promise<{ pluginData: Record<string, unknown>; revisionID?: string }> {
        const res = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
        const payload = (res?.revision?.payload ?? {}) as Record<string, unknown>;
        const raw = payload.pluginData;
        const pluginData = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        return { pluginData, revisionID: res?.revision?.revisionID };
    }
    function pluginRepairEditableKeys(pluginData: Record<string, unknown>): string[] {
        return PLUGIN_REPAIR_EDITABLE_KEYS.filter((key) => {
            const value = pluginData[key];
            return typeof value === "string" && value.trim().length > 0;
        });
    }
    /** 插件卡源改写请求：只要 JSON 字段改写，禁止新增字段/改卡型 */
    function buildPluginSourceRepairPrompt(
        card: { question: string; answer: string },
        sourceType: string,
        pluginData: Record<string, unknown>,
        editableKeys: string[],
    ): { system: string; user: string } {
        const editable: Record<string, string> = {};
        for (const key of editableKeys) editable[key] = String(pluginData[key] ?? "").trim();
        const material = [
            `【卡型】${sourceType}`,
            `【用户看到的问题】${String(card.question ?? "").slice(0, 1200)}`,
            `【参考答案】${String(card.answer ?? "").slice(0, 1200)}`,
            `【当前字段（JSON）】${JSON.stringify(editable, null, 2).slice(0, 4000)}`,
        ].filter(Boolean).join("\n");
        return {
            system: [
                "任务：改写这张插件卡的文字字段，让它更容易记住、不再泄题。",
                "只允许：拆分多知识点、补足条件、把答案移出题面、改写题面表述。",
                "禁止：更换知识点/数值/专业结论，新增材料中没有的事实；禁止新增字段或改动卡型、模板、选项、答案键。",
                `只返回 JSON 对象，键必须是这些之一：${editableKeys.join("、")}；另外可带一个 "reason" 说明改动点。`,
            ].join("\n"),
            user: `${material}\n\n请给出改写后的字段 JSON。`,
        };
    }
    /** 解析插件卡源字段改写；只收白名单内、非空的字符串字段，解析不出可写内容就抛错（不静默写空） */
    function parsePluginSourceRepair(raw: string, editableKeys: string[]): Record<string, unknown> {
        const text = String(raw ?? "").trim();
        const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
        const body = fence ? fence[1] : text;
        const start = body.indexOf("{");
        const end = body.lastIndexOf("}");
        if (start < 0 || end <= start) throw new Error("模型没有返回可用的字段改写（需要 JSON）");
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
        } catch {
            throw new Error("模型返回的改写不是合法 JSON，没有写入任何内容");
        }
        const allowed = new Set(editableKeys);
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed && typeof parsed === "object" ? parsed : {})) {
            if (!allowed.has(key)) continue;
            if (typeof value !== "string" || !value.trim()) continue;
            patch[key] = value.trim();
        }
        if (Object.keys(patch).length === 0) throw new Error("模型没有给出任何可写入的字段变化");
        return patch;
    }
    /** 提示词里要如实告诉模型是哪一类插件卡（loadTarget 时记下，suggest 直接用） */
    let repairPluginSourceType = "";
    /** 坏卡改写桥：插件卡源只写 pluginData；插件自建块原地改写；用户笔记原文按红线拒绝（组件会显示替代路径） */
    const coachRepairBridge = {
        loadTarget: async () => {
            const pluginSource = await resolvePluginCardSource();
            if (pluginSource) {
                const { pluginData } = await readPluginCardSource(pluginSource.sourceID);
                repairPluginSourceType = pluginSource.sourceType;
                const editableKeys = pluginRepairEditableKeys(pluginData);
                if (editableKeys.length === 0) throw new Error("这张插件卡没有可改写的文字字段（选项/答案键不交给 AI），请用卡片编辑器修改");
                const question = String(pluginData.question ?? pluginData.stem ?? pluginData.title ?? pluginData.textFallback ?? "").trim();
                const answer = String(pluginData.answer ?? pluginData.analysis ?? "").trim();
                return {
                    blockID: current?.blockID ?? "",
                    markdown: [question, answer].filter(Boolean).join("\n\n"),
                    attrs: {},
                    target: "plugin-card-source" as const,
                    sourceID: pluginSource.sourceID,
                    pluginData,
                };
            }
            const blockID = current?.blockID ?? "";
            if (!blockID) throw new Error("当前卡缺少块 ID，无法定位坏卡");
            const [attrs, markdown] = await Promise.all([getBlockAttrs(blockID), getBlockMarkdown(blockID)]);
            return {
                blockID,
                markdown,
                attrs,
                target: attrs?.["custom-lv-ai-card"] === "true" ? ("plugin-created-block" as const) : ("user-note" as const),
            };
        },
        suggest: async (
            target: { blockID: string; markdown: string; target: string; sourceID?: string; pluginData?: Record<string, unknown> },
            opts?: { signal?: AbortSignal },
        ) => {
            if (target.target === "plugin-card-source") {
                const pluginData = target.pluginData ?? {};
                const editableKeys = pluginRepairEditableKeys(pluginData);
                if (editableKeys.length === 0) throw new Error("这张插件卡没有可改写的文字字段");
                const sourceType = repairPluginSourceType || String((current as any)?.v2SourceType ?? "plugin:*");
                const raw = await coachRequest("card-repair", buildPluginSourceRepairPrompt(coachCard, sourceType, pluginData, editableKeys), opts);
                // 卡源模式的 diff 由 planCardSourceRewrite 按字段生成，afterMarkdown 不参与写入
                return { afterMarkdown: "", pluginData: parsePluginSourceRepair(raw, editableKeys) };
            }
            const raw = await coachRequest("card-repair", buildBadCardRewritePrompt(coachCard, target.markdown), opts);
            const proposal = parseBadCardRewrite(raw, target.markdown);
            return { afterMarkdown: proposal.afterMarkdown, reason: proposal.reason };
        },
        readMarkdown: (blockID: string) => getBlockMarkdown(blockID),
        writeMarkdown: async (blockID: string, markdown: string) => {
            await updateBlock("markdown", markdown, blockID);
        },
        /**
         * 卡源写入端口：只覆盖 pluginData（namespace/版本/卡型原样保留），带 expectedRevisionID
         * 乐观锁；写完按 static 模板 reconcile，否则原生面板还显示旧卡面。
         */
        writePluginData: async (sourceID: string, pluginData: Record<string, unknown>) => {
            const res = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
            const payload = (res?.revision?.payload ?? {}) as Record<string, unknown>;
            const revisionID = res?.revision?.revisionID;
            await mutateFlashcardEntities({
                operationID: newRepairOperationID(),
                mutations: [{
                    entityType: "cardSource",
                    entityID: sourceID,
                    ...(revisionID ? { expectedRevisionID: revisionID } : {}),
                    updatedAt: Date.now(),
                    deleted: false,
                    payload: {
                        ...payload,
                        pluginNamespace: payload.pluginNamespace,
                        pluginDataVersion: Number(payload.pluginDataVersion ?? PLUGIN_DATA_VERSION) || PLUGIN_DATA_VERSION,
                        pluginData,
                    },
                }],
            });
            await reconcileFlashcardSource({
                operationID: newRepairOperationID(),
                sourceID,
                updatedAt: Date.now(),
            }).catch((err) => {
                lvLog("warn", `[coach-repair] 卡源已写入但 reconcile 失败（下次打开该卡时会自愈）：${sanitizeLvUserError(err)}`);
            });
        },
    };
    /** AS-3：卡面加载失败占位（区别于队列级 errorMsg——队列保持可用，占位可重试） */
    let faceError = $state("");
    // 卡面尚未加载时不允许提前翻面，避免空卡面进入评分流程。
    const faceReady = $derived(isCardFaceReady(cardHtml, faceError));
    /** AS-3：富内容特征提示（随卡面派生） */
    let faceRich = $derived(cardHtml ? analyzeFaceRichness(cardHtml) : null);
    let faceHints = $derived(deriveFaceHints(faceRich));
    function faceHintText(key: string): string {
        return resolveFaceHintLabel(key, (t as any).aiFace?.hint);
    }
    // 复习范围（M3·FR1）：all | deck:<id> | notebook:<id>
    // 初值语义：范围仅经命令/考试入口传入一次，运行时由用户切换；
    // 空串/未知的持久化范围归一为 all（否则 select 空白、下拉无选中项）
    // svelte-ignore state_referenced_locally
    let scopeKey = $state(normalizeScopeKey(initialScope));
    // svelte-ignore state_referenced_locally
    let isCramMode = $state(Boolean(initialCram || ctx.isCramMode));
    // svelte-ignore state_referenced_locally
    let cramActive = $state(Boolean(initialCram || ctx.isCramMode));
    let cramScope = $state<CramScope>("all");
    let cramRandomOrder = $state(false);
    let showCramModal = $state(false);
    let cramSubsetCards = $state<QueueCard[] | null>(null);
    interface FormalSessionBackup {
        reviewedIDs: string[];
        sessionSkipped: string[];
        sessionNew: number;
        sessionReview: number;
        sessionForget: number;
        sessionSkip: number;
        sessionQuizTotal: number;
        sessionQuizCorrect: number;
        pendingRequeues: DelayedRequeue<QueueCard>[];
        history: ReviewHistorySnapshot<QueueCard>[];
        purpose: SessionPurpose;
        sessionDone: boolean;
        forgottenCardIDs: string[];
        sessionStarredCardIDs: string[];
        sessionStartedAt: number;
    }
    let formalSessionBackup: FormalSessionBackup | null = null;
    let isDocumentReview = $state(false);
    let docReviewQueue = $state<DocReviewItem[]>([]);
    let currentDocReviewItem = $state<DocReviewItem | null>(null);
    /** 文档温故评级防重锁：双击/连点只产生一次写入与一次队列推进 */
    let docRateBusy = $state(false);
    /** LV-UX-10：文档温故 1–4 评分后的短撤销快照（8s 自动收起） */
    let lastDocRatingUndo = $state<{
        item: DocReviewItem;
        rating: 1 | 2 | 3 | 4;
        prevAttrs: Record<string, string | null>;
    } | null>(null);
    let docRatingUndoTimer: ReturnType<typeof setTimeout> | null = null;
    const DOC_RATING_LABELS: Record<1 | 2 | 3 | 4, string> = { 1: "重读", 2: "需加强", 3: "顺畅", 4: "精通" };
    function docRatingLabel(rating: 1 | 2 | 3 | 4): string {
        const label = t?.review?.docRatingLabels?.[String(rating)];
        return typeof label === "string" && label.trim() ? label : DOC_RATING_LABELS[rating];
    }
    function docRatingUndoBarText(title: string, rating: 1 | 2 | 3 | 4): string {
        const label = docRatingLabel(rating);
        const tpl = t?.review?.docReviewRatedAs;
        if (typeof tpl === "string" && tpl.trim()) {
            return tpl.replace(/\$\{title\}/g, title).replace(/\$\{rating\}/g, label);
        }
        return `已将《${title}》评为「${label}」`;
    }
    function clearDocRatingUndo(): void {
        if (docRatingUndoTimer) {
            clearTimeout(docRatingUndoTimer);
            docRatingUndoTimer = null;
        }
        lastDocRatingUndo = null;
    }
    // WO-09：当前文档的阅读断点恢复计划（续读比例 / 块锚点 / PDF 页码）
    let docReadingResume = $state<DocReadingResume | null>(null);
    let decks: RiffDeck[] = $state([]);
    let notebooks: Notebook[] = $state([]);
    let sessionNew = $state(0);
    let sessionReview = $state(0);
    let sessionForget = $state(0);
    let sessionSkip = $state(0);
    let sessionQuizTotal = $state(0);
    let sessionQuizCorrect = $state(0);
    let sessionDone = $state(false);
    /** 空队列时若 V2 存在未解决冲突卡片：记录数量用于空态解释（内核 startSession 不排入冲突卡）。 */
    let conflictEmptySummary = $state<{ cards: number; due: number } | null>(null);
    /** 思源 3.9.1+ startSession 权威信号 conflictBlocked=true（范围内卡全被冲突排除）。 */
    let conflictBlockedByKernel = $state(false);
    // T07 结果页（docs/13 §9）：真实剩余到期（共享缓存，完成时读取；null=未取到不显示）
    let remainingDue = $state<number | null>(null);
    $effect(() => {
        if (!sessionDone) return;
        const v2State = ctx.getV2State?.() ?? null;
        if (v2State === "Active" && hasV2TransportAvailable()) {
            void finishV2SessionSafe(v2State, activeV2SessionID);
            activeV2SessionID = "";
            void summarizeV2OverviewDualTrack(v2State)
                .then((ov) => (remainingDue = ov?.dueCount ?? null))
                .catch(() => (remainingDue = null));
            return;
        }
        dueCache.get?.("")
            ?.then((d) => (remainingDue = d?.unreviewedCount ?? null))
            ?.catch(() => (remainingDue = null));
    });
    let loading = $state(false);
    let errorMsg = $state("");
    let submitting = $state(false); // 评分/跳过提交锁（AJ8：重复点击只产生一次写入）
    /** SK3：当前在途的评分 Promise。在途期间连点复用同一 Promise；返回确认等待它落定。 */
    let rateInFlight: Promise<void> | null = null;
    let loadSeq = 0;                // 卡面异步加载序号（AJ10：旧 DOM 不覆盖新卡）
    let queueSeq = 0;               // 队列请求序号（AQ-19：旧范围/旧重试响应不覆盖新队列）
    let queueV2State: FlashcardV2State | null = null;
    let isDisposed = false;
    // AQ-13：题面呈现时刻（monotonic 按壁钟差），评分时按设置封顶后记入 revlog.dur
    let cardShownAt = 0;
    let sessionSkipped = $state<string[]>([]); // 本场跳过排除集（AJ9：跳过的卡不再被下一批拉回）
    // svelte-ignore state_referenced_locally
    let starredCardIDs = $state<Set<string>>(new Set(ctx.getStarredCardIDs?.() ?? [])); // 星标重点卡片集合（对标 Anki Flag / Quizlet Starred）
    let sessionStarredCardIDs = $state<Set<string>>(new Set()); // 本场星标卡片 ID 集合（供完成屏统计与专项突击）
    let forgottenCardIDs = $state<Set<string>>(new Set()); // 本场遗忘卡片 ID 集合（供完成屏强化突击）
    const sessionCardMap = new Map<string, QueueCard>(); // 本场经历卡片字典（cardID -> QueueCard）
    let qualityExcludedCardIDs = $state<string[]>([]); // 结构无效/未能验证的存量卡：仅本场排除，不改内核 due
    let memoryBuriedCardIDs = $state<string[]>([]); // 本场被内核埋藏的同源兄弟卡：即时出队且不再被下一批拉回
    let lastAnswered = $state<{ html: string; card: RiffDueCard; revealed: boolean } | null>(null); // 回看数据源（AJ2：不再自动打开）

    function isCardStarred(card: QueueCard | null | undefined): boolean {
        if (!card) return false;
        if (card.cardID === current?.cardID && currentCardAttrs?.[ATTR_LV_STARRED] === "true") {
            return true;
        }
        return starredCardIDs.has(card.cardID) || (Boolean(card.blockID) && starredCardIDs.has(card.blockID));
    }

    // ---- 演示私密模式（真脱敏）：开关来自设置页/命令面板的同一份单例 ----
    let privacyRev = $state(0);
    const privacyActive = $derived.by(() => {
        privacyRev;
        return presentationPrivacy.getState().enabled;
    });
    const privacyMaskThumbnails = $derived.by(() => {
        privacyRev;
        return presentationShouldMaskThumbnail();
    });
    const presentedDecks = $derived.by(() =>
        decks.map(deck => (privacyActive ? { ...deck, name: presentationFilterTargetName(deck.name) } : deck)),
    );

    // ---- 原生旗标 / 稍后编辑 / 兄弟卡即时出队（WO-05）----
    const nativeFlaggedByPlugin = new Set<string>(); // 只清自己打过的旗标，绝不清用户在原生界面手打的旗标
    let nativeFlagBusy = $state(false);

    function isV2ActiveCard(): boolean {
        return (ctx.getV2State?.() ?? null) === "Active" && Boolean((current as any)?.isV2Card);
    }

    /** 星标联动原生旗标：V2 卡写 manageCards setFlag=1（原生复习界面同样看到旗标） */
    async function syncNativeFlagForStar(cardID: string, starred: boolean): Promise<void> {
        if (!cardID) return;
        if ((ctx.getV2State?.() ?? null) !== "Active") return;
        try {
            if (starred) {
                await setV2CardFlag([cardID], 1);
                nativeFlaggedByPlugin.add(cardID);
            } else if (nativeFlaggedByPlugin.has(cardID)) {
                await setV2CardFlag([cardID], 0);
                nativeFlaggedByPlugin.delete(cardID);
            }
        } catch {
            // 原生旗标是旁路：内核不支持/超时不阻断星标
        }
    }

    /**
     * 「今天不学」写原生 bury：V2 卡走 manageCards 原生 bury（buriedUntil=今日结束、reason=暂停原因），
     * 内核不支持或失败时退回内核今日跳过；两者都失败就只剩本地暂缓（已有提示）。
     */
    async function buryNativelyForSuspend(card: QueueCard): Promise<void> {
        if (!card?.cardID) return;
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);
        if ((ctx.getV2State?.() ?? null) === "Active" && (card as any).isV2Card) {
            try {
                const ok = await manageV2CardsSafe("bury", [card.cardID], {
                    // 3.9 复议原生收口（6807 实测）：字段名是 buriedUntil + reason，不是 buryUntil/buryReason
                    buriedUntil: endOfDay.getTime(),
                    reason: "suspend-today",
                });
                if (ok) return;
            } catch {
                // 内核没有 bury 动作：落到今日跳过
            }
        }
        try {
            await skipReviewRiffCard(card.deckID, card.cardID);
        } catch {
            // 双轨都不可用时保持本地暂缓（已提示「仅今日暂缓」）
        }
    }

    async function toggleNativeFlagCurrent(): Promise<void> {        const card = current;
        if (!card || nativeFlagBusy) return;
        if (!isV2ActiveCard()) {
            showMessage(tx("c1254_cards_0110", "原生旗标只在思源 3.9 闪卡（V2 Active）下可用"), 2600, "info");
            return;
        }
        nativeFlagBusy = true;
        try {
            const next = !nativeFlaggedByPlugin.has(card.cardID);
            await setV2CardFlag([card.cardID], next ? 1 : 0);
            if (next) nativeFlaggedByPlugin.add(card.cardID);
            else nativeFlaggedByPlugin.delete(card.cardID);
            showMessage(next ? tx("c1254_cards_0111", "已打思源原生旗标 1") : tx("c1254_cards_0112", "已清除原生旗标"), 1800, "info");
        } catch (e: any) {
            showMessage(friendlyError(e, t), 2600, "error");
        } finally {
            nativeFlagBusy = false;
        }
    }

    /** 原生「稍后编辑」：把本卡放进 3.9 稍后修订清单（不改排期） */
    async function markCurrentEditLater(): Promise<void> {
        const card = current;
        if (!card) return;
        if (!isV2ActiveCard()) {
            showMessage(tx("c1254_cards_0113", "稍后编辑标记只在思源 3.9 闪卡（V2 Active）下可用"), 2600, "info");
            return;
        }
        const note = String(currentRiffTitle || "").trim() || "复习时标记：稍后回原文修订";
        try {
            await setFlashcardEditLater({
                cardID: card.cardID,
                enabled: true,
                note: note.slice(0, 80),
                changedAt: Date.now(),
            });
            showMessage(tx("c1254_cards_0114", "已标记稍后编辑（原生稍后修订清单可见）"), 2000, "info");
        } catch (e: any) {
            showMessage(friendlyError(e, t), 2600, "error");
        }
    }

    /**
     * 兄弟卡即时出队：V2 评分回执带 buriedSiblingIDs（同源兄弟已被内核埋到今天结束），
     * 但本场内存队列还留着它们——翻过去就是剧透。这里把待复习/延迟重现/Cram 子集一并剔除。
     */
    function evictBuriedSiblingsFromMemory(cardIDs: readonly string[]): number {
        const result = evictCardsFromMemoryQueue(
            { queue, pending: pendingRequeues, subset: cramSubsetCards },
            cardIDs,
            card => card.cardID,
        );
        if (result.removed === 0) return 0;
        queue = result.queue;
        if (result.pending.length !== pendingRequeues.length) pendingRequeues = result.pending as typeof pendingRequeues;
        if (result.subset) cramSubsetCards = result.subset;
        // 只在本场做「不再拉回」的排除，不污染结构无效卡计数（那是质量口径，不是埋藏口径）
        memoryBuriedCardIDs = [...new Set([...memoryBuriedCardIDs, ...result.removedCardIDs])];
        return result.removed;
    }

    const requeueWaiting = $derived(isRequeueWaiting(sessionDone, Boolean(current), pendingRequeues.length, loading, Boolean(errorMsg)));
    const requeueWaitSeconds = $derived(calculateRequeueWaitSeconds(nextRequeueDelay(pendingRequeues, requeueNow)));

    const requeueScheduler = createDelayedRequeueScheduler<QueueCard>({
        getPending: () => pendingRequeues,
        setPending: (next) => { pendingRequeues = next; },
        onTick: (now) => { requeueNow = now; },
        isLoading: () => loading,
        onDue: (due) => {
            queue = [...queue, ...due];
            sessionDone = false;
            if (!current && queue.length > 0) {
                void setCurrent(queue[0]);
            }
        },
    });

    function stopRequeueTimers() {
        requeueScheduler.stop();
    }

    function scheduleRequeueTimer() {
        requeueScheduler.schedule();
    }

    function releaseDueRequeues() {
        requeueScheduler.releaseDue();
    }

    function queueDelayedRequeue(card: QueueCard) {
        pendingRequeues = enqueueDelayedRequeue(pendingRequeues, markAsRequeueCard(card));
        requeueScheduler.schedule();
    }

    function clearPendingRequeues() {
        pendingRequeues = [];
        requeueScheduler.stop();
    }

    /** 等候页「提前作答」：取最早到期的内核 repeatDue 卡提前出题，评分时携带 learnAhead。 */
    function learnAheadNext() {
        if (submitting || rescheduleBusy || dismissBusy || pendingRequeues.length === 0) return;
        const sorted = [...pendingRequeues].sort((a, b) => a.dueAt - b.dueAt);
        const next = sorted[0];
        pendingRequeues = pendingRequeues.filter(item => item !== next);
        const card: QueueCard = { ...next.card, v2LearnAhead: true };
        if (pendingRequeues.length > 0) requeueScheduler.schedule();
        else requeueScheduler.stop();
        sessionDone = false;
        queue = [...queue, card];
        void setCurrent(card);
        showMessage(t.review.learnAheadToast, 2400, "info");
    }

    /** 复习中调整当前卡片所属卡组：V2 走 setReviewSetMemberships（目标 include + 来源移出），不打断当前卡。 */
    async function moveCurrentToDeck(targetDeckID: string): Promise<boolean> {
        const card = current;
        const cleanTarget = String(targetDeckID || "").trim();
        if (!card?.cardID || !cleanTarget) return false;
        const v2State = ctx.getV2State?.() ?? null;
        if (v2State !== "Active" || !(card as any).isV2Card || !hasV2TransportAvailable()) {
            showMessage(t.review.moveDeckV2Only, 3000, "info");
            return false;
        }
        const sourceDeckID = String(card.deckID || (scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "")).trim();
        if (sourceDeckID === cleanTarget) return true;
        const targetDeck = presentedDecks.find(d => d.id === cleanTarget) as any;
        const sourceDeck = presentedDecks.find(d => d.id === sourceDeckID) as any;
        try {
            await setV2ReviewSetMembershipsSafe(cleanTarget, [card.cardID], "include");
            if (sourceDeckID) {
                await setV2ReviewSetMembershipsSafe(
                    sourceDeckID,
                    [card.cardID],
                    sourceDeck?.isDynamic ? "exclude" : "automatic",
                );
            }
            if (current && current.cardID === card.cardID) {
                (current as any).deckID = cleanTarget;
            }
            card.deckID = cleanTarget;
            sessionCardMap.set(card.cardID, card);
            invalidateDueCache();
            const deckName = targetDeck?.name ?? cleanTarget;
            showMessage(t.review.moveDeckDone.replace("${deck}", deckName), 2400, "info");
            return true;
        } catch (e: any) {
            showMessage(friendlyError(e, t), 3600, "error");
            return false;
        }
    }

    function changeScope() {
        // 用户主动切换范围：退出智能牌组会话，回到普通范围复习（不污染规则）。
        if (smartDeckRule || smartDeckMissing) {
            smartDeckRule = null;
            smartDeckMissing = false;
            smartDeckPreview = null;
            smartDeckTrimNotice = null;
        }
        // 延迟卡属于原范围；切换范围后丢弃，避免跨范围误出卡。
        clearPendingRequeues();
        recovery = null;
        void loadQueue();
    }
    // BI-9：中断恢复分支（快照存在时给出四选一；不自动重复评分/写卡）
    let recovery = $state<RecoveryOption[] | null>(null);
    // BI-27 返场分流横幅（跨天 + 上日收工原因；展示性方案，可忽略）
    let returnBanner = $state<{ planText: string; steps: string[]; capText: string } | null>(null);
    let recoverySnap: RecoverySnapshot | null = null;
    // BI-8：收工原因（done 屏收集；可跳过，写入当日现场供恢复横幅/返场分流读取）
    // svelte-ignore state_referenced_locally -- 初值刻意的：恢复路径在 onMount 恢复现场时回填 endPicked
    let endPicked = $state<string | null>(ctx.getSessionState()?.endReason ?? null);
    function pickEnd(r: EndReason) {
        if (recordSessionEndReason(ctx.getSessionState(), r, ctx.saveSessionState)) {
            endPicked = r;
        }
    }
    // BI-10：长期返场检查横幅（只读预览；触发=长间隔或大积压；仅本次会话内可关闭）
    let returnItems = $state<{ key: string; level: string; text: string }[] | null>(null);
    let returnDismissed = $state(false);
    function loadReturnCheck() {
        if (!ctx.getReturnCheckFacts) return;
        ctx.getReturnCheckFacts().then(f => {
            if (!f || returnDismissed || !isLongReturn(f)) return;
            returnItems = formatReturnCheckItems(f, (path) => resolveI18nPath(t, path));
        }).catch(() => { /* 事实聚合失败=不弹横幅，不影响复习 */ });
    }
    // BI-13：减负选择（只读建议；点击展开对 due/历史的影响说明，可跳过）
    const reliefChoices = loadReliefChoices();
    let reliefOpen = $state<LoadChoice | null>(null);
    function onReliefPick(key: LoadChoice) {
        reliefOpen = toggleReliefChoice(reliefOpen, key);
        // 「缩小范围」联动范围选择器（聚焦提示用户收窄；不代选任何范围）
        if (key === "narrow") {
            toolbarRef?.focusScope?.();
        }
    }
    // BI-2：本次会话目的（默认复习到期；informal 目的完成屏不庆祝每日目标）
    // svelte-ignore state_referenced_locally
    let purpose = $state<SessionPurpose>(initialCram ? "practice" : "review");
    let toolbarRef = $state<any>(null);
    let prefsRef = $state<any>(null);

    function focusScopeInPrefs() {
        prefsOpen = true;
        void prefsRef?.focusScope?.();
    }

    // 撤销历史栈（M3·FR7，ZY 技法：快照恢复 + 内核重评时按官方缓存恢复原状态）
    let history = $state<ReviewHistorySnapshot<QueueCard>[]>([]);

    /** 会话启动时锁死业务日期（防止跨午夜复习中途切日割裂进度快照） */
    const sessionDate = todayKey();

    /** 会话快照统一出口（AQ-2）：计数与 skip 集合的当前值即时落盘；Cram 突击快刷模式不污染正式每日快照 */
    function persistSession() {
        // 智能牌组与 Cram 一样不写入每日正式续场快照，避免覆盖普通队列的续场进度。
        if (cramActive || smartDeckRule) return;
        ctx.saveSessionState(createSessionSnapshot(
            sessionDate,
            reviewedIDs,
            sessionSkipped,
            { new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip },
            sessionQuizTotal,
            sessionQuizCorrect
        ));
    }

    // 回看上一张（M3·FR6）
    let peek = $state<{ html: string; card: RiffDueCard; revealed: boolean } | null>(null);
    // 超时倒计时（M3·FR8）
    let timeoutLeft = $state(0);
    // docs/13 §6：「遗忘」限时到点标记——揭示答案并提示自评，不自动记分
    let timeoutExpired = $state(false);
    let countdownCtrl: ReviewCountdownController | null = null;
    // AT-10：最近一次生效的超时参数（设置变更时对比决定是否重启计时）
    let lastTimeoutMode: "off" | "reveal" | "forget" = "off";
    let lastTimeoutSeconds = 60;
    // 打字模式（M4·FR2，全局练习模式）
    let typingInput = $state("");
    let typingGrade = $state<{ chars: { ch: string; ok: boolean }[]; suggested: Rating1to4; isTypo?: boolean } | null>(null);
    let expectedText = $state("");
    let syncWaitingMsg = $state("");
    // 评分音效（M 组 P2，Web Audio 合成）
    let audioCtx: AudioContext | null = null;
    // 分面 TTS：正面/背面/字段配置、切卡停止与销毁回收统一交给 createTtsSession；
    // profile 是可变对象，朗读前同步最新语速/音色，无需重建会话。
    const ttsProfile: TtsFacetProfile = { fallback: { rate: 1, pitch: 1, volume: 1 } };
    let ttsSession: TtsSession | null = null;
    // 快捷键帮助覆盖层（AB 组）
    let helpOpen = $state(false);
    // AS-4：读屏播报（评分/跳过/加载/完成 → polite；错误 → assertive）
    let liveMsg = $state("");
    let liveTone = $state<"polite" | "assertive">("polite");
    function announce(msg: string, tone: "polite" | "assertive" = "polite") {
        const item = createLiveAnnouncement(msg, tone);
        liveMsg = item.msg;
        liveTone = item.tone;
    }
    // 移动端软键盘动态避让（visualViewport，防输入法遮挡题面与评分栏）
    let keyboardInset = $state(0);
    const isKeyboardOpen = $derived(keyboardInset > 120);
    // 实测评分栏高度，供移动端内容区预留底部避让空间（防止固定底栏盖住卡面元信息）
    let reviewDockEl = $state<HTMLElement | null>(null);
    let reviewDockH = $state(78);
    $effect(() => {
        if (!reviewDockEl) return;
        const el = reviewDockEl;
        const measure = () => {
            const h = Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 0);
            if (h > 0) reviewDockH = h;
        };
        measure();
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    });

    const throttledViewportChange = rafThrottle(() => {
        if (isDisposed || typeof window === "undefined" || !window.visualViewport) return;
        const res = computeKeyboardViewportState(window.innerHeight, window.visualViewport.height);
        keyboardInset = res.keyboardInset;
        if (res.isKeyboardOpen && document.activeElement && safeNodeContains(rootEl, document.activeElement)) {
            (document.activeElement as HTMLElement).scrollIntoView?.({ block: "nearest", behavior: (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) ? "auto" : "smooth" });
        }
    });

    function onViewportChange() {
        throttledViewportChange();
    }
    let showReschedule = $state(false);
    /** BX-3 本场偏好：覆盖全局设置（仅当前复习面板生命周期内有效，切页后还原） */
    let sessionOverride: Partial<ReviewSettings> = $state({});
    /** AT-10 补充：ctx.settings() 返回普通对象（非响应式），出题形态/判定类 derived 无法感知
     * 设置保存——以版本号信号桥接 settings-changed 广播，保存后立即按新设置出题（C-3 审计修复） */
    let settingsRev = $state(0);
    let prefsOpen = $state(false);
    /** BI-12 时间预算：本场维度（非全局设置，不进覆盖集）；预算到≠失败——只提示不强制收工 */
    let budgetMin = $state(0);
    let budgetStartedAt = $state(0);
    let budgetAvg = $state(10); // 设定预算时按 revlog dur 采样一次
    let budgetNow = $state(0);
    $effect(() => {
        if (budgetMin <= 0 || budgetStartedAt <= 0) return;
        budgetNow = Date.now();
        const t = setInterval(() => { budgetNow = Date.now(); }, 1000);
        return () => clearInterval(t);
    });
    function setBudget(min: number) {
        budgetMin = min;
        const b = initBudgetSession(min, ctx.getRevlog().entries.map(e => e.dur));
        budgetStartedAt = b.startedAt;
        budgetNow = b.now;
        budgetAvg = b.avgSec;
    }
    const budgetLeft = $derived(budgetLeftSec(budgetStartedAt, budgetMin, budgetNow || Date.now()));
    const budgetExpired = $derived(isBudgetExpired(budgetStartedAt, budgetMin, budgetNow || Date.now()));
    const budgetEstimate = $derived(
        resolveBudgetEstimate(budgetLeft, budgetExpired, budgetMin, budgetAvg, queue.length)
    );
    function budgetClockText(): string {
        return formatBudgetClock(budgetLeft);
    }
    /** 统一设置读取：本场覆盖优先，否则走全局设置 */
    function eff(): ReviewSettings {
        return mergeSessionPrefs(ctx.settings() as unknown as Record<string, unknown>, sessionOverride) as unknown as ReviewSettings;
    }
    const hasOverrides = $derived(Object.keys(sessionOverride).length > 0);
    /** R52 review 面 eyebrow：当前卡的卡组名优先，退回所选范围文案（不暴露原始 deckID） */
    const headScopeLabel = $derived.by(() => {
        if (smartDeckRule) return `${tx("c1254_cards_0082", "智能")} · ${smartDeckRule.name}`;
        return resolveHeadScopeLabel(scopeKey, current?.deckID, decks, notebooks, t.review);
    });
    const smartDeckNoticeText = $derived.by(() => {
        if (!smartDeckRule || loading || errorMsg) return "";
        const parts: string[] = [];
        const trim = smartDeckTrimNotice;
        if (trim && (trim.presetDailyLimited || trim.actual < trim.eligible)) {
            parts.push(tx("c1254_cards_0083", "受各卡组今日新卡/复习上限限制，本场实际可复习 ${actual} 张（规则可复习 ${eligible} 张）", {
                actual: trim.actual,
                eligible: trim.eligible,
            }));
        }
        if (smartDeckPreview && smartDeckPreview.conflictCount > 0) {
            parts.push(tx("c1254_cards_0084", "另有 ${n} 张因未解决同步冲突已跳过；请在思源「管理闪卡 → 冲突」处理后再刷新。", {
                n: smartDeckPreview.conflictCount,
            }));
        }
        return parts.join(" ");
    });
    const smartDeckEmptyCopy = $derived.by(() => {
        const preview = smartDeckPreview;
        const conflictCount = preview?.conflictCount ?? 0;
        if (conflictBlockedByKernel || (preview && preview.eligibleCount === 0 && conflictCount > 0)) {
            return {
                title: tx("c1254_cards_0087", "规则匹配的 ${n} 张卡片存在未解决冲突，暂不能复习", { n: conflictCount || 1 }),
                desc: tx("c1254_cards_0088", "未解决冲突的卡片不会被思源闪卡排入复习队列；请在思源「管理闪卡 → 冲突」中选择要保留的版本，然后点刷新继续。"),
            };
        }
        if (preview && preview.eligibleCount > 0 && (smartDeckTrimNotice?.presetDailyLimited || smartDeckTrimNotice?.actual === 0)) {
            return {
                title: tx("c1254_cards_0089", "今日新卡/复习额度已用完"),
                desc: tx("c1254_cards_0090", "规则可复习 ${eligible} 张，但各卡组今日上限已用尽；明日自动恢复，已完成的复习不受影响。", {
                    eligible: preview.eligibleCount,
                }),
            };
        }
        const name = smartDeckRule?.name ?? "";
        const matched = preview?.matchedTotal ?? 0;
        const notDue = preview?.notDueCount ?? 0;
        return {
            title: tx("c1254_cards_0085", "智能牌组「${name}」暂无当前可复习卡片", { name }),
            desc: tx("c1254_cards_0086", "规则命中 ${matched} 张，其中 ${notDue} 张未到期或已暂停/埋藏；到期后会自然进入本场。", {
                matched,
                notDue,
            }),
        };
    });
    /** BX-3：设置本场覆盖项（与全局同值时自动摘除，保持覆盖面最小；超时相关变更即时重启计时器） */
    function applyOverrides(overrides: Record<string, unknown>) {
        const next = pruneSessionPrefs(ctx.settings() as unknown as Record<string, unknown>, { ...sessionOverride, ...overrides }) as Partial<ReviewSettings>;
        sessionOverride = next;
        if (shouldRestartTimeoutOnOverrides(overrides)) restartTimeout();
        if ("shuffleChoiceOptions" in overrides && current && cardHtml && !showAnswer) {
            selectedChoiceKeys = [];
            interactiveQuiz = parseInteractiveQuiz({
                domHtml: cardHtml,
                attrs: currentCardAttrs || {},
                cardMemo,
                expectedText,
                shuffleOptions: (eff() as any).shuffleChoiceOptions !== false,
            });
        }
    }
    function setOverride(key: keyof ReviewSettings, value: unknown) {
        applyOverrides({ [key]: value });
    }
    let rescheduleDays = $state(1);
    let rescheduleBusy = $state(false);
    let rescheduleError = $state("");
    let dismissBusy = $state(false);
    let retireBusy = $state(false);
    let deleteBusy = $state(false);
    const actionBusy = $derived(isCardActionBusy(submitting, rescheduleBusy, dismissBusy, retireBusy, deleteBusy));
    let retryReschedule = $state<RescheduleRequest | null>(null);

    // R54 原型高级交互：改期目标时间友好预览
    let previewTargetLabel = $derived.by(() => {
        const lang = document.documentElement.lang || (window.siyuan as any)?.config?.lang || (window.siyuan as any)?.languages?.lang || navigator.language;
        return computeReschedulePreview(rescheduleDays, retryReschedule?.due, lang);
    });

    // R54 原型高级交互：暂停复习并返回今日
    let showPauseModal = $state(false);
    let sessionPaused = $state(false);
    let pausedTimeoutSeconds: number | undefined;
    function pauseSessionAndReturn() {
        sessionPaused = true;
        pausedTimeoutSeconds = timeoutLeft;
        persistSession();
        stopTimeout();
        stopRequeueTimers();
        closeReviewAudio(audioCtx);
        audioCtx = null;
        showPauseModal = false;
        try {
            ctx.openDashboard("overview");
        } catch (error) {
            showMessage(friendlyError(error, t), 5000, "error");
            return;
        }
        showMessage(t.review.pauseToast, 3000, "info");
    }

    function resumePausedSession() {
        if (!sessionPaused) return;
        sessionPaused = false;
        scheduleRequeueTimer();
        if (shouldRestartCountdownOnResume(showAnswer, faceReady)) restartTimeout(pausedTimeoutSeconds);
        pausedTimeoutSeconds = undefined;
    }

    // R54 原型高级交互：就地标记疑问
    let markedIssueCardIDs = $state<Set<string>>(new Set());
    // 专注复习顶栏：折叠收纳二级操作气泡
    let showMoreToolbar = $state(false);
    // 汲取自闪卡小助手 ZY 与 RemNote：卡片所属文档上下文路径与结构化面包屑
    let currentHPath = $state("");
    let currentBreadcrumbs = $state<ReviewBreadcrumbChain | null>(null);
    /**
     * 外部来源（如拾遗制卡）：卡片属性带来源文档/块时，「来源」导航必须回到原文，
     * 而不是闪卡自己生成的 外部原子卡/<identity> 哈希文档。
     */
    let externalSourceTarget = $derived(resolveExternalSourceTarget(currentCardAttrs, current?.blockID));
    let hideBreadcrumbParentPath = $state(false);
    // 来源文档临时预览（doc#73）：默认点击面包屑只预览，显式「在思源中打开」才导航。
    let sourcePreviewOpen = $state(false);
    let sourcePreviewBlockId = $state("");
    let sourcePreviewTitle = $state("");
    let sourcePreviewHPath = $state("");
    let sourcePreviewIsolated = $state(false);
    let sourcePreviewTriggerEl = $state<HTMLElement | null>(null);
    const breadcrumbCache = createBreadcrumbCache(256);
    // 汲取自渐进学习插件：给未来的自己留助记线索
    let cardMemo = $state("");
    let showMemoEditor = $state(false);
    let memoDraft = $state("");
    let memoSaving = $state(false);
    // 卡面大图全屏原图聚焦预览（Lightroom Zoom）
    let zoomedImage = $state<ZoomedImageState | null>(null);
    let reversedRecall = $state(false);
    let stepRevealedCount = $state(0);
    let pressedKeyFeedback = $state<string | null>(null);

    // 20261117-03：复习端就地移出卡组与删卡/删块
    let showRetireModal = $state(false);
    let showDeleteModal = $state(false);

    async function dismissCurrentCard() {
        if (!current || isCardActionBusy(submitting, rescheduleBusy, dismissBusy)) return;
        dismissBusy = true;
        const blockID = current.blockID;
        const cardID = current.cardID;
        const undoSnap = pushHistory({ revlogAppended: false, dismissedBlockID: blockID });
        let attrWritten = false;
        try {
            if (siyuanApi.setBlockAttrs) {
                await siyuanApi.setBlockAttrs(blockID, buildDismissAttrs());
            }
            attrWritten = true;
            reviewedIDs = [...reviewedIDs, cardID];
            persistSession();
            const hiddenMsg = typeof t?.review?.cardDismissed === "string"
                ? t.review.cardDismissed
                : "已归档隐藏（保留智能记忆算法进度，可在「卡组 → 闪卡明细 → 状态：已暂停」恢复）";
            announce(hiddenMsg, "polite");
            await next();
            dismissBusy = false;
            lvNotify.undo({
                source: "闪卡",
                message: hiddenMsg,
                undoLabel: "撤销",
                duration: 5000,
                onUndo: () => triggerUndoForSnapshot(undoSnap),
            });
        } catch (e: any) {
            if (!attrWritten) popReviewHistory(history);
            showMessage(friendlyError(e, t), 2000, "error");
        } finally {
            dismissBusy = false;
        }
    }
    function adjustFontScale(delta: number) {
        const next = clampFontScale(eff().cardFontScale || 1, delta, 0.8, 1.6);
        setOverride("cardFontScale", next);
        const text = formatFontScalePercent(next);
        announce(`字号已调整至 ${text}`, "polite");
        showMessage(tx("c1254_cards_0115", "卡面字号") + ": " + text, 1200, "info");
    }

    function toggleMarkIssue() {
        if (!current || actionBusy || markedIssueCardIDs.has(current.cardID)) return;
        const res = toggleCardIssue(markedIssueCardIDs, current.cardID);
        markedIssueCardIDs = res.nextMarkedIDs;
        ctx.tagErrorReason?.(current.cardID, "question-unclear", current.blockID);
        showMessage(t.review.issueMarked, 2500, "info");
        announce(t.review.issueMarked, "polite");
    }

    // R54 原型高级交互：本场作答方式即时覆盖
    let showSessionOptionsModal = $state(false);
    let sessionModalWasOpen = false;
    let sessionModalTimeoutSeconds: number | undefined;
    $effect(() => {
        const open = isAnyReviewModalOpen({ showPauseModal, showSessionOptionsModal, showMemoEditor, showRetireModal, showDeleteModal, showReschedule, showCramModal });
        if (open && !sessionModalWasOpen) {
            sessionModalWasOpen = true;
            sessionModalTimeoutSeconds = countdownCtrl?.getRemaining();
            stopTimeout();
        } else if (!open && sessionModalWasOpen) {
            sessionModalWasOpen = false;
            if (sessionPaused) return;
            returnFocus();
            if (shouldRestartCountdownOnResume(showAnswer, faceReady)) restartTimeout(sessionModalTimeoutSeconds);
            sessionModalTimeoutSeconds = undefined;
        }
    });
    let tempAnswerVariant = $state<SessionVariantOption>("normal");
    function openSessionOptions() {
        tempAnswerVariant = getInitialSessionVariant(eff());
        showSessionOptionsModal = true;
    }
    function applySessionOptions() {
        const overrides = resolveSessionVariantOverrides(tempAnswerVariant);
        applyOverrides(overrides);
        if (tempAnswerVariant === "typing") {
            typingInput = "";
        } else if (tempAnswerVariant === "choice" && !choices) {
            void startChoice();
        }
        showSessionOptionsModal = false;
        showMessage(t.review.sessionOptionsApplied, 1500, "info");
    }
    // 图片遮挡（M4·FR4 riff 先行）：数据来自块属性 lv-occlusion，坐标相对图片包围盒
    let cardEl: HTMLDivElement | null = $state(null);
    let rootEl: HTMLDivElement | null = $state(null);
    let cardBodyRef: ReviewCardBody | null = $state(null);
    let occl = $state<OcclusionData | null>(null);
    let occlBox = $state<{ l: number; t: number; w: number; h: number } | null>(null);
    let occlHidden = $state<number[]>([]);
    let occlActiveGroup = $state<number | undefined>(undefined);
    const ratingOpStream = createRatingOpStream();
    // topic#150 LV-B-10 / LV-A-01：评分回执 unknown 的卡锁定评分入口，刷新队列核对后才解锁
    let unknownReceiptCardID = $state("");
    const unknownReceiptLocked = $derived(isReceiptUnknownLocked(unknownReceiptCardID, current?.cardID));
    const hasSvgCanvas = $derived(hasSvgOrCanvasDrawing(cardHtml));

    function openCanvasInEditor(canvasId?: string) {
        const id = resolveEditorNavigationBlockId(canvasId, current?.blockID);
        if (!id) {
            showMessage(tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        suspendStopwatch();
        if (zenMode) {
            zenMode = false;
        }
        showMessage(tx("c1254_cards_0117", "已在思源编辑器中打开画布进行编辑，保存后切回闪卡即可自动同步"), 3000, "info");
        try {
            if (ctx.isMobile && canOpenMobileFile()) {
                disarmReviewHistory(true);
                openMobileFile(ctx.app, id);
                ctx.closeMobileReviewDialog?.();
            } else {
                // 20261117-01 视口双跳修复：不再 zoomIn 整块聚焦（先渲染顶端再硬跳、
                // 目标块沉在视口底），改为 cb-get-hl 上下文定位 + 渲染完成后平滑居中，
                // 全程只有平滑滚动，目标块稳定停在阅读视野中心。
                openTab({ app: ctx.app, doc: { id, action: ["cb-get-hl"] } });
                scheduleEditorCenterScroll(id, { getScope: () => document });
            }
        } catch (e: unknown) {
            resumeStopwatch();
            showMessage(friendlyError(e, t), 2500, "error");
        }
    }
    function sourcePreviewDocTitle(): string {
        const docNode = currentBreadcrumbs?.nodes.find(node => node.type === "doc");
        const raw = docNode?.fullTitle
            ? docNode.fullTitle
            : (currentHPath.replace(/^\//, "").split("/").filter(Boolean).pop() ?? "");
        return presentationFilterTargetName(raw);
    }

    /** 打开来源文档临时预览；targetId 为空时回退当前卡片块。 */
    function openSourcePreview(targetId: string, trigger?: HTMLElement | null): void {
        const external = externalSourceTarget;
        if (external) {
            openExternalSourcePreview(external, trigger);
            return;
        }
        const resolved = resolveEditorNavigationBlockId(targetId, current?.blockID);
        // hPath 回退面包屑可能给出 heading-1 这类展示 ID；预览必须落到可解析的真实块。
        const id = resolved && isSiyuanBlockId(resolved) ? resolved : current?.blockID;
        if (!id) {
            showMessage(tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        sourcePreviewBlockId = id;
        sourcePreviewTitle = sourcePreviewDocTitle();
        sourcePreviewHPath = presentationFilterSourcePath(currentHPath);
        sourcePreviewTriggerEl = trigger
            ?? (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
        sourcePreviewOpen = true;
    }

    function closeSourcePreview(): void {
        sourcePreviewOpen = false;
    }

    function capturePreviewTrigger(trigger?: HTMLElement | null): HTMLElement | null {
        return trigger
            ?? (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
    }

    /** 用外部来源文档标题/路径（若可读）补全预览头部，避免只显示哈希/块 ID。 */
    function loadExternalSourceMeta(target: ExternalSourceTarget): void {
        void sqlQuery(`SELECT content, hpath FROM blocks WHERE id = '${target.docId}' AND type = 'd' LIMIT 1`)
            .then((rows) => {
                if (!sourcePreviewOpen || sourcePreviewBlockId !== target.blockId) return;
                const row = rows[0] as Record<string, unknown> | undefined;
                const title = String(row?.content ?? "").trim();
                const hpath = String(row?.hpath ?? "").trim();
                if (title) sourcePreviewTitle = title;
                if (hpath) sourcePreviewHPath = hpath;
            })
            .catch(() => undefined);
    }

    /** 外部来源预览/定位：渲染拾遗原文并高亮划线块。 */
    function openExternalSourcePreview(target: ExternalSourceTarget, trigger?: HTMLElement | null): void {
        sourcePreviewBlockId = target.blockId;
        sourcePreviewTitle = "";
        sourcePreviewHPath = "";
        sourcePreviewTriggerEl = capturePreviewTrigger(trigger);
        sourcePreviewOpen = true;
        loadExternalSourceMeta(target);
    }

    /**
     * 外部来源回流（桌面右侧分屏）：优先调用拾遗桥 openReader 打开原文阅读页并定位划线；
     * 拾遗未安装/老版本/文档已移出读库时，回退到原生文档定位（仍是原文，不是卡片哈希文档）。
     */
    async function openExternalSourceBeside(target: ExternalSourceTarget, trigger?: HTMLElement | null): Promise<boolean> {
        if (ctx.isMobile) {
            openExternalSourcePreview(target, trigger);
            return true;
        }
        if (await openExternalSourceInGlean(target)) return true;
        try {
            await openTab({
                app: ctx.app,
                doc: { id: target.blockId, action: ["cb-get-hl"] },
                position: "right",
                keepCursor: false,
            });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * msg#11097：默认点击来源时在**右侧分屏**打开整篇文档并高亮目标段，复习页签保持前台。
     * 原生 openTab 支持 position=right + keepCursor=false；移动端/异常时回退插件内只读预览面板。
     */
    async function openSourceBeside(targetId?: string, trigger?: HTMLElement | null): Promise<void> {
        const external = externalSourceTarget;
        if (external && await openExternalSourceBeside(external, trigger)) return;
        // 面包屑的「文档」节点 targetId 是文档根；点它时不能只打开文档顶部，
        // 要回退到当前卡片块，让 native openTab 的 cb-get-hl 滚到/高亮这张卡。
        const docNodeId = currentBreadcrumbs?.nodes.find(node => node.type === "doc")?.targetId ?? "";
        const id = resolveSourceBesideBlockId(targetId, docNodeId, current?.blockID);
        if (!id) {
            showMessage(tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        if (ctx.isMobile) {
            openSourcePreview(id, trigger);
            return;
        }
        try {
            await openTab({
                app: ctx.app,
                doc: { id, action: ["cb-get-hl"] },
                position: "right",
                keepCursor: false,
            });
        } catch {
            openSourcePreview(id, trigger);
        }
    }

    /** 只有「在思源中打开」走显式导航；先关闭预览释放焦点陷阱，再执行原有跳转。 */
    function openSourceInEditor(id: string): void {
        sourcePreviewOpen = false;
        void tick().then(() => openInEditor(id));
    }

    let isCustomPluginAnswer = $state(false);
    // 选择题模式（M4·FR3，干扰项取自同队列后续卡）
    let answerCache = new Map<string, string>();
    let choiceRequestSeq = 0;
    let choices = $state<{ options: string[]; answerIdx: number; picked: number | null } | null>(null);
    let choiceLoading = $state(false);
    // 当同队列没有任何可靠干扰项时，选择题退回正常自由回忆，避免伪造选项。
    let choiceFallbackMode = $state<"none" | "free-recall">("none");
    // 交互式题型模型与作答状态（支持选择题选项卡片、判断题、填空打字与解析）
    let interactiveQuiz = $state<InteractiveQuizData | null>(null);
    let selectedChoiceKeys = $state<string[]>([]);
    let userJudgeChoice = $state<boolean | null>(null);
    let suggestedRating = $state<number | null>(null);
    let zenMode = $state(false);
    let prevLeftDock = false;
    let prevRightDock = false;
    let prevBottomDock = false;

    async function applyZenMode(enable: boolean) {
        if (enable) {
            try {
                prevLeftDock = isNativeDockVisible("left");
                prevRightDock = isNativeDockVisible("right");
                prevBottomDock = isNativeDockVisible("bottom");
                if (prevLeftDock) await toggleNativeDock("left", false);
                if (prevRightDock) await toggleNativeDock("right", false);
                if (prevBottomDock) await toggleNativeDock("bottom", false);
            } catch {}
        } else if (prevLeftDock || prevRightDock || prevBottomDock) {
            try {
                if (prevLeftDock) await toggleNativeDock("left", true);
                if (prevRightDock) await toggleNativeDock("right", true);
                if (prevBottomDock) await toggleNativeDock("bottom", true);
            } catch {}
            prevLeftDock = false;
            prevRightDock = false;
            prevBottomDock = false;
        }
    }

    $effect(() => {
        void applyZenMode(zenMode);
    });

    let answerRevealedAt = 0;
    let autoSubmitTimer: ReturnType<typeof setTimeout> | null = null;
    function clearAutoSubmitTimer() {
        if (autoSubmitTimer) {
            clearTimeout(autoSubmitTimer);
            autoSubmitTimer = null;
        }
    }

    function resetEphemeralQuiz() {
        const s = createInitialEphemeralQuizState();
        choices = s.choices;
        choiceLoading = s.choiceLoading;
        choiceFallbackMode = s.choiceFallbackMode;
        typingGrade = s.typingGrade;
        interactiveQuiz = s.interactiveQuiz;
        selectedChoiceKeys = s.selectedChoiceKeys;
        userJudgeChoice = s.userJudgeChoice;
        suggestedRating = s.suggestedRating;
    }

    async function resolveCardBreadcrumbsFast(blockID: string): Promise<{ currentHPath: string; currentBreadcrumbs: ReviewBreadcrumbChain | null }> {
        if (breadcrumbCache.has(blockID)) {
            return breadcrumbCache.get(blockID)!;
        }
        try {
            const nodes = await fetchKernelBlockBreadcrumbs(blockID);
            if (Array.isArray(nodes) && nodes.length > 0) {
                const pathRes = resolveBreadcrumbsFromHeadingNodes(blockID, nodes);
                if (pathRes.currentBreadcrumbs) {
                    breadcrumbCache.set(blockID, pathRes);
                    return pathRes;
                }
            }
        } catch { /* ignore */ }

        if (siyuanApi.sqlQuery) {
            let rows: any[] | null = null;
            try {
                rows = await siyuanApi.sqlQuery(buildRecursiveAncestorSql(blockID));
            } catch {
                try {
                    rows = await siyuanApi.sqlQuery(buildHPathQuerySql(blockID));
                } catch { /* ignore */ }
            }
            if (Array.isArray(rows) && rows.length > 0) {
                const pathRes = resolveCardBreadcrumbsFromRows(blockID, rows);
                breadcrumbCache.set(blockID, pathRes);
                return pathRes;
            }
        }
        return { currentHPath: "", currentBreadcrumbs: null };
    }

    async function loadBlockDOM(blockID: string) {
        const seq = ++loadSeq;
        try {
            // 关键优化（彻底根治用户反馈「①处面包屑总是后出现导致页面剧烈闪烁」）：
            // 将卡片 DOM、属性与面包屑路径由串行阻塞改为全并发 Promise.all 加载，
            // 并在就绪后原子化同时提交渲染，让卡片内容与顶部面包屑同一帧刷新上屏！
            const activeCard = current;
            const isV2ActiveCard = Boolean((activeCard as any)?.isV2Card && (ctx.getV2State?.() ?? null) === "Active");
            let effectiveBlockID = blockID;
            let [rawDom, attrs, breadcrumbRes, renderModel] = await retryOnSyncLock(
                () => Promise.all([
                    isV2ActiveCard ? getBlockDOM(blockID).catch(() => "") : getBlockDOM(blockID),
                    getBlockAttrs(blockID).catch(() => ({})),
                    resolveCardBreadcrumbsFast(blockID).catch(() => ({ currentHPath: "", currentBreadcrumbs: null })),
                    isV2ActiveCard && activeCard?.cardID
                        ? fetchV2RenderModelSafe(activeCard.cardID)
                        : Promise.resolve(null),
                ]),
                {
                    delaysMs: [1200, 2500],
                    isCancelled: () => seq !== loadSeq,
                },
            );

            if (seq !== loadSeq) {
                return; // 已切到新卡，丢弃旧响应
            }

            if (isV2ActiveCard && renderModel) {
                const modelBlockID = resolveV2BlockID(renderModel);
                if (modelBlockID && modelBlockID !== effectiveBlockID && (!rawDom || !isSiyuanBlockId(effectiveBlockID))) {
                    const [resolvedDom, resolvedAttrs, resolvedBc] = await Promise.all([
                        getBlockDOM(modelBlockID).catch(() => ""),
                        getBlockAttrs(modelBlockID).catch(() => ({})),
                        resolveCardBreadcrumbsFast(modelBlockID).catch(() => ({ currentHPath: "", currentBreadcrumbs: null })),
                    ]);
                    if (seq !== loadSeq) return;
                    if (resolvedDom) {
                        rawDom = resolvedDom;
                        attrs = resolvedAttrs;
                        breadcrumbRes = resolvedBc;
                        effectiveBlockID = modelBlockID;
                        if (current && activeCard?.cardID === current.cardID) {
                            current = { ...current, blockID: modelBlockID };
                        }
                    }
                }
            }

            let dom = rawDom;
            let usedV2FallbackFace = false;
            if (!dom && isV2ActiveCard) {
                const v2Fallback = buildV2FallbackFaceHtml(renderModel) ?? buildV2FallbackFaceHtml(activeCard);
                if (v2Fallback) {
                    dom = v2Fallback.backHtml || v2Fallback.frontHtml;
                    v2CustomMaskedHtml = v2Fallback.frontHtml;
                    v2CustomAnswerHtml = v2Fallback.hasBack
                        ? `${v2Fallback.frontHtml}<hr class="lv-v2-face-sep"/>${v2Fallback.backHtml}`
                        : v2Fallback.frontHtml;
                    usedV2FallbackFace = true;
                }
            }
            if (!dom) {
                throw new Error(t.review?.sourceNotFound ?? "原笔记块不存在或已被删除");
            }
            if (!usedV2FallbackFace && isHeadingCardHtml(dom) && typeof getDoc === "function") {
                const docRes = await getDoc(effectiveBlockID, 0, 100).catch(() => null);
                if (seq !== loadSeq) return;
                if (docRes?.content) {
                    dom = buildHeadingCardDomHtml(dom, docRes.content, effectiveBlockID);
                }
            }

            const prevCardHtml = cardHtml;
            const prevCardAttrs = currentCardAttrs;
            const safeAttrs = attrs || {};
            if (safeAttrs[ATTR_LV_STARRED] === "true") {
                const key = current?.blockID || current?.cardID;
                if (key && !starredCardIDs.has(key)) {
                    const nextStar = new Set(starredCardIDs);
                    nextStar.add(key);
                    starredCardIDs = nextStar;
                }
            }
            const domChanged = shouldInvalidateCardDerivedState(prevCardHtml, dom);
            const attrsChanged = JSON.stringify(prevCardAttrs ?? {}) !== JSON.stringify(safeAttrs);
            const isSameCardRefresh = Boolean(prevCardHtml && !domChanged && !attrsChanged && !faceError);

            if (!usedV2FallbackFace) {
                v2CustomMaskedHtml = "";
                v2CustomAnswerHtml = "";
            }
            v2ActiveOcclusionIDs = [];
            v2StepBackBlocks = [];
            let v2ImageOcclusion: V2ImageOcclusionFaceData | null = null;

            // V2 RenderModel 接线：评分间隔预报（ratingIntervals -> nextDues）、FSRS 状态更新与多块/分组挖空卡面装配
            if (renderModel && activeCard?.cardID === current?.cardID) {
                if (renderModel.ratingIntervals && typeof renderModel.ratingIntervals === "object") {
                    const ri = renderModel.ratingIntervals as Record<string, unknown>;
                    const mapped: Record<string, string> = {};
                    if (ri["1"] ?? ri.again) mapped["1"] = String(ri["1"] ?? ri.again);
                    if (ri["2"] ?? ri.hard) mapped["2"] = String(ri["2"] ?? ri.hard);
                    if (ri["3"] ?? ri.good) mapped["3"] = String(ri["3"] ?? ri.good);
                    if (ri["4"] ?? ri.easy) mapped["4"] = String(ri["4"] ?? ri.easy);
                    if (Object.keys(mapped).length > 0) {
                        v2NextDues = mapped;
                        current = { ...current!, nextDues: mapped };
                    }
                }
                if (renderModel.reviewState) {
                    const rs = renderModel.reviewState as any;
                    current = {
                        ...current!,
                        ...(typeof rs.stability === "number" ? { stability: rs.stability } : {}),
                        ...(typeof rs.difficulty === "number" ? { difficulty: rs.difficulty } : {}),
                        ...(typeof rs.retrievability === "number" ? { retrievability: rs.retrievability } : {}),
                        ...(typeof rs.reps === "number" ? { reps: rs.reps } : {}),
                        ...(typeof rs.lapses === "number" ? { lapses: rs.lapses } : {}),
                        ...(rs.stateRevisionID ? { v2StateRevisionID: String(rs.stateRevisionID) } : {}),
                    } as any;
                }
                const facePlan = buildV2FacePlan(renderModel, { optionOrder: (activeCard as any)?.v2OptionOrder });
                // 3.9 原生/V2 advanced 图片遮挡卡：几何只在 generationConfig(imageConfig)，
                // 块属性没有 custom-lv-occlusion。映射成插件遮挡 2.0 数据，正面才会盖上遮罩。
                v2ImageOcclusion = buildOcclusionFromImageConfig(
                    (renderModel.source as any)?.generationConfig,
                    renderModel.card?.variantData,
                );
                const localFaceKind = resolveReviewFaceKind(
                    dom, safeAttrs, extractCardQuestionAttr(safeAttrs), extractCardAnswerAttr(safeAttrs), facePlan.activeOcclusionIDs,
                );
                if (!usedV2FallbackFace && localFaceKind === "superblock-cloze") {
                    // Preserve the whole paragraph group; only honor V2 IDs present in this DOM.
                    // Quick/legacy cards without a matching V2 target fall back to native marks.
                    const groupedFaces = buildV2SuperblockClozeFaces(dom, facePlan.activeOcclusionIDs);
                    if (groupedFaces) {
                        v2ActiveOcclusionIDs = facePlan.activeOcclusionIDs;
                        v2CustomMaskedHtml = groupedFaces.frontHtml;
                        v2CustomAnswerHtml = groupedFaces.answerHtml;
                    }
                } else if (!usedV2FallbackFace && localFaceKind === "native") {
                    v2ActiveOcclusionIDs = facePlan.activeOcclusionIDs;
                    const extraRefIDs = [...new Set([...facePlan.frontRefIDs, ...facePlan.backRefIDs])]
                        .filter(id => id && id !== effectiveBlockID)
                        .slice(0, 20);
                    const refDomMap = new Map<string, string>([[effectiveBlockID, dom]]);
                    if (extraRefIDs.length > 0) {
                        const fetchedDoms = await Promise.all(
                            extraRefIDs.map(async (id) => [id, await getBlockDOM(id).catch(() => "")] as const),
                        );
                        if (seq !== loadSeq) return;
                        for (const [id, d] of fetchedDoms) {
                            if (d) refDomMap.set(id, d);
                        }
                    }
                    if (facePlan.revealMode === "steps" && facePlan.backRefIDs.length > 0) {
                        const frontRaw = facePlan.frontRefIDs.map(id => refDomMap.get(id)).filter(Boolean).join("\n") || dom;
                        v2CustomMaskedHtml = facePlan.activeOcclusionIDs.length > 0
                            ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, false)
                            : frontRaw;
                        v2StepBackBlocks = facePlan.backRefIDs.map(id => refDomMap.get(id) ?? "").filter(Boolean);
                        if (!isSameCardRefresh) v2StepRevealed = 0;
                        v2CustomAnswerHtml = [
                            facePlan.activeOcclusionIDs.length > 0
                                ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, true)
                                : frontRaw,
                            ...v2StepBackBlocks,
                        ].join('<hr class="lv-v2-face-sep"/>');
                    } else if (facePlan.isMultiBlock && (facePlan.backRefIDs.length > 0 || facePlan.frontRefIDs.length > 1)) {
                        const frontRaw = facePlan.frontRefIDs.map(id => refDomMap.get(id)).filter(Boolean).join("\n") || dom;
                        const backRaw = facePlan.backRefIDs.map(id => refDomMap.get(id)).filter(Boolean).join("\n");
                        v2CustomMaskedHtml = facePlan.activeOcclusionIDs.length > 0
                            ? applyV2ClozeMaskToHtml(frontRaw, facePlan.activeOcclusionIDs, false)
                            : frontRaw;
                        const fullRaw = [frontRaw, backRaw].filter(Boolean).join('<hr class="lv-v2-face-sep"/>');
                        v2CustomAnswerHtml = facePlan.activeOcclusionIDs.length > 0
                            ? applyV2ClozeMaskToHtml(fullRaw, facePlan.activeOcclusionIDs, true)
                            : fullRaw;
                    } else if (facePlan.activeOcclusionIDs.length > 0) {
                        v2CustomMaskedHtml = applyV2ClozeMaskToHtml(dom, facePlan.activeOcclusionIDs, false);
                        v2CustomAnswerHtml = applyV2ClozeMaskToHtml(dom, facePlan.activeOcclusionIDs, true);
                    }
                }
            }

            if (domChanged) {
                // 编辑返回后题面变化：旧选择题、打字判分与请求都失效。
                choiceRequestSeq++;
                answerCache.delete(effectiveBlockID);
                resetEphemeralQuiz();
            }

            faceError = "";
            const expected = extractExpectedCardAnswer(
                dom,
                extractCardQuestionAttr(safeAttrs),
                extractCardAnswerAttr(safeAttrs),
            );
            expectedText = expected;
            answerCache.set(effectiveBlockID, expected);

            // 遮挡数据与块备注（宽容解析，无属性即为普通卡）
            const holder = document.createElement("template");
            holder.innerHTML = dom;
            const marksCount = extractMarkTexts(holder.content).length;
            holder.content.querySelectorAll(".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill").forEach((el) => el.remove());
            const meta = parseCardAttrsMetadata(safeAttrs, expected, (holder.content.textContent ?? "").trim(), marksCount, parseOcclusion);
            // 块属性（插件旧卡）优先；原生 V2 advanced 遮挡卡回退到 generationConfig 映射。
            const resolvedOccl = resolveReviewOcclusion(meta.occlusion, v2ImageOcclusion);
            occl = resolvedOccl.data;
            if (!isSameCardRefresh) {
                occlHidden = [];
                occlActiveGroup = resolvedOccl.activeGroup;
            }
            isCustomPluginAnswer = meta.isCustomPluginAnswer;
            cardMemo = meta.cardMemo;
            memoDraft = cardMemo;
            currentRiffTitle = meta.customRiffTitle ?? "";
            currentRiffAnswer = meta.customRiffAnswer ?? "";

            if (!interactiveQuiz || !isSameCardRefresh) {
                interactiveQuiz = parseInteractiveQuiz({
                    domHtml: dom,
                    attrs: safeAttrs,
                    cardMemo,
                    expectedText: meta.expectedText,
                    shuffleOptions: (eff() as any).shuffleChoiceOptions !== false,
                });
            }
            const explicitAttrAnswer = resolveRealExpectedAnswer([
                safeAttrs["custom-exam-answer"],
                safeAttrs["custom-lv-answer"],
                safeAttrs["custom-card-answer"],
                safeAttrs["custom-riff-answer"],
                interactiveQuiz?.fillExpected,
            ]);
            expectedText = explicitAttrAnswer || resolveRealExpectedAnswer([meta.expectedText]);
            answerCache.set(effectiveBlockID, expectedText);

            // 🌟 原子化同时赋值：面包屑与卡片 DOM 处于同一个微任务渲染批次，彻底终结闪烁！
            currentHPath = breadcrumbRes.currentHPath;
            currentBreadcrumbs = breadcrumbRes.currentBreadcrumbs;
            currentCardAttrs = safeAttrs;
            cardHtml = dom;

            // 🌟 提前异步预取队列中下一张卡片的面包屑（0ms 零延迟极速切卡）
            if (queue.length > 1 && queue[1]?.blockID) {
                void resolveCardBreadcrumbsFast(queue[1].blockID);
            }
        } catch (e) {
            if (seq !== loadSeq) {
                return;
            }
            if (!cardHtml) {
                // AS-3：新卡首载失败 → 卡面占位+可重试（不再整页切错误视图，队列保持可用）
                faceError = friendlyError(e, t);
            } else {
                // 刷新失败（已有卡面）：保留旧内容，仅记诊断
                lvLog("warn", "card DOM refresh failed: " + (sanitizeLvUserError(e)));
            }
        }
    }

    /** AS-3：卡面加载失败占位的重试 */
    async function retryFace() {
        if (!current || !faceError) {
            return;
        }
        faceError = "";
        await loadBlockDOM(current.blockID);
    }

    /** 旧版考试联动卡：预览→确认→备份→修复当前卡，成功后重载卡面与交互题型。 */
    async function repairLegacyExamCard() {
        const blockID = current?.blockID;
        if (!blockID || !ctx.repairLegacyExamCard) return;
        try {
            const res = await ctx.repairLegacyExamCard(blockID);
            if (res && res.message) {
                showMessage(res.message, res.ok ? 2600 : 3200, res.ok ? "info" : "error");
            }
            if (res && res.applied) {
                await loadBlockDOM(blockID);
            }
        } catch (e) {
            showMessage(friendlyError(e, t), 3000, "error");
        }
    }

    function positionOcclusion() {
        occlBox = calculateOcclusionBox(cardEl, Boolean(occl));
    }

    /** 从块 DOM 提取答案文本（mark 合集优先，自适应存量问答语法与备注），带缓存（M4·FR3 干扰项采样用） */
    async function answerOf(blockID: string): Promise<string> {
        const cached = answerCache.get(blockID);
        if (cached !== undefined) {
            return cached;
        }
        try {
            const dom = await getBlockDOM(blockID);
            const text = extractAnswerFromDomHtml(dom);
            // 当前卡面可能在采样请求期间已刷新，优先保留新卡面的权威答案。
            const answer = answerCache.get(blockID) ?? text;
            answerCache.set(blockID, answer);
            return answer;
        } catch {
            return "";
        }
    }

    /** 选择题（M4·FR3）：本卡答案 + 同队列后续卡采样最多 3 个干扰项。 */
    async function startChoice() {
        if (!current || choiceLoading || typingInput.trim()) {
            return;
        }
        const seq = ++choiceRequestSeq;
        const cardID = current.cardID;
        const blockID = current.blockID;
        const candidates = queue.slice(1, 8);
        choiceLoading = true;
        try {
            const answer = await answerOf(blockID);
            if (seq !== choiceRequestSeq || current?.cardID !== cardID) return;
            answerCache.set(blockID, answer);
            const pool: string[] = [];
            for (const c of candidates) {
                if (pool.length >= 3) break;
                const text = await answerOf(c.blockID);
                if (seq !== choiceRequestSeq || current?.cardID !== cardID) return;
                addDistractorToPool(pool, text, answer);
            }
            const built = assembleChoiceOptions(answer, pool, shuffleArray);
            if (!built) {
                // 没有可靠的干扰项时保持自由回忆路径；不使用“干扰项 1/2/3”
                // 一类占位文本，以免把提示内容误当作知识。
                choices = null;
                choiceFallbackMode = "free-recall";
                return;
            }
            choices = built;
            choiceFallbackMode = "none";
        } catch {
            if (seq === choiceRequestSeq && current?.cardID === cardID) {
                choices = null;
                choiceFallbackMode = "free-recall";
            }
        } finally {
            if (seq === choiceRequestSeq) choiceLoading = false;
        }
    }

    function pickChoice(idx: number) {
        const res = recordChoicePick(choices, idx);
        if (!res) return;
        choices = res.nextChoices;
        if (res.shouldRevealAnswer) showAnswer = true;
    }

    /**
     * 卡组树父组复习要连子树一起刷（`reviewSetIDs[]`，语义与 handoff msg#12676 一致）：
     * 只传父组 ID 会漏掉子组卡片，「全部」范围则把所有组混成一次会话。
     * 返回空数组 = 非卡组范围/单组，调用方沿用 scopeKey 单值路径。
     */
    function buildReviewSetIDsForScope(scope: string, parentMap: Record<string, string> | undefined, deckList: readonly RiffDeck[]): string[] {
        if (!scope.startsWith("deck:")) return [];
        const root = scope.slice(5).trim();
        if (!root || !parentMap || Object.keys(parentMap).length === 0) return [];
        const childrenOf = new Map<string, string[]>();
        for (const [child, parent] of Object.entries(parentMap)) {
            if (!child || !parent) continue;
            const list = childrenOf.get(parent);
            if (list) list.push(child);
            else childrenOf.set(parent, [child]);
        }
        const ids: string[] = [];
        const walk = (id: string, depth: number) => {
            if (!id || depth > 12 || ids.includes(id)) return;
            ids.push(id);
            for (const child of childrenOf.get(id) ?? []) walk(child, depth + 1);
        };
        walk(root, 0);
        if (ids.length <= 1) return [];
        // 只保留仍存在的组，避免已删组把整场会话拉空
        const known = new Set(deckList.map(d => d.id));
        const filtered = ids.filter(id => known.size === 0 || known.has(id));
        return filtered.length > 1 ? filtered : [];
    }

    async function loadQueue(): Promise<boolean> {
        // 3.9 加密本准入：持久化/外部事件可能把范围指向加密本，进队列前统一改回全部。
        if (scopeKey.startsWith("notebook:")) {
            const notebookID = scopeKey.slice(9);
            let blocked = false;
            try {
                const check = await ctx.checkEncryptedNotebook?.(notebookID);
                blocked = Boolean(check && !check.ok);
            } catch {
                // 预检失败放行，交给内核最终校验。
            }
            if (!blocked) {
                blocked = Boolean(notebooks.find(n => n.id === notebookID)?.encrypted);
            }
            if (blocked) {
                showMessage(ctx.encryptedNotebookBlockedText?.({ ok: false, notebookIDs: [notebookID], names: [] })
                    ?? tx("c1254_cards_0118", "加密笔记本暂不支持闪卡复习，请改用普通笔记本。"), 3600, "error");
                scopeKey = "all";
                ctx.onScopePersist(scopeKey);
            }
        }
        choiceRequestSeq++;
        const seq = ++queueSeq; // AQ-19：范围切换/重试并发时只接受最后一次请求
        loading = true;
        errorMsg = "";
        syncWaitingMsg = "";
        conflictEmptySummary = null;
        conflictBlockedByKernel = false;
        smartDeckTrimNotice = null;
        try {
            if (smartDeckMissing) {
                errorMsg = tx("c1254_cards_0092", "智能牌组规则不存在或已删除");
                smartDeckRule = null;
                return false;
            }
            // R57 互斥：文档微复习活跃时不并发 startSession，也不自动关闭/刷新/恢复微会话。
            const otherSession = getOtherActiveReviewSession("main");
            if (otherSession?.owner === "doc-micro") {
                errorMsg = tx("docMicro.mainReviewBlocked", "文档微复习进行中，请先完成或关闭文档微复习浮窗后重试");
                showMessage(errorMsg, 3600, "info");
                return false;
            }
            const kernelReviewedIDs = combineExcludedCardIDs(combineExcludedCardIDs(reviewedIDs, qualityExcludedCardIDs), memoryBuriedCardIDs);
            let cards: QueueCard[] = [];
            if ((cramActive || isCramMode) && cramSubsetCards !== null) {
                cards = cramSubsetCards.filter(
                    c => !kernelReviewedIDs.includes(c.cardID) && !sessionSkipped.includes(c.cardID),
                );
            } else {
                const v2State = ctx.getV2State?.() ?? null;
                queueV2State = v2State;
                const activeSmartRule = !(cramActive || isCramMode) ? smartDeckRule : null;
                if (activeSmartRule && (v2State !== "Active" || !hasV2TransportAvailable())) {
                    throw new Error(tx("c1254_cards_0003", "智能牌组需要思源 3.9+ 闪卡 V2 引擎"));
                }
                const v2Notice = getV2MigrationNotice(v2State);
                if (v2Notice) {
                    showMessage(v2Notice, 4500, "info");
                }
                const parentMap = (ctx.settings?.() as any)?.deckParentMap as Record<string, string> | undefined;
                const forkedReviewSetIDs = buildReviewSetIDsForScope(scopeKey, parentMap, decks);
                const dueRequest = {
                    v2State,
                    scopeKey,
                    reviewedIDs: kernelReviewedIDs,
                    isCram: cramActive || isCramMode,
                    // WO-06 在 loadDueQueueDualTrack 落地该参数（msg#12676 handoff）后自动生效；
                    // 未落地时多余字段被忽略，父组仍按单组返回。
                    ...(forkedReviewSetIDs.length > 1 ? { reviewSetIDs: forkedReviewSetIDs } : {}),
                } as Parameters<typeof loadDueQueueDualTrack>[0] & { reviewSetIDs?: string[] };
                const data = await retryOnSyncLock(
                    () => activeSmartRule
                        ? loadSmartDeckDualTrack({
                            v2State,
                            rule: activeSmartRule,
                            deckParentMap: ctx.getDeckParentMap?.() ?? parentMap ?? {},
                            latestKey: `smart-deck:${activeSmartRule.id}`,
                        })
                        : v2State === "Active"
                            ? loadDueQueueDualTrack(dueRequest)
                            : getRiffDueCardsForScope(scopeKey, kernelReviewedIDs),
                    {
                        delaysMs: [1200, 2500],
                        isCancelled: () => seq !== queueSeq,
                        onRetry: (attempt, total) => {
                            if (seq === queueSeq) {
                                syncWaitingMsg = `思源正在应用同步改动，自动等待重试（${attempt}/${total}）...`;
                            }
                        },
                    },
                );
                if (seq !== queueSeq) {
                    return; // 旧响应：不改队列、卡面、计数或计时器
                }
                syncWaitingMsg = "";
                if (data && (data as any).v2SessionID) {
                    activeV2SessionID = String((data as any).v2SessionID);
                }
                conflictBlockedByKernel = (data as any)?.conflictBlocked === true;
                if (activeSmartRule) {
                    const smartData = data as any;
                    if (smartData?.smartDeckUnsupported) {
                        throw new Error(tx("c1254_cards_0003", "智能牌组需要思源 3.9+ 闪卡 V2 引擎"));
                    }
                    smartDeckPreview = smartData?.smartDeckPreview ?? null;
                    smartDeckTrimNotice = {
                        actual: (data.cards ?? []).length,
                        eligible: smartDeckPreview?.eligibleCount ?? 0,
                        presetDailyLimited: smartData?.presetDailyLimited === true,
                    };
                }
                cards = data.cards ?? [];
                if (v2State === "Active") {
                    const v2Data = data as any;
                    const blockedIDs = Array.isArray(v2Data?.undoBlockedCardIDs) ? (v2Data.undoBlockedCardIDs as string[]) : [];
                    v2UndoBlockedCardIDs = new Set(blockedIDs.map(id => String(id || "").trim()).filter(Boolean));
                    const kernelRepeatCards = Array.isArray(v2Data?.repeatDueCards) ? (v2Data.repeatDueCards as QueueCard[]) : [];
                    const validRepeat = kernelRepeatCards.filter(c => c && c.cardID && Number(c.v2RepeatDue) > 0);
                    const kernelIDs = new Set(validRepeat.map(c => c.cardID));
                    const mergedPending: DelayedRequeue<QueueCard>[] = validRepeat.map(c => ({
                        card: c,
                        dueAt: Number(c.v2RepeatDue),
                    }));
                    for (const item of pendingRequeues) {
                        // 内核 repeatDue 来源以本次队列为准；本地 fallback 项仅在内核尚未报告该卡时保留。
                        if ((item.card as any)?.v2RepeatDue) continue;
                        if (!kernelIDs.has(item.card.cardID)) mergedPending.push(item);
                    }
                    pendingRequeues = mergedPending;
                    for (const c of kernelRepeatCards) {
                        if (c?.cardID) sessionCardMap.set(c.cardID, c);
                    }
                    if (pendingRequeues.length > 0) requeueScheduler.schedule();
                    else requeueScheduler.stop();
                }
                if ((cramActive || isCramMode) && v2State === "Active" && cards.length === 0 && hasV2TransportAvailable()) {
                    try {
                        // Cram 突击快刷过去只取第 1 页 100 张（>100 张的库直接截断），这里翻完所有页。
                        const deckID = scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "";
                        const V2_CRAM_PAGE_SIZE = 200;
                        const V2_CRAM_MAX_PAGES = 25;
                        const existingCramCardIDs = new Set(cards.map(c => c.cardID));
                        for (let page = 1; page <= V2_CRAM_MAX_PAGES; page++) {
                            const allV2 = await queryCardsDualTrack({
                                v2State,
                                deckID,
                                rootID: scopeKey.startsWith("doc:") ? scopeKey.slice(4) : undefined,
                                page,
                                pageSize: V2_CRAM_PAGE_SIZE,
                                includeSuspended: false,
                            });
                            if (seq !== queueSeq) return;
                            const blocks = allV2.blocks ?? [];
                            for (const b of blocks) {
                                const rc = (b as any).riffCard;
                                const cid = String(rc?.cardID ?? rc?.id ?? b.id ?? "");
                                if (!cid || kernelReviewedIDs.includes(cid) || existingCramCardIDs.has(cid)) continue;
                                existingCramCardIDs.add(cid);
                                cards.push({
                                    cardID: cid,
                                    deckID: String(rc?.deckID ?? deckID),
                                    blockID: String(b.id),
                                    state: Number(rc?.state ?? 0),
                                    reps: Number(rc?.reps ?? 0),
                                    lapses: Number(rc?.lapses ?? 0),
                                    due: rc?.due ?? "",
                                    stability: rc?.stability,
                                    difficulty: rc?.difficulty,
                                    retrievability: rc?.retrievability,
                                    ...(rc?.sourceID ? { v2SourceID: String(rc.sourceID) } : {}),
                                    ...(rc?.sourceType ? { v2SourceType: String(rc.sourceType) } : {}),
                                    ...(typeof rc?.hasBlockRef === "boolean" ? { v2HasBlockRef: rc.hasBlockRef } : {}),
                                    isV2Card: true,
                                    v2SessionID: activeV2SessionID || undefined,
                                } as unknown as QueueCard);
                            }
                            if (blocks.length < V2_CRAM_PAGE_SIZE) break;
                            if (Number(allV2.pageCount ?? 1) <= page) break;
                        }
                    } catch {
                        if (seq !== queueSeq) return;
                        /* 静默降级 */
                    }
                }
                if ((cramActive || isCramMode) && v2State !== "Active") {
                    // Cram 突击快刷模式下，按当前范围（卡组/笔记本/文档/全局）拉取全量卡片并与到期队列去重合并
                    try {
                        const deckID = scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "";
                        const existingCardIDs = new Set(cards.map(c => c.cardID));
                        const existingBlockIDs = new Set(cards.map(c => c.blockID).filter(Boolean));
                        let page = 1;
                        let pageCount = 1;
                        do {
                            const allRes = scopeKey.startsWith("notebook:")
                                ? await getNotebookRiffCards?.(scopeKey.slice(9), page, 100)
                                : scopeKey.startsWith("doc:")
                                    ? await getTreeRiffCards?.(scopeKey.slice(4), page, 100)
                                    : await getRiffCards?.(deckID, page, 100);
                            if (seq !== queueSeq) return;
                            if (!allRes || typeof allRes !== "object") break;
                            pageCount = Number(allRes.pageCount ?? 1);
                            for (const b of allRes?.blocks ?? []) {
                                const rc = (b as any).riffCard ?? (b as any).RiffCard;
                                const cid = String(rc?.id ?? rc?.cardID ?? (b as any).riffCardID ?? b.id ?? "");
                                const bid = String(b.id ?? "");
                                if (!cid || kernelReviewedIDs.includes(cid)) continue;
                                if (existingCardIDs.has(cid) || (bid && existingBlockIDs.has(bid))) continue;
                                if (rc || (b as any).riffCardID) {
                                    existingCardIDs.add(cid);
                                    if (bid) existingBlockIDs.add(bid);
                                    cards.push({
                                        cardID: cid,
                                        deckID: String(rc?.deckID ?? deckID),
                                        blockID: bid || cid,
                                        state: Number(rc?.state ?? 0),
                                        reps: Number(rc?.reps ?? 0),
                                        lapses: Number(rc?.lapses ?? 0),
                                        due: String(rc?.due ?? ""),
                                        stability: typeof rc?.stability === "number" ? rc.stability : undefined,
                                        difficulty: typeof rc?.difficulty === "number" ? rc.difficulty : undefined,
                                    } as unknown as RiffDueCard);
                                }
                            }
                            page += 1;
                        } while (page <= pageCount && page <= 10);
                        cards = cards.filter(c => !kernelReviewedIDs.includes(c.cardID));
                    } catch {
                        if (seq !== queueSeq) return;
                        /* 静默降级 */
                    }
                }
            }
            for (const c of cards) {
                if (c?.cardID) sessionCardMap.set(c.cardID, c);
            }
            // 「今天不学」+ 本场已跳过的卡本地过滤（内核调度不受影响，AJ9）
            cards = filterActiveSessionCards(cards, ctx.isSuspendedToday, sessionSkipped);
            // 自适应候选窗口：先按 Cram 条件（水蛭卡 / 本周到期）与新旧范围筛选，再决定候选切片上限
            let scopedCandidate = (scopeKey === "new" || scopeKey === "old")
                ? cards.filter(c => (scopeKey === "new") === (c.state === 0))
                : cards;
            if ((cramActive || isCramMode) && cramSubsetCards === null) {
                scopedCandidate = filterCramCards(scopedCandidate as unknown as any[], {
                    scope: cramScope,
                    leechThreshold: cramScope === "leech"
                        ? Math.min(CRAM_LEECH_THRESHOLD, eff().leechThreshold ?? DEFAULT_LEECH_THRESHOLD)
                        : (eff().leechThreshold ?? DEFAULT_LEECH_THRESHOLD),
                    randomOrder: cramRandomOrder,
                    shuffleFn: shuffleArray,
                }) as QueueCard[];
            }
            const bl = eff().batchLimit ?? 0;
            const candidateLimit = bl > 0 ? Math.min(scopedCandidate.length, Math.max(50, bl * 3)) : scopedCandidate.length;
            const candidateCards = candidateLimit < scopedCandidate.length ? scopedCandidate.slice(0, candidateLimit) : scopedCandidate;

            // 先验证源块的最终 Markdown，避免没有有效挖空标记的历史坏卡在问题态直接露出答案。
            // 此处只从本场展示队列排除；不评分、不跳过、不修改真实 due。
            if (candidateCards.length > 0 && typeof siyuanApi.sqlQuery === "function") {
                const quality = await filterReviewQueueByQuality(
                    candidateCards,
                    siyuanApi.sqlQuery,
                    getBlockAttrs,
                    parseOcclusion
                );
                if (seq !== queueSeq) return;
                cards = quality.valid;
                if (quality.invalid.length > 0) {
                    qualityExcludedCardIDs = mergeQualityExcludedCardIDs(qualityExcludedCardIDs, quality.invalid);
                    announce(t.review.qualityExcluded.replace("${n}", String(qualityExcludedCardIDs.length)), "polite");
                }
            } else {
                cards = candidateCards;
            }
            // 管道处理：范围筛选、批次截断、同源兄弟卡防剧透推迟与排序
            queue = applyQueuePipeline(cards, {
                scopeKey,
                batchLimit: (cramActive || isCramMode) ? 0 : eff().batchLimit,
                burySiblings: eff().burySiblings,
                cramActive: cramActive || isCramMode,
                cramScope,
                reverseOrder: eff().reverseOrder,
                randomOrder: (cramActive || isCramMode) ? cramRandomOrder : eff().randomOrder,
                shuffleFn: shuffleArray,
                leechThreshold: (cramActive || isCramMode) && cramScope === "leech" ? 5 : eff().leechThreshold,
            });
            // BI-27 返场分流：跨天返场且上日有收工原因 → 今日方案横幅（展示性，不自动改预算/队列）。
            if (!recovery) {
                returnBanner = deriveReturnBanner(ctx.getSessionState(), queue.length, t.returnTriage);
            }
            // BI-9：首刷后回填队列剩余数，恢复分支可用性随之刷新（继续原场/缩小范围是否可选）
            if (recovery && recoverySnap) {
                recoverySnap.queueRemaining = queue.length;
                recovery = recoveryOptions(recoverySnap);
            }
            if (queue.length > 0) {
                announce(t.review.liveQueued.replace("${n}", String(queue.length)), "polite");
            }
            if (queue.length === 0) {
                current = null;
                // 思源 3.9.1+：startSession 已返回权威信号 conflictBlocked=true，直接进入冲突空态，
                // 跳过额外一趟 summarizeV2ConflictCardsSafe 全量只读查询（拿不到张数时看板显示标题+引导）。
                // 老内核无该字段：回退只读冲突摘要来取得张数/到期数。
                if (!(cramActive || isCramMode) && !smartDeckRule && !conflictBlockedByKernel && queueV2State === "Active" && hasV2TransportAvailable()) {
                    try {
                        const conflict = await summarizeV2ConflictCardsSafe(queueV2State);
                        if (seq !== queueSeq) return;
                        if (conflict && conflict.conflictCards > 0) {
                            conflictEmptySummary = { cards: conflict.conflictCards, due: conflict.conflictDueCount };
                        }
                    } catch {
                        if (seq !== queueSeq) return;
                    }
                }
                if (pendingRequeues.length > 0) {
                    // 延迟循环仍属于本场：先显示等待态，不能把本场提前广播为完成。
                    sessionDone = false;
                    stopTimeout();
                    scheduleRequeueTimer();
                    return true;
                }
                const finished = !sessionDone; // 只在首次进入完成态时广播
                sessionDone = true;
                disarmReviewHistory(); // Mobile Spec v1 深化：正常完成卡片后清理返回手势历史占位
                const hasWork = reviewedIDs.length > 0 || sessionSkipped.length > 0;
                if (!(cramActive || isCramMode) && finished && hasWork) {
                    const s = ctx.getSessionState();
                    if (s && !s.completed) ctx.saveSessionState(markSessionCompleted(s));
                    ctx.emitSessionFinished({ new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip });
                }
                // 今日活动流广播 (lvActivity，Epoch 7 Phase 3 全生态今日成果汇流)
                if (finished && reviewedIDs.length > 0) {
                    const reviewedCount = reviewedIDs.length;
                    if (cramActive || isCramMode) {
                        try {
                            lvActivity.record({
                                source: "闪卡",
                                category: "card",
                                title: `突击快刷 ${reviewedCount} 张`,
                            });
                        } catch { /* 旁路 */ }
                    } else {
                        let activeDeckName = "闪卡";
                        if (scopeKey.startsWith("deck:")) {
                            const dId = scopeKey.slice(5);
                            const d = decks.find(dk => dk.id === dId);
                            if (d?.name) activeDeckName = d.name;
                        } else if (sessionCardMap.size > 0) {
                            const firstCard = sessionCardMap.values().next().value;
                            if (firstCard?.deckID) {
                                const d = decks.find(dk => dk.id === firstCard.deckID);
                                if (d?.name) activeDeckName = d.name;
                            }
                        }
                        const elapsedMinutes = Math.max(1, Math.round((Date.now() - sessionStartedAt) / 60000));
                        try {
                            lvActivity.record({
                                source: "闪卡",
                                category: "card",
                                title: `完成「${activeDeckName}」复习 (${reviewedCount}张)`,
                                detail: `耗时 ${elapsedMinutes} 分钟`,
                            });
                        } catch { /* 旁路 */ }
                    }
                }
                // BI-8/BI-12：预算到点自动记「时间到」收工原因（中性事实；用户手动点选的原因优先）
                if (finished && budgetExpired && !ctx.getSessionState()?.endReason) {
                    recordSessionEndReason(ctx.getSessionState(), "time-up", ctx.saveSessionState);
                }
                stopTimeout();
            } else {
                sessionDone = false;
                await setCurrent(queue[0]);
                if (seq !== queueSeq) return false;
            }
            return true;
        } catch (e: any) {
            if (seq !== queueSeq) {
                return false; // 失败的旧请求不覆盖新状态
            }
            errorMsg = friendlyError(e, t);
            return false;
        } finally {
            if (seq === queueSeq) {
                syncWaitingMsg = "";
                loading = false;
                // 处理网络请求期间已经到期的本地遗忘卡，避免响应覆盖延迟队列。
                releaseDueRequeues();
            }
        }
    }

    async function recheckQualityExcluded() {
        qualityExcludedCardIDs = [];
        await loadQueue();
    }

    // Mobile Spec v1 深化：复习会话进度保护（Android 返回手势/返回键拦截与落盘退出确认）
    let reviewHistoryArmed = false;
    let reviewPopHandler: (() => void | Promise<void>) | undefined;

    function armReviewHistory() {
        if (reviewHistoryArmed || typeof window === "undefined" || sessionDone || !current) return;
        try {
            const hist = (window as unknown as { history?: History }).history;
            if (!hist || typeof hist.pushState !== "function") return;
            hist.pushState({ lvCards: true }, "");
            reviewHistoryArmed = true;
            reviewPopHandler = async () => {
                reviewHistoryArmed = false;
                reviewPopHandler = undefined;
                if (sessionDone || !current) return;
                const rawMsg = t.review?.backConfirm;
                const confirmMsg = typeof rawMsg === "function" ? rawMsg() : (rawMsg ?? tx("c1254_cards_0119", "复习进行中，退出将计入本次已复习卡片"));
                const confirmed = await lvConfirm({
                    title: tx("c1254_cards_0120", "退出复习"),
                    content: confirmMsg,
                });
                if (confirmed) {
                    // SK3：评分写入仍在途时先等回执落定（最多 1.5s），再落盘关闭；
                    // 否则重开面板会从旧队列拉回同一张卡，形成第二次评分。
                    if (rateInFlight) {
                        await Promise.race([
                            rateInFlight.catch(() => {}),
                            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
                        ]);
                    }
                    persistSession();
                    if (ctx.onClose) {
                        ctx.onClose();
                    } else {
                        ctx.openDashboard();
                    }
                } else {
                    armReviewHistory();
                }
            };
            window.addEventListener("popstate", reviewPopHandler, { once: true });
        } catch { /* 历史不可用环境静默 */ }
    }

    function disarmReviewHistory(replaceOnly = false) {
        if (reviewPopHandler && typeof window !== "undefined") {
            try { window.removeEventListener("popstate", reviewPopHandler); } catch { /* ignore */ }
            reviewPopHandler = undefined;
        }
        if (reviewHistoryArmed && typeof window !== "undefined") {
            reviewHistoryArmed = false;
            try {
                const hist = (window as unknown as { history?: History & { state?: unknown } }).history;
                if (hist?.state?.lvCards) {
                    if (replaceOnly && typeof hist.replaceState === "function") {
                        hist.replaceState({}, "");
                    } else if (typeof hist.back === "function") {
                        hist.back();
                    }
                }
            } catch { /* ignore */ }
        }
    }

    async function setCurrent(card: RiffDueCard) {
        resetCardState(card.blockID);
        current = card;
        if (!sessionDone && current) armReviewHistory();
        if (card?.cardID) {
            sessionCardMap.set(card.cardID, card);
            // 原生评分/撤销事件只带 cardID+sourceID：这里登记 cardID→blockID，revlog 才能落对块，
            // 文档温故覆盖、水蛭属性、错误归因不会写到卡源实体 ID 上。
            registerCardBlockID(card.cardID, card.blockID);
            if (isCardStarred(card) && !sessionStarredCardIDs.has(card.cardID)) {
                const next = new Set(sessionStarredCardIDs);
                next.add(card.cardID);
                sessionStarredCardIDs = next;
            }
        }
        cardShownAt = Date.now(); // AQ-13：题面呈现即作答计时起点（与内核「题面到评分」口径一致）
        await loadBlockDOM(card.blockID);
        if (card.cardID !== current?.cardID) {
            return; // 等待期间已切卡（AQ-19）：不重启旧卡计时器、不朗读旧卡
        }
        restartTimeout();
        // 听写模式：问题态自动朗读答案（M4·FR6，需打字模式开启）
        if (shouldAutoSpeakDictation(eff().typingEnabled, eff().dictationEnabled, expectedText)) {
            speakText(expectedText, { trigger: "auto" });
        }
    }

    /** 切卡和撤销共用清理，防止上一张的倒计时、答案与异步响应污染新卡。 */
    function resetCardState(targetBlockID?: string) {
        stopTimeout();
        clearAutoSubmitTimer();
        // 切卡/撤销统一走会话：首卡只登记，之后换卡立即停止上一张的朗读，避免后台残留。
        ensureTtsSession().onCardChange(targetBlockID ?? null);
        choiceRequestSeq++;
        loadSeq++;
        contextRequestSeq++;
        showAnswer = false;
        isPeekingAnswer = false;
        stopwatchSuspendedAt = 0;
        answerRevealedAt = 0;
        expectedText = "";
        typingInput = "";
        occl = null;
        occlBox = null;
        occlHidden = [];
        occlActiveGroup = undefined;
        cardHtml = ""; // AS-3：切卡先清卡面——新卡加载失败显示占位而非上一张的残留内容
        v2NextDues = null;
        v2CustomMaskedHtml = "";
        v2CustomAnswerHtml = "";
        v2ActiveOcclusionIDs = [];
        v2StepBackBlocks = [];
        v2StepRevealed = 0;
        currentCardAttrs = null;
        currentRiffTitle = "";
        currentRiffAnswer = "";
        faceError = "";
        showReschedule = false;
        rescheduleError = "";
        retryReschedule = null;
        showMoreToolbar = false;
        // 若新卡面包屑已在内存缓存中，立即直出，消除 DOM 节点从无到有的突变闪烁
        if (targetBlockID && breadcrumbCache.has(targetBlockID)) {
            const cached = breadcrumbCache.get(targetBlockID)!;
            currentHPath = cached.currentHPath;
            currentBreadcrumbs = cached.currentBreadcrumbs;
        } else {
            currentHPath = "";
            currentBreadcrumbs = null;
        }
        cardMemo = "";
        showMemoEditor = false;
        memoDraft = "";
        memoSaving = false;
        showRetireModal = false;
        showDeleteModal = false;
        retireBusy = false;
        deleteBusy = false;
        zoomedImage = null;
        reversedRecall = false;
        stepRevealedCount = 0;
        ctxOpen = false;
        ctxBlocks = [];
        ctxLoading = false;
        hintLevel = null;
        hintText = "";
        showErrTags = false;
        resetEphemeralQuiz();
    }

    /** 汲取自渐进学习插件：保存助记便签（给未来的自己留线索） */
    async function saveCardMemo() {
        if (!current || memoSaving) return;
        const card = current;
        const memoAttrs = buildMemoAttributes(memoDraft);
        memoSaving = true;
        try {
            if (siyuanApi.setBlockAttrs) {
                await siyuanApi.setBlockAttrs(card.blockID, memoAttrs);
            }
            if (isDisposed) return;
            if (current?.cardID === card.cardID) {
                cardMemo = memoAttrs.memo;
                showMemoEditor = false;
            }
            showMessage(tx("c1254_cards_0121", "助记便签已保存，下次复习时将提醒你"), 2500, "info");
        } catch (e: any) {
            if (isDisposed) return;
            showMessage(friendlyError(e, t), 4000, "error");
        } finally {
            if (!isDisposed) memoSaving = false;
        }
    }

    function purgeRemovedCardState(cardID: string, blockID?: string) {
        queue = removeCardFromQueue(queue, cardID);
        if (cramSubsetCards) {
            cramSubsetCards = cramSubsetCards.filter(
                c => c.cardID !== cardID && (!blockID || c.blockID !== blockID),
            );
        }
        pendingRequeues = pendingRequeues.filter(
            item => item.card?.cardID !== cardID && (!blockID || item.card?.blockID !== blockID),
        );
        if (pendingRequeues.length === 0) {
            stopRequeueTimers();
        }
        history = purgeCardFromReviewHistory(history, cardID, blockID);
        if (forgottenCardIDs.has(cardID)) {
            const nextForgotten = new Set(forgottenCardIDs);
            nextForgotten.delete(cardID);
            forgottenCardIDs = nextForgotten;
        }
        if (sessionStarredCardIDs.has(cardID)) {
            const nextStarred = new Set(sessionStarredCardIDs);
            nextStarred.delete(cardID);
            sessionStarredCardIDs = nextStarred;
        }
        sessionCardMap.delete(cardID);
        if (lastAnswered?.card?.cardID === cardID || (blockID && lastAnswered?.card?.blockID === blockID)) {
            lastAnswered = null;
            peek = null;
        }
    }

    /** 20261117-03：复习端就地取消制卡（解定制卡属性，保留笔记正文） */
    async function unmakeCurrentCard() {
        if (!current || isCardActionBusy(submitting, rescheduleBusy, dismissBusy, retireBusy, deleteBusy)) return;
        const card = current;
        retireBusy = true;
        try {
            await executeUnmakeCard(card.blockID, {
                removeFromDeck: ctx.removeFromDeck,
                setBlockAttrs: siyuanApi.setBlockAttrs,
                invalidateCache: invalidateDueCache,
                deckID: card.deckID,
                preserveExamSource: isExternalExamSource,
            });
            if (isDisposed) return;
            showMessage(isExternalExamSource
                ? tx("c1254_cards_0122", "✓ 已取消闪卡；考试题目、答案与解析已保留")
                : tx("c1254_cards_0123", "✓ 已取消制卡，笔记正文完整保留"), 3000, "info");
            purgeRemovedCardState(card.cardID, card.blockID);
            showRetireModal = false;
            showDeleteModal = false;
            if (current?.cardID !== card.cardID) return;
            const nextHead = getNextQueueHead(queue);
            if (nextHead) {
                await setCurrent(nextHead);
            } else {
                stopTimeout();
                current = null;
                await loadQueue();
            }
        } catch (e: any) {
            if (isDisposed) return;
            showMessage(friendlyError(e, t), 4000, "error");
        } finally {
            if (!isDisposed) retireBusy = false;
        }
    }

    /** 20261117-03：复习端就地物理删除原笔记块（调用思源 /api/block/deleteBlock，不可逆危险操作） */
    async function deleteCurrentBlock() {
        if (!current || isCardActionBusy(submitting, rescheduleBusy, dismissBusy, retireBusy, deleteBusy)) return;
        if (isExternalExamSource) {
            showDeleteModal = false;
            showMessage(tx("c1254_cards_0124", "该题块来自小驴考试，闪卡不能物理删除；请在考试题库中删除"), 4000, "error");
            return;
        }
        const card = current;
        deleteBusy = true;
        try {
            await executeDeleteBlock(card.blockID, {
                deleteBlock: siyuanApi.deleteBlock,
                removeFromDeck: ctx.removeFromDeck,
                invalidateCache: invalidateDueCache,
            });
            if (isDisposed) return;
            showMessage(tx("c1254_cards_0125", "🗑️ 已物理删除该笔记块及正文"), 3000, "info");
            purgeRemovedCardState(card.cardID, card.blockID);
            showRetireModal = false;
            showDeleteModal = false;
            if (current?.cardID !== card.cardID) return;
            const nextHead = getNextQueueHead(queue);
            if (nextHead) {
                await setCurrent(nextHead);
            } else {
                stopTimeout();
                current = null;
                await loadQueue();
            }
        } catch (e: any) {
            if (isDisposed) return;
            showMessage(friendlyError(e, t), 4000, "error");
        } finally {
            if (!isDisposed) deleteBusy = false;
        }
    }

    function closeMemoEditor() {
        if (!memoSaving) showMemoEditor = false;
    }

    function closeRetireModal() {
        if (!retireBusy) showRetireModal = false;
    }

    function onCardContentClick(e: MouseEvent) {
        const allowClozeReveal = !interactiveQuiz || interactiveQuiz.kind === "free-recall";
        if (!showAnswer && !allowClozeReveal && e.target instanceof Element && e.target.closest("span[data-type='mark'], mark.lv-masked, [data-cloze-idx]")) {
            // 交互题型禁用逐空揭晓时，阻止点击不可点遮罩冒泡到外层容器意外翻出整卡答案
            e.stopPropagation();
            return;
        }
        const act = handleCardContentClick(e.target, showAnswer, cardEl, allowClozeReveal);
        if (!act) return;
        e.stopPropagation();
        if (act.type === "zoom-image") {
            openZoomedImage(act.src, act.alt);
        } else if (act.type === "cloze-reveal") {
            stepRevealedCount = advanceClozeStep(stepRevealedCount, act.allRevealed, revealAnswer);
            renderRevealedClozeMath(act.mark);
        }
    }

    function renderRevealedClozeMath(mark: HTMLElement | null | undefined) {
        // SiYuan returns empty inline-math shells; the token is in the restored markup, not textContent.
        if (!mark || !mathTokensPresent(mark.innerHTML)) return;
        setTimeout(() => {
            if (!mark.isConnected) return; // Full reveal or a card switch already replaced this slot.
            try {
                (window as any).siyuan?.initKaTeX?.(mark);
            } catch { /* The plugin fallback can still render the formula. */ }
            void renderMathIn(mark);
        }, 0);
    }

    function onCardContentDblClick(e: MouseEvent) {
        const canvasBlockId = handleCardCanvasDblClick(e.target, current?.blockID);
        if (canvasBlockId) {
            e.stopPropagation();
            openCanvasInEditor(canvasBlockId);
        }
    }

    function openZoomedImage(src: string, alt?: string) {
        zoomedImage = createZoomedImageState(src, alt);
    }

    function revealNextClozeOrAll(forceAll = false): boolean {
        if (isCurrentSequence && cardBodyRef?.stepSequenceCard?.(forceAll)) {
            triggerHaptic(8);
            return true;
        }
        if (v2StepBackBlocks.length > 0 && v2StepRevealed < v2StepBackBlocks.length) {
            if (forceAll) {
                v2StepRevealed = v2StepBackBlocks.length;
                return false;
            }
            v2StepRevealed += 1;
            triggerHaptic(8);
            if (v2StepRevealed >= v2StepBackBlocks.length) {
                revealAnswer();
            }
            return true;
        }
        const res = stepNextCloze(cardEl, forceAll);
        if (res.revealed) {
            stepRevealedCount = advanceClozeStep(stepRevealedCount, res.allRevealed, revealAnswer);
            renderRevealedClozeMath(res.nextElement);
            return true;
        }
        return false;
    }

    function triggerKeyFeedback(key: string) {
        pressedKeyFeedback = key;
        setTimeout(() => {
            if (pressedKeyFeedback === key) pressedKeyFeedback = null;
        }, 180);
    }

    function closeZoomedImage() {
        zoomedImage = null;
        returnFocus();
    }

    /** 分面 TTS 会话：懒创建，销毁后不再复用（onDestroy 会 dispose） */
    function ensureTtsSession(): TtsSession {
        if (!ttsSession) {
            ttsSession = createTtsSession({
                // 听写模式需要自动朗读；调用处仍显式传 trigger:"auto"，两者缺一不可。
                allowAutomatic: true,
                profile: ttsProfile,
                onDegrade: (info) => {
                    // 设计内静默（auto-blocked/disposed/empty-text/no-voice）不打扰用户；
                    // 只有「没有合成引擎 / 合成调用失败」才记诊断，不在复习中弹 toast。
                    if (info.code === "no-synthesis" || info.code === "speak-failed") {
                        lvLog("warn", `[tts] ${info.code}: ${info.message}`);
                    }
                },
            });
        }
        return ttsSession;
    }

    /** 把最新语速/音色同步到会话分面档案（字段/卡面仍由每次 speak 的 side/fieldKey 决定） */
    function syncTtsProfile() {
        const s = eff();
        ttsProfile.fallback = {
            rate: s.ttsRate,
            ...(s.ttsVoice ? { voiceName: s.ttsVoice } : {}),
        };
    }

    /** 题面朗读（听写自动朗读显式 trigger:"auto"；手动调用为 user 手势） */
    function speakText(text: string, options: { trigger?: "user" | "auto" } = {}) {
        syncTtsProfile();
        if (options.trigger === "auto") {
            ensureTtsSession().speak({ text, fieldKey: "question", side: "front", trigger: "auto" });
            return;
        }
        ensureTtsSession().speak({ text, fieldKey: "question", side: "front", trigger: "user" });
    }

    /** 答案朗读（C9 朗读部分，分面 TTS 会话，防御式） */
    function speakAnswer() {
        syncTtsProfile();
        ensureTtsSession().speak({ text: expectedText || cardHtml, fieldKey: "answer", side: "back", trigger: "user" });
    }

    /** 评分音效（Web Audio 合成，M 组 P2）：chime 清音 / wood 木鱼 / bell 铃；受 sfxEnabled 开关（250） */
    function playSfx(rating: Rating) {
        audioCtx = playReviewSfx(rating, eff(), audioCtx);
    }

    /** 打字题提交：判分并亮出答案（评分仍由用户按键确认，建议值显示为 chip） */
    function submitTyping() {
        if (!current || typingGrade) {
            return;
        }
        // 3.9 typed-answer 卡：多可接受答案写在答案面 `data-v2-accepted-answers`，
        // 只要命中其中一条就算对（不再只比第一条期望答案），严格模式不改容错语义。
        const acceptedAnswers = extractV2AcceptedAnswers(cardHtml);
        if (acceptedAnswers.length > 1 || (acceptedAnswers.length === 1 && acceptedAnswers[0] !== expectedText)) {
            const input = typingInput.trim();
            if (!input) {
                revealAnswer();
                return;
            }
            const hit = matchesV2TypedAnswer(input, {
                answers: acceptedAnswers,
                caseSensitive: false,
                trim: true,
                collapseWhitespace: true,
                ignorePunctuation: false,
                ignoreToneMarks: false,
                fuzzy: !eff().typingStrict,
            });
            typingGrade = {
                chars: Array.from(acceptedAnswers[0] ?? "").map(ch => ({ ch, ok: hit })),
                suggested: hit ? 3 : 1,
            };
            showAnswer = true;
            return;
        }
        const res = evaluateCardTyping(expectedText, typingInput, eff().typingStrict);
        if (res.isBlank) {
            // 输入为空敲 Enter 直接翻面查看答案（放弃思考/不输入直接揭晓）
            revealAnswer();
            return;
        }
        typingGrade = res.typingGrade;
        showAnswer = true;
    }

    // —— 超时模式 ——

    function restartTimeout(remainingSeconds?: number) {
        stopTimeout();
        timeoutExpired = false;
        const s = eff();
        if (!isCountdownEligible({
            timeoutMode: s.timeoutMode,
            hasCurrent: Boolean(current),
            faceReady,
            sessionPaused,
            showPauseModal,
            showSessionOptionsModal,
        })) {
            timeoutLeft = 0;
            return;
        }
        lastTimeoutMode = s.timeoutMode;
        lastTimeoutSeconds = s.timeoutSeconds;
        countdownCtrl = createReviewCountdown({
            timeoutMode: s.timeoutMode,
            timeoutSeconds: remainingSeconds ?? s.timeoutSeconds,
            onTick: (left) => {
                timeoutLeft = left;
            },
            onExpire: (mode) => {
                showAnswer = true;
                answerRevealedAt = Date.now();
                if (mode === "forget") {
                    timeoutExpired = true;
                    suggestedRating = 1;
                }
            },
        });
        countdownCtrl.start();
    }

    function stopTimeout() {
        countdownCtrl?.stop();
        countdownCtrl = null;
    }

    function timeoutText(): string {
        return formatCountdown(timeoutLeft);
    }

    /** 完成页会话时长（544）：本页面挂载即会话起点，恢复会话也从恢复点起算 */
    let sessionStartedAt = $state(Date.now());
    function sessionDurationText(): string {
        return formatSessionDuration(sessionStartedAt);
    }

    /** 空队列态（R53 §3.9）：无任何作答即完成 → 「该范围没有到期的卡」而非 0 值完成庆祝 */
    const emptyQueue = $derived(
        isEmptyQueueSession(sessionDone, { new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip })
    );
    const cramEmpty = $derived((cramActive || isCramMode) && emptyQueue);

    /** 完成页今日目标进度（544）：本次会话有效评分 vs 每日复习目标 */
    function targetProgressText(): string {
        return formatTargetProgress(sessionNew + sessionReview, eff().dailyReviewTarget, t.review.doneTarget);
    }

    /** 连击里程碑（374）：7/30/100/365 天完成页专属庆祝 */
    function streakMilestoneText(): string {
        return formatStreakMilestone(calcStreak(ctx.getRevlog()), t.review.streakMilestone);
    }

    /** 每日一语（375）：按日期轮换的学习科学小贴士 */
    function dailyTip(): string {
        return getDailyScienceTip([t.review.tip1, t.review.tip2, t.review.tip3, t.review.tip4, t.review.tip5], eff().dailyTipEnabled);
    }

    // —— 评分 / 跳过 / 屏蔽 ——

    let historySnapshotSeq = 0;

    function pushHistory(opts?: { revlogAppended?: boolean; dismissedBlockID?: string; suspendedCardID?: string; v2EventID?: string; rateOpId?: string }): ReviewHistorySnapshot | null {
        if (!current) return null;
        const seq = ++historySnapshotSeq;
        const snap = createReviewHistorySnapshot({
            queue,
            pendingRequeues,
            reviewedIDs,
            skippedIDs: sessionSkipped,
            current,
            showAnswer,
            cardHtml,
            expectedText,
            faceError,
            occlusion: occl,
            occlusionActiveGroup: occlActiveGroup,
            counters: { new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip },
            customRiffTitle: currentRiffTitle,
            customRiffAnswer: currentRiffAnswer,
            cardMemo,
            cardAttrs: currentCardAttrs,
            quizTotal: sessionQuizTotal,
            quizCorrect: sessionQuizCorrect,
            revlogAppended: opts?.revlogAppended ?? false,
            dismissedBlockID: opts?.dismissedBlockID,
            suspendedCardID: opts?.suspendedCardID,
            v2EventID: opts?.v2EventID,
            preDue: String((current as any)?.due ?? ""),
            rateOpId: opts?.rateOpId,
            snapshotSeq: seq,
        });
        pushReviewHistory(history, snap);
        return snap;
    }

    function triggerUndoForSnapshot(snap: ReviewHistorySnapshot | null | undefined) {
        if (!snap || snap.snapshotSeq === undefined) return;
        const top = history[history.length - 1];
        if (top && top.snapshotSeq === snap.snapshotSeq) {
            undoHistory();
        } else {
            showMessage(tx("c1254_cards_0126", "已有后续作答，请按 P/Q 逐级撤销"), 2000, "info");
        }
    }

    let undoBusy = false;

    async function undoHistory() {
        if (undoBusy || submitting || rescheduleBusy || dismissBusy) {
            return;
        }
        undoBusy = true;
        try {
            await undoHistoryInner();
        } finally {
            undoBusy = false;
        }
    }

    async function undoHistoryInner() {
        const snap = history[history.length - 1] ?? null;
        if (!snap) {
            showMessage(t.review.undoNone, 1800, "info");
            return;
        }
        const isV2Undo = Boolean(snap.v2EventID && (ctx.getV2State?.() ?? null) === "Active" && snap.current?.cardID);
        // 内核 undoBlocked：已评分卡本轮被移出卡包，保留评分但不可从当前会话撤销。
        // 诚实提示并保持历史栈/队列现场，不调用 undoReview，也不做本地假撤销。
        if (isV2Undo && snap.current?.cardID && (v2UndoBlockedCardIDs.has(snap.current.cardID) || (snap.current as any).v2UndoBlocked)) {
            showMessage(t.review.undoBlocked, 3600, "error");
            return;
        }
        let undoNextRevision = "";
        if (isV2Undo && snap.v2EventID && snap.current?.cardID) {
            // 先标记该 v2EventID 已被本次插件端撤销消费，杜绝 onV2ReviewUndone 收到广播后二次 rollbackRevlog
            ctx.markNativeEventHandled?.([`undo:${snap.v2EventID}`], snap.current.cardID);
            try {
                const outcome = await undoReviewDualTrackWithResult({
                    v2State: "Active",
                    cardID: snap.current.cardID,
                    reviewEventID: snap.v2EventID,
                });
                if (!outcome.undone) {
                    throw new Error(t.review.undoFailed);
                }
                undoNextRevision = outcome.nextStateRevisionID || "";
            } catch (e: any) {
                // 必须等内核回执：失败/拒绝时保留历史栈与当前队列现场，不 rollbackRevlog、不恢复旧卡、不报成功
                showMessage(friendlyError(e, t), 3600, "error");
                return;
            }
        }
        popReviewHistory(history);
        if (snap.rateOpId && snap.current?.cardID) {
            appendRateUndoOp(ratingOpStream, {
                opId: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                targetOpId: snap.rateOpId,
                cardID: snap.current.cardID,
                blockID: snap.current.blockID,
                track: isV2Undo ? "track-c" : "track-a",
            });
        }
        if (snap.revlogAppended) {
            ctx.rollbackRevlog?.(snap.current?.cardID);
        }
        // 2026-12-10 走查修复（旧轨撤销不恢复内核排期）：3.8.x 没有 /api/riff/undo，
        // rollbackRevlog 只回退本地 revlog/分片，内核 due/FSRS 仍是评分后的结果。
        // 用评分前快照里的 due 把内核到期时间写回去；拿不到 preDue 时至少如实告知，不再宣称「无损回退」。
        if (!isV2Undo && snap.revlogAppended && snap.current?.cardID) {
            if (snap.preDue) {
                try {
                    await batchSetRiffCardsDueTime([{ id: snap.current.cardID, due: snap.preDue }]);
                    invalidateDueCache();
                } catch {
                    showMessage(tx("c1254_cards_0127", "本地记录已回退，但内核排期未能恢复（可手动改期）"), 3600, "info");
                }
            } else {
                showMessage(tx("c1254_cards_0128", "本地记录已回退；旧版内核不支持撤销排期，这张卡的 FSRS 排期仍是评分后的结果"), 4000, "info");
            }
        }
        if (snap.dismissedBlockID && siyuanApi.setBlockAttrs) {
            void siyuanApi.setBlockAttrs(snap.dismissedBlockID, { [ATTR_LV_DISMISSED]: null }).catch(() => {});
        }
        if (snap.suspendedCardID) {
            void Promise.resolve(ctx.unsuspendToday?.(snap.suspendedCardID)).catch(() => {});
        }
        if (snap.current?.cardID && snap.counters.forget < sessionForget) {
            const nextForgotten = new Set(forgottenCardIDs);
            nextForgotten.delete(snap.current.cardID);
            forgottenCardIDs = nextForgotten;
        }
        errorMsg = "";
        resetCardState();
        sessionDone = false;
        queue = snap.queue;
        pendingRequeues = snap.pendingRequeues;
        scheduleRequeueTimer();
        reviewedIDs = snap.reviewedIDs;
        sessionSkipped = snap.skippedIDs;
        current = snap.current;
        // 内核撤销是补偿修订：回填撤销回执里的新 stateRevisionID，撤销后再评不会被旧版本拒绝。
        if (undoNextRevision && current) {
            (current as any).v2StateRevisionID = undoNextRevision;
            const mapped = current.cardID ? sessionCardMap.get(current.cardID) : undefined;
            if (mapped && mapped !== current) (mapped as any).v2StateRevisionID = undoNextRevision;
        }
        showAnswer = false;
        cardHtml = snap.cardHtml;
        expectedText = snap.expectedText;
        faceError = snap.faceError;
        occl = snap.occlusion;
        occlActiveGroup = snap.occlusionActiveGroup;
        currentRiffTitle = snap.customRiffTitle ?? "";
        currentRiffAnswer = snap.customRiffAnswer ?? "";
        cardMemo = snap.cardMemo ?? "";
        currentCardAttrs = snap.cardAttrs ?? null;
        if (snap.current?.blockID) {
            void loadBlockDOM(snap.current.blockID);
        }
        cardShownAt = Date.now();
        sessionNew = snap.counters.new;
        sessionReview = snap.counters.review;
        sessionForget = snap.counters.forget;
        sessionSkip = snap.counters.skip;
        if (snap.quizTotal !== undefined) sessionQuizTotal = snap.quizTotal;
        if (snap.quizCorrect !== undefined) sessionQuizCorrect = snap.quizCorrect;
        persistSession(); // 撤销后的计数同样落盘（AQ-2）
        restartTimeout();
        returnFocus();
        triggerHaptic(12); // Mobile Spec v1：撤销（含右滑撤销切卡）以触感确认生效
        showMessage(t.review.undoDone, 1500, "info");
    }

    /** SK3：评分入口锁——在途期间的重复点击/回车复用同一 Promise，不产生第二次内核写入。 */
    function rate(rating: Rating, force = false): Promise<void> {
        if (unknownReceiptLocked) {
            showMessage(tx("c1254_cards_0129", "评分回执未知：本卡已锁定，请先刷新队列核对状态后再评"), 2600, "info");
            return Promise.resolve();
        }
        if (rateInFlight) {
            return rateInFlight;
        }
        const run = rateInner(rating, force).finally(() => {
            if (rateInFlight === run) rateInFlight = null;
        });
        rateInFlight = run;
        return run;
    }

    async function rateInner(rating: Rating, force = false) {
        const card = current;
        if (!card) return;
        if (unknownReceiptLocked) return;
        // SK3：写回执已落定的卡只允许经撤销后再评；若上一笔本地记账失败而卡面未及切走，
        // 这里必须拦住第二次内核评分，防止同卡双计。强化重现卡（lvRequeue）只本地推进，不受此限。
        if (shouldBlockRepeatRate(card.cardID, reviewedIDs, Boolean(card.lvRequeue || card.v2RepeatDue || card.v2LearnAhead))) {
            showMessage(tx("c1254_cards_0130", "本卡已记分，请刷新队列继续"), 2200, "info");
            return;
        }
        if (!canRateCurrentCard(Boolean(card), sessionPaused, showAnswer, force, actionBusy)) {
            return;
        }
        const ratedAt = Date.now(); // SK3：作答时长按“点下评分的时刻”计，不被在途回执/息屏拉长
        triggerHaptic(getRatingHapticPattern(rating));
        recovery = null; // BI-9：已开始评分=隐式选择继续原场
        const v2State = ctx.getV2State?.() ?? null;
        const isV2Op = v2State === "Active" && Boolean((card as any).isV2Card);
        const rateOpId = `lv-rate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        beginPendingRateOp(ratingOpStream, {
            opId: rateOpId,
            cardID: card.cardID,
            blockID: card.blockID,
            deckID: card.deckID,
            rating,
            track: isV2Op ? "track-c" : "track-a",
        });
        submitting = true;
        pushHistory({ revlogAppended: false, rateOpId });
        let writeSucceeded = false;
        try {
            // A restored old session may still contain an extract. Recheck before any rating write.
            let preRateAttrs: Record<string, string> = {};
            try {
                preRateAttrs = await getBlockAttrs(card.blockID);
            } catch {}
            if (shouldBypassFsrs(preRateAttrs)) {
                settleRateOp(ratingOpStream, rateOpId, "rejected");
                writeSucceeded = true;
                await next();
                return;
            }
            if (card.cardID) {
                sessionCardMap.set(card.cardID, card);
            }
            // 会话强化重现卡（M3）：仅本地翻牌推进，不重复评内核、不计 revlog（调度不变）
            if (card.lvRequeue) {
                settleRateOp(ratingOpStream, rateOpId, "applied");
                writeSucceeded = true;
                playSfx(rating);
                await next();
                return;
            }
            // Cram 考前突击快刷模式（对标 FSRS/Obsidian Cram）：纯过筛练习，不修改内核排期 due/interval
            if (cramActive || isCramMode) {
                settleRateOp(ratingOpStream, rateOpId, "applied");
                writeSucceeded = true;
                playSfx(rating);
                reviewedIDs = [...reviewedIDs, card.cardID];
                if (rating === 1) {
                    const nextForgotten = new Set(forgottenCardIDs);
                    nextForgotten.add(card.cardID);
                    forgottenCardIDs = nextForgotten;
                }
                const wasNew = isCardNew(ctx.getRevlog(), card.cardID);
                const nextCounters = updateSessionCountersOnRate(
                    { new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip },
                    rating,
                    wasNew
                );
                sessionNew = nextCounters.new;
                sessionReview = nextCounters.review;
                sessionForget = nextCounters.forget;
                sessionSkip = nextCounters.skip;
                if (rating === 1 && eff().requeueAgain) {
                    queueDelayedRequeue(current);
                }
                announce(t.review.liveRated, "polite");
                await next();
                return;
            }
            const wasNew = isCardNew(ctx.getRevlog(), card.cardID);
            playSfx(rating);
            let v2OperationID: string = rateOpId;
            let v2EventID: string | undefined;
            if (isV2Op) {
                ctx.markNativeEventHandled?.([v2OperationID], card.cardID);
                const v2Res = await reviewCardDualTrack({
                    v2State,
                    card: card as unknown as DualTrackDueCard,
                    rating,
                    reviewedIDs,
                    isCram: cramActive,
                    durationMs: ratedAt - cardShownAt,
                    operationID: v2OperationID,
                    learnAhead: Boolean((card as any).v2LearnAhead),
                });
                v2EventID = v2Res.eventID;
                if (v2EventID) {
                    ctx.markNativeEventHandled?.([v2OperationID, v2EventID], card.cardID);
                }
                if (v2Res.nextStateRevisionID && current) {
                    (current as any).v2StateRevisionID = v2Res.nextStateRevisionID;
                }
                if (v2Res.buriedSiblingIDs.length > 0) {
                    const evicted = evictBuriedSiblingsFromMemory(v2Res.buriedSiblingIDs);
                    // 自动旁路提示：演示私密模式下收敛掉，避免把「埋了几张」这类过程信息投到屏幕上
                    if (!presentationShouldSuppressNotification()) {
                        showMessage(
                            evicted > 0
                                ? tx("c1254_cards_0131", "已自动埋藏 ${n} 张同源兄弟卡（本场队列已剔除 ${evicted} 张）", { n: v2Res.buriedSiblingIDs.length, evicted })
                                : tx("c1254_cards_0132", "已自动埋藏 ${n} 张同源兄弟卡", { n: v2Res.buriedSiblingIDs.length }),
                            2600,
                            "info",
                        );
                    }
                }
            } else {
                await reviewRiffCard(card.deckID, card.cardID, rating, reviewedIDs);
            }
            settleRateOp(ratingOpStream, rateOpId, "applied", { v2EventID });
            writeSucceeded = true;
            // SK3（pendingAdvance）：内核回执已到即视为本卡已作答。
            // 先更新会话（reviewedIDs/计数/快照）再做本地明细——后者失败也绝不能把同一张卡留在可再评状态。
            reviewedIDs = [...reviewedIDs, card.cardID];
            if (rating === 1) {
                const nextForgotten = new Set(forgottenCardIDs);
                nextForgotten.add(card.cardID);
                forgottenCardIDs = nextForgotten;
            }
            const prevTargetMet = (sessionNew + sessionReview) >= eff().dailyReviewTarget && eff().dailyReviewTarget > 0;
            const nextCounters = updateSessionCountersOnRate(
                { new: sessionNew, review: sessionReview, forget: sessionForget, skip: sessionSkip },
                rating,
                wasNew
            );
            if (!prevTargetMet && (nextCounters.new + nextCounters.review) >= eff().dailyReviewTarget && eff().dailyReviewTarget > 0) {
                triggerTargetCelebration();
            }
            sessionNew = nextCounters.new;
            sessionReview = nextCounters.review;
            sessionForget = nextCounters.forget;
            sessionSkip = nextCounters.skip;
            if (rating === 1 && eff().requeueAgain) {
                queueDelayedRequeue(card);
            }
            // AQ-2：先落会话再写明细——重载恢复的进度与界面一致，不丢刚评的一张
            persistSession();
            // V2 事件 ID 先挂到撤销快照：即使本地明细写入失败，撤销仍能定位内核事件。
            if (history.length > 0 && v2EventID) {
                history[history.length - 1].v2EventID = v2EventID;
            }
            let localRecordFailed = false;
            try {
                // 每张卡的评分事件单独同步打卡（value=1），同日多场/多卡不再被日级键合并；rateOpId 保证重试幂等。
                void syncReviewCheckinProgress({
                    configuredItemId: eff().checkinItemId,
                    reviewedCount: 1,
                    today: sessionDate,
                    occurrenceKey: `rate:${rateOpId}`,
                    occurredAt: new Date().toISOString(),
                });
                // AQ-13：作答耗时按设置封顶（后台停留/离席不制造超长样本），原生事件无此字段保持 N/A
                const dur = computeAnswerDuration(cardShownAt, eff().answerTimeCapSec, ratedAt);
                const cardQid = currentCardAttrs?.["custom-exam-card-qid"] || currentCardAttrs?.["custom-exam-qid"];
                ctx.appendRevlog({
                    cardID: card.cardID,
                    deckID: card.deckID,
                    blockID: card.blockID,
                    rating,
                    source: "plugin",
                    operationID: v2OperationID,
                    ...(v2EventID ? { eventID: v2EventID } : {}),
                    ...(dur !== undefined ? { dur } : {}),
                    ...(cardQid ? { qid: cardQid } : {}),
                } as any);
                if (history.length > 0) {
                    history[history.length - 1].revlogAppended = true;
                }
            } catch (localError) {
                localRecordFailed = true;
                lvLog("warn", `rating committed but local revlog failed: ${localError instanceof Error ? localError.message : String(localError)}`);
            }
            announce(t.review.liveRated, "polite");
            const forgotCardID = rating === 1 ? card.cardID : null;
            const forgotBlockID = rating === 1 ? card.blockID : null;
            if (localRecordFailed) {
                showMessage(tx("c1254_cards_0133", "评分已在内核生效，但本地明细写入失败；本卡不会重复计分"), 4200, "error");
            }
            await next();
            // BJ-4：遗忘后显示错误原因标注（旁路增强，不阻塞下一张）。
            // 必须在 next() 之后置位——next() 开头会重置 showErrTags（F-3 审计修复：
            // 原先在 next() 前置位导致 chips 行被立即清除、从不显示）
            if (forgotCardID && ctx.tagErrorReason) {
                errTagCardID = forgotCardID;
                errTagBlockID = forgotBlockID ?? "";
                errTagged = false;
                showErrTags = true;
            }
        } catch (e: any) {
            // 评分失败保留现场（AJ11）：仅限“写入尚未获回执”的失败；已获回执后只允许前进。
            // 已落定操作不得被后续本地异常改写成 unknown/rejected（否则状态机会误判）。
            if (!writeSucceeded) {
                const outcome = classifyRatingWriteError(e);
                settleRateOp(ratingOpStream, rateOpId, outcome, { errorMessage: sanitizeLvUserError(e) });
                popReviewHistory(history);
                if (outcome === "unknown") {
                    // topic#150 LV-B-10 / LV-A-01：回执未知即锁定该卡，阻止按钮/快捷键再次触发第二次内核写入
                    unknownReceiptCardID = card.cardID;
                }
                const baseErr = friendlyError(e, t);
                const err = outcome === "unknown"
                    ? `${baseErr}（评分回执未知：为避免重复记分，请先刷新队列核对状态后再评）`
                    : baseErr;
                showMessage(err, 4500, "error");
                announce(err, "assertive");
            } else {
                const err = "评分已记录，但进入下一张失败；本卡不会重复计分，请刷新队列继续";
                showMessage(err, 4500, "error");
                announce(err, "assertive");
            }
        } finally {
            submitting = false;
        }
    }

    /** topic#150：unknown 锁定后的显式解锁入口——刷新队列并解除本卡锁定。 */
    async function refreshQueueAfterUnknownReceipt() {
        // topic#150 返工：只有队列刷新真正成功才解除 unknown 锁；失败/被取代时保持锁定，可再次点击刷新重试
        const refreshedOk = await loadQueue();
        unknownReceiptCardID = resolveUnknownReceiptCardIDAfterRefresh(unknownReceiptCardID, refreshedOk);
    }

    async function skip() {
        if (!current || sessionPaused || actionBusy || unknownReceiptLocked) {
            return;
        }
        recovery = null; // BI-9：同评分——有动作即隐式续场
        submitting = true;
        const isCram = cramActive;
        const undoSnap = pushHistory();
        let writeSucceeded = false;
        try {
            // 重现卡与 Cram 突击快刷不计内核跳过（同评分类：调度不变）
            if (!current.lvRequeue && !cramActive) {
                const v2State = ctx.getV2State?.() ?? null;
                if (v2State === "Active" && (current as any).isV2Card) {
                    await skipV2SessionCardSafe({
                        v2State,
                        sessionID: (current as any).v2SessionID || activeV2SessionID,
                        cardID: current.cardID,
                    });
                } else {
                    await skipReviewRiffCard(current.deckID, current.cardID);
                }
                writeSucceeded = true;
                // v3.8.12 致命坑防护：skip 后本地扣减共享缓存，严禁 invalidateDueCache() 触发后台发 reviewedCards:[] 清空内核 skipCardCache
                if (Object.prototype.hasOwnProperty.call(dueSharedApi, "deductCardsFromDueCache")) {
                    (dueSharedApi as any).deductCardsFromDueCache?.([current.cardID]);
                }
            } else {
                // Requeue and Cram cards are local-only and do not call the kernel.
                writeSucceeded = true;
            }
            sessionSkip += 1;
            sessionSkipped = [...sessionSkipped, current.cardID];
            // AQ-2：skip 也落盘——故障注入重载后跳过的卡不重复出现
            persistSession();
            announce(t.review.liveSkipped, "polite");
            await next();
            submitting = false;
            lvNotify.undo({
                source: "闪卡",
                message: isCram ? "仅本场跳过（突击快刷不改动智能记忆算法排期）" : "仅本场跳过：今日顺延，不影响智能记忆算法排期",
                undoLabel: "撤销",
                duration: 4000,
                onUndo: () => triggerUndoForSnapshot(undoSnap),
            });
        } catch (e: any) {
            // Skip follows the same pre-write snapshot rule as rating: a
            // failed request must not leave an undo entry for an unchanged
            // queue.
            if (!writeSucceeded) popReviewHistory(history);
            const err = friendlyError(e, t);
            showMessage(err, 4000, "error");
            announce(err, "assertive");
        } finally {
            submitting = false;
        }
    }

    async function suspendToday() {
        if (!current || isCardActionBusy(submitting, rescheduleBusy, dismissBusy)) { return; }
        const cardID = current.cardID;
        const suspendedCard = current;
        submitting = true;
        const undoSnap = pushHistory({ revlogAppended: false, suspendedCardID: cardID });
        let persisted = false;
        try {
            await Promise.resolve(ctx.suspendToday(cardID));
            persisted = true;
            // 本地「今天不学」之外同步内核：V2 卡写原生 bury（到今天结束），V1 走内核今日跳过，
            // 这样原生复习界面、别的设备当天也不会再推这张卡；失败只降级，不影响本地暂缓。
            void buryNativelyForSuspend(suspendedCard);
            const suspendedMsg = typeof t?.review?.suspendedToast === "string"
                ? t.review.suspendedToast
                : "今天不学：仅今日暂缓，明日自动恢复（保留智能记忆算法进度）";
            announce(suspendedMsg, "polite");
            await next();
            submitting = false;
            lvNotify.undo({
                source: "闪卡",
                message: suspendedMsg,
                undoLabel: "撤销",
                duration: 5000,
                onUndo: () => triggerUndoForSnapshot(undoSnap),
            });
        } catch (e: any) {
            if (!persisted) popReviewHistory(history);
            const err = friendlyError(e, t);
            showMessage(err, 3000, "error");
            announce(err, "assertive");
        } finally {
            submitting = false;
        }
    }

    /** BJ-2：推进分级提示（不自动提交评分；纯展示+日志；v0.133.0 内容推导） */
    /** BJ-2：推进分级提示（BK-1 KO 优先 + 文本推导兜底；不自动提交评分） */
    /** BJ-2：提示级别指示文本（如"关键词提示 (1/2)"） */
    let cachedAvailLevels: HintLevel[] = [];
    function hintLevelText(): string {
        return resolveHintLevelIndicator(hintLevel, Boolean(current), cardHtml, cachedAvailLevels);
    }

    function advanceHint() {
        if (!current || showAnswer) return;
        const ko = ctx.getKOBySource?.(current.blockID);
        const resolvedExpected = resolveRealExpectedAnswer([
            expectedText,
            interactiveQuiz?.fillExpected,
            currentCardAttrs?.["custom-exam-answer"],
            currentCardAttrs?.["custom-lv-answer"],
            currentCardAttrs?.["custom-card-answer"],
            currentCardAttrs?.["custom-riff-answer"],
        ]);
        const res = advanceCardHint(cardHtml, hintLevel, current.cardID, ko?.fact, {
            expectedText: resolvedExpected,
            contextTitle: currentBreadcrumbs?.formattedText || currentHPath,
        });
        if (res) {
            hintLog = [...hintLog, res.hintLogEntry];
            hintLevel = res.level;
            hintText = res.text;
            if (res.shouldRevealAnswer) revealAnswer();
        }
    }

    async function next() {
        if (rescheduleBusy) return;
        // BJ-2：翻卡/切卡时重置提示
        hintLevel = null;
        hintText = "";
        // BJ-4：同步重置错误标注显示
        showErrTags = false;
        errTagged = false;
        // 记录上一张供回看（AJ2：只存数据，不自动打开浮层）
        const snapshot = createLastAnsweredSnapshot(current, cardHtml, showAnswer, currentRiffTitle);
        if (snapshot) {
            lastAnswered = snapshot;
        }
        const rest = sliceQueueAfterCurrent(queue, current?.cardID);
        if (rest.length > 0) {
            queue = rest;
            await setCurrent(rest[0]);
        } else {
            // 本批复习完，继续拉取下一批（内核按每日上限分批返回）
            await loadQueue();
        }
    }

    /** 浮层关闭后焦点归还卡面（429）：键盘流不因开过关浮层而丢焦 */
    function returnFocus() {
        focusReviewRootOrCard(rootEl, cardEl);
    }

    function togglePeek() {
        const res = togglePeekCard(peek, lastAnswered);
        peek = res.nextPeek;
        if (res.status === "closed") {
            returnFocus();
        } else if (res.status === "none") {
            showMessage(t.review.peekNone, 1800, "info");
        }
    }

    function openInEditor(targetId?: string) {
        const id = resolveEditorNavigationBlockId(targetId, current?.blockID);
        if (!id) {
            showMessage(tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        if (zenMode) {
            zenMode = false;
        }
        suspendStopwatch();
        try {
            if (ctx.isMobile && canOpenMobileFile()) {
                disarmReviewHistory(true);
                openMobileFile(ctx.app, id);
                ctx.closeMobileReviewDialog?.();
            } else {
                // 20261117-01 视口双跳修复：不再 zoomIn 整块聚焦（先渲染顶端再硬跳、
                // 目标块沉在视口底），改为 cb-get-hl 上下文定位 + 渲染完成后平滑居中，
                // 全程只有平滑滚动，目标块稳定停在阅读视野中心。
                openTab({ app: ctx.app, doc: { id, action: ["cb-get-hl"] } });
                scheduleEditorCenterScroll(id, { getScope: () => document });
            }
        } catch (e: unknown) {
            resumeStopwatch();
            showMessage(friendlyError(e, t), 2500, "error");
        }
    }

    async function openCurrentDocContextMenu(e: MouseEvent) {
        const id = resolveEditorNavigationBlockId(undefined, current?.blockID);
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        try {
            const rows = await sqlQuery(`SELECT box, root_id FROM blocks WHERE id = '${id.replace(/'/g, "''")}' LIMIT 1`);
            const box = typeof rows?.[0]?.box === "string" ? (rows[0].box as string) : "";
            const root = typeof rows?.[0]?.root_id === "string" ? (rows[0].root_id as string) : id;
            if (box) {
                await showDocTreeNativeMenu({
                    notebookId: box,
                    docId: root || id,
                    position: { x: e.clientX, y: e.clientY },
                });
            }
        } catch {}
    }

    /** 快速改期（M3·FR5，f 键/按钮）：N 天后到期 */
    async function reschedule() {
        const card = current;
        if (!card || submitting || rescheduleBusy) return;
        const request = buildRescheduleRequest(card.cardID, rescheduleDays, retryReschedule);
        if (!request) return;
        retryReschedule = request;
        rescheduleBusy = true;
        rescheduleError = "";
        try {
            const v2State = ctx.getV2State?.() ?? null;
            if (v2State === "Active" && (card as any).isV2Card) {
                await rescheduleV2CardsSafe({
                    v2State,
                    cardIDs: [request.cardID],
                    dueMs: Date.now() + request.days * 86_400_000,
                });
            } else {
                await batchSetRiffCardsDueTime([{ id: request.cardID, due: request.due }]);
            }
            retryReschedule = null;
            rescheduleError = "";
            invalidateDueCache(); // AT-4：改期改变到期时间，共享缓存失效
            showMessage(t.review.rescheduled.replace("${n}", String(request.days)), 2000, "info");
            if (current?.cardID === card.cardID) {
                showReschedule = false;
                rescheduleBusy = false;
                await next();
            }
        } catch (e: any) {
            rescheduleError = friendlyError(e, t);
            announce(rescheduleError, "assertive");
        } finally {
            rescheduleBusy = false;
        }
    }

    /** 刷新当前卡内容（编辑返回后手动/自动触发） */
    async function refreshCard() {
        if (!current) return;
        answerCache.delete(current.blockID);
        await loadBlockDOM(current.blockID);
    }

    /** 编辑返回自动刷新（M3·FR5）：仅在真正切出/失焦或离开面板并返回 ≥15s 后刷新，思考超 15s 不打断 */
    let leftPanelSinceLastClick = false;
    $effect(() => {
        if (typeof document === "undefined") return;
        const handler = () => {
            if (document.visibilityState === "hidden") {
                leftPanelSinceLastClick = true;
                isPeekingAnswer = false;
                // 息屏/切应用：挂起答题秒表，后台停留不计入作答时长（恢复时再加回暂停段）。
                suspendStopwatch();
            } else if (document.visibilityState === "visible") {
                resumeStopwatch();
                if (current && leftPanelSinceLastClick) {
                    leftPanelSinceLastClick = false;
                    // SK3：评分/改期等写操作在途时不得刷新当前卡，避免旧卡回填
                    // 与 next() 切卡竞态；写操作落定后队列已自然前进。
                    if (!actionBusy) void refreshCard();
                }
            }
        };
        const onWindowBlur = () => {
            leftPanelSinceLastClick = true;
            isPeekingAnswer = false;
            suspendStopwatch();
        };
        const onWindowFocus = () => {
            resumeStopwatch();
            resumePausedSession();
        };
        document.addEventListener("visibilitychange", handler);
        window.addEventListener("blur", onWindowBlur);
        window.addEventListener("focus", onWindowFocus);
        return () => {
            document.removeEventListener("visibilitychange", handler);
            window.removeEventListener("blur", onWindowBlur);
            window.removeEventListener("focus", onWindowFocus);
        };
    });

    /** 应用内返回检测（M3）：思源内切回复习页不触发 visibilitychange，
     * 仅在真正点击过外部容器（或窗口失焦）且「离开面板 ≥15s 后重新点入」时刷新当前卡 */
    let lastPanelPointer = 0;
    function onPanelPointerDown(e: PointerEvent) {
        if (sourcePreviewIsolated || sourcePreviewOpen) return;
        if (!isEventInsideContainer(rootEl, e.target)) {
            leftPanelSinceLastClick = true;
            return;
        }
        if (!current) return;
        resumeStopwatch();
        resumePausedSession();
        const now = Date.now();
        if (!actionBusy && leftPanelSinceLastClick && shouldRefreshOnPanelPointer(lastPanelPointer, now)) {
            void refreshCard();
        }
        leftPanelSinceLastClick = false;
        lastPanelPointer = now;
    }

    /** 原地快捷修卡 / 划词转挖空微抽屉 (Wave 1B) */
    let inlineEditOpen = $state(false);
    let inlineEditOriginal = $state("");
    let inlineEditLoading = $state(false);

    async function openInlineEditor() {
        const blockID = current?.blockID;
        if (!blockID || inlineEditLoading) return;
        inlineEditLoading = true;
        suspendStopwatch();
        try {
            let md = "";
            try {
                md = await getBlockMarkdown(blockID);
            } catch {}
            if (!md && typeof document !== "undefined" && cardHtml) {
                const tmp = document.createElement("template");
                tmp.innerHTML = cardHtml;
                tmp.content.querySelectorAll(".protyle-attr, .protyle-action, .protyle-gutters").forEach(el => el.remove());
                md = (tmp.content.textContent ?? "").trim();
            }
            inlineEditOriginal = md;
            inlineEditOpen = true;
        } finally {
            inlineEditLoading = false;
        }
    }

    function closeInlineEditor() {
        inlineEditOpen = false;
        resumeStopwatch();
        returnFocus();
    }

    async function saveInlineCardEdit(nextMd: string): Promise<boolean | string> {
        const blockID = current?.blockID;
        if (!blockID) return false;
        const ok = ctx.saveBlockMarkdown
            ? await ctx.saveBlockMarkdown(blockID, nextMd)
            : await updateBlock("markdown", nextMd, blockID);
        if (ok !== true && typeof ok === "string") return ok;
        if (!ok) return false;
        inlineEditOpen = false;
        answerCache.delete(blockID);
        await loadBlockDOM(blockID);
        resumeStopwatch();
        showMessage(tx("c1254_cards_0134", "已原地更新卡片并刷新卡面 ✓"), 1800, "info");
        return true;
    }

    /** 源上下文预览（M3）：只读展示来源块前后各 2 块 */
    let ctxOpen = $state(false);
    let ctxBlocks = $state<{ id: string; html: string }[]>([]);
    let ctxLoading = $state(false);
    let contextRequestSeq = 0;
    async function toggleContext() {
        ctxOpen = !ctxOpen;
        const seq = ++contextRequestSeq;
        if (ctxOpen && current) {
            const cardID = current.cardID;
            ctxLoading = true;
            ctxBlocks = [];
            try {
                const blocks = await ctx.getContextBlocks(current.blockID);
                if (seq === contextRequestSeq && current?.cardID === cardID && ctxOpen) ctxBlocks = blocks;
            } catch { /* 静默降级为空列表 */ }
            if (seq === contextRequestSeq) ctxLoading = false;
        }
    }

    function dueText(rating: string): string {
        return formatNextDueByRating(v2NextDues ?? current?.nextDues, rating);
    }

    /** 键盘双通道去重（AJ 复核）：容器与 window 都绑了 onKeydown，
     * 焦点在面板内时事件会冒泡到 window 造成双触发（如 [ 开回看又立即关闭）。
     * 约定：容器通道处理焦点在面板内的按键；window 通道只处理面板外的。 */
    function onWindowKeydown(e: KeyboardEvent) {
        if (sourcePreviewIsolated) return;
        if (!rootEl || !rootEl.isConnected || rootEl.offsetParent === null) {
            return;
        }
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (isInputOrEditable(e.target) || isInputOrEditable(activeEl)) {
            return;
        }
        // 焦点位于其它面板/弹窗/编辑器内时不抢占全局键（例如在编辑器或罗盘搜索输入 '?'）
        if (activeEl && activeEl !== document.body && activeEl !== document.documentElement && !isEventInsideContainer(rootEl, activeEl)) {
            return;
        }
        if (isEventInsideContainer(rootEl, e.target)) {
            return;
        }
        onKeydown(e);
    }

    function onWindowKeyup(e: KeyboardEvent) {
        if (isPeekingAnswer) {
            if (e.key === "h" || e.key === "H" || e.code === "Space") {
                isPeekingAnswer = false;
                e.preventDefault();
            }
        }
    }

    function onKeydown(e: KeyboardEvent) {
        if (sourcePreviewIsolated) return;
        if (e.isComposing || e.keyCode === 229) return;
        if (sessionPaused) return;
        if (zoomedImage) {
            if (e.key === "Escape") {
                closeZoomedImage();
                e.preventDefault();
            }
            return;
        }
        const anyActionModal = isAnyReviewModalOpen({ showPauseModal, showSessionOptionsModal, showMemoEditor, showRetireModal, showDeleteModal, showReschedule, showCramModal });
        const modalAct = resolveModalKeydownAction(e, anyActionModal, Boolean(memoSaving || retireBusy || rescheduleBusy || deleteBusy));
        if (modalAct) {
            if (e.key === "Escape") e.preventDefault();
            if (modalAct.shouldClose) {
                showPauseModal = false;
                showSessionOptionsModal = false;
                showMemoEditor = false;
                showRetireModal = false;
                showDeleteModal = false;
                showReschedule = false;
                showCramModal = false;
                returnFocus();
            }
            return;
        }
        if (inlineEditOpen) {
            if (e.key === "Escape") {
                e.preventDefault();
                closeInlineEditor();
            }
            return;
        }
        if (showMoreToolbar) {
            if (e.key === "Escape") { showMoreToolbar = false; e.preventDefault(); returnFocus(); }
            return;
        }
        // CF-10: 长按 H 或 Alt+Space / Alt+H 临时透视答案（严禁在任意模态弹窗或更多菜单打开时穿透触发）
        if (!e.defaultPrevented && !e.isComposing && !showAnswer && current && faceReady && !isInputOrEditable(e.target)) {
            if (((e.key === "h" || e.key === "H") && (e.repeat || e.altKey)) || (e.code === "Space" && e.altKey)) {
                isPeekingAnswer = true;
                e.preventDefault();
                return;
            }
        }
        if (shouldIgnoreReviewKeydown(e)) return;

        // 交互式题型快捷键路由（A/B/C/D、1/2、T/F/Y/N 等；帮助/回看/偏好弹窗打开期间不穿透答题）
        if (!helpOpen && !peek && !prefsOpen) {
            const quizAct = resolveQuizKeyboardAction(e, interactiveQuiz, selectedChoiceKeys, showAnswer);
            if (quizAct) {
                e.preventDefault();
                if (quizAct.type === "submit-choice") submitChoiceAnswer();
                else if (quizAct.type === "pick-option") handleOptionPick(quizAct.optionKey);
                else if (quizAct.type === "pick-judge") handleJudgePick(quizAct.choice);
                return;
            }
        }

        const action = resolveReviewKeyAction(e, {
            peekOpen: Boolean(peek),
            helpOpen,
            showAnswer,
            faceReady,
            hasCurrent: Boolean(current),
            hasLastAnswered: Boolean(lastAnswered || history.length > 0),
            ratingStyle: eff().ratingStyle,
            ratingKeyScheme: eff().ratingKeyScheme,
            isTargetInsideRoot: isEventInsideContainer(rootEl, e.target),
        });

        if (!action) return;

        const rating = resolveRatingFromShortcutAction(action);
        if (rating !== null) {
            if (isCurrentSequence && !showAnswer) {
                return; // 阶梯列表卡未全部揭晓前严格禁用 1-4 档评分键
            }
            if (Date.now() - answerRevealedAt < 150) {
                return;
            }
            triggerKeyFeedback(String(rating));
            void rate(rating);
            return;
        }

        switch (action) {
            case "toggle-reversed":
                if (isCurrentSequence && cardBodyRef?.resetSequenceCard?.()) {
                    triggerHaptic(8);
                    return;
                }
                if (!canReverseRecall) return;
                reversedRecall = !reversedRecall;
                break;
            case "toggle-zen":
                zenMode = !zenMode;
                showMessage(zenMode ? tx("c1254_cards_0135", "已开启沉浸专注模式 (按 z 退出)") : tx("c1254_cards_0136", "已退出专注模式"), 1500, "info");
                break;
            case "toggle-star":
                toggleStarCurrent();
                break;
            case "close-peek":
                peek = null;
                returnFocus();
                break;
            case "toggle-help":
                helpOpen = !helpOpen;
                break;
            case "close-help":
                helpOpen = false;
                returnFocus();
                break;
            case "reveal":
                triggerKeyFeedback(" ");
                if (e.shiftKey || !revealNextClozeOrAll(false)) {
                    revealAnswer();
                }
                break;
            case "rate-default":
                if (Date.now() - answerRevealedAt < 150) {
                    return;
                }
                const defaultRate = (timeoutExpired && lastTimeoutMode === "forget") ? 1 : ((suggestedRating as any) ?? 3);
                triggerKeyFeedback(String(defaultRate));
                void rate(defaultRate);
                break;
            case "advance-hint":
                advanceHint();
                break;
            case "toggle-peek":
                togglePeek();
                break;
            case "skip":
                skip();
                break;
            case "toggle-reschedule":
                showReschedule = !showReschedule;
                break;
            case "suspend":
                suspendToday();
                break;
            case "toggle-memo":
                showMemoEditor = !showMemoEditor;
                break;
            case "toggle-context":
                void toggleContext();
                break;
            case "undo":
                undoHistory();
                break;
            case "dismiss":
                void dismissCurrentCard();
                break;
            case "open-editor":
                openInEditor();
                break;
            case "open-inline-editor":
                void openInlineEditor();
                break;
        }
    }

    /** 点击翻面热区：卡面空白处才翻面（输入控件/链接/按钮不触发，为打字题预留） */
    // 触屏滑卡手势（M3·FR10）：右=良好 左=遗忘 上=翻面
    let touchStartX = 0;
    let touchStartY = 0;
    // 快速连滑节流（移动端防漏评）：手势冷却 180ms，动画播完才响应下一次滑动
    let lastSwipeHandledAt = 0;
    const SWIPE_COOLDOWN_MS = 180;

    function onTouchStart(e: TouchEvent) {
        if (sourcePreviewIsolated) return;
        const coords = extractSingleTouchCoords(e);
        if (coords) {
            touchStartX = coords.x;
            touchStartY = coords.y;
        }
    }

    // BI-9：恢复分支动作——resume 保场续用；summary 复用完成屏只读展示；narrow 直达范围选择；end 清现场重开
    function recoveryAct(branch: string) {
        recovery = null;
        recoverySnap = null;
        const res = resolveRecoveryAction(branch);
        if (res.type === "resume") {
            return; // 计数已恢复，队列照常
        }
        if (res.type === "summary") {
            sessionDone = true; // 只看摘要：完成屏展示已恢复计数，不评分不写卡
            return;
        }
        if (res.type === "narrow") {
            toolbarRef?.focusScope?.();
            showMessage(t.review.recoveryNarrowTip, 2500, "info");
            return;
        }
        // end：清空现场重新开始
        ctx.clearSessionState();
        // The previous session is no longer the session shown on screen. Do
        // not offer an undo that would restore cards from that discarded run.
        history = [];
        clearPendingRequeues();
        const resetProgress = createResetSessionProgress();
        reviewedIDs = resetProgress.reviewedIDs;
        sessionSkipped = resetProgress.skippedIDs;
        sessionNew = resetProgress.counters.new;
        sessionReview = resetProgress.counters.review;
        sessionForget = resetProgress.counters.forget;
        sessionSkip = resetProgress.counters.skip;
        sessionQuizTotal = resetProgress.quizTotal;
        sessionQuizCorrect = resetProgress.quizCorrect;
        loadQueue();
    }

    function onTouchEnd(e: TouchEvent) {
        if (sourcePreviewIsolated) return;
        // 评分手势带自己有跳过/撤销处理；根容器不再重复消费同一次右滑。
        if (e.target instanceof Element && e.target.closest(".lv-actions-dock-band")) return;
        if (!current) return;
        const touchEnd = extractChangedTouchCoords(e);
        if (!touchEnd) return;
        const anyModal = Boolean(showPauseModal || showSessionOptionsModal || showMoreToolbar || isOverlayTarget(e.target));
        // Mobile Spec v1：手机端横滑＝切卡不评级（左滑换下一张，右滑撤销并触感确认）；
        // 竖直手势（上滑翻面/答案侧上下评分）保持既有语义，桌面端触屏不变
        if (lvLaunchpad.isMobileFrontend() && !anyModal && !shouldIgnoreSwipeTarget(e.target)) {
            const dx = touchEnd.x - touchStartX;
            const dy = touchEnd.y - touchStartY;
            if (resolveMobileCardSwitch(dx, dy)) {
                // 连滑节流：冷却期内忽略本次手势，避免动画未完时连滑漏评/重复撤销
                const now = Date.now();
                if (now - lastSwipeHandledAt < SWIPE_COOLDOWN_MS) return;
                lastSwipeHandledAt = now;
                if (dx > 0) {
                    // 右滑＝撤销上一动作（恢复切走/误评的卡），撤销成功有触感确认
                    undoHistory();
                } else if (!submitting && !actionBusy) {
                    void skip(); // 左滑＝换下一张（不评级，可撤销）
                }
                return;
            }
        }
        const action = resolveTouchSwipe(showAnswer, { x: touchStartX, y: touchStartY }, touchEnd, e.target, anyModal);
        const outcome = mapSwipeActionToOutcome(action);
        if (outcome?.type === "rate") {
            // 翻面后评分：若翻面动作已完成（>=150ms），即便接近 180ms 节流边界也立即响应，防止快手手势漏评
            const now = Date.now();
            if (submitting || actionBusy) return;
            if (now - lastSwipeHandledAt < SWIPE_COOLDOWN_MS && (now - answerRevealedAt < 150)) return;
            lastSwipeHandledAt = now;
            void rate(outcome.rating);
        } else if (outcome?.type === "reveal" && faceReady) {
            const now = Date.now();
            if (now - lastSwipeHandledAt < SWIPE_COOLDOWN_MS) return;
            lastSwipeHandledAt = now;
            revealAnswer();
        }
    }

    function revealAnswer() {
        if (!faceReady || showAnswer) return;
        showAnswer = true;
        answerRevealedAt = Date.now();
        triggerHaptic(10);
    }

    function toggleStarCurrent() {
        if (!current) return;
        const wasStarred = isCardStarred(current);
        const res = toggleCardStar(starredCardIDs, current.cardID);
        const next = new Set(res.nextStarredIDs);
        const nextSessionStarred = new Set(sessionStarredCardIDs);
        if (wasStarred) {
            next.delete(current.cardID);
            if (current.blockID) next.delete(current.blockID);
            nextSessionStarred.delete(current.cardID);
        } else {
            next.add(current.cardID);
            if (current.blockID) next.add(current.blockID);
            nextSessionStarred.add(current.cardID);
        }
        starredCardIDs = next;
        sessionStarredCardIDs = nextSessionStarred;
        void ctx.toggleStarCard?.(current.blockID || current.cardID);
        // 星标写原生 flag=1（对标 Anki Flag）：原生复习界面/管理器同样显示为已标记
        void syncNativeFlagForStar(current.cardID, !wasStarred);
        const fb = formatStarToggleFeedback(!wasStarred);
        const starBtn = document.querySelector(".lv-review-header-star, .lv-zen-star") as HTMLElement | null;
        if (starBtn) {
            notifyInline(starBtn, fb.message);
        } else {
            showMessage(fb.message, fb.toastDuration, "info");
        }
        if (fb.hapticPattern) triggerHaptic(fb.hapticPattern);
    }

    function captureFormalSessionBackupIfNeeded() {
        if (cramActive || isCramMode || formalSessionBackup !== null) return;
        formalSessionBackup = {
            reviewedIDs: [...reviewedIDs],
            sessionSkipped: [...sessionSkipped],
            sessionNew,
            sessionReview,
            sessionForget,
            sessionSkip,
            sessionQuizTotal,
            sessionQuizCorrect,
            pendingRequeues: pendingRequeues.map(item => ({ ...item })),
            history: history.map(snap => ({ ...snap })),
            purpose,
            sessionDone,
            forgottenCardIDs: [...forgottenCardIDs],
            sessionStarredCardIDs: [...sessionStarredCardIDs],
            sessionStartedAt,
        };
    }

    function resetCramSessionState(options?: { keepSubset?: boolean }) {
        captureFormalSessionBackupIfNeeded();
        if (!options?.keepSubset) {
            cramSubsetCards = null;
        }
        cramActive = true;
        isCramMode = true;
        purpose = "practice";
        current = null;
        queue = [];
        clearPendingRequeues();
        recovery = null;
        recoverySnap = null;
        history = [];
        reviewedIDs = [];
        sessionSkipped = [];
        sessionNew = 0;
        sessionReview = 0;
        sessionForget = 0;
        sessionSkip = 0;
        sessionQuizTotal = 0;
        sessionQuizCorrect = 0;
        sessionDone = false;
        sessionStartedAt = Date.now();
    }

    function openCramModal() {
        showCramModal = true;
    }

    function startCramSession(options: { scope: CramScope; randomOrder: boolean }) {
        cramScope = options.scope;
        cramRandomOrder = options.randomOrder;
        resetCramSessionState();
        showCramModal = false;
        void loadQueue();
    }

    function exitCramSession(options?: { reload?: boolean }) {
        clearPendingRequeues();
        history = [];
        cramSubsetCards = null;
        cramActive = false;
        isCramMode = false;
        showCramModal = false;
        current = null;
        queue = [];
        errorMsg = "";

        if (formalSessionBackup) {
            const snap = formalSessionBackup;
            formalSessionBackup = null;
            reviewedIDs = [...snap.reviewedIDs];
            sessionSkipped = [...snap.sessionSkipped];
            sessionNew = snap.sessionNew;
            sessionReview = snap.sessionReview;
            sessionForget = snap.sessionForget;
            sessionSkip = snap.sessionSkip;
            sessionQuizTotal = snap.sessionQuizTotal;
            sessionQuizCorrect = snap.sessionQuizCorrect;
            pendingRequeues = snap.pendingRequeues.map(item => ({ ...item }));
            history = snap.history.map(item => ({ ...item }));
            purpose = snap.purpose;
            forgottenCardIDs = new Set(snap.forgottenCardIDs);
            sessionStarredCardIDs = new Set(snap.sessionStarredCardIDs);
            sessionStartedAt = snap.sessionStartedAt;
            sessionDone = false;
            if (pendingRequeues.length > 0) {
                scheduleRequeueTimer();
            }
        } else {
            purpose = "review";
            const restored = restoreSessionProgress(ctx.getSessionState(), sessionDate);
            if (restored) {
                reviewedIDs = restored.reviewedIDs;
                sessionSkipped = restored.skippedIDs;
                sessionNew = restored.counters.new;
                sessionReview = restored.counters.review;
                sessionForget = restored.counters.forget;
                sessionSkip = restored.counters.skip;
                sessionQuizTotal = restored.quizTotal;
                sessionQuizCorrect = restored.quizCorrect;
            } else {
                reviewedIDs = [];
                sessionSkipped = [];
                sessionNew = 0;
                sessionReview = 0;
                sessionForget = 0;
                sessionSkip = 0;
                sessionQuizTotal = 0;
                sessionQuizCorrect = 0;
            }
            sessionDone = false;
        }
        if (options?.reload !== false) {
            void loadQueue();
        }
    }

    let creatingSamples = $state(false);

    async function seedSampleCardsAndReload(switchToSampleDeck = false): Promise<boolean> {
        if (creatingSamples) return false;
        creatingSamples = true;
        try {
            const nbs = notebooks.length > 0 ? notebooks : await getNotebooks();
            notebooks = nbs;
            const targetNb = nbs.find(n => /(🐴\s*)?小驴(生态|空间|闪卡|管家)/.test(n.name || "")) ?? nbs[0];
            if (!targetNb) {
                showMessage(tx("c1254_cards_0137", "请先在思源中打开一个笔记本"), 2800, "error");
                return false;
            }
            // 3.9 双轨：示例卡也要按当前 V2 状态走原生高级卡源，否则示例库在 V2 下变成孤立的 V1 卡
            await createOnboardingSampleCards(targetNb.id, t, ctx.getV2State?.() ?? null);
            invalidateDueCache();
            const refreshedDecks = await listDecksDualTrack(ctx.getV2State?.() ?? null);
            decks = refreshedDecks;
            const sampleDeck = refreshedDecks.find(d => d.name === (t.onboardingDeckName ?? "示例卡组") && (Number(d.size) || 0) > 0);
            if (switchToSampleDeck && sampleDeck) {
                scopeKey = `deck:${sampleDeck.id}`;
                ctx.onScopePersist(scopeKey);
            } else if (scopeKey.startsWith("deck:")) {
                const cur = refreshedDecks.find(d => d.id === scopeKey.slice(5));
                if (!cur || (Number(cur.size) || 0) === 0) {
                    scopeKey = sampleDeck ? `deck:${sampleDeck.id}` : "all";
                    ctx.onScopePersist(scopeKey);
                }
            }
            await loadQueue();
            showMessage(tx("c1254_cards_0138", "已为您生成 ${n} 张全类型内置示例闪卡 ✓", { n: allTypeSampleCards().length }), 2600, "info");
            return true;
        } catch (e: any) {
            showMessage(friendlyError(e, t), 3200, "error");
            return false;
        } finally {
            creatingSamples = false;
        }
    }

    async function startCramAll() {
        resetCramSessionState();
        await loadQueue();
        if (emptyQueue && scopeKey !== "all" && decks.some(d => (Number(d.size) || 0) > 0)) {
            scopeKey = "all";
            ctx.onScopePersist("all");
            await loadQueue();
        }
        if (emptyQueue) {
            const seeded = await seedSampleCardsAndReload(true);
            if (seeded && emptyQueue) {
                resetCramSessionState();
                await loadQueue();
            }
        }
        if (emptyQueue) {
            exitCramSession({ reload: false });
            showMessage(tx("c1254_cards_0139", "当前暂无可刷闪卡，可前往「卡组集市」导入精选卡组"), 2800, "info");
        }
    }

    function startCramForgotten() {
        const forgottenCards = [...sessionCardMap.values()]
            .filter(c => forgottenCardIDs.has(c.cardID))
            .map(c => ({ ...c, lvRequeue: undefined }));
        if (forgottenCards.length === 0) {
            showMessage(tx("c1254_cards_0140", "本场暂无可强化的遗忘卡"), 2000, "info");
            return;
        }
        resetCramSessionState({ keepSubset: true });
        cramSubsetCards = forgottenCards;
        void loadQueue();
    }

    function startCramStarred() {
        const starredCards = [...sessionCardMap.values()]
            .filter(c => isCardStarred(c) || sessionStarredCardIDs.has(c.cardID))
            .map(c => ({ ...c, lvRequeue: undefined }));
        if (starredCards.length === 0) {
            showMessage(tx("c1254_cards_0141", "本场暂无可专项练习的星标卡"), 2000, "info");
            return;
        }
        resetCramSessionState({ keepSubset: true });
        cramSubsetCards = starredCards;
        void loadQueue();
    }

    function handleOptionPick(key: string) {
        if (!faceReady || showAnswer || !interactiveQuiz) return;
        const res = toggleChoiceSelection(selectedChoiceKeys, key, interactiveQuiz.isMultiple);
        selectedChoiceKeys = res.nextKeys;
        triggerHaptic(res.hapticStrength);
        if (res.shouldAutoSubmit) {
            clearAutoSubmitTimer();
            autoSubmitTimer = setTimeout(() => {
                autoSubmitTimer = null;
                if (!showAnswer) {
                    submitChoiceAnswer();
                }
            }, 100);
        }
    }

    function submitChoiceAnswer() {
        if (!interactiveQuiz || selectedChoiceKeys.length === 0 || showAnswer) return;
        const res = evaluateChoiceQuiz(interactiveQuiz.options, selectedChoiceKeys, interactiveQuiz.isMultiple);
        if (res) {
            const nextScore = updateQuizScoreCounters({ total: sessionQuizTotal, correct: sessionQuizCorrect }, res.isCorrect);
            sessionQuizTotal = nextScore.total;
            sessionQuizCorrect = nextScore.correct;
            suggestedRating = res.suggestedRating;
            playSfx(res.sfxRating as any);
            triggerHaptic(res.hapticPattern);
            // 评级原位交互反馈，不弹 Toast
        }
        revealAnswer();
    }

    function handleJudgePick(val: boolean) {
        if (!faceReady || showAnswer || !interactiveQuiz) return;
        userJudgeChoice = val;
        triggerHaptic(10);
        clearAutoSubmitTimer();
        autoSubmitTimer = setTimeout(() => {
            autoSubmitTimer = null;
            if (!showAnswer) {
                const res = evaluateJudgeQuiz(val, interactiveQuiz.judgeAnswer);
                if (res) {
                    const nextScore = updateQuizScoreCounters({ total: sessionQuizTotal, correct: sessionQuizCorrect }, res.isCorrect);
                    sessionQuizTotal = nextScore.total;
                    sessionQuizCorrect = nextScore.correct;
                    suggestedRating = res.suggestedRating;
                    playSfx(res.sfxRating as any);
                    triggerHaptic(res.hapticPattern);
                    // 评级原位交互反馈，不弹 Toast
                }
                revealAnswer();
            }
        }, 100);
    }

    function handleFillCheck() {
        if (!faceReady || showAnswer || !interactiveQuiz) return;
        const text = typingInput.trim();
        if (!text) {
            // 输入为空敲 Enter 直接翻面查看答案（放弃思考/不输入直接揭晓）
            revealAnswer();
            return;
        }
        const target = interactiveQuiz.fillExpected || expectedText;
        if (target) {
            const res = evaluateFillQuiz(target, text, eff().typingStrict);
            if (res) {
                const nextScore = updateQuizScoreCounters({ total: sessionQuizTotal, correct: sessionQuizCorrect }, res.isCorrect);
                sessionQuizTotal = nextScore.total;
                sessionQuizCorrect = nextScore.correct;
                typingGrade = res.typingGrade ?? null;
                suggestedRating = res.suggestedRating;
                playSfx(res.sfxRating as any);
                triggerHaptic(res.hapticPattern);
                // 评级原位交互反馈，不弹 Toast
            }
        }
        revealAnswer();
    }

    function onContainerClick(e: MouseEvent) {
        if (sourcePreviewIsolated) return;
        if (shouldRevealOnContainerClick({
            hasModalsOpen: Boolean(showPauseModal || showSessionOptionsModal || showMoreToolbar || sourcePreviewOpen),
            target: e.target,
            showAnswer,
            hasCurrent: Boolean(current),
            faceReady,
        })) {
            revealAnswer();
        }
    }

    onMount(() => {
        // 演示私密模式：订阅单例变化，开关一次即重算卡组名/来源路径/缩略图遮挡
        const unsubPrivacy = subscribePresentationPrivacy(() => { privacyRev += 1; });
        return () => { unsubPrivacy(); };
    });

    onMount(() => {
        // T01 可用时间（docs/40）：开场即按偏好挂预算（原型 hero「可用时间 [15 分钟▾]」→ 会话结束条件）
        const prefBudget = ctx.preferredBudgetMin?.() ?? 0;
        if (prefBudget > 0) {
            setBudget(prefBudget);
        }
        // 会话中断恢复（M3）：仅正式复习（非 Cram 突击快刷/非智能牌组）恢复当日进度与已复习 ID
        if (!cramActive && !smartDeckRule) {
            const ss = ctx.getSessionState();
            const restored = restoreSessionProgress(ss, sessionDate);
            if (restored) {
                reviewedIDs = restored.reviewedIDs;
                sessionSkipped = restored.skippedIDs;
                sessionNew = restored.counters.new;
                sessionReview = restored.counters.review;
                sessionForget = restored.counters.forget;
                sessionSkip = restored.counters.skip;
                sessionQuizTotal = restored.quizTotal;
                sessionQuizCorrect = restored.quizCorrect;
                // BI-9：有现场→给出恢复分支（跨天/零进度/队列空的禁用语义由纯模块判定）
                recoverySnap = createRecoverySnapshotFromCounters(
                    restored.recoverySnap.date,
                    restored.recoverySnap.today,
                    restored.counters
                );
                // BI-8：上次收工原因（若已收集）随横幅展示，辅助返场分流
                endPicked = ss?.endReason ?? null;
                recovery = recoveryOptions(recoverySnap);
            }
        }
        loadQueue();
        loadReturnCheck(); // BI-10：长期返场检查（只读，触发=长间隔或大积压）
        // 范围选择器数据源（失败静默：仅影响下拉项，不影响默认全部复习；若记忆卡组已空且存在其它有卡卡组则自愈切回全局，全库无卡或示例卡组为空时自动补齐内置示例卡）
        const initialV2State = ctx.getV2State?.() ?? null;
        const deckLoader = initialV2State === "Active" && hasV2TransportAvailable()
            ? listDecksDualTrack(initialV2State)
            : getRiffDecks();
        deckLoader.then(d => {
            decks = d;
            if (smartDeckRule) return;
            const totalSize = d.reduce((acc, x) => acc + (Number(x.size) || 0), 0);
            const curDeck = scopeKey.startsWith("deck:") ? d.find(x => x.id === scopeKey.slice(5)) : null;
            if (totalSize === 0 || (curDeck && curDeck.name === (t.onboardingDeckName ?? "示例卡组") && (Number(curDeck.size) || 0) === 0)) {
                void seedSampleCardsAndReload(Boolean(curDeck));
                return;
            }
            if (scopeKey.startsWith("deck:")) {
                if ((!curDeck || (Number(curDeck.size) || 0) === 0) && d.some(x => (Number(x.size) || 0) > 0)) {
                    scopeKey = "all";
                    ctx.onScopePersist("all");
                    void loadQueue();
                }
            }
        }).catch(() => { /* 旁路 */ });
        getNotebooks().then(n => (notebooks = n)).catch(() => { /* 旁路 */ });
        if (typeof window !== "undefined" && window.visualViewport) {
            window.visualViewport.addEventListener("resize", onViewportChange);
            window.visualViewport.addEventListener("scroll", onViewportChange, { passive: true });
        }
        // AT-10：设置保存后超时参数立即生效；评分风格/顺序等下一卡自然生效
        const offSettings = ctx.onSettingsChanged?.(() => {
            settingsRev++; // C-3：出题形态等 derived 以此为响应式信号，保存后立即生效
            if (ctx.getStarredCardIDs) {
                starredCardIDs = new Set(ctx.getStarredCardIDs());
            }
            const s = eff();
            if (current && !showAnswer && (s.timeoutMode !== lastTimeoutMode || s.timeoutSeconds !== lastTimeoutSeconds)) {
                restartTimeout();
            }
            lastTimeoutMode = s.timeoutMode;
            lastTimeoutSeconds = s.timeoutSeconds;
        });

        let lastSwitchTime = 0;
        let lastSwitchKey = "";
        function onSwitchScopeEvent(e: Event) {
            const ce = e as CustomEvent<{ scope?: string; cram?: boolean }>;
            if (ce.detail) {
                const newScope = typeof ce.detail.scope === "string" ? normalizeScopeKey(ce.detail.scope) : scopeKey;
                const newCram = typeof ce.detail.cram === "boolean" ? ce.detail.cram : cramActive;
                const switchSig = `${newScope}:${newCram}`;
                const now = Date.now();
                // 50ms 内双事件名兼容派发去重，杜绝重复并发拉取队列
                if (now - lastSwitchTime < 50 && lastSwitchKey === switchSig) {
                    return;
                }
                lastSwitchTime = now;
                lastSwitchKey = switchSig;

                const wasCram = cramActive || isCramMode;
                scopeKey = newScope;
                isDocumentReview = false;
                sessionDone = false;
                if (newCram) {
                    resetCramSessionState();
                } else if (wasCram) {
                    exitCramSession({ reload: false });
                } else {
                    cramActive = false;
                    isCramMode = false;
                    clearPendingRequeues();
                    history = [];
                    purpose = "review";
                    reviewedIDs = [];
                    sessionSkipped = [];
                    sessionNew = 0;
                    sessionReview = 0;
                    sessionForget = 0;
                    sessionSkip = 0;
                }
                changeScope();
            }
        }
        rootEl?.addEventListener("lv-switch-scope", onSwitchScopeEvent);
        rootEl?.addEventListener("lv-switch-review", onSwitchScopeEvent);

        function onStartDocReviewEvent(e: Event) {
            const ce = e as CustomEvent<{ docId?: string }>;
            const intent = consumeDocReviewIntent();
            void loadDocReviewQueue(ce.detail?.docId ?? intent?.docId, intent?.resume ?? null);
        }
        window.addEventListener("lv-start-doc-review", onStartDocReviewEvent);
        // 复习页懒加载：点击发生在监听器注册前时，事件已丢，靠待处理意图补一次。
        const pendingDocReview = consumeDocReviewIntent();
        if (pendingDocReview) {
            void loadDocReviewQueue(pendingDocReview.docId, pendingDocReview.resume ?? null);
        }

        return () => {
            offSettings?.();
            rootEl?.removeEventListener("lv-switch-scope", onSwitchScopeEvent);
            rootEl?.removeEventListener("lv-switch-review", onSwitchScopeEvent);
            window.removeEventListener("lv-start-doc-review", onStartDocReviewEvent);
            if (typeof window !== "undefined" && window.visualViewport) {
                window.visualViewport.removeEventListener("resize", onViewportChange);
                window.visualViewport.removeEventListener("scroll", onViewportChange);
            }
        };
    });

    let docReviewSeq = 0;

    /**
     * WO-09：把「宿主持久化断点 / 跨挂载意图里的续读位置」合成为复习页恢复计划。
     * 断点永远来自插件独立数据（readReadingPosition 走宿主桥），缺失或损坏时由
     * buildDocReadingResume 回退到开头，绝不写用户 Markdown。
     */
    function syncDocReadingResume(item: DocReviewItem | null, hint?: DocReviewResume | null): void {
        if (!item) {
            docReadingResume = null;
            return;
        }
        const stored = readReadingPosition(item.docId);
        const fallback: ReadingPosition | null = hint
            ? {
                docId: item.docId,
                kind: hint.kind ?? "scroll",
                scrollRatio: hint.scrollRatio ?? 0,
                ...(hint.page ? { page: hint.page } : {}),
                ...(hint.blockId ? { blockId: hint.blockId } : {}),
                updatedAt: Date.now(),
            }
            : null;
        docReadingResume = buildDocReadingResume(item, stored ?? fallback);
    }

    async function loadDocReviewQueue(targetDocId?: string, resumeHint?: DocReviewResume | null) {
        if (!siyuanApi.sqlQuery || isDisposed) return;
        const seq = ++docReviewSeq;
        try {
            const rows = await queryDocReviewRowsWithClosedFallback({
                sqlQuery: siyuanApi.sqlQuery,
                listAllNotebooks: siyuanApi.listAllNotebooks,
                openNotebook: siyuanApi.openNotebook,
                targetDocId,
            });
            if (isDisposed || seq !== docReviewSeq) return;
            const items = (Array.isArray(rows) ? rows : []).map(r => parseDocReviewItem(r));
            if (targetDocId) {
                const idx = items.findIndex(it => it.docId === targetDocId);
                if (idx > 0) {
                    const [target] = items.splice(idx, 1);
                    items.unshift(target);
                }
            }
            docReviewQueue = items;
            currentDocReviewItem = items[0] ?? null;
            // 续读位置只对用户点开的这篇生效；队列里其它文档各自读自己的断点
            syncDocReadingResume(currentDocReviewItem, items[0]?.docId === targetDocId ? resumeHint : null);
            if (items.length > 0) {
                isDocumentReview = true;
                sessionDone = false;
            } else {
                showMessage(t.docReviewNone, 2000, "info");
            }
        } catch (e) {
            if (isDisposed || seq !== docReviewSeq) return;
            showMessage(tx("c1254_cards_0142", "加载文档温故队列失败：") + friendlyError(e, t), 3000, "error");
        }
    }

    async function handleDocRate(rating: 1 | 2 | 3 | 4) {
        if (!currentDocReviewItem || !siyuanApi.setBlockAttrs || docRateBusy) return;
        docRateBusy = true;
        const item = currentDocReviewItem;
        try {
            let encrypted: { ok: boolean } | null = null;
            try {
                encrypted = await ctx.checkEncryptedBlocks?.([item.docId]) ?? null;
            } catch {
                // 预检失败放行，交给内核最终校验。
            }
            if (encrypted && !encrypted.ok) {
                showMessage(ctx.encryptedNotebookBlockedText?.(encrypted)
                    ?? tx("c1254_cards_0118", "加密笔记本暂不支持闪卡复习，请改用普通笔记本。"), 3600, "error");
                return;
            }
            const nextAttrs = buildDocReviewAttrs(rating, item);
            const prevAttrs: Record<string, string | null> = {};
            const existingAttrs = await siyuanApi.getBlockAttrs?.(item.docId).catch(() => null);
            for (const key of Object.keys(nextAttrs)) {
                prevAttrs[key] = existingAttrs && Object.prototype.hasOwnProperty.call(existingAttrs, key)
                    ? existingAttrs[key]
                    : null;
            }
            await siyuanApi.setBlockAttrs(item.docId, nextAttrs);
            clearDocRatingUndo();
            lastDocRatingUndo = { item, rating, prevAttrs };
            docRatingUndoTimer = setTimeout(() => {
                docRatingUndoTimer = null;
                lastDocRatingUndo = null;
            }, 8000);
            showMessage(tx("c1254_cards_0143", "文档温故进度已更新（8 秒内可撤销）"), 2200, "info");
            docReviewQueue = docReviewQueue.filter(d => d.docId !== item.docId);
            currentDocReviewItem = docReviewQueue[0] ?? null;
            syncDocReadingResume(currentDocReviewItem);
            if (!currentDocReviewItem) {
                isDocumentReview = false;
                sessionDone = true;
            }
        } catch (e) {
            showMessage(friendlyError(e, t), 3000, "error");
        } finally {
            docRateBusy = false;
        }
    }

    async function undoLastDocRate() {
        const snap = lastDocRatingUndo;
        if (!snap || !siyuanApi.setBlockAttrs || docRateBusy) return;
        docRateBusy = true;
        clearDocRatingUndo();
        try {
            await siyuanApi.setBlockAttrs(snap.item.docId, snap.prevAttrs as Record<string, string>);
            docReviewQueue = [snap.item, ...docReviewQueue.filter(d => d.docId !== snap.item.docId)];
            currentDocReviewItem = snap.item;
            isDocumentReview = true;
            sessionDone = false;
            syncDocReadingResume(snap.item);
            showMessage(t?.review?.docReviewUndoDoneToast ?? t?.review?.undoDone ?? "", 2000, "info");
        } catch (e) {
            showMessage(friendlyError(e, t), 3000, "error");
        } finally {
            docRateBusy = false;
        }
    }

    async function handleDocSnooze(days: number) {
        if (!currentDocReviewItem || !siyuanApi.setBlockAttrs) return;
        const item = currentDocReviewItem;
        try {
            await siyuanApi.setBlockAttrs(item.docId, buildDocSnoozeAttrs(item, days));
            showMessage(tx("c1254_cards_0144", "已延期 ${days} 天", { days }), 2000, "info");
            docReviewQueue = docReviewQueue.filter(d => d.docId !== item.docId);
            currentDocReviewItem = docReviewQueue[0] ?? null;
            syncDocReadingResume(currentDocReviewItem);
            if (!currentDocReviewItem) {
                isDocumentReview = false;
            }
        } catch (e) {
            showMessage(friendlyError(e, t), 3000, "error");
        }
    }

    async function handleDocRemove() {
        if (!currentDocReviewItem || !siyuanApi.setBlockAttrs) return;
        const item = currentDocReviewItem;
        try {
            await siyuanApi.setBlockAttrs(item.docId, buildDocRemoveAttrs());
            showMessage(tx("c1254_cards_0145", "已移出文档温故排期"), 2000, "info");
            docReviewQueue = docReviewQueue.filter(d => d.docId !== item.docId);
            currentDocReviewItem = docReviewQueue[0] ?? null;
            syncDocReadingResume(currentDocReviewItem);
            if (!currentDocReviewItem) {
                isDocumentReview = false;
            }
        } catch (e) {
            showMessage(friendlyError(e, t), 3000, "error");
        }
    }

    // 遮罩 overlay 定位：监听图片加载、卡面布局和视口变化，避免晚加载或窄屏时坐标过期。
    $effect(() => {
        const activeOcclusion = occl;
        const target = cardEl;
        const html = cardHtml;
        positionOcclusion();
        if (!activeOcclusion || !target || !html) return;
        const image = findOcclusionTarget(target);
        if (!image) return;
        const throttledRemeasure = rafThrottle(() => {
            if (isDisposed) return;
            positionOcclusion();
        });
        const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => throttledRemeasure()) : null;
        observer?.observe(target);
        observer?.observe(image);
        image.addEventListener("load", throttledRemeasure);
        window.addEventListener("resize", throttledRemeasure);
        window.addEventListener("orientationchange", throttledRemeasure);
        window.visualViewport?.addEventListener("resize", throttledRemeasure);
        window.visualViewport?.addEventListener("scroll", throttledRemeasure, { passive: true });
        return () => {
            throttledRemeasure.cancel();
            observer?.disconnect();
            image.removeEventListener("load", throttledRemeasure);
            window.removeEventListener("resize", throttledRemeasure);
            window.removeEventListener("orientationchange", throttledRemeasure);
            window.visualViewport?.removeEventListener("resize", throttledRemeasure);
            window.visualViewport?.removeEventListener("scroll", throttledRemeasure);
        };
    });

    $effect(() => {
        if (!Object.prototype.hasOwnProperty.call(dueSharedApi, "setActiveReviewSessionProvider")) return;
        (dueSharedApi as any).setActiveReviewSessionProvider?.(() => {
            if (isDisposed || sessionDone || !current) return null;
            return {
                scopeKey,
                reviewedIDs: combineExcludedCardIDs(reviewedIDs, qualityExcludedCardIDs),
                skippedIDs: sessionSkipped,
                remainingCards: queue,
            };
        });
    });

    // R57/R56 共享协调器：主复习会话活跃期间微复习入口拦截；微复习活跃期间主复习 loadQueue 拦截。
    $effect(() => {
        if (isDisposed || sessionDone || !current) {
            registerReviewSession("main", null);
            return;
        }
        registerReviewSession("main", {
            scopeKey,
            reviewedIDs: combineExcludedCardIDs(reviewedIDs, qualityExcludedCardIDs),
            skippedIDs: sessionSkipped,
            remainingCards: queue,
        });
    });

    onDestroy(() => {
        registerReviewSession("main", null);
        if (Object.prototype.hasOwnProperty.call(dueSharedApi, "setActiveReviewSessionProvider")) {
            (dueSharedApi as any).setActiveReviewSessionProvider?.(null);
        }
        isDisposed = true;
        if (prevLeftDock || prevRightDock || prevBottomDock) {
            void applyZenMode(false);
        }
        disarmReviewHistory(true);
        throttledViewportChange.cancel();
        clearAutoSubmitTimer();
        clearDocRatingUndo();
        if (targetCelebrationTimer) {
            clearTimeout(targetCelebrationTimer);
            targetCelebrationTimer = null;
        }
        stopTimeout(); // AJ7：销毁时清理倒计时，防止泄漏
        stopRequeueTimers();
        if (typeof window !== "undefined" && window.visualViewport) {
            window.visualViewport.removeEventListener("resize", onViewportChange);
            window.visualViewport.removeEventListener("scroll", onViewportChange);
        }
        // 统一回收分面 TTS：dispose 内部会 cancel 当前朗读并清空状态（幂等）。
        ttsSession?.dispose();
        ttsSession = null;
        closeReviewAudio(audioCtx);
        audioCtx = null;
    });
</script>

<svelte:window onkeydown={onWindowKeydown} onkeyup={onWindowKeyup} />
<svelte:document onpointerdown={onPanelPointerDown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="lv-review"
    class:lv-review--zen={zenMode}
    class:lv-privacy-mode={privacyActive}
    class:lv-privacy-mask-images={privacyMaskThumbnails}
    class:lv-keyboard-open={isKeyboardOpen}
    style={`--lv-review-dock-h:${reviewDockH}px;${isKeyboardOpen ? ` --lv-keyboard-inset:${keyboardInset}px;` : ""}`}
    bind:this={rootEl}
    role="presentation"
    onclick={onContainerClick}
    onkeydown={(e) => onKeydown(e)}
    onfocusin={resumePausedSession}
    ontouchstart={onTouchStart}
    ontouchend={onTouchEnd}
    tabindex="-1"
>
    <!-- R57 复习顶栏：独立复习页签缺少 Hub 外壳时的固定返回路径（完成屏也可见；手机端整合 44x44px 关闭钮） -->
        {#if privacyActive}
            <div class="lv-privacy-badge" role="status" data-testid="review-privacy-badge">{tx("c1254_cards_0146", "🛡 演示私密模式：来源与卡组名已脱敏")}</div>
        {/if}
        <div class="lv-review-topbar">
            <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => { disarmReviewHistory(); ctx.openDashboard(); }} title={t.review?.returnHome ?? "返回闪卡主页"}>
                <LvIcon name="chevron-left" size={13} />
                <span class="lv-review-topbar-back-text">{t.review?.backToHub ?? "返回闪卡中心"}</span>
            </button>
            <span class="lv-review-topbar-crumb">{t.review?.panelTitle ?? "复习"}</span>
            {#if ctx.onClose}
                <button
                    type="button"
                    class="lv-review-close-btn"
                    onclick={() => { disarmReviewHistory(); ctx.onClose?.(); }}
                    aria-label={t.common?.close ?? "关闭"}
                    title={t.common?.close ?? "关闭"}
                >
                    <LvIcon name="close" size={18} />
                </button>
            {/if}
        </div>
    {#if zenMode}
        <ReviewZenIsland
            {t}
            isStarred={isCardStarred(current)}
            disabled={!current || actionBusy}
            onAdjustFontScale={adjustFontScale}
            onToggleStar={toggleStarCurrent}
            onOpenMemo={() => { showMemoEditor = true; }}
            onExitZen={() => { zenMode = false; }}
        />
    {/if}
    <!-- AS-4：读屏播报区域（视觉隐藏） -->
    <LvLive message={liveMsg} tone={liveTone} />
    <ReviewSessionBanners
        {sessionPaused}
        {returnBanner}
        {recovery}
        {endPicked}
        {returnItems}
        {returnDismissed}
        {sessionDone}
        hasCurrent={!!current}
        {emptyQueue}
        {reliefChoices}
        {reliefOpen}
        qualityExcludedCount={qualityExcludedCardIDs.length}
        {t}
        onResumeSession={resumePausedSession}
        onDismissReturnBanner={() => (returnBanner = null)}
        onRecoveryAct={recoveryAct}
        onDismissReturnCheck={() => (returnDismissed = true)}
        onReliefPick={onReliefPick}
        onRecheckQuality={recheckQualityExcluded}
        onOpenMaintenance={() => ctx.openDashboard("maintenance")}
    />
    {#if smartDeckRule && smartDeckNoticeText}
        <div class="lv-notice lv-smart-deck-notice" role="status" data-testid="smart-deck-notice" style="margin:8px 12px 0;">{smartDeckNoticeText}</div>
    {/if}
    {#if lastDocRatingUndo}
        <div
            role="status"
            aria-live="polite"
            data-testid="doc-rate-undo-bar"
            style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;margin:8px 12px 0;border-radius:var(--lv-r-s);background:var(--lv-color-surface);border:1px solid var(--lv-border);font-size:12.5px"
        >
            <span>{docRatingUndoBarText(lastDocRatingUndo.item.title, lastDocRatingUndo.rating)}</span>
            <button type="button" class="b3-button b3-button--small b3-button--outline" disabled={docRateBusy} onclick={() => void undoLastDocRate()}>{t?.review?.docReviewUndo ?? "撤销"}</button>
        </div>
    {/if}
    {#if showTargetCelebration}
        <div class="lv-target-celebration" data-testid="target-celebration-banner" role="status">
            <div class="lv-celebration-particles" aria-hidden="true">
                {#each [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as i}
                    <span class={`lv-particle lv-p-${i}`} style={`--i:${i}`}></span>
                {/each}
            </div>
            <div class="lv-celebration-content">
                <span class="lv-celebration-icon">🎉</span>
                <span class="lv-celebration-text">{t?.review?.targetCelebration ?? "今日复习目标达成！干得漂亮！"}</span>
            </div>
        </div>
    {/if}
    {#if loading}
        <div class="lv-center" role="status" aria-live="polite" data-testid="review-loading-state">{syncWaitingMsg || t.dashboard.loading}</div>
    {:else if errorMsg}
        <div class="lv-review-nonstage-scroll">
            <div class="lv-center lv-error-wrap">
                <LvError message={errorMsg} onretry={loadQueue} retryLabel={t.dashboard.refresh} />
            </div>
        </div>
    {:else if isDocumentReview && currentDocReviewItem}
        <div class="lv-review-nonstage-scroll">
            <ReviewDocumentCanvas
                docItem={currentDocReviewItem}
                {t}
                resume={docReadingResume}
                onReadingProgress={(position) => writeReadingPosition(position)}
                onRate={handleDocRate}
                onSnooze={handleDocSnooze}
                onRemove={handleDocRemove}
                onClose={() => { isDocumentReview = false; }}
            />
        </div>
    {:else if requeueWaiting}
        <div class="lv-review-nonstage-scroll">
            <ReviewRequeueWaiting
                {headScopeLabel}
                {requeueWaitSeconds}
                historyLength={history.length}
                {actionBusy}
                newCount={sessionNew}
                reviewCount={sessionReview}
                forgetCount={sessionForget}
                skipCount={sessionSkip}
                quizTotal={sessionQuizTotal}
                quizCorrect={sessionQuizCorrect}
                {t}
                onRefresh={loadQueue}
                onUndo={undoHistory}
                onLearnAhead={learnAheadNext}
                canLearnAhead={pendingRequeues.length > 0 && !actionBusy}
            />
        </div>
    {:else if cramEmpty}
        <div class="lv-review-nonstage-scroll">
            <div class="lv-center lv-ready-wrap" role="region" aria-label="突击模式空态" data-testid="cram-empty-state">
                <div class="lv-ready-hub" style="max-width: 520px; text-align: center; padding: var(--lv-sp-5);">
                    <div class="lv-ready-title-group" style="align-items: center;">
                        <span class="lv-ready-eyebrow"><LvIcon name="zap" size={13} /> {tx("c1254_cards_0147", "突击快刷")} · {headScopeLabel}</span>
                        <h2 class="lv-ready-title">{tx("c1254_cards_0148", "当前突击筛选条件下暂无匹配卡片")}</h2>
                        <p class="lv-ready-desc">{tx("c1254_cards_0149", "当前范围内没有符合当前突击条件（${scope}）的卡片，正式复习队列与进度均保持完好。", { scope: cramScope === "leech" ? tx("c1254_cards_0150", "水蛭卡") : cramScope === "weekDue" ? tx("c1254_cards_0151", "本周到期") : tx("c1254_cards_0152", "当前筛选") })}</p>
                    </div>
                    <div class="lv-ready-card-footer" style="justify-content: center; margin-top: var(--lv-sp-3);">
                        <button type="button" class="b3-button b3-button--outline" onclick={openCramModal} data-testid="cram-empty-filter-btn">
                            <LvIcon name="zap" size={14} /> {tx("c1254_cards_0153", "调整突击筛选")}
                        </button>
                        <button type="button" class="b3-button lv-btn-primary" onclick={() => exitCramSession()} data-testid="cram-empty-exit-btn">
                            <LvIcon name="home" size={14} /> {tx("c1254_cards_0154", "退出突击模式")}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    {:else if emptyQueue}
        {#if smartDeckRule}
            <div class="lv-review-nonstage-scroll" data-testid="smart-deck-empty-state">
                <div class="lv-center lv-ready-wrap">
                    <div class="lv-ready-hub" style="max-width:560px;text-align:center;padding:var(--lv-sp-5);">
                        <span class="lv-ready-eyebrow"><LvIcon name="target" size={13} /> {headScopeLabel}</span>
                        <h2 class="lv-ready-title">{smartDeckEmptyCopy.title}</h2>
                        <p class="lv-ready-desc">{smartDeckEmptyCopy.desc}</p>
                        <div class="lv-ready-card-footer" style="justify-content:center;margin-top:var(--lv-sp-3);display:flex;gap:8px;flex-wrap:wrap;">
                            <button type="button" class="b3-button b3-button--outline" onclick={() => void loadQueue()}>{tx("c1254_cards_0094", "刷新")}</button>
                            <button type="button" class="b3-button lv-btn-primary" onclick={() => ctx.openDashboard()}>{tx("c1254_cards_0095", "返回首页")}</button>
                        </div>
                    </div>
                </div>
            </div>
        {:else}
        <div class="lv-review-nonstage-scroll">
            <ReviewReadyDashboard
                {headScopeLabel}
                {qualityExcludedCardIDs}
                conflictBlockedSignal={conflictBlockedByKernel}
                conflictCards={conflictEmptySummary?.cards ?? 0}
                conflictDueCount={conflictEmptySummary?.due ?? 0}
                bind:scopeKey
                decks={presentedDecks}
                {notebooks}
                {t}
                onScopeChange={() => { ctx.onScopePersist(scopeKey); changeScope(); }}
                onRecheckQualityExcluded={recheckQualityExcluded}
                onOpenMaintenance={() => ctx.openDashboard("maintenance")}
                onStartCram={startCramAll}
                onScopeNew={() => { scopeKey = "new"; ctx.onScopePersist("new"); changeScope(); }}
                onOpenAuthoring={() => ctx.openDashboard("authoring")}
                onOpenInbox={() => ctx.openDashboard("inbox")}
                onOpenManager={() => ctx.openDashboard("manage")}
                onOpenMarketplace={() => ctx.openDashboard("marketplace")}
                onCreateSampleCards={() => void seedSampleCardsAndReload(true)}
                {creatingSamples}
                onRefreshQueue={loadQueue}
                onReturnHome={() => ctx.openDashboard()}
            />
        </div>
        {/if}
    {:else if sessionDone || !current}
        <div class="lv-review-nonstage-scroll">
            <ReviewDonePanel
                {t}
                {sessionNew}
                {sessionReview}
                {sessionForget}
                {sessionSkip}
                {sessionQuizTotal}
                {sessionQuizCorrect}
                {purpose}
                {budgetMin}
                {budgetExpired}
                {remainingDue}
                streakMilestone={streakMilestoneText()}
                dailyTip={dailyTip()}
                {endPicked}
                starredCardCount={sessionStarredCardIDs.size}
                sessionDuration={sessionDurationText()}
                sessionMinutes={Math.max(1, Math.round((Date.now() - sessionStartedAt) / 60000))}
                targetProgress={targetProgressText()}
                isCramMode={cramActive || isCramMode}
                onPickEnd={pickEnd}
                onReturnHome={(cramActive || isCramMode) ? () => exitCramSession() : () => ctx.openDashboard()}
                onOpenManager={() => ctx.openDashboard("manage")}
                onReviewAgain={(cramActive || isCramMode) ? () => { resetCramSessionState({ keepSubset: cramSubsetCards !== null }); void loadQueue(); } : loadQueue}
                onCramForgotten={startCramForgotten}
                onCramStarred={startCramStarred}
            />
        </div>
    {:else}
        <div class="lv-review-stage" data-testid="review-three-stage-layout">
            <!-- 阶段 1：顶部元信息与控制行 (flex: 0 0 auto) -->
            <header class="lv-review-stage-top">
                <div class="lv-head">
                    <ReviewProgressHeader
                        {headScopeLabel}
                        showHeadScopeLabel={Boolean(smartDeckRule)}
                        {entryCtx}
                        showReturnHome={false}
                        cramActive={cramActive || isCramMode}
                        {budgetMin}
                        {budgetExpired}
                        budgetClockText={budgetClockText()}
                        {current}
                        {showAnswer}
                        timeoutMode={eff().timeoutMode}
                        {timeoutLeft}
                        timeoutText={timeoutText()}
                        hideMetaUntilAnswer={eff().hideMetaUntilAnswer}
                        {occl}
                        {cardHtml}
                        {cardMemo}
                        {isCustomPluginAnswer}
                        customRiffTitle={currentRiffTitle}
                        customRiffAnswer={currentRiffAnswer}
                        cardAttrs={currentCardAttrs}
                        faceKind={reviewFaceKind}
                        {interactiveQuiz}
                        leechThreshold={eff().leechThreshold ?? DEFAULT_LEECH_THRESHOLD}
                        isMarkedIssue={markedIssueCardIDs.has(current?.cardID ?? '')}
                        currentProgress={reviewedIDs.length + 1}
                        reviewedCount={reviewedIDs.length}
                        totalCount={reviewedIDs.length + queue.length}
                        {sessionForget}
                        {t}
                        onOpenDashboard={() => ctx.openDashboard()}
                        onReturnToEntry={(point) => ctx.returnToEntry?.(point)}
                        onDismissEntry={(kind, sourceID) => { ctx.dismissEntry?.(kind, sourceID); entryCtx = null; }}
                    />
                    <ReviewToolbar
                        bind:this={toolbarRef}
                        bind:scopeKey
                        bind:purpose
                        decks={presentedDecks}
                        {notebooks}
                        {current}
                        {hasSvgCanvas}
                        isStarred={isCardStarred(current)}
                        isMarkedIssue={markedIssueCardIDs.has(current?.cardID ?? '')}
                        isCramMode={cramActive || isCramMode}
                        {actionBusy}
                        {dismissBusy}
                        {lastAnswered}
                        bind:reversedRecall
                        {canReverseRecall}
                        bind:zenMode
                        {ctxOpen}
                        {prefsOpen}
                        {hasOverrides}
                        bind:showMoreToolbar
                        {t}
                        onOpenCramModal={openCramModal}
                        onScopeChange={() => { ctx.onScopePersist(scopeKey); changeScope(); }}
                        onAdjustFontScale={adjustFontScale}
                        onOpenSessionOptions={openSessionOptions}
                        onOpenCanvasInEditor={openCanvasInEditor}
                        onToggleStar={toggleStarCurrent}
                        onMoveToDeck={moveCurrentToDeck}
                        onToggleNativeFlag={toggleNativeFlagCurrent}
                        nativeFlagActive={Boolean(current && nativeFlaggedByPlugin.has(String(current.cardID)))}
                        nativeFlagBusy={nativeFlagBusy}
                        onMarkEditLater={markCurrentEditLater}
                        onToggleMarkIssue={toggleMarkIssue}
                        onPause={() => (showPauseModal = true)}
                        onUndo={undoHistory}
                        onSkip={skip}
                        onToggleContext={toggleContext}
                        onTogglePrefs={() => (prefsOpen = !prefsOpen)}
                        onTogglePeek={togglePeek}
                        onOpenInEditor={openInEditor}
                        onOpenInlineEditor={() => void openInlineEditor()}
                        onRefreshCard={refreshCard}
                        onSuspendToday={suspendToday}
                        onOpenMemoEditor={() => (showMemoEditor = true)}
                        onDismissCard={() => void dismissCurrentCard()}
                        externalExamSource={isExternalExamSource}
                        onOpenRetireModal={() => (showRetireModal = true)}
                        onOpenDeleteModal={() => (showDeleteModal = true)}
                        onOpenHelp={() => (helpOpen = true)}
                        onFocusScope={focusScopeInPrefs}
                        onOpenContextMenu={openCurrentDocContextMenu}
                    />
                </div>
                <ReviewSessionPrefs
                    bind:this={prefsRef}
                    open={prefsOpen}
                    bind:scopeKey
                    bind:purpose
                    decks={presentedDecks}
                    {notebooks}
                    answerVariant={getInitialSessionVariant(eff())}
                    ratingStyle={eff().ratingStyle}
                    reverseOrder={eff().reverseOrder}
                    mixedRotation={eff().mixedRotation === true}
                    shuffleChoiceOptions={eff().shuffleChoiceOptions !== false}
                    timeoutMode={eff().timeoutMode}
                    {budgetMin}
                    {budgetEstimate}
                    {hasOverrides}
                    {t}
                    onScopeChange={() => { ctx.onScopePersist(scopeKey); changeScope(); }}
                    onSetAnswerVariant={(v) => { tempAnswerVariant = v; applySessionOptions(); }}
                    onSetOverride={setOverride}
                    onSetBudget={setBudget}
                    onResetOverrides={() => (sessionOverride = {})}
                    onClose={() => (prefsOpen = false)}
                />
            </header>

            <!-- 阶段 2：卡片主体工作区 (flex: 1 1 auto, 居中自适应, 超长自适应滚动) -->
            <main class="lv-review-stage-center" data-testid="review-card-arena">
                    {#if inlineEditOpen && current}
                        <div class="lv-inline-edit-drawer" data-testid="review-inline-edit-drawer" data-prevent-swipe="true" style={`max-width:${eff().cardMaxWidth}px; width:100%; margin: 4px auto 8px auto;`}>
                            <CardEditor
                                {t}
                                original={inlineEditOriginal}
                                onsave={saveInlineCardEdit}
                                oncancel={closeInlineEditor}
                            />
                        </div>
                    {/if}
                    <div class="lv-card b3-typography" class:lv-anim-glow={showAnswer} bind:this={cardEl} style={`max-width:${eff().cardMaxWidth}px; width:100%;`}>
                        {#if current && isLeechCard(current, eff().leechThreshold ?? DEFAULT_LEECH_THRESHOLD)}
                            <div class="lv-leech-warning-banner" role="alert" aria-live="assertive" data-testid="review-leech-warning">
                                <span class="lv-leech-icon"><LvIcon name="warning" size={15} /></span>
                                <span class="lv-leech-text">
                                    <strong>{t?.review?.leechTitle ?? "水蛭卡预警"}</strong>：{t?.review?.leechWarning?.replace("${n}", String(current.lapses)) ?? `已遗忘 ${current.lapses} 次，建议精简问题或添加助记提示`}
                                </span>
                            </div>
                        {/if}
                        <ReviewCardBreadcrumbs
                            breadcrumbs={currentBreadcrumbs}
                            hpath={currentHPath}
                            bind:hideParentPath={hideBreadcrumbParentPath}
                            {t}
                            onToggleContext={toggleContext}
                            onOpenInEditor={openInEditor}
                            onLocateHeading={(hId) => openCanvasInEditor(hId)}
                            onOpenBeside={(targetId, trigger) => void openSourceBeside(targetId, trigger)}
                            onPreviewSource={(targetId, trigger) => openSourcePreview(targetId || current?.blockID || "", trigger)}
                            onContextMenu={openCurrentDocContextMenu}
                        />
                        {#if stopwatchSuspendedAt > 0}
                            <div class="lv-stopwatch-suspended-badge" data-testid="review-stopwatch-suspended" role="status">
                                <LvIcon name="timer" size={12} />
                                <span>{t?.review?.stopwatchSuspended ?? "答题计时已挂起 (返回闪卡自动恢复)"}</span>
                            </div>
                        {/if}
                        <ReviewCardBody
                            bind:this={cardBodyRef}
                            cardHtml={effectiveCardHtml}
                            {faceError}
                            currentCardID={current?.cardID ?? ""}
                            {showAnswer}
                            isPeeking={isPeekingAnswer}
                            maskedCardHtml={isPeekingAnswer ? effectiveCardHtml : maskedCardHtml}
                            {interactiveQuiz}
                            {selectedChoiceKeys}
                            {userJudgeChoice}
                            {typingInput}
                            customRiffTitle={currentRiffTitle}
                            customRiffAnswer={currentRiffAnswer}
                            {reversedRecall}
                            cardAttrs={currentCardAttrs}
                            faceKind={reviewFaceKind}
                            cardFontScale={eff().cardFontScale}
                            customCardCss={eff().customCardCss}
                            {faceHints}
                            {faceHintText}
                            {t}
                            onRetryFace={retryFace}
                            {onCardContentClick}
                            {onCardContentDblClick}
                            onOptionPick={handleOptionPick}
                            onSubmitChoice={submitChoiceAnswer}
                            onJudgePick={handleJudgePick}
                            onFillCheck={handleFillCheck}
                            onTypingInput={(val) => { typingInput = val; }}
                            onSequenceFullyRevealed={() => { revealAnswer(); }}
                            onToggleReversed={() => { reversedRecall = !reversedRecall; }}
                            legacyExamCard={legacyExamCard}
                            onRepairLegacyExamCard={ctx.repairLegacyExamCard ? repairLegacyExamCard : undefined}
                        />
                        {#if isPeekingAnswer && !showAnswer}
                            <div class="lv-peeking-banner" data-testid="review-peeking-badge" role="status">
                                <LvIcon name="eye" size={13} />
                                <span>{t?.review?.peekingAnswer ?? "临时透视答案中 (松开恢复)"}</span>
                            </div>
                        {/if}
                        <ReviewMemoCallout
                            {showAnswer}
                            cardMemo={reviewFaceKind === "attr-qa"
                                ? String(currentCardAttrs?.memo || currentCardAttrs?.["custom-card-memo"] || currentCardAttrs?.["custom-memo"] || "").trim()
                                : cardMemo}
                            isCustomPluginAnswer={reviewFaceKind === "attr-qa" ? false : isCustomPluginAnswer}
                            {cardHtml}
                            {occl}
                            {faceError}
                            {t}
                            onEditMemo={() => (showMemoEditor = true)}
                        />
                        <ReviewOcclusionOverlay
                            {occl}
                            {occlBox}
                            bind:occlHidden
                            bind:activeGroup={occlActiveGroup}
                            showAnswer={showAnswer || isPeekingAnswer}
                            {tx}
                        />
                        {#if !showAnswer}
                            <ReviewRescheduleModal
                                open={showReschedule}
                                bind:rescheduleDays
                                {previewTargetLabel}
                                {rescheduleBusy}
                                {rescheduleError}
                                {retryReschedule}
                                {actionBusy}
                                {t}
                                onReschedule={reschedule}
                                onClose={() => { showReschedule = false; rescheduleError = ""; }}
                            />
                        {/if}
                        <ReviewAnswerSection
                            {showAnswer}
                            {answerVariant}
                            bind:typingInput
                            {choiceFallbackMode}
                            {choices}
                            {choiceLoading}
                            hasInteractiveQuiz={Boolean(interactiveQuiz?.hasInteractiveWidgets) || isCurrentSequence}
                            {hintText}
                            hintLevelLabel={hintLevelText()}
                            {faceReady}
                            {typingGrade}
                            ttsEnabled={eff().ttsEnabled}
                            {t}
                            onSubmitTyping={submitTyping}
                            onPickChoice={(i) => {
                                pickChoice(i);
                            }}
                            onStartChoice={startChoice}
                            onAdvanceHint={advanceHint}
                            onPeekStart={() => { if (!showAnswer && current) isPeekingAnswer = true; }}
                            onPeekEnd={() => { isPeekingAnswer = false; }}
                            onRevealAnswer={revealAnswer}
                            onSpeakAnswer={speakAnswer}
                        />
                        {#if current && (current.cardID || current.blockID)}
                            <!-- WO-08：AI 陪练（默认只渲染按钮，点击才请求；不自动外发） -->
                            <div class="lv-review-ai-coach" data-testid="review-ai-coach">
                                <ReviewAiCoach
                                    card={coachCard}
                                    i18n={t as any}
                                    configured={coachConfigured}
                                    requestHint={(payload, opts) => coachRequest("hint", payload, opts)}
                                    requestFeynman={(payload, opts) => coachRequest("feynman", payload, opts)}
                                    requestErrorCause={(payload, opts) => coachRequest("error-cause", payload, opts)}
                                    repair={coachRepairBridge}
                                    onOpenSettings={() => { const plugin = coachHost(); if (plugin?.openSettingsDialog) void plugin.openSettingsDialog(); }}
                                />
                            </div>
                        {/if}
                        {#if memoryStatus && !(eff().hideMetaUntilAnswer && !showAnswer)}
                            <div class="lv-memory-strip" data-testid="review-memory-status-strip" role="note">
                                <span class={`lv-memory-dot lv-memory-dot--${memoryStatus.riskTone}`} aria-hidden="true"></span>
                                <span class="lv-memory-item">{memoryStatus.stateLabel}</span>
                                {#if memoryStatus.stabilityText}
                                    <span class="lv-memory-sep" aria-hidden="true">·</span>
                                    <span class="lv-memory-item">{tx("c1254_cards_0155", "稳定度")} {memoryStatus.stabilityText}</span>
                                {/if}
                                {#if memoryStatus.difficultyText}
                                    <span class="lv-memory-sep" aria-hidden="true">·</span>
                                    <span class="lv-memory-item">{tx("c1254_cards_0156", "难度")} {memoryStatus.difficultyText}</span>
                                {/if}
                                <span class="lv-memory-sep" aria-hidden="true">·</span>
                                <span class="lv-memory-item">{memoryStatus.riskLabel}</span>
                            </div>
                        {/if}
                    </div>
                    <ReviewContextDrawer
                        open={ctxOpen}
                        blocks={ctxBlocks}
                        loading={ctxLoading}
                        currentBlockID={current?.blockID ?? ""}
                        {t}
                        onClose={() => (ctxOpen = false)}
                    />
                    <ReviewCountdownBanner
                        {budgetMin}
                        {budgetExpired}
                        {showAnswer}
                        {timeoutExpired}
                        reviewedCount={reviewedIDs.length}
                        {t}
                        onRest={pauseSessionAndReturn}
                        onContinue={() => (budgetMin = 0)}
                    />

                <!-- 阶段 3：行动与评分栏（流式紧随卡片 + 超视口自动吸底，彻底抹平空旷峡谷） -->
                <footer class="lv-review-stage-bottom" data-testid="review-action-dock" bind:this={reviewDockEl}>
                    {#if unknownReceiptLocked}
                        <div class="lv-unknown-receipt-banner" role="alert" data-testid="review-unknown-receipt-banner">
                            <span>{t.review?.unknownReceiptHint ?? "评分回执未知：为避免重复记分，本卡已锁定，请先刷新队列核对状态后再继续。"}</span>
                            <button
                                type="button"
                                class="b3-button lv-btn-primary"
                                data-testid="review-unknown-refresh-btn"
                                disabled={actionBusy}
                                onclick={() => void refreshQueueAfterUnknownReceipt()}
                            >{t.review?.tbRefresh ?? "刷新队列"}</button>
                        </div>
                    {/if}
                    <ReviewRatingBar
                        {showAnswer}
                        {stepRevealedCount}
                        {faceReady}
                        {pressedKeyFeedback}
                        ratingStyle={eff().ratingStyle}
                        ratingKeyScheme={eff().ratingKeyScheme}
                        {suggestedRating}
                        actionBusy={actionBusy}
                        receiptUnknown={unknownReceiptLocked}
                        compact={eff().ratingDensity === "compact"}
                        canUndo={Boolean(lastAnswered || history.length > 0)}
                        {dueText}
                        {t}
                        onRevealAnswer={revealAnswer}
                        onRevealNextCloze={() => { if (!revealNextClozeOrAll(false)) revealAnswer(); }}
                        onRate={rate}
                        onSwipeSkip={skip}
                        onSwipeUndo={undoHistory}
                    />
                    <ReviewErrorTagBar
                        open={showErrTags && !errTagged && Boolean(ctx.tagErrorReason)}
                        {t}
                        onTagError={(rid) => {
                            ctx.tagErrorReason?.(errTagCardID, rid, errTagBlockID);
                            errTagged = true;
                            announce(`${t.review.errTagDone}: ${t.review.ko.errReasons[rid] ?? rid}`, "polite");
                        }}
                        onClose={() => (showErrTags = false)}
                    />
                </footer>
            </main>
        </div>
    {/if}

    <ReviewHelpAndPeek
        {helpOpen}
        {peek}
        {t}
        onCloseHelp={() => { helpOpen = false; returnFocus(); }}
        onClosePeek={togglePeek}
    />

    <ReviewActionModals
        {t}
        {showPauseModal}
        {showSessionOptionsModal}
        {showMemoEditor}
        {showRetireModal}
        {showDeleteModal}
        {zoomedImage}
        reviewedCount={reviewedIDs.length}
        skippedCount={sessionSkipped.length}
        {tempAnswerVariant}
        {memoDraft}
        {memoSaving}
        {retireBusy}
        {dismissBusy}
        {deleteBusy}
        onClosePause={() => (showPauseModal = false)}
        onConfirmPause={pauseSessionAndReturn}
        onCloseSessionOptions={() => (showSessionOptionsModal = false)}
        onApplySessionOptions={(v) => { tempAnswerVariant = v; applySessionOptions(); }}
        onCloseMemoEditor={closeMemoEditor}
        onSaveMemo={(m) => { memoDraft = m; void saveCardMemo(); }}
        externalExamSource={isExternalExamSource}
        onCloseRetireModal={closeRetireModal}
        onConfirmRetire={unmakeCurrentCard}
        onUnmakeCard={unmakeCurrentCard}
        onCloseDeleteModal={() => (showDeleteModal = false)}
        onConfirmDeleteBlock={deleteCurrentBlock}
        onSuspendToday={suspendToday}
        onDismissCard={() => void dismissCurrentCard()}
        onCloseZoomedImage={closeZoomedImage}
    />

    <ReviewCramModal
        open={showCramModal}
        {t}
        initialScope={cramScope}
        initialRandomOrder={cramRandomOrder}
        isCramActive={cramActive || isCramMode}
        onClose={() => (showCramModal = false)}
        onStart={startCramSession}
        onExitCram={exitCramSession}
    />

    <ReviewSourcePreview
        open={sourcePreviewOpen}
        blockId={sourcePreviewBlockId}
        title={sourcePreviewTitle}
        hPath={sourcePreviewHPath}
        app={ctx.app}
        {t}
        isMobile={Boolean(ctx.isMobile)}
        returnFocus={sourcePreviewTriggerEl}
        onClose={closeSourcePreview}
        onOpenInSource={openSourceInEditor}
        onIsolationChange={(isolated) => (sourcePreviewIsolated = isolated)}
    />
</div>

<style lang="scss">
    .lv-review {
        container-type: inline-size;
        height: 100%;
        min-height: 0;
        min-width: 0;
        overflow-y: hidden;
        overflow-x: hidden;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior-y: contain;
        touch-action: pan-y;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        /* 移动端安全区（306）：刘海屏/手势条不遮挡内容 */
        padding: calc(4px + env(safe-area-inset-top, 0)) calc(12px + env(safe-area-inset-right, 0))
            0 calc(12px + env(safe-area-inset-left, 0));
        gap: 0;
        position: relative;
        isolation: isolate;
        z-index: 1;
        max-width: 800px;
        margin: 0 auto;
        width: 100%;

        .lv-review-nonstage-scroll {
            flex: 1 1 auto;
            min-height: 0;
            min-width: 0;
            overflow-y: auto;
            overflow-x: hidden;
            -webkit-overflow-scrolling: touch;
            display: flex;
            flex-direction: column;
            padding-bottom: calc(16px + env(safe-area-inset-bottom, 0px));
        }

        @media (max-width: 680px) {
            /* 顶部留 5px：36px 顶栏按钮的 44px ::after 热区（±4px）不被 overflow-y:hidden 裁切 */
            padding: calc(5px + env(safe-area-inset-top, 0px)) calc(8px + env(safe-area-inset-right, 0px))
                0 calc(8px + env(safe-area-inset-left, 0px));

            .lv-review-stage-top {
                gap: 2px;
                padding-bottom: 0;
            }

            .lv-head {
                gap: 1px;
            }

            .lv-card {
                margin: 4px auto 6px auto !important;
                padding: 10px 12px !important;
                border-radius: var(--lv-r-m) !important;
            }

            :global(.lv-hub) & {
                padding-top: 4px !important;
                padding-bottom: 0 !important;
            }

            :global(.lv-center.lv-ready-wrap),
            :global(.lv-center.lv-done) {
                margin: 0 !important;
            }
        }

        &.lv-keyboard-open,
        :global(.lv-vv-keyboard-open) & {
            padding-top: calc(var(--lv-sp-1) + env(safe-area-inset-top, 0));
            padding-bottom: calc(var(--lv-sp-1) + env(safe-area-inset-bottom, 0));
            gap: var(--lv-sp-1);

            .lv-review-topbar {
                min-height: 34px;
            }
            .lv-card {
                flex: 1 1 auto;
                min-height: 104px;
                padding: var(--lv-sp-3) var(--lv-sp-3);
            }
        }

        @media (max-height: 460px) {
            padding-top: calc(var(--lv-sp-1) + env(safe-area-inset-top, 0));
            padding-bottom: calc(var(--lv-sp-1) + env(safe-area-inset-bottom, 0));
            gap: var(--lv-sp-1);

            .lv-review-topbar {
                min-height: 32px;
            }
            .lv-head {
                gap: var(--lv-sp-1);
            }
            .lv-card {
                flex: 1 1 auto;
                min-height: 96px;
                padding: var(--lv-sp-2) var(--lv-sp-3);
            }
        }

        .lv-center { margin: auto; color: var(--lv-color-text-muted); }
        .lv-error-wrap { width: min(560px, 92vw); }

        /* R57 复习顶栏：独立页签的固定返回路径，评分中与完成屏均可见 */
        .lv-review-topbar {
            display: flex;
            align-items: center;
            gap: var(--lv-sp-2);
            flex: none;
            min-height: 36px;
            max-width: 760px;
            width: 100%;
            margin: 0 auto;

            @media (max-width: 680px) {
                position: relative;
                z-index: 3;
                min-height: 36px;
                height: 36px;
                gap: 4px;
                .lv-review-topbar-back-text {
                    display: none;
                }
                > .b3-button,
                .lv-review-close-btn {
                    position: relative;
                    overflow: visible !important;
                    width: 36px;
                    min-width: 36px;
                    height: 36px;
                    min-height: 36px;
                    padding: 0;
                    justify-content: center;
                    &::after {
                        content: "";
                        position: absolute;
                        left: 50%;
                        top: 50%;
                        width: 44px;
                        height: 44px;
                        transform: translate(-50%, -50%);
                    }
                }
            }
        }
        .lv-review-topbar-crumb {
            color: var(--lv-color-text-muted);
            font-size: var(--lv-type-control-size);
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .lv-review-close-btn {
            margin-left: auto;
            flex: none;
            display: grid;
            place-items: center;
            width: 44px;
            height: 44px;
            min-width: 44px;
            min-height: 44px;
            padding: 0;
            border: 0;
            border-radius: var(--lv-r-circle);
            background: transparent;
            color: var(--lv-color-text-muted);
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            transition: background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);

            &:hover {
                background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
                color: var(--lv-color-text);
            }
            &:active {
                transform: scale(0.94);
            }
            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        /* 100vh 三段式弹性布局规范（对标 Anki/Quizlet/Mochi 标准） */
        .lv-review-stage {
            display: flex;
            flex-direction: column;
            flex: 1 1 auto;
            min-height: 0;
            width: 100%;
            height: 100%;
            position: relative;
            box-sizing: border-box;
        }

        .lv-review-stage-top {
            flex: 0 0 auto;
            width: 100%;
            max-width: 760px;
            margin: 0 auto;
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding-bottom: 2px;
        }

        .lv-review-stage-center {
            flex: 1 1 auto;
            min-height: 0;
            width: 100%;
            overflow-y: auto;
            overflow-x: hidden;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior-y: contain;
            touch-action: pan-y;
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
            padding: 2px 0 6px 0;

            .lv-card {
                /* 人体工学黄金视线法则：卡片距顶部工具栏保持舒适紧凑的 6~16px 呼吸间距，不再因远距离拉扯视线 */
                margin: clamp(6px, 1.5vh, 16px) auto 0 auto;
            }

            .lv-review-stage-bottom {
                flex: 0 0 auto;
                width: 100%;
                max-width: 760px;
                margin: 8px auto 0 auto;
                position: sticky;
                bottom: var(--lv-keyboard-inset, 0px);
                z-index: 4;
                background: color-mix(in srgb, var(--lv-bg-page, var(--b3-theme-background)) 92%, transparent);
                backdrop-filter: blur(10px);
                -webkit-backdrop-filter: blur(10px);
                padding-top: 6px;
                padding-bottom: max(6px, env(safe-area-inset-bottom, 0px));
            }
            @container (max-width: 440px) {
                /* 内容区按实测底栏高度 + 宿主状态栏预留滚动留白：卡面可滚动，底栏绝不覆盖卡面/元信息 */
                padding-bottom: calc(var(--lv-review-dock-h, 78px) + var(--lv-host-statusbar-h, 0px) + 16px + env(safe-area-inset-bottom, 0px));
                /* 移动端宿主底栏（执行历史/字数状态栏）是覆盖层，评分栏必须整体上移，不能只靠 padding 内缩。 */
                --lv-host-statusbar-h: 28px;
                .lv-card {
                    /* 窄屏禁止卡片作为 flex 子项被压缩：卡面完整撑开、由 .lv-review-stage-center 滚动，消除中间行半裁切；50vh 封顶 430px（844 视口 50%=422 >420，430 既不破 50% 目标又防 1080p 窄分屏撑大空白） */
                    flex: 0 0 auto;
                    min-height: max(140px, min(50vh, 430px));
                    &::after {
                        /* 卡面已由 stage 统一滚动，窄屏不再叠加底部渐变以免糊住短卡最后一行 */
                        display: none;
                    }
                }
                .lv-review-stage-bottom {
                    position: fixed;
                    left: 8px;
                    right: 8px;
                    width: auto;
                    margin: 0 auto;
                    bottom: calc(var(--lv-keyboard-inset, 0px) + var(--lv-host-statusbar-h, 0px) + 6px);
                    padding: 6px 8px calc(6px + env(safe-area-inset-bottom, 0px));
                    border-radius: var(--lv-r-card, 14px);
                    border: 1px solid var(--lv-border, color-mix(in srgb, var(--lv-color-text) 10%, transparent));
                    box-shadow: var(--lv-shadow-2, 0 8px 24px rgba(15, 23, 42, 0.14));
                }
            }
            @media (max-width: 680px) {
                .lv-review-stage-bottom {
                    border-top: 1px solid var(--lv-border-subtle, color-mix(in srgb, var(--lv-color-text) 8%, transparent));
                    box-shadow: 0 -4px 16px rgba(15, 23, 42, 0.08);
                }
            }
        }

        /* 软键盘/短屏规则必须在窄容器 50vh 保底之后并匹配优先级，避免键盘弹出仍强撑 422px */
        &.lv-keyboard-open .lv-review-stage-center .lv-card,
        :global(.lv-vv-keyboard-open) & .lv-review-stage-center .lv-card {
            flex: 1 1 auto;
            min-height: 104px;
        }
        @media (max-height: 460px) {
            .lv-review-stage-center .lv-card {
                flex: 1 1 auto;
                min-height: 96px;
            }
        }

        .lv-head {
            /* 行距收敛，紧凑精致 */
            display: flex; flex-direction: column; gap: 2px;
            max-width: 760px; margin: 0 auto; width: 100%;
        }

        .lv-card {
            flex: 0 1 auto;
            box-sizing: border-box;
            position: relative;
            overflow-x: auto;
            overflow-y: visible;
            background: var(--lv-color-surface);
            border: 1px solid var(--lv-border-subtle, color-mix(in srgb, var(--lv-color-text) 8%, transparent));
            border-radius: var(--lv-r-card, 16px);
            box-shadow: 0 2px 4px rgba(15, 23, 42, 0.03), 0 10px 24px -4px rgba(15, 23, 42, 0.08), var(--lv-inset-shine, inset 0 1px 0 rgba(255, 255, 255, 0.85));
            padding: clamp(14px, 1.8vh, 20px) clamp(16px, 2.2vw, 24px);
            min-height: 100px;
            transition: box-shadow var(--lv-dur-2) var(--lv-ease), transform var(--lv-dur-2) var(--lv-ease), border-color var(--lv-dur-2) var(--lv-ease);

            &:hover {
                box-shadow: 0 4px 8px rgba(15, 23, 42, 0.05), 0 18px 38px -4px rgba(15, 23, 42, 0.12), var(--lv-inset-shine, inset 0 1px 0 rgba(255, 255, 255, 0.9));
            }

            // 超长卡面底部柔和滚动指示羽化（防突兀截断；克制渐变高度/透明度，不糊住短卡最后一行）
            &::after {
                content: "";
                position: sticky;
                bottom: 0;
                left: 0;
                right: 0;
                height: 10px;
                background: linear-gradient(to bottom, transparent, var(--lv-color-surface));
                pointer-events: none;
                margin-top: -10px;
                display: block;
                border-bottom-left-radius: var(--lv-r-card, 18px);
                border-bottom-right-radius: var(--lv-r-card, 18px);
                opacity: 0.35;
            }

            &.lv-anim-glow {
                border-color: color-mix(in srgb, var(--lv-color-brand) 55%, var(--lv-border));
                box-shadow: 0 0 0 1px color-mix(in srgb, var(--lv-color-brand) 25%, transparent), 0 14px 34px -4px color-mix(in srgb, var(--lv-color-brand) 16%, transparent);
            }
        }

        .lv-leech-warning-banner {
            display: flex;
            align-items: center;
            gap: var(--lv-sp-2);
            padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 4);
            margin-bottom: var(--lv-sp-3);
            border-radius: var(--lv-r-m);
            background: color-mix(in srgb, var(--lv-color-danger) 10%, var(--lv-color-surface));
            border: 1px solid color-mix(in srgb, var(--lv-color-danger) 30%, transparent);
            color: var(--lv-color-danger);
            font-size: var(--lv-type-meta-size);
            line-height: var(--lv-lh-meta);
            box-shadow: var(--lv-shadow-1);
            user-select: none;
            -webkit-user-select: none;

            .lv-leech-icon {
                display: inline-flex;
                align-items: center;
                flex-shrink: 0;
            }
            .lv-leech-text {
                font-variant-numeric: tabular-nums;
                strong {
                    font-weight: var(--lv-fw-heading);
                }
            }
        }

        :global(.lv-step-revealed) {
            background: color-mix(in srgb, var(--lv-color-brand) 14%, transparent) !important;
            color: var(--lv-color-text) !important;
            border-bottom: 2px solid var(--lv-color-brand) !important;
            border-radius: var(--lv-r-track);
            padding: 0 calc(var(--lv-space-unit) * 2);
            box-shadow: 0 2px 8px color-mix(in srgb, var(--lv-color-brand) 20%, transparent);
            animation: lv-pulse-glow 0.3s var(--lv-ease);
        }

        /* CF-10 透视状态标识 */
        .lv-peeking-banner {
            display: inline-flex;
            align-items: center;
            gap: var(--lv-sp-2);
            padding: 4px 12px;
            margin: var(--lv-sp-2) auto 0;
            border-radius: var(--b3-border-radius);
            background: color-mix(in srgb, var(--b3-theme-primary) 12%, transparent);
            border: 1px dashed var(--b3-theme-primary);
            color: var(--b3-theme-primary);
            font-size: var(--lv-type-small-size);
            animation: lv-fade-in 0.2s ease-out;
        }

        /* CF-03 答题计时挂起提示 */
        .lv-stopwatch-suspended-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 2px 10px;
            margin: 0 auto;
            border-radius: var(--b3-border-radius);
            background: var(--b3-theme-surface-lighter);
            color: var(--b3-theme-on-surface-light);
            font-size: var(--lv-type-smaller-size);
            border: 1px solid var(--b3-border-color);
        }

        /* CF-11 目标达成即时彩带与粒子微动效 */
        .lv-target-celebration {
            position: relative;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: var(--lv-sp-2) var(--lv-sp-4);
            margin: var(--lv-sp-2) auto;
            border-radius: var(--b3-border-radius);
            background: linear-gradient(135deg, color-mix(in srgb, var(--b3-theme-primary) 15%, transparent), color-mix(in srgb, var(--lv-color-warning) 15%, transparent));
            border: 1px solid color-mix(in srgb, var(--b3-theme-primary) 40%, transparent);
            box-shadow: 0 4px 14px color-mix(in srgb, var(--b3-theme-primary) 20%, transparent);
            overflow: hidden;
            z-index: 10;
        }

        .lv-celebration-content {
            display: flex;
            align-items: center;
            gap: var(--lv-sp-2);
            font-weight: 600;
            font-size: var(--lv-type-control-size);
            color: var(--b3-theme-on-background);
            z-index: 2;
        }

        .lv-celebration-particles {
            position: absolute;
            inset: 0;
            pointer-events: none;
            overflow: hidden;

            .lv-particle {
                position: absolute;
                width: 6px;
                height: 6px;
                border-radius: 50%;
                opacity: 0.85;
                animation: lv-confetti-float 2.8s ease-out infinite;

                &:nth-child(3n) { background: var(--lv-color-data); }
                &:nth-child(3n + 1) { background: var(--lv-color-success); }
                &:nth-child(3n + 2) { background: var(--lv-color-warning); }

                &:nth-child(1) { left: 10%; animation-delay: 0.1s; }
                &:nth-child(2) { left: 20%; animation-delay: 0.4s; }
                &:nth-child(3) { left: 30%; animation-delay: 0.2s; }
                &:nth-child(4) { left: 40%; animation-delay: 0.6s; }
                &:nth-child(5) { left: 50%; animation-delay: 0.3s; }
                &:nth-child(6) { left: 60%; animation-delay: 0.5s; }
                &:nth-child(7) { left: 70%; animation-delay: 0.15s; }
                &:nth-child(8) { left: 80%; animation-delay: 0.45s; }
                &:nth-child(9) { left: 90%; animation-delay: 0.25s; }
                &:nth-child(10) { left: 15%; animation-delay: 0.7s; }
                &:nth-child(11) { left: 55%; animation-delay: 0.35s; }
                &:nth-child(12) { left: 85%; animation-delay: 0.55s; }
            }
        }

        @keyframes lv-confetti-float {
            0% { transform: translateY(20px) scale(0.6); opacity: 0; }
            30% { opacity: 0.9; }
            100% { transform: translateY(-40px) scale(1.1); opacity: 0; }
        }

        /* 复习卡底部克制记忆状态微条 */
        .lv-memory-strip {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: center;
            gap: var(--lv-sp-1);
            margin-top: var(--lv-sp-3);
            padding: var(--lv-sp-1) var(--lv-sp-3);
            border-radius: var(--lv-r-pill);
            background: color-mix(in srgb, var(--lv-color-canvas) 75%, transparent);
            border: 1px solid color-mix(in srgb, var(--lv-border) 65%, transparent);
            color: var(--lv-color-text-muted);
            font-size: var(--lv-type-meta-size);
            line-height: var(--lv-lh-meta);
            font-variant-numeric: tabular-nums;
            user-select: none;
            -webkit-user-select: none;
        }
        .lv-memory-dot {
            width: 6px;
            height: 6px;
            border-radius: var(--lv-r-circle);
            flex-shrink: 0;
            background: var(--lv-color-data);
        }
        .lv-memory-dot--low { background: var(--lv-color-success); }
        .lv-memory-dot--medium { background: var(--lv-color-warning); }
        .lv-memory-dot--high { background: var(--lv-color-danger); }
        .lv-memory-dot--new { background: var(--lv-color-brand); }
        .lv-memory-sep { opacity: 0.45; }
        :global(.lv-v2-face-sep) {
            border: 0;
            border-top: 1px dashed var(--lv-border);
            margin: var(--lv-sp-3) 0;
        }
        :global(.lv-v2-step-placeholder) {
            margin-top: var(--lv-sp-2);
            padding: var(--lv-sp-2) var(--lv-sp-3);
            border-radius: var(--lv-r-m);
            border: 1px dashed var(--lv-primary-border);
            background: var(--lv-primary-soft);
            color: var(--lv-color-brand);
            font-size: var(--lv-type-control-size);
            text-align: center;
        }

        @media (prefers-reduced-motion: reduce) {
            .lv-particle {
                display: none !important;
            }
            .lv-target-celebration {
                animation: none !important;
            }
        }
    }
/* WO-05：演示私密模式（投屏/录屏）——只做展示层遮蔽，不改任何卡片/来源数据 */
    .lv-privacy-badge {
        position: absolute;
        top: 8px;
        right: 12px;
        z-index: 4;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: var(--lv-type-meta-size);
        line-height: 18px;
        color: var(--b3-theme-on-surface);
        background: var(--b3-theme-surface-light);
        border: 1px solid var(--b3-border-color);
        pointer-events: none;
    }

    /* 卡面图片/视频/画布在私密模式下整体模糊：只遮挡展示，不动 DOM 内容与数据 */
    .lv-review.lv-privacy-mask-images :global(img),
    .lv-review.lv-privacy-mask-images :global(video),
    .lv-review.lv-privacy-mask-images :global(canvas) {
        filter: blur(14px) saturate(0.6);
        transition: filter 0.15s ease;
    }
    .lv-unknown-receipt-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        width: 100%;
        box-sizing: border-box;
        margin-bottom: var(--lv-sp-2);
        padding: 8px 12px;
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 35%, var(--lv-border));
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-warning) 8%, var(--lv-color-surface));
        color: var(--lv-color-text);
        font-size: var(--lv-type-control-size);
        flex-wrap: wrap;
    }
</style>
