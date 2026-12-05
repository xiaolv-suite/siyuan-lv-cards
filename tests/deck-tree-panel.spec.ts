import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import DeckTreePanel from "../src/ui/deck-tree-panel.svelte";
import { buildDeckTree, buildDeckTreeCardCounts, type DeckTreeDeck } from "../src/core/deck-tree";

const deck = (id: string, name = id, size = 0): DeckTreeDeck => ({ id, name, size });

const i18n = {
    deckTree: {
        all: "全部卡组",
        title: "卡组",
        filterLabel: "筛选卡组",
        filterPlaceholder: "筛选卡组…",
        treeLabel: "卡组树",
        move: "移动到分组",
        moveHint: "先选择一个卡组",
        expand: "展开",
        collapse: "折叠",
        retry: "重试",
        loading: "正在加载卡组",
        empty: "还没有卡组",
        emptyAction: "去卡组页新建",
        noMatch: "没有匹配的卡组",
        clearFilter: "清除筛选",
        footHint: "树里只放分类与卡组；卡片在右侧列表管理，一张卡可属于多个卡组。",
    },
};

const decks = [
    deck("root", "生物与医学"),
    deck("a", "细胞生物学"),
    deck("b", "语言学习"),
    deck("c", "四六级词汇"),
];
const tree = buildDeckTree(decks, { a: "root", b: "root", c: "b" });
const counts = buildDeckTreeCardCounts(tree, [
    { deckID: "root", blockID: "x" },
    { deckID: "a", blockID: "x" },
    { deckID: "a", blockID: "y" },
    { deckID: "b", blockID: "z" },
    { deckID: "c", blockID: "w" },
]);

function renderPanel(overrides: Partial<Parameters<typeof DeckTreePanel>[0]> = {}) {
    return render(DeckTreePanel, {
        i18n,
        tree,
        counts,
        selectedID: null,
        expandedIDs: new Set(["root", "b"]),
        onSelect: vi.fn(),
        onToggle: vi.fn(),
        onMove: vi.fn(),
        onRetry: vi.fn(),
        onOpenDecks: vi.fn(),
        onEscape: vi.fn(),
        ...overrides,
    } as any);
}

function treeItemByText(text: string): HTMLElement {
    const node = screen.getByText(text).closest<HTMLElement>('[role="treeitem"]');
    if (!node) throw new Error(`treeitem not found: ${text}`);
    return node;
}

describe("deck-tree-panel", () => {
    afterEach(() => cleanup());

    it("渲染全部卡组根节点与父组去重计数", () => {
        renderPanel();
        const root = treeItemByText("全部卡组");
        expect(root.getAttribute("aria-level")).toBe("1");
        expect(root.getAttribute("aria-selected")).toBe("true");
        expect(within(root).getByText("4")).toBeTruthy();

        const parent = treeItemByText("生物与医学");
        expect(parent.getAttribute("aria-level")).toBe("2");
        expect(within(parent).getByText("4")).toBeTruthy();
        expect(treeItemByText("细胞生物学").getAttribute("aria-level")).toBe("3");
        expect(treeItemByText("四六级词汇").getAttribute("aria-level")).toBe("4");
    });

    it("点击行选择卡组；点击展开按钮只切换展开", async () => {
        const onSelect = vi.fn();
        const onToggle = vi.fn();
        renderPanel({ onSelect, onToggle });

        await fireEvent.click(screen.getByText("细胞生物学"));
        expect(onSelect).toHaveBeenCalledWith("a");

        const languageRow = treeItemByText("语言学习");
        const expand = within(languageRow).getByRole("button", { name: "折叠" });
        await fireEvent.click(expand);
        expect(onToggle).toHaveBeenCalledWith("b");
        expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it("搜索保留匹配项的祖先路径", async () => {
        renderPanel();
        const input = screen.getByLabelText("筛选卡组");
        await fireEvent.input(input, { target: { value: "四六级" } });
        expect(screen.getByText("全部卡组")).toBeTruthy();
        expect(screen.getByText("语言学习")).toBeTruthy();
        expect(screen.getByText("四六级词汇")).toBeTruthy();
        expect(screen.queryByText("细胞生物学")).not.toBeTruthy();
    });

    it("搜索无匹配时区分空态，并可清除筛选恢复", async () => {
        renderPanel();
        const input = screen.getByLabelText("筛选卡组");
        await fireEvent.input(input, { target: { value: "不存在的卡组" } });
        expect(screen.getByText("没有匹配的卡组")).toBeTruthy();
        expect(screen.queryByText("还没有卡组")).toBeNull();

        const clearButtons = screen.getAllByRole("button", { name: "清除筛选" });
        await fireEvent.click(clearButtons[clearButtons.length - 1]);
        expect(screen.getByText("细胞生物学")).toBeTruthy();
        expect(screen.queryByText("没有匹配的卡组")).toBeNull();
    });

    it("键盘方向键、Home/End、Enter 选择与 roving tabindex", async () => {
        const onSelect = vi.fn();
        renderPanel({ onSelect });
        const root = treeItemByText("全部卡组");
        expect(root.getAttribute("tabindex")).toBe("0");
        root.focus();
        expect(document.activeElement).toBe(root);

        await fireEvent.keyDown(root, { key: "ArrowDown" });
        await waitFor(() => expect(document.activeElement).toBe(treeItemByText("生物与医学")));

        await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
        await waitFor(() => expect(document.activeElement).toBe(treeItemByText("四六级词汇")));

        await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
        await waitFor(() => expect(document.activeElement).toBe(root));

        await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith(null);
    });

    it("键盘左右键折叠/展开并进入子节点", async () => {
        const onToggle = vi.fn();
        renderPanel({ onToggle, expandedIDs: new Set(["root"]) });
        const languageRow = treeItemByText("语言学习");
        languageRow.focus();
        await fireEvent.keyDown(languageRow, { key: "ArrowRight" });
        expect(onToggle).toHaveBeenCalledWith("b");

        await fireEvent.keyDown(languageRow, { key: "ArrowLeft" });
        expect(onToggle).toHaveBeenCalledWith("b");
    });

    it("typeahead 跳到名称前缀匹配的可见节点", async () => {
        renderPanel();
        const root = treeItemByText("全部卡组");
        root.focus();
        await fireEvent.keyDown(root, { key: "细" });
        await waitFor(() => expect(document.activeElement).toBe(treeItemByText("细胞生物学")));
    });

    it("选中卡组后可请求移动到分组；根节点禁用", async () => {
        const onMove = vi.fn();
        renderPanel({ selectedID: null, onMove });
        const move = screen.getByRole("button", { name: "移动到分组" }) as HTMLButtonElement;
        expect(move.disabled).toBe(true);

        cleanup();
        renderPanel({ selectedID: "a", onMove });
        await fireEvent.click(screen.getByRole("button", { name: "移动到分组" }));
        expect(onMove).toHaveBeenCalledWith("a");
    });

    it("错误态可重试，空态给出去卡组页入口", async () => {
        const onRetry = vi.fn();
        const onOpenDecks = vi.fn();
        renderPanel({ error: "计数加载失败", onRetry, onOpenDecks });
        expect(screen.getByRole("alert").textContent).toContain("计数加载失败");
        await fireEvent.click(screen.getByRole("button", { name: "重试" }));
        expect(onRetry).toHaveBeenCalled();

        cleanup();
        render(DeckTreePanel, {
            i18n,
            tree: buildDeckTree([], {}),
            counts: null,
            selectedID: null,
            expandedIDs: new Set(),
            onSelect: vi.fn(),
            onToggle: vi.fn(),
            onMove: vi.fn(),
            onRetry: vi.fn(),
            onOpenDecks,
            onEscape: vi.fn(),
        } as any);
        expect(screen.getByText("还没有卡组")).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "去卡组页新建" }));
        expect(onOpenDecks).toHaveBeenCalled();
    });

    it("Escape 交给外层关闭抽屉/面板", async () => {
        const onEscape = vi.fn();
        renderPanel({ onEscape });
        await fireEvent.keyDown(treeItemByText("全部卡组"), { key: "Escape" });
        expect(onEscape).toHaveBeenCalled();
    });
});

