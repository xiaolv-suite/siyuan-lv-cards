import * as sass from "sass";
import { describe, expect, it } from "vitest";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const compiled = sass.compile(path.join(ROOT, "src", "index.scss"), { style: "expanded", quietDeps: true }).css;

function mediaBlock(css: string, marker: string): string {
    const start = css.indexOf(marker);
    expect(start, `missing ${marker}`).toBeGreaterThanOrEqual(0);
    const open = css.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
        if (css[i] === "{") depth += 1;
        else if (css[i] === "}") {
            depth -= 1;
            if (depth === 0) return css.slice(start, i + 1);
        }
    }
    throw new Error(`unterminated ${marker}`);
}

describe("topic#158 WP3 · 闪卡 reduced-motion 统一", () => {
    it("根作用域后代关闭循环/位移动画，仅保留 opacity 过渡与原 authored 时长", () => {
        const block = mediaBlock(compiled, "@media (prefers-reduced-motion: reduce)");
        expect(block).toContain("animation: none !important;");
        expect(block).toContain("transition-property: opacity !important;");
        expect(block).toContain("scroll-behavior: auto !important;");
        expect(block).not.toContain("transition-duration");
        expect(block).not.toContain("--lv-dur-1: 0ms");
    });

    it("覆盖主卡片/弹窗根与 body 级挂载根（.lv-cards-dialog、.lv-dtp-portal、源预览层、回执条）", () => {
        const block = mediaBlock(compiled, "@media (prefers-reduced-motion: reduce)");
        for (const root of [".lv-cards-root", ".lv-cards-dialog", ".lv-dtp-portal", ".lv-marketplace-studio", ".lv-source-preview-layer", "#lv-card-receipt"]) {
            expect(block, `reduced-motion root missing ${root}`).toContain(root);
        }
        expect(block).toContain(":where(*, *::before, *::after)");
    });
});
