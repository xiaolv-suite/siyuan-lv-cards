import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

describe("移动端横向标签行滚动提示", () => {
    it("制卡模板行保留横向滚动，并提供渐隐与可滑动文案", () => {
        const quickCard = read("src/ui/quick-card.svelte");
        expect(quickCard).toContain("lv-qc-scroll-hint");
        expect(quickCard).toContain("t.quickCardScrollHint");
        expect(quickCard).toMatch(/\.lv-qc-template\s*\{[\s\S]*?overflow-x:\s*auto/);
        expect(quickCard).toMatch(/\.lv-qc-scroll-hint\s*\{\s*display:\s*flex/);
    });

    it("统计视图 pills 保留横向滚动，并提供右缘渐隐与可滑动文案", () => {
        const stats = read("src/ui/stats-page.svelte");
        expect(stats).toContain("lv-stats-scroll-hint");
        expect(stats).toContain("sp.pillsScrollHint");
        expect(stats).toMatch(/\.lv-stats-pills\s*\{[\s\S]*?overflow-x:\s*auto/);
        expect(stats).toMatch(/\.lv-stats-pills\s*\{[\s\S]*?mask-image:\s*linear-gradient\(to right/);
    });
});
