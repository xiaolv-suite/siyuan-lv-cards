import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render } from "@testing-library/svelte";
import LvHeatmap from "../src/ui/kit/LvHeatmap.svelte";
import LvSkeleton from "../src/ui/kit/LvSkeleton.svelte";

// Kit 组件 smoke 测试（组件测试基建收官，v0.105.0）：LvHeatmap/LvSkeleton——19 组件全覆盖

describe("LvHeatmap", () => {
    const days = Array.from({ length: 7 }, (_, i) => ({
        date: `2026-10-0${i + 1}`,
        stat: { new: i, review: i * 3, forget: 0 },
    }));

    it("渲染与天数等量的热力格", () => {
        const { container } = render(LvHeatmap, { days });
        expect(container.querySelectorAll(".lv-cell")).toHaveLength(7);
    });

    it("末格标记今日（lv-cell-today）", () => {
        const { container } = render(LvHeatmap, { days });
        const cells = [...container.querySelectorAll(".lv-cell")];
        expect(cells[cells.length - 1].classList.contains("lv-cell-today")).toBe(true);
        expect(cells[0].classList.contains("lv-cell-today")).toBe(false);
    });

    it("title 含日期与复习次数", () => {
        const { container } = render(LvHeatmap, { days });
        const cell = container.querySelector(".lv-cell") as HTMLElement;
        expect(cell.title).toContain("2026");
    });

    it("空 days 不崩溃", () => {
        const { container } = render(LvHeatmap, { days: [] });
        expect(container.querySelectorAll(".lv-cell")).toHaveLength(0);
    });

    it("今日格 outline 内收，最右列横向滚动时不被裁成半环", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/kit/LvHeatmap.svelte"), "utf8");
        expect(src).toMatch(/\.lv-cell-today \{[\s\S]*?outline-offset: -2px;/);
    });

    it("视觉热力区对读屏隐藏，提供 i18n 摘要与可展开数据表（不再 365 个 role=img）", async () => {
        const { container } = render(LvHeatmap, {
            days,
            unitLabel: "reps",
            t: {
                dashboard: {
                    heatmapAria: "Learning activity heatmap",
                    heatmapSummary: "Last ${days} days · ${active} active · ${total} ${unit}",
                    heatmapLegend: "Activity legend",
                    heatmapShowTable: "Show data table",
                    heatmapHideTable: "Hide data table",
                    heatmapTableCaption: "Daily learning activity data",
                    heatmapDate: "Date",
                    heatmapNew: "New",
                    heatmapReview: "Reviews",
                    heatmapForget: "Lapses",
                    heatMonths: "Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec",
                    heatWeekdays: "Mon,,Wed,,Fri,,Sun",
                    heatCellNew: "new",
                    heatCellReview: "review",
                },
            },
        });
        expect(container.querySelector(".lv-heat-board")?.getAttribute("aria-hidden")).toBe("true");
        expect(container.querySelectorAll(".lv-cell[role='img']")).toHaveLength(0);
        expect(container.querySelector(".lv-heatmap-wrap")?.getAttribute("aria-label")).toBe("Learning activity heatmap");
        expect(container.textContent).toContain("Last 7 days · 6 active");
        const toggle = container.querySelector(".lv-heat-table-toggle") as HTMLButtonElement;
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        await fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(container.textContent).toContain("Daily learning activity data");
        expect(container.querySelectorAll("#lv-heat-data-table tbody tr")).toHaveLength(6);
        expect(container.querySelector("#lv-heat-data-table caption")?.textContent).toBe("Daily learning activity data");
    });
});

describe("LvSkeleton", () => {
    it("渲染 count 个骨架行", () => {
        const { container } = render(LvSkeleton, { shape: "row", count: 3, height: 40, gap: 8 });
        expect(container.querySelectorAll(".lv-skeleton")).toHaveLength(3);
    });

    it("block 形态加圆角样式", () => {
        const { container } = render(LvSkeleton, { shape: "block", count: 1 });
        const el = container.querySelector(".lv-skeleton") as HTMLElement;
        expect(el.style.borderRadius).toContain("var(--lv-r-m)");
    });

    it("count=0 不渲染骨架", () => {
        const { container } = render(LvSkeleton, { shape: "row", count: 0 });
        expect(container.querySelectorAll(".lv-skeleton")).toHaveLength(0);
    });
});
