/**
 * topic#158 WP2 字号修复静态契约：
 * 1) 桌面端 caption/meta/smaller 字号基线统一 12px（消除 token 解析出的 263 处 <12px），
 *    移动分支保持既有 12/12/12 与 micro 12px；
 * 2) micro 桌面 9px 特例已随 WP2 白名单清理统一为 12px（全仓不再有 <12px 字号 token）。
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

    it("桌面基线 caption/meta/smaller 统一 12px，不再有 10/11px 桌面声明", () => {
        expect(mobileStart).toBeGreaterThan(0);
        expect(desktop).toContain("--lv-type-caption-size: 12px;");
        expect(desktop).toContain("--lv-type-meta-size: 12px;");
        expect(desktop).toContain("--lv-type-smaller-size: 12px;");
        expect(desktop).not.toMatch(/--lv-type-(?:caption|meta|smaller)-size:\s*(?:9|10|11(?:\.\d+)?)px/);
    });

    it("移动分支保留 caption/meta/smaller/micro 12px，语义不回退", () => {
        const mobile = scss.slice(mobileStart);
        expect(mobile).toMatch(/--lv-type-caption-size:\s*12px;/);
        expect(mobile).toMatch(/--lv-type-meta-size:\s*12px;/);
        expect(mobile).toMatch(/--lv-type-smaller-size:\s*12px;/);
        expect(mobile).toMatch(/--lv-type-micro-size:\s*12px;/);
    });

    it("micro 全端统一 12px（原桌面 9px 特例已清，统计曲线纵轴标签仍经 token 引用）", () => {
        expect(desktop).toContain("--lv-type-micro-size: 12px;");
        const stats = read("src/ui/stats-page.svelte");
        expect(stats).toMatch(/\.lv-curve-ylabel\s*\{[\s\S]*?font-size:\s*var\(--lv-type-micro-size\);/);
        expect(stats).toMatch(/@media \(max-width: 680px\)\s*\{\s*\.lv-curve-ylabel\s*\{\s*font-size:\s*12px;\s*\}\s*\}/);
        // hub 移动徽标不引用 micro token
        expect(read("src/ui/hub.svelte")).not.toContain("var(--lv-type-micro-size)");
    });
});
