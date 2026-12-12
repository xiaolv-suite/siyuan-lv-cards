import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import DeckTreePanel from "../src/ui/deck-tree-panel.svelte";
import { buildDeckTree, buildDeckTreeCardCounts, type DeckTreeDeck } from "../src/core/deck-tree";
import { CARD_DRAG_MIME, DECK_DRAG_MIME } from "../src/core/card-drag";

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

    it("侧栏可直接新建卡组：内联输入回车创建，成功后清空筛选", async () => {
        const onCreate = vi.fn().mockResolvedValue("new-deck");
        renderPanel({ onCreate });
        const filter = screen.getByLabelText("筛选卡组");
        await fireEvent.input(filter, { target: { value: "四六级" } });

        await fireEvent.click(screen.getByRole("button", { name: "新建卡组" }));
        const input = screen.getByLabelText("新卡组名称") as HTMLInputElement;
        await waitFor(() => expect(document.activeElement).toBe(input));
        await fireEvent.input(input, { target: { value: "考研政治" } });
        await fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith("考研政治"));
        await waitFor(() => expect(screen.queryByLabelText("新卡组名称")).toBeNull());
        expect((screen.getByLabelText("筛选卡组") as HTMLInputElement).value).toBe("");
    });

    it("新建卡组失败时保留输入并给出错误", async () => {
        const onCreate = vi.fn().mockResolvedValue(null);
        renderPanel({ onCreate });
        await fireEvent.click(screen.getByRole("button", { name: "新建卡组" }));
        await fireEvent.input(screen.getByLabelText("新卡组名称"), { target: { value: "重复卡组" } });
        await fireEvent.click(screen.getByRole("button", { name: "创建" }));

        expect((await screen.findByRole("alert")).textContent).toContain("新建卡组失败");
        expect((screen.getByLabelText("新卡组名称") as HTMLInputElement).value).toBe("重复卡组");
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


describe("deck-tree-panel 拖拽（topic#89）", () => {
    function makeTransfer(mime: string, payload: unknown): DataTransfer {
        // happy-dom 的 DataTransfer 是空壳（setData/getData/types 不可用），用最小可用的 mock 覆盖拖拽契约
        const store = new Map<string, string>([[mime, JSON.stringify(payload)]]);
        return {
            types: [...store.keys()],
            setData: (type: string, value: string) => { store.set(type, value); },
            getData: (type: string) => store.get(type) ?? "",
            effectAllowed: "all",
            dropEffect: "none",
        } as unknown as DataTransfer;
    }

    function fireDrag(el: HTMLElement, type: string, dataTransfer: DataTransfer, init: Record<string, unknown> = {}): void {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        for (const [key, value] of Object.entries(init)) {
            Object.defineProperty(event, key, { value });
        }
        el.dispatchEvent(event);
    }

    afterEach(() => cleanup());

    it("卡片拖到真实卡组：高亮并回调 onCardDrop", async () => {
        const onCardDrop = vi.fn();
        renderPanel({ onCardDrop });
        const row = treeItemByText("细胞生物学");
        const dt = makeTransfer(CARD_DRAG_MIME, { kind: "cards", blockIDs: ["b1"], sourceDeckID: "b" });

        fireDrag(row, "dragover", dt);
        await waitFor(() => expect(row.classList.contains("is-drag-over")).toBe(true));
        fireDrag(row, "drop", dt);
        expect(onCardDrop).toHaveBeenCalledWith("a", expect.anything());
        await waitFor(() => expect(row.classList.contains("is-drag-over")).toBe(false));
    });

    it("卡片不能落到「全部卡组」；卡组节点拖到「全部卡组」回根层", async () => {
        const onCardDrop = vi.fn();
        const onDeckDrop = vi.fn();
        renderPanel({ onCardDrop, onDeckDrop });
        const root = treeItemByText("全部卡组");

        fireDrag(root, "drop", makeTransfer(CARD_DRAG_MIME, { kind: "cards", blockIDs: ["b1"], sourceDeckID: "a" }));
        expect(onCardDrop).not.toHaveBeenCalled();

        fireDrag(root, "drop", makeTransfer(DECK_DRAG_MIME, { kind: "deck", deckID: "a" }));
        expect(onDeckDrop).toHaveBeenCalledWith(null, "inside", expect.anything());
    });

    it("卡组拖到目标行底部 1/3：显示「下方」插入线，drop 回调 zone=after", async () => {
        const onDeckDrop = vi.fn();
        renderPanel({ onDeckDrop });
        const source = treeItemByText("细胞生物学");
        const target = treeItemByText("语言学习");
        vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
            top: 0, height: 90, bottom: 90, left: 0, right: 200, width: 200, x: 0, y: 0,
            toJSON: () => ({}),
        } as DOMRect);

        const dt = makeTransfer(DECK_DRAG_MIME, { kind: "deck", deckID: "a" });
        fireDrag(source, "dragstart", dt);
        fireDrag(target, "dragover", dt, { clientY: 80 });
        await waitFor(() => expect(target.classList.contains("is-drag-after")).toBe(true));
        expect(within(target).getByText("下方")).toBeTruthy();

        fireDrag(target, "drop", dt, { clientY: 80 });
        expect(onDeckDrop).toHaveBeenCalledWith("b", "after", expect.anything());
    });

    it("卡组拖到自身子树时不高亮（禁止目标）", async () => {
        const onDeckDrop = vi.fn();
        renderPanel({ onDeckDrop });
        const source = treeItemByText("语言学习");
        const target = treeItemByText("四六级词汇");
        const dt = makeTransfer(DECK_DRAG_MIME, { kind: "deck", deckID: "b" });
        fireDrag(source, "dragstart", dt);
        fireDrag(target, "dragover", dt);
        await waitFor(() => expect(target.classList.contains("is-drag-over")).toBe(false));
        await waitFor(() => expect(target.classList.contains("is-drag-forbidden")).toBe(true));
        expect(within(target).getByText("禁止")).toBeTruthy();
    });

    it("卡组行 draggable，dragstart 写入 deck payload", () => {
        renderPanel();
        const row = treeItemByText("细胞生物学");
        expect(row.getAttribute("draggable")).toBe("true");
        const dt = makeTransfer("application/x-empty", "");
        fireDrag(row, "dragstart", dt);
        expect(dt.getData(DECK_DRAG_MIME)).toContain('"deckID":"a"');
    });
});
