/**
 * 插件生命周期注销中枢配置（Disposer Setup）
 */

import { installLvAiGateRuntime } from "@/libs/lv-ai-gate";
import { installLvAiRouterRuntime } from "@/libs/lv-ai-router";
import { installLvUiPrefsRuntime } from "@/libs/lv-ui-prefs";
import { installLvNoticeRuntime } from "@/libs/lv-notice-kit";

export function setupLifecycleDisposers(plugin: any): void {
    // KIT-10/11：共享 kit 显式 owner 安装（随 disposerRegistry 统一释放）
    plugin.disposerRegistry.register(installLvAiGateRuntime("siyuan-lv-cards"));
    plugin.disposerRegistry.register(installLvAiRouterRuntime("siyuan-lv-cards"));
    plugin.disposerRegistry.register(installLvUiPrefsRuntime("siyuan-lv-cards"));
    plugin.disposerRegistry.register(installLvNoticeRuntime("siyuan-lv-cards"));
    plugin.disposerRegistry.register(() => {
        const p = plugin.paletteState;
        plugin.paletteState = undefined;
        p?.close?.();
    });
    plugin.disposerRegistry.register(() => plugin.mobileDialogController.closeAll());
    plugin.disposerRegistry.register(() => {
        plugin.topbarController?.destroy();
        plugin.topbarController = null;
        if (plugin.sandboxTopbarElement) {
            try { plugin.removeTopBar("topbar-lv-cards-sandbox-clear"); } catch { /* ignore */ }
            plugin.sandboxTopbarElement = null;
        }
    });
    plugin.disposerRegistry.register(() => {
        if (plugin.docSyncTimer) { clearTimeout(plugin.docSyncTimer); plugin.docSyncTimer = null; }
        if (plugin.onboardingTimer) { clearTimeout(plugin.onboardingTimer); plugin.onboardingTimer = null; }
        if (plugin.reloadTimer) { clearTimeout(plugin.reloadTimer); plugin.reloadTimer = null; }
        if (plugin.badgeTimer) { clearInterval(plugin.badgeTimer); plugin.badgeTimer = null; }
        if (plugin.badgeTimerUnsub) { plugin.badgeTimerUnsub(); plugin.badgeTimerUnsub = null; }
    });
    plugin.disposerRegistry.register(() => plugin.storageCoordinator?.cancelTier2Schedule());
    plugin.disposerRegistry.register(() => plugin.sessionService?.disposeShardCompaction?.());
    plugin.disposerRegistry.register(() => {
        if (typeof document !== "undefined") document.body.removeAttribute("data-lv-card-badge");
    });
    plugin.disposerRegistry.register(() => plugin.unbindExamPlansSync());
}
