/**
 * T-P2-11：390px 手机卡面里的宽 Markdown 表格 / LaTeX / Mermaid / 代码块各自独立横滑，
 * 不撑宽卡面、不出现整页横向滚动条；同时校验宽图自然宽度画布。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sass from "sass";
import { parseMermaidNaturalWidth } from "../src/libs/mermaid-render";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

function componentStyle(rel: string): string {
    const text = read(rel);
    const m = text.match(/<style[^>]*>([\s\S]*?)<\/style>/);
    if (!m) throw new Error(`no <style> in ${rel}`);
    let raw = m[1];
    for (let guard = 0; guard < 500; guard += 1) {
        const start = raw.indexOf(":global(");
        if (start < 0) break;
        let depth = 1;
        let i = start + ":global(".length;
        for (; i < raw.length && depth > 0; i += 1) {
            if (raw[i] === "(") depth += 1;
            else if (raw[i] === ")") depth -= 1;
        }
        raw = raw.slice(0, start) + raw.slice(start + ":global(".length, i - 1) + raw.slice(i);
    }
    return sass.compileString(raw, { style: "expanded" }).css;
}

function loadPlaywright(): any | null {
    for (const candidate of [
        "playwright",
        "@playwright/test",
        resolve(root, "..", "小驴管家", "node_modules", "playwright"),
        resolve(root, "..", "小驴雷切", "node_modules", "@playwright", "test"),
    ]) {
        try {
            return require(candidate);
        } catch {
            /* next */
        }
    }
    return null;
}
const playwright = loadPlaywright();
const chromium: any = playwright?.chromium ?? null;
const UI_REGRESSION_STRICT = process.env.CARDS_UI_REGRESSION_STRICT === "1";
if (!chromium && UI_REGRESSION_STRICT) {
    throw new Error("CARDS_UI_REGRESSION_STRICT=1 需要 Playwright 与 Chromium；未解析到 Playwright，禁止静默跳过");
}

describe("T-P2-11 宽内容独立横滑（静态 + 纯逻辑）", () => {
    it("卡面与全局样式均把表格/公式/Mermaid 约束为独立横滑容器（含 max-width:100% 与 overflow-x:auto）", () => {
        const indexScss = read("src/index.scss");
        const body = read("src/ui/review/ReviewCardBody.svelte");
        // 全局统一卡面
        expect(indexScss).toMatch(/\.lv-mermaid-rendered\s*\{[^}]*overflow-x:\s*auto/);
        expect(indexScss).toMatch(/\.lv-mermaid-rendered\s*\{[^}]*max-width:\s*100%/);
        expect(indexScss).toMatch(/\.lv-mermaid-canvas\s*\{/);
        expect(indexScss).toMatch(/\.language-math,\s*\.katex-display\s*\{[^}]*overflow-x:\s*auto/);
        expect(indexScss).toMatch(/\.table,\s*\[data-type="NodeTable"\],\s*\.lv-table-wrap\s*\{[^}]*overflow-x:\s*auto/);
        expect(indexScss).toMatch(/pre\s*\{[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/);
        // 复习卡面（ReviewCardBody）
        expect(body).toMatch(/\.lv-card-content\s*\{[^}]*min-width:\s*0/);
        expect(body).toMatch(/:global\(\.katex-display\)\s*\{[^}]*display:\s*block[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/);
        expect(body).toMatch(/:global\(\.katex-display\)\s*>\s*:global\(\.katex\)\s*\{[^}]*min-width:\s*max-content/);
        expect(body).toMatch(/:global\(\.table\),\s*:global\(\[data-type="NodeTable"\]\),\s*:global\(\.lv-table-wrap\)\s*\{[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/);
        expect(body).toMatch(/:global\(\.lv-mermaid-rendered\)\s*\{[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/);
        expect(body).toMatch(/\.lv-table-wrap\) :global\(table\)\s*\{[^}]*display:\s*table[^}]*max-width:\s*none/);
    });

    it("mermaid SVG 自然宽度解析（viewBox 优先、width 兜底、异常返回 0）", () => {
        expect(parseMermaidNaturalWidth('<svg viewBox="0 0 1234 400" width="100%"></svg>')).toBe(1234);
        expect(parseMermaidNaturalWidth('<svg width="640px" height="200"></svg>')).toBe(640);
        expect(parseMermaidNaturalWidth("<svg viewBox='0,0,88.5,20'></svg>")).toBe(89);
        expect(parseMermaidNaturalWidth("<svg viewBox='0 0 0 10'></svg>")).toBe(0);
        expect(parseMermaidNaturalWidth("")).toBe(0);
        expect(parseMermaidNaturalWidth("<svg viewBox='0 0 999999 10'></svg>")).toBe(6000);
    });

    it("mermaid-render 把渲染结果装入自然宽度画布（.lv-mermaid-canvas）", () => {
        const src = read("src/libs/mermaid-render.ts");
        expect(src).toContain('canvas.className = "lv-mermaid-canvas"');
        expect(src).toContain("canvas.style.width = `${naturalWidth}px`");
        expect(src).toContain("host.replaceChildren(canvas)");
    });
});

describe.skipIf(!chromium)("T-P2-11 390×844 宽表格/LaTeX/Mermaid 独立横滑（真实布局）", () => {
    it("整页与卡面不横向溢出，宽表格/公式/Mermaid/代码块各自成为横滑容器", { timeout: 90_000 }, async (ctx: any) => {
        let browser: any;
        try {
            browser = await chromium.launch({ headless: true });
        } catch (err) {
            if (UI_REGRESSION_STRICT) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            if (/Executable doesn't exist|browserType\.launch|Failed to launch/i.test(msg)) {
                ctx.skip();
                return;
            }
            throw err;
        }
        try {
            const baseCss = sass.compile(resolve(root, "src", "index.scss"), {
                style: "expanded",
                loadPaths: [resolve(root, "src")],
            }).css;
            const css = `${baseCss}\n${componentStyle("src/ui/review/ReviewCardBody.svelte")}\n${componentStyle("src/ui/review.svelte")}`;
            const ths = Array.from({ length: 8 }, (_, i) => `<th>指标列 ${i + 1}</th>`).join("");
            const tds = Array.from({ length: 8 }, (_, i) => `<td>数值样本-${i + 1}-2027</td>`).join("");
            const longFormula = Array.from({ length: 40 }, (_, i) => `a_{${i + 1}} x^{${i + 1}}`).join(" + ");
            const longCode = Array.from({ length: 60 }, (_, i) => `token_${i}`).join(" + ");
            const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style>
<style>
html,body{margin:0;padding:0;width:390px;height:844px;overflow:auto;background:#f7f7fa}
body{font-family:system-ui,sans-serif}
.lv-cards-root{width:390px}
.lv-sim-shell{height:844px;display:flex}
.lv-sim-shell>.lv-review{flex:1 1 auto;min-width:0}
.b3-typography table{border-collapse:collapse}
</style></head>
<body><div class="lv-cards-root"><div class="lv-sim-shell"><div class="lv-review">
  <main class="lv-review-stage-center">
    <div class="lv-card b3-typography" style="max-width:880px;width:100%;">
      <div class="lv-card-content lv-unified-face" data-testid="content">
        <div class="table lv-table-wrap" data-testid="wide-table" data-type="NodeTable">
          <table><thead><tr>${ths}</tr></thead><tbody><tr>${tds}</tr></tbody></table>
        </div>
        <div class="render-node" data-type="math" data-testid="wide-math">
          <span class="katex-display"><span class="katex"><span class="katex-html" style="white-space:nowrap">${longFormula}</span></span></span>
        </div>
        <div class="lv-mermaid-rendered" data-testid="wide-mermaid">
          <div class="lv-mermaid-canvas" style="width:1100px;max-width:none">
            <svg width="100%" viewBox="0 0 1100 400" style="display:block"><rect x="0" y="0" width="1100" height="400" fill="#e8ecff"/></svg>
          </div>
        </div>
        <pre data-testid="wide-pre">${longCode}</pre>
      </div>
    </div>
  </main>
</div></div></div></body></html>`;

            const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
            const page = await mctx.newPage();
            await page.setContent(html, { waitUntil: "load" });
            const measured = await page.evaluate(() => {
                const measure = (sel: string) => {
                    const el = document.querySelector(sel) as HTMLElement | null;
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {
                        left: r.left,
                        right: r.right,
                        width: r.width,
                        clientWidth: el.clientWidth,
                        scrollWidth: el.scrollWidth,
                        overflowX: cs.overflowX,
                        maxWidth: cs.maxWidth,
                    };
                };
                return {
                    docSW: document.documentElement.scrollWidth,
                    bodySW: document.body.scrollWidth,
                    innerW: window.innerWidth,
                    content: measure('[data-testid="content"]'),
                    card: measure(".lv-card"),
                    stage: measure(".lv-review-stage-center"),
                    table: measure('[data-testid="wide-table"]'),
                    math: measure('[data-testid="wide-math"] .katex-display'),
                    mermaid: measure('[data-testid="wide-mermaid"]'),
                    pre: measure('[data-testid="wide-pre"]'),
                };
            });
            // 整页无横向滚动条
            expect(measured.docSW, "document has no horizontal overflow").toBeLessThanOrEqual(measured.innerW);
            expect(measured.bodySW, "body has no horizontal overflow").toBeLessThanOrEqual(measured.innerW);
            // 卡面与内容区不被撑宽（内部元素各自滚动）
            for (const key of ["stage", "card", "content"] as const) {
                const m = measured[key];
                expect(m, `${key} exists`).toBeTruthy();
                expect(m!.scrollWidth, `${key} does not scroll horizontally as a whole`).toBeLessThanOrEqual(m!.clientWidth + 1);
                expect(m!.right, `${key} stays inside 390px`).toBeLessThanOrEqual(390.5);
            }
            // 宽表格 / 块级公式 / Mermaid / 代码块：独立横滑容器，超出部分横向滚动
            for (const key of ["table", "math", "mermaid", "pre"] as const) {
                const m = measured[key];
                expect(m, `${key} exists`).toBeTruthy();
                expect(["auto", "scroll"], `${key} overflow-x is auto/scroll`).toContain(m!.overflowX);
                expect(m!.scrollWidth, `${key} carries its own horizontal overflow`).toBeGreaterThan(m!.clientWidth);
                expect(m!.left, `${key} left >= 0`).toBeGreaterThanOrEqual(-0.5);
                expect(m!.right, `${key} right <= 390`).toBeLessThanOrEqual(390.5);
            }
            await mctx.close();
        } finally {
            await browser.close();
        }
    });
});
