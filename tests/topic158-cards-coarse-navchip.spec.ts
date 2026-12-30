import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "ui", "settings.svelte"), "utf8");
const style = source.slice(source.indexOf('<style lang="scss">'), source.lastIndexOf("</style>"));

describe("topic#158 WP2 + topic#203（孙堃 msg#23143）· 闪卡设置页快速导航 chip 紧凑视觉 + 44px 透明热区", () => {
    it("桌面基础仍为 28px 紧凑高度，(pointer: coarse) 下视觉 30px 且借 ::after 保留 44px 纵向热区", () => {
        const chipRuleStart = style.indexOf(".lv-settings-nav-chip {");
        expect(chipRuleStart).toBeGreaterThanOrEqual(0);
        const baseRule = style.slice(chipRuleStart, style.indexOf("@media (pointer: coarse)", chipRuleStart));
        expect(baseRule).toMatch(/height:\s*28px;/);
        expect(style).toMatch(
            /@media \(pointer: coarse\) \{[\s\S]*?height:\s*30px;[\s\S]*?min-height:\s*30px;[\s\S]*?&::after \{[\s\S]*?height:\s*44px;/,
        );
    });

    it("≤680px 窄屏移动规则视觉 30px 且借 ::after 保留 44px 纵向热区（行距 10px 防叠）", () => {
        const mobileStart = style.indexOf("@media (max-width: 680px)");
        expect(mobileStart).toBeGreaterThanOrEqual(0);
        const mobile = style.slice(mobileStart);
        const chipStart = mobile.indexOf(".lv-settings-nav-chip {");
        expect(chipStart).toBeGreaterThanOrEqual(0);
        const chipBlock = mobile.slice(chipStart, mobile.indexOf(".lv-settings-sticky-footer", chipStart));
        expect(chipBlock).toMatch(/min-height:\s*30px;/);
        expect(chipBlock).toMatch(/height:\s*30px;/);
        expect(chipBlock).toMatch(/&::after\s*\{[\s\S]*?height:\s*44px;/);
    });
});
