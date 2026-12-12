import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import DeckTreePicker from "../src/ui/deck-tree-picker.svelte";
import QuickCard from "../src/ui/quick-card.svelte";

const { getRiffDecks, createRiffDeck } = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({ getRiffDecks, createRiffDeck }));

const i18n = new Proxy({
    deckPickerTitle: "选择卡组",
    deckNewName: "新建卡组名称",
    quickCardQ: "问题",
    quickCardA: "答案",
    quickCardCreate: "制卡",
    quickCardNeedDeck: "请选择卡组",
    quickCardTemplateLabel: "卡面表达",
    quickCardTemplateQA: "问答表达",
    quickCardTemplateCloze: "挖空表达",
    quickCardTemplateSuperBlock: "超级块表达",
    quickCardDone: "已制卡",
} as Record<string, string>, {
    get: (target, key) => (key in target ? target[key as string] : String(key)),
});

const parentDecks = [
    { id: "parent", name: "父组", size: 1, created: "", updated: "" },
    { id: "child", name: "子组", size: 2, created: "", updated: "" },
    { id: "other", name: "其他", size: 3, created: "", updated: "" },
];
const parentMap = { child: "parent" };
const orderMap = { "": ["parent", "other"], parent: ["child"] };

describe("deck-tree-picker：WAI-ARIA 卡组树选择器", () => {
    beforeEach(() => {
        getRiffDecks.mockReset().mockResolvedValue([]);
        createRiffDeck.mockReset();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(cleanup);

    it("打开后展示当前选中与层级，方向键展开/移动，Enter 选中", async () => {
        const onSelect = vi.fn();
        render(DeckTreePicker, {
            decks: parentDecks,
            value: "parent",
            onSelect,
            deckParentMap: parentMap,
            deckOrderMap: orderMap,
            i18n,
            ariaLabel: "选择卡组",
        });

        const trigger = screen.getByRole("combobox", { name: "选择卡组" });
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
        expect(trigger.textContent).toContain("父组");

        await fireEvent.click(trigger);
        expect(trigger.getAttribute("aria-expanded")).toBe("true");

        const parent = await screen.findByRole("treeitem", { name: /父组/ });
        expect(parent.getAttribute("aria-expanded")).toBe("false");
        expect(parent.getAttribute("aria-selected")).toBe("true");
        expect(screen.queryByRole("treeitem", { name: /子组/ })).toBeNull();

        await fireEvent.keyDown(parent, { key: "ArrowRight" });
        const child = await screen.findByRole("treeitem", { name: /子组/ });
        expect(parent.getAttribute("aria-expanded")).toBe("true");

        await fireEvent.keyDown(child, { key: "Enter" });

        expect(onSelect).toHaveBeenCalledWith("child", "子组");
        expect(screen.queryByRole("tree")).toBeNull();
    });

    it("搜索保留命中节点祖先、空态可清空，Escape 关闭且不冒泡", async () => {
        const onSelect = vi.fn();
        render(DeckTreePicker, {
            decks: parentDecks,
            value: "parent",
            onSelect,
            deckParentMap: parentMap,
            deckOrderMap: orderMap,
            i18n,
            ariaLabel: "选择卡组",
        });

        const trigger = screen.getByRole("combobox", { name: "选择卡组" });
        await fireEvent.click(trigger);
        const search = await screen.findByRole("searchbox", { name: "筛选卡组" });
        await fireEvent.input(search, { target: { value: "子组" } });

        expect(screen.getByRole("treeitem", { name: /父组/ })).toBeTruthy();
        expect(screen.getByRole("treeitem", { name: /子组/ })).toBeTruthy();
        expect(screen.queryByRole("treeitem", { name: /其他/ })).toBeNull();

        await fireEvent.input(search, { target: { value: "不存在" } });
        expect(screen.getByText("没有匹配的卡组")).toBeTruthy();
        await fireEvent.click(screen.getByText("清空筛选"));
        expect(screen.getByRole("treeitem", { name: /其他/ })).toBeTruthy();

        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        search.dispatchEvent(escape);
        await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
        expect(escape.defaultPrevented).toBe(true);
        expect(onSelect).not.toHaveBeenCalled();
    });

    it("390×844 走底部 sheet：容器查询/安全区/不写死宽度", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-tree-picker.svelte"), "utf8");
        expect(src).toMatch(/@media \(max-width: 780px\)/);
        expect(src).toMatch(/\.lv-dtp-panel,[\s\S]*?bottom: 0;/);
        expect(src).toMatch(/max-height: min\(74dvh, 640px\)/);
        expect(src).toContain("env(safe-area-inset-bottom)");
        expect(src).toMatch(/width: var\(--lv-dtp-width/);
        expect(src).toMatch(/--lv-dtp-width:\$\{width\}px/);
        // 深浅主题：全部颜色走 lv-kit 变量，不写死色值
        expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    });

    it("卡包树只读 deckParentMap/deckOrderMap，不写设置", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-tree-picker.svelte"), "utf8");
        expect(src).toContain("buildDeckTree");
        expect(src).not.toMatch(/setDeckParent|normalizeDeckParentMap|settings\./);
    });
});

describe("quick-card：卡组下拉替换为卡组树", () => {
    beforeEach(() => {
        getRiffDecks.mockReset().mockResolvedValue([
            { id: "deck-a", name: "卡组A", size: 1 },
            { id: "deck-b", name: "卡组B", size: 1 },
        ]);
        createRiffDeck.mockReset();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(cleanup);

    it("用树选中卡组后制卡，创建时使用新卡组", async () => {
        const onCreate = vi.fn(async () => undefined);
        render(QuickCard, { i18n, onCreate, onClose: vi.fn(), embedded: true });

        const trigger = await screen.findByRole("combobox", { name: "选择卡组" });
        await waitFor(() => expect(trigger.textContent).toContain("卡组A"));
        await fireEvent.click(trigger);
        const deckB = await screen.findByRole("treeitem", { name: /卡组B/ });
        await fireEvent.click(deckB);
        expect(trigger.textContent).toContain("卡组B");

        await fireEvent.input(screen.getByRole("textbox", { name: "问题" }), { target: { value: "问题" } });
        await fireEvent.input(screen.getByRole("textbox", { name: "答案" }), { target: { value: "答案" } });
        await fireEvent.click(screen.getByRole("button", { name: /制卡/ }));

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith(
            "答案",
            "deck-b",
            "卡组B",
            "问题",
            "答案",
            undefined,
            { examAttrs: { "custom-riff-title": "问题", "custom-lv-card-type": "qa" } },
        ));
    });

    it("移动卡组后重新打开选择器读取最新父子/顺序，不靠 F5", async () => {
        let layout = {
            parentMap: {} as Record<string, string>,
            orderMap: { "": ["deck-a", "deck-b"] } as Record<string, string[]>,
        };
        render(QuickCard, {
            i18n,
            onCreate: vi.fn(),
            onClose: vi.fn(),
            embedded: true,
            getDeckTreeLayout: () => layout,
        });

        const trigger = await screen.findByRole("combobox", { name: "选择卡组" });
        await waitFor(() => expect(trigger.textContent).toContain("卡组A"));

        await fireEvent.click(trigger);
        expect(await screen.findByRole("treeitem", { name: /卡组A/ })).toBeTruthy();
        expect(screen.queryByRole("treeitem", { name: /卡组B/ })).toBeTruthy();
        await fireEvent.click(trigger);

        // 模拟卡组管理把 deck-b 移到 deck-a 下；宿主 settings 已更新。
        layout = {
            parentMap: { "deck-b": "deck-a" },
            orderMap: { "": ["deck-a"], "deck-a": ["deck-b"] },
        };

        await fireEvent.click(trigger);
        const parent = await screen.findByRole("treeitem", { name: /卡组A/ });
        expect(parent.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByRole("treeitem", { name: /卡组B/ })).toBeNull();

        await fireEvent.click(within(parent).getByRole("button", { name: "展开" }));
        const child = await screen.findByRole("treeitem", { name: /卡组B/ });
        expect(child.getAttribute("data-depth")).toBe("1");
    });

    it("Escape 只关闭卡组树，不关闭制卡弹窗", async () => {
        const onClose = vi.fn();
        render(QuickCard, { i18n, onCreate: vi.fn(), onClose, embedded: false });

        const trigger = await screen.findByRole("combobox", { name: "选择卡组" });
        await waitFor(() => expect(trigger.textContent).toContain("卡组A"));
        await fireEvent.click(trigger);
        const tree = await screen.findByRole("tree");

        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        tree.dispatchEvent(escape);
        await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
        expect(escape.defaultPrevented).toBe(true);
        expect(onClose).not.toHaveBeenCalled();
    });

    it("quick-card 源码不再保留原生 dropdown/chips，统一使用卡组树", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/quick-card.svelte"), "utf8");
        expect(src).toContain('import DeckTreePicker from "./deck-tree-picker.svelte"');
        expect(src).toContain("<DeckTreePicker");
        expect(src).not.toContain("buildDeckOptionList");
        expect(src).not.toContain("lv-qc-deck-chip");
        expect(src).not.toMatch(/<select class="b3-select" aria-label=\{t\.deckPickerTitle\}/);
    });
});
