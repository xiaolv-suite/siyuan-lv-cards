/**
 * 页签与工作台路由开启器（Tab Openers）
 * 统管桌面端多页签防重入复用激活、单实例工作面切换与移动端全屏弹窗分流。
 */

import { TAB_DASHBOARD, TAB_REVIEW } from "@/bootstrap/tab-registrars";

export function openPluginTab(plugin: any, type: string, data?: Record<string, unknown>): void {
    const isDashboard = type === TAB_DASHBOARD || type === "dashboard";
    const isReview = type === TAB_REVIEW || type === "review";
    const canonicalType = isDashboard ? TAB_DASHBOARD : (isReview ? TAB_REVIEW : type);

    if (plugin.isMobileHost()) {
        if (isDashboard) {
            void plugin.openHubMobileDialog(data);
            return;
        }
        if (isReview) {
            void plugin.openReviewMobileDialog(data);
            return;
        }
    }

    const openedTabs = plugin.hostBridge.getAllTabs();
    const existing = openedTabs.find((t: any) =>
        t?.tab?.id === `${plugin.name}${canonicalType}` ||
        t?.model?.type === `${plugin.name}${canonicalType}` ||
        t?.id === `${plugin.name}${canonicalType}`
    );
    if (existing) {
        existing.headElement?.click?.();
        if (isDashboard) {
            const targetTab = (typeof data?.tab === "string" && data.tab) ? data.tab : "overview";
            existing.panelElement
                ?.querySelector(".lv-hub")
                ?.dispatchEvent(new CustomEvent("lv-switch-tab", { detail: { tab: targetTab, focusBlockID: data?.focusBlockID } }));
        } else if (isReview) {
            const reviewEl = existing.panelElement?.querySelector(".lv-review");
            if (reviewEl) {
                const detailPayload = { ...(data ?? {}), cram: Boolean(data?.cram) };
                reviewEl.dispatchEvent(new CustomEvent("lv-switch-scope", { detail: detailPayload }));
                reviewEl.dispatchEvent(new CustomEvent("lv-switch-review", { detail: detailPayload }));
            }
        }
        return;
    }
    void plugin.hostBridge.openTab({
        app: plugin.app,
        custom: {
            id: `${plugin.name}${canonicalType}`,
            icon: "iconLvCards",
            title: isReview ? (plugin.i18n?.menuReview ?? "复习") : (plugin.i18n?.menuDashboard ?? "闪卡中心"),
            data,
        },
    });
}
