/**
 * topic#151 移动端空间与密度 v1（闪卡）静态契约：
 * 1) 新增手机覆盖块存在且仅作用于手机断点（≤740/≤780/≤560），桌面规则不改；
 * 2) 既有 44px 真实盒模型 / 44 !important / 18px·16px 字号 / 无 :has( 契约保留；
 * 3) 新规则锁：页头同行、Hero 收紧、统计内衬、区块头单行横滚、卡组卡收紧、引擎分段视觉 34 + 外扩 44。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("topic#151 移动端密度 v1（闪卡）", () => {
    const scss = read("src/index.scss");
    const dash = read("src/ui/dashboard.svelte");
    const start = scss.indexOf("/* ===== topic#151 移动端空间与密度 v1（闪卡）=====");
    const block = start >= 0 ? scss.slice(start) : "";

    it("覆盖块位于 src/index.scss 末尾，且不改变桌面断点外规则", () => {
        expect(start).toBeGreaterThan(0);
        expect(block).toContain("@media (max-width: 740px)");
        expect(block).toContain("@media (max-width: 780px)");
        expect(block).toContain("@media (max-width: 560px)");
        expect(block).not.toContain(":has(");
        expect(dash).not.toContain(":has(");
    });

    it("页头同行 / Hero 收紧 / 统计内衬 / 区块头横滚 / 卡组卡收紧 / 分段外扩 44", () => {
        expect(block).toMatch(/\.lv-cards-root \.lv-pagehead \{[\s\S]*?flex-direction: row;[\s\S]*?margin-bottom: 6px;/);
        expect(block).toMatch(/\.lv-cards-root \.lv-pagehead \.lv-pagehead-title \{[\s\S]*?font-size: 18px;/);
        expect(block).toMatch(/\.lv-cards-root \.lv-hero \{[\s\S]*?padding: 10px 12px;[\s\S]*?margin-bottom: 8px;/);
        expect(block).toMatch(/\.lv-cards-root \.lv-hero \.lv-hero-title \{[\s\S]*?font-size: 16px;/);
        expect(block).toMatch(/\.lv-cards-root \.lv-today-stats \.lv-stat-cell \.lv-card2 \{ padding: 6px 8px; \}/);
        expect(block).toMatch(/\.lv-cards-root \.lv-today-decks-head-actions \{[\s\S]*?overflow-x: auto;[\s\S]*?height: 44px;/);
        expect(block).toMatch(/\.lv-cards-root \.lv-today-decks-list \.lv-today-deck \{[\s\S]*?padding: 6px 10px;/);
        expect(block).toMatch(/\.lv-hero-engine-pill \.lv-seg-item::after \{[\s\S]*?inset: -6px 0;/);
    });

    it("保留主控件 44px 真实盒模型与 44 !important 声明；可用时间胶囊按 topic#203（孙堃 msg#23143）收为 30px 紧凑展示胶囊", () => {
        expect(dash).toMatch(/\.lv-btn-action\s*\{\s*min-height:\s*44px !important;/);
        expect(dash).toMatch(/\.lv-hero-budget-pill\s*\{[\s\S]*?min-height:\s*30px !important;/);
        expect(dash).toMatch(/\.lv-hero-budget-pill\s+\.lv-hero-budget-select\s*\{[\s\S]*?min-height:\s*28px !important;/);
        expect(dash).toMatch(/\.lv-hero-cta :global\(\.b3-button\)\s*\{\s*height:\s*auto !important;\s*min-height:\s*44px !important;/);
        expect(dash).toMatch(/\.lv-today-deck-main-btn\s*\{\s*min-height:\s*44px !important;/);
        expect(dash).toMatch(/\.lv-deck-quick-btn\s*\{\s*min-height:\s*44px !important;/);
        expect(scss).toMatch(/@media \(max-width: 740px\) \{[\s\S]*?\.lv-pagehead-title \{ font-size: 18px; \}/);
        expect(scss).toMatch(/\.lv-hero-title \{ font-size: 16px; \}/);
        expect(scss).not.toMatch(/\.lv-hero-title \{ font-size: 17px; \}/);
    });
});
