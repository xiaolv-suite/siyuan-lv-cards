/**
 * T-P1-12：移动端「跳过」等工具栏按钮必须是真实 ≥44×44 按钮，不再仅靠 36px 视觉 + ::after 热区。
 * 静态契约始终执行；Playwright 可用时在 390×844 粗指针视口量取真实 bounding box 并检查顶栏不溢出。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sass from "sass";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

function extractScopedBlock(src: string, header: string, fromIndex = 0): string {
    const start = src.indexOf(header, fromIndex);
    if (start < 0) throw new Error(`missing block: ${header}`);
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
        if (src[i] === "{") depth += 1;
        else if (src[i] === "}") {
            depth -= 1;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error(`unclosed block: ${header}`);
}

function extractRule(src: string, selector: string, fromIndex = 0): string {
    const start = src.indexOf(selector, fromIndex);
    if (start < 0) throw new Error(`missing rule: ${selector}`);
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
        if (src[i] === "{") depth += 1;
        else if (src[i] === "}") {
            depth -= 1;
            if (depth === 0) return src.slice(open + 1, i);
        }
    }
    throw new Error(`unclosed rule: ${selector}`);
}

describe("T-P1-12 移动端跳过按钮真实触控尺寸（静态）", () => {
    const toolbar = read("src/ui/review/ReviewToolbar.svelte");

    it("跳过按钮是真实 .lv-tool-btn（无 cram 例外）并带可访问名称", () => {
        const onClickIdx = toolbar.indexOf("onclick={onSkip}");
        expect(onClickIdx).toBeGreaterThan(0);
        const skip = toolbar.slice(toolbar.lastIndexOf("<button", onClickIdx), onClickIdx + "onclick={onSkip}".length);
        expect(skip).toContain('class="b3-button b3-button--small lv-btn-ghost lv-tool-btn"');
        expect(skip).toContain('aria-label={t.review?.skip ?? "跳过"}');
        expect(skip).toContain("onclick={onSkip}");
        expect(skip).not.toContain("lv-cram-btn");
    });

    it("≤680 media/container 两段规则均把真实按钮撑到 44×44，且范围胶囊与窄屏突击钮同步 44", () => {
        for (const header of ["@media (max-width: 680px)", "@container (max-width: 680px)"]) {
            const block = extractScopedBlock(toolbar, header, toolbar.lastIndexOf(header));
            const tools = extractRule(block, ".lv-head-tools {");
            const btn = extractRule(tools, ".lv-tool-btn {");
            expect(btn).toMatch(/min-width:\s*44px !important;/);
            expect(btn).toMatch(/min-height:\s*44px !important;/);
            expect(btn).toMatch(/height:\s*44px !important;/);
            expect(tools).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\)\s*\{\s*width:\s*44px;\s*padding:\s*0 !important;\s*\}/);
            const scope = extractRule(tools, ".lv-scope-summary {");
            expect(scope).toMatch(/height:\s*44px !important;/);
            expect(scope).toMatch(/min-height:\s*44px !important;/);
        }
        for (const header of ["@media (max-width: 340px)", "@container (max-width: 340px)"]) {
            const block = extractScopedBlock(toolbar, header, toolbar.lastIndexOf(header));
            expect(block).toMatch(/\.lv-cram-btn\s*\{[\s\S]*?min-width:\s*44px !important;[\s\S]*?width:\s*44px;/);
        }
    });
});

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

function componentStyle(rel: string): string {
    const text = read(rel);
    const m = text.match(/<style[^>]*>([\s\S]*?)<\/style>/);
    if (!m) throw new Error(`no <style> in ${rel}`);
    let raw = m[1];
    for (let guard = 0; guard < 200; guard += 1) {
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

describe.skipIf(!chromium)("T-P1-12 移动端跳过按钮真实触控尺寸（390px 真实布局）", () => {
    it("390×844 粗指针：跳过/撤销/星标/更多真实按钮均 ≥44×44，编辑隐藏，顶栏不溢出", { timeout: 90_000 }, async (ctx: any) => {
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
            const css = `${baseCss}\n${componentStyle("src/ui/review/ReviewToolbar.svelte")}`;
            const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style>
<style>
html,body{margin:0;padding:0;width:390px;height:844px;overflow:auto;background:#f7f7fa}
.fn__flex-1{flex:1 1 0%;min-width:0}
.lv-cards-root{width:390px}
.lv-review{width:390px;min-height:0;display:block}
</style></head>
<body><div class="lv-cards-root"><div class="lv-review">
  <div class="lv-head-row lv-head-tools" data-t="toolbar">
    <div class="lv-head-tools-scroll">
      <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-scope-summary" data-t="scope" aria-label="本场偏好">
        <span class="lv-scope-summary-text">全部卡片</span>
      </button>
      <div class="fn__flex-1"></div>
      <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-tool-btn" data-t="undo" aria-label="撤销">
        <span class="lv-tool-btn-label">撤销</span>
      </button>
      <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-tool-btn" data-t="skip" aria-label="跳过">
        <span class="lv-tool-btn-label">跳过</span>
      </button>
      <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-tool-btn lv-edit-btn" data-t="edit" aria-label="编辑">
        <span class="lv-tool-btn-label">编辑</span>
      </button>
    </div>
    <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-tool-btn lv-tool-btn--pinned" data-t="star" aria-label="星标重点卡片">
      <span class="lv-tool-btn-label">星标</span>
    </button>
    <div class="lv-toolbar-more-wrap">
      <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-tool-btn" data-t="more" aria-label="更多动作">
        ··· <span class="lv-tool-btn-label">更多</span>
      </button>
    </div>
  </div>
</div></div></body></html>`;

            const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
            const page = await mctx.newPage();
            await page.setContent(html, { waitUntil: "load" });
            const measured = await page.evaluate(() => {
                const readRect = (sel: string) => {
                    const el = document.querySelector(sel) as HTMLElement | null;
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {
                        x: r.x,
                        right: r.right,
                        w: Math.round(r.width * 100) / 100,
                        h: Math.round(r.height * 100) / 100,
                        display: cs.display,
                    };
                };
                const toolbar = document.querySelector('[data-t="toolbar"]') as HTMLElement;
                const visibleButtons = [...toolbar.querySelectorAll(".lv-tool-btn")].filter((el) => {
                    const cs = getComputedStyle(el as Element);
                    const r = (el as HTMLElement).getBoundingClientRect();
                    return cs.display !== "none" && r.width > 0 && r.height > 0;
                });
                return {
                    scope: readRect('[data-t="scope"]'),
                    undo: readRect('[data-t="undo"]'),
                    skip: readRect('[data-t="skip"]'),
                    edit: readRect('[data-t="edit"]'),
                    star: readRect('[data-t="star"]'),
                    more: readRect('[data-t="more"]'),
                    toolbar: readRect('[data-t="toolbar"]'),
                    visibleCount: visibleButtons.length,
                    visibleRects: visibleButtons.map((el) => {
                        const r = el.getBoundingClientRect();
                        return { w: r.width, h: r.height, right: r.right };
                    }),
                    docSW: document.documentElement.scrollWidth,
                    innerW: window.innerWidth,
                };
            });
            const skip = measured.skip;
            expect(skip, "skip button exists").toBeTruthy();
            expect(skip.w, "skip real button width >=44").toBeGreaterThanOrEqual(43.5);
            expect(skip.h, "skip real button height >=44").toBeGreaterThanOrEqual(43.5);
            expect(measured.edit?.display, "edit remains hidden on mobile").toBe("none");
            expect(measured.visibleCount, "undo/skip/star/more visible on topbar").toBeGreaterThanOrEqual(4);
            for (const r of measured.visibleRects) {
                expect(r.w, "visible tool button width >=44").toBeGreaterThanOrEqual(43.5);
                expect(r.h, "visible tool button height >=44").toBeGreaterThanOrEqual(43.5);
                expect(r.right, "tool button stays inside 390px viewport").toBeLessThanOrEqual(390.5);
            }
            expect(measured.scope?.w ?? 0, "scope summary stays usable").toBeGreaterThan(40);
            expect(measured.toolbar?.right ?? 999, "toolbar stays inside 390px viewport").toBeLessThanOrEqual(390.5);
            expect(measured.docSW, "no horizontal overflow at 390px").toBeLessThanOrEqual(measured.innerW);
            await mctx.close();
        } finally {
            await browser.close();
        }
    });
});
