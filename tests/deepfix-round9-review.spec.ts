import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Review from "../src/ui/review.svelte";
import ReviewCardBody from "../src/ui/review/ReviewCardBody.svelte";
import { setupEditorQaIntegration } from "../src/bootstrap/editor-qa-init";
import { lvBlockAssistant } from "../src/libs/notice";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));

const {
    getRiffDueCardsForScope,
    getRiffCards,
    getRiffDecks,
    reviewRiffCard,
    skipReviewRiffCard,
    getNotebooks,
    getBlockAttrs,
    getBlockDOM,
    setBlockAttrs,
    deleteBlock,
    removeRiffCards,
    sqlQuery,
} = vi.hoisted(() => ({
    getRiffDueCardsForScope: vi.fn(),
    getRiffCards: vi.fn(),
    getRiffDecks: vi.fn(),
    reviewRiffCard: vi.fn(),
    skipReviewRiffCard: vi.fn(),
    getNotebooks: vi.fn(),
    getBlockAttrs: vi.fn(),
    getBlockDOM: vi.fn(),
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    deleteBlock: vi.fn().mockResolvedValue(undefined),
    removeRiffCards: vi.fn().mockResolvedValue(undefined),
    sqlQuery: vi.fn().mockImplementation(async (stmt: string) => {
        if (stmt.includes("hpath")) return [{ hpath: "/nb/doc" }];
        if (stmt.includes("markdown FROM blocks")) {
            return Array.from({ length: 70 }, (_, i) => ({
                id: `blk-${i}`,
                markdown: `题目 ${i} ==答案 ${i}==`,
            }));
        }
        return [];
    }),
}));

vi.mock("@/api/riff", () => ({
    getRiffDueCards: getRiffDueCardsForScope,
    getRiffDueCardsForScope,
    getRiffCards,
    getNotebookRiffCards: vi.fn().mockResolvedValue({ blocks: [], pageCount: 1 }),
    getTreeRiffCards: vi.fn().mockResolvedValue({ blocks: [], pageCount: 1 }),
    getRiffDecks,
    batchSetRiffCardsDueTime: vi.fn(),
    reviewRiffCard,
    skipReviewRiffCard,
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks,
    getBlockAttrs,
    getBlockDOM,
    setBlockAttrs,
    deleteBlock,
    sqlQuery,
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 0 }) },
    invalidateDueCache: vi.fn(),
    removeRiffCards,
}));
vi.mock("siyuan", () => ({ openTab: vi.fn(), showMessage: vi.fn() }));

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

function makeCard(i: number, overrides: Record<string, unknown> = {}) {
    return {
        deckID: "deck-1",
        cardID: `card-${i}`,
        blockID: `blk-${i}`,
        lapses: 0,
        reps: 1,
        state: 2,
        lastReview: 0,
        nextDues: { 1: "1分钟", 2: "10分钟", 3: "1天", 4: "3天" },
        ...overrides,
    };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
    let sessionState: any = {
        date: "",
        reviewedIDs: [],
        skippedIDs: [],
        counters: { new: 0, review: 0, forget: 0, skip: 0 },
    };
    return {
        app: {},
        i18n: message("t"),
        settings: () => ({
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
            burySiblings: false,
            reverseOrder: false,
            leechThreshold: 8,
            dailyReviewTarget: 20,
            dailyTipEnabled: false,
            hideMetaUntilAnswer: false,
            sfxEnabled: false,
            sfxStyle: "chime" as const,
            ratingDensity: "cozy" as const,
            answerTimeCapSec: 60,
            customCardCss: "",
            shuffleChoiceOptions: false,
        }),
        getRevlog: () => ({ version: 1, days: {}, entries: [] }),
        getSessionState: () => sessionState,
        saveSessionState: vi.fn((next: any) => { sessionState = next; }),
        appendRevlog: vi.fn(),
        rollbackRevlog: vi.fn(),
        isSuspendedToday: () => false,
        suspendToday: vi.fn(),
        unsuspendToday: vi.fn(),
        emitSessionFinished: vi.fn(),
        onScopePersist: vi.fn(),
        openDashboard: vi.fn(),
        openSettings: vi.fn(),
        openEditorTab: vi.fn(),
        removeFromDeck: vi.fn().mockResolvedValue(undefined),
        ...(overrides as any),
    };
}

describe("R9 review.svelte 专项回归 (P0-R9-CARDS-2 / P1-R9-CARDS-1 / msg#3893)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getRiffDecks.mockResolvedValue([{ id: "deck-1", name: "测试卡组", size: 2 }]);
        getNotebooks.mockResolvedValue([{ id: "nb-1", name: "笔记本" }]);
        getBlockAttrs.mockResolvedValue({});
        getBlockDOM.mockImplementation(async (blockID: string) => `<div data-node-id="${blockID}" class="p"><span data-type="mark">答案 ${blockID}</span></div>`);
        reviewRiffCard.mockResolvedValue(undefined);
        skipReviewRiffCard.mockResolvedValue(undefined);
    });

    afterEach(() => {
        cleanup();
    });

    it("[P0-R9-CARDS-2] 退出 Cram 突击模式彻底清空 Cram 计数与已刷集，完整恢复正式会话态且不排除正式到期卡", async () => {
        const card0 = makeCard(0);
        const card1 = makeCard(1);
        getRiffDueCardsForScope.mockImplementation(async (_scope: string, excluded: string[] = []) => ({
            cards: [card0, card1].filter(c => !excluded.includes(c.cardID)),
        }));
        getRiffCards.mockResolvedValue({
            blocks: [
                { id: "blk-0", riffCard: { id: "card-0", deckID: "deck-1", state: 2, reps: 1, lapses: 0 } },
                { id: "blk-1", riffCard: { id: "card-1", deckID: "deck-1", state: 2, reps: 1, lapses: 0 } },
            ],
            pageCount: 1,
        });

        const ctx = makeCtx();
        render(Review, { ctx, initialScope: "deck:deck-1" });

        // 1. 正式会话先复习第 1 张 card-0
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));
        await waitFor(() => expect(reviewRiffCard).toHaveBeenCalledWith("deck-1", "card-0", 3, []));
        expect(ctx.saveSessionState).toHaveBeenCalled();
        const savedAfterFormal = ctx.saveSessionState.mock.calls.at(-1)![0];
        expect(savedAfterFormal.reviewedIDs).toEqual(["card-0"]);
        expect(savedAfterFormal.counters.new + savedAfterFormal.counters.review).toBe(1);

        // 此时 formal 当前在 blk-1；进入 Cram 突击模式
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-1"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByRole("button", { name: /t\.review\.tbMore/ }));
        const cramMenuBtn = await screen.findByTestId("review-menu-cram-btn");
        await waitFor(() => expect((cramMenuBtn as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(cramMenuBtn);

        const startBtn = await screen.findByTestId("cram-start-btn");
        await fireEvent.click(startBtn);

        // Cram 阶段不写正式 revlog/sessionState
        const savesBeforeCramRate = ctx.saveSessionState.mock.calls.length;
        await waitFor(() => expect(getRiffCards).toHaveBeenCalled());
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));
        expect(ctx.saveSessionState.mock.calls.length).toBe(savesBeforeCramRate);

        // Cram 完成后点击退出快刷
        const exitBtn = await screen.findByTestId("cram-exit-btn");
        getRiffDueCardsForScope.mockClear();
        await fireEvent.click(exitBtn);

        await waitFor(() => expect(getRiffDueCardsForScope).toHaveBeenCalled());
        // 关键断言：退出 Cram 后调用 loadQueue 时，excluded 仅包含正式会话的 card-0，绝对不包含 Cram 刷过的 card-1！
        const excludedAfterExit = getRiffDueCardsForScope.mock.calls[0][1];
        expect(excludedAfterExit).toEqual(["card-0"]);
        // 正式到期卡 blk-1 重新呈现在正式队列
        await waitFor(() => expect(getBlockDOM).toHaveBeenLastCalledWith("blk-1"));
    });

    it("[P1-R9-CARDS-1] 完成页「强化这批遗忘卡」刷完最后一张子集卡后直接结算，不再拉起全牌组", async () => {
        const card0 = makeCard(0);
        const card1 = makeCard(1);
        getRiffDueCardsForScope.mockImplementation(async (_scope: string, excluded: string[] = []) => ({
            cards: [card0, card1].filter(c => !excluded.includes(c.cardID)),
        }));

        const ctx = makeCtx();
        render(Review, { ctx, initialScope: "deck:deck-1" });

        // card-0 评 1 (遗忘)，card-1 评 3 (良好) -> 进入完成页
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.againBtn/ }));

        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-1"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));

        const reinforceBtn = await screen.findByTestId("done-cram-forgotten-btn");
        getRiffDueCardsForScope.mockClear();
        getRiffCards.mockClear();
        getBlockDOM.mockClear();

        await fireEvent.click(reinforceBtn);
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

        // 刷完这唯一一张遗忘卡 card-0
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));

        // 关键断言：直接进入突击完成结算页，绝不调用 getRiffDueCardsForScope / getRiffCards 拉起全牌组！
        await screen.findByTestId("cram-done-summary");
        expect(getRiffDueCardsForScope).not.toHaveBeenCalled();
        expect(getRiffCards).not.toHaveBeenCalled();
        expect(getBlockDOM).not.toHaveBeenCalledWith("blk-1");
    });

    it("[P1-R9-CARDS-1] Cram 模式先筛选后切片（第 60 张水蛭卡不被 batchLimit=1 截断），0 命中展示独立 Cram 空态并可一键退出", async () => {
        // 构造 60 张普通卡 + 第 61 张水蛭卡（lapses=6）
        const normalCards = Array.from({ length: 60 }, (_, i) => makeCard(i, { lapses: 0 }));
        const leechCard = makeCard(60, { lapses: 6 });
        getRiffDueCardsForScope.mockResolvedValue({ cards: [] });
        getRiffCards.mockResolvedValue({
            blocks: [...normalCards, leechCard].map(c => ({
                id: c.blockID,
                riffCard: { id: c.cardID, deckID: c.deckID, state: 2, reps: 1, lapses: c.lapses },
            })),
            pageCount: 1,
        });

        const baseCtx = makeCtx();
        const ctx = {
            ...baseCtx,
            settings: () => ({ ...baseCtx.settings(), batchLimit: 1 }),
        };
        render(Review, { ctx, initialScope: "deck:deck-1" });

        // 1. 先点空队列上的 Cram 按钮（startCramAll），然后打开模式选择器切到 leech
        const startCramDashboardBtn = await screen.findByRole("button", { name: /t\.review\.startCram/ });
        await fireEvent.click(startCramDashboardBtn);
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalled());

        // 打开 Cram 模式选择并选「水蛭卡」
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.tbMore/ }));
        const modeBtn = await screen.findByTestId("review-menu-cram-btn");
        await fireEvent.click(modeBtn);
        const leechOption = await screen.findByTestId("cram-scope-leech");
        await fireEvent.click(leechOption);
        const startBtn = await screen.findByTestId("cram-start-btn");
        getBlockDOM.mockClear();
        await fireEvent.click(startBtn);

        // 即使 batchLimit=1，仍必须命中位于第 61 位的 leech 卡 blk-60！
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-60"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
    });

    it("[P1-R9-CARDS-1] Cram 模式筛选 0 命中展示独立 Cram 空态并可一键退出", async () => {
        getRiffDueCardsForScope.mockResolvedValue({ cards: [] });
        getRiffCards.mockResolvedValue({
            blocks: [{ id: "blk-0", riffCard: { id: "card-0", deckID: "deck-1", state: 2, reps: 1, lapses: 0 } }],
            pageCount: 1,
        });

        const ctx = makeCtx();
        render(Review, { ctx, initialScope: "deck:deck-1", initialCram: true });

        // 先加载 1 张普通卡（默认 cramScope = "all"）
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

        // 切到「仅水蛭卡」（0 命中）
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.tbMore/ }));
        const modeBtn = await screen.findByTestId("review-menu-cram-btn");
        await fireEvent.click(modeBtn);
        const leechOption = await screen.findByTestId("cram-scope-leech");
        await fireEvent.click(leechOption);
        const startBtn = await screen.findByTestId("cram-start-btn");
        getRiffCards.mockClear();
        await fireEvent.click(startBtn);

        await waitFor(() => expect(getRiffCards).toHaveBeenCalled());
        const cramEmptyEl = await screen.findByTestId("cram-empty-state");
        expect(cramEmptyEl).toBeTruthy();

        const exitEmptyBtn = await screen.findByTestId("cram-empty-exit-btn");
        await fireEvent.click(exitEmptyBtn);
        await waitFor(() => expect(document.querySelector('[data-testid="cram-empty-state"]')).toBeNull());
    });

    it("[P1-R9-CARDS-1] 复习页取消制卡后同步清洗撤销栈 history，按撤销绝不复活已取消的废卡", async () => {
        const card0 = makeCard(0);
        const card1 = makeCard(1);
        const card2 = makeCard(2);
        getRiffDueCardsForScope.mockImplementation(async (_scope: string, excluded: string[] = []) => ({
            cards: [card0, card1, card2].filter(c => !excluded.includes(c.cardID)),
        }));

        const ctx = makeCtx();
        render(Review, { ctx, initialScope: "deck:deck-1" });

        // 先评 card-0 -> 推进到 card-1（history 中此时存着包含 [card-0, card-1, card-2] 的队列快照）
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));

        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-1"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

        // 打开「更多」菜单 -> 点「移出复习…」 -> 点「取消制卡」
        const moreBtn = screen.getByRole("button", { name: /t\.review\.tbMore/ });
        await fireEvent.click(moreBtn);
        const retireMenuBtn = await screen.findByText(/t\.review\.retireCard/);
        await fireEvent.click(retireMenuBtn);
        const unmakeConfirmBtn = await screen.findByRole("button", { name: /t\.review\.retireCardConfirm/ });
        getBlockDOM.mockClear();
        await fireEvent.click(unmakeConfirmBtn);

        // 自动推进到 card-2
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-2"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

        // 点击「撤销」回到 card-0，然后再次评 card-0 -> 绝不能复活已被取消制卡的 card-1，必须直接跳过到 card-2！
        getBlockDOM.mockClear();
        const undoBtn = screen.getByRole("button", { name: /t\.review\.undoTitle/ });
        await fireEvent.click(undoBtn);
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
        await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

        getBlockDOM.mockClear();
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(await screen.findByRole("button", { name: /t\.review\.good/ }));
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-2"));
        expect(getBlockDOM).not.toHaveBeenCalledWith("blk-1");
    });

    it("[msg#3893] ReviewCardBody 在普通挖空下渲染 lv-cloze-clickable（💭点击揭晓），交互选择题下禁点且不挂伪点击提示", () => {
        const freeView = render(ReviewCardBody, {
            cardHtml: '<div class="p"><span data-type="mark">答案</span></div>',
            maskedCardHtml: '<div class="p"><mark class="lv-masked" data-type="mark" data-cloze-idx="1" data-real-answer="答案">  </mark></div>',
            showAnswer: false,
            interactiveQuiz: null,
            t: message("t"),
        });
        const freeEl = freeView.container.querySelector(".lv-card-content")!;
        expect(freeEl.classList.contains("lv-masked")).toBe(true);
        expect(freeEl.classList.contains("lv-cloze-clickable")).toBe(true);
        cleanup();

        const choiceView = render(ReviewCardBody, {
            cardHtml: '<div class="p">题目 <span data-type="mark">A</span></div>',
            maskedCardHtml: '<div class="p">题目 <mark class="lv-masked" data-type="mark" data-cloze-idx="1" data-real-answer="A"> </mark></div>',
            showAnswer: false,
            interactiveQuiz: {
                kind: "choice",
                isMultiple: false,
                options: [
                    { key: "A", label: "选项A", isAnswer: true },
                    { key: "B", label: "选项B", isAnswer: false },
                ],
                hasInteractiveWidgets: true,
            } as any,
            t: message("t"),
        });
        const choiceEl = choiceView.container.querySelector(".lv-card-content")!;
        expect(choiceEl.classList.contains("lv-masked")).toBe(true);
        expect(choiceEl.classList.contains("lv-cloze-clickable")).toBe(false);
    });

    it("[msg#3892/msg#3893 闭环] 真实渲染含 [data-node-id][custom-riff-decks] 与普通 <mark>/delimited-qa 的复习卡，单次 pointerdown/mousedown/click 即时揭晓且绝不触发块助手或 MorphPicker", async () => {
        const onEditQuestion = vi.fn();
        const onOpenBlockActions = vi.fn();
        const morphSpy = vi.fn();
        (window as any).lvOpenBlockTypeMorphPicker = morphSpy;
        const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
        const qaSvc = setupEditorQaIntegration({ eventBus: { on: vi.fn(), off: vi.fn() } });

        try {
            // 1. 普通 <span data-type="mark"> 挖空卡（带 data-node-id 与 custom-riff-decks 及 .protyle-attr）
            const card0 = makeCard(0);
            getRiffDueCardsForScope.mockResolvedValue({ cards: [card0] });
            getBlockDOM.mockResolvedValue(
                '<div data-node-id="2026111323-real" data-type="NodeParagraph" class="p" custom-riff-decks="deck-1">先合上笔记，核心作用是 <span data-type="mark">强化提取路径</span>。<div class="protyle-attr">&#8203;</div></div>',
            );

            const ctx1 = makeCtx();
            const view1 = render(Review, { ctx: ctx1, initialScope: "deck:deck-1" });
            await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-0"));
            await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

            qaSvc.scan(document);

            const content1 = view1.container.querySelector(".lv-review .lv-card-content") as HTMLElement;
            expect(content1).toBeTruthy();
            expect(content1.classList.contains("lv-masked")).toBe(true);
            expect(content1.classList.contains("lv-cloze-clickable")).toBe(true);
            expect(view1.container.querySelectorAll(".lv-review .lv-card-badge-pill")).toHaveLength(0);
            expect(content1.querySelectorAll(".protyle-attr")).toHaveLength(0);

            const mark1 = content1.querySelector('span[data-type="mark"]') as HTMLElement;
            expect(mark1).toBeTruthy();
            mark1.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
            mark1.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            mark1.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

            await waitFor(() => expect(content1.textContent).toContain("强化提取路径"));
            expect(view1.container.querySelectorAll(".lv-review .lv-card-badge-pill")).toHaveLength(0);
            expect(document.querySelectorAll(".lv-bam")).toHaveLength(0);
            expect(onOpenBlockActions).not.toHaveBeenCalled();
            expect(onEditQuestion).not.toHaveBeenCalled();
            expect(morphSpy).not.toHaveBeenCalled();
            cleanup();

            // 2. delimited-qa Anki Cloze 挖空卡（带 data-node-id 与 custom-riff-decks）
            const card1 = makeCard(1);
            getRiffDueCardsForScope.mockResolvedValue({ cards: [card1] });
            getBlockDOM.mockResolvedValue(
                '<div data-node-id="2026111323-anki" data-type="NodeParagraph" class="p" custom-riff-decks="deck-1">法国首都是 {{c1::巴黎::首都}}。<div class="protyle-attr">&#8203;</div></div>',
            );

            const ctx2 = makeCtx();
            const view2 = render(Review, { ctx: ctx2, initialScope: "deck:deck-1" });
            await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-1"));
            await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

            qaSvc.scan(document);

            const content2 = view2.container.querySelector(".lv-review .lv-card-content") as HTMLElement;
            expect(content2.classList.contains("lv-cloze-clickable")).toBe(true);
            expect(view2.container.querySelectorAll(".lv-review .lv-card-badge-pill")).toHaveLength(0);

            const mark2 = content2.querySelector("mark.lv-masked") as HTMLElement;
            expect(mark2).toBeTruthy();
            expect(mark2.getAttribute("data-cloze-idx")).toBe("1");
            expect(mark2.getAttribute("data-real-answer")).toBe("巴黎");
            mark2.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
            mark2.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            mark2.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

            await waitFor(() => expect(content2.textContent).toContain("巴黎"));
            expect(document.querySelectorAll(".lv-bam")).toHaveLength(0);
            expect(onOpenBlockActions).not.toHaveBeenCalled();
            expect(morphSpy).not.toHaveBeenCalled();
            cleanup();

            // 3. allowClozeReveal = false（交互式选择题含 mark）时不展示可点揭晓态，点击不揭晓也不触发块助手
            const card2 = makeCard(2);
            getRiffDueCardsForScope.mockResolvedValue({ cards: [card2] });
            getBlockAttrs.mockResolvedValue({ "custom-exam-type": "single", "custom-exam-answer": "A" });
            getBlockDOM.mockResolvedValue(
                '<div data-node-id="2026111323-choice" data-type="NodeList" class="list" custom-riff-decks="deck-1"><div class="p">题干 <span data-type="mark">不可点答案</span></div><div data-type="NodeListItem" class="li"><div class="p">A. 选项一</div></div><div data-type="NodeListItem" class="li"><div class="p">B. 选项二</div></div><div class="protyle-attr">&#8203;</div></div>',
            );

            const ctx3 = makeCtx();
            const view3 = render(Review, { ctx: ctx3, initialScope: "deck:deck-1" });
            await waitFor(() => expect(getBlockDOM).toHaveBeenCalledWith("blk-2"));
            await waitFor(() => expect((screen.getByTestId("review-reveal-btn") as HTMLButtonElement).disabled).toBe(false));

            qaSvc.scan(document);

            const content3 = view3.container.querySelector(".lv-review .lv-card-content") as HTMLElement;
            expect(content3.classList.contains("lv-masked")).toBe(true);
            expect(content3.classList.contains("lv-cloze-clickable")).toBe(false);
            expect(view3.container.querySelectorAll(".lv-review .lv-card-badge-pill")).toHaveLength(0);

            const mark3 = content3.querySelector('span[data-type="mark"]') as HTMLElement;
            expect(mark3).toBeTruthy();
            mark3.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
            mark3.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            mark3.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

            expect(mark3.classList.contains("lv-step-revealed")).toBe(false);
            expect(content3.textContent).not.toContain("不可点答案");
            expect(screen.queryByRole("button", { name: /t\.review\.good/ })).toBeNull();
            expect(document.querySelectorAll(".lv-bam")).toHaveLength(0);
            expect(onOpenBlockActions).not.toHaveBeenCalled();
            expect(morphSpy).not.toHaveBeenCalled();
        } finally {
            qaSvc.dispose();
            leaderDispose();
            delete (window as any).lvOpenBlockTypeMorphPicker;
        }
    });
});
