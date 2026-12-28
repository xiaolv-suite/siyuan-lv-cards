import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";

const mocks = vi.hoisted(() => ({
    preview: vi.fn(),
    loadQueue: vi.fn(),
    rate: vi.fn(),
    skip: vi.fn(),
    finish: vi.fn(),
    fetchFace: vi.fn(),
}));

vi.mock("@/api/doc-micro-adapter", () => ({
    previewDocDueCountDualTrack: mocks.preview,
    loadDocMicroQueue: mocks.loadQueue,
    rateDocMicroCard: mocks.rate,
    skipDocMicroCard: mocks.skip,
    finishDocMicroSession: mocks.finish,
    fetchDocMicroFace: mocks.fetchFace,
}));

import DocMicroPanel from "@/ui/doc-micro/DocMicroPanel.svelte";
import { lvSurfaceStack } from "@/libs/lv-notice-kit";
import { getActiveReviewSession, resetReviewSessionCoordinatorForTests } from "@/api/review-session-coordinator";

function clearSurfaceStack(): void {
    for (let i = 0; i < 20; i++) {
        const top = lvSurfaceStack.top();
        if (!top) return;
        lvSurfaceStack.pop(top.id);
    }
}

function pressEscapeOn(target: EventTarget = window): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
}

function makeCard(id: string) {
    return {
        cardID: id,
        deckID: "home-deck",
        blockID: `blk-${id}`,
        lapses: 0,
        reps: 1,
        state: 2,
        lastReview: 0,
        nextDues: {},
        isV2Card: true,
        v2SessionID: "sess-1",
        v2StateRevisionID: `rev-${id}`,
        v2SessionReviewSetID: "",
    };
}

function makeFace(overrides: Record<string, any> = {}) {
    return {
        frontHtml: "<p>题面</p>",
        fullHtml: "<p>题面</p><hr class=\"lv-v2-face-sep\"/><p>答案</p>",
        attrs: {},
        interactive: false,
        renderModel: null,
        ...overrides,
    };
}

function makeCtx(overrides: Record<string, any> = {}) {
    const closeRequests: Array<() => Promise<void>> = [];
    const ctx: any = {
        i18n: zh,
        rootID: "doc-1",
        docTitle: "测试文档",
        v2State: () => "Active",
        settings: () => ({
            ratingStyle: "four",
            ratingKeyScheme: "both",
            ratingDensity: "cozy",
            cardFontScale: 1,
            customCardCss: "",
            answerTimeCapSec: 60,
            checkinItemId: "",
        }),
        appendRevlog: vi.fn(),
        markNativeEventHandled: vi.fn(),
        syncCheckin: vi.fn(),
        notify: vi.fn(),
        openFullReview: vi.fn(),
        openMaintenance: vi.fn(),
        onMutated: vi.fn(),
        onClosed: vi.fn(),
        registerCloseRequest: vi.fn((fn: any) => {
            if (typeof fn === "function") closeRequests.push(fn);
        }),
        ...overrides,
    };
    return { ctx, closeRequests };
}

describe("R57 DocMicroPanel flow + mutual exclusion + unknown lock", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearSurfaceStack();
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
        mocks.preview.mockResolvedValue({ supported: true, eligibleCount: 2, conflictCount: 0, capped: false, badgeCount: 2, countLabel: "2" });
        mocks.loadQueue.mockResolvedValue({
            supported: true,
            rootID: "doc-1",
            cards: [makeCard("c1"), makeCard("c2")],
            unreviewedCount: 2,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 2,
            v2SessionID: "sess-1",
        });
        mocks.fetchFace.mockResolvedValue(makeFace());
        mocks.rate.mockResolvedValue({ buriedSiblingIDs: [], leechTagged: false, eventID: "evt-1", nextStateRevisionID: "rev-next" });
        mocks.skip.mockResolvedValue(true);
        mocks.finish.mockResolvedValue(undefined);
    });

    afterEach(() => {
        cleanup();
        clearSurfaceStack();
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
    });

    it("question → reveal → rate → next → completed; revlog/checkin/events and coordinator snapshot wired", async () => {
        const { ctx } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("题面"));
        expect(screen.queryByText("答案")).toBeNull();
        expect(screen.getByTestId("doc-micro-progress").textContent).toBe("1 / 2");
        expect(getActiveReviewSession("doc-micro")?.scopeKey).toBe("doc:doc-1");

        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("答案"));
        const rateBtn = document.querySelector(".lv-btn-rate") as HTMLButtonElement;
        expect(rateBtn).toBeTruthy();
        await fireEvent.click(rateBtn);
        await waitFor(() => expect(mocks.rate).toHaveBeenCalledTimes(1));
        const firstCall = mocks.rate.mock.calls[0][0];
        expect(firstCall.card.cardID).toBe("c1");
        expect(firstCall.rating).toBe(1);
        expect(typeof firstCall.operationID).toBe("string");
        expect(firstCall.operationID.length).toBeGreaterThan(3);
        expect(ctx.markNativeEventHandled).toHaveBeenCalled();
        expect(ctx.appendRevlog).toHaveBeenCalledWith(expect.objectContaining({
            cardID: "c1",
            deckID: "home-deck",
            rating: 1,
            source: "plugin",
            eventID: "evt-1",
        }));
        expect(ctx.syncCheckin).toHaveBeenCalledWith(firstCall.operationID);
        expect(ctx.onMutated).toHaveBeenCalled();

        await waitFor(() => expect(screen.getByTestId("doc-micro-progress").textContent).toBe("2 / 2"));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(document.querySelector(".lv-btn-rate")).toBeTruthy());
        await fireEvent.click(document.querySelector(".lv-btn-rate") as HTMLButtonElement);
        await waitFor(() => expect(screen.getByTestId("doc-micro-done")).toBeTruthy());
        expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "completed", sessionID: "sess-1" }));
        expect(getActiveReviewSession("doc-micro")).toBeNull();
        expect(screen.getByTestId("doc-micro-done").textContent).toContain("已评 2 张 · 跳过 0 张");
    });

    it("skip marks 本场跳过 only, no revlog/checkin/undo, and card does not reappear", async () => {
        const { ctx } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("doc-micro-skip")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("doc-micro-skip"));
        await waitFor(() => expect(mocks.skip).toHaveBeenCalledTimes(1));
        expect(mocks.skip.mock.calls[0][0].card.cardID).toBe("c1");
        expect(ctx.appendRevlog).not.toHaveBeenCalled();
        expect(ctx.syncCheckin).not.toHaveBeenCalled();
        expect(screen.queryByText("撤销")).toBeNull();
        await waitFor(() => expect(screen.getByTestId("doc-micro-skipped-notice").textContent).toContain("本场跳过"));
        expect(screen.getByTestId("review-card-content").textContent).toContain("题面");
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(document.querySelector(".lv-btn-rate")).toBeTruthy());
        await fireEvent.click(document.querySelector(".lv-btn-rate") as HTMLButtonElement);
        await waitFor(() => expect(screen.getByTestId("doc-micro-done")).toBeTruthy());
        expect(mocks.rate).toHaveBeenCalledTimes(1);
        expect(mocks.rate.mock.calls[0][0].card.cardID).toBe("c2");
        expect(screen.getByTestId("doc-micro-done").textContent).toContain("已评 1 张 · 跳过 1 张");
    });

    it("unknown receipt locks current card rating/skip until explicit refresh succeeds", async () => {
        mocks.rate.mockRejectedValueOnce(Object.assign(new Error("network timeout"), { code: 504 }));
        const { ctx } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("review-reveal-btn")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(document.querySelector(".lv-btn-rate")).toBeTruthy());
        await fireEvent.click(document.querySelector(".lv-btn-rate") as HTMLButtonElement);
        await waitFor(() => expect(screen.getByTestId("doc-micro-unknown-notice")).toBeTruthy());
        expect((document.querySelector(".lv-btn-rate") as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByTestId("doc-micro-skip") as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId("doc-micro-unknown-notice").textContent).toContain("评分回执未知");
        // Refresh fails → lock remains
        mocks.loadQueue.mockRejectedValueOnce(new Error("still offline"));
        await fireEvent.click(screen.getByTestId("doc-micro-refresh-after-unknown"));
        await waitFor(() => expect(mocks.loadQueue).toHaveBeenCalled());
        await waitFor(() => expect(screen.getByTestId("doc-micro-unknown-notice")).toBeTruthy());
        // Refresh succeeds → lock cleared
        mocks.loadQueue.mockResolvedValueOnce({
            supported: true, rootID: "doc-1", cards: [makeCard("c9")], unreviewedCount: 1, unreviewedNewCardCount: 0, unreviewedOldCardCount: 1, v2SessionID: "sess-2",
        });
        await fireEvent.click(screen.getByTestId("doc-micro-refresh-after-unknown"));
        await waitFor(() => expect(screen.queryByTestId("doc-micro-unknown-notice")).toBeNull());
        expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "abandoned", sessionID: "sess-1" }));
    });

    it("conflict-empty state guides to 管理闪卡 → 冲突 and opens maintenance tab", async () => {
        mocks.preview.mockResolvedValueOnce({ supported: true, eligibleCount: 0, conflictCount: 3, capped: false, badgeCount: 0, countLabel: "0" });
        mocks.loadQueue.mockResolvedValueOnce({
            supported: true, rootID: "doc-1", cards: [], unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0,
            v2SessionID: "sess-empty", conflictBlocked: true,
        });
        const { ctx } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("doc-micro-conflict")).toBeTruthy());
        expect(screen.getByTestId("doc-micro-conflict").textContent).toContain("管理闪卡 → 冲突");
        await fireEvent.click(screen.getByTestId("doc-micro-open-maintenance"));
        expect(ctx.openMaintenance).toHaveBeenCalledTimes(1);
        expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "abandoned", sessionID: "sess-empty" }));
    });

    it("limited/conflict notices pass through R56 potential caps; interactive card routes to full review deep link", async () => {
        mocks.preview.mockResolvedValueOnce({ supported: true, eligibleCount: 5, conflictCount: 2, capped: false, badgeCount: 5, countLabel: "5" });
        mocks.loadQueue.mockResolvedValueOnce({
            supported: true, rootID: "doc-1", cards: [makeCard("c1")], unreviewedCount: 1, unreviewedNewCardCount: 0, unreviewedOldCardCount: 1,
            v2SessionID: "sess-1", presetDailyLimited: true, migrationLimitConflict: true,
        });
        mocks.fetchFace.mockResolvedValueOnce(makeFace({ interactive: true }));
        const { ctx } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("doc-micro-limited-notice")).toBeTruthy());
        expect(screen.getByTestId("doc-micro-limited-notice").textContent).toContain("实际可复习 1 张（文档可复习 5 张）");
        expect(screen.getByTestId("doc-micro-conflict-notice").textContent).toContain("2 张卡片存在未解决冲突");
        await waitFor(() => expect(screen.getByTestId("doc-micro-interactive-unsupported")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("doc-micro-open-full"));
        await waitFor(() => expect(ctx.openFullReview).toHaveBeenCalledWith("doc:doc-1"));
        expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "abandoned", sessionID: "sess-1" }));
    });

    it("close waits for in-flight rating receipt then finishes abandoned and requests focus back on trigger", async () => {
        let releaseRate!: (v: any) => void;
        mocks.rate.mockImplementationOnce(() => new Promise((resolve) => { releaseRate = resolve; }));
        const { ctx, closeRequests } = makeCtx();
        render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("review-reveal-btn")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(document.querySelector(".lv-btn-rate")).toBeTruthy());
        await fireEvent.click(document.querySelector(".lv-btn-rate") as HTMLButtonElement);
        await waitFor(() => expect(mocks.rate).toHaveBeenCalledTimes(1));
        const closePromise = closeRequests[0]();
        await new Promise((r) => setTimeout(r, 10));
        expect(mocks.finish).not.toHaveBeenCalled();
        expect(ctx.onClosed).not.toHaveBeenCalled();
        releaseRate({ buriedSiblingIDs: [], leechTagged: false });
        await closePromise;
        await waitFor(() => expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "abandoned", sessionID: "sess-1" })));
        await waitFor(() => expect(ctx.onClosed).toHaveBeenCalledTimes(1));
    });
});

describe("R57 DocMicroPanel Esc / focus layers with real lv-notice-kit stack", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearSurfaceStack();
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
        mocks.preview.mockResolvedValue({ supported: true, eligibleCount: 1, conflictCount: 0, capped: false, badgeCount: 1, countLabel: "1" });
        mocks.loadQueue.mockResolvedValue({
            supported: true, rootID: "doc-1", cards: [makeCard("c1")], unreviewedCount: 1, unreviewedNewCardCount: 0, unreviewedOldCardCount: 1, v2SessionID: "sess-1",
        });
        mocks.fetchFace.mockResolvedValue(makeFace());
        mocks.finish.mockResolvedValue(undefined);
    });

    afterEach(() => {
        cleanup();
        clearSurfaceStack();
        resetReviewSessionCoordinatorForTests();
        document.body.innerHTML = "";
    });

    it("registers unique layer priority 300; Esc closes only this layer, underlying notice-card stays; close returns focus trigger", async () => {
        const parentDismiss = vi.fn(() => true);
        lvSurfaceStack.push({ id: "underlying-notice", type: "card", layer: "notice-card", priority: 100, dismiss: parentDismiss });
        const { ctx } = makeCtx();
        const { unmount } = render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("review-card-content")).toBeTruthy());
        const top = lvSurfaceStack.top()!;
        expect(top.id).toBe("lv-doc-micro-panel");
        expect(top.priority).toBe(300);
        const esc = pressEscapeOn(window);
        expect(esc.defaultPrevented).toBe(true);
        await waitFor(() => expect(ctx.onClosed).toHaveBeenCalledWith({ focusTrigger: true }));
        await waitFor(() => expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "abandoned" })));
        expect(parentDismiss).not.toHaveBeenCalled();
        expect(lvSurfaceStack.top()?.id).toBe("underlying-notice");
        expect(lvSurfaceStack.top()?.priority).toBe(100);
        unmount();
        // idempotent cleanup: popping the panel id again does not disturb the underlying layer
        lvSurfaceStack.pop("lv-doc-micro-panel");
        expect(lvSurfaceStack.top()?.id).toBe("underlying-notice");
    });

    it("Esc while editor/input is focused returns false and does not close or prevent default", async () => {
        const { ctx } = makeCtx();
        const { unmount } = render(DocMicroPanel, { ctx });
        await waitFor(() => expect(screen.getByTestId("review-card-content")).toBeTruthy());
        const input = document.createElement("input");
        document.body.appendChild(input);
        input.focus();
        const esc = pressEscapeOn(window);
        expect(esc.defaultPrevented).toBe(false);
        await new Promise((r) => setTimeout(r, 26));
        expect(ctx.onClosed).not.toHaveBeenCalled();
        expect(mocks.finish).not.toHaveBeenCalled();
        unmount();
    });

    it("negative control: without priority 300 / surface registration, a 200-layer popup steals Esc while legacy layer stays open", () => {
        const legacyDismiss = vi.fn(() => true);
        // Simulate the removed fix: layer pushed without priority 300 and without lvSurfaceStack arbitration awareness.
        lvSurfaceStack.push({ id: "legacy-micro-without-priority", type: "drawer", dismiss: legacyDismiss });
        const popupDismiss = vi.fn(() => true);
        lvSurfaceStack.push({ id: "quick-popup-200", type: "menu", priority: 200, dismiss: popupDismiss });
        pressEscapeOn(window);
        expect(popupDismiss).toHaveBeenCalledTimes(1);
        expect(legacyDismiss).not.toHaveBeenCalled();

        // Restore the fix shape (priority 300) and the same later popup no longer steals Esc from the panel.
        clearSurfaceStack();
        const fixedDismiss = vi.fn(() => true);
        lvSurfaceStack.push({ id: "fixed-micro-priority-300", type: "drawer", priority: 300, dismiss: fixedDismiss });
        const popup2 = vi.fn(() => true);
        lvSurfaceStack.push({ id: "quick-popup-200b", type: "menu", priority: 200, dismiss: popup2 });
        pressEscapeOn(window);
        expect(fixedDismiss).toHaveBeenCalledTimes(1);
        expect(popup2).not.toHaveBeenCalled();
    });
});
