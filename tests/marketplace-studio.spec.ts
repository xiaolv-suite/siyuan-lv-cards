import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import {
    DEFAULT_MARKETPLACE_CATALOG,
    marketplaceItemToLvCardsPackage,
    type MarketplaceItem,
} from "../src/core/marketplace";
import MarketplaceStudio from "../src/ui/marketplace-studio.svelte";

const { fetchMarketplaceCatalog, installMarketplaceItemToDeck } = vi.hoisted(() => ({
    fetchMarketplaceCatalog: vi.fn(),
    installMarketplaceItemToDeck: vi.fn(),
}));

vi.mock("../src/core/marketplace-service", () => ({
    fetchMarketplaceCatalog,
    installMarketplaceItemToDeck,
    loadMarketplaceSources: () => [],
    saveMarketplaceSources: vi.fn(),
}));
vi.mock("../src/libs/notice", () => ({ showMessage: vi.fn(), lvSurfaceStack: undefined }));

function deckCard(item: MarketplaceItem) {
    const heading = screen.getByRole("heading", { name: item.title });
    return within(heading.closest<HTMLElement>(".lv-deck-card")!);
}

describe("闪卡集市可入库数量", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("内置集市按实际卡片显示 8 包共 19 张，不再显示目录申报总数", async () => {
        const catalog = DEFAULT_MARKETPLACE_CATALOG;
        fetchMarketplaceCatalog.mockResolvedValue({ catalog });
        render(MarketplaceStudio, { i18n: {} });

        await screen.findByRole("heading", { name: catalog.items[0].title });
        expect(screen.getByText("19 张卡")).toBeTruthy();
        expect(screen.queryByText(/148/)).toBeNull();
        for (const item of catalog.items) {
            const count = marketplaceItemToLvCardsPackage(item).cards.length;
            expect(deckCard(item).getByText(`可入库 ${count} 张`)).toBeTruthy();
        }
    });

    it("原生卡优先、其次题库、再回退试看；仅有远程地址时不提供入库或导出", async () => {
        const original = DEFAULT_MARKETPLACE_CATALOG.items[0];
        const deck = marketplaceItemToLvCardsPackage(original);
        const make = (id: string, overrides: Partial<MarketplaceItem>): MarketplaceItem => ({
            ...original, id, title: id, itemCount: 123, ...overrides,
        });
        const native = make("原生卡优先", { embeddedCards: deck.cards.slice(0, 1) });
        const questions = make("内嵌题库优先", { embeddedCards: [] });
        const preview = make("回退试看", { embeddedCards: [], embeddedQuestions: [], previewItems: original.previewItems!.slice(0, 1) });
        const empty = make("只有远程目录", { embeddedCards: [], embeddedQuestions: [], previewItems: [], downloadUrl: "https://example.invalid/pack" });
        const items = [native, questions, preview, empty];
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: { ...DEFAULT_MARKETPLACE_CATALOG, items } });
        installMarketplaceItemToDeck.mockResolvedValue({ success: true, deckId: "native-deck", count: 1 });
        render(MarketplaceStudio, { i18n: {} });

        await screen.findByRole("heading", { name: empty.title });
        expect(items.map(item => marketplaceItemToLvCardsPackage(item).cards.length)).toEqual([1, 3, 1, 0]);
        expect(screen.getByText("5 张卡")).toBeTruthy();
        for (const [item, count] of [[native, 1], [questions, 3], [preview, 1]] as const) {
            expect(deckCard(item).getByText(`可入库 ${count} 张`)).toBeTruthy();
            expect(deckCard(item).getByRole("button", { name: "获取入库" })).toBeTruthy();
        }
        expect(deckCard(empty).getByText("暂无卡片内容")).toBeTruthy();
        expect(deckCard(empty).queryByRole("button", { name: /获取入库|导出包/ })).toBeNull();
        await fireEvent.click(deckCard(native).getByRole("button", { name: "获取入库" }));
        expect(installMarketplaceItemToDeck).toHaveBeenCalledTimes(1);
        expect(installMarketplaceItemToDeck).toHaveBeenCalledWith(expect.objectContaining({ id: native.id }));
    });

    it("异常目录项不会阻断邻近条目的渲染或提供卡篮、导出和入库", async () => {
        const good = DEFAULT_MARKETPLACE_CATALOG.items[0];
        const bad = {
            ...good, id: "invalid-content", title: "异常题库",
            embeddedQuestions: [null] as unknown as MarketplaceItem["embeddedQuestions"],
        };
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: { ...DEFAULT_MARKETPLACE_CATALOG, items: [bad, good] } });
        render(MarketplaceStudio, { i18n: {} });

        await screen.findByRole("heading", { name: bad.title });
        expect(screen.getByText("3 张卡")).toBeTruthy();
        expect(deckCard(bad).getByText("暂无卡片内容")).toBeTruthy();
        expect(deckCard(bad).queryByRole("button", { name: /入篮|试看|品质画像|获取入库|导出包/ })).toBeNull();
        expect(deckCard(good).getByRole("button", { name: "获取入库" })).toBeTruthy();
    });

    it("混合来源按原生卡绘制试看和品质画像，全包入篮后原样送去入库", async () => {
        const original = DEFAULT_MARKETPLACE_CATALOG.items[0];
        const nativeCard = { id: "native-1", kind: "cloze" as const, markdown: "原生正文 ==原生答案==", question: "原生题面", memo: "原生便签", fsrsParams: { difficulty: 8 }, extraAttrs: { "custom-example": "kept" } };
        const mixed: MarketplaceItem = { ...original, id: "mixed", title: "混合卡包", embeddedCards: [nativeCard] };
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: { ...DEFAULT_MARKETPLACE_CATALOG, items: [mixed] } });
        installMarketplaceItemToDeck.mockResolvedValue({ success: true, deckId: "deck", count: 1 });
        render(MarketplaceStudio, { i18n: {} });

        await screen.findByRole("heading", { name: mixed.title });
        expect(deckCard(mixed).getByText("可入库 1 张")).toBeTruthy();
        await fireEvent.click(deckCard(mixed).getByRole("button", { name: /查看品质画像/ }));
        expect(deckCard(mixed).getByText("填空 100%")).toBeTruthy();
        await fireEvent.click(deckCard(mixed).getByRole("button", { name: /试看闪卡形态/ }));
        expect(deckCard(mixed).getByText("原生题面")).toBeTruthy();
        expect(deckCard(mixed).getAllByRole("button", { name: /放入闪卡篮/ })).toHaveLength(1);
        await fireEvent.click(deckCard(mixed).getByRole("button", { name: /全包入篮/ }));
        await fireEvent.click(screen.getByRole("button", { name: /闪卡篮 \(1\)/ }));
        await fireEvent.click(screen.getByRole("button", { name: /一键入库开练/ }));
        expect(installMarketplaceItemToDeck).toHaveBeenCalledWith(expect.objectContaining({ embeddedCards: [nativeCard] }));
    });

    it("试看判断题与品质、单卡入篮及直接转换保持同一语义", async () => {
        const item: MarketplaceItem = {
            ...DEFAULT_MARKETPLACE_CATALOG.items[0], id: "judge-preview", title: "判断试看包",
            embeddedCards: [], embeddedQuestions: [], previewItems: [
                { stem: "地球绕太阳运行", answer: "对" },
                { stem: "月球是恒星", answer: "错误" },
                { stem: "选择正确选项", options: ["对", "错"], answer: "对" },
                { stem: "解释潮汐", answer: "引力作用" },
            ],
        };
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: { ...DEFAULT_MARKETPLACE_CATALOG, items: [item] } });
        installMarketplaceItemToDeck.mockResolvedValue({ success: true, deckId: "deck", count: 1 });
        render(MarketplaceStudio, { i18n: {} });
        await screen.findByRole("heading", { name: item.title });
        const view = deckCard(item);
        expect(view.getByText("可入库 4 张")).toBeTruthy();
        await fireEvent.click(view.getByRole("button", { name: /查看品质画像/ }));
        expect(view.getByText("判断 50%")).toBeTruthy();
        expect(view.getByText("单选 25%")).toBeTruthy();
        expect(view.getByText("问答 25%")).toBeTruthy();
        await fireEvent.click(view.getByRole("button", { name: /试看闪卡形态/ }));
        await fireEvent.click(view.getByRole("button", { name: /地球绕太阳运行/ }));
        expect(view.getByText("判断结果：")).toBeTruthy();
        const pack = marketplaceItemToLvCardsPackage(item);
        expect(pack.cards.map(c => c.answer)).toEqual([
            "**判断结果**：正确 ✓", "**判断结果**：错误 ✕", "**正确答案**：对", "**参考答案**：引力作用",
        ]);
        await fireEvent.click(view.getAllByRole("button", { name: /放入闪卡篮/ })[0]);
        await fireEvent.click(screen.getByRole("button", { name: /闪卡篮 \(1\)/ }));
        await fireEvent.click(screen.getByRole("button", { name: /一键入库开练/ }));
        expect(installMarketplaceItemToDeck).toHaveBeenCalledWith(expect.objectContaining({ embeddedCards: [pack.cards[0]] }));
    });

    it("空目录可呈现零张，不提供入库动作", async () => {
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: { ...DEFAULT_MARKETPLACE_CATALOG, items: [] } });
        render(MarketplaceStudio, { i18n: {} });
        await screen.findByText("未找到匹配的闪卡组");
        expect(screen.getByText("0 张卡")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "获取入库" })).toBeNull();
    });

    it("搜索框使用 lv-kit 输入样式与图标，placeholder 不再内置 emoji", async () => {
        fetchMarketplaceCatalog.mockResolvedValue({ catalog: DEFAULT_MARKETPLACE_CATALOG });
        const { container } = render(MarketplaceStudio, { i18n: {} });
        await screen.findByRole("heading", { name: DEFAULT_MARKETPLACE_CATALOG.items[0].title });
        const input = container.querySelector<HTMLInputElement>(".lv-market-search-input")!;
        expect(input.getAttribute("placeholder")).not.toContain("🔍");
        expect(container.querySelector(".lv-market-search-icon svg")).toBeTruthy();
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/marketplace-studio.svelte"), "utf8");
        expect(src).toMatch(/\.lv-input \{[\s\S]*?border: 1px solid var\(--lv-border\)/);
    });

});
