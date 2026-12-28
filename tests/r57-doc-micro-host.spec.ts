import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "../public/i18n/zh-CN.json";

const mocks = vi.hoisted(() => ({
    getAllEditors: vi.fn(),
    preview: vi.fn(),
}));

vi.mock("@/api/siyuan", () => ({
    getAllEditors: mocks.getAllEditors,
}));
vi.mock("@/api/doc-micro-adapter", () => ({
    previewDocDueCountDualTrack: mocks.preview,
}));
vi.mock("@/bootstrap/tab-constants", () => ({
    TAB_DASHBOARD: "lv-cards-dashboard",
}));

import { createDocMicroController } from "@/bootstrap/doc-micro-host";
import { registerReviewSession, resetReviewSessionCoordinatorForTests } from "@/api/review-session-coordinator";

function makeEditor() {
    const protyle = document.createElement("div");
    protyle.className = "protyle";
    const wysiwyg = document.createElement("div");
    wysiwyg.className = "protyle-wysiwyg";
    const block = document.createElement("div");
    block.setAttribute("data-node-id", "block-1");
    wysiwyg.appendChild(block);
    const title = document.createElement("div");
    title.className = "protyle-title";
    title.textContent = "测试文档";
    protyle.appendChild(title);
    protyle.appendChild(wysiwyg);
    document.body.appendChild(protyle);
    (protyle as any).getBoundingClientRect = () => ({
        top: 40, left: 20, right: 1040, bottom: 800, width: 1020, height: 760, x: 20, y: 40, toJSON: () => ({}),
    });
    return { protyle, block };
}

function makePlugin(overrides: Record<string, any> = {}) {
    const listeners: Record<string, Array<(...args: any[]) => void>> = {};
    const plugin: any = {
        settings: { docMicroReviewEnabled: true, checkinItemId: "" },
        flashcardV2: { state: "Active" },
        i18n: zh,
        showNotice: vi.fn(),
        eventBus: {
            on: vi.fn((ev: string, fn: any) => { (listeners[ev] ??= []).push(fn); }),
            off: vi.fn(),
        },
        checkEncryptedBlocks: vi.fn().mockResolvedValue({ ok: true }),
        appendRevlog: vi.fn(),
        markNativeEventHandled: vi.fn(),
        openReviewTab: vi.fn(),
        openTabOf: vi.fn(),
        disposerRegistry: { register: vi.fn() },
        ...overrides,
    };
    return plugin;
}

async function waitTick(ms = 20) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("R57 doc micro host badge + mutual exclusion", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
        mocks.getAllEditors.mockReturnValue([{ protyle: { element: null, block: { rootID: "doc-1" }, title: { textContent: "测试文档" } } }]);
        mocks.preview.mockResolvedValue({ supported: true, eligibleCount: 260, conflictCount: 1, capped: true, badgeCount: 200, countLabel: "200+" });
    });

    afterEach(() => {
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    function setupEditor() {
        const { protyle } = makeEditor();
        mocks.getAllEditors.mockReturnValue([{ protyle: { element: protyle, block: { rootID: "doc-1" }, title: { textContent: "测试文档" } } }]);
        return protyle;
    }

    it("badge is a body portal showing capped 200+ count and never mounts inside protyle-wysiwyg or data-node-id blocks", async () => {
        setupEditor();
        const plugin = makePlugin();
        const ctl = createDocMicroController(plugin, { loadPanel: vi.fn() });
        await ctl.refreshNow();
        const badge = document.querySelector("[data-testid='doc-micro-badge']") as HTMLButtonElement;
        expect(badge).toBeTruthy();
        expect(badge.textContent).toBe("✦ 本文档 200+ 张待复习");
        expect(badge.closest(".protyle-wysiwyg")).toBeNull();
        expect(badge.closest("[data-node-id]")).toBeNull();
        expect(badge.closest(".lv-doc-micro-root")).toBeTruthy();
        expect(document.querySelector(".protyle-wysiwyg [data-testid='doc-micro-badge']")).toBeNull();
        expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({
            v2State: "Active",
            rootID: "doc-1",
            cap: 200,
        }));
        ctl.dispose();
        expect(document.querySelector(".lv-doc-micro-root")).toBeNull();
    });

    it("main review active: badge shows busy and click/command are blocked with 主复习进行中, panel never mounts", async () => {
        setupEditor();
        const plugin = makePlugin();
        const loadPanel = vi.fn();
        const ctl = createDocMicroController(plugin, { loadPanel });
        registerReviewSession("main", { scopeKey: "all", reviewedIDs: [], skippedIDs: [] });
        await ctl.refreshNow();
        const badge = document.querySelector("[data-testid='doc-micro-badge']") as HTMLButtonElement;
        expect(badge).toBeTruthy();
        expect(badge.dataset.mainActive).toBe("true");
        expect(badge.getAttribute("aria-disabled")).toBeNull();
        badge.click();
        await waitTick();
        expect(plugin.showNotice).toHaveBeenCalledWith(zh.docMicro.mainActiveTitle, 3000, "info");
        await ctl.openPanel();
        expect(plugin.showNotice).toHaveBeenCalledWith(zh.docMicro.mainActiveTitle, 3000, "info");
        expect(loadPanel).not.toHaveBeenCalled();
        ctl.dispose();
    });

    it("disabled / encrypted / read-only documents hide the badge and block open with the matching message", async () => {
        setupEditor();
        const plugin = makePlugin({ settings: { docMicroReviewEnabled: false } });
        const ctl = createDocMicroController(plugin, { loadPanel: vi.fn() });
        await ctl.refreshNow();
        expect((document.querySelector("[data-testid='doc-micro-badge']") as HTMLElement | null)?.style.display || "none").toBe("none");
        await ctl.openPanel();
        expect(plugin.showNotice).toHaveBeenCalledWith(zh.docMicro.disabledCommand, 3200, "info");
        ctl.dispose();

        const plugin2 = makePlugin({ settings: { docMicroReviewEnabled: true }, checkEncryptedBlocks: vi.fn().mockResolvedValue({ ok: false, notebookIDs: ["nb-1"], names: ["加密"] }) });
        const ctl2 = createDocMicroController(plugin2, { loadPanel: vi.fn() });
        await ctl2.refreshNow();
        expect((document.querySelector("[data-testid='doc-micro-badge']") as HTMLElement | null)?.style.display || "none").toBe("none");
        await ctl2.openPanel();
        expect(plugin2.showNotice).toHaveBeenCalledWith(zh.docMicro.encryptedBlocked, 3200, "info");
        ctl2.dispose();

        const { protyle } = makeEditor();
        protyle.setAttribute("data-readonly", "true");
        mocks.getAllEditors.mockReturnValue([{ protyle: { element: protyle, block: { rootID: "doc-2" }, title: { textContent: "只读" } } }]);
        const plugin3 = makePlugin({ settings: { docMicroReviewEnabled: true } });
        const ctl3 = createDocMicroController(plugin3, { loadPanel: vi.fn() });
        await ctl3.refreshNow();
        expect((document.querySelector("[data-testid='doc-micro-badge']") as HTMLElement | null)?.style.display || "none").toBe("none");
        await ctl3.openPanel();
        expect(plugin3.showNotice).toHaveBeenCalledWith(zh.docMicro.readonlyBlocked, 3000, "info");
        ctl3.dispose();
    });

    it("clicking badge lazily loads panel once with context and closing restores focus to trigger badge next task", async () => {
        setupEditor();
        const plugin = makePlugin();
        let capturedCtx: any = null;
        const destroy = vi.fn();
        const loadPanel = vi.fn(async (_target: HTMLElement, props: any) => {
            capturedCtx = props.ctx;
            return { destroy };
        });
        const ctl = createDocMicroController(plugin, { loadPanel });
        await ctl.refreshNow();
        const badge = document.querySelector("[data-testid='doc-micro-badge']") as HTMLButtonElement;
        badge.focus();
        badge.click();
        await vi.waitFor(() => expect(loadPanel).toHaveBeenCalledTimes(1));
        expect(capturedCtx.rootID).toBe("doc-1");
        expect(loadPanel.mock.calls[0][1].ctx.docTitle).toBe("测试文档");
        expect(typeof capturedCtx.registerCloseRequest).toBe("function");
        capturedCtx.registerCloseRequest(async () => {});
        // Simulate panel calling onClosed after its own close flow.
        capturedCtx.onClosed({ focusTrigger: true });
        await waitTick(20);
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(badge);
        ctl.dispose();
    });
});
