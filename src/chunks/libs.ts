/**
 * 共享 kit chunk（OPT-05 / OPT-13）：把 3 个 UI chunk 重复内联的小驴底座抽成一份，
 * 由 chunk-loader 在 hub/review/dialogs 之前加载，经 window.__lvLibs 暴露给各 chunk。
 *
 * 只放「无 UI 组件、被多 chunk 复用」的底座模块；Svelte 仍由各 UI chunk 自带，
 * 避免跨 chunk 引用 svelte 内部状态造成双实例 split-brain。
 *
 * W5-B2 路径 C：按各 UI chunk 的真实具名导入裁剪注册表暴露面，避免 `import * as`
 * 把 lv-notice-kit / lv-ai-router / ecosystem-bridge-kit 的未使用导出全部拉进 libs 分包；
 * 12 个 __lvLibs 顶层键保持齐全（跨插件隔离契约），消费方仍按原命名空间属性访问。
 */
import {
    LvAiPolicyBlockedError,
    assertLvAiChannelAllowed,
    createLvAiProgressTracker,
    ensureLvAiThinkingReady,
    isBlockOrProtyleReadOnly,
    isNativeDockVisible,
    lvAi,
    lvBlockAssistant,
    lvSurfaceStack,
    mountLvAiThinkingCard,
    openBlockById,
    queryBlockElementById,
    resolveLvAiDestinationLabel,
    safeDocTitleFromHPath,
    safeNodeContains,
    sanitizeLvUserError,
    showDocTreeNativeMenu,
    toggleNativeDock,
    withDocLock,
} from "@/libs/lv-notice-kit";
import {
    LV_AI_ROUTER_STORAGE_KEY,
    describeAiRoute,
    getSharedAiRouter,
    loadAiRouterConfig,
    resolveSiyuanAiConfig,
} from "@/libs/lv-ai-router";
import * as lvEncryptedNotebook from "@/libs/lv-encrypted-notebook";
import {
    createBridgeCallerProofSession,
    findMatchingCheckinItemId,
    getBridgeSafely,
    getCommonSnippetsSafely,
    logCheckinEventOutcome,
    openExamModuleSafely,
} from "@/libs/ecosystem-bridge-kit";
import {
    lvActivity,
    lvEcosystem,
    lvLaunchpad,
    lvNotify,
    lvSnapshotVault,
    notifyBatchCardCreation,
    notifyInline,
    showMessage,
} from "@/libs/notice";
import {
    bindMobileVisualViewport,
    confirmDialog,
    confirmDialogBool,
    setDialogMounter,
    simpleDialog,
    svelteDialog,
} from "@/libs/dialog";
import {
    nextSurfacePriority,
    restoreFocusAfterClose,
    trapFocus,
} from "@/libs/focus-trap";
import {
    MARK_SELECTOR,
    V2_ACCEPTED_ANSWERS_ATTR,
    analyzeFaceRichness,
    buildCreationMaskPreview,
    buildHeadingCardDomHtml,
    deriveFaceHints,
    extractExpectedCardAnswer,
    extractMarkTexts,
    extractV2AcceptedAnswers,
    formatMarkdownToSafeHtml,
    hasSvgOrCanvasDrawing,
    isAttrQaCard,
    isCardFaceReady,
    isHeadingCardHtml,
    isReversedRecallAllowed,
    isSuperBlockHtml,
    maskMarkedAnswersForQuestion,
    parseCardAttrsMetadata,
    renderAttrQaAnswerFace,
    renderAttrQaQuestionFace,
    renderSuperBlockAnswerFace,
    renderUnifiedCardFace,
    resolveAttrQaSubtype,
    resolveFaceHintLabel,
    resolveRealExpectedAnswer,
    resolveReviewFaceKind,
    sanitizeBlockBodyHtmlForFace,
    sanitizeReviewCardDomHtml,
    scopeCustomCardCss,
} from "@/core/card-face";

type LibsRegistry = Record<string, unknown>;
const w = (typeof window !== "undefined" ? window : globalThis) as unknown as { __lvLibs?: LibsRegistry; __lvChunks?: Record<string, unknown> };
const g = globalThis as unknown as { __lvLibs?: LibsRegistry };

const lvNoticeKit = {
    LvAiPolicyBlockedError,
    assertLvAiChannelAllowed,
    createLvAiProgressTracker,
    ensureLvAiThinkingReady,
    isBlockOrProtyleReadOnly,
    isNativeDockVisible,
    lvAi,
    lvBlockAssistant,
    lvSurfaceStack,
    mountLvAiThinkingCard,
    openBlockById,
    queryBlockElementById,
    resolveLvAiDestinationLabel,
    safeDocTitleFromHPath,
    safeNodeContains,
    sanitizeLvUserError,
    showDocTreeNativeMenu,
    toggleNativeDock,
    withDocLock,
};
const lvAiRouter = {
    LV_AI_ROUTER_STORAGE_KEY,
    describeAiRoute,
    getSharedAiRouter,
    loadAiRouterConfig,
    resolveSiyuanAiConfig,
};
const ecosystemBridgeKit = {
    createBridgeCallerProofSession,
    findMatchingCheckinItemId,
    getBridgeSafely,
    getCommonSnippetsSafely,
    logCheckinEventOutcome,
    openExamModuleSafely,
};
const notice = {
    lvActivity,
    lvBlockAssistant,
    lvEcosystem,
    lvLaunchpad,
    lvNotify,
    lvSnapshotVault,
    lvSurfaceStack,
    notifyBatchCardCreation,
    notifyInline,
    showMessage,
};
const dialog = {
    bindMobileVisualViewport,
    confirmDialog,
    confirmDialogBool,
    setDialogMounter,
    simpleDialog,
    svelteDialog,
};
const focusTrap = {
    nextSurfacePriority,
    restoreFocusAfterClose,
    trapFocus,
};
const cardFace = {
    MARK_SELECTOR,
    V2_ACCEPTED_ANSWERS_ATTR,
    analyzeFaceRichness,
    buildCreationMaskPreview,
    buildHeadingCardDomHtml,
    deriveFaceHints,
    extractExpectedCardAnswer,
    extractMarkTexts,
    extractV2AcceptedAnswers,
    formatMarkdownToSafeHtml,
    hasSvgOrCanvasDrawing,
    isAttrQaCard,
    isCardFaceReady,
    isHeadingCardHtml,
    isReversedRecallAllowed,
    isSuperBlockHtml,
    maskMarkedAnswersForQuestion,
    parseCardAttrsMetadata,
    renderAttrQaAnswerFace,
    renderAttrQaQuestionFace,
    renderSuperBlockAnswerFace,
    renderUnifiedCardFace,
    resolveAttrQaSubtype,
    resolveFaceHintLabel,
    resolveRealExpectedAnswer,
    resolveReviewFaceKind,
    sanitizeBlockBodyHtmlForFace,
    sanitizeReviewCardDomHtml,
    scopeCustomCardCss,
};

// 未被任何 UI chunk 直接消费的旧共享键保留空壳，维持 12 键跨插件契约且不拉入死代码。
const lvAiGate = {};
const lvFocusTrap = {};
const lvTheme = {};
const lvUiPrefs = {};

const registry: LibsRegistry = {
    lvNoticeKit,
    lvAiRouter,
    lvAiGate,
    lvEncryptedNotebook,
    lvFocusTrap,
    lvTheme,
    lvUiPrefs,
    ecosystemBridgeKit,
    notice,
    dialog,
    focusTrap,
    cardFace,
};

// 按键合并，禁止整表覆盖（与 __lvChunks 同约定）。
const merged: LibsRegistry = { ...(w.__lvLibs ?? g.__lvLibs ?? {}), ...registry };
w.__lvLibs = merged;
g.__lvLibs = merged;
w.__lvChunks ??= {};
w.__lvChunks["siyuan-lv-cards:libs"] = { shared: Object.keys(registry) };