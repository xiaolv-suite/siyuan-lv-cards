import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("topic#203（孙堃 msg#23143）：siyuan-lv-cards 44px 触控合理性调优契约", () => {
    it("1. dashboard.svelte 可用时间胶囊收为 30px 紧凑视觉，引擎分段 32px + ::after 44px，主动作仍 ≥44px", () => {
        const dash = read("src/ui/dashboard.svelte");
        expect(dash).toMatch(/\.lv-hero-budget-pill\s*\{\s*\n\s*height:\s*30px !important;\s*\n\s*min-height:\s*30px !important;/);
        expect(dash).toMatch(/\.lv-hero-engine-pill :global\(\.lv-seg-item\)\s*\{[^}]*min-height:\s*32px;/s);
        expect(dash).toMatch(/\.lv-hero-engine-pill :global\(\.lv-seg-item\)::after\s*\{[^}]*inset:\s*-6px 0;/s);
        expect(dash).toMatch(/\.lv-hero-cta :global\(\.b3-button\)\s*\{[^}]*min-height:\s*44px !important;/s);
        expect(dash).toMatch(/\.lv-today-deck-main-btn\s*\{\s*\n\s*min-height:\s*44px !important;/);
    });

    it("2. settings / manager / quick-card / stats-page / SmartDeckDialog / doc-micro-badge 均按次级紧凑 + 44px 透明热区收口", () => {
        const indexScss = read("src/index.scss");
        expect(indexScss).toMatch(/\.lv-doc-micro-root \.lv-doc-micro-badge\s*\{[\s\S]*?min-height:\s*32px;[\s\S]*?&::after\s*\{[\s\S]*?height:\s*44px;/);

        const smartDeck = read("src/ui/SmartDeckDialog.svelte");
        expect(smartDeck).toMatch(/\.lv-smart-deck__dialog button\s*\{\s*\n\s*min-height:\s*44px;/);
        expect(smartDeck).toMatch(/\.lv-smart-deck__dialog \.b3-chip\s*\{[^}]*min-height:\s*26px;/s);
        expect(smartDeck).toMatch(/\.lv-smart-deck__dialog button\.b3-chip::after\s*\{[^}]*height:\s*44px;/s);

        const manager = read("src/ui/manager.svelte");
        expect(manager).toMatch(/\.lv-mgr-toolbar :global\(\.lv-chipbtn\)\s*\{[^}]*min-height:\s*32px;/s);
        expect(manager).toMatch(/\.lv-mgr-toolbar :global\(\.lv-chipbtn\)::after\s*\{[^}]*height:\s*44px;/s);
        expect(manager).toMatch(/\.lv-mgr-filter-toggle\s*\{[^}]*min-height:\s*44px !important;/s);

        const quickCard = read("src/ui/quick-card.svelte");
        expect(quickCard).toMatch(/\.lv-qc-symbol-tab-btn,\s*\n\s*\.lv-chip-tool\s*\{[^}]*min-height:\s*32px;[\s\S]*?&::after\s*\{[^}]*height:\s*44px;/s);

        const stats = read("src/ui/stats-page.svelte");
        expect(stats).toMatch(/\.lv-mini-link-btn\s*\{[^}]*min-height:\s*30px;[\s\S]*?&::after\s*\{[^}]*height:\s*44px;/s);
    });

    it("3. 全部改动文件零 :has( 禁用选择器", () => {
        for (const rel of [
            "src/index.scss",
            "src/ui/dashboard.svelte",
            "src/ui/settings.svelte",
            "src/ui/SmartDeckDialog.svelte",
            "src/ui/manager.svelte",
            "src/ui/quick-card.svelte",
            "src/ui/stats-page.svelte",
        ]) {
            expect(read(rel), rel).not.toContain(":has(");
        }
    });
});
