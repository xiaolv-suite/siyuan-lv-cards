/**
 * W5-A2：小驴闪卡 UI Regression（test:ui）axe-core 无障碍门禁。
 *
 * 复用 topic149 的真浏览器 + 编译后生产样式 + 真实组件标记范式，扫描四类生产界面：
 * dashboard（今日概览）/ hub（今日首页与移动底栏）/ review（复习面包屑与操作坞）/ settings（设置页）；
 * 桌面 1440×900 与移动 390×844 × 浅/深主题，共 16 场景。
 * 注入本地 axe-core/axe.min.js，仅 critical/serious 判红（必须为 0）；严禁 skip 兜底。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as sass from "sass";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve("axe-core/axe.min.js");
const BLOCKING_IMPACTS = new Set(["critical", "serious"]);

function loadPlaywright(): any {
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
    throw new Error("W5-A2 axe 门禁需要 Playwright 与 Chromium；未解析到 Playwright，禁止跳过");
}
const playwright = loadPlaywright();
const chromium: any = playwright.chromium;
if (!chromium) throw new Error("W5-A2 axe 门禁需要 Playwright Chromium；未解析到 chromium，禁止跳过");

function read(rel: string): string {
    return readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");
}

function componentStyle(rel: string): string {
    const text = read(rel);
    const m = text.match(/\n<style[^>]*>([\s\S]*?)<\/style>/);
    if (!m) throw new Error(`w5-axe: no <style> in ${rel}`);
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
    for (const rel of [
        "src/ui/dashboard.svelte",
        "src/ui/hub.svelte",
        "src/ui/settings.svelte",
        "src/ui/review.svelte",
        "src/ui/review/ReviewAnswerSection.svelte",
        "src/ui/review/ReviewAiCoach.svelte",
        "src/ui/review/ReviewCardBreadcrumbs.svelte",
        "src/ui/kit/LvPage.svelte",
        "src/ui/kit/LvSection.svelte",
        "src/ui/kit/LvRow.svelte",
        "src/ui/kit/LvSwitch.svelte",
        "src/ui/kit/LvSelect.svelte",
    ]) {
        baseCss += "\n" + componentStyle(rel);
    }
});

function pageHtml(body: string, width: number, height: number, theme: "light" | "dark"): string {
    const dark = theme === "dark";
    return `<!doctype html><html lang="zh-CN"${dark ? ' data-theme-mode="dark"' : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${baseCss}</style>
<style>
html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:auto;background:${dark ? "#15171d" : "#f7f7fa"}}
body{${dark ? "color-scheme:dark;" : ""}}
.b3-button--text{border-color:transparent;background-color:transparent}
.porthole{width:${width}px;height:${height}px;overflow:auto}
</style></head>
<body class="${dark ? "theme--dark body--dark" : ""}"><div class="lv-cards-root"${dark ? ' data-theme-mode="dark"' : ""}><div class="porthole">${body}</div></div></body></html>`;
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
    <button type="button" class="lv-hub-mobile-btn lv-hub-mobile-active">
      <span class="lv-hub-mobile-icon"><span class="lv-hub-mobile-count" data-t="mobile-count">26</span></span>
      <span class="lv-hub-mobile-label">今日</span></button>
    <button type="button" class="lv-hub-mobile-btn"><span class="lv-hub-mobile-icon"></span><span class="lv-hub-mobile-label">卡组</span></button>
    <button type="button" class="lv-hub-mobile-btn"><span class="lv-hub-mobile-icon"></span><span class="lv-hub-mobile-label">集市</span></button>
    <button type="button" class="lv-hub-mobile-btn"><span class="lv-hub-mobile-icon"></span><span class="lv-hub-mobile-label">制卡</span></button>
    <button type="button" class="lv-hub-mobile-btn"><span class="lv-hub-mobile-icon"></span><span class="lv-hub-mobile-label">学习</span></button>
    <button type="button" class="lv-hub-mobile-btn"><span class="lv-hub-mobile-icon"></span><span class="lv-hub-mobile-label">统计</span></button>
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
  <div class="lv-card-content">
    <p>请回忆：间隔重复中，期望保留率越高，意味着什么？</p>
  </div>
  <div class="lv-rating-bar" role="group" aria-label="评分">
    <button type="button" class="lv-btn-rate lv-b1">不认识</button>
    <button type="button" class="lv-btn-rate lv-b2">模糊</button>
    <button type="button" class="lv-btn-rate lv-b3">认识</button>
    <button type="button" class="lv-btn-rate lv-b4">熟练</button>
  </div>
</div>`;

const dashboardBody = `
<div class="lv-dashboard" role="main" aria-label="今日概览">
  <div class="lv-pagehead lv-pagehead--with-actions">
    <div class="lv-pagehead-main">
      <div class="lv-eyebrow">今日概览 · 2026-12-30</div>
      <div class="lv-pagehead-title">今日概览</div>
    </div>
    <div class="lv-pagehead-actions">
      <div class="lv-dashboard-action-group">
        <button class="b3-button b3-button--small b3-button--outline lv-btn-action" data-testid="dashboard-refresh-btn" title="刷新数据 (r)" aria-keyshortcuts="r">
          <span>刷新数据</span>
        </button>
      </div>
    </div>
  </div>
  <div class="lv-hero">
    <div class="lv-hero-text">
      <div class="lv-hero-badge-row"><span class="lv-tag lv-tag--brand">今日建议</span></div>
      <div class="lv-hero-title">先复习 8 张到期卡，再学 2 张新卡</div>
      <p class="lv-hero-desc">按当前学习节奏，今天约 6 分钟可以完成。</p>
      <div class="lv-hero-meta">
        <span class="lv-hero-kicker">今日节奏</span>
        <div class="lv-hero-budget-pill"><span class="lv-hero-budget-label">6 分钟</span></div>
      </div>
    </div>
    <div class="lv-hero-cta">
      <button type="button" class="lv-btn-primary lv-btn-wide">开始今日复习</button>
    </div>
    <div class="lv-hero-week" aria-label="本周学习">
      <div class="lv-hero-week-head">
        <span class="lv-hero-week-streak">连续 3 天</span>
        <span class="lv-hero-week-meta">本周目标 50%</span>
        <span class="lv-hero-week-meta">12.28–01.03</span>
      </div>
      <div class="lv-today-week-grid" role="list" aria-label="一周学习日">
        <div class="lv-today-week-day lv-today-week-day-active lv-today-week-day-today" role="listitem"><span class="lv-week-day-label">一</span><b class="lv-num">12</b></div>
        <div class="lv-today-week-day" role="listitem"><span class="lv-week-day-label">二</span><b class="lv-num">8</b></div>
        <div class="lv-today-week-day lv-today-week-day-future" role="listitem"><span class="lv-week-day-label">三</span><b class="lv-num">0</b></div>
      </div>
      <div class="lv-today-week-summary">本周已复习 20 张</div>
    </div>
  </div>
  <div class="lv-today-stats" role="region" aria-label="今日关键学习指标">
    <div class="lv-stat-cell"><div class="lv-stat"><span class="lv-stat-label">今日到期</span><b class="lv-stat-num">8</b></div></div>
    <div class="lv-stat-cell"><div class="lv-stat"><span class="lv-stat-label">今日新卡</span><b class="lv-stat-num">2</b></div></div>
    <div class="lv-stat-cell"><div class="lv-stat"><span class="lv-stat-label">已复习</span><b class="lv-stat-num">0</b></div></div>
  </div>
  <div class="lv-card2 lv-section2" id="sec-today-decks">
    <div class="lv-secthead">
      <span>今日卡组</span>
      <span class="lv-secthead-actions">
        <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" title="考前突击快刷" data-testid="dashboard-start-cram-btn"><span>突击快刷</span></button>
        <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool"><span>卡组管理</span></button>
        <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool"><span>全部卡组</span></button>
      </span>
    </div>
    <div class="lv-today-decks-list">
      <div class="lv-today-deck lv-today-deck--has-cards">
        <button type="button" class="lv-today-deck-main-btn" aria-label="生物学基础, 12 张卡片">
          <span class="lv-deck-icon-badge" aria-hidden="true"></span>
          <span class="lv-today-deck-name">生物学基础</span>
        </button>
        <span class="lv-today-deck-count">共 12 张卡片</span>
        <div class="lv-today-deck-actions">
          <button type="button" class="b3-button b3-button--small lv-btn-primary lv-deck-quick-btn" title="开始复习卡组「生物学基础」"><span>开始复习</span></button>
          <details>
            <summary class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn lv-more-btn" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false"></summary>
            <div class="lv-more-menu">
              <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn" title="突击复习"><span>突击复习</span></button>
              <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-deck-quick-btn" title="管理卡组"><span>管理卡组</span></button>
            </div>
          </details>
        </div>
      </div>
    </div>
  </div>
</div>`;

const settingsBody = `
<div class="lv-settings lv-cards-settings b3-typography" tabindex="-1">
  <div class="lv-settings-head">
    <div class="lv-searchbar">
      <span class="lv-searchbar-icon" aria-hidden="true"></span>
      <input class="b3-text-field fn__flex-1" placeholder="搜索配置项 (如: 快捷键 / 音效 / 目标 / AI / 导出)..." aria-label="搜索配置项" spellcheck="false" autocomplete="off" />
    </div>
    <nav class="lv-settings-nav-rail" aria-label="设置快速导航">
      <button type="button" class="lv-settings-nav-chip"><span>学习画像</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>功能模块</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>学习节奏</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>作答偏好</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>语音朗读</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>外观卡面</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>AI服务商</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>导入导出</span></button>
      <button type="button" class="lv-settings-nav-chip"><span>数据备份</span></button>
    </nav>
  </div>
  <div class="lv-settings-body">
    <div class="lv-card2 lv-section2" id="sec-persona">
      <div class="lv-secthead"><span>学习画像</span></div>
      <div class="fn__flex fn__flex-wrap lv-personas">
        <button class="lv-persona lv-persona-active"><div class="lv-persona-name">稳健备考</div><div class="ft__smaller ft__on-surface">均衡安排新卡与复习</div></button>
        <button class="lv-persona"><div class="lv-persona-name">冲刺突击</div><div class="ft__smaller ft__on-surface">优先到期与高频错题</div></button>
      </div>
      <div class="fn__flex fn__flex-wrap" style="gap:8px;margin-top:8px">
        <button class="b3-button b3-button--outline b3-button--small lv-btn-tool"><span>导出画像</span></button>
        <button type="button" class="b3-button b3-button--outline b3-button--small lv-btn-tool" aria-label="导入画像"><span>导入画像</span></button>
        <input type="file" accept="application/json,.json" aria-label="导入画像" hidden />
      </div>
    </div>
    <div class="lv-card2 lv-section2" id="sec-modules">
      <div class="lv-secthead"><span>功能模块</span></div>
      <label class="lv-row2">
        <div class="lv-row2-label"><div class="lv-row2-name">界面模式</div><div class="ft__smaller ft__on-surface lv-row2-hint">简洁模式隐藏考试、维护等高级入口</div></div>
        <div class="lv-row2-control"><select class="b3-select" aria-label="界面模式"><option value="simple">简洁</option><option value="advanced">高级</option></select></div>
      </label>
      <label class="lv-row2">
        <div class="lv-row2-label"><div class="lv-row2-name">顶栏点击直达复习</div><div class="ft__smaller ft__on-surface lv-row2-hint">点击顶栏图标直接进入复习</div></div>
        <div class="lv-row2-control"><input class="b3-switch" type="checkbox" checked aria-label="顶栏点击直达复习" /></div>
      </label>
      <label class="lv-row2">
        <div class="lv-row2-label"><div class="lv-row2-name">复习模块</div><div class="ft__smaller ft__on-surface lv-row2-hint">复习、统计与错题回流</div></div>
        <div class="lv-row2-control"><input class="b3-switch" type="checkbox" checked disabled aria-label="复习模块" /></div>
      </label>
    </div>
    <div class="lv-card2 lv-section2" id="sec-studyRhythm">
      <div class="lv-secthead">
        <span>学习节奏</span>
        <span class="lv-secthead-actions">
          <button type="button" class="b3-button b3-button--small b3-button--text lv-btn-tool" title="恢复学习节奏默认设置"><span>恢复默认</span></button>
        </span>
      </div>
      <label class="lv-row2">
        <div class="lv-row2-label"><div class="lv-row2-name">每日新卡上限</div><div class="ft__smaller ft__on-surface lv-row2-hint">控制每天引入的新卡片数量</div></div>
        <div class="lv-row2-control"><input class="b3-text-field" type="number" value="10" aria-label="每日新卡上限" /></div>
      </label>
      <label class="lv-row2">
        <div class="lv-row2-label"><div class="lv-row2-name">每日复习上限</div><div class="ft__smaller ft__on-surface lv-row2-hint">控制每天复习数量上限</div></div>
        <div class="lv-row2-control"><input class="b3-text-field" type="number" value="100" aria-label="每日复习上限" /></div>
      </label>
      <div class="lv-notice">当前生效：三档评分</div>
    </div>
    <div class="lv-card2 lv-section2" id="sec-appearance">
      <div class="lv-secthead"><span>外观卡面</span></div>
      <div class="lv-notice" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <div class="lv-eyebrow">卡面预览</div>
        <div class="lv-card2 lv-settings-card-preview" style="max-width:340px">
          <div class="lv-card-content">示例题面内容</div>
          <div class="lv-settings-preview-rating" style="margin-top:8px;display:flex;gap:4px;flex-wrap:wrap">
            <span class="lv-chip2 lv-chip2--warn">不认识</span>
            <span class="lv-chip2 lv-chip2--default">模糊</span>
            <span class="lv-chip2 lv-chip2--primary">认识</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>`;

const scenarios = [
    { name: "hub", body: hubBody },
    { name: "review", body: reviewBody },
    { name: "dashboard", body: dashboardBody },
    { name: "settings", body: settingsBody },
] as const;
const viewports = [
    { name: "desktop", width: 1440, height: 900, isMobile: false },
    { name: "mobile", width: 390, height: 844, isMobile: true },
] as const;
const themes = ["light", "dark"] as const;

describe("W5-A2 小驴闪卡真实样式 axe-core 无障碍门禁", () => {
    let browser: any;

    afterAll(async () => {
        await browser?.close().catch(() => {});
    }, 30_000);

    it("静态契约：axe-core 仅 devDependency、critical/serious=0、test:ui strict 守卫保留且禁止 skip", () => {
        const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
        expect(pkg.devDependencies?.["axe-core"]).toBe("^4.14.1");
        expect(pkg.dependencies?.["axe-core"]).toBeUndefined();
        expect(pkg.scripts?.["test:ui"]).toContain("tests/w5-axe-a11y.spec.ts");
        expect(pkg.scripts?.["test:ui"]).toContain("tests/topic149-mobile-touch-font.spec.ts");
        const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
        expect(ci).toMatch(/CARDS_UI_REGRESSION_STRICT=1\s+pnpm run test:ui/);
        const self = read("tests/w5-axe-a11y.spec.ts");
        expect(self).toMatch(/const BLOCKING_IMPACTS = new Set\(\["critical", "serious"\]\)/);
        expect(self).toMatch(/page\.addScriptTag\(\{ path: AXE_PATH \}\)/);
        expect(self).toMatch(/critical\/serious/);
        expect(self).not.toMatch(/\b(?:it|test|describe)\.(?:skip|skipIf)\b/);
        expect(readFileSync(AXE_PATH).length).toBeGreaterThan(1000);
    });

    it("桌面 1440×900 与移动 390×844 × 浅/深主题：16 场景 critical/serious=0", { timeout: 180_000 }, async () => {
        try {
            browser = await chromium.launch({ headless: true });
        } catch (error) {
            throw new Error(`W5-A2 axe 需要可启动的 Playwright Chromium（禁止跳过）：${error instanceof Error ? error.message : String(error)}`);
        }
        const blocked: string[] = [];
        let scanned = 0;
        const pageErrors: string[] = [];
        for (const viewport of viewports) {
            for (const theme of themes) {
                const context = await browser.newContext({
                    viewport: { width: viewport.width, height: viewport.height },
                    isMobile: viewport.isMobile,
                    hasTouch: viewport.isMobile,
                    deviceScaleFactor: viewport.isMobile ? 2 : 1,
                });
                const page = await context.newPage();
                page.on("pageerror", (error: any) => pageErrors.push(`[${viewport.name}/${theme}] ${String(error)}`));
                for (const scenario of scenarios) {
                    await page.setContent(pageHtml(scenario.body, viewport.width, viewport.height, theme), { waitUntil: "load" });
                    await page.addScriptTag({ path: AXE_PATH });
                    await page.waitForTimeout(120);
                    const result = await page.evaluate(async () => {
                        const stage = document.querySelector(".lv-cards-root") || document.body;
                        const outcome = await (window as any).axe.run(stage, { resultTypes: ["violations"] });
                        return outcome.violations.map((violation: any) => ({
                            id: violation.id,
                            impact: violation.impact || "unknown",
                            help: violation.help,
                            nodes: violation.nodes.map((node: any) => ({
                                target: Array.isArray(node.target) ? node.target.join(" ") : String(node.target || ""),
                                html: String(node.html || "").slice(0, 240),
                                failureSummary: String(node.failureSummary || "").slice(0, 400),
                            })),
                        }));
                    });
                    scanned += 1;
                    const blocking = result.filter((violation: any) => BLOCKING_IMPACTS.has(violation.impact));
                    const nonBlocking = result.filter((violation: any) => !BLOCKING_IMPACTS.has(violation.impact));
                    const label = `${viewport.name}/${theme}/${scenario.name}`;
                    console.info(`${blocking.length === 0 ? "PASS" : "FAIL"} ${label}: critical/serious=${blocking.length} (non-blocking ${nonBlocking.length})`);
                    if (blocking.length > 0) {
                        const details = blocking.map((violation: any) =>
                            `  [axe:${violation.impact}] ${violation.id}: ${violation.help} (${violation.nodes.length} node(s))\n` +
                            violation.nodes.slice(0, 4).map((node: any) => `    target: ${node.target}\n    html: ${node.html}\n    ${node.failureSummary}`).join("\n"),
                        ).join("\n");
                        blocked.push(`${label}\n${details}`);
                    }
                }
                await context.close();
            }
        }
        expect(pageErrors).toEqual([]);
        expect(scanned).toBe(scenarios.length * viewports.length * themes.length);
        expect(blocked, `axe 发现 critical/serious 违规（必须为 0）：\n${blocked.join("\n")}`).toEqual([]);
    });
});
