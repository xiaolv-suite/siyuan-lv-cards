import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Hub from "../src/ui/hub.svelte";
import i18n from "../public/i18n/zh-CN.json";
import { emptyRevlog } from "../src/core/revlog";

const mocks = vi.hoisted(() => ({ getRiffCards: vi.fn(), getRiffCardsByBlockIDs: vi.fn(), getBlockDOM: vi.fn() }));
vi.mock("../src/api/riff", () => ({
    getRiffCards: mocks.getRiffCards, getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    getRiffDecks: vi.fn(async () => []), getRiffDueCards: vi.fn(), removeRiffCards: vi.fn(), resetRiffCards: vi.fn(),
}));
vi.mock("../src/api/siyuan", () => ({ getBlockDOM: mocks.getBlockDOM, sqlQuery: vi.fn(async () => []) }));
vi.mock("../src/api/due-shared", () => ({
    dueCache: { get: vi.fn(async () => ({ unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0, cards: [] })) },
    invalidateDueCache: vi.fn(),
}));
vi.mock("../src/api/flashcardV2", () => ({ getFlashcardStatistics: vi.fn(), summarizeStatistics: vi.fn() }));
vi.mock("../src/libs/dialog", () => ({ confirmDialog: vi.fn() }));

function context() {
    const scan = vi.fn(async () => ({ items: [{ blockID: "card-a", md: "==只有答案==" }] }));
    const saveBlockContent = vi.fn(async () => true);
    const props = {
        i18n,
        initialTab: "maintenance",
        dashboardBase: {
            i18n, app: {}, getRevlog: emptyRevlog, getV2Status: () => null,
            getDailyTargets: () => ({ new: 0, review: 0 }), openReview: vi.fn(), openOnboarding: vi.fn(),
            getAIBatches: () => [], getLeechCards: () => [], rewriteWithAI: vi.fn(),
            writeReportDoc: vi.fn(), getExamCountdown: () => null, getXpEnabled: () => false, getHeatmapWeeks: () => 4,
        },
        managerCtx: {
            i18n, app: {}, savedFilters: () => [], saveFilter: vi.fn(), deleteFilter: vi.fn(),
            getLeechCards: () => [], isNewBlock: () => false, getLapsesMap: () => ({}), getDueBlockIDs: async () => [],
            blockContent: async (id: string) => `原文 ${id}`, saveBlockContent,
        },
        exam: null, inbox: null,
        goals: { get: () => ({ version: 1, goals: [] }), save: vi.fn(), remove: vi.fn() },
        maintenance: {
            scan, previewRepair: vi.fn(), applyRepair: vi.fn(), suspendToday: vi.fn(), unsuspendToday: vi.fn(),
            isSuspendedToday: () => false, openSource: vi.fn(), openCard: vi.fn(),
        },
        recovery: { load: vi.fn(async () => ({ aiJobs: [], inboxCount: 0, suspendedCount: 1, session: null })) },
    };
    return { props: props as any, scan, saveBlockContent };
}

describe("hub navigation boundaries", () => {
    beforeEach(() => {
        mocks.getRiffCards.mockReset().mockResolvedValue({ blocks: [{ id: "card-b", content: "另一张卡面 B" }], total: 1, pageCount: 1 });
        mocks.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ blocks: [{ id: "card-a", content: "需要修复的卡面 A" }] });
        mocks.getBlockDOM.mockReset().mockResolvedValue("");
    });
    afterEach(cleanup);

    it("opens maintenance from the recovery center in simple mode", async () => {
        const host = context();
        render(Hub, { ...host.props, initialTab: "recovery", uiMode: "simple" });
        await fireEvent.click(await screen.findByRole("button", { name: i18n.recoveryCenter.openMaintenance }));
        await waitFor(() => expect(host.scan).toHaveBeenCalledOnce(), { timeout: 3000 });
        expect(await screen.findByRole("button", { name: i18n.maintenance.editCard })).toBeTruthy();
    });

    it("returns to maintenance only after saving the card opened from that page", async () => {
        const host = context();
        render(Hub, host.props);
        await fireEvent.click(await screen.findByRole("button", { name: i18n.maintenance.editCard }));
        await screen.findByRole("dialog");
        await fireEvent.click(screen.getByRole("button", { name: i18n.manager.close, exact: true }));
        await fireEvent.click(await screen.findByRole("button", { name: /另一张卡面 B/ }));
        await fireEvent.click(screen.getByRole("button", { name: i18n.editor.edit, exact: true }));
        const editor = await screen.findByRole("textbox", { name: i18n.editor.inputLabel });
        await fireEvent.input(editor, { target: { value: "另一张新题面 ==答案==" } });
        await new Promise(resolve => setTimeout(resolve, 220));
        await fireEvent.click(screen.getByRole("button", { name: i18n.editor.save, exact: true }));
        await waitFor(() => expect(host.saveBlockContent).toHaveBeenCalledWith("card-b", "另一张新题面 ==答案=="));
        await waitFor(() => expect(screen.queryByRole("textbox", { name: i18n.editor.inputLabel })).toBeNull());
        expect(host.scan).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it("maps the learning entry to the R54 recap/plans/calendar facets", async () => {
        const host = context();
        render(Hub, { ...host.props, initialTab: "learning" });
        expect(await screen.findByRole("tab", { name: "学习回顾" }, { timeout: 12000 })).toBeTruthy();
        expect(await screen.findByRole("tab", { name: "目标与计划" }, { timeout: 12000 })).toBeTruthy();
        expect(await screen.findByRole("tab", { name: "学习日历" }, { timeout: 12000 })).toBeTruthy();
    }, 15000);

    it("clears a target deck and lands on decks view when the library (卡组) navigation is selected", async () => {
        const host = context();
        host.props.recovery.load = async () => ({
            aiJobs: [{ id: "job", status: "importing", pending: 1, failed: 0, created: 0, source: "来源", canReview: false, needsWriteCheck: true, deckID: "deck-x" }],
            inboxCount: 0, suspendedCount: 0, session: null,
        });
        render(Hub, { ...host.props, initialTab: "recovery" });
        await fireEvent.click(await screen.findByRole("button", { name: `${i18n.recoveryCenter.openTargetDeck}：来源` }));
        await waitFor(() => expect(mocks.getRiffCards).toHaveBeenCalledWith("deck-x", 1, 20));
        expect(i18n.hubPrimaryLibrary).toBe("卡组");
        await fireEvent.click(screen.getAllByRole("button", { name: i18n.hubPrimaryLibrary, exact: true })[0]);
        // 默认直接落地「卡组管理」主列表视图，而非「闪卡明细」
        expect(await screen.findByRole("region", { name: i18n.deckManagerTitle })).toBeTruthy();
        await waitFor(() => expect(mocks.getRiffCards).toHaveBeenCalledWith("", 1, 1));
    });

    it("阶段 B U1：将维护归属卡库、收件箱归属制卡、恢复归属今日，学习下只保留目标回顾与考试", () => {
        const host = context();
        host.props.inbox = {
            get: () => ({ version: 1, items: [] }),
            subscribe: () => () => {},
            add: vi.fn(),
            setStatus: vi.fn(),
            remove: vi.fn(),
            loadSourcesForCards: vi.fn(),
            completeCards: vi.fn(),
        };
        const view = render(Hub, { ...host.props, initialTab: "maintenance" });
        const libSubnav = view.container.querySelector("nav.lv-hub-subnav")!;
        expect(libSubnav.getAttribute("aria-label")).toBe(i18n.hubPrimaryLibrary);
        expect(libSubnav.textContent).toContain(i18n.hubTabMaintenance);
        view.unmount();

        const view2 = render(Hub, { ...host.props, initialTab: "learning" });
        expect(view2.container.querySelector("nav.lv-hub-subnav")).toBeNull();
        view2.unmount();

        const view3 = render(Hub, {
            ...host.props,
            initialTab: "learning",
            exam: {
                getPlans: () => [],
                subscribe: () => () => {},
            },
        });
        const learnSubnav = view3.container.querySelector("nav.lv-hub-subnav")!;
        expect(learnSubnav.textContent).toContain(i18n.hubPrimaryLearning);
        expect(learnSubnav.textContent).toContain(i18n.hubTabExam);
        expect(learnSubnav.textContent).not.toContain(i18n.hubTabInbox);
        expect(learnSubnav.textContent).not.toContain(i18n.hubTabMaintenance);
        expect(learnSubnav.textContent).not.toContain(i18n.hubTabRecovery);
        view3.unmount();
    });

    it("无参数首开工作台直接落地「今日」闪卡中心主页，且保留显式 decks/library/today 深链", async () => {
        const host = context();
        const defaultProps = { ...host.props };
        delete defaultProps.initialTab;

        // 1. 不点击任何导航：无参首开直接呈现「今日」总览主页（非卡组管理）
        const defaultView = render(Hub, defaultProps);
        await waitFor(() => {
            const activePrimary = defaultView.container.querySelector(".lv-r54-sidebar [aria-selected='true']");
            expect(activePrimary?.textContent).toContain(i18n.hubPrimaryToday);
        });
        expect(defaultView.container.querySelector(".lv-pagehead, .lv-first-use")).toBeTruthy();
        expect(defaultView.container.querySelector(".lv-deck-manager")).toBeNull();
        defaultView.unmount();

        // 2. 显式 decks / library 深链仍直接落地「卡组管理」
        const decksView = render(Hub, { ...host.props, initialTab: "decks" });
        expect(await screen.findByRole("region", { name: i18n.deckManagerTitle })).toBeTruthy();
        decksView.unmount();

        const todayView = render(Hub, { ...host.props, initialTab: "today" });
        expect(todayView.container.querySelector(".lv-pagehead, .lv-first-use")).toBeTruthy();
        todayView.unmount();
    });

    it("左侧主导航包含独立「统计」菜单，支持从侧栏与今日直达入口切换并渲染分析页", async () => {
        const host = context();
        const view = render(Hub, { ...host.props, initialTab: "today" });
        const statsTab = await screen.findByRole("tab", { name: i18n.hubPrimaryStats });
        expect(statsTab).toBeTruthy();

        // 今日页保留轻量紧凑「查看学习统计」入口
        const jumpBtn = await screen.findByTestId("dashboard-view-stats-btn");
        await fireEvent.click(jumpBtn);

        await waitFor(() => {
            const activePrimary = view.container.querySelector(".lv-r54-sidebar [aria-selected='true']");
            expect(activePrimary?.textContent).toContain(i18n.hubPrimaryStats);
            expect(view.container.querySelector("#lv-stats-page")).toBeTruthy();
        });
        expect(view.container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeTruthy();
    });
});
