/**
 * topic#158 WP2 字号修复静态契约（T-P1-12 起随宿主 --b3-font-size 缩放）：
 * 1) 桌面端 caption/meta/smaller 在 16px 宿主基准下仍为 12px（calc(var(--lvf) * .75)），
 *    移动分支保持既有 12/12/12 与 micro 12px 基准；
 * 2) micro 桌面 9px 特例已随 WP2 白名单清理统一为 12px 基准（全仓不再有 <12px 字号 token）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

describe("topic#158 WP2 闪卡桌面字号基线", () => {
    const scss = read("src/index.scss");
    const mobileStart = scss.indexOf("@media (max-width: 680px)");
    const desktop = mobileStart >= 0 ? scss.slice(0, mobileStart) : scss;
    const ratioOf = (block: string, token: string): number => {
        const m = block.match(new RegExp(`--lv-type-${token}-size:\\s*calc\\(var\\(--lvf\\)\\s*\\*\\s*([\\d.]+)\\)`));
        return m ? Number(m[1]) : 0;
    };

    it("桌面基线 caption/meta/smaller 在宿主 16px 下统一 12px，不再有 10/11px 桌面声明", () => {
        expect(mobileStart).toBeGreaterThan(0);
        for (const token of ["caption", "meta", "smaller"]) {
            expect(ratioOf(desktop, token), token).toBeGreaterThanOrEqual(0.75);
        }
        expect(ratioOf(desktop, "caption")).toBe(0.75);
        expect(ratioOf(desktop, "meta")).toBe(0.75);
        expect(ratioOf(desktop, "smaller")).toBe(0.75);
        expect(desktop).not.toMatch(/--lv-type-(?:caption|meta|smaller)-size:\s*(?:9|10|11(?:\.\d+)?)px/);
    });

    it("移动分支保留 caption/meta/smaller/micro 12px 基准，语义不回退", () => {
        const mobile = scss.slice(mobileStart);
        expect(mobile).toMatch(/--lv-type-caption-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
        expect(mobile).toMatch(/--lv-type-meta-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
        expect(mobile).toMatch(/--lv-type-smaller-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
        expect(mobile).toMatch(/--lv-type-micro-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
    });

    it("micro 全端统一 12px 基准（原桌面 9px 特例已清，统计曲线纵轴标签仍经 token 引用）", () => {
        expect(ratioOf(desktop, "micro")).toBe(0.75);
        const stats = read("src/ui/stats-page.svelte");
        expect(stats).toMatch(/\.lv-curve-ylabel\s*\{[\s\S]*?font-size:\s*var\(--lv-type-micro-size\);/);
        expect(stats).toMatch(/@media \(max-width: 680px\)\s*\{\s*\.lv-curve-ylabel\s*\{\s*font-size:\s*12px;\s*\}\s*\}/);
        // hub 移动徽标不引用 micro token
        expect(read("src/ui/hub.svelte")).not.toContain("var(--lv-type-micro-size)");
    });
});
