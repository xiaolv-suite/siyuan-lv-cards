import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import ReviewSessionBanners from "@/ui/review/ReviewSessionBanners.svelte";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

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

    it("桌面与移动端 CSS 均默认隐藏详情、仅展开态显示，移动胶囊收紧为 32px 视觉高度并以 ::after 保持 44px 热区", () => {
        const source = read("src/ui/review/ReviewSessionBanners.svelte");
        // 桌面 1440 同样默认折叠为状态胶囊（A-C-01），不再仅在移动端隐藏详情
        expect(source).toMatch(/\.lv-mobile-banner-bar\s*\{[\s\S]*?display:\s*flex;/);
        expect(source).toMatch(/\.lv-banner-detail\s*\{\s*display:\s*none !important;/);
        expect(source).toMatch(/\.lv-banner-detail\.lv-banner-detail--open\s*\{\s*display:\s*flex !important;/);
        expect(source).toMatch(/\.lv-banner-pill\s*\{[\s\S]*?min-height:\s*32px;/);
        const mediaIdx = source.indexOf("@media (max-width: 680px)");
        const containerIdx = source.indexOf("@container (max-width: 680px)");
        expect(mediaIdx).toBeGreaterThan(-1);
        expect(containerIdx).toBeGreaterThan(mediaIdx);
        for (const block of [source.slice(mediaIdx, containerIdx), source.slice(containerIdx)]) {
            expect(block).toMatch(/\.lv-banner-pill\s*\{[\s\S]*?min-height:\s*32px;[\s\S]*?height:\s*32px;/);
            expect(block).toMatch(/&::after\s*\{[\s\S]*?height:\s*44px;/);
        }
    });
});

describe("手机端复习布局与可读性锁", () => {
    it("评分底栏按实测高度预留内容区滚动留白，卡面可在底栏上方完整滚动且不重叠", () => {
        const review = read("src/ui/review.svelte");
        expect(review).toContain("--lv-review-dock-h");
        expect(review).toContain("ResizeObserver");
        expect(review).toMatch(/padding-bottom:\s*calc\(var\(--lv-review-dock-h, 78px\) \+ var\(--lv-host-statusbar-h, 0px\) \+ 16px \+ env\(safe-area-inset-bottom, 0px\)\)/);
        expect(review).not.toContain("padding-bottom: 72px;");
        expect(review).toContain("flex: 0 0 auto;");
        expect(review).toContain("min-height: max(140px, 50vh);");
    });

    it("复习工具栏窄屏 5 个高频按钮收紧为 32px 紧凑图标并保留 44px 热区，范围胶囊省略号截断", () => {
        const toolbar = read("src/ui/review/ReviewToolbar.svelte");
        const matches = toolbar.match(/min-width:\s*32px !important;\s*min-height:\s*32px !important;\s*height:\s*32px !important;/g) || [];
        expect(matches.length).toBeGreaterThanOrEqual(2);
        expect(toolbar).toContain("max-width: 132px;");
        expect(toolbar).toContain("min-width: 44px;");
        expect(toolbar).toContain("flex: 0 1 auto;");
        expect(toolbar).toMatch(/&::after\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;/);
        expect(toolbar).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\) \.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
        // 移动端工具栏断点与手机字号 token / 横幅折叠边界一致（≤680px），避免 641–680 混搭桌面 32px 工具栏
        const mobileBlocks = toolbar.match(/@(?:media|container) \(max-width: 680px\)/g) || [];
        expect(mobileBlocks.length).toBeGreaterThanOrEqual(2);
        expect(toolbar).not.toContain("max-width: 640px");
    });

    it("评分间隔与滑动提示字号提升到 12px；现有移动端 token 不低于 12px", () => {
        const rating = read("src/ui/review/ReviewRatingBar.svelte");
        expect((rating.match(/small\s*\{\s*font-size:\s*12px;/g) || []).length).toBe(2);
        expect(rating).toMatch(/\.lv-gesture-strip-hint\s*\{[^}]*font-size:\s*var\(--lv-type-meta-size\);/);
        const scss = read("src/index.scss");
        expect(scss).toMatch(/--lv-type-caption-size:\s*12px;/);
        expect(scss).toMatch(/--lv-type-meta-size:\s*12px;/);
        expect(scss).toMatch(/--lv-type-micro-size:\s*10px;/);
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
