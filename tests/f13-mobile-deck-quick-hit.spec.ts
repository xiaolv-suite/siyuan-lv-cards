/**
 * F-13 移动「我的卡组」三枚快捷按钮有效热区 ≥44×44：
 * - 仅组件内 scoped 媒体规则（≤780px 或 pointer:coarse）抬到 44px，桌面细指针不膨胀；
 * - 锁定 height:auto 覆盖 small 按钮固定 32px 高度，min-width 保证窄文案也达标；
 * - 不新增全局类、不引入 :has(。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

describe("F-13 我的卡组快捷按钮 44px 热区", () => {
    const dash = read("src/ui/dashboard.svelte");
    const styleStart = dash.indexOf("@media (max-width: 780px), (pointer: coarse) {");
    const mediaBlock = dash.slice(styleStart, dash.indexOf("    }\n    @media (max-width: 680px)", styleStart));
    const baseRule = dash.slice(dash.indexOf("        .lv-deck-quick-btn {"), dash.indexOf("        .lv-deck-icon-badge {"));

    it("390×844 / (pointer: coarse) 下三枚快捷按钮锁定 ≥44px 高与 ≥44px 宽", () => {
        expect(styleStart).toBeGreaterThan(0);
        expect(mediaBlock).toMatch(/\.lv-deck-quick-btn\s*\{[\s\S]*?min-height:\s*44px !important;[\s\S]*?height:\s*auto !important;[\s\S]*?min-width:\s*44px;/);
    });

    it("桌面基础规则不预设 44px 高度，避免桌面布局膨胀", () => {
        expect(baseRule).not.toMatch(/min-height:\s*44px/);
        expect(baseRule).not.toMatch(/min-width:\s*44px/);
        // 媒体查询限定到移动宽度或粗指针，桌面 1440 细指针不命中
        expect(dash).toContain("@media (max-width: 780px), (pointer: coarse) {");
    });

    it("规则留在组件 scoped 样式内，不污染全局类、不引入 :has(", () => {
        const rule = mediaBlock.match(/\.lv-deck-quick-btn\s*\{[^}]*\}/)?.[0] || "";
        expect(rule).not.toContain(":global(");
        expect(dash).not.toMatch(/:global\(\.lv-deck-quick-btn/);
        expect(dash).not.toContain(":has(");
        // 模板块：主「复习」、ghost「更多」及菜单内突击/管理均带 lv-deck-quick-btn
        expect(dash).toContain("b3-button b3-button--small lv-btn-primary lv-deck-quick-btn");
        expect(dash).toContain("b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn lv-more-btn");
        expect((dash.match(/b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn/g) || []).length).toBeGreaterThanOrEqual(3);
    });
});
