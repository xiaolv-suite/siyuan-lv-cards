/**
 * 闪卡-M 移动复习屏回归（原闪卡-21 规则已随 M-Cards 返修更新）：
 *   1) 窄屏（media + container ≤680）主行只留 范围(132px 省略) + 突击 + 撤销/跳过/星标/更多；
 *      低频「编辑」收进「更多」菜单（review-menu-edit-card-btn 常驻可达）；
 *   2) 图标按钮 44px 真实按钮 + 8px 间距（≥44px 非重叠节距）；::after 44×44 热区，容器 overflow 不裁切；
 *   3) 进度头隐藏元信息标签行、进度条 3px/紧凑间距、突击芯片折叠为「突击」且保留非空无障碍名；
 *      菜单项/卡组项保持 ≥44px 触控高度。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ReviewProgressHeader from "@/ui/review/ReviewProgressHeader.svelte";
import ReviewToolbar from "@/ui/review/ReviewToolbar.svelte";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

/** 提取精确的 @media/@container 作用域块（花括号配平） */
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

describe("闪卡-M · 移动复习屏 chrome 收口、非重叠 44px 热区与更多菜单编辑入口", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("ReviewToolbar ≤680 双段规则：44px 真实按钮 + 8px gap、overflow 可见不裁、编辑移入更多菜单", () => {
        const toolbar = read("src/ui/review/ReviewToolbar.svelte");
        expect(toolbar).not.toContain("max-width: 112px");
        expect(toolbar).not.toContain("max-width: 640px");
        for (const [name, header] of [
            ["media", "@media (max-width: 680px)"],
            ["container", "@container (max-width: 680px)"],
        ] as const) {
            const block = extractScopedBlock(toolbar, header, toolbar.lastIndexOf(header));
            expect(block, `${name} must not force full-width scroll row`).not.toContain("flex: 1 1 100%");
            const tools = extractRule(block, ".lv-head-tools {");
            const scroll = extractRule(tools, ".lv-head-tools-scroll {");
            expect(scroll, `${name} scroll container must not clip ::after vertically`).toMatch(/overflow:\s*visible;/);
            expect(scroll, `${name} no overflow-x:auto on mobile toolbar`).not.toMatch(/overflow-x:\s*auto/);
            expect(tools).toMatch(/gap:\s*8px;/);
            expect(scroll).toMatch(/gap:\s*8px;/);
            const scope = extractRule(tools, ".lv-scope-summary {");
            const scopeOwn = scope.slice(0, scope.indexOf(".lv-scope-summary-text {"));
            expect(tools).toMatch(/position:\s*relative;[\s\S]*?z-index:\s*2;/);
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
            const gap = Number(scroll.match(/gap:\s*(\d+)px;/)?.[1] ?? 0);
            const btnW = Number(btn.match(/min-width:\s*(\d+)px !important;/)?.[1] ?? 0);
            expect(btnW, `${name} real tool button width must be >= 44px`).toBeGreaterThanOrEqual(44);
            expect(btnW + gap, `${name} adjacent icon pitch must be >= 44px`).toBeGreaterThanOrEqual(44);
            expect(tools).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\)\s*\{\s*width:\s*44px;/);
            expect(tools).toMatch(/\.lv-edit-btn\s*\{\s*display:\s*none !important;\s*\}/);
            expect(tools).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\) \.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
            expect(tools).toMatch(/\.lv-toolbar-menu-item\s*\{\s*min-height:\s*44px;\s*\}/);
            expect(tools).toMatch(/\.lv-toolbar-deck-option\s*\{\s*min-height:\s*44px;\s*\}/);
        }
        const narrowMedia = extractScopedBlock(toolbar, "@media (max-width: 340px)");
        const narrowContainer = extractScopedBlock(toolbar, "@container (max-width: 340px)");
        for (const block of [narrowMedia, narrowContainer]) {
            expect(block).toMatch(/\.lv-cram-btn\s*\{[\s\S]*?width:\s*44px;[\s\S]*?\.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
        }
        expect(toolbar).toContain('data-testid="review-menu-edit-card-btn"');
    });

    it("ReviewProgressHeader ≤680 双段规则：隐藏元信息标签行、收紧进度条、折叠突击长标签且短标签非空无障碍名", () => {
        const header = read("src/ui/review/ReviewProgressHeader.svelte");
        expect(extractRule(header, ".lv-card-meta-bar {")).toMatch(/display:\s*flex;/);
        expect(header).toContain("lv-cram-chip-full");
        expect(header).toContain("lv-cram-chip-short");
        // 短标签不带 aria-hidden（移动端靠 CSS display 控制，屏幕阅读器有非空名）
        const shortSpan = header.match(/<span class="lv-cram-chip-short"[^>]*>([^<]*)<\/span>/);
        expect(shortSpan?.[0] ?? "").not.toContain("aria-hidden");
        expect((shortSpan?.[1] ?? "").trim()).toBe('{t?.review?.cramShort ?? "突击"}');
        for (const locale of ["zh-CN", "en"]) {
            const dict = JSON.parse(read(`public/i18n/${locale}.json`));
            expect(typeof dict.review?.cramShort).toBe("string");
            expect(dict.review.cramShort.trim()).not.toBe("");
        }
        for (const [name, headerSel] of [
            ["media", "@media (max-width: 680px)"],
            ["container", "@container (max-width: 680px)"],
        ] as const) {
            const block = extractScopedBlock(header, headerSel, header.lastIndexOf(headerSel));
            expect(block, `${name} meta bar hidden`).toMatch(/\.lv-card-meta-bar\s*\{\s*display:\s*none !important;\s*\}/);
            expect(block, `${name} progress bar compact`).toMatch(/\.lv-progress-bar\s*\{\s*height:\s*3px;\s*margin:\s*1px 0 2px;\s*\}/);
            expect(block, `${name} head row compact`).toMatch(/\.lv-head-row\s*\{[\s\S]*?min-height:\s*24px;/);
            expect(block, `${name} full label hidden`).toMatch(/\.lv-cram-chip-full\s*\{\s*display:\s*none;\s*\}/);
            expect(block, `${name} short label visible`).toMatch(/\.lv-cram-chip-short\s*\{\s*display:\s*inline;\s*\}/);
        }
    });

    it("ReviewToolbar 渲染：范围名完整输出、标签齐全，更多菜单内「编辑卡片」可点击触发 onOpenInEditor", async () => {
        const t = {
            review: {
                scopeTitle: "复习范围",
                scopeAll: "全部卡片",
                scopeNotebooks: "笔记本",
                purposeTitle: "会话目的",
                prefsTitle: "本场偏好",
                tbPrefs: "本场偏好",
                tbCram: "考前突击快刷",
                undoTitle: "撤销",
                tbUndo: "撤销",
                skip: "跳过",
                tbEdit: "编辑",
                tbMore: "更多",
                tbMoreDesc: "更多动作",
                openInEditor: "在编辑器中打开",
                tbHelp: "快捷键帮助",
                tbHelpShort: "?",
                tbRetire: "卡片处置",
                retireCard: "卡片处置",
                tbPause: "暂停本场",
                pauseTitle: "暂停",
                tbMarkIssue: "标记疑问",
                tbCtx: "来源上下文",
                tbRefresh: "刷新卡面",
                tbPeek: "回看上一张",
                tbZen: "沉浸专注模式",
            },
            dashboard: { decks: "卡组" },
            purpose: { review: { name: "复习" } },
            common: { close: "关闭" },
        };
        const onOpenInEditor = vi.fn();
        const { container, getByTitle, getByTestId } = render(ReviewToolbar, {
            props: {
                scopeKey: "deck:deck-1",
                purpose: "review" as any,
                decks: [{ id: "deck-1", name: "阶段2 · 异常处理与调度", size: 4, created: "", updated: "" }],
                notebooks: [],
                current: { cardID: "c1", blockID: "b1" },
                t: t as any,
                onOpenCramModal: vi.fn(),
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor,
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });
        const scopeText = container.querySelector(".lv-scope-summary-text");
        expect(scopeText?.textContent).toBe("阶段2 · 异常处理与调度");
        const labels = [...container.querySelectorAll(".lv-tool-btn-label")].map((el) => (el.textContent || "").trim());
        expect(labels).toContain("撤销");
        expect(labels).toContain("跳过");
        expect(labels).toContain("编辑");
        expect(labels).toContain("更多");
        // 窄屏主行隐藏编辑钮后，更多菜单内仍有可点击的「编辑卡片」入口
        await fireEvent.click(getByTitle("更多动作"));
        const editItem = getByTestId("review-menu-edit-card-btn") as HTMLButtonElement;
        expect(editItem.textContent).toContain("编辑卡片");
        expect(editItem.disabled).toBe(false);
        await fireEvent.click(editItem);
        expect(onOpenInEditor).toHaveBeenCalledOnce();
    });

    it("ReviewProgressHeader 渲染：突击芯片含完整/短标签，短标签无 aria-hidden（非空无障碍名）", () => {
        const { getByTestId } = render(ReviewProgressHeader, {
            props: {
                cramActive: true,
                currentProgress: 2,
                reviewedCount: 1,
                totalCount: 5,
                t: { review: { budgetLabel: "总余", budgetDone: "时间到", requeueChip: "重考" } },
            },
        });
        const chip = getByTestId("review-cram-chip");
        expect(chip.textContent).toContain("突击快刷模式");
        const shortEl = chip.querySelector(".lv-cram-chip-short");
        expect(shortEl?.textContent).toBe("突击");
        expect(shortEl?.getAttribute("aria-hidden")).toBeNull();
        expect(chip.getAttribute("title") ?? "").not.toBe("");
    });
});
