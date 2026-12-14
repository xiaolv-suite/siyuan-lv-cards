/**
 * SK3 移动复习回归锁定：息屏 / 返回 / 切应用后防重复评分。
 *
 * 复现的真实抖动（修复前红）：
 *  - 内核评分回执已到、随后本地明细（appendRevlog）抛错时，卡片留在可评状态，
 *    再点一次评分会为同一张卡写第二次内核评分（同卡双计）；
 *  - 该失败路径没有落会话快照，返回/重启后同一张卡重新出现，再次评分造成重复；
 *  - 息屏/切应用不挂起答题计时，恢复后计时把后台停留算进作答；
 *  - 评分在途时 host 返回确认立即关面板，写入尚未落定的卡没有进入会话快照。
 *
 * 负向：明确被内核拒绝（rejected）的评分必须保场并允许人工重试一次，
 * 失败尝试本身不得留下第二笔评分或撤销记录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Review from "../src/ui/review.svelte";
import { shouldBlockRepeatRate } from "@/core/card-actions";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("../src/ui/kit/lvConfirm", () => ({ lvConfirm: () => Promise.resolve(true) }));
vi.mock("siyuan", () => ({ openTab: vi.fn(), showMessage: vi.fn() }));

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
    sqlQuery: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffDueCards,
    getRiffDueCardsForScope: vi.fn(async (scope: string, reviewed: string[] = []) => getRiffDueCards(scope.startsWith("deck:") ? scope.slice(5) : "", reviewed)),
    getRiffDecks,
    batchSetRiffCardsDueTime,
    reviewRiffCard,
    skipReviewRiffCard,
}));
vi.mock("@/api/siyuan", () => ({ getNotebooks, getBlockAttrs, getBlockDOM, setBlockAttrs, sqlQuery }));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 0 }) },
    invalidateDueCache: vi.fn(),
}));

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

const CARD_A = { deckID: "deck-a", cardID: "card-a", blockID: "block-a", lapses: 0, reps: 0, state: 2, lastReview: 0, nextDues: {} };
const CARD_B = { deckID: "deck-a", cardID: "card-b", blockID: "block-b", lapses: 0, reps: 0, state: 2, lastReview: 0, nextDues: {} };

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

const settings = {
    ratingStyle: "four" as const,
    timeoutMode: "off" as const,
    timeoutSeconds: 60,
    randomOrder: false,
    cardMaxWidth: 720,
    typingEnabled: false,
    typingStrict: false,
    choiceEnabled: false,
    mixedRotation: false,
    ttsEnabled: false,
    ttsRate: 1,
    ttsVoice: "",
    batchLimit: 0,
    dictationEnabled: false,
    requeueAgain: false,
    dailyReviewTarget: 0,
    cardFontScale: 1,
    ratingDensity: "cozy" as const,
    sfxEnabled: false,
    sfxStyle: "chime" as const,
    hideMetaUntilAnswer: false,
    reverseOrder: false,
    answerTimeCapSec: 60,
    dailyTipEnabled: false,
};

function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
        i18n: message("t"),
        app: {},
        settings: () => settings,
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
        ...overrides,
    } as any;
}

async function mountReview(ctx = makeCtx()) {
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
    });
    const view = render(Review, { ctx });
    await screen.findByText("block-a body");
    return view;
}

async function revealAnswer() {
    await fireEvent.click(screen.getByRole("button", { name: "t.review.showAnswer" }));
}

function goodRatingButton(): HTMLButtonElement | null {
    return document.querySelector(".lv-b3") as HTMLButtonElement | null;
}

function lastSessionSnapshot(ctx: any) {
    const calls = ctx.saveSessionState.mock.calls;
    return calls.length > 0 ? calls[calls.length - 1][0] : null;
}

function emitVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    document.dispatchEvent(new Event("visibilitychange"));
}

async function flush(ms = 30) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SK3 移动复习 · 评分回执后防重复", () => {
    it("重复评分守卫：已落定同卡拦截，强化重现卡只本地推进放行", () => {
        expect(shouldBlockRepeatRate("card-a", ["card-a"])).toBe(true);
        expect(shouldBlockRepeatRate("card-a", ["card-a"], true)).toBe(false);
        expect(shouldBlockRepeatRate("card-b", ["card-a"])).toBe(false);
        expect(shouldBlockRepeatRate("", ["card-a"])).toBe(false);
    });

    beforeEach(() => {
        getRiffDueCards.mockReset().mockImplementation(async (_deck: string, reviewed: string[] = []) => ({
            cards: [CARD_A, CARD_B].filter((card) => !reviewed.includes(card.cardID)),
            unreviewedCount: 2,
        }));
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
        document.body.innerHTML = "";
        try { window.history.replaceState(null, ""); } catch { /* ignore */ }
    });

    it("评分写入回执已到、本地明细抛错：同卡只写一次并前进到下一张", async () => {
        const ctx = makeCtx();
        let appendCalls = 0;
        ctx.appendRevlog.mockImplementation(() => {
            appendCalls += 1;
            if (appendCalls === 1) throw new Error("storage unavailable");
        });

        await mountReview(ctx);
        await revealAnswer();
        const first = goodRatingButton();
        expect(first).toBeTruthy();
        await fireEvent.click(first!);
        await flush();

        // 修复前：卡面留在 A，用户再点一次会为同一张卡再写一次内核。
        const retry = goodRatingButton();
        if (retry) {
            await fireEvent.click(retry);
            await flush();
        }

        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
        expect(reviewRiffCard.mock.calls[0][1]).toBe("card-a");
        expect(screen.getByText("block-b body")).toBeTruthy();
        expect(lastSessionSnapshot(ctx)?.reviewedIDs).toContain("card-a");
    });

    it("本地明细写入失败后返回/重启：已写入的卡不回到队列", async () => {
        let saved: any = null;
        const ctx = makeCtx({ saveSessionState: (state: any) => { saved = state; } });
        let appendCalls = 0;
        ctx.appendRevlog.mockImplementation(() => {
            appendCalls += 1;
            if (appendCalls === 1) throw new Error("storage unavailable");
        });

        const first = await mountReview(ctx);
        await revealAnswer();
        await fireEvent.click(goodRatingButton()!);
        await flush();
        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
        expect(saved?.reviewedIDs).toContain("card-a");

        first.unmount();
        // 模拟宿主返回后重开：内核队列仍返回旧卡，但会话快照必须把它排除。
        getRiffDueCards.mockImplementation(async (_deck: string, reviewed: string[] = []) => ({
            cards: [CARD_A, CARD_B].filter((card) => !reviewed.includes(card.cardID)),
            unreviewedCount: 2,
        }));
        const secondCtx = makeCtx({ getSessionState: () => saved });
        render(Review, { ctx: secondCtx });
        await screen.findByText("block-b body");
        expect(screen.queryByText("block-a body")).toBeNull();
        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
    });

    it("息屏/切应用挂起答题计时，恢复后清除并停留同一张未答卡", async () => {
        const ctx = makeCtx();
        await mountReview(ctx);

        emitVisibility("hidden");
        await waitFor(() => expect(document.querySelector('[data-testid="review-stopwatch-suspended"]')).toBeTruthy());

        emitVisibility("visible");
        await waitFor(() => expect(document.querySelector('[data-testid="review-stopwatch-suspended"]')).toBeNull());
        expect(screen.getByText("block-a body")).toBeTruthy();
        expect(reviewRiffCard).not.toHaveBeenCalled();
    });

    it("评分在途时息屏再恢复：不刷新旧卡、不重复写入，落定后到下一张", async () => {
        const slow = deferred<void>();
        reviewRiffCard.mockImplementation(() => slow.promise);
        const ctx = makeCtx();
        await mountReview(ctx);
        await revealAnswer();

        await fireEvent.click(goodRatingButton()!);
        const blockDomsBefore = getBlockDOM.mock.calls.filter(([id]) => id === "block-a").length;
        emitVisibility("hidden");
        emitVisibility("visible");
        await flush();

        // 评分在途时宿主恢复不得触发 refreshCard 把旧卡再读一遍。
        expect(getBlockDOM.mock.calls.filter(([id]) => id === "block-a").length).toBe(blockDomsBefore);
        slow.resolve();
        await waitFor(() => expect(screen.getByText("block-b body")).toBeTruthy());
        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
    });

    it("负向：双击评分只产生一次写入", async () => {
        const slow = deferred<void>();
        reviewRiffCard.mockImplementation(() => slow.promise);
        const ctx = makeCtx();
        await mountReview(ctx);
        await revealAnswer();

        const button = goodRatingButton()!;
        await fireEvent.click(button);
        await fireEvent.click(button);
        slow.resolve();
        await waitFor(() => expect(screen.getByText("block-b body")).toBeTruthy());

        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
        expect(ctx.appendRevlog).toHaveBeenCalledTimes(1);
    });

    it("负向：内核明确拒绝时保留现场，人工重试只补一次评分", async () => {
        reviewRiffCard.mockRejectedValueOnce(new Error("invalid rating payload"));
        const ctx = makeCtx();
        await mountReview(ctx);
        await revealAnswer();

        await fireEvent.click(goodRatingButton()!);
        await flush();
        expect(reviewRiffCard).toHaveBeenCalledTimes(1);
        expect(screen.getByText("block-a body")).toBeTruthy();
        expect(goodRatingButton()).toBeTruthy();

        await fireEvent.click(goodRatingButton()!);
        await waitFor(() => expect(screen.getByText("block-b body")).toBeTruthy());
        expect(reviewRiffCard).toHaveBeenCalledTimes(2);
        expect(reviewRiffCard.mock.calls[1][1]).toBe("card-a");
        expect(lastSessionSnapshot(ctx)?.reviewedIDs).toContain("card-a");
    });

    it("评分在途时系统返回确认：等待写入落定再关面板，会话快照含已评卡", async () => {
        const slow = deferred<void>();
        reviewRiffCard.mockImplementation(() => slow.promise);
        const ctx = makeCtx();
        const view = await mountReview(ctx);
        await revealAnswer();
        await fireEvent.click(goodRatingButton()!);

        window.dispatchEvent(new PopStateEvent("popstate"));
        await flush(80);
        expect(ctx.openDashboard).not.toHaveBeenCalled();

        slow.resolve();
        await waitFor(() => expect(ctx.openDashboard).toHaveBeenCalledTimes(1));
        expect(ctx.saveSessionState).toHaveBeenCalled();
        expect(lastSessionSnapshot(ctx)?.reviewedIDs).toContain("card-a");
        view.unmount();
    });
});
