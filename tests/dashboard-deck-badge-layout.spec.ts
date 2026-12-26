import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import Dashboard from "../src/ui/dashboard.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    addRiffCards: vi.fn(),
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
    createRiffDeck: mocks.createRiffDeck,
    renameRiffDeck: mocks.renameRiffDeck,
    removeRiffDeck: mocks.removeRiffDeck,
    addRiffCards: mocks.addRiffCards,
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
    confirmDialog: vi.fn(),
    confirmDialogBool: vi.fn(async () => true),
}));

function makeDashboardCtx() {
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
        getAIBatches: () => [],
        getLeechCards: () => [],
        rewriteWithAI: vi.fn(),
        writeReportDoc: vi.fn(async () => undefined),
        getExamCountdown: () => null,
        getXpEnabled: () => false,
        getHeatmapWeeks: () => 4,
        getSessionState: () => ({
            date: localToday,
            counters: { new: 0, review: 0, forget: 0, skip: 0 },
            completed: false,
            endReason: null,
        }),
        clearSessionState: vi.fn(),
        getDeepStatsOpen: () => false,
        setDeepStatsOpen: vi.fn(),
    } as any;
}

describe("首页卡组行生态徽章窄屏不竖向挤压（T-2054）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确认" } },
        });
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d-long", name: "小驴考试/【示例】职业资格与中级考试全面题库", size: 3 },
            { id: "d-second", name: "小驴考试/【示例】基础学习题库", size: 33 },
        ]);
        mocks.getRiffCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
        mocks.dueGet.mockResolvedValue({
            unreviewedCount: 0,
            unreviewedNewCardCount: 0,
            unreviewedOldCardCount: 0,
            cards: [],
        });
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(cleanup);

    it("生态徽章降为独立弱色小 chip，名称与计数同排且不挤压标题", async () => {
        const { container } = render(Dashboard, { ctx: makeDashboardCtx() });
        await screen.findByText("【示例】职业资格与中级考试全面题库");

        const row = container.querySelector(".lv-today-deck--nested") as HTMLElement;
        expect(row).toBeTruthy();
        const mainBtn = row.querySelector(".lv-today-deck-main-btn") as HTMLElement;
        const name = mainBtn.querySelector(".lv-today-deck-name") as HTMLElement;
        const count = row.querySelector(".lv-today-deck-count") as HTMLElement;
        const badge = row.querySelector(".lv-eco") as HTMLElement;

        expect(name).toBeTruthy();
        expect(badge).toBeTruthy();
        expect(count).toBeTruthy();
        // 徽章文字保持完整中文（不是逐字拆开的多行节点）
        expect(badge.textContent?.replace(/\s+/g, "")).toBe("小驴考试");
        // 名称与计数同排，徽章降到下一层弱色 chip，不再塞进主按钮
        expect(mainBtn.parentElement).toBe(row);
        expect(count.parentElement).toBe(row);
        expect(mainBtn.nextElementSibling).toBe(count);
        expect(mainBtn.querySelector(".lv-eco")).toBeNull();
        expect(badge.parentElement).toBe(row);
        // 徽章为单一 chip（图标 + 完整文案），无嵌套竖排 span
        expect(badge.querySelectorAll("span").length).toBe(0);
    });

    it("样式锁定：徽章弱色 nowrap 省略，标题保留省略号收缩", () => {
        const dashSrc = fs.readFileSync(
            path.resolve(import.meta.dirname, "../src/ui/dashboard.svelte"),
            "utf8",
        );

        const scss = fs.readFileSync(path.resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        expect(scss).toMatch(
            /\.lv-eco\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/,
        );
        expect(dashSrc).toMatch(
            /\.lv-today-deck-name\s*\{[^}]*min-width:\s*0;[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/,
        );
    });
});
