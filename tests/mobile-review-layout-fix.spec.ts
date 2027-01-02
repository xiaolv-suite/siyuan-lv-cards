import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import ReviewSessionBanners from "@/ui/review/ReviewSessionBanners.svelte";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

/** 提取精确的 @media/@container 作用域块（花括号配平），避免全文弱正则跨块误命中 */
function extractScopedBlock(src: string, header: string, fromIndex = 0): string {
    const start = src.indexOf(header, fromIndex);
    if (start < 0) throw new Error(`missing block: ${header}`);
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error(`unclosed block: ${header}`);
}

/** 在给定块内提取某条规则的内部片段（花括号配平） */
function extractRule(src: string, selector: string, fromIndex = 0): string {
    const start = src.indexOf(selector, fromIndex);
    if (start < 0) throw new Error(`missing rule: ${selector}`);
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
            depth--;
            if (depth === 0) return src.slice(open + 1, i);
        }
    }
    throw new Error(`unclosed rule: ${selector}`);
}

const mockT = {
    review: {
        pauseTitle: "复习已暂停",
        pauseContinue: "继续复习",
        returnTriageTitle: "返场分流建议",
        returnDismiss: "我知道了",
        recoveryTitle: "检测到上次未完成的复习",
        qualityExcluded: "本场已隔离 ${n} 张结构异常或无法验证的卡片；它们仍保持原到期状态。修复后可重新检查。",
        qualityRecheck: "修复后重新检查",
        openMaintenance: "前往维护中心修复",
    },
    recovery: { resume: "继续上次进度", restart: "重新开始" },
    loadRelief: { title: "负荷重？可以换个打法（点击看影响）", narrow: "缩小范围", impact: { narrow: "影响：到期卡全部保留" } },
    returnCheck: { bannerTitle: "长期返场检查", dismiss: "知道了" },
};

describe("手机端复习首屏：横幅折叠为紧凑可展开入口", () => {
    afterEach(() => cleanup());

    it("长期返场/减负/隔离异常卡默认折叠为胶囊，点按展开对应详情", async () => {
        const onDismissReturnCheck = vi.fn();
        const onReliefPick = vi.fn();
        const onRecheckQuality = vi.fn();
        const { getByTestId, container } = render(ReviewSessionBanners, {
            props: {
                returnItems: [{ key: "backlog", level: "warn", text: "积压较大：建议缩小范围" }],
                returnDismissed: false,
                sessionDone: false,
                hasCurrent: true,
                emptyQueue: false,
                reliefChoices: [{ key: "narrow" }],
                qualityExcludedCount: 72,
                t: mockT,
                onDismissReturnCheck,
                onReliefPick,
                onRecheckQuality,
            },
        });

        const returnPill = getByTestId("review-banner-pill-return");
        const reliefPill = getByTestId("review-banner-pill-relief");
        const qualityPill = getByTestId("review-banner-pill-quality");
        expect(returnPill.textContent).toContain("长期返场检查");
        expect(returnPill.textContent).toContain("1");
        expect(reliefPill.textContent).toContain("负荷重");
        expect(reliefPill.textContent).toContain("1");
        expect(qualityPill.textContent).toContain("本场已隔离 72 张");

        const details = () => Array.from(container.querySelectorAll(".lv-banner-detail"));
        expect(details().length).toBe(3);
        expect(details().every((el) => !el.classList.contains("lv-banner-detail--open"))).toBe(true);
        expect(returnPill.getAttribute("aria-expanded")).toBe("false");

        returnPill.focus();
        expect(document.activeElement).toBe(returnPill);
        await fireEvent.click(returnPill);
        expect(returnPill.getAttribute("aria-expanded")).toBe("true");
        // 展开/收起后胶囊节点不重建，焦点仍留在按钮上（不落到详情块/body）
        expect(getByTestId("review-banner-pill-return")).toBe(returnPill);
        expect(document.activeElement).toBe(returnPill);
        expect(container.querySelector(".lv-return.lv-banner-detail")?.classList.contains("lv-banner-detail--open")).toBe(true);
        await fireEvent.click(returnPill);
        expect(returnPill.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(returnPill);
        await fireEvent.click(returnPill);
        expect(returnPill.getAttribute("aria-expanded")).toBe("true");
        await fireEvent.click(getByTestId("review-banner-pill-relief"));
        expect(returnPill.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector(".lv-relief.lv-banner-detail")?.classList.contains("lv-banner-detail--open")).toBe(true);
        await fireEvent.click(getByTestId("review-banner-pill-quality"));
        expect(container.querySelector(".lv-notice--warn.lv-banner-detail")?.classList.contains("lv-banner-detail--open")).toBe(true);

        await fireEvent.click(getByTestId("review-banner-pill-relief"));
        const narrowBtn = container.querySelector(".lv-relief.lv-banner-detail button") as HTMLButtonElement;
        expect(narrowBtn).toBeTruthy();
        await fireEvent.click(narrowBtn);
        expect(onReliefPick).toHaveBeenCalledWith("narrow");

        const dismissBtn = container.querySelector(".lv-return.lv-banner-detail button") as HTMLButtonElement;
        await fireEvent.click(dismissBtn);
        expect(onDismissReturnCheck).toHaveBeenCalledTimes(1);

        const recheckBtn = container.querySelector(".lv-notice--warn.lv-banner-detail button") as HTMLButtonElement;
        await fireEvent.click(recheckBtn);
        expect(onRecheckQuality).toHaveBeenCalledTimes(1);
    });

    it("中断恢复横幅也可折叠为「继续上次进度」胶囊并展开恢复选项", async () => {
        const onRecoveryAct = vi.fn();
        const { getByTestId, container } = render(ReviewSessionBanners, {
            props: {
                recovery: [
                    { branch: "resume", enabled: true },
                    { branch: "restart", enabled: true },
                ],
                t: mockT,
                onRecoveryAct,
            },
        });
        const pill = getByTestId("review-banner-pill-recovery");
        expect(pill.textContent).toContain("继续复习");
        const recover = container.querySelector(".lv-recover.lv-banner-detail");
        expect(recover?.classList.contains("lv-banner-detail--open")).toBe(false);
        await fireEvent.click(pill);
        expect(recover?.classList.contains("lv-banner-detail--open")).toBe(true);
        const resumeBtn = Array.from(container.querySelectorAll(".lv-recover button")).find((b) => b.textContent?.includes("继续上次进度")) as HTMLButtonElement;
        expect(resumeBtn).toBeTruthy();
        await fireEvent.click(resumeBtn);
        expect(onRecoveryAct).toHaveBeenCalledWith("resume");
    });

    it("桌面与移动端 CSS 均默认隐藏详情、仅展开态显示，移动胶囊 32px 视觉 + ::after 44px 热区且无滚动裁切", () => {
        const source = read("src/ui/review/ReviewSessionBanners.svelte");
        // 桌面 1440 同样默认折叠为状态胶囊（A-C-01），不再仅在移动端隐藏详情
        expect(extractRule(source, ".lv-mobile-banner-bar {")).toMatch(/display:\s*flex;/);
        expect(extractRule(source, ".lv-banner-detail {")).toMatch(/display:\s*none !important;/);
        expect(extractRule(source, ".lv-banner-detail.lv-banner-detail--open {")).toMatch(/display:\s*flex !important;/);
        expect(extractRule(source, ".lv-banner-pill {")).toMatch(/min-height:\s*32px;/);
        // 质量横幅不再用 inline style 覆盖紧凑 CSS
        expect(source).not.toMatch(/class="lv-banner-detail lv-quality-banner"[^>]*style=/);
        expect(source).not.toContain('<div style="display: flex; gap: var(--lv-sp-2); align-items: center;">');
        const qualityBlock = extractRule(source, ".lv-quality-banner {");
        expect(qualityBlock).toMatch(/display:\s*flex;/);
        expect(qualityBlock).toMatch(/> div\s*\{[\s\S]*?display:\s*flex;[\s\S]*?gap:\s*var\(--lv-sp-2\);/);
        for (const [name, header] of [
            ["media", "@media (max-width: 680px)"],
            ["container", "@container (max-width: 680px)"],
        ] as const) {
            const block = extractScopedBlock(source, header, source.lastIndexOf(header));
            const bar = extractRule(block, ".lv-mobile-banner-bar {");
            expect(bar, `${name} bar must not use overflow-x:auto (clips ::after vertically)`).not.toMatch(/overflow-x:\s*auto/);
            expect(bar, `${name} bar keeps hit-zone overflow visible`).toMatch(/overflow:\s*visible;/);
            expect(bar, `${name} rows pitch 32+12=44px`).toMatch(/flex-wrap:\s*wrap;/);
            expect(bar).toMatch(/gap:\s*12px 6px;/);
            const pill = extractRule(block, ".lv-banner-pill {");
            expect(pill).toMatch(/min-height:\s*32px;/);
            expect(pill).toMatch(/height:\s*32px;/);
            const after = extractRule(pill, "&::after {");
            expect(after).toMatch(/width:\s*100%;/);
            expect(after).toMatch(/min-width:\s*44px;/);
            expect(after).toMatch(/height:\s*44px;/);
        }
    });
});

describe("手机端复习布局与可读性锁", () => {
    it("评分底栏按实测高度预留内容区滚动留白，窄屏卡面不压缩且键盘/短屏优先级正确", () => {
        const review = read("src/ui/review.svelte");
        expect(review).toContain("--lv-review-dock-h");
        expect(review).toContain("ResizeObserver");
        expect(review).toMatch(/padding-bottom:\s*calc\(var\(--lv-review-dock-h, 78px\) \+ var\(--lv-host-statusbar-h, 0px\) \+ 16px \+ env\(safe-area-inset-bottom, 0px\)\)/);
        expect(review).not.toContain("padding-bottom: 72px;");
        const container = extractScopedBlock(review, "@container (max-width: 440px)", review.lastIndexOf("@container (max-width: 440px)"));
        const card = extractRule(container, ".lv-card {");
        expect(card).toMatch(/flex:\s*0 0 auto;/);
        expect(card).toMatch(/min-height:\s*max\(140px,\s*min\(50vh,\s*430px\)\);/);
        // 键盘态 / 短屏规则必须在窄容器 50vh 保底之后，避免软键盘弹出仍强撑 420px
        const containerIdx = review.indexOf("@container (max-width: 440px)");
        const keyboardIdx = review.indexOf("&.lv-keyboard-open .lv-review-stage-center .lv-card");
        expect(keyboardIdx).toBeGreaterThan(containerIdx);
        expect(review.slice(keyboardIdx, keyboardIdx + 500)).toMatch(/min-height:\s*104px;/);
        const shortIdx = review.indexOf("@media (max-height: 460px)", containerIdx);
        expect(shortIdx).toBeGreaterThan(containerIdx);
        const shortBlock = review.slice(shortIdx, shortIdx + 350);
        expect(shortBlock).toMatch(/\.lv-review-stage-center \.lv-card\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*96px;/);
        // 顶栏 36px 按钮 + 5px 顶部内边距，44px ::after 热区不被 overflow-y:hidden 裁切
        const rootMedia = extractScopedBlock(review, "@media (max-width: 680px)", review.indexOf("@media (max-width: 680px)"));
        expect(rootMedia).toMatch(/padding:\s*calc\(5px \+ env\(safe-area-inset-top, 0px\)\)/);
        const topbarSrc = review.slice(review.indexOf("/* R57 复习顶栏"));
        const topbarMedia = extractScopedBlock(topbarSrc, "@media (max-width: 680px)", topbarSrc.indexOf("@media (max-width: 680px)"));
        expect(topbarMedia).toMatch(/min-height:\s*36px;/);
        expect(topbarMedia).toMatch(/overflow:\s*visible !important;/);
        expect(extractRule(topbarMedia, "&::after {")).toMatch(/width:\s*44px;[\s\S]*?height:\s*44px;/);
    });

    it("复习工具栏窄屏 44px 真实按钮、编辑收进更多菜单、范围胶囊省略号截断", () => {
        const toolbar = read("src/ui/review/ReviewToolbar.svelte");
        expect(toolbar).not.toContain("max-width: 640px");
        for (const [name, header] of [
            ["media", "@media (max-width: 680px)"],
            ["container", "@container (max-width: 680px)"],
        ] as const) {
            const block = extractScopedBlock(toolbar, header, toolbar.lastIndexOf(header));
            expect(block, `${name} must not force full-width scroll row`).not.toContain("flex: 1 1 100%");
            const tools = extractRule(block, ".lv-head-tools {");
            expect(tools).toMatch(/gap:\s*8px;/);
            const scroll = extractRule(tools, ".lv-head-tools-scroll {");
            expect(scroll).toMatch(/overflow:\s*visible;/);
            expect(scroll).not.toMatch(/overflow-x:\s*auto/);
            expect(scroll).toMatch(/gap:\s*8px;/);
            const scope = extractRule(tools, ".lv-scope-summary {");
            const scopeOwn = scope.slice(0, scope.indexOf(".lv-scope-summary-text {"));
            expect(scopeOwn).toMatch(/max-width:\s*132px;/);
            expect(scopeOwn).toMatch(/min-width:\s*0;/);
            expect(scopeOwn).toMatch(/overflow:\s*visible;/);
            expect(scopeOwn).not.toMatch(/overflow:\s*hidden/);
            const scopeText = extractRule(scope, ".lv-scope-summary-text {");
            expect(scopeText).toMatch(/overflow:\s*hidden;/);
            expect(scopeText).toMatch(/text-overflow:\s*ellipsis;/);
            const btn = extractRule(tools, ".lv-tool-btn {");
            expect(btn).toMatch(/overflow:\s*visible !important;/);
            expect(btn).toMatch(/min-width:\s*44px !important;/);
            expect(btn).toMatch(/min-height:\s*44px !important;/);
            expect(btn).toMatch(/height:\s*44px !important;/);
            const after = extractRule(btn, "&::after {");
            expect(after).toMatch(/width:\s*44px;/);
            expect(after).toMatch(/height:\s*44px;/);
            // 跳过等真实按钮本身 ≥44×44，视觉尺寸不再是 36px
            const gap = Number(scroll.match(/gap:\s*(\d+)px;/)?.[1] ?? 0);
            const btnW = Number(btn.match(/min-width:\s*(\d+)px !important;/)?.[1] ?? 0);
            expect(btnW, `${name} real tool button width must be >= 44px`).toBeGreaterThanOrEqual(44);
            expect(btnW + gap, `${name} icon pitch must be >= 44px`).toBeGreaterThanOrEqual(44);
            expect(tools).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\)\s*\{\s*width:\s*44px;/);
            expect(tools).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\) \.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
            expect(tools).toMatch(/\.lv-edit-btn\s*\{\s*display:\s*none !important;\s*\}/);
            expect(tools).toMatch(/\.lv-toolbar-menu-item\s*\{\s*min-height:\s*44px;\s*\}/);
            expect(tools).toMatch(/\.lv-toolbar-deck-option\s*\{\s*min-height:\s*44px;\s*\}/);
        }
        // ≤340px 窄容器/视口隐藏突击文字，保证范围胶囊与全部按钮不挤出半裁切
        const narrowMedia = extractScopedBlock(toolbar, "@media (max-width: 340px)");
        const narrowContainer = extractScopedBlock(toolbar, "@container (max-width: 340px)");
        for (const block of [narrowMedia, narrowContainer]) {
            expect(block).toMatch(/\.lv-cram-btn\s*\{[\s\S]*?width:\s*44px;[\s\S]*?\.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
        }
        // 更多菜单内的编辑卡片入口常驻可达
        expect(toolbar).toContain('data-testid="review-menu-edit-card-btn"');
        expect(toolbar).toContain('tbEditCard ?? "编辑卡片"');
    });

    it("评分间隔与滑动提示字号提升到 12px 基准；现有移动端 token 不低于 12px 基准", () => {
        const rating = read("src/ui/review/ReviewRatingBar.svelte");
        expect((rating.match(/small\s*\{\s*font-size:\s*12px;/g) || []).length).toBe(2);
        expect(rating).toMatch(/\.lv-gesture-strip-hint\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        const scss = read("src/index.scss");
        expect(scss).toMatch(/--lv-type-caption-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
        expect(scss).toMatch(/--lv-type-meta-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
        expect(scss).toMatch(/--lv-type-micro-size:\s*calc\(var\(--lvf\)\s*\*\s*\.75\);/);
    });

    it("突击卡面 KaTeX 不强行放大（不覆盖 .katex 字号）", () => {
        const review = read("src/ui/review.svelte");
        const rating = read("src/ui/review/ReviewRatingBar.svelte");
        expect(review).not.toMatch(/\.katex[^{]*\{[^}]*font-size\s*:\s*\d/);
        expect(rating).not.toMatch(/\.katex/);
    });
});

describe("手机端制卡页软键盘避让", () => {
    it("键盘态把全屏宿主锚定到顶部，制卡底栏保持粘底并抬升，滚动面板留出底栏高度", () => {
        const scss = read("src/index.scss");
        expect(scss).toMatch(/\.lv-cards-dialog\.lv-vv-keyboard-open \.b3-dialog\.lv-cards-dialog\s*\{[\s\S]*?align-items:\s*flex-start !important;[\s\S]*?justify-content:\s*flex-start !important;/);
        expect(scss).not.toMatch(/lv-vv-keyboard-open \.lv-qc-actions\s*\{[^}]*position:\s*static !important/);
        expect(scss).toMatch(/\.lv-vv-keyboard-open \.lv-cards-root \.lv-hub-studio-panel,\s*\.lv-vv-keyboard-open \.lv-cards-root \.lv-quickcard\s*\{\s*padding-bottom:\s*calc\(var\(--lv-qc-dock-h, 96px\) \+ 16px\);/);
        expect(scss).toMatch(/scroll-padding-bottom:\s*calc\(var\(--lv-qc-dock-h, 96px\) \+ 16px\);/);
    });

    it("Hub 在键盘弹出与字段聚焦时把聚焦输入滚到粘底操作栏之上", () => {
        const hub = read("src/ui/hub.svelte");
        expect(hub).toContain("computeKeyboardFocusScrollDelta");
        expect(hub).toContain('active.closest<HTMLElement>(".lv-hub-studio-panel, .lv-hub-panel")');
        expect(hub).toContain('hubRoot?.addEventListener("focusin", onFocusIn)');
        expect(hub).toContain('scroller.querySelector<HTMLElement>(".lv-qc-actions")');
    });

    it("制卡页来源/字数/提示与统计/日历等关键小字改用可随手机放大的类型 token", () => {
        const quick = read("src/ui/quick-card.svelte");
        expect(quick).toMatch(/\.lv-qc-source-label\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        expect(quick).toMatch(/\.lv-qc-source-path\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        expect(quick).toMatch(/\.lv-qc-source-hint\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        const stats = read("src/ui/stats-page.svelte");
        expect(stats).toMatch(/\.lv-stats-kpi-sub\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        const calendar = read("src/ui/kit/LvCalendar.svelte");
        expect(calendar).toContain(".lv-cal-day b { font-size: var(--lv-type-caption-size); }");
        const heatmap = read("src/ui/kit/LvHeatmap.svelte");
        expect(heatmap).toMatch(/\.lv-heat-month-label\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
    });
});
