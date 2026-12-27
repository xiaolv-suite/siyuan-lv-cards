import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import {
    DECK_LIST_CHANGED_EVENT,
    createDeckListRefreshGate,
    emitDeckListChanged,
    subscribeDeckListChanged,
} from "../src/core/deck-list-events";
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

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

describe("卡组目录变更事件", () => {
    afterEach(() => cleanup());

    it("emit 后订阅者收到 kind/deckID，退订后不再收到", () => {
        const listener = vi.fn();
        const unsubscribe = subscribeDeckListChanged(listener);

        emitDeckListChanged("create", "deck-new");
        expect(listener).toHaveBeenCalledWith(expect.objectContaining({
            kind: "create",
            deckID: "deck-new",
            ts: expect.any(Number),
        }));

        unsubscribe();
        emitDeckListChanged("move", "deck-a");
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it("事件名为 lv-cards:deck-list-changed，供跨 chunk 页面共用", () => {
        expect(DECK_LIST_CHANGED_EVENT).toBe("lv-cards:deck-list-changed");
        const listener = vi.fn();
        const unsubscribe = subscribeDeckListChanged(listener);
        document.dispatchEvent(new CustomEvent(DECK_LIST_CHANGED_EVENT, {
            detail: { kind: "rename", deckID: "d1", ts: 1 },
        }));
        expect(listener).toHaveBeenCalledWith({ kind: "rename", deckID: "d1", ts: 1 });
        unsubscribe();
    });

    it("刷新闸门：初始脏、加载后按间隔放行、变更事件再次置脏", () => {
        let now = 1000;
        const gate = createDeckListRefreshGate(1500, () => now);

        expect(gate.isDirty()).toBe(true);
        expect(gate.shouldRefresh()).toBe(true);

        gate.markLoaded();
        expect(gate.isDirty()).toBe(false);
        expect(gate.shouldRefresh()).toBe(false);

        now += 1500;
        expect(gate.shouldRefresh()).toBe(true);

        gate.markLoaded();
        gate.markDirty();
        expect(gate.shouldRefresh()).toBe(true);
    });
});

describe("deck-tree-picker 打开即刷新", () => {
    beforeEach(() => {
        getRiffDecks.mockReset().mockResolvedValue([]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(cleanup);

    it("每次打开弹层调用 onOpen，选中后关闭", async () => {
        const onOpen = vi.fn();
        const onSelect = vi.fn();
        render(DeckTreePicker, {
            decks: [
                { id: "a", name: "卡组A", size: 1, created: "", updated: "" },
                { id: "b", name: "卡组B", size: 2, created: "", updated: "" },
            ],
            value: "a",
            onSelect,
            onOpen,
            i18n,
            ariaLabel: "选择卡组",
        });

        const trigger = screen.getByRole("combobox", { name: "选择卡组" });
        await fireEvent.click(trigger);
        expect(onOpen).toHaveBeenCalledTimes(1);
        expect(await screen.findByRole("tree")).toBeTruthy();

        await fireEvent.click(await screen.findByRole("treeitem", { name: /卡组B/ }));
        expect(onSelect).toHaveBeenCalledWith("b", "卡组B");
        expect(screen.queryByRole("tree")).toBeNull();
    });

    it("deckBadges 在树行内显示「已在组」", async () => {
        render(DeckTreePicker, {
            decks: [{ id: "a", name: "卡组A", size: 1, created: "", updated: "" }],
            value: "a",
            onSelect: vi.fn(),
            deckBadges: { a: "已在组" },
            i18n,
            ariaLabel: "选择卡组",
        });

        await fireEvent.click(screen.getByRole("combobox", { name: "选择卡组" }));
        expect(await screen.findByText("已在组")).toBeTruthy();
    });
});

describe("制卡页卡组列表失效与刷新", () => {
    let deckData: Array<{ id: string; name: string; size: number; created: string; updated: string }>;

    beforeEach(() => {
        deckData = [
            { id: "deck-a", name: "卡组A", size: 1, created: "", updated: "" },
            { id: "deck-b", name: "卡组B", size: 1, created: "", updated: "" },
        ];
        getRiffDecks.mockReset().mockImplementation(async () => deckData.map(deck => ({ ...deck })));
        createRiffDeck.mockReset();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(cleanup);

    it("收到 deck-list-changed 后重拉列表，新建卡组立即出现在选择器", async () => {
        render(QuickCard, { i18n, onCreate: vi.fn(), onClose: vi.fn(), embedded: true });
        const trigger = await screen.findByRole("combobox", { name: "选择卡组" });
        await waitFor(() => expect(trigger.textContent).toContain("卡组A"));
        expect(screen.getByText(/（2）/)).toBeTruthy();

        deckData = [...deckData, { id: "deck-c", name: "新卡组", size: 0, created: "", updated: "" }];
        emitDeckListChanged("create", "deck-c");

        await waitFor(() => expect(screen.getByText(/（3）/)).toBeTruthy());
        await fireEvent.click(trigger);
        expect(await screen.findByRole("treeitem", { name: /新卡组/ })).toBeTruthy();
    });

    it("打开选择器会重拉一次快照，删除的卡组不残留", async () => {
        render(QuickCard, { i18n, onCreate: vi.fn(), onClose: vi.fn(), embedded: true });
        const trigger = await screen.findByRole("combobox", { name: "选择卡组" });
        await waitFor(() => expect(trigger.textContent).toContain("卡组A"));
        const callsAfterMount = getRiffDecks.mock.calls.length;

        deckData = deckData.filter(deck => deck.id !== "deck-b");
        await fireEvent.click(trigger);
        await waitFor(() => expect(getRiffDecks.mock.calls.length).toBeGreaterThan(callsAfterMount));

        await waitFor(() => expect(screen.queryByRole("treeitem", { name: /卡组B/ })).toBeNull());
        expect(await screen.findByRole("treeitem", { name: /卡组A/ })).toBeTruthy();
    });
});

describe("三处入口的创建/移动统一（源码契约）", () => {
    it("卡组管理两种视图每行「更多」都有新建子卡组 + 移动到分组", () => {
        const src = read("src/ui/deck-manager.svelte");
        expect((src.match(/<span>\{t\.deckManagerUi\?\.newSubdeck \?\? "新建子卡组"\}<\/span>/g) ?? []).length).toBeGreaterThanOrEqual(2);
        expect((src.match(/<span>\{t\.deckManagerUi\?\.moveToGroup \?\? "移动到分组"\}<\/span>/g) ?? []).length).toBeGreaterThanOrEqual(2);
        expect(src).toContain('emitDeckListChanged("create"');
        expect(src).toContain('emitDeckListChanged("rename"');
        expect(src).toContain('emitDeckListChanged("move"');
        expect(src).toContain('emitDeckListChanged("delete"');
    });

    it("闪卡管理器侧栏接入新建卡组并复用宿主创建逻辑", () => {
        const panel = read("src/ui/deck-tree-panel.svelte");
        const manager = read("src/ui/manager.svelte");
        expect(panel).toContain("onCreate?:");
        expect(panel).toContain("新建卡组");
        expect(manager).toContain("onCreate={createDeckFromPanel}");
        expect(manager).toContain("async function createDeckFromPanel");
        expect(manager).toContain("createReviewSetOrRiffDeck(v2State, clean)");
    });

    it("属性问答弹层用树形选择器，不再拼横线前缀", () => {
        const src = read("src/ui/question-attr-dialog.svelte");
        expect(src).toContain('import DeckTreePicker from "./deck-tree-picker.svelte"');
        expect(src).toContain("<DeckTreePicker");
        expect(src).not.toContain("buildDeckOptionList");
        expect(src).not.toContain("— ");
        expect(src).not.toMatch(/<select[\s\S]{0,200}选择同步加入或调整的卡组/);
    });

    it("制卡页订阅失效事件并在打开/聚焦时刷新", () => {
        const src = read("src/ui/quick-card.svelte");
        expect(src).toContain("subscribeDeckListChanged(handleDeckListChanged)");
        expect(src).toContain("deckRefreshGate.markDirty()");
        expect(src).toContain('onOpen={() => refreshDecksIfStale(true)}');
        expect(src).toContain("onfocusin={() => refreshDecksIfStale()}");
        expect(src).toContain("decks = Array.isArray(loadedDecks) ? [...loadedDecks] : []");
    });

    it("QuickCard 打开选择器时从宿主读取最新父子/顺序，不只刷 decks", () => {
        const src = read("src/ui/quick-card.svelte");
        const host = read("src/bootstrap/dialog-actions.ts");
        expect(src).toContain("getDeckTreeLayout?:");
        expect(src).toContain("function refreshDeckLayout()");
        expect(src).toContain("refreshDeckLayout();");
        expect(src).toContain("deckParentMap={treeParentMap}");
        expect(src).toContain("deckOrderMap={treeOrderMap}");
        expect(host).toContain("getDeckTreeLayout: () => ({");
        expect(host).toContain("parentMap: plugin.settings?.deckParentMap");
    });

    it("390 树弹层搜索框与关闭钮 ≥44px，sheet 不写死宽度", () => {
        const src = read("src/ui/deck-tree-picker.svelte");
        const mobile = src.slice(src.indexOf("@media (max-width: 780px)"));
        expect(mobile).toMatch(/\.lv-dtp-search \{[\s\S]*?min-height: 44px/);
        expect(mobile).toMatch(/\.lv-dtp-icon-btn \{[\s\S]*?width: 44px;[\s\S]*?height: 44px/);
        expect(mobile).toContain("width: 100%");
        expect(mobile).toContain("env(safe-area-inset-bottom)");
    });
});
