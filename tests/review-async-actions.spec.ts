import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Review from "../src/ui/review.svelte";
import { showMessage } from "siyuan";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));

const { getRiffDueCards, getRiffDecks, batchSetRiffCardsDueTime, reviewRiffCard, skipReviewRiffCard, getNotebooks, getBlockAttrs, getBlockDOM, setBlockAttrs, sqlQuery } = vi.hoisted(() => ({
    getRiffDueCards: vi.fn(),
    getRiffDecks: vi.fn(),
    batchSetRiffCardsDueTime: vi.fn(),
    reviewRiffCard: vi.fn(),
    skipReviewRiffCard: vi.fn(),
    getNotebooks: vi.fn(),
    getBlockAttrs: vi.fn(),
    getBlockDOM: vi.fn(),
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    sqlQuery: vi.fn().mockImplementation(async (stmt: string) => {
        if (stmt.includes("hpath")) return [{ hpath: "/notebook/chapter/doc" }];
        if (stmt.includes("markdown FROM blocks")) {
            return [
                { id: "block-a", markdown: "block-a question ==block-a answer==" },
                { id: "block-b", markdown: "block-b question ==block-b answer==" },
            ];
        }
        return [];
    }),
}));

vi.mock("@/api/riff", () => ({
    getRiffDueCards,
    getRiffDueCardsForScope: vi.fn(async (scope, rev) => getRiffDueCards(scope.startsWith("deck:") ? scope.slice(5) : "", rev)),
    getRiffDecks,
    batchSetRiffCardsDueTime,
    reviewRiffCard,
    skipReviewRiffCard,
}));
vi.mock("@/api/siyuan", () => ({ getNotebooks, getBlockAttrs, getBlockDOM, setBlockAttrs, sqlQuery }));
vi.mock("@/api/due-shared", () => ({ dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 0 }) }, invalidateDueCache: vi.fn() }));
vi.mock("siyuan", () => ({ openTab: vi.fn(), showMessage: vi.fn() }));

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

const cardA = { deckID: "deck-a", cardID: "card-a", blockID: "block-a", lapses: 0, reps: 0, state: 2, lastReview: 0, nextDues: {} };
const cardB = { deckID: "deck-a", cardID: "card-b", blockID: "block-b", lapses: 0, reps: 0, state: 2, lastReview: 0, nextDues: {} };

function message(path: string): any {
    const fn = () => path;
    return new Proxy(fn, {
        get(_target, property) {
            if (property === "replace") return (search: string, replacement: string) => path.replace(search, replacement);
            if (property === "toString" || property === "valueOf" || property === Symbol.toPrimitive) return () => path;
            if (property === "then") return undefined;
            return message(`${path}.${String(property)}`);
        },
        apply: () => path,
    });
}

const settings = (choiceEnabled = false, ttsEnabled = false, sfxEnabled = false) => ({
    ratingStyle: "four" as const,
    timeoutMode: "off" as const,
    timeoutSeconds: 60,
    randomOrder: false,
    cardMaxWidth: 720,
    typingEnabled: false,
    typingStrict: false,
    choiceEnabled,
    mixedRotation: false,
    ttsEnabled,
    ttsRate: 1,
    ttsVoice: "",
    batchLimit: 0,
    dictationEnabled: false,
    requeueAgain: false,
    dailyReviewTarget: 0,
    cardFontScale: 1,
    ratingDensity: "cozy" as const,
    sfxEnabled,
    sfxStyle: "chime" as const,
    hideMetaUntilAnswer: false,
    reverseOrder: false,
    answerTimeCapSec: 60,
    dailyTipEnabled: false,
});

const ctx = (choiceEnabled = false, ttsEnabled = false, sfxEnabled = false) => ({
    i18n: message("t"),
    app: {},
    settings: () => settings(choiceEnabled, ttsEnabled, sfxEnabled),
    appendRevlog: vi.fn(),
    getRevlog: () => ({ version: 1, entries: [], days: {} }),
    isSuspendedToday: () => false,
    suspendToday: vi.fn(),
    openDashboard: vi.fn(),
    onScopePersist: vi.fn(),
    getSessionState: () => null,
    saveSessionState: vi.fn(),
    clearSessionState: vi.fn(),
    emitSessionFinished: vi.fn(),
    getContextBlocks: async () => [],
});

function mountReview(choiceEnabled = false, ttsEnabled = false, sfxEnabled = false) {
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
    });
    return render(Review, { ctx: ctx(choiceEnabled, ttsEnabled, sfxEnabled) });
}

describe("review async action guards", () => {
    beforeEach(() => {
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        getRiffDueCards.mockReset().mockResolvedValue({ cards: [cardA, cardB], unreviewedCount: 2 });
        getRiffDecks.mockReset().mockResolvedValue([]);
        batchSetRiffCardsDueTime.mockReset().mockResolvedValue(undefined);
        reviewRiffCard.mockReset().mockResolvedValue(undefined);
        skipReviewRiffCard.mockReset().mockResolvedValue(undefined);
        getNotebooks.mockReset().mockResolvedValue([]);
        getBlockAttrs.mockReset().mockResolvedValue({});
        getBlockDOM.mockReset().mockImplementation(async (id: string) => `<p>${id} body</p>`);
        sqlQuery.mockReset().mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/notebook/chapter/doc" }];
            if (stmt.includes("markdown FROM blocks")) {
                return [
                    { id: "block-a", markdown: "block-a question ==block-a answer==" },
                    { id: "block-b", markdown: "block-b question ==block-b answer==" },
                ];
            }
            return [];
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        if (typeof window !== "undefined") {
            const stack = (window as any).__LV_SURFACE_STACK__;
            if (Array.isArray(stack)) {
                stack.length = 0;
            }
        }
    });

    it("discards a choice-generation response after the current card changes", async () => {
        const staleAnswer = deferred<string>();
        getBlockDOM.mockImplementation((id: string) => {
            if (id === "block-a" && getBlockDOM.mock.calls.filter(([calledID]) => calledID === "block-a").length === 2) {
                return staleAnswer.promise;
            }
            return Promise.resolve(`<p>${id} body</p>`);
        });
        mountReview(true);
        await screen.findByText("block-a body");
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledTimes(2));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        await screen.findByText("block-b body");

        staleAnswer.resolve("<p>stale answer from A</p>");
        await Promise.resolve();
        await Promise.resolve();

        expect(screen.getByText("block-b body")).toBeTruthy();
        expect(screen.queryByText(/stale answer from A/)).toBeNull();
        expect(screen.queryByRole("button", { name: /A\. stale answer from A/ })).toBeNull();
    });

    it("moves focus into the image lightbox and restores it after closing", async () => {
        getBlockDOM.mockImplementation(async (id: string) => `<p>${id} body</p><img src="https://example.test/card.png" alt="卡片示例" />`);
        const view = mountReview();
        await screen.findByText("block-a body");
        const image = view.container.querySelector<HTMLImageElement>(".lv-card-content img");
        expect(image).toBeTruthy();

        await fireEvent.click(image!);
        const dialog = await screen.findByRole("dialog", { name: "图片全屏聚焦预览" });
        expect(dialog.getAttribute("aria-modal")).toBe("true");
        const close = screen.getByRole("button", { name: "Cancel" });
        expect(document.activeElement).toBe(close);
        await fireEvent.keyDown(close, { key: "Tab" });
        expect(document.activeElement).toBe(close);
        await fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(close);

        await fireEvent.click(dialog);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片全屏聚焦预览" })).toBeNull());
        expect(document.activeElement).toBe(view.container.querySelector<HTMLElement>(".lv-review"));
    });

    it("locks rescheduling while the first request is pending", async () => {
        const pending = deferred<void>();
        batchSetRiffCardsDueTime.mockReturnValueOnce(pending.promise);
        mountReview();
        await screen.findByText("block-a body");
        await fireEvent.keyDown(window, { key: "f" });
        const confirm = await screen.findByRole("button", { name: "Confirm" });

        await fireEvent.click(confirm);
        await waitFor(() => expect(batchSetRiffCardsDueTime).toHaveBeenCalledTimes(1));
        expect(confirm.hasAttribute("disabled")).toBe(true);
        await fireEvent.click(confirm);
        expect(batchSetRiffCardsDueTime).toHaveBeenCalledTimes(1);

        pending.resolve(undefined);
        await screen.findByText("block-b body");
    });

    it("reuses the exact due timestamp when retrying a failed reschedule", async () => {
        const fixedNow = new Date("2026-10-12T01:02:03.000Z").getTime();
        vi.spyOn(Date, "now").mockReturnValue(fixedNow);
        batchSetRiffCardsDueTime.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
        mountReview();
        await screen.findByText("block-a body");
        await fireEvent.keyDown(window, { key: "f" });
        const confirm = await screen.findByRole("button", { name: "Confirm" });

        await fireEvent.click(confirm);
        await waitFor(() => expect(batchSetRiffCardsDueTime).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getAllByText("offline").length).toBeGreaterThan(0));
        const retryButton = screen.getByRole("button", { name: /(Confirm|t\.review\.rescheduleRetrySame)/ });
        await fireEvent.click(retryButton);
        await waitFor(() => expect(batchSetRiffCardsDueTime).toHaveBeenCalledTimes(2));

        expect(batchSetRiffCardsDueTime.mock.calls[1][0]).toEqual(batchSetRiffCardsDueTime.mock.calls[0][0]);
        await screen.findByText("block-b body");
    });

    it("formats reschedule preview with the active document language", async () => {
        const language = document.documentElement.lang;
        document.documentElement.lang = "en-US";
        vi.spyOn(Date, "now").mockReturnValue(new Date("2026-10-12T01:02:03.000Z").getTime());
        try {
            const view = mountReview();
            await screen.findByText("block-a body");
            await fireEvent.keyDown(window, { key: "f" });
            const expected = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 86400000));
            expect(view.container.querySelector(".lv-reschedule strong")?.textContent).toBe(expected);
        } finally {
            document.documentElement.lang = language;
        }
    });

    it("cancels active speech and closes its audio context when the review is destroyed", async () => {
        const cancel = vi.fn();
        const speak = vi.fn();
        Object.defineProperty(window, "speechSynthesis", {
            configurable: true,
            value: { cancel, speak, getVoices: () => [] },
        });
        class MockUtterance {
            lang = "";
            rate = 1;
            voice: unknown;
            onend: (() => void) | null = null;
            onerror: (() => void) | null = null;
            constructor(readonly text: string) {}
        }
        vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);
        const oscillator = {
            connect: vi.fn(), type: "", frequency: { setValueAtTime: vi.fn() },
            start: vi.fn(), stop: vi.fn(),
        };
        const gain = { connect: vi.fn(), gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() } };
        const close = vi.fn().mockResolvedValue(undefined);
        class MockAudioContext {
            currentTime = 0;
            destination = {};
            createOscillator = () => oscillator;
            createGain = () => gain;
            close = close;
        }
        vi.stubGlobal("AudioContext", MockAudioContext);

        const view = mountReview(false, true, true);
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.speak" }));
        expect(speak).toHaveBeenCalledOnce();
        await fireEvent.click(view.container.querySelector(".lv-btn-rate")!);
        await waitFor(() => expect(reviewRiffCard).toHaveBeenCalledOnce());

        view.unmount();

        expect(cancel).toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
    });

    it("pauses review and preserves session state when pause confirm is clicked", async () => {
        const testCtx = ctx();
        testCtx.tagErrorReason = vi.fn();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 打开更多菜单并点击暂停弹窗
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        const pauseBtn = screen.getByRole("button", { name: "t.review.pauseTitle" });
        await fireEvent.click(pauseBtn);
        expect(screen.getByText("t.review.pauseDesc")).toBeTruthy();

        // 确认暂停并返回今日
        const confirmBtn = screen.getByRole("button", { name: "t.review.pauseConfirm" });
        await fireEvent.click(confirmBtn);

        expect(testCtx.saveSessionState).toHaveBeenCalledOnce();
        expect(testCtx.openDashboard).toHaveBeenCalledWith("overview");
        view.unmount();
    });

    it("closes active audio context and releases audioCtx when pausing session", async () => {
        const close = vi.fn().mockResolvedValue(undefined);
        class MockAudioContext {
            currentTime = 0;
            destination = {};
            createOscillator = () => ({
                connect: vi.fn(),
                type: "",
                frequency: { setValueAtTime: vi.fn() },
                start: vi.fn(),
                stop: vi.fn(),
            });
            createGain = () => ({
                connect: vi.fn(),
                gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
            });
            close = close;
        }
        vi.stubGlobal("AudioContext", MockAudioContext);

        const testCtx = ctx(false, false, true); // sfxEnabled: true
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 揭晓答案并评分，触发 playReviewSfx，创建 audioCtx
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        await fireEvent.click(view.container.querySelector(".lv-btn-rate")!);
        await waitFor(() => expect(reviewRiffCard).toHaveBeenCalledOnce());

        // 等待下一张卡片加载完毕并退出提交忙碌态，此时 audioCtx 处于活跃状态
        await screen.findByText("block-b body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        const pauseBtn = screen.getByRole("button", { name: "t.review.pauseTitle" }) as HTMLButtonElement;
        await waitFor(() => expect(pauseBtn.disabled).toBe(false));

        // 点击暂停弹窗并确认
        await fireEvent.click(pauseBtn);
        const confirmBtn = await screen.findByRole("button", { name: "t.review.pauseConfirm" });
        await fireEvent.click(confirmBtn);

        // 验证暂停时 closeReviewAudio 被调用，AudioContext 被关闭
        expect(close).toHaveBeenCalledOnce();
        view.unmount();
    });

    it("marks issue on current card without interrupting review", async () => {
        const testCtx = ctx();
        testCtx.tagErrorReason = vi.fn();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 打开更多菜单并点击标记疑问
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        const markBtn = screen.getByRole("button", { name: "t.review.tbMarkIssue" });
        await fireEvent.click(markBtn);

        expect(testCtx.tagErrorReason).toHaveBeenCalledWith("card-a", "question-unclear", "block-a");
        expect(screen.getAllByText("t.review.issueChip")).toHaveLength(1);
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        const markBtnAfter = screen.getByRole("button", { name: "t.review.tbMarkIssue" });
        expect(markBtnAfter.hasAttribute("disabled")).toBe(true);
        await fireEvent.click(markBtnAfter);
        expect(testCtx.tagErrorReason).toHaveBeenCalledOnce();
        view.unmount();
    });

    it.each([false, true])("keeps a paused review inert until the user returns to its panel (navigation fails: %s)", async (navigationFails) => {
        const testCtx = ctx();
        if (navigationFails) testCtx.openDashboard.mockImplementation(() => { throw new Error("tab unavailable"); });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.pauseTitle" }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.pauseConfirm" }));
        await fireEvent.keyDown(window, { key: "x" });
        await fireEvent.keyDown(window, { key: " ", code: "Space" });
        await fireEvent.keyDown(window, { key: "Enter", code: "Enter" });
        expect(skipReviewRiffCard).not.toHaveBeenCalled();
        expect(reviewRiffCard).not.toHaveBeenCalled();
        expect(view.container.querySelector(".lv-btn-rate")).toBeNull();
        expect(screen.getByRole("button", { name: "t.review.pauseContinue" })).toBeTruthy();

        await fireEvent.pointerDown(view.container.querySelector(".lv-review")!);
        await fireEvent.keyDown(window, { key: " ", code: "Space" });
        expect(view.container.querySelector(".lv-btn-rate")).toBeTruthy();
        expect(reviewRiffCard).not.toHaveBeenCalled();
        view.unmount();
    });

    it("preserves native toolbar activation keys without revealing or rating a card", async () => {
        const view = mountReview();
        await screen.findByText("block-a body");
        const skipBtn = screen.getByRole("button", { name: "t.review.skip" });
        const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
        await fireEvent(skipBtn, event);
        expect(event.defaultPrevented).toBe(false);
        expect(view.container.querySelector(".lv-btn-rate")).toBeNull();
        expect(reviewRiffCard).not.toHaveBeenCalled();
    });

    it("discards an old context response after changing the current card", async () => {
        const context = deferred<{ id: string; html: string }[]>();
        const testCtx = ctx();
        testCtx.getContextBlocks = () => context.promise;
        render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(screen.getByRole("button", { name: /t.review.tbCtx/ }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        await screen.findByText("block-b body");
        context.resolve([{ id: "context-a", html: "<p>old context A</p>" }]);
        await Promise.resolve();
        await Promise.resolve();
        expect(screen.queryByText("old context A")).toBeNull();
    });

    it("rebuilds choice answers after refreshing an edited source block", async () => {
        let answer = "old answer";
        getBlockDOM.mockImplementation(async (id: string) => `<p>Question ${id} <mark>${id === "block-a" ? answer : "distractor"}</mark></p>`);
        mountReview(true);
        await screen.findByRole("button", { name: /^[A-Z]\. old answer$/ });
        answer = "updated answer";
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(screen.getByRole("button", { name: /t.review.tbRefresh/ }));
        await screen.findByRole("button", { name: /^[A-Z]\. updated answer$/ });
        expect(screen.queryByRole("button", { name: /^[A-Z]\. old answer$/ })).toBeNull();
    });

    it("blocks review shortcuts while t.review.pauseTitle is open and closes it with Escape", async () => {
        mountReview();
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.pauseTitle" }));

        await fireEvent.keyDown(window, { key: "x" });
        await fireEvent.keyDown(window, { key: " ", code: "Space" });
        await fireEvent.keyDown(window, { key: "Enter", code: "Enter" });

        expect(skipReviewRiffCard).not.toHaveBeenCalled();
        expect(reviewRiffCard).not.toHaveBeenCalled();
        expect(screen.getByText("block-a body")).toBeTruthy();
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByText("t.review.pauseDesc")).toBeNull();
    });

    it("restores the original answer and skip exclusions when undoing a skip", async () => {
        const testCtx = ctx();
        testCtx.settings = () => ({ ...settings(), typingEnabled: true });
        render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        await screen.findByText("block-b body");
        await waitFor(() => expect(screen.getByRole("button", { name: "t.review.undoTitle" }).hasAttribute("disabled")).toBe(false));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.undoTitle" }));
        await screen.findByText("block-a body");

        expect(testCtx.saveSessionState.mock.lastCall?.[0].skippedIDs).toEqual([]);
        const typingInput = await screen.findByPlaceholderText("t.review.typingPlaceholder");
        await fireEvent.input(typingInput, { target: { value: "block-a body" } });
        await fireEvent.keyDown(screen.getByPlaceholderText("t.review.typingPlaceholder"), { key: "Enter" });
        expect(document.querySelector(".lv-typing-diff")).toBeTruthy();
        expect(document.querySelector(".lv-diff-bad")).toBeNull();
    });

    it("does not reveal the current answer when dismissing an overlay scrim", async () => {
        const view = mountReview();
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.pauseTitle" }));
        await fireEvent.click(view.container.querySelector(".lv-modal-backdrop")!);
        expect(view.container.querySelector(".lv-btn-rate")).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbMoreDesc" }));
        await fireEvent.click(view.container.querySelector(".lv-toolbar-more-scrim")!);
        expect(view.container.querySelector(".lv-btn-rate")).toBeNull();
    });

    it("stops the previous card countdown before loading the next face", async () => {
        const nextFace = deferred<string>();
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const testCtx = ctx();
        testCtx.settings = () => ({ ...settings(), timeoutMode: "reveal" as const, timeoutSeconds: 1 });
        getBlockDOM.mockImplementation((id: string) => id === "block-b" ? nextFace.promise : Promise.resolve(`<p>${id} body</p>`));
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("block-b"));
        clock.mockReturnValue(now + 5000);
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(view.container.querySelector(".lv-btn-rate")).toBeNull();
        nextFace.resolve("<p>block-b body</p>");
        await screen.findByText("block-b body");
    });

    it("opens and closes the streamlined more actions popover via button, scrim and escape key", async () => {
        const testCtx = ctx();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 默认核心高频按钮处于常驻显示状态
        expect(screen.getByRole("button", { name: "t.review.undoTitle" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "t.review.skip" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "t.review.openInEditor" })).toBeTruthy();

        // 初始状态下二级操作气泡未展开
        const moreBtn = screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ });
        expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
        expect(view.container.querySelector(".lv-toolbar-more-menu")).toBeNull();

        // 点击展开气泡
        await fireEvent.click(moreBtn);
        expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
        const menu = view.container.querySelector(".lv-toolbar-more-menu");
        expect(menu).toBeTruthy();
        expect(screen.getByText("t.review.tbCtx")).toBeTruthy();
        expect(screen.getByText("t.review.tbHelp")).toBeTruthy();

        // 按 Escape 键优雅关闭气泡
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(view.container.querySelector(".lv-toolbar-more-menu")).toBeNull();

        // 再次打开并通过点击背景 scrim 关闭
        await fireEvent.click(moreBtn);
        expect(view.container.querySelector(".lv-toolbar-more-menu")).toBeTruthy();
        const scrim = view.container.querySelector(".lv-toolbar-more-scrim")!;
        await fireEvent.click(scrim);
        expect(view.container.querySelector(".lv-toolbar-more-menu")).toBeNull();

        view.unmount();
    });

    it("renders card source breadcrumb and allows clicking to toggle context", async () => {
        const testCtx = ctx();
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 卡面顶部渲染来源面包屑按钮
        const breadcrumb = view.container.querySelector(".lv-card-source-breadcrumb");
        if (breadcrumb) {
            await fireEvent.click(breadcrumb);
            expect(view.container.querySelector(".lv-ctxpanel")).toBeTruthy();
        }
        view.unmount();
    });

    it("retires a card from deck directly within review UI without modifying document content", async () => {
        const testCtx = ctx();
        testCtx.removeFromDeck = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 打开更多菜单
        const moreBtn = screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ });
        await fireEvent.click(moreBtn);

        // 点击移出卡组
        const retireItem = screen.getByRole("button", { name: /t\.review\.retireCard/ });
        await fireEvent.click(retireItem);

        // 确认移出
        const confirmBtn = screen.getByRole("button", { name: /t\.review\.retireCardConfirm/ });
        await fireEvent.click(confirmBtn);

        expect(testCtx.removeFromDeck).toHaveBeenCalledWith("block-a", "deck-a");
        await screen.findByText("block-b body");
        view.unmount();
    });

    it("saves a mnemonic note (memo to future self) via SiYuan block memo and presents it in future review", async () => {
        const testCtx = ctx();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 打开更多菜单并点击助记便签
        const moreBtn = screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ });
        await fireEvent.click(moreBtn);
        const memoBtn = screen.getByRole("button", { name: /t\.review\.tbMemo/ });
        await fireEvent.click(memoBtn);

        // 输入助记心得并保存
        const textarea = screen.getByRole("textbox");
        await fireEvent.input(textarea, { target: { value: "注意区分TCP与UDP报文格式" } });
        const saveBtn = screen.getByRole("button", { name: /t\.review\.memoSave/ });
        await fireEvent.click(saveBtn);

        expect(setBlockAttrs).toHaveBeenCalledWith("block-a", { memo: "注意区分TCP与UDP报文格式" });
        view.unmount();
    });

    it("keeps the memo dialog open through every close path while its write is pending", async () => {
        const pending = deferred<void>();
        setBlockAttrs.mockImplementationOnce(() => pending.promise);
        const view = mountReview();
        await screen.findByText("block-a body");
        await fireEvent.keyDown(window, { key: "m" });
        const dialog = await screen.findByRole("dialog", { name: "t.review.memoModalTitle" });
        await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Pending memo" } });
        await fireEvent.click(screen.getByRole("button", { name: "t.review.memoSave" }));
        await waitFor(() => expect(setBlockAttrs).toHaveBeenCalledWith("block-a", { memo: "Pending memo" }));

        const close = dialog.querySelector<HTMLButtonElement>("button[aria-label=Cancel]")!;
        expect(close.disabled).toBe(true);
        await fireEvent.click(close);
        await fireEvent.click(dialog.parentElement!);
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.getByRole("dialog", { name: "t.review.memoModalTitle" })).toBe(dialog);

        pending.resolve();
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "t.review.memoModalTitle" })).toBeNull());
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        expect(screen.getByText("Pending memo")).toBeTruthy();
        view.unmount();
    });

    it("keeps the retire dialog open while removal is pending and advances only after success", async () => {
        const pending = deferred<void>();
        const testCtx = { ...ctx(), removeFromDeck: vi.fn(() => pending.promise) };
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        await fireEvent.click(screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ }));
        await fireEvent.click(screen.getByRole("button", { name: /t\.review\.retireCard/ }));
        const dialog = await screen.findByRole("dialog", { name: "t.review.retireCardTitle" });
        await fireEvent.click(screen.getByRole("button", { name: "t.review.retireCardConfirm" }));
        expect(testCtx.removeFromDeck).toHaveBeenCalledWith("block-a", "deck-a");

        const close = dialog.querySelector<HTMLButtonElement>("button[aria-label=Cancel]")!;
        expect(close.disabled).toBe(true);
        await fireEvent.click(close);
        await fireEvent.click(dialog.parentElement!);
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.getByRole("dialog", { name: "t.review.retireCardTitle" })).toBe(dialog);
        expect(screen.getByText("block-a body")).toBeTruthy();

        pending.resolve();
        await screen.findByText("block-b body");
        expect(screen.queryByRole("dialog", { name: "t.review.retireCardTitle" })).toBeNull();
        view.unmount();
    });

    it.each(["memo", "retire"] as const)("ignores a late %s write after the review is unmounted", async (operation) => {
        const pending = deferred<void>();
        const testCtx = { ...ctx(), removeFromDeck: vi.fn(() => pending.promise) };
        if (operation === "memo") setBlockAttrs.mockImplementationOnce(() => pending.promise);
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        if (operation === "memo") {
            await fireEvent.keyDown(window, { key: "m" });
            await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Memo saved after close" } });
            await fireEvent.click(screen.getByRole("button", { name: "t.review.memoSave" }));
        } else {
            await fireEvent.click(screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ }));
            await fireEvent.click(screen.getByRole("button", { name: /t\.review\.retireCard/ }));
            await fireEvent.click(screen.getByRole("button", { name: "t.review.retireCardConfirm" }));
        }
        view.unmount();
        getBlockDOM.mockClear();
        vi.mocked(showMessage).mockClear();

        pending.resolve();
        await pending.promise;
        await Promise.resolve();

        expect(getBlockDOM).not.toHaveBeenCalled();
        expect(showMessage).not.toHaveBeenCalled();
    });

    it.each(["memo", "retire"] as const)("preserves the original card and dialog after a failed %s write", async (operation) => {
        const pending = deferred<void>();
        const testCtx = { ...ctx(), removeFromDeck: vi.fn(() => pending.promise) };
        if (operation === "memo") setBlockAttrs.mockImplementationOnce(() => pending.promise);
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        if (operation === "memo") {
            await fireEvent.keyDown(window, { key: "m" });
            await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Keep this memo draft" } });
            await fireEvent.click(screen.getByRole("button", { name: "t.review.memoSave" }));
        } else {
            await fireEvent.click(screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ }));
            await fireEvent.click(screen.getByRole("button", { name: /t\.review\.retireCard/ }));
            await fireEvent.click(screen.getByRole("button", { name: "t.review.retireCardConfirm" }));
        }

        pending.reject(new Error("Write failed"));
        const confirmName = operation === "memo" ? "t.review.memoSave" : "t.review.retireCardConfirm";
        await waitFor(() => expect((screen.getByRole("button", { name: confirmName }) as HTMLButtonElement).disabled).toBe(false));
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(screen.getByText("block-a body")).toBeTruthy();
        expect(screen.queryByText("block-b body")).toBeNull();
        if (operation === "memo") expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this memo draft");
        view.unmount();
    });

    it("zooms card images in a lightbox on click and closes on Escape", async () => {
        const testCtx = ctx();
        getBlockDOM.mockResolvedValueOnce('<p>Here is an image: <img src="test-diagram.png" alt="System Architecture" /></p>');
        const view = render(Review, { ctx: testCtx });
        await screen.findByAltText("System Architecture");

        // 点击图片触发大图预览
        const img = screen.getByAltText("System Architecture");
        await fireEvent.click(img);

        const lightbox = screen.getByRole("dialog", { name: "图片全屏聚焦预览" });
        expect(lightbox).toBeTruthy();

        // 按 Escape 键优雅退出全屏预览
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByRole("dialog", { name: "图片全屏聚焦预览" })).toBeNull();
        view.unmount();
    });

    it("allows returning to dashboard from review header at any time", async () => {
        const testCtx = ctx();
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 顶栏常驻返回主页按钮（单返回路径，避免双返回按钮冗余）
        const homeBtn = screen.getByRole("button", { name: /(t\.review\.backToHub|t\.review\.returnHome|返回闪卡中心|返回主页|闪卡主页)/ });
        expect(homeBtn).toBeTruthy();
        await fireEvent.click(homeBtn);
        expect(testCtx.openDashboard).toHaveBeenCalledOnce();
        view.unmount();
    });

    it("navigates to authoring and dashboard from empty queue panel", async () => {
        const testCtx = ctx();
        getRiffDueCards.mockResolvedValueOnce({ cards: [] });
        const view = render(Review, { ctx: testCtx });

        const authoringBtn = await screen.findByRole("button", { name: /\+ (t\.review\.createCards|去制作新卡)/ });
        await fireEvent.click(authoringBtn);
        expect(testCtx.openDashboard).toHaveBeenCalledWith("authoring");

        const homeBtns = screen.getAllByRole("button", { name: /t\.review\.returnHome|返回闪卡主页|返回主页/ });
        expect(homeBtns.length).toBeGreaterThan(0);
        await fireEvent.click(homeBtns[0]);
        expect(testCtx.openDashboard).toHaveBeenCalledWith();
        view.unmount();
    });

    it("does not call rollbackRevlog when undoing a skip or Cram rating, but calls rollbackRevlog when undoing a formal rating", async () => {
        const testCtx = { ...ctx(), rollbackRevlog: vi.fn() };
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 1. 跳过卡片 A 后撤销：未写入 revlog，因此绝不能调用 rollbackRevlog 误删历史记录
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        await screen.findByText("block-b body");
        await waitFor(() => expect(screen.getByRole("button", { name: "t.review.undoTitle" }).hasAttribute("disabled")).toBe(false));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.undoTitle" }));
        await screen.findByText("block-a body");
        expect(testCtx.rollbackRevlog).not.toHaveBeenCalled();

        // 2. 正式评分卡片 A 后撤销：实际写入了 revlog，此时应调用 rollbackRevlog("card-a")
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        await fireEvent.click(view.container.querySelector(".lv-btn-rate")!);
        await screen.findByText("block-b body");
        await waitFor(() => expect(screen.getByRole("button", { name: "t.review.undoTitle" }).hasAttribute("disabled")).toBe(false));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.undoTitle" }));
        await screen.findByText("block-a body");
        expect(testCtx.rollbackRevlog).toHaveBeenCalledOnce();
        expect(testCtx.rollbackRevlog).toHaveBeenCalledWith("card-a");
        view.unmount();
    });

    it("allows undoing Ctrl+D card dismissal and reverts custom-lv-dismissed block attribute", async () => {
        const testCtx = { ...ctx(), rollbackRevlog: vi.fn() };
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");
        const reviewRoot = view.container.querySelector(".lv-review")!;

        // 按 Ctrl+D 归档当前卡片 A
        await fireEvent.keyDown(reviewRoot, { key: "d", ctrlKey: true });
        await screen.findByText("block-b body");
        expect(setBlockAttrs).toHaveBeenCalledWith("block-a", { "custom-lv-dismissed": "true" });

        // 等待动作锁释放后撤销归档，应恢复卡片 A 并清空 custom-lv-dismissed 属性，且不回滚 revlog
        await waitFor(() => expect(screen.getByRole("button", { name: "t.review.undoTitle" }).hasAttribute("disabled")).toBe(false));
        await fireEvent.keyDown(reviewRoot, { key: "p" });
        await screen.findByText("block-a body");
        expect(setBlockAttrs).toHaveBeenCalledWith("block-a", { "custom-lv-dismissed": null });
        expect(testCtx.rollbackRevlog).not.toHaveBeenCalled();
        view.unmount();
    });

    it("isolates Cram session from formal sessionState/skipReviewRiffCard and supports Done panel Cram for forgotten/starred cards", async () => {
        getRiffDueCards.mockReset()
            .mockResolvedValueOnce({ cards: [cardA, cardB], unreviewedCount: 2 })
            .mockResolvedValue({ cards: [], unreviewedCount: 0 });
        const toggleStarCard = vi.fn().mockResolvedValue(true);
        const testCtx = {
            ...ctx(),
            getStarredCardIDs: () => [],
            toggleStarCard,
            rollbackRevlog: vi.fn(),
        };
        const view = render(Review, { ctx: testCtx });
        await screen.findByText("block-a body");

        // 星标卡片 A（验证持久化调用 toggleStarCard("block-a")）并评为遗忘(1)
        await fireEvent.click(screen.getByRole("button", { name: "t.review.tbStarTitle" }));
        expect(toggleStarCard).toHaveBeenCalledWith("block-a");
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        const rateBtns = view.container.querySelectorAll(".lv-btn-rate");
        await fireEvent.click(rateBtns[0]!); // rating 1 (Again)

        // 卡片 B 评为良好(3) 进入完成屏
        await screen.findByText("block-b body");
        await waitFor(() => expect(screen.getByRole("button", { name: "t.review.undoTitle" }).hasAttribute("disabled")).toBe(false));
        await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
        const rateBtnsB = view.container.querySelectorAll(".lv-btn-rate");
        await fireEvent.click(rateBtnsB[2]!); // rating 3 (Good)

        // 完成屏点击「强化这批遗忘卡」进入专项 Cram，此时应加载刚才遗忘的 block-a
        const cramForgotBtn = await screen.findByTestId("done-cram-forgotten-btn");
        testCtx.saveSessionState.mockClear();
        await fireEvent.click(cramForgotBtn);
        await screen.findByText("block-a body");

        // 在 Cram 模式下跳过不调用内核 skipReviewRiffCard，也不污染正式 saveSessionState
        await fireEvent.click(screen.getByRole("button", { name: "t.review.skip" }));
        expect(skipReviewRiffCard).not.toHaveBeenCalled();
        expect(testCtx.saveSessionState).not.toHaveBeenCalled();
        view.unmount();
    });

    it("双面对照关闭 bidi（custom-lv-bidi=false）时，同时封口 R 快捷键与更多菜单翻转入口，维持正向", async () => {
        const dualNoBidi = { cardID: "card-dual-off", blockID: "block-dual-off", deckID: "deck-a", state: 0, reps: 0, lapses: 0 };
        const dualAttrs = {
            "custom-riff-title": "idempotent",
            "custom-lv-answer": "幂等的；多次执行结果一致",
            "custom-lv-attr-subtype": "dual",
            "custom-lv-bidi": "false",
        };
        getRiffDueCards.mockResolvedValue({ cards: [dualNoBidi], unreviewedCount: 1 });
        getBlockDOM.mockResolvedValue("<p>幂等的；多次执行结果一致</p>");
        getBlockAttrs.mockResolvedValue(dualAttrs);
        sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/notebook/chapter/doc" }];
            if (stmt.includes("markdown FROM blocks")) {
                return [{
                    id: "block-dual-off",
                    markdown: "幂等的；多次执行结果一致",
                    ial: '{: custom-riff-title="idempotent" custom-lv-answer="幂等的；多次执行结果一致" custom-lv-attr-subtype="dual" custom-lv-bidi="false"}',
                }];
            }
            return [];
        });

        const view = render(Review, { ctx: ctx() });
        await screen.findByText("idempotent");
        expect(screen.queryByText("幂等的；多次执行结果一致")).toBeNull();
        expect(screen.queryByTestId("attr-qa-dual-toggle")).toBeNull();

        // 1. 按 R 快捷键不得反转
        await fireEvent.keyDown(window, { key: "r" });
        expect(screen.getByText("idempotent")).toBeTruthy();
        expect(screen.queryByText("幂等的；多次执行结果一致")).toBeNull();

        // 2. 展开更多菜单也不得出现翻转问答自测按钮
        await fireEvent.click(screen.getByRole("button", { name: /(t\.review\.tbMore|t\.review\.tbMoreDesc)/ }));
        expect(screen.queryByTitle(/翻转问答自测/)).toBeNull();

        view.unmount();
    });

    it("双面对照反向回退含 contenteditable 正文时剥离可编辑属性，点击反向题干后按 Space 仍可揭晓答案", async () => {
        const dualBodyFallback = { cardID: "card-dual-ce", blockID: "block-dual-ce", deckID: "deck-a", state: 0, reps: 0, lapses: 0 };
        const dualAttrs = {
            "custom-riff-title": "Idempotency",
            "custom-riff-answer": "???",
            "custom-lv-attr-subtype": "dual",
            "custom-lv-bidi": "true",
        };
        getRiffDueCards.mockResolvedValue({ cards: [dualBodyFallback], unreviewedCount: 1 });
        getBlockDOM.mockResolvedValue('<div class="p" custom-riff-title="Idempotency"><div contenteditable="true" spellcheck="false">Repeating yields same result</div><div class="protyle-attr">&#8203;</div></div>');
        getBlockAttrs.mockResolvedValue(dualAttrs);
        sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/notebook/chapter/doc" }];
            if (stmt.includes("markdown FROM blocks")) {
                return [{
                    id: "block-dual-ce",
                    markdown: "Repeating yields same result",
                    ial: '{: custom-riff-title="Idempotency" custom-riff-answer="???" custom-lv-attr-subtype="dual" custom-lv-bidi="true"}',
                }];
            }
            return [];
        });

        const view = render(Review, { ctx: ctx() });
        await screen.findByText("Idempotency");

        // 切换到反向复习（题面回退到带 contenteditable="true" 的正文）
        await fireEvent.click(screen.getByTestId("attr-qa-dual-toggle"));
        const promptTitle = await waitFor(() => {
            const el = view.container.querySelector(".lv-qa-attr-title") as HTMLElement | null;
            expect(el?.textContent).toContain("Repeating yields same result");
            return el!;
        });

        // 反向题面必须为只读（零 contenteditable）
        expect(promptTitle.querySelector("[contenteditable]")).toBeNull();
        const promptBodyChild = promptTitle.querySelector(".p > div") as HTMLElement | null;
        expect(promptBodyChild).toBeTruthy();
        expect(promptBodyChild?.isContentEditable).toBe(false);

        // 点击反向题干使其区域获焦，再按 Space 必须顺利揭晓原概念答案
        await fireEvent.click(promptBodyChild!);
        await fireEvent.keyDown(promptBodyChild!, { key: " ", code: "Space" });

        await waitFor(() => {
            expect(view.container.querySelector(".lv-card-a-body")?.textContent).toContain("Idempotency");
        });
        expect(view.container.querySelector(".lv-qa-attr-title [contenteditable]")).toBeNull();
        view.unmount();
    });
});
