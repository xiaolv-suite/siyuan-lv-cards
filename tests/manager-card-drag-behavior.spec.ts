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
    showMessage: vi.fn(),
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
vi.mock("@/libs/notice", () => ({ showMessage: mocks.showMessage }));

import Manager from "../src/ui/manager.svelte";
import zh from "../public/i18n/zh-CN.json";

const CARD = {
    id: "b-drag",
    content: "<p>拖拽测试卡</p>",
    hPath: "/测试/拖拽测试卡",
    ial: '{: custom-riff-decks="d1"}',
};

function makeTransfer(): DataTransfer {
    const store = new Map<string, string>();
    return {
        get types() {
            return [...store.keys()];
        },
        setData: (type: string, value: string) => {
            store.set(type, value);
        },
        getData: (type: string) => store.get(type) ?? "",
        setDragImage: vi.fn(),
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

function treeRow(label: string): HTMLElement {
    const row = screen.getAllByRole("treeitem").find(item => (item.textContent ?? "").includes(label));
    if (!row) throw new Error(`tree row not found: ${label}`);
    return row;
}

function cardRow(): HTMLElement {
    const row = document.querySelector<HTMLElement>(".lv-list .lv-row");
    if (!row) throw new Error("card row not found");
    return row;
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
        getV2State: () => null,
        deckScope: { id: "d1", name: "牌组一" },
        deckParentMap: {},
        saveDeckParentMap: vi.fn(),
        ...overrides,
    } as any;
}

describe("manager 拖拽入组行为（topic#89 FIX）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "牌组一", size: 1, created: "", updated: "" },
            { id: "d2", name: "牌组二", size: 0, created: "", updated: "" },
        ]);
        mocks.getRiffCards.mockImplementation((deckID: string) =>
            Promise.resolve(deckID === "d1" || deckID === ""
                ? { blocks: [CARD], total: 1, pageCount: 1 }
                : { blocks: [], total: 0, pageCount: 1 }),
        );
        mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [CARD] });
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d1" });
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.enrollCardsDualTrack.mockResolvedValue({});
        mocks.removeRiffCards.mockResolvedValue(null);
    });

    afterEach(() => cleanup());

    it("普通拖拽：加入目标 + 只移除 sourceDeck；成功只留撤销条，不再额外 toast", async () => {
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "dragover", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);

        await waitFor(() => expect(mocks.enrollCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            deckID: "d2",
            blockIDs: ["b-drag"],
        })));
        await waitFor(() => expect(mocks.removeRiffCards).toHaveBeenCalledWith("d1", ["b-drag"]));
        // 只保留底部撤销条；不再额外弹成功胶囊（msg#10809 P1-4）
        expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
        const successPills = mocks.showMessage.mock.calls.filter(([msg]) =>
            String(msg).includes("已从") || String(msg).includes("已加入"),
        );
        expect(successPills).toHaveLength(0);
    });

    it("Ctrl+拖回原卡组是 no-op，不调用任何 membership 写接口", async () => {
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组一");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组一"), "drop", transfer, { ctrlKey: true });

        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith("该卡片已在此卡组", 1800, "info"));
        expect(mocks.enrollCardsDualTrack).not.toHaveBeenCalled();
        expect(mocks.removeRiffCards).not.toHaveBeenCalled();
    });

    it("Ctrl+拖拽到其他卡组：只加入，不移除源组", async () => {
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer, { ctrlKey: true });

        await waitFor(() => expect(mocks.enrollCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            deckID: "d2",
            blockIDs: ["b-drag"],
        })));
        expect(mocks.removeRiffCards).not.toHaveBeenCalled();
        expect(await screen.findByText(/已加入「牌组二」/)).toBeTruthy();
    });

    it("全库视图（无 sourceDeck）拖拽：只加入并明确提示未从其他组移除", async () => {
        render(Manager, { ctx: makeCtx({ deckScope: null }) });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);

        await waitFor(() => expect(mocks.enrollCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            deckID: "d2",
            blockIDs: ["b-drag"],
        })));
        expect(mocks.removeRiffCards).not.toHaveBeenCalled();
        expect(await screen.findByText(/未从其他组移除/)).toBeTruthy();
    });

    it("计数加载失败时成功提示带「暂不可撤销」，不静默消失", async () => {
        mocks.getRiffCards.mockImplementation((deckID: string, _page: number, pageSize: number) =>
            pageSize === 100
                ? Promise.reject(new Error("counts failed"))
                : Promise.resolve(deckID === "d1" || deckID === ""
                    ? { blocks: [CARD], total: 1, pageCount: 1 }
                    : { blocks: [], total: 0, pageCount: 1 }),
        );
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);

        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith(
            expect.stringContaining("暂不可撤销"),
            3600,
            "info",
        ));
    });

    it("卡组拖进自己的子组：拒绝并提示，不改 parentMap", async () => {
        const saveDeckParentMap = vi.fn();
        render(Manager, { ctx: makeCtx({ deckScope: { id: "d2", name: "牌组二" }, deckParentMap: { d2: "d1" }, saveDeckParentMap }) });
        await waitFor(() => expect(screen.getAllByRole("treeitem").some(r => (r.textContent ?? "").includes("牌组一"))).toBe(true));
        await waitFor(() => expect(screen.getAllByRole("treeitem").some(r => (r.textContent ?? "").includes("牌组二"))).toBe(true));

        const transfer = makeTransfer();
        fireDrag(treeRow("牌组一"), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "dragover", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);

        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith("不能把卡组拖进自己的子组", 2500, "error"));
        expect(saveDeckParentMap).not.toHaveBeenCalled();
    });

    it("撤销：先加回源组，再从目标组移除；成功后提示已撤销", async () => {
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);
        const undoBtn = await screen.findByRole("button", { name: "撤销" });

        await fireEvent.click(undoBtn);
        await waitFor(() => expect(mocks.enrollCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            deckID: "d1",
            blockIDs: ["b-drag"],
        })));
        await waitFor(() => expect(mocks.removeRiffCards).toHaveBeenCalledWith("d2", ["b-drag"]));
        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith("已撤销", 1600, "info"));
    });

    it("撤销失败：显示错误并保留撤销条，不谎报已撤销", async () => {
        render(Manager, { ctx: makeCtx() });
        await screen.findByText("牌组二");
        await waitFor(() => expect(document.querySelector(".lv-list .lv-row")).toBeTruthy());

        const transfer = makeTransfer();
        fireDrag(cardRow(), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);
        const undoBtn = await screen.findByRole("button", { name: "撤销" });

        mocks.enrollCardsDualTrack.mockRejectedValueOnce(new Error("add-back failed"));
        await fireEvent.click(undoBtn);

        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith(
            expect.stringContaining("add-back failed"),
            3200,
            "error",
        ));
        // 失败后仍保留撤销入口，且没有移除目标组（卡片不会只剩目标组）
        expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy();
        expect(mocks.removeRiffCards).not.toHaveBeenCalledWith("d2", ["b-drag"]);
        expect(mocks.showMessage).not.toHaveBeenCalledWith("已撤销", 1600, "info");
    });

    it("卡组拖到目标行下方：同级排序并持久化 parentMap+orderMap；撤销恢复", async () => {
        const saveDeckTreeLayout = vi.fn().mockResolvedValue(undefined);
        render(Manager, { ctx: makeCtx({ deckParentMap: {}, deckOrderMap: {}, saveDeckTreeLayout }) });
        await screen.findByText("牌组二");
        await waitFor(() => expect(screen.getAllByRole("treeitem").some(r => (r.textContent ?? "").includes("牌组一"))).toBe(true));

        const source = treeRow("牌组一");
        const target = treeRow("牌组二");
        vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
            top: 0, height: 90, bottom: 90, left: 0, right: 200, width: 200, x: 0, y: 0,
            toJSON: () => ({}),
        } as DOMRect);

        const transfer = makeTransfer();
        fireDrag(source, "dragstart", transfer);
        fireDrag(target, "dragover", transfer, { clientY: 80 });
        fireDrag(target, "drop", transfer, { clientY: 80 });

        await waitFor(() => expect(saveDeckTreeLayout).toHaveBeenCalledWith({
            parentMap: {},
            orderMap: { "": ["d2", "d1"] },
        }));

        const undoBtn = await screen.findByRole("button", { name: "撤销" });
        await fireEvent.click(undoBtn);
        await waitFor(() => expect(saveDeckTreeLayout).toHaveBeenLastCalledWith({
            parentMap: {},
            orderMap: {},
        }));
    });

    it("卡组放入目标组：parentMap 改父级、orderMap 追加到子级末尾", async () => {
        const saveDeckTreeLayout = vi.fn().mockResolvedValue(undefined);
        render(Manager, { ctx: makeCtx({ deckParentMap: {}, deckOrderMap: {}, saveDeckTreeLayout }) });
        await screen.findByText("牌组二");
        await waitFor(() => expect(screen.getAllByRole("treeitem").some(r => (r.textContent ?? "").includes("牌组一"))).toBe(true));

        const transfer = makeTransfer();
        fireDrag(treeRow("牌组一"), "dragstart", transfer);
        fireDrag(treeRow("牌组二"), "dragover", transfer);
        fireDrag(treeRow("牌组二"), "drop", transfer);

        await waitFor(() => expect(saveDeckTreeLayout).toHaveBeenCalledWith({
            parentMap: { d1: "d2" },
            orderMap: { d2: ["d1"] },
        }));
    });
});
