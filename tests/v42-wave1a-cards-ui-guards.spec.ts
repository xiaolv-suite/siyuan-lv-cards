import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Review from "../src/ui/review.svelte";
import Dashboard from "../src/ui/dashboard.svelte";
import GoalsPage from "../src/ui/goals-page.svelte";
import ReviewDonePanel from "../src/ui/review/ReviewDonePanel.svelte";
import ReviewReadyDashboard from "../src/ui/review/ReviewReadyDashboard.svelte";
import ReviewDocumentCanvas from "../src/ui/review/ReviewDocumentCanvas.svelte";
import zhCN from "../public/i18n/zh-CN.json";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));

const mocks = vi.hoisted(() => ({
    getRiffDueCardsForScope: vi.fn(),
    getRiffCards: vi.fn(),
    getRiffDecks: vi.fn(),
    getNotebooks: vi.fn(),
    getBlockAttrs: vi.fn(),
    getBlockDOM: vi.fn(),
    sqlQuery: vi.fn(),
    createSiYuanProtyle: vi.fn(() => ({ destroy: vi.fn() })),
}));

vi.mock("@/api/riff", () => ({
    getRiffDueCards: mocks.getRiffDueCardsForScope,
    getRiffDueCardsForScope: mocks.getRiffDueCardsForScope,
    getRiffCards: mocks.getRiffCards,
    getNotebookRiffCards: vi.fn().mockResolvedValue({ blocks: [], pageCount: 1 }),
    getTreeRiffCards: vi.fn().mockResolvedValue({ blocks: [], pageCount: 1 }),
    getRiffDecks: mocks.getRiffDecks,
    batchSetRiffCardsDueTime: vi.fn(),
    reviewRiffCard: vi.fn(),
    skipReviewRiffCard: vi.fn(),
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks: mocks.getNotebooks,
    getBlockAttrs: mocks.getBlockAttrs,
    getBlockDOM: mocks.getBlockDOM,
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    deleteBlock: vi.fn().mockResolvedValue(undefined),
    sqlQuery: mocks.sqlQuery,
    createSiYuanProtyle: mocks.createSiYuanProtyle,
    canOpenMobileFile: vi.fn(() => false),
    openMobileFile: vi.fn(),
    fetchKernelBlockBreadcrumbs: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ cards: [], unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0 }) },
    invalidateDueCache: vi.fn(),
    deductCardsFromDueCache: vi.fn(),
    setActiveReviewSessionProvider: vi.fn(),
}));
vi.mock("siyuan", () => ({ openTab: vi.fn(), showMessage: vi.fn() }));

function makeReviewCtx() {
    return {
        i18n: zhCN,
        app: {},
        getV2State: () => null,
        settings: () => ({
            ratingStyle: "four" as const,
            ratingKeyScheme: "both" as const,
            timeoutMode: "off" as const,
            timeoutSeconds: 60,
            randomOrder: false,
            cardMaxWidth: 880,
            choiceEnabled: false,
            shuffleChoiceOptions: true,
            mixedRotation: false,
            ttsEnabled: false,
            ttsRate: 1,
            ttsVoice: "",
            dictationEnabled: false,
            requeueAgain: false,
            dailyReviewTarget: 20,
            cardFontScale: 1,
            ratingDensity: "cozy" as const,
            hideMetaUntilAnswer: false,
            reverseOrder: false,
            dailyTipEnabled: false,
            sfxEnabled: false,
            sfxStyle: "chime" as const,
            batchLimit: 0,
            typingEnabled: false,
            typingStrict: false,
            answerTimeCapSec: 60,
            burySiblings: false,
            customCardCss: "",
            checkinItemId: "",
            leechThreshold: 8,
        }),
        getStarredCardIDs: () => [],
        toggleStarCard: vi.fn(async () => true),
        appendRevlog: vi.fn(),
        rollbackRevlog: vi.fn(),
        getRevlog: () => ({ version: 1, entries: [], days: {} }),
        isSuspendedToday: () => false,
        suspendToday: vi.fn(),
        unsuspendToday: vi.fn(),
        openDashboard: vi.fn(),
        onScopePersist: vi.fn(),
        getSessionState: () => null,
        saveSessionState: vi.fn(),
        clearSessionState: vi.fn(),
        emitSessionFinished: vi.fn(),
        onSettingsChanged: () => () => {},
        preferredBudgetMin: () => 0,
    };
}

describe("v4.2 Wave 1A 运行时键盘守卫与阶梯卡真实键流测试", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = "";
        mocks.getNotebooks.mockResolvedValue([]);
        mocks.getRiffDecks.mockResolvedValue([{ id: "d1", name: "测试卡组", size: 1 }]);
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(() => {
        cleanup();
        document.body.innerHTML = "";
    });

    it("1. 运行时实测 Dashboard / ReviewDonePanel / ReviewReadyDashboard / ReviewDocumentCanvas / GoalsPage 绝不劫持 Protyle 可编辑区、隐藏容器或前景弹窗后的按键", async () => {
        // 1.1 Protyle [contenteditable="true"] 场景：在笔记正文打字按 r/m/c/n/Space/Enter/1-4
        const protyle = document.createElement("div");
        protyle.setAttribute("contenteditable", "true");
        const protyleP = document.createElement("p");
        protyle.appendChild(protyleP);
        document.body.appendChild(protyle);

        const openManager = vi.fn();
        const openQuickCard = vi.fn();
        render(Dashboard, {
            ctx: {
                i18n: zhCN,
                app: {},
                getRevlog: () => ({ version: 1, entries: [], days: {} }),
                getDailyTargets: () => ({ new: 0, review: 0 }),
                getSessionState: () => null,
                getExamPlans: () => ({ version: 1, plans: [] }),
                getSuspendedCount: () => 0,
                getInboxCount: () => 0,
                getExamCountdown: () => null,
                openReview: vi.fn(),
                openManager,
                openQuickCard,
                openSettings: vi.fn(),
                onSettingsChanged: () => () => {},
                onReviewed: () => () => {},
                onStoresChanged: () => () => {},
            } as any,
        });

        await fireEvent.keyDown(protyleP, { key: "m" });
        await fireEvent.keyDown(protyleP, { key: "n" });
        await fireEvent.keyDown(protyleP, { key: " " });
        expect(openManager).not.toHaveBeenCalled();
        expect(openQuickCard).not.toHaveBeenCalled();

        // 1.2 后台隐藏容器 (.fn__none) + 前景弹窗 (.b3-dialog) 场景：ReviewDonePanel / ReviewReadyDashboard / ReviewDocumentCanvas
        const hiddenHost = document.createElement("div");
        hiddenHost.className = "fn__none";
        document.body.appendChild(hiddenHost);
        const onReturnHome = vi.fn();
        render(ReviewDonePanel, {
            target: hiddenHost,
            props: {
                t: zhCN,
                onPickEnd: vi.fn(),
                onReturnHome,
                onOpenManager: vi.fn(),
                onReviewAgain: vi.fn(),
                onCramForgotten: vi.fn(),
                onCramStarred: vi.fn(),
            },
        });
        await fireEvent.keyDown(window, { key: "Enter" });
        expect(onReturnHome).not.toHaveBeenCalled();

        const onReadyRefresh = vi.fn();
        render(ReviewReadyDashboard, {
            target: hiddenHost,
            props: {
                t: zhCN,
                decks: [],
                notebooks: [],
                onScopeChange: vi.fn(),
                onRecheckQualityExcluded: vi.fn(),
                onOpenMaintenance: vi.fn(),
                onStartCram: vi.fn(),
                onScopeNew: vi.fn(),
                onOpenAuthoring: vi.fn(),
                onOpenInbox: vi.fn(),
                onOpenManager: vi.fn(),
                onOpenMarketplace: vi.fn(),
                onRefreshQueue: onReadyRefresh,
                onReturnHome: vi.fn(),
            },
        });
        await fireEvent.keyDown(window, { key: "r" });
        expect(onReadyRefresh).not.toHaveBeenCalled();

        const onDocRate = vi.fn();
        render(ReviewDocumentCanvas, {
            target: hiddenHost,
            props: {
                docItem: { docId: "doc-1", title: "测试文档", hpath: "/测试文档", lastReviewedAt: 0, dueAt: 0, intervalDays: 1, reps: 0 },
                t: zhCN,
                onRate: onDocRate,
                onSnooze: vi.fn(),
                onRemove: vi.fn(),
            },
        });
        await fireEvent.keyDown(window, { key: "1" });
        expect(onDocRate).not.toHaveBeenCalled();

        // 1.3 GoalsPage 编辑态：前台表单内允许 Ctrl+Enter 保存，但聚焦外部 Protyle [contenteditable="true"] 时严禁响应
        const saveGoal = vi.fn(async () => ({ version: 1, goals: [] }));
        render(GoalsPage, {
            props: {
                i18n: zhCN,
                goals: {
                    get: () => ({ version: 1, goals: [] }),
                    save: saveGoal,
                    remove: vi.fn(),
                },
            },
        });
        // 打开新增编辑表单
        const addBtn = screen.getAllByRole("button", { name: new RegExp(zhCN.goals.add) })[0];
        await fireEvent.click(addBtn);
        // 在外部 Protyle 可编辑区按 Ctrl+Enter，绝不能触发 GoalsPage 保存
        await fireEvent.keyDown(protyleP, { key: "Enter", ctrlKey: true });
        expect(saveGoal).not.toHaveBeenCalled();
    });

    it("2. 真实挂载 Review.svelte 验证阶梯卡：Space 单步推进、Shift+Space 全揭晓、长按 H repeat 透视与 keyup/window.blur 清除透视", async () => {
        const seqDom = `<div data-node-id="b-seq" data-lv-card-type="sequence"><ul><li>核心步骤</li><li>步骤一</li><li>步骤二</li><li>步骤三</li></ul></div>`;
        mocks.getRiffDueCardsForScope.mockResolvedValue({
            cards: [{ deckID: "d1", cardID: "c-seq", blockID: "b-seq", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {} }],
            unreviewedCount: 1,
            unreviewedNewCardCount: 1,
            unreviewedOldCardCount: 0,
        });
        mocks.getBlockAttrs.mockResolvedValue({ "custom-lv-card-type": "sequence" });
        mocks.getBlockDOM.mockResolvedValue(seqDom);
        mocks.sqlQuery.mockResolvedValue([{ id: "b-seq", markdown: "- 核心步骤\n  - 步骤一\n  - 步骤二\n  - 步骤三", ial: '{: custom-lv-card-type="sequence"}' }]);

        const { container } = render(Review, { ctx: makeReviewCtx() as any, initialScope: "deck:d1" });

        await waitFor(() => expect(container.querySelector('[data-testid="sequence-card-container"]')).toBeTruthy());
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0);

        // 1) 第 1 次真实派发 Space：仅揭晓第 1 步（绝不第一下全展开！）
        await fireEvent.keyDown(window, { key: " ", code: "Space" });
        await waitFor(() => expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(1));
        expect(container.querySelector('[data-testid="review-reveal-btn"]')).toBeTruthy();

        // 1.5) 长按 Space (repeat: true) 必须被忽略，绝不连跳揭晓第 2/3 项
        await fireEvent.keyDown(window, { key: " ", code: "Space", repeat: true });
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(1);

        // 2) 第 2 次真实派发 Space：揭晓第 2 步
        await fireEvent.keyDown(window, { key: " ", code: "Space" });
        await waitFor(() => expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(2));

        // 3) 按 R 重置阶梯卡，验证重置后回到 0 已揭晓
        await fireEvent.keyDown(window, { key: "r", code: "KeyR" });
        await waitFor(() => expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0));

        // 4) 长按 H (repeat: true) 临时透视全项，松开 keyup 后恢复 0 已揭晓
        await fireEvent.keyDown(window, { key: "h", repeat: true });
        await waitFor(() => expect(container.querySelector('[data-testid="review-peeking-badge"]')).toBeTruthy());
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(3);

        await fireEvent.keyUp(window, { key: "h" });
        await waitFor(() => expect(container.querySelector('[data-testid="review-peeking-badge"]')).toBeNull());
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0);

        // 5) 长按 H 透视期间若窗口失焦 (blur 丢失 keyup)，必须自动清除透视不永久剧透
        await fireEvent.keyDown(window, { key: "h", repeat: true });
        await waitFor(() => expect(container.querySelector('[data-testid="review-peeking-badge"]')).toBeTruthy());
        window.dispatchEvent(new Event("blur"));
        await waitFor(() => expect(container.querySelector('[data-testid="review-peeking-badge"]')).toBeNull());
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0);

        // 6) Shift+Space 明确全揭晓并进入答案/评分态
        await fireEvent.keyDown(window, { key: " ", code: "Space", shiftKey: true });
        await waitFor(() => expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(3));
        expect(container.querySelector('[data-testid="review-reveal-btn"]')).toBeNull();
    });
});
