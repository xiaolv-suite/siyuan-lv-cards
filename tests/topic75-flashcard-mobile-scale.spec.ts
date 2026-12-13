import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("topic#75 第二批 · 闪卡手机尺度", () => {
    it("页标题仅窄屏 22→18，底部 tab 46→44；hero 保持 16 不放大", () => {
        const scss = read("src/index.scss");
        const hub = read("src/ui/hub.svelte");

        expect(scss).toMatch(/@media \(max-width: 740px\) \{[\s\S]*?\.lv-pagehead-title \{ font-size: 18px; \}/);
        expect(scss).toMatch(/\.lv-hero-title \{ font-size: 16px; \}/);
        expect(scss).not.toMatch(/\.lv-hero-title \{ font-size: 17px; \}/);

        const btn = hub.slice(hub.indexOf(".lv-hub-mobile-btn {"), hub.indexOf(".lv-hub-mobile-btn:active"));
        expect(btn).toMatch(/min-height:\s*44px;/);
        expect(btn).not.toMatch(/min-height:\s*46px;/);
    });

    it("卡面阅读字号仍走 cardFontScale（em），本批不压阅读区", () => {
        const src = read("src/ui/review/ReviewCardBody.svelte");
        // 声明式 style: 或旧式 style= 均可，但字号必须继续使用 cardFontScale（em）
        expect(src).toMatch(/(?:style:font-size=\{`|style=\{`font-size: )\$\{cardFontScale \|\| 1\}em/);
    });
});
