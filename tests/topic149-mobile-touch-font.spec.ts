/**
 * topic#149 闪卡 390 移动触控 44px 补漏 + 移动可读字号真实计算断言。
 *
 * 用 Playwright 自带 headless shell（不传 channel / executablePath）加载
 * 实仓编译后的 src/index.scss 与相关 Svelte 组件样式，在 390×844 粗指针与
 * 1440×900 细指针下量取真实 getBoundingClientRect / getComputedStyle：
 *   1) Hub 今日页 6 按钮（突击快刷/卡组管理/闪卡明细/待处理与恢复/去唤醒/查看学习统计）
 *      与制卡页签（制卡工作台/收件箱）≥44×44；
 *   2) 复习屏 提示 / AI 陪练 / 可点面包屑节点 ≥44×44；
 *   3) 390 下 `.lv-hub-mobile-count` 字号 ≥12px；390 无横向溢出；
 *   4) 1440 细指针保持紧凑（不被移动规则撑大）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sass from "sass";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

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
    // 无 Playwright 依赖的 CI 环境（仅 checkout 本仓）优雅跳过整组，不阻断测试收集。
    return null;
}
const playwright = loadPlaywright();
const chromium: any = playwright?.chromium ?? null;
const UI_REGRESSION_STRICT = process.env.CARDS_UI_REGRESSION_STRICT === "1";
if (!chromium && UI_REGRESSION_STRICT) {
    throw new Error("CARDS_UI_REGRESSION_STRICT=1 需要 Playwright 与 Chromium；未解析到 Playwright，禁止静默跳过");
}

function read(rel: string): string {
    return readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");
}

function componentStyle(rel: string): string {
    const text = read(rel);
    const m = text.match(/<style[^>]*>([\s\S]*?)<\/style>/);
    if (!m) throw new Error(`topic149: no <style> in ${rel}`);
    // Svelte :global(...) 在真实编译时剥掉外壳；夹具在裸 CSS 中同样剥掉（支持嵌套括号）。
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

let baseCss = "";
beforeAll(() => {
    baseCss = sass.compile(resolve(root, "src", "index.scss"), {
        style: "expanded",
        loadPaths: [resolve(root, "src")],
    }).css;
    baseCss += "\n" + componentStyle("src/ui/dashboard.svelte");
    baseCss += "\n" + componentStyle("src/ui/hub.svelte");
    baseCss += "\n" + componentStyle("src/ui/review/ReviewAnswerSection.svelte");
    baseCss += "\n" + componentStyle("src/ui/review/ReviewAiCoach.svelte");
    baseCss += "\n" + componentStyle("src/ui/review/ReviewCardBreadcrumbs.svelte");
});

function pageHtml(body: string, width: number, height: number): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${baseCss}</style>
<style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:auto;background:#f7f7fa}
.porthole{width:${width}px;height:${height}px;overflow:auto}</style></head>
<body><div class="lv-cards-root"><div class="porthole">${body}</div></div></body></html>`;
}

const hubBody = `
<div class="lv-hub" style="width:100%;height:auto;overflow:visible">
  <div class="lv-hub-bar">
    <nav class="lv-hub-subnav" aria-label="子导航">
      <button type="button" class="lv-hub-subnav-btn lv-hub-subnav-active" data-t="subnav-authoring">制卡工作台</button>
      <button type="button" class="lv-hub-subnav-btn" data-t="subnav-inbox">收件箱</button>
    </nav>
  </div>
  <div class="lv-hub-panel">
    <section class="lv-section">
      <div class="lv-pagehead lv-pagehead--with-actions">
        <div class="lv-today-decks-head-actions">
          <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" data-t="cram-all"><span>考前突击快刷</span></button>
          <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" data-t="deck-manage"><span>卡组管理</span></button>
          <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" data-t="deck-detail"><span>闪卡明细</span></button>
        </div>
      </div>
    </section>
    <div class="lv-todo-quiet">
      <div class="lv-todo-quiet-left"><span>暂无待处理</span></div>
      <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" data-t="todo-recovery"><span>待处理与恢复</span></button>
    </div>
    <section class="lv-section">
      <div class="lv-section-actions">
        <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" data-t="todo-recovery-actions"><span>待处理与恢复</span></button>
      </div>
      <div class="lv-todo-row">
        <span>发现 3 处包含重点高亮但尚未制卡的沉睡知识</span>
        <div class="fn__flex" style="gap:4px;align-items:center">
          <button type="button" class="b3-button b3-button--small lv-btn-primary" data-t="dormant-awake"><span>去唤醒</span></button>
        </div>
      </div>
    </section>
    <div class="lv-today-stats-entry">
      <div class="lv-today-stats-entry-info">
        <span class="lv-today-stats-entry-icon" aria-hidden="true"></span>
        <div class="lv-today-stats-entry-text"><strong>统计</strong><small>复习热力图、学习日历</small></div>
      </div>
      <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-stats-entry" data-t="view-stats"><span>查看学习统计 →</span></button>
    </div>
  </div>
  <nav class="lv-hub-mobile-nav" aria-label="主要导航">
    ${["今日", "卡组", "集市", "制卡", "学习", "统计"]
        .map(
            (label, i) => `<button type="button" class="lv-hub-mobile-btn${i === 0 ? " lv-hub-mobile-active" : ""}">
      <span class="lv-hub-mobile-icon">${i === 0 ? '<span class="lv-hub-mobile-count" data-t="mobile-count">26</span>' : ""}</span>
      <span class="lv-hub-mobile-label">${label}</span></button>`,
        )
        .join("")}
  </nav>
</div>`;

const reviewBody = `
<div class="lv-review" style="width:100%;height:auto;min-height:0;overflow:visible;display:block">
  <div class="lv-card-source-breadcrumb" data-t="breadcrumb-pill">
    <div class="lv-breadcrumb-btn">
      <span class="lv-breadcrumb-icon"></span>
      <span class="lv-breadcrumb-text">
        <span class="lv-breadcrumb-node is-clickable" role="button" tabindex="0" data-t="breadcrumb-node">示例卡</span>
      </span>
    </div>
    <button type="button" class="lv-breadcrumb-toggle" data-t="breadcrumb-toggle" aria-label="隐藏父路径">‹</button>
    <button type="button" class="lv-breadcrumb-locate-btn" data-t="breadcrumb-preview" aria-label="只读预览">👁</button>
    <button type="button" class="lv-breadcrumb-locate-btn" data-t="breadcrumb-locate" aria-label="定位">✎</button>
  </div>
  <div class="lv-answer-action-dock">
    <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-dock-hint-btn" data-t="hint-btn"><span>提示</span></button>
  </div>
  <div class="lv-coach">
    <button type="button" class="b3-button b3-button--small b3-button--outline lv-coach__trigger" data-t="coach-btn"><span>AI 陪练</span></button>
  </div>
</div>`;

async function measure(page: any, selectors: string[]) {
    return page.evaluate((sels: string[]) => {
        const out: Record<string, any> = {};
        for (const sel of sels) {
            const el = document.querySelector(sel);
            if (!el) {
                out[sel] = null;
                continue;
            }
            const r = (el as HTMLElement).getBoundingClientRect();
            const cs = getComputedStyle(el as Element);
            out[sel] = {
                w: Math.round(r.width * 10) / 10,
                h: Math.round(r.height * 10) / 10,
                fs: parseFloat(cs.fontSize),
                display: cs.display,
            };
        }
        return {
            rects: out,
            docSW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
            coarse: window.matchMedia("(pointer: coarse)").matches,
        };
    }, selectors);
}

const MOBILE_SELECTORS = [
    '[data-t="cram-all"]',
    '[data-t="deck-manage"]',
    '[data-t="deck-detail"]',
    '[data-t="todo-recovery"]',
    '[data-t="todo-recovery-actions"]',
    '[data-t="dormant-awake"]',
    '[data-t="view-stats"]',
    '[data-t="subnav-authoring"]',
    '[data-t="subnav-inbox"]',
    '[data-t="hint-btn"]',
    '[data-t="coach-btn"]',
    '[data-t="breadcrumb-node"]',
    '[data-t="mobile-count"]',
];

describe.skipIf(!chromium)("topic#149 · 闪卡 390 移动触控 44px 与移动字号真实计算", () => {
    it("390×844 粗指针：12 个可点控件/变体 ≥44×44、移动计数 ≥12px、无横向溢出；1440 细指针保持紧凑", { timeout: 90_000 }, async (ctx: any) => {
        let browser: any;
        try {
            browser = await chromium.launch({ headless: true });
        } catch (err) {
            if (UI_REGRESSION_STRICT) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            if (/Executable doesn't exist|browserType\.launch|Failed to launch/i.test(msg)) {
                // 解析到 playwright 但环境未安装 Chromium/headless shell：优雅跳过而非失败（UI Regression 严格模式除外）。
                ctx.skip();
                return;
            }
            throw err;
        }
        try {
            // ---------- 390×844 粗指针（Hub 今日页） ----------
            const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
            const mp = await mctx.newPage();
            await mp.setContent(pageHtml(hubBody, 390, 844), { waitUntil: "load" });
            const hubM = await measure(mp, MOBILE_SELECTORS.filter((s) => !s.includes("hint-btn") && !s.includes("coach-btn") && !s.includes("breadcrumb-node")));
            expect(hubM.coarse, "390 模拟应命中 pointer:coarse").toBe(true);
            expect(hubM.docSW, "390 Hub 不得横向溢出").toBeLessThanOrEqual(hubM.innerW);
            for (const sel of ['[data-t="cram-all"]', '[data-t="deck-manage"]', '[data-t="deck-detail"]', '[data-t="todo-recovery"]', '[data-t="todo-recovery-actions"]', '[data-t="dormant-awake"]', '[data-t="view-stats"]', '[data-t="subnav-authoring"]', '[data-t="subnav-inbox"]']) {
                const r = hubM.rects[sel];
                expect(r, `${sel} 应存在`).toBeTruthy();
                expect(r.h, `${sel} 高应 ≥44`).toBeGreaterThanOrEqual(43.5);
                expect(r.w, `${sel} 宽应 ≥44`).toBeGreaterThanOrEqual(43.5);
            }
            expect(hubM.rects['[data-t="mobile-count"]'].fs, "390 移动计数徽标字号应 ≥12px").toBeGreaterThanOrEqual(12);
            expect(hubM.rects['[data-t="mobile-count"]'].display, "390 移动底栏应可见").not.toBe("none");

            // ---------- 390×844 粗指针（复习屏） ----------
            await mp.setContent(pageHtml(reviewBody, 390, 844), { waitUntil: "load" });
            const revM = await measure(mp, ['[data-t="hint-btn"]', '[data-t="coach-btn"]', '[data-t="breadcrumb-node"]']);
            expect(revM.docSW, "390 复习屏不得横向溢出").toBeLessThanOrEqual(revM.innerW);
            for (const sel of ['[data-t="hint-btn"]', '[data-t="coach-btn"]', '[data-t="breadcrumb-node"]']) {
                const r = revM.rects[sel];
                expect(r, `${sel} 应存在`).toBeTruthy();
                expect(r.h, `${sel} 高应 ≥44`).toBeGreaterThanOrEqual(43.5);
                expect(r.w, `${sel} 宽应 ≥44`).toBeGreaterThanOrEqual(43.5);
            }
            await mctx.close();

            // ---------- 1440×900 细指针：桌面保持紧凑 ----------
            const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
            const dp = await dctx.newPage();
            await dp.setContent(pageHtml(hubBody, 1440, 900), { waitUntil: "load" });
            const hubD = await measure(dp, ['[data-t="cram-all"]', '[data-t="todo-recovery"]', '[data-t="dormant-awake"]', '[data-t="view-stats"]', '[data-t="subnav-authoring"]']);
            expect(hubD.coarse).toBe(false);
            expect(hubD.docSW, "1440 不得横向溢出").toBeLessThanOrEqual(hubD.innerW);
            for (const sel of ['[data-t="cram-all"]', '[data-t="todo-recovery"]', '[data-t="dormant-awake"]', '[data-t="view-stats"]']) {
                const r = hubD.rects[sel];
                expect(r, `${sel} 桌面应存在`).toBeTruthy();
                expect(r.h, `${sel} 1440 桌面不应被撑到 44px`).toBeLessThanOrEqual(36);
            }
            expect(hubD.rects['[data-t="subnav-authoring"]'].h, "1440 制卡页签保持紧凑").toBeLessThanOrEqual(34);

            await dp.setContent(pageHtml(reviewBody, 1440, 900), { waitUntil: "load" });
            const revD = await measure(dp, ['[data-t="hint-btn"]', '[data-t="coach-btn"]', '[data-t="breadcrumb-node"]']);
            expect(revD.docSW).toBeLessThanOrEqual(revD.innerW);
            for (const sel of ['[data-t="hint-btn"]', '[data-t="coach-btn"]', '[data-t="breadcrumb-node"]']) {
                const r = revD.rects[sel];
                expect(r.h, `${sel} 1440 桌面不应被撑到 44px`).toBeLessThanOrEqual(36);
            }
            await dctx.close();
        } finally {
            await browser.close();
        }
    });
});
