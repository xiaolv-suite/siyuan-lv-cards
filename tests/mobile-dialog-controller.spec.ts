import { describe, it, expect, vi, beforeEach } from "vitest";
import { defaultSettings } from "../src/core/settings";
import { emptyRevlog } from "../src/core/revlog";
import { emptyEntryContexts } from "../src/core/entry-context";

const hostState = vi.hoisted(() => ({
    instances: [] as Array<any>,
}));

vi.mock("siyuan", () => ({
    Dialog: class {
        element: HTMLElement;
        private callback?: () => void;

        constructor(options: { title?: string; content: string; destroyCallback?: () => void }) {
            this.element = document.createElement("div");
            this.element.innerHTML = `<div class="b3-dialog__container"><div class="b3-dialog">${options.content}</div></div>`;
            document.body.appendChild(this.element);
            this.callback = options.destroyCallback;
            hostState.instances.push(this);
        }

        destroy() {
            this.element.remove();
            this.callback?.();
        }
    },
    showMessage: vi.fn(),
}));

import { createMobileDialogController } from "../src/bootstrap/mobile-dialog-controller";

describe("S7: Surfaces 适配器与移动端弹窗控制器 (MobileDialogController)", () => {
    let mockPlugin: any;
    let mockDeps: any;
    let hubMountCalled = false;
    let reviewMountCalled = false;

    beforeEach(() => {
        hubMountCalled = false;
        reviewMountCalled = false;
        mockPlugin = {
            i18n: { menuDashboard: "闪卡中心", menuReview: "复习" },
            name: "siyuan-lv-cards",
            settings: defaultSettings(),
            revlog: emptyRevlog(),
            suspendToday: { date: "", cardIDs: [] },
            examPlans: { version: 1, plans: [] },
            entryContexts: emptyEntryContexts(),
        };
        mockDeps = {
            loadHubMount: vi.fn(async () => {
                hubMountCalled = true;
                return (container: HTMLElement) => {
                    const el = document.createElement("div");
                    el.className = "lv-hub";
                    container.appendChild(el);
                    return { destroy: vi.fn() };
                };
            }),
            loadReviewMount: vi.fn(async () => {
                reviewMountCalled = true;
                return (container: HTMLElement) => {
                    const el = document.createElement("div");
                    el.className = "lv-review";
                    container.appendChild(el);
                    return { destroy: vi.fn() };
                };
            }),
        };
    });

    it("openHub 打开全屏移动端弹窗并挂载组件", async () => {
        const reportFailure = vi.fn();
        const controller = createMobileDialogController({
            plugin: mockPlugin,
            getDeps: () => mockDeps,
            getI18n: () => mockPlugin.i18n,
            ensureTier2Loaded: async () => {},
            reportDialogOpenFailure: reportFailure,
        });

        await controller.openHub();
        expect(reportFailure).not.toHaveBeenCalled();
        expect(hubMountCalled).toBe(true);
        expect(controller.isHubOpen()).toBe(true);
        expect(controller.hubDialog).not.toBeNull();

        controller.closeHub();
        expect(controller.isHubOpen()).toBe(false);
    });

    it("openReview 打开全屏移动端复习弹窗并支持单例去重", async () => {
        const reportFailure = vi.fn();
        const controller = createMobileDialogController({
            plugin: mockPlugin,
            getDeps: () => mockDeps,
            getI18n: () => mockPlugin.i18n,
            ensureTier2Loaded: async () => {},
            reportDialogOpenFailure: reportFailure,
        });

        await controller.openReview({ cram: true });
        expect(reportFailure).not.toHaveBeenCalled();
        expect(reviewMountCalled).toBe(true);
        expect(controller.isReviewOpen()).toBe(true);

        // 重复打开时，单例去重复用同一弹窗
        reviewMountCalled = false;
        await controller.openReview({ cram: false });
        expect(reviewMountCalled).toBe(false);

        controller.closeAll();
        expect(controller.isReviewOpen()).toBe(false);
    });
});
