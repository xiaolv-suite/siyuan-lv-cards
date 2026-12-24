import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { emptyRevlog, localDate } from "../src/core/revlog";
import Dashboard from "../src/ui/dashboard.svelte";
import StatsPage from "../src/ui/stats-page.svelte";
import LvHeatmap from "../src/ui/kit/LvHeatmap.svelte";
import LvCalendar from "../src/ui/kit/LvCalendar.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    dueGet: vi.fn(),
    sqlQuery: vi.fn(),
}));

vi.mock("siyuan", () => ({
    openTab: vi.fn(),
    showMessage: vi.fn(),
}));
vi.mock("@/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    getRiffCards: mocks.getRiffCards,
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: mocks.dueGet },
}));
vi.mock("@/api/siyuan", () => ({
    sqlQuery: mocks.sqlQuery,
}));

function makeRevlogWithHistory() {
    const revlog = emptyRevlog();
    const now = Date.now();
    const today = localDate(now);
    const yesterday = localDate(now - 86400000);
    revlog.days[today] = { new: 3, review: 12, forget: 1 };
    revlog.days[yesterday] = { new: 2, review: 8, forget: 0 };
    for (let cardIdx = 0; cardIdx < 4; cardIdx++) {
        const baseTs = now - 15 * 86400000 + cardIdx * 1000;
        for (const [step, dayOffset] of [0, 1, 4, 9].entries()) {
            revlog.entries.push({
                ts: baseTs + dayOffset * 86400000,
                cardID: `c-${cardIdx}`,
                deckID: "d1",
                blockID: `b-${cardIdx}`,
                rating: step === 2 && cardIdx === 0 ? 1 : 3,
                dur: 4000,
                source: "plugin",
            });
        }
    }
    return revlog;
}

function makeCtx(overrides: Record<string, any> = {}) {
    const revlog = makeRevlogWithHistory();
    return {
        i18n: zh,
        app: {},
        openDoc: vi.fn(),
        getRevlog: () => revlog,
        getV2Status: () => null,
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
        getHeatmapWeeks: () => 17,
        getErrorReasonStats: () => [],
        ...overrides,
    } as any;
}

describe("小驴闪卡：今日页瘦身、独立「统计」菜单与雾靛（Mist Indigo）分析 UI 整改", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([{ id: "d1", name: "法考核心", size: 24 }]);
        mocks.getRiffCards.mockResolvedValue({
            blocks: [
                { id: "b1", riffCard: { due: `${localDate(Date.now() + 86400000)}T09:00:00`, state: 2 } },
                { id: "b2", riffCard: { due: `${localDate(Date.now() + 2 * 86400000)}T09:00:00`, state: 2 } },
            ],
            total: 24,
            pageCount: 1,
        });
        mocks.dueGet.mockResolvedValue({
            unreviewedCount: 5,
            unreviewedNewCardCount: 2,
            unreviewedOldCardCount: 3,
            cards: [],
        });
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(cleanup);

    it("今日页（Dashboard）移除全部重型分析卡片与深度统计开关，仅保留轻量直达「统计」入口", async () => {
        const ctx = makeCtx();
        const { container } = render(Dashboard, { ctx });
        await screen.findByText("法考核心");

        expect(container.querySelector(".lv-heatmap-wrap")).toBeNull();
        expect(container.querySelector(".lv-cal-grid")).toBeNull();
        expect(container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeNull();
        expect(container.querySelector(".lv-curve")).toBeNull();
        expect(container.querySelector(".lv-deep-toggle")).toBeNull();

        const jumpBtn = screen.getByTestId("dashboard-view-stats-btn");
        expect(jumpBtn.textContent).toContain("查看学习统计");
        await fireEvent.click(jumpBtn);
        expect(ctx.openHubTab).toHaveBeenCalledWith("stats");
    });

    it("统计页（StatsPage）渲染 4 指标概览、分段筛选、全年雾靛热力图、学习日历、7/14日负载与保持曲线", async () => {
        const ctx = makeCtx();
        const { container } = render(StatsPage, { ctx });

        // 顶部 4 指标条 + 分段筛选胶囊
        expect(container.querySelectorAll(".lv-stats-kpi")).toHaveLength(4);
        const filterTabs = screen.getAllByRole("tab");
        expect(filterTabs.map(el => el.textContent?.trim())).toEqual(["全部视图", "热力与日历", "到期预报", "记忆与难点"]);

        // 热力图默认按 52 周铺满宽度展示，消除了左上角缩团空洞
        await waitFor(() => expect(container.querySelectorAll(".lv-cell").length).toBeGreaterThanOrEqual(364));
        expect(container.querySelector(".lv-heatmap--fluid")).toBeTruthy();

        // 7日负载预报与平滑切换
        const smoothBtn = await screen.findByTestId("dashboard-smooth-toggle-btn");
        await fireEvent.click(smoothBtn);
        expect(smoothBtn.getAttribute("aria-pressed")).toBe("true");

        // 学习日历 + 14天到期预测 + 记忆保持曲线
        await waitFor(() => expect(container.querySelector(".lv-cal-grid")).toBeTruthy());
        expect(container.querySelectorAll(".lv-forecast-track i").length).toBeGreaterThan(0);
        expect(container.querySelector(".lv-curve")).toBeTruthy();

        // 切换分段子视图「到期预报」聚焦到负载卡片
        await fireEvent.click(screen.getByRole("tab", { name: "到期预报" }));
        expect(container.querySelector("#sec-stats-heatmap")).toBeNull();
        expect(container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeTruthy();
    });

    it("统计分区筛选 Tab 满足 WAI-ARIA roving tabindex 与 ArrowRight/ArrowLeft/Home/End 键盘导航", async () => {
        const ctx = makeCtx();
        const { container } = render(StatsPage, { ctx });
        await waitFor(() => expect(container.querySelector(".lv-curve")).toBeTruthy());

        const tabs = screen.getAllByRole("tab");
        expect(tabs).toHaveLength(4);

        // 初始仅激活 tab 为 tabindex="0"，其余为 "-1"
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);

        tabs[0].focus();
        expect(document.activeElement).toBe(tabs[0]);

        // ArrowRight: all -> activity
        expect(await fireEvent.keyDown(tabs[0], { key: "ArrowRight" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["-1", "0", "-1", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
        expect(document.activeElement).toBe(tabs[1]);
        expect(container.querySelector("#sec-stats-heatmap")).toBeTruthy();
        expect(container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeNull();

        // ArrowRight: activity -> forecast
        expect(await fireEvent.keyDown(tabs[1], { key: "ArrowRight" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["-1", "-1", "0", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["false", "false", "true", "false"]);
        expect(document.activeElement).toBe(tabs[2]);
        expect(container.querySelector("#sec-stats-heatmap")).toBeNull();
        expect(container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeTruthy();

        // ArrowLeft: forecast -> activity -> all
        expect(await fireEvent.keyDown(tabs[2], { key: "ArrowLeft" })).toBe(false);
        expect(document.activeElement).toBe(tabs[1]);
        expect(await fireEvent.keyDown(tabs[1], { key: "ArrowLeft" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
        expect(document.activeElement).toBe(tabs[0]);

        // ArrowLeft 循环从首项跳到末项: all -> retention
        expect(await fireEvent.keyDown(tabs[0], { key: "ArrowLeft" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["-1", "-1", "-1", "0"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "true"]);
        expect(document.activeElement).toBe(tabs[3]);
        expect(container.querySelector("#sec-stats-heatmap")).toBeNull();
        expect(container.querySelector("[data-testid='dashboard-7day-forecast']")).toBeNull();
        expect(container.querySelector(".lv-curve")).toBeTruthy();

        // ArrowRight 循环从末项跳到首项: retention -> all
        expect(await fireEvent.keyDown(tabs[3], { key: "ArrowRight" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
        expect(document.activeElement).toBe(tabs[0]);

        // End -> retention, Home -> all
        expect(await fireEvent.keyDown(tabs[0], { key: "End" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["-1", "-1", "-1", "0"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "true"]);
        expect(document.activeElement).toBe(tabs[3]);

        expect(await fireEvent.keyDown(tabs[3], { key: "Home" })).toBe(false);
        expect(tabs.map(el => el.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
        expect(tabs.map(el => el.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
        expect(document.activeElement).toBe(tabs[0]);
    });

    it("统计页在预测接口失败时暴露错误提示并支持显式重试", async () => {
        mocks.getRiffCards
            .mockResolvedValueOnce({ blocks: [], total: 10, pageCount: 1 })
            .mockRejectedValueOnce(new Error("forecast offline"))
            .mockResolvedValueOnce({ blocks: [], total: 10, pageCount: 1 });

        render(StatsPage, { ctx: makeCtx() });
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("forecast offline");
        await fireEvent.click(alert.querySelector("button")!);
        await waitFor(() => expect(mocks.getRiffCards).toHaveBeenCalledTimes(3));
    });

    it("LvHeatmap 与 LvCalendar 采用雾靛（Mist Indigo）5 阶色阶与比例柱轨道，杜绝透明空格与等高拉伸 Bug", () => {
        const days = [
            { date: "2026-11-20", stat: { new: 0, review: 0, forget: 0 } },
            { date: "2026-11-21", stat: { new: 2, review: 1, forget: 0 } },
            { date: "2026-11-22", stat: { new: 5, review: 25, forget: 0 } },
        ];
        const heat = render(LvHeatmap, { days });
        const cells = [...heat.container.querySelectorAll<HTMLElement>(".lv-cell")];
        expect(cells[0].style.background).toContain("--lv-heat-0");
        expect(cells[1].style.background).toContain("--lv-heat-1");
        expect(cells[2].style.background).toContain("--lv-heat-4");
        heat.unmount();

        const cal = render(LvCalendar, {
            monthLabel: "2026 年 11 月",
            cells: [
                { date: "2026-11-26", day: 26, tone: "past2" },
                { date: "2026-11-27", day: 27, tone: "today" },
                { date: "2026-11-28", day: 28, tone: "future2" },
            ],
            forecast: [
                { date: "2026-11-27", reviews: 57, news: 0 },
                { date: "2026-11-28", reviews: 7, news: 0 },
                { date: "2026-11-29", reviews: 0, news: 0 },
            ],
        });
        const bars = [...cal.container.querySelectorAll<HTMLElement>(".lv-forecast-track i")];
        expect(bars).toHaveLength(3);
        expect(bars[0].style.height).toBe("100%");
        expect(bars[1].style.height).toBe("12%");
        expect(bars[2].style.height).toBe("4%");
        expect(bars[2].classList.contains("lv-forecast-zero")).toBe(true);
    });

    it("样式规范门禁：Mist Indigo 双主题令牌完整且分析组件无旧版土棕警告色与衬线字体", () => {
        const scss = fs.readFileSync(path.resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        const calSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/kit/LvCalendar.svelte"), "utf8");
        const heatSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/kit/LvHeatmap.svelte"), "utf8");
        const statsSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/stats-page.svelte"), "utf8");

        expect(scss).toContain("--lv-heat-0: #F5F6FA");
        expect(scss).toContain("--lv-heat-1: #E4E8FD");
        expect(scss).toContain("--lv-heat-2: #C2CCFA");
        expect(scss).toContain("--lv-heat-3: #96A6F5");
        expect(scss).toContain("--lv-heat-4: #697CEB");
        expect(scss).toContain("--lv-heat-0: #212531");
        expect(scss).toContain("--lv-heat-4: #7C8CEB");

        expect(calSrc).not.toContain("--lv-color-warning");
        expect(calSrc).not.toContain("--lv-color-data");
        expect(heatSrc).not.toContain("--lv-color-data");
        expect(statsSrc).not.toContain("--lv-color-data");
        expect(calSrc).toContain("tabular-nums");
        expect(heatSrc).toContain("tabular-nums");
        expect(statsSrc).toContain("tabular-nums");
    });

    it("LvHeatmap 统计页按 locale 传入本地化单位，英文摘要不再泄漏中文「次」", () => {
        const statsSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/stats-page.svelte"), "utf8");
        const zh = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../public/i18n/zh-CN.json"), "utf8"));
        const en = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../public/i18n/en.json"), "utf8"));
        expect(statsSrc).toContain('unitLabel={t.dashboard.heatmapUnit ?? "次"}');
        expect(zh.dashboard.heatmapUnit).toBe("次");
        expect(en.dashboard.heatmapUnit).toBe("times");
        const { container } = render(LvHeatmap, {
            days: [{ date: "2026-11-20", stat: { new: 1, review: 2, forget: 0 } }],
            unitLabel: en.dashboard.heatmapUnit,
            t: en,
        });
        expect(container.querySelector(".lv-heat-summary")?.textContent).toContain("3 times");
        expect(container.querySelector(".lv-heat-summary")?.textContent).not.toContain("次");
    });
});
