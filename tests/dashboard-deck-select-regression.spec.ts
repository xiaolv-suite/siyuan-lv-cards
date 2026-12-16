import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import Dashboard from "../src/ui/dashboard.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    dueGet: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({
    Menu: class { addItem() {} addSeparator() {} open() {} },
    showMessage: vi.fn(),
    openTab: vi.fn(),
}));
vi.mock("@/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    getRiffCards: mocks.getRiffCards,
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    addRiffCards: vi.fn(),
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: mocks.dueGet },
    invalidateDueCache: vi.fn(),
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks: vi.fn().mockResolvedValue([]),
    sqlQuery: mocks.sqlQuery,
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    createNotebook: vi.fn(),
    createDocWithMd: vi.fn(),
}));
vi.mock("@/libs/dialog", () => ({
    confirmDialog: vi.fn(async () => true),
    confirmDialogBool: vi.fn(async () => true),
}));

function makeDashboardCtx(overrides: Record<string, any> = {}) {
    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    return {
        i18n: zh,
        app: {},
        openDoc: vi.fn(),
        getRevlog: () => ({ version: 1, entries: [], days: {} }),
        getV2Status: () => ({ state: "Active", version: "3.9.0" }),
        getDailyTargets: () => ({ new: 10, review: 20 }),
        openReview: vi.fn(),
        openReviewScope: vi.fn(),
        openQuickCard: vi.fn(),
        openManagerDeck: vi.fn(),
        openManager: vi.fn(),
        openOnboarding: vi.fn(),
        openHubTab: vi.fn(),
        openDeckPicker: vi.fn(),
        getAIBatches: () => [],
        getLeechCards: () => [],
        rewriteWithAI: vi.fn(),
        writeReportDoc: vi.fn(async () => undefined),
        getExamCountdown: () => null,
        getXpEnabled: () => false,
        getHeatmapWeeks: () => 4,
        getSessionState: () => ({
            date: localToday,
            counters: { new: 2, review: 3, forget: 0, skip: 0 },
            completed: false,
            endReason: null,
        }),
        clearSessionState: vi.fn(),
        getDeepStatsOpen: () => false,
        setDeepStatsOpen: vi.fn(),
        ...overrides,
    } as any;
}

describe("总览 hero「选择卡组」回归：点击必须打开卡组选择并进入复习流程", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确认" } },
        });
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "法考民法", size: 12 },
            { id: "d2", name: "学术英语", size: 8 },
        ]);
        mocks.getRiffCards.mockResolvedValue({ blocks: [], total: 20, pageCount: 1 });
        mocks.dueGet.mockResolvedValue({ unreviewedCount: 5, unreviewedNewCardCount: 2, unreviewedOldCardCount: 3, cards: [] });
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(cleanup);

    it("点击 hero 内的「选择卡组」按钮立即调用 openDeckPicker（不再静默 scrollIntoView）", async () => {
        const ctx = makeDashboardCtx();
        const { container } = render(Dashboard, { ctx });
        await screen.findByText("法考民法");
        const hero = container.querySelector(".lv-hero") as HTMLElement;
        const pickBtn = Array.from(hero.querySelectorAll("button")).find((b) => b.textContent?.includes("选择卡组")) as HTMLButtonElement;
        expect(pickBtn).toBeTruthy();
        await fireEvent.click(pickBtn);
        expect(ctx.openDeckPicker).toHaveBeenCalledTimes(1);
        expect(ctx.openHubTab).not.toHaveBeenCalled();
    });

    it("宿主未注入 openDeckPicker 时回退到卡组页签，保证点击有可见反馈", async () => {
        const ctx = makeDashboardCtx({ openDeckPicker: undefined });
        const { container } = render(Dashboard, { ctx });
        await screen.findByText("法考民法");
        const hero = container.querySelector(".lv-hero") as HTMLElement;
        const pickBtn = Array.from(hero.querySelectorAll("button")).find((b) => b.textContent?.includes("选择卡组")) as HTMLButtonElement;
        expect(pickBtn).toBeTruthy();
        await fireEvent.click(pickBtn);
        expect(ctx.openHubTab).toHaveBeenCalledWith("decks");
    });
});
