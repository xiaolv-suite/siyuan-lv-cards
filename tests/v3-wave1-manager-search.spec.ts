import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";

const mocks = vi.hoisted(() => ({
    getRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    removeRiffCards: vi.fn(),
    resetRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
    getBlockAttrs: vi.fn(),
    addRiffCards: vi.fn(),
    enrollCardsDualTrack: vi.fn(),
    invalidateDueCache: vi.fn(),
    confirmDialog: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffCards: mocks.getRiffCards,
    getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: mocks.createRiffDeck,
    removeRiffCards: mocks.removeRiffCards,
    resetRiffCards: mocks.resetRiffCards,
}));
vi.mock("@/api/siyuan", () => ({
    getBlockDOM: vi.fn().mockResolvedValue(""),
    getBlockAttrs: mocks.getBlockAttrs,
    setBlockAttrs: mocks.setBlockAttrs,
    sqlQuery: mocks.sqlQuery,
}));
vi.mock("@/api/due-shared", () => ({
    addRiffCards: mocks.addRiffCards,
    enrollCardsDualTrack: mocks.enrollCardsDualTrack,
    invalidateDueCache: mocks.invalidateDueCache,
}));
vi.mock("@/libs/dialog", () => ({ confirmDialog: mocks.confirmDialog }));

import Manager from "../src/ui/manager.svelte";
import zh from "../public/i18n/zh-CN.json";

describe("V3 Wave 1 · manager.svelte 全库检索 + 标签/暂停筛选 + 批量移组/暂停/恢复", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "牌组一", size: 100, created: "", updated: "" },
            { id: "d2", name: "牌组二", size: 10, created: "", updated: "" },
        ]);
        mocks.getRiffCards.mockResolvedValue({
            blocks: [{ id: "b-page1", content: "<p>第1页卡片</p>", hPath: "/笔记/第1页", ial: '{: custom-riff-decks="d1" tags="基础"}' }],
            total: 100,
            pageCount: 5,
        });
        mocks.sqlQuery.mockResolvedValue([
            {
                id: "b-page5-hit",
                root_id: "doc-5",
                content: "隐藏在第5页的傅里叶变换卡片",
                markdown: "隐藏在第5页的傅里叶变换卡片 ==频域分析==",
                hpath: "/数学/傅里叶",
                ial: '{: id="b-page5-hit" custom-riff-decks="d1" custom-card-tags="高数"}',
                type: "p",
            },
        ]);
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d1" });
        mocks.enrollCardsDualTrack.mockResolvedValue({});
        mocks.removeRiffCards.mockResolvedValue(null);
    });

    afterEach(() => cleanup());

    it("关键词检索直达第 5 页匹配卡片，并支持全库视图下批量暂停、恢复与移动卡组", async () => {
        const suspendCards = vi.fn().mockResolvedValue(undefined);
        const unsuspendCards = vi.fn().mockResolvedValue(undefined);
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
            suspendCards,
            unsuspendCards,
        };

        render(Manager, { ctx });
        await screen.findByRole("button", { name: /第1页卡片/ });

        // 输入关键词搜索：通过 SQL 全库命中第 5 页卡片
        const search = screen.getByRole("textbox", { name: zh.manager.filterLabel });
        await fireEvent.input(search, { target: { value: "傅里叶" } });

        await waitFor(() => expect(screen.getByRole("button", { name: /傅里叶变换/ })).toBeTruthy(), { timeout: 2000 });
        expect(mocks.sqlQuery).toHaveBeenCalled();

        // 选中命中卡片，验证全卡包视图下可直接点「暂停」「恢复」「移动到卡组」
        await fireEvent.click(screen.getByRole("checkbox", { name: /b-page5-hit/ }));
        const suspendBtn = screen.getByRole("button", { name: /暂停/ });
        await fireEvent.click(suspendBtn);
        await waitFor(() => expect(suspendCards).toHaveBeenCalledWith(["b-page5-hit"]));
        expect(mocks.setBlockAttrs).toHaveBeenCalledWith("b-page5-hit", { "custom-lv-dismissed": "true" });

        // 等待 batchSuspend 触发的 load() 完成
        await waitFor(() => {
            const rowBtn = screen.getByRole("button", { name: /傅里叶变换/ }) as HTMLButtonElement;
            expect(rowBtn.disabled).toBe(false);
        });

        await fireEvent.click(screen.getByRole("checkbox", { name: /b-page5-hit/ }));
        const unsuspendBtn = await screen.findByRole("button", { name: /恢复/ });
        await fireEvent.click(unsuspendBtn);
        await waitFor(() => expect(unsuspendCards).toHaveBeenCalledWith(["b-page5-hit"]));
        expect(mocks.setBlockAttrs).toHaveBeenCalledWith("b-page5-hit", { "custom-lv-dismissed": "" });

        await waitFor(() => {
            const rowBtn = screen.getByRole("button", { name: /傅里叶变换/ }) as HTMLButtonElement;
            expect(rowBtn.disabled).toBe(false);
        });

        // 全库视图（无 deckScope）下也显示「移动到卡组」，并能跨组搬迁到牌组二
        await fireEvent.click(screen.getByRole("checkbox", { name: /b-page5-hit/ }));
        const moveBtn = await screen.findByRole("button", { name: /移动到卡组/ });
        await fireEvent.click(moveBtn);
        const modal = await screen.findByRole("dialog");
        const deckSelect = modal.querySelector("select") as HTMLSelectElement;
        await fireEvent.change(deckSelect, { target: { value: "d2" } });
        const confirmBtn = await screen.findByRole("button", { name: "确认" });
        await fireEvent.click(confirmBtn);

        await waitFor(() => expect(mocks.enrollCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            deckID: "d2",
            blockIDs: ["b-page5-hit"],
        })));
        expect(mocks.removeRiffCards).toHaveBeenCalledWith("d1", ["b-page5-hit"]);
    });
});
