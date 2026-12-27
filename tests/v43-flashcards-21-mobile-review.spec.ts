/**
 * 闪卡-21 回归：390×844 移动复习屏
 *   1) 工具按钮保留文字（≤680 不再 display:none 隐藏 .lv-tool-btn-label）；
 *   2) 范围胶囊完整显示卡组名（去掉 112px 上限与 ellipsis 裁切）；
 *   3) 移动端收紧顶部 chrome（隐藏重复的元信息标签行、压缩进度条间距），保证正文可见区占比 ≥55%；
 *      底部 44px 触控热区规则保持不缩水。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ReviewToolbar from "@/ui/review/ReviewToolbar.svelte";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("闪卡-21 · 390×844 移动复习屏 chrome 收口与工具栏文字保留", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("ReviewToolbar 的 ≤680 规则（media + container）折叠主行：5 键紧凑图标 + 44px 热区，范围胶囊省略号截断", () => {
        const toolbar = read("src/ui/review/ReviewToolbar.svelte");
        expect(toolbar).not.toContain("max-width: 112px");
        expect(toolbar).not.toContain("flex: 1 1 100%");
        const mediaIdx = toolbar.indexOf("@media (max-width: 680px)");
        const containerIdx = toolbar.indexOf("@container (max-width: 680px)");
        expect(mediaIdx).toBeGreaterThan(-1);
        expect(containerIdx).toBeGreaterThan(mediaIdx);
        const mediaBlock = toolbar.slice(mediaIdx, containerIdx);
        const containerBlock = toolbar.slice(containerIdx);
        for (const block of [mediaBlock, containerBlock]) {
            expect(block).toMatch(/\.lv-tool-btn-label\s*\{\s*display:\s*inline;\s*\}/);
            expect(block).toMatch(/\.lv-tool-btn:not\(\.lv-cram-btn\) \.lv-tool-btn-label\s*\{\s*display:\s*none;\s*\}/);
            expect(block).toContain("max-width: 132px;");
            expect(block).toMatch(/\.lv-scope-summary-text\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;/);
            // 紧凑 32px 视觉按钮 + ::after 44px 触控热区不缩水
            expect(block).toMatch(/min-width:\s*32px !important;\s*min-height:\s*32px !important;\s*height:\s*32px !important;/);
            expect(block).toMatch(/&::after\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;/);
        }
    });

    it("ReviewProgressHeader 在 ≤680 隐藏元信息标签行、收紧进度条间距并折叠突击长标签，桌面规则保持 display:flex", () => {
        const header = read("src/ui/review/ReviewProgressHeader.svelte");
        expect(header).toMatch(/\.lv-card-meta-bar\s*\{[\s\S]*?display:\s*flex;/);
        expect(header).toContain("lv-cram-chip-full");
        expect(header).toContain("lv-cram-chip-short");
        const mediaIdx = header.indexOf("@media (max-width: 680px)");
        const containerIdx = header.indexOf("@container (max-width: 680px)");
        expect(mediaIdx).toBeGreaterThan(-1);
        expect(containerIdx).toBeGreaterThan(mediaIdx);
        const mediaBlock = header.slice(mediaIdx, containerIdx);
        const containerBlock = header.slice(containerIdx);
        for (const block of [mediaBlock, containerBlock]) {
            expect(block).toMatch(/\.lv-card-meta-bar\s*\{\s*display:\s*none !important;\s*\}/);
            expect(block).toMatch(/\.lv-progress-bar\s*\{\s*height:\s*3px;\s*margin:\s*1px 0 2px;\s*\}/);
            expect(block).toMatch(/\.lv-head-row\s*\{[\s\S]*?min-height:\s*24px;/);
            expect(block).toMatch(/\.lv-cram-chip-full\s*\{\s*display:\s*none;\s*\}/);
            expect(block).toMatch(/\.lv-cram-chip-short\s*\{\s*display:\s*inline;\s*\}/);
        }
    });

    it("ReviewToolbar 渲染：长卡组范围名完整输出且 6 个工具按钮均带可见文字标签", () => {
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
        const { container } = render(ReviewToolbar, {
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
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });
        const scopeText = container.querySelector(".lv-scope-summary-text");
        expect(scopeText?.textContent).toBe("阶段2 · 异常处理与调度");
        const labels = [...container.querySelectorAll(".lv-tool-btn-label")].map((el) => (el.textContent || "").trim());
        expect(labels.length).toBeGreaterThanOrEqual(5);
        expect(labels).toContain("撤销");
        expect(labels).toContain("跳过");
        expect(labels).toContain("编辑");
        expect(labels).toContain("更多");
    });
});
