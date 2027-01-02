/**
 * T-P1-09：30 秒可逆体验沙盒的插件流程编排（位于 hub 懒加载块，避免放大主包）。
 * 只负责调用沙盒服务、同步顶栏入口与提示；不触碰真实卡库。
 */
import { invalidateDueCache } from "@/api/due-shared";
import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { LV_EVENTS, storesChangedEvent } from "@/libs/events";

export async function runEnterSandbox(plugin: any, loadHubServices: () => Promise<any>): Promise<boolean> {
    try {
        const nb = await plugin.targetNotebook();
        if (!nb) return false;
        const encryptedReason = await plugin.checkEncryptedNotebook(nb.id);
        if (!encryptedReason?.ok) {
            plugin.showNotice(plugin.encryptedNotebookBlockedText(encryptedReason), 3400, "error");
            return false;
        }
        const svc: any = await loadHubServices();
        const res = await svc.createSandboxWorkspace(nb.id, plugin.i18n, plugin.flashcardV2?.state ?? null);
        plugin.syncSandboxTopbar();
        invalidateDueCache();
        const msg = res?.alreadyExisted
            ? String(plugin.i18n.sandboxExists ?? "体验沙盒已就绪")
            : String(plugin.i18n.sandboxEntered ?? "已进入 30 秒体验沙盒");
        plugin.showNotice(msg, 2500, "info");
        try { (plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent()); } catch { /* ignore */ }
        return true;
    } catch (e) {
        plugin.showNotice(sanitizeLvUserError(e), 3000, "error");
        return false;
    }
}

export async function runClearSandbox(plugin: any, loadHubServices: () => Promise<any>): Promise<boolean> {
    try {
        const svc: any = await loadHubServices();
        const res = await svc.clearSandboxWorkspace(plugin.flashcardV2?.state ?? null);
        plugin.syncSandboxTopbar();
        invalidateDueCache();
        if (res?.cleared === false) {
            plugin.showNotice(String(plugin.i18n.sandboxClearFailed ?? "清空体验沙盒失败，请重试"), 3200, "error");
            return false;
        }
        plugin.showNotice(String(plugin.i18n.sandboxCleared ?? "体验沙盒已彻底清空"), 2500, "info");
        try { (plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent()); } catch { /* ignore */ }
        return true;
    } catch (e) {
        plugin.showNotice(sanitizeLvUserError(e), 3000, "error");
        return false;
    }
}
