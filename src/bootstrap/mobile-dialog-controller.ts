/**
 * 移动端全屏弹窗控制器（MobileDialogController）
 *
 * 负责手机端（390×844 视口与安全区）全屏宿主弹窗的加载、挂载、双向流转与销毁：
 * 1. 闪卡中心移动全屏宿主（MobileHubDialog），与桌面端 TAB_DASHBOARD 100% 行为等价；
 * 2. 复习工作台移动全屏宿主（MobileReviewDialog），打通 TAB_REVIEW 移动端路由；
 * 3. 严格单例去重：已打开时复用并派发视图切换事件（lv-switch-tab / lv-switch-scope），杜绝堆叠孤儿 DOM。
 */

import { lvLog } from "@/libs/log";
import { simpleDialog, bindMobileVisualViewport } from "@/libs/dialog";
import {
    buildHubMountProps,
    buildReviewMountProps,
    type TabDeps,
} from "./tab-registrars";

export interface MobileDialogRecord {
    close: () => void;
    element: HTMLElement;
}

export interface MobileDialogControllerOptions {
    plugin: any;
    getDeps: () => TabDeps;
    getI18n: () => Record<string, any>;
    ensureTier2Loaded: () => Promise<void>;
    reportDialogOpenFailure: (title: string, err: unknown) => void;
}

export class MobileDialogController {
    private readonly options: MobileDialogControllerOptions;

    private _hubDialog: MobileDialogRecord | null = null;
    private _reviewDialog: MobileDialogRecord | null = null;

    constructor(options: MobileDialogControllerOptions) {
        this.options = options;
    }

    public get hubDialog(): MobileDialogRecord | null {
        return this._hubDialog;
    }

    public get reviewDialog(): MobileDialogRecord | null {
        return this._reviewDialog;
    }

    public isHubOpen(): boolean {
        return Boolean(this._hubDialog);
    }

    public isReviewOpen(): boolean {
        return Boolean(this._reviewDialog);
    }

    public closeHub(): void {
        if (this._hubDialog) {
            try {
                this._hubDialog.close();
            } catch {
                /* 已销毁 */
            }
            this._hubDialog = null;
        }
    }

    public closeReview(): void {
        if (this._reviewDialog) {
            try {
                this._reviewDialog.close();
            } catch {
                /* 已销毁 */
            }
            this._reviewDialog = null;
        }
    }

    public closeAll(): void {
        this.closeReview();
        this.closeHub();
    }

    public async openHubMobileDialog(tab?: string | Record<string, unknown>): Promise<void> {
        const data = typeof tab === "string" ? { tab } : tab;
        return this.openHub(data);
    }

    public async openReviewMobileDialog(data?: Record<string, unknown>): Promise<void> {
        return this.openReview(data);
    }

    public async openHub(data?: Record<string, unknown>): Promise<void> {
        void this.options.ensureTier2Loaded().catch((err) => {
            lvLog(
                "warn",
                `[storage] ensureTier2Loaded on openHubMobileDialog failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        });

        this.closeReview();

        if (this._hubDialog) {
            // 单例去重：仅切换子页（与桌面页签 lv-switch-tab 契约一致）
            if (data?.tab) {
                this._hubDialog.element
                    .querySelector(".lv-hub")
                    ?.dispatchEvent(
                        new CustomEvent("lv-switch-tab", {
                            detail: { tab: String(data.tab), focusBlockID: data?.focusBlockID },
                        }),
                    );
            }
            return;
        }

        this._hubDialog = null;
        const deps = this.options.getDeps();
        const i18n = this.options.getI18n();

        try {
            const mnt = await deps.loadHubMount();
            const container = document.createElement("div");
            container.className = "lv-cards-root lv-hub-mobile-host";
            container.setAttribute("data-prevent-swipe", "true");

            let unbindVv: (() => void) | null = null;
            const handle = mnt(
                container,
                buildHubMountProps(this.options.plugin, deps, data, {
                    onCloseMobile: () => {
                        this.closeHub();
                    },
                }),
            );

            const { dialog, close } = simpleDialog({
                title: i18n.menuDashboard ?? "闪卡中心",
                ele: container,
                width: "100vw",
                height: "100dvh",
                callback: () => {
                    unbindVv?.();
                    unbindVv = null;
                    this._hubDialog = null;
                    handle.destroy();
                },
            });

            dialog.element.classList.add("lv-hub-mobile-dialog");
            dialog.element.setAttribute("data-prevent-swipe", "true");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-hub-mobile-dialog");
            dialog.element.querySelector(".b3-dialog")?.setAttribute("data-prevent-swipe", "true");
            unbindVv = bindMobileVisualViewport(dialog.element);

            this._hubDialog = { close, element: dialog.element };
        } catch (e) {
            this._hubDialog = null;
            this.options.reportDialogOpenFailure(i18n.menuDashboard ?? "闪卡中心", e);
        }
    }

    public async openReview(data?: Record<string, unknown>): Promise<void> {
        if (this._reviewDialog) {
            const reviewEl = this._reviewDialog.element.querySelector(".lv-review");
            if (reviewEl) {
                const detailPayload = { ...(data ?? {}), cram: Boolean(data?.cram) };
                reviewEl.dispatchEvent(new CustomEvent("lv-switch-scope", { detail: detailPayload }));
                reviewEl.dispatchEvent(new CustomEvent("lv-switch-review", { detail: detailPayload }));
            }
            return;
        }

        this._reviewDialog = null;
        const deps = this.options.getDeps();
        const i18n = this.options.getI18n();

        try {
            const mnt = await deps.loadReviewMount();
            const container = document.createElement("div");
            container.className = "lv-cards-root lv-hub-mobile-host lv-review-mobile-host";
            container.setAttribute("data-prevent-swipe", "true");

            let unbindVv: (() => void) | null = null;
            const handle = mnt(
                container,
                buildReviewMountProps(this.options.plugin, data, {
                    onOpenDashboard: (tab?: string) => {
                        this.closeReview();
                        void this.openHub(tab ? { tab } : undefined);
                    },
                    onClose: () => {
                        this.closeReview();
                    },
                }),
            );

            const { dialog, close } = simpleDialog({
                title: i18n.menuReview ?? "闪卡复习",
                ele: container,
                width: "100vw",
                height: "100dvh",
                callback: () => {
                    unbindVv?.();
                    unbindVv = null;
                    this._reviewDialog = null;
                    handle.destroy();
                },
            });

            dialog.element.classList.add("lv-hub-mobile-dialog", "lv-review-mobile-dialog");
            dialog.element.setAttribute("data-prevent-swipe", "true");
            dialog.element.querySelector(".b3-dialog")?.classList.add("lv-hub-mobile-dialog", "lv-review-mobile-dialog");
            dialog.element.querySelector(".b3-dialog")?.setAttribute("data-prevent-swipe", "true");
            unbindVv = bindMobileVisualViewport(dialog.element);

            this._reviewDialog = { close, element: dialog.element };
        } catch (e) {
            this._reviewDialog = null;
            this.options.reportDialogOpenFailure(i18n.menuReview ?? "闪卡复习", e);
        }
    }
}

export function createMobileDialogController(options: MobileDialogControllerOptions): MobileDialogController {
    return new MobileDialogController(options);
}
