/**
 * 闪卡-23 回归：
 *   1) 卡组管理移动端工具区固定 ≤2 排（操作横滑 1 排 + 筛选 1 排），不再 4–5 排；
 *   2) 扫描成功条不再常驻（改 toast showMessage 自动消失、反馈可回看）；平铺目录提示可关闭；
 *   3) 桌面复习页范围名仅由 ReviewToolbar 范围胶囊展示一次，ReviewProgressHeader eyebrow 不再重复；
 *   4) 闪卡-21 移动复习屏成果保持（见 v43-flashcards-21-mobile-review.spec.ts）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

const { getRiffDecks, getRiffCards, sqlQuery } = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffDecks,
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    getRiffCards,
    addRiffCards: vi.fn(),
    removeRiffCards: vi.fn(),
    resetRiffCards: vi.fn(),
}));

vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@/api/siyuan", () => ({ sqlQuery }));

vi.mock("@/libs/notice", async () => {
    const actual = await vi.importActual<typeof import("../src/libs/notice")>("@/libs/notice");
    return { ...actual, showMessage: vi.fn() };
});

import DeckManager from "@/ui/deck-manager.svelte";
import ReviewProgressHeader from "@/ui/review/ReviewProgressHeader.svelte";
import { showMessage } from "@/libs/notice";

describe("闪卡-23 · 卡组管理首屏 ≤2 排工具/横幅可关 + 桌面范围名去重", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getRiffDecks.mockResolvedValue([
            { id: "deck-1", name: "阶段2 · 异常处理与调度", size: 4, created: "2026-12-20", updated: "2026-12-20" },
        ]);
        getRiffCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
        sqlQuery.mockResolvedValue([]);
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("移动/容器 ≤560 规则：操作行与筛选行各自 nowrap + 横滑，工具区只占 2 排", () => {
        const dm = read("src/ui/deck-manager.svelte");
        const mediaIdx = dm.indexOf("@media (max-width: 560px)");
        const containerIdx = dm.indexOf("@container lv-hub (max-width: 560px)");
        expect(mediaIdx).toBeGreaterThan(-1);
        expect(containerIdx).toBeGreaterThan(mediaIdx);
        for (const block of [dm.slice(mediaIdx, containerIdx), dm.slice(containerIdx, containerIdx + 4200)]) {
            expect(block).toMatch(/\.lv-dm-actions\s*\{[\s\S]*?flex-wrap:\s*nowrap;[\s\S]*?overflow-x:\s*auto;/);
            expect(block).toMatch(/\.lv-dm-filters\s*\{[\s\S]*?flex-wrap:\s*nowrap;[\s\S]*?overflow-x:\s*auto;/);
            expect(block).not.toMatch(/\.lv-dm-actions\s*\{\s*flex-wrap:\s*wrap;/);
            expect(block).not.toMatch(/\.lv-dm-filters\s*\{\s*flex-wrap:\s*wrap;/);
            expect(block).toMatch(/\.lv-dm-segment-btn\s*\{[\s\S]*?min-height:\s*44px;/);
            expect(block).toMatch(/\.lv-dm-sort-select\s*\{[\s\S]*?min-height:\s*44px;/);
        }
    });

    it("扫描成功反馈走后台 toast（不再常驻 notice banner），平铺目录提示带可关闭按钮", async () => {
        const dm = read("src/ui/deck-manager.svelte");
        expect(dm).not.toContain("lv-dm-notice-banner");
        expect(dm).toContain('showMessage(t.deckManagerUi?.scanAllDone ?? "", 3000, "info")');
        expect(dm).toContain('showMessage((t.deckManagerUi?.scanFound ?? "").replace("{n}", String(discoveredLegacy.length)), 3500, "info")');
        for (const locale of ["zh-CN", "en"]) {
            const dict = JSON.parse(read(`public/i18n/${locale}.json`));
            expect(typeof dict.deckManagerUi?.scanFound).toBe("string");
            expect(dict.deckManagerUi.scanFound).toContain("{n}");
        }
        expect(read("public/i18n/zh-CN.json")).toContain("全库扫描完毕：当前所有闪卡已全部规范纳入原生卡组！");
        expect(dm).toContain("aria-label=\"关闭提示\"");
        expect(dm).toContain("treeHintDismissed = true");

        render(DeckManager, {
            props: {
                i18n: {
                    deckManagerTitle: "卡组管理",
                    deckManagerSubtitle: "统筹思源笔记全生态卡组资产",
                    deckManagerTotalDecks: "个卡组",
                    deckManagerTotalCards: "张闪卡",
                    deckManagerNewDeck: "新建卡组",
                    deckManagerScanLegacy: "扫描存量与第三方卡组",
                    deckManagerScanning: "正在扫描…",
                    deckManagerFilterAll: "全部卡组",
                    deckManagerFilterActive: "活跃卡组",
                    deckManagerFilterEmpty: "空卡组",
                    deckManagerMore: "更多",
                    deckManagerUi: {
                        scanAllDone: "全库扫描完毕：当前所有闪卡已全部规范纳入原生卡组！",
                        scanFound: "扫描完成：发现 {n} 个存量/第三方插件卡组资产，可一键接入",
                    },
                } as any,
            },
        });
        await screen.findByText("阶段2 · 异常处理与调度");
        const hintClose = screen.getByRole("button", { name: "关闭提示" });
        await fireEvent.click(hintClose);
        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "关闭提示" })).toBeNull();
        });
        // 自动扫描完成不再留在 DOM 的常驻绿色条，而是 toast 通知
        expect(document.querySelector(".lv-dm-notice-banner")).toBeNull();
        expect(showMessage).toHaveBeenCalledWith("全库扫描完毕：当前所有闪卡已全部规范纳入原生卡组！", 3000, "info");
    });

    it("ReviewProgressHeader eyebrow 只显示「复习」，范围名留给 ReviewToolbar 胶囊（桌面不再重复两遍）", () => {
        const header = read("src/ui/review/ReviewProgressHeader.svelte");
        expect(header).toContain('class={`lv-eyebrow${hasVisibleHeadScope ? " lv-head-scope" : ""}`}');
        expect(header).toContain('const headPanelLabel = $derived(hasVisibleHeadScope ? headScopeLabel : (t?.review?.panelTitle ?? "复习"));');
        expect(header).toContain("{headPanelLabel}");
        expect(header).not.toContain('?? "复习"} · {headScopeLabel');
        const toolbar = read("src/ui/review/ReviewToolbar.svelte");
        expect(toolbar).toContain('<span class="lv-scope-summary-text">');
        const t = { review: { panelTitle: "复习", returnHome: "返回主页", scopeTitle: "范围", scopeAll: "全部卡片" } };
        const { container } = render(ReviewProgressHeader, {
            props: { headScopeLabel: "阶段2 · 异常处理与调度", t: t as any, onOpenDashboard: vi.fn() },
        });
        const eyebrow = container.querySelector(".lv-eyebrow");
        expect(eyebrow?.textContent).toBe("复习");
        expect(eyebrow?.classList.contains("lv-head-scope")).toBe(false);
        expect(container.textContent).not.toContain("复习 · 阶段2 · 异常处理与调度");
    });
});
