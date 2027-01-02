/**
 * T-P1-12：闪卡 UI 字体/字号跟随思源宿主。
 * 1) 根作用域及组件字体族读取 --b3-font-family / --b3-font-family-code，静态字面量仅保留在导出/打印/SVG/占位示例中；
 * 2) --lv-type-* 字号令牌改为 calc(var(--lvf) * ratio)，其中 --lvf = var(--b3-font-size, 16px)；
 * 3) 16px 宿主基准下所有令牌与改造前像素值一致，20px 宿主基准下按比例缩放。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import * as sass from "sass";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

function braceBlock(css: string, startIndex: number): string {
    const open = css.indexOf("{", startIndex);
    if (open < 0) throw new Error("missing opening brace");
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
        if (css[i] === "{") depth += 1;
        else if (css[i] === "}") {
            depth -= 1;
            if (depth === 0) return css.slice(startIndex, i + 1);
        }
    }
    throw new Error("unclosed block");
}

function tokens(block: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of block.matchAll(/(--lv-type-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
        out.set(m[1], m[2].trim());
    }
    return out;
}

function ratioOf(value: string, name: string): number {
    const m = value.match(/^calc\(\s*var\(--lvf\)\s*\*\s*([0-9.]+)\s*\)$/);
    expect(m, `${name} should be calc(var(--lvf) * ratio), got: ${value}`).toBeTruthy();
    return Number(m![1]);
}

const DESKTOP_RATIOS: Record<string, number> = {
    caption: 0.75,
    meta: 0.75,
    small: 0.75,
    smaller: 0.75,
    control: 0.75,
    body: 0.8125,
    title: 1,
    section: 1.125,
    heading: 1.25,
    display: 1.5,
    hero: 1.75,
    "hero-lg": 2,
    "display-hero": 2.75,
    micro: 0.75,
    "body-sm": 0.875,
    label: 0.9375,
    "title-md": 1.0625,
    "title-lg": 1.0625,
    "section-lg": 1.1875,
    page: 1.375,
    metric: 1.8125,
};

const DESKTOP_PX_AT_16: Record<string, number> = {
    caption: 12,
    meta: 12,
    small: 12,
    smaller: 12,
    control: 12,
    body: 13,
    title: 16,
    section: 18,
    heading: 20,
    display: 24,
    hero: 28,
    "hero-lg": 32,
    "display-hero": 44,
    micro: 12,
    "body-sm": 14,
    label: 15,
    "title-md": 17,
    "title-lg": 17,
    "section-lg": 19,
    page: 22,
    metric: 29,
};

const MOBILE_RATIOS: Record<string, number> = {
    display: 1.125,
    "display-hero": 1.375,
    metric: 1.125,
    caption: 0.75,
    meta: 0.75,
    smaller: 0.75,
    micro: 0.75,
};

const MOBILE_PX_AT_16: Record<string, number> = {
    display: 18,
    "display-hero": 22,
    metric: 18,
    caption: 12,
    meta: 12,
    smaller: 12,
    micro: 12,
};

describe("T-P1-12 字体族跟随思源宿主", () => {
    const scss = read("src/index.scss");

    it("根作用域声明 --lvf 与宿主字体变量，根字体族读取 --lv-font-sans", () => {
        expect(scss).toMatch(/--lvf\s*:\s*var\(--b3-font-size,\s*16px\)\s*;/);
        expect(scss).toMatch(/--lv-font-sans\s*:\s*var\(--b3-font-family,\s*Inter/);
        expect(scss).toMatch(/--lv-font-mono\s*:\s*var\(--b3-font-family-code,\s*monospace\)\s*;/);

        const compiled = sass.compile(resolve(root, "src/index.scss"), { style: "expanded", quietDeps: true }).css;
        const rootBlock = braceBlock(compiled, compiled.indexOf(":is(.lv-cards-root"));
        expect(rootBlock).toMatch(/--lvf:\s*var\(--b3-font-size,\s*16px\)\s*;/);
        expect(rootBlock).toMatch(/--lv-font-sans:\s*var\(--b3-font-family,/);
        expect(rootBlock).toMatch(/font-family:\s*var\(--lv-font-sans\)\s*;/);
    });

    it("所有应用界面 font-family 均读取宿主变量，不保留静态字体字面量", () => {
        const lock = JSON.parse(read(".lv-kit.lock.json"));
        const generated = new Set(Object.keys(lock.generated ?? {}).map((p) => p.replace(/\\/g, "/")));
        const generatedPrefixes = [
            "src/libs/ui/",
            "src/libs/core/lv-",
            "src/libs/lv-",
            "src/libs/ecosystem-bridge-kit.ts",
        ];
        const exportOrPlaceholderExempt = new Set([
            "src/core/anki-export.ts", // 导出到 Anki 的卡片模板 CSS，必须保留显式字体回退
            "src/core/card-face.ts", // SVG 属性白名单/注释，不是应用界面 CSS 声明
        ]);
        const allowed = /^(?:inherit|var\(--b3-font-family(?:-code)?\b|var\(--lv-font-sans\)|var\(--lv-font-mono\))/;
        const violations: string[] = [];

        const walk = (dir: string): void => {
            for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
                const rel = `${dir}/${entry.name}`.replace(/\\/g, "/");
                if (entry.isDirectory()) {
                    if (entry.name === "node_modules" || rel === "src/libs/ui") continue;
                    walk(rel);
                    continue;
                }
                if (!/\.(svelte|ts|scss|css)$/.test(entry.name)) continue;
                if (generated.has(rel) || generatedPrefixes.some((p) => rel.startsWith(p))) continue;
                if (exportOrPlaceholderExempt.has(rel)) continue;
                const lines = read(rel).split("\n");
                lines.forEach((line, idx) => {
                    if (/customCardCssPlaceholder/.test(line)) return; // 设置页占位示例文本，不是实际样式
                    for (const m of line.matchAll(/font-family\s*:\s*([^;}"']+)/g)) {
                        const value = m[1].trim();
                        if (!allowed.test(value)) {
                            violations.push(`${rel}:${idx + 1}: font-family: ${value}`);
                        }
                    }
                });
            }
        };
        walk("src");
        expect(violations, violations.join("\n")).toEqual([]);
    });
});

describe("T-P1-12 字号令牌随 --b3-font-size 缩放", () => {
    const scss = read("src/index.scss");
    const mobileStart = scss.indexOf("@media (max-width: 680px)");
    const desktopBlock = scss.slice(0, mobileStart);
    const mobileBlock = braceBlock(scss, mobileStart);
    const desktopTokens = tokens(desktopBlock);
    const mobileTokens = tokens(mobileBlock);

    it("桌面全部字号令牌使用 calc(var(--lvf) * ratio)，fluid 相对字号保持 0.9em", () => {
        expect(mobileStart).toBeGreaterThan(0);
        expect(desktopTokens.get("--lv-type-fluid-size")).toBe("0.9em");
        for (const name of [...Object.keys(DESKTOP_RATIOS), "fluid"]) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            expect(desktopTokens.has(key), `missing ${key}`).toBe(true);
            if (name === "fluid") continue;
            expect(ratioOf(desktopTokens.get(key)!, key)).toBeCloseTo(DESKTOP_RATIOS[name], 4);
        }
        for (const [key, value] of desktopTokens) {
            if (key === "--lv-type-fluid-size") continue;
            expect(value, `${key} must not stay static px`).not.toMatch(/\d+(?:\.\d+)?px/i);
        }
    });

    it("移动端覆盖令牌同样使用 calc(var(--lvf) * ratio)", () => {
        for (const [name, ratio] of Object.entries(MOBILE_RATIOS)) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            expect(mobileTokens.has(key), `missing mobile override ${key}`).toBe(true);
            expect(ratioOf(mobileTokens.get(key)!, key)).toBeCloseTo(ratio, 4);
        }
    });

    it("16px 宿主基准与改造前像素值完全一致", () => {
        for (const [name, px] of Object.entries(DESKTOP_PX_AT_16)) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            const ratio = ratioOf(desktopTokens.get(key)!, key);
            expect(ratio * 16, `${key} at 16px`).toBeCloseTo(px, 4);
        }
        for (const [name, px] of Object.entries(MOBILE_PX_AT_16)) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            const ratio = ratioOf(mobileTokens.get(key)!, key);
            expect(ratio * 16, `${key} mobile at 16px`).toBeCloseTo(px, 4);
        }
    });

    it("20px 宿主基准按比例缩放（含桌面与移动覆盖）", () => {
        const desktopAt20: Record<string, number> = {
            caption: 15,
            meta: 15,
            body: 16.25,
            title: 20,
            heading: 25,
            display: 30,
            hero: 35,
            "display-hero": 55,
            metric: 36.25,
            page: 27.5,
        };
        for (const [name, px] of Object.entries(desktopAt20)) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            expect(ratioOf(desktopTokens.get(key)!, key) * 20, `${key} at 20px`).toBeCloseTo(px, 4);
        }
        const mobileAt20: Record<string, number> = {
            display: 22.5,
            "display-hero": 27.5,
            metric: 22.5,
            caption: 15,
            meta: 15,
            smaller: 15,
            micro: 15,
        };
        for (const [name, px] of Object.entries(mobileAt20)) {
            const key = name === "display-hero" ? "--lv-type-display-hero" : `--lv-type-${name}-size`;
            expect(ratioOf(mobileTokens.get(key)!, key) * 20, `${key} mobile at 20px`).toBeCloseTo(px, 4);
        }
    });
});
