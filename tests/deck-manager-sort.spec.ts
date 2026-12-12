import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import DeckManager from "../src/ui/deck-manager.svelte";

const {
    getRiffDecks,
    createRiffDeck,
    renameRiffDeck,
    removeRiffDeck,
    getRiffCards,
    addRiffCards,
    sqlQuery,
    confirmDialog,
    dueCacheGet,
} = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    getRiffCards: vi.fn(),
    addRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    confirmDialog: vi.fn(),
    dueCacheGet: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffDecks,
    createRiffDeck,
    renameRiffDeck,
    removeRiffDeck,
    getRiffCards,
    addRiffCards,
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: dueCacheGet },
}));
vi.mock("@/api/siyuan", () => ({
    sqlQuery,
}));
vi.mock("@/libs/dialog", () => ({
    confirmDialog,
}));

const mockI18n = {
    deckManagerTitle: "卡组管理",
    deckManagerSubtitle: "统筹思源笔记全生态卡组资产",
    deckManagerTotalDecks: "个卡组",
    deckManagerTotalCards: "张闪卡",
    deckManagerLegacyDiscovered: "待接入存量",
    deckManagerScanLegacy: "扫描存量与第三方卡组",
    deckManagerScanning: "正在扫描…",
    deckManagerSyncAll: "一键全部接入",
    deckManagerSyncSingle: "接入",
    deckManagerCleanEmpty: "清理空卡组",
    deckManagerNewDeck: "新建卡组",
    deckManagerFilterAll: "全部",
    deckManagerFilterActive: "活跃卡组",
    deckManagerFilterEmpty: "空卡组",
    deckManagerFilterLegacy: "待接入存量",
    deckManagerRename: "重命名",
    deckManagerMore: "更多",
    deckManagerDelete: "解散卡组（原笔记完整保留）",
    deckManagerDeletePrompt: "确定要解散卡组「${name}」吗？",
    deckManagerDeleteSafeNote: "仅解除卡组关联，原笔记中的卡片块完整保留在正文中。",
    deckManagerDeleteSourceAfterMerge: "合并后解散源卡组",
};

// d2 是 d1 的子卡组；默认顺序按输入顺序，卡片数分别覆盖 51/30/20/12/0。
const initialDecks = () => [
    { id: "d1", name: "生物与医学", size: 30, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d2", name: "细胞生物学", size: 12, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d3", name: "语言学习", size: 20, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d4", name: "未分类", size: 0, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d5", name: "示例卡组", size: 51, created: "2026-01-01", updated: "2026-01-01" },
];

function treeRowNames(): string[] {
    const tree = screen.getByRole("list", { name: "卡组目录树" });
    return Array.from(tree.querySelectorAll<HTMLElement>('[role="listitem"]')).map(row =>
        (row.querySelector(".lv-dm-deck-name")?.textContent ?? "").trim(),
    );
}

function treeDepths(): number[] {
    const tree = screen.getByRole("list", { name: "卡组目录树" });
    return Array.from(tree.querySelectorAll<HTMLElement>('[role="listitem"]')).map(row =>
        Number(row.getAttribute("data-depth")),
    );
}

async function selectSort(value: string): Promise<void> {
    const select = screen.getByRole("combobox", { name: "卡组排序方案" }) as HTMLSelectElement;
    const option = select.querySelector(`option[value="${value}"]`) as HTMLOptionElement | null;
    if (!option) throw new Error(`sort option missing: ${value}`);
    option.selected = true;
    select.value = value;
    await fireEvent.change(select, { target: { value } });
}

describe("deck-manager 卡组排序", () => {
    let deckData: ReturnType<typeof initialDecks>;

    beforeEach(() => {
        vi.clearAllMocks();
        deckData = initialDecks();
        getRiffDecks.mockImplementation(async () => deckData);
        dueCacheGet.mockResolvedValue(null);
        sqlQuery.mockResolvedValue([]);
        createRiffDeck.mockImplementation(async (name: string) => ({
            id: "d-new",
            name,
            size: 0,
            created: "",
            updated: "",
        }));
        renameRiffDeck.mockResolvedValue(null);
        removeRiffDeck.mockResolvedValue(null);
        getRiffCards.mockImplementation(async (deckID: string) => {
            if (!deckID) {
                return { blocks: [], total: deckData.reduce((sum, deck) => sum + deck.size, 0), pageCount: 1 };
            }
            const deck = deckData.find(item => item.id === deckID);
            const size = deck?.size ?? 0;
            return {
                blocks: Array.from({ length: size }, (_, index) => ({ id: `${deckID}-b${index}`, content: "" })),
                total: size,
                pageCount: 1,
            };
        });
        addRiffCards.mockResolvedValue(null);
        confirmDialog.mockImplementation(() => {});
    });

    afterEach(cleanup);

    it("默认排序保持手动顺序与父子层级", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");

        await waitFor(() => expect(treeRowNames()).toEqual([
            "生物与医学", "细胞生物学", "语言学习", "未分类", "示例卡组",
        ]));
        expect(treeDepths()).toEqual([0, 1, 0, 0, 0]);
    });

    it("卡片最多：按 size 降序重排，子卡组仍缩进在父组下", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");

        await selectSort("size-desc");
        await waitFor(() => expect(treeRowNames()).toEqual([
            "示例卡组", "生物与医学", "细胞生物学", "语言学习", "未分类",
        ]));
        expect(treeDepths()).toEqual([0, 0, 1, 0, 0]);
    });

    it("名称 A-Z：按 zh-CN 拼音升序重排，切换排序前后顺序确实变化", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        const before = treeRowNames();

        await selectSort("name-asc");
        await waitFor(() => expect(treeRowNames()).toEqual([
            "生物与医学", "细胞生物学", "示例卡组", "未分类", "语言学习",
        ]));
        expect(treeRowNames()).not.toEqual(before);
        expect(treeDepths()).toEqual([0, 1, 0, 0, 0]);

        await selectSort("size-desc");
        await waitFor(() => expect(treeRowNames()[0]).toBe("示例卡组"));
        await selectSort("default");
        await waitFor(() => expect(treeRowNames()).toEqual(before));
    });

    it("排序后搜索仍保留祖先上下文，清空后回到排序结果", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        await selectSort("size-desc");

        const search = screen.getByLabelText("搜索卡组");
        await fireEvent.input(search, { target: { value: "细胞" } });
        await waitFor(() => expect(treeRowNames()).toEqual(["生物与医学", "细胞生物学"]));
        expect(treeDepths()).toEqual([0, 1]);

        await fireEvent.input(search, { target: { value: "" } });
        await waitFor(() => expect(treeRowNames()).toEqual([
            "示例卡组", "生物与医学", "细胞生物学", "语言学习", "未分类",
        ]));
    });

    it("切到卡片网格后同一排序模式按全局卡片数降序", async () => {
        const { container } = render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        await selectSort("size-desc");
        await fireEvent.click(screen.getByRole("button", { name: "卡片网格" }));

        await waitFor(() => expect(container.querySelector(".lv-dm-grid")).toBeTruthy());
        const gridNames = Array.from(container.querySelectorAll<HTMLElement>(".lv-dm-grid .lv-dm-deck-name"))
            .map(el => (el.textContent ?? "").trim());
        expect(gridNames).toEqual(["示例卡组", "生物与医学", "语言学习", "细胞生物学", "未分类"]);

        await fireEvent.click(screen.getByRole("button", { name: "目录树" }));
        await waitFor(() => expect(treeRowNames()[0]).toBe("示例卡组"));
    });

    it("最近复习：按最近评分时间新→旧，从未复习的排最后", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
            getRevlog: () => ({
                entries: [
                    { ts: 5000, deckID: "d3", cardID: "c1", blockID: "b1", rating: 3, source: "plugin" },
                    { ts: 4000, deckID: "d1", cardID: "c2", blockID: "b2", rating: 2, source: "plugin" },
                    { ts: 9000, deckID: "d4", cardID: "c3", blockID: "b3", rating: 0, source: "native" },
                ],
            }),
        });
        await screen.findByText("生物与医学");

        await selectSort("review-desc");
        await waitFor(() => expect(treeRowNames()).toEqual([
            "语言学习", "生物与医学", "细胞生物学", "示例卡组", "未分类",
        ]));
        // 仅 skip(rating=0) 的 d4 视为从未复习，仍排在最后。
        expect(treeRowNames().at(-1)).toBe("未分类");
    });
});
