/**
 * W5-B2 路径 C 二轮（cards notice-kit 去重）：主包启动时把内联的 lv-notice-kit 共享给 chunks/libs.js。
 *
 * 背景：cards 主包 index.js 与 UI 共享库 chunks/libs.js 各自内联一份完整 lv-notice-kit
 * （主包 ~61KB gzip、libs ~59KB gzip）。chunks/libs.js 由主包 chunk-loader 在插件启动后懒加载，
 * 恒晚于主包求值；因此主包把库内已被 libs 图消费的导出处成一份注册表，写入 canonical
 * sharedSlots（Symbol.for("xiaolv.runtime.v2").sharedSlots）槽位
 * `plugin.siyuan-lv-cards.notice-kit`；libs 构建期用虚拟代理模块读取同一槽位。
 *
 * 约束：只共享 libs 图（chunks/libs.ts、libs/notice.ts、libs/dialog.ts、libs/focus-trap.ts）
 * 实际引用的值导出，保持主包 tree-shaking 面不变；不新增任何 window 字符串全局键 / __LV_*__ 全局。
 */
import { writeSharedSlot } from "./core/lv-shared-slots";
import {
    CARDS_AI_ROUTER_SHARED_SLOT,
    CARDS_BRIDGE_SHARED_SLOT,
    CARDS_NOTICE_KIT_SHARED_SLOT,
} from "./notice-kit-shared-slot";
import {
    LV_AI_ROUTER_STORAGE_KEY,
    describeAiRoute,
    getSharedAiRouter,
    loadAiRouterConfig,
    resolveSiyuanAiConfig,
} from "./lv-ai-router";
import {
    createBridgeCallerProofSession,
    findMatchingCheckinItemId,
    getBridgeSafely,
    getCommonSnippetsSafely,
    logCheckinEventOutcome,
    openExamModuleSafely,
} from "./ecosystem-bridge-kit";
import {
    LvAiPolicyBlockedError,
    assertLvAiChannelAllowed,
    createLvAiProgressTracker,
    ensureLvAiThinkingReady,
    isBlockOrProtyleReadOnly,
    isNativeDockVisible,
    lvActivity,
    lvAi,
    lvAutomation,
    lvBackup,
    lvBlockAssistant,
    lvEcosystem,
    lvLaunchpad,
    lvNotify,
    lvOmnisearch,
    lvSnapshotVault,
    lvSurfaceStack,
    lvTicker,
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
} from "./lv-notice-kit";

const registry = {
    LvAiPolicyBlockedError,
    assertLvAiChannelAllowed,
    createLvAiProgressTracker,
    ensureLvAiThinkingReady,
    isBlockOrProtyleReadOnly,
    isNativeDockVisible,
    lvActivity,
    lvAi,
    lvAutomation,
    lvBackup,
    lvBlockAssistant,
    lvEcosystem,
    lvLaunchpad,
    lvNotify,
    lvOmnisearch,
    lvSnapshotVault,
    lvSurfaceStack,
    lvTicker,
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

const aiRouterRegistry = {
    LV_AI_ROUTER_STORAGE_KEY,
    describeAiRoute,
    getSharedAiRouter,
    loadAiRouterConfig,
    resolveSiyuanAiConfig,
};

const bridgeRegistry = {
    createBridgeCallerProofSession,
    findMatchingCheckinItemId,
    getBridgeSafely,
    getCommonSnippetsSafely,
    logCheckinEventOutcome,
    openExamModuleSafely,
};

const host = (typeof globalThis !== "undefined" ? globalThis : window) as unknown as Record<string | symbol, unknown>;
// W5-B2 路径 C 三轮：libs.js 还需 lv-ai-router 与 ecosystem-bridge-kit，同样从主包单份共享
// （lv-secret-host 作为 lv-ai-router 依赖随主包 router 一起提供，libs 不再打包任何一份）。
for (const [slot, value] of [
    [CARDS_NOTICE_KIT_SHARED_SLOT, registry],
    [CARDS_AI_ROUTER_SHARED_SLOT, aiRouterRegistry],
    [CARDS_BRIDGE_SHARED_SLOT, bridgeRegistry],
] as const) {
    try {
        writeSharedSlot(host, slot, value, { ownerId: "siyuan-lv-cards", version: 1 });
    } catch (err) {
        /* 共享槽写入失败不阻塞主包启动；libs 代理会按缺失降级 */
        console.warn(`[siyuan-lv-cards] shared slot write failed: ${slot}`, err);
    }
}
