import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("v2026.12.21 手机首页 UI（闪卡）", () => {
    it("底部导航安全区 16px 下限且保留 env 子串", () => {
        const hub = read("src/ui/hub.svelte");
        expect(hub).toContain(
            "padding: calc(var(--lv-space-unit) * 2) var(--lv-sp-1) max(calc(var(--lv-space-unit) * 8), 16px, env(safe-area-inset-bottom, 0px));"
        );
        const navBlock = hub.slice(hub.indexOf(".lv-hub-mobile-nav {"), hub.indexOf(".lv-hub--keyboard-open .lv-hub-mobile-nav"));
        expect(navBlock).toMatch(/padding:[^;]*env\(safe-area-inset-bottom/);
    });

    it("移动端空态卡片紧凑化：去掉残留 36px 下 margin 并收紧 padding", () => {
        const dash = read("src/ui/dashboard.svelte");
        const mobile = dash.slice(dash.indexOf("@media (max-width: 680px) {"));
        const firstUse = mobile.slice(mobile.indexOf(".lv-first-use {"), mobile.indexOf(".lv-first-use > .lv-eyebrow"));
        expect(firstUse).toMatch(/padding:\s*12px !important;/);
        expect(firstUse).toMatch(/margin:\s*4px 0 0 !important;/);
        expect(mobile).toMatch(/\.lv-first-use h2\s*\{\s*margin:\s*4px 0 6px;/);
        expect(mobile).toMatch(/\.lv-first-use-actions\s*\{[\s\S]*?margin:\s*10px 0 0 !important;[\s\S]*?gap:\s*6px;/);
        expect(dash).not.toContain(":has(");
    });
});
