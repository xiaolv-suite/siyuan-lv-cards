import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";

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

const block = (id: string, text: string, decks = "p") => ({
    id,
    content: `<p>${text}</p>`,
    hPath: `/测试/${text}`,
    ial: `{: custom-riff-decks="${decks}"}`,
});

function pagesFor(deckID: string) {
    if (deckID === "p") {
        return { blocks: [block("b-common", "父组共同卡")], total: 1, pageCount: 1 };
    }
    if (deckID === "c1") {
        return { blocks: [block("b-common", "父组共同卡"), block("b-c1", "子一独有")], total: 2, pageCount: 1 };
    }
    if (deckID === "c2") {
        return { blocks: [block("b-common", "父组共同卡"), block("b-c2", "子二独有")], total: 2, pageCount: 1 };
    }
    if (deckID === "") {
        return { blocks: [block("b-common", "父组共同卡"), block("b-c1", "子一独有"), block("b-c2", "子二独有")], total: 3, pageCount: 1 };
    }
    return { blocks: [], total: 0, pageCount: 1 };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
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
        // 父子映射来自 settings：当前选择父组时右侧必须按 p + c1 + c2 去重。
        deckParentMap: { c1: "p", c2: "p" },
        saveDeckParentMap: vi.fn(),
        ...overrides,
    } as any;
}

describe("manager 卡组树父组作用域", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([
            { id: "p", name: "父组", size: 1, created: "", updated: "" },
            { id: "c1", name: "子一", size: 2, created: "", updated: "" },
            { id: "c2", name: "子二", size: 2, created: "", updated: "" },
        ]);
        mocks.getRiffCards.mockImplementation((deckID: string) => Promise.resolve(pagesFor(deckID)));
        mocks.getRiffCardsByBlockIDs.mockImplementation((ids: string[]) => Promise.resolve({
            blocks: ids.map(id => block(id, id === "b-common" ? "父组共同卡" : id === "b-c1" ? "子一独有" : "子二独有")),
        }));
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.enrollCardsDualTrack.mockResolvedValue({});
        mocks.removeRiffCards.mockResolvedValue(null);
        mocks.createRiffDeck.mockImplementation(async (name: string) => ({
            id: "deck-created",
            name,
            size: 0,
            created: "",
            updated: "",
        }));
    });

    afterEach(() => cleanup());

    it("侧栏可直接新建根级卡组并立即出现在树中", async () => {
        const onChange = vi.fn();
        document.addEventListener("lv-cards:deck-list-changed", onChange);
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("父组");

        await fireEvent.click(screen.getByRole("button", { name: "新建卡组" }));
        await fireEvent.input(screen.getByLabelText("新卡组名称"), { target: { value: "新建根组" } });
        await fireEvent.keyDown(screen.getByLabelText("新卡组名称"), { key: "Enter" });

        await waitFor(() => expect(mocks.createRiffDeck).toHaveBeenCalledWith("新建根组"));
        expect(await screen.findByText("新建根组")).toBeTruthy();
        expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
            detail: expect.objectContaining({ kind: "create", deckID: "deck-created" }),
        }));
        document.removeEventListener("lv-cards:deck-list-changed", onChange);
    });

    it("树展示父子层级，点父组后右侧列表按 blockID 去重", async () => {
        render(Manager, { ctx: makeCtx() });

        const child = await screen.findByText("子一");
        const childRow = child.closest<HTMLElement>('[role="treeitem"]');
        expect(childRow?.getAttribute("aria-level")).toBe("3");

        const parent = screen.getByText("父组");
        await fireEvent.click(parent);

        const list = await screen.findByRole("list", { name: zh.manager.title });
        await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));
        const texts = within(list).getAllByRole("listitem").map(item => item.textContent ?? "");
        expect(texts.join("\n")).toContain("父组共同卡");
        expect(texts.join("\n")).toContain("子一独有");
        expect(texts.join("\n")).toContain("子二独有");
        // 共同卡只出现一次，不能因为同时属于 p/c1/c2 而重复。
        expect(texts.filter(text => text.includes("父组共同卡"))).toHaveLength(1);

        const deckIDs = mocks.getRiffCards.mock.calls.map(call => call[0]);
        expect(deckIDs).toContain("p");
        expect(deckIDs).toContain("c1");
        expect(deckIDs).toContain("c2");
    });

    it("无 Host scope 时从树选父组再点全部卡组，仍重新加载全部卡片", async () => {
        const clearDeckScope = vi.fn(); // 模拟 Host key 不变、不会 remount 的真实路径
        render(Manager, { ctx: makeCtx({ clearDeckScope }) });

        await screen.findByText("父组");
        await fireEvent.click(screen.getByText("父组"));
        const list = await screen.findByRole("list", { name: zh.manager.title });
        await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));

        const allCallsBefore = mocks.getRiffCards.mock.calls.filter(call => call[0] === "").length;
        const rootRow = screen.getAllByRole("treeitem").find(row => (row.textContent ?? "").includes("全部卡组"))!;
        await fireEvent.click(rootRow);
        expect(clearDeckScope).toHaveBeenCalled();
        await waitFor(() => {
            const allCalls = mocks.getRiffCards.mock.calls.filter(call => call[0] === "");
            expect(allCalls.length).toBeGreaterThan(allCallsBefore);
        });
        await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));
    });

    it("父组内删除卡片后立即失效子树缓存并重算计数", async () => {
        const state: Record<string, ReturnType<typeof block>[]> = {
            p: [block("b-common", "父组共同卡", "p")],
            c1: [block("b-common", "父组共同卡", "p"), block("b-c1", "子一独有", "p,c1")],
            c2: [block("b-common", "父组共同卡", "p"), block("b-c2", "子二独有", "p,c2")],
        };
        mocks.getRiffCards.mockImplementation((deckID: string) => {
            const rows = deckID === ""
                ? [...state.p, ...state.c1, ...state.c2]
                : (state[deckID] ?? []);
            const seen = new Set<string>();
            const blocks = rows.filter(item => {
                if (seen.has(item.id)) return false;
                seen.add(item.id);
                return true;
            });
            return Promise.resolve({ blocks, total: blocks.length, pageCount: 1 });
        });
        mocks.removeRiffCards.mockImplementation(async (deckID: string, ids: string[]) => {
            if (!state[deckID]) return null;
            state[deckID] = state[deckID].filter(item => !ids.includes(item.id));
            return null;
        });
        mocks.confirmDialog.mockImplementation((opts: any) => {
            void opts?.confirm?.(document.createElement("div"));
        });

        render(Manager, { ctx: makeCtx() });
        await screen.findByText("父组");
        await fireEvent.click(screen.getByText("父组"));
        const list = await screen.findByRole("list", { name: zh.manager.title });
        await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));

        await fireEvent.click(screen.getByRole("checkbox", { name: /b-c1/ }));
        const removeBtn = await screen.findByRole("button", { name: zh.manager.batchRemove });
        await fireEvent.click(removeBtn);
        await waitFor(() => expect(mocks.removeRiffCards).toHaveBeenCalled());


        await waitFor(() => {
            const freshList = screen.getByRole("list", { name: zh.manager.title });
            const rows = within(freshList).getAllByRole("listitem").map(item => item.textContent ?? "").join("\n");
            expect(rows).not.toContain("子一独有");
            expect(rows).toContain("父组共同卡");
            expect(rows).toContain("子二独有");
            expect(within(freshList).getAllByRole("listitem")).toHaveLength(2);
        });
        const parentRow = screen.getAllByRole("treeitem").find(row => (row.textContent ?? "").includes("父组"))!;
        await waitFor(() => expect(within(parentRow).getByText("2")).toBeTruthy());
    });
});



