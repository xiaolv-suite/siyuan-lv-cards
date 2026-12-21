import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "ui", "settings.svelte"), "utf8");
const style = source.slice(source.indexOf('<style lang="scss">'), source.lastIndexOf("</style>"));

describe("topic#158 WP2 · 闪卡设置页快速导航 chip 触控热区", () => {
    it("桌面基础仍为 28px 紧凑高度，(pointer: coarse) 下有效热区 ≥44×44", () => {
        const chipRuleStart = style.indexOf(".lv-settings-nav-chip {");
        expect(chipRuleStart).toBeGreaterThanOrEqual(0);
        const baseRule = style.slice(chipRuleStart, style.indexOf("@media (pointer: coarse)", chipRuleStart));
        expect(baseRule).toMatch(/height:\s*28px;/);
        expect(style).toMatch(
            /@media \(pointer: coarse\) \{\s*height:\s*44px;\s*min-height:\s*44px;\s*min-width:\s*44px;\s*padding:\s*0 14px;\s*font-size:\s*13px;\s*\}/,
        );
    });

    it("≤680px 窄屏移动规则同样保证 ≥44×44 热区", () => {
        const mobileStart = style.indexOf("@media (max-width: 680px)");
        expect(mobileStart).toBeGreaterThanOrEqual(0);
        const mobile = style.slice(mobileStart);
        const chipStart = mobile.indexOf(".lv-settings-nav-chip {");
        expect(chipStart).toBeGreaterThanOrEqual(0);
        const chip = mobile.slice(chipStart, mobile.indexOf("}", chipStart));
        expect(chip).toMatch(/min-height:\s*44px;/);
        expect(chip).toMatch(/min-width:\s*44px;/);
        expect(chip).toMatch(/height:\s*auto;/);
    });
});
