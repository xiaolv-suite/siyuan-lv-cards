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
        // 内核 SQL 会按检索词/标签过滤，mock 必须同样按语句返回对应行，
        // 否则「无条件返回单行」会让全库检索拿到与筛选条件无关的卡片。
        const sqlRows = {
            keyword: {
                id: "b-page5-hit",
                root_id: "doc-5",
                content: "隐藏在第5页的傅里叶变换卡片",
                markdown: "隐藏在第5页的傅里叶变换卡片 ==频域分析==",
                hpath: "/数学/傅里叶",
                ial: '{: id="b-page5-hit" custom-riff-decks="d1" custom-card-tags="高数"}',
                type: "p",
            },
            tag: {
                id: "b-tagged",
                root_id: "doc-bio",
                content: "细胞有氧呼吸的主要场所",
                markdown: "细胞有氧呼吸的主要场所 ==线粒体==",
                hpath: "/生物/线粒体",
                ial: '{: id="b-tagged" custom-riff-decks="d1"}',
                type: "p",
                tag: "#高频考点# #生物#",
            },
        };
        mocks.sqlQuery.mockImplementation((stmt: unknown) => {
            const sql = String(stmt ?? "");
            // 标签补全旁路（id IN ...）：本用例卡片已在列表结果里自带 tag/ial
            if (/FROM blocks WHERE id IN \(/i.test(sql)) return Promise.resolve([]);
            // 标签目录：返回内核里 DISTINCT tag / ial 的真实形态
            if (/SELECT DISTINCT tag FROM blocks/i.test(sql)) {
                return Promise.resolve([{ tag: "#高频考点# #生物#" }, { tag: "#物理#" }]);
            }
            if (/SELECT DISTINCT ial FROM blocks/i.test(sql)) return Promise.resolve([]);
            // 全库检索：按语句中的关键词/标签返回各自命中的行
            if (sql.includes("生物")) return Promise.resolve([sqlRows.tag]);
            if (sql.includes("傅里叶")) return Promise.resolve([sqlRows.keyword]);
            return Promise.resolve([]);
        });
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
        expect(mocks.setBlockAttrs).toHaveBeenCalledWith("b-page5-hit", { "custom-lv-dismissed": null });

        await waitFor(() => {
            const rowBtn = screen.getByRole("button", { name: /傅里叶变换/ }) as HTMLButtonElement;
            expect(rowBtn.disabled).toBe(false);
        });

        // 全库视图（无 deckScope）下也显示「移动到卡组」；按 topic#89 统一语义，移动只移出“当前卡组”，全库视图等同加入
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
        // 全库视图没有“当前卡组”，不误删卡片原有的 d1 归属
        expect(mocks.removeRiffCards).not.toHaveBeenCalled();
    });

    it("P2-1 回归: 解析 getRiffCards 原生 b.tag (#标签1# #标签2#) 露出标签筛选下拉，且已暂停卡优先显示已暂停徽章而非新卡", async () => {
        mocks.getRiffCards.mockResolvedValue({
            blocks: [
                {
                    id: "b-tagged",
                    content: "<p>细胞有氧呼吸的主要场所</p>",
                    hPath: "/生物/线粒体",
                    tag: "#高频考点# #生物#",
                    ial: { id: "b-tagged", "custom-riff-decks": "d1" },
                },
                {
                    id: "b-suspended",
                    content: "<p>已暂停的卡片</p>",
                    hPath: "/物理/力学",
                    tag: "#物理#",
                    ial: { id: "b-suspended", "custom-riff-decks": "d1", "custom-lv-dismissed": "true" },
                },
            ],
            total: 2,
            pageCount: 1,
        });

        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => true,
            isSuspendedCard: (id: string) => id === "b-suspended",
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };

        render(Manager, { ctx });
        await screen.findByRole("button", { name: /细胞有氧呼吸/ });

        // 1) 原生 #标签# 解析进入下拉列表
        const tagSelect = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        const optionTexts = Array.from(tagSelect.options).map(o => o.textContent);
        expect(optionTexts).toContain("#高频考点");
        expect(optionTexts).toContain("#生物");
        expect(optionTexts).toContain("#物理");

        // 2) 已暂停卡片即使 isNewBlock 为 true 也显示「状态：已暂停」而非「状态：新卡」
        const suspendedBtn = screen.getByRole("button", { name: /已暂停的卡片/ });
        expect(suspendedBtn.textContent).toContain(zh.manager.statusSuspended);
        expect(suspendedBtn.textContent).not.toContain(zh.manager.statusNew);

        // 3) 按原生标签筛选生效
        await fireEvent.change(tagSelect, { target: { value: "生物" } });
        await waitFor(() => {
            expect(screen.queryByRole("button", { name: /细胞有氧呼吸/ })).toBeTruthy();
            expect(screen.queryByRole("button", { name: /已暂停的卡片/ })).toBeNull();
        });
    });
});
