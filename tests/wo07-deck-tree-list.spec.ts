import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";

import DeckTreeList, { type DeckTreeListItem } from "../src/ui/kit/DeckTreeList.svelte";
import { CARD_DRAG_MIME, DECK_DRAG_MIME } from "../src/core/card-drag";

// WO-07 ③：DeckTreeList 受控组件契约（props 覆盖 4 套调用方共同行为）。
// 数据与状态由调用方持有，本组件只负责渲染与交互回调，因此每个用例都以「回调是否收到正确 payload」为准。

afterEach(() => cleanup());

const item = (overrides: Partial<DeckTreeListItem> & Pick<DeckTreeListItem, "id" | "name">): DeckTreeListItem => ({
    depth: 0,
    ...overrides,
});

const tree = (): DeckTreeListItem[] => [
    item({ id: "root", name: "生物与医学", depth: 0, hasChildren: true, expanded: true, count: 4 }),
    item({ id: "child", name: "细胞生物学", depth: 1, count: 12, selected: true }),
    item({ id: "other", name: "语言学习", depth: 0, count: 3 }),
];

function makeTransfer(entries: Record<string, unknown> = {}): DataTransfer {
    // happy-dom 的 DataTransfer 是空壳：用最小可用 mock 覆盖 setData/getData/types 契约
    const store = new Map<string, string>(
        Object.entries(entries).map(([mime, payload]) => [mime, JSON.stringify(payload)]),
    );
    return {
        // types 必须是实时 getter：dragstart 写入 payload 后才能被后续 dragover 识别
        get types() { return [...store.keys()]; },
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

function rowById(container: HTMLElement, id: string): HTMLElement {
    const row = container.querySelector<HTMLElement>(`[data-deck-tree-id="${id}"]`);
    if (!row) throw new Error(`row not found: ${id}`);
    return row;
}

const mocks = vi.hoisted(() => ({ getRiffCards: vi.fn(), getRiffCardsByBlockIDs: vi.fn(), getBlockDOM: vi.fn() }));
vi.mock("../src/api/riff", () => ({
    getRiffCards: mocks.getRiffCards, getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    getRiffDecks: vi.fn(async () => []), getRiffDueCards: vi.fn(), removeRiffCards: vi.fn(), resetRiffCards: vi.fn(),
}));
vi.mock("../src/api/siyuan", () => ({ getBlockDOM: mocks.getBlockDOM, sqlQuery: vi.fn(async () => []) }));
vi.mock("../src/api/due-shared", () => ({
    dueCache: { get: vi.fn(async () => ({ unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0, cards: [] })) },
    invalidateDueCache: vi.fn(),
}));
vi.mock("../src/api/flashcardV2", () => ({ getFlashcardStatistics: vi.fn(), summarizeStatistics: vi.fn() }));
vi.mock("../src/libs/dialog", () => ({ confirmDialog: vi.fn() }));

function context() {
    const scan = vi.fn(async () => ({ items: [{ blockID: "card-a", md: "==只有答案==" }] }));
    const props = {
        i18n,
        initialTab: "maintenance",
        dashboardBase: {
            i18n, app: {}, getRevlog: emptyRevlog, getV2Status: () => null,
            getDailyTargets: () => ({ new: 0, review: 0 }), openReview: vi.fn(), openOnboarding: vi.fn(),
            getAIBatches: () => [], getLeechCards: () => [], rewriteWithAI: vi.fn(),
            writeReportDoc: vi.fn(), getExamCountdown: () => null, getXpEnabled: () => false, getHeatmapWeeks: () => 4,
        },
        managerCtx: {
            i18n, app: {}, savedFilters: () => [], saveFilter: vi.fn(), deleteFilter: vi.fn(),
            getLeechCards: () => [], isNewBlock: () => false, getLapsesMap: () => ({}), getDueBlockIDs: async () => [],
            blockContent: async (id: string) => `原文 ${id}`, saveBlockContent: vi.fn(async () => true),
        },
        exam: null, inbox: null,
        goals: { get: () => ({ version: 1 as const, goals: [] }), save: vi.fn(), remove: vi.fn() },
        maintenance: {
            scan, previewRepair: vi.fn(), applyRepair: vi.fn(), suspendToday: vi.fn(), unsuspendToday: vi.fn(),
            isSuspendedToday: () => false, openSource: vi.fn(), openCard: vi.fn(),
        },
        recovery: { load: vi.fn(async () => ({ aiJobs: [], inboxCount: 0, suspendedCount: 1, session: null })) },
        openPalette: vi.fn(),
    };
    return { props: props as any, scan };
}

import Hub from "../src/ui/hub.svelte";
import i18n from "../public/i18n/zh-CN.json";
import { emptyRevlog } from "../src/core/revlog";
describe("DeckTreeList · 行渲染契约", () => {
    it("渲染扁平行：aria-level/aria-selected/count/data-depth 跟随 items", () => {
        const { container } = render(DeckTreeList, { items: tree(), ariaLabel: "卡组树" });

        const root = screen.getByRole("tree", { name: "卡组树" });
        expect(root).toBeTruthy();

        const child = rowById(container, "child");
        expect(child.getAttribute("role")).toBe("treeitem");
        expect(child.getAttribute("aria-level")).toBe("2");
        expect(child.getAttribute("aria-selected")).toBe("true");
        expect(child.getAttribute("data-depth")).toBe("1");
        expect(child.textContent).toContain("细胞生物学");
        expect(child.textContent).toContain("12");
        expect(rowById(container, "root").getAttribute("aria-expanded")).toBe("true");
    });

    it("list 语义（deck-manager 目录）不输出 treeitem/aria-level", () => {
        const { container } = render(DeckTreeList, {
            items: tree(),
            role: "list",
            rowRole: "listitem",
            ariaLabel: "卡组目录树",
        });
        expect(screen.getByRole("list", { name: "卡组目录树" })).toBeTruthy();
        expect(screen.getAllByRole("listitem")).toHaveLength(3);
        const child = rowById(container, "child");
        expect(child.getAttribute("role")).toBe("listitem");
        expect(child.getAttribute("aria-level")).toBeNull();
        expect(child.getAttribute("data-depth")).toBe("1");
    });

    it("indicator=radio/check 反映 selected，multiSelect 渲染复选框", () => {
        const { container, rerender } = render(DeckTreeList, { items: tree(), indicator: "radio" });
        expect(container.querySelector(".lv-deck-tree-indicator.is-radio")).toBeTruthy();
        rerender({ items: tree(), indicator: "check" });
        expect(container.querySelector(".lv-deck-tree-indicator.is-check")).toBeTruthy();

        rerender({ items: [{ ...item({ id: "a", name: "甲" }), checked: true }, item({ id: "b", name: "乙" })], multiSelect: true });
        const boxes = screen.getAllByRole("checkbox");
        expect(boxes).toHaveLength(2);
        expect(boxes[0].getAttribute("aria-checked")).toBe("true");
        expect(boxes[1].getAttribute("aria-checked")).toBe("false");
    });
});

describe("DeckTreeList · 搜索（受控）", () => {
    it("搜索框回显 searchQuery，输入与清空都只回调不自行过滤", async () => {
        const onSearchChange = vi.fn();
        render(DeckTreeList, {
            items: tree(),
            showSearch: true,
            searchQuery: "细胞",
            searchLabel: "筛选卡组",
            searchPlaceholder: "筛选卡组…",
            clearSearchLabel: "清空筛选",
            onSearchChange,
        });

        const input = screen.getByRole("searchbox", { name: "筛选卡组" }) as HTMLInputElement;
        expect(input.value).toBe("细胞");
        expect(input.placeholder).toBe("筛选卡组…");

        await fireEvent.input(input, { target: { value: "细胞生" } });
        expect(onSearchChange).toHaveBeenLastCalledWith("细胞生");
        // 组件不自行过滤/改写：过滤结果（items）始终由调用方决定
        expect(screen.getByText("细胞生物学")).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
        expect(onSearchChange).toHaveBeenLastCalledWith("");
    });

    it("搜索框 Enter / Escape 交给调用方", async () => {
        const onSearchSubmit = vi.fn();
        const onEscape = vi.fn();
        render(DeckTreeList, { items: tree(), showSearch: true, onSearchSubmit, onEscape });

        const input = screen.getByRole("searchbox");
        await fireEvent.keyDown(input, { key: "Enter" });
        await fireEvent.keyDown(input, { key: "Escape" });
        expect(onSearchSubmit).toHaveBeenCalledOnce();
        expect(onEscape).toHaveBeenCalledOnce();
    });

    it("无匹配（空 items + searchQuery）显示空态与清空入口", async () => {
        const onSearchChange = vi.fn();
        render(DeckTreeList, {
            items: [],
            showSearch: true,
            searchQuery: "不存在",
            emptyText: "没有匹配的卡组",
            clearSearchLabel: "清空筛选",
            onSearchChange,
        });
        expect(screen.getByText("没有匹配的卡组")).toBeTruthy();
        const clearButtons = screen.getAllByRole("button", { name: "清空筛选" });
        await fireEvent.click(clearButtons[clearButtons.length - 1]);
        expect(onSearchChange).toHaveBeenCalledWith("");
    });
});

describe("DeckTreeList · 折叠 / 单选 / 多选", () => {
    it("点击箭头只回调 onToggleExpand，不触发选中", async () => {
        const onToggleExpand = vi.fn();
        const onSelect = vi.fn();
        const { container } = render(DeckTreeList, { items: tree(), onToggleExpand, onSelect });

        const root = rowById(container, "root");
        const twisty = screen.getByRole("button", { name: "折叠" });
        await fireEvent.click(twisty);
        expect(onToggleExpand).toHaveBeenCalledWith(expect.objectContaining({ id: "root" }));
        expect(onSelect).not.toHaveBeenCalled();
        expect(root.getAttribute("role")).toBe("treeitem");
    });

    it("ArrowRight 展开折叠节点；ArrowLeft 收起已展开节点", async () => {
        const onToggleExpand = vi.fn();
        const collapsed = [item({ id: "root", name: "生物与医学", hasChildren: true, expanded: false })];
        const { rerender } = render(DeckTreeList, { items: collapsed, onToggleExpand });
        await fireEvent.keyDown(rowById(document.body, "root"), { key: "ArrowRight" });
        expect(onToggleExpand).toHaveBeenCalledWith(expect.objectContaining({ id: "root" }));

        rerender({ items: [item({ id: "root", name: "生物与医学", hasChildren: true, expanded: true })], onToggleExpand });
        await fireEvent.keyDown(rowById(document.body, "root"), { key: "ArrowLeft" });
        expect(onToggleExpand).toHaveBeenCalledTimes(2);
    });

    it("点击行选中；Enter 选中；selectOnRowClick=false 时点击行不选中", async () => {
        const onSelect = vi.fn();
        const { container, rerender } = render(DeckTreeList, { items: tree(), onSelect });

        await fireEvent.click(screen.getByText("细胞生物学"));
        expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "child" }));

        await fireEvent.keyDown(rowById(container, "other"), { key: "Enter" });
        expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "other" }));

        onSelect.mockClear();
        rerender({ items: tree(), onSelect, selectOnRowClick: false });
        await fireEvent.click(screen.getByText("细胞生物学"));
        expect(onSelect).not.toHaveBeenCalled();
    });

    it("行内按钮点击不会冒泡成整行选中", async () => {
        const onSelect = vi.fn();
        const onToggleExpand = vi.fn();
        const { container } = render(DeckTreeList, { items: tree(), onSelect, onToggleExpand });
        await fireEvent.click(rowById(container, "root").querySelector("button") as HTMLElement);
        expect(onSelect).not.toHaveBeenCalled();
        expect(onToggleExpand).toHaveBeenCalledOnce();
    });

    it("多选：checkbox 点击回调 onToggleCheck 且不触发选中", async () => {
        const onToggleCheck = vi.fn();
        const onSelect = vi.fn();
        render(DeckTreeList, {
            items: [item({ id: "a", name: "甲", checked: false }), item({ id: "b", name: "乙", checked: true })],
            multiSelect: true,
            checkLabel: (row) => `选择 ${row.name}`,
            onToggleCheck,
            onSelect,
        });

        await fireEvent.click(screen.getByRole("checkbox", { name: "选择 甲" }));
        expect(onToggleCheck).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
        expect(onSelect).not.toHaveBeenCalled();
    });

    it("Escape 回调 onEscape 并阻止冒泡", async () => {
        const onEscape = vi.fn();
        const { container } = render(DeckTreeList, { items: tree(), onEscape });
        const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        rowById(container, "root").dispatchEvent(event);
        expect(onEscape).toHaveBeenCalledOnce();
        expect(event.defaultPrevented).toBe(true);
    });

    it("roving tabindex：整棵树一个 Tab 停靠点，方向键移动焦点", async () => {
        const unselected = tree().map(row => ({ ...row, selected: false }));
        const { container } = render(DeckTreeList, { items: unselected });
        const root = rowById(container, "root");
        const child = rowById(container, "child");
        expect(root.getAttribute("tabindex")).toBe("0");
        expect(child.getAttribute("tabindex")).toBe("-1");

        root.focus();
        await fireEvent.keyDown(root, { key: "ArrowDown" });
        await waitFor(() => expect(document.activeElement).toBe(child));
        await fireEvent.keyDown(child, { key: "End" });
        await waitFor(() => expect(document.activeElement).toBe(rowById(container, "other")));
    });
});

describe("DeckTreeList · 拖拽落点", () => {
    const rect = (top: number, height: number) => ({
        top, height, bottom: top + height, left: 0, right: 200, width: 200, x: 0, y: top,
        toJSON: () => ({}),
    } as DOMRect);

    it("卡组内拖：行底 1/3 = after，行中 = inside，顶部（allowBeforeZone）= before", async () => {
        const onReorder = vi.fn();
        const { container } = render(DeckTreeList, { items: tree(), draggable: true, onReorder });
        const source = rowById(container, "child");
        const target = rowById(container, "other");
        expect(source.getAttribute("draggable")).toBe("true");
        expect(rowById(container, "root").hasAttribute("draggable")).toBe(true); // 根行也可拖动，汇总行由 kind=all 判定

        const dt = makeTransfer();
        fireDrag(source, "dragstart", dt);
        expect(dt.getData(DECK_DRAG_MIME)).toBeTruthy();

        vi.spyOn(target, "getBoundingClientRect").mockReturnValue(rect(0, 90));
        fireDrag(target, "dragover", dt, { clientY: 80 });
        await waitFor(() => expect(target.classList.contains("is-drag-after")).toBe(true));
        fireDrag(target, "drop", dt, { clientY: 80 });
        expect(onReorder).toHaveBeenCalledWith(
            { id: "child", targetID: "other", zone: "after" },
            expect.anything(),
        );
    });

    it("dragover 行中部 = inside；允许 before 时分区生效", async () => {
        const onReorder = vi.fn();
        const { container, rerender } = render(DeckTreeList, { items: tree(), draggable: true, onReorder });
        const source = rowById(container, "child");
        const target = rowById(container, "other");
        const dt = makeTransfer();
        fireDrag(source, "dragstart", dt);

        vi.spyOn(target, "getBoundingClientRect").mockReturnValue(rect(0, 90));
        fireDrag(target, "dragover", dt, { clientY: 45 });
        fireDrag(target, "drop", dt, { clientY: 45 });
        expect(onReorder).toHaveBeenLastCalledWith(
            { id: "child", targetID: "other", zone: "inside" },
            expect.anything(),
        );

        rerender({ items: tree(), draggable: true, onReorder, allowBeforeZone: true });
        const source2 = rowById(container, "child");
        const target2 = rowById(container, "other");
        const dt2 = makeTransfer();
        fireDrag(source2, "dragstart", dt2);
        vi.spyOn(target2, "getBoundingClientRect").mockReturnValue(rect(0, 90));
        fireDrag(target2, "dragover", dt2, { clientY: 10 });
        await waitFor(() => expect(target2.classList.contains("is-drag-before")).toBe(true));
        fireDrag(target2, "drop", dt2, { clientY: 10 });
        expect(onReorder).toHaveBeenLastCalledWith(
            { id: "child", targetID: "other", zone: "before" },
            expect.anything(),
        );
    });

    it("forbiddenFor 的目标显示禁止态；draggable=false 不输出 draggable", async () => {
        const { container } = render(DeckTreeList, {
            items: tree(),
            draggable: true,
            forbiddenFor: () => ["other"],
            onReorder: vi.fn(),
        });
        const dt = makeTransfer();
        fireDrag(rowById(container, "child"), "dragstart", dt);
        const target = rowById(container, "other");
        fireDrag(target, "dragover", dt);
        await waitFor(() => expect(target.classList.contains("is-drag-forbidden")).toBe(true));
        expect(target.textContent).toContain("禁止");

        cleanup();
        const plain = render(DeckTreeList, { items: tree(), draggable: false });
        expect(rowById(plain.container, "child").hasAttribute("draggable")).toBe(false);
    });

    it("外部拖入：卡片落到真实卡组回调 onItemDrop(kind=card)，汇总行不接收卡片", () => {
        const onItemDrop = vi.fn();
        const items = [item({ id: "__all__", name: "全部卡组", kind: "all", count: 9 }), ...tree()];
        const { container } = render(DeckTreeList, { items, onItemDrop });

        const cardDT = makeTransfer({ [CARD_DRAG_MIME]: { kind: "cards", blockIDs: ["b1"] } });
        fireDrag(rowById(container, "__all__"), "drop", cardDT);
        expect(onItemDrop).not.toHaveBeenCalled();

        const cardDT2 = makeTransfer({ [CARD_DRAG_MIME]: { kind: "cards", blockIDs: ["b1"] } });
        fireDrag(rowById(container, "other"), "drop", cardDT2);
        expect(onItemDrop).toHaveBeenCalledWith(expect.objectContaining({
            kind: "card",
            targetID: "other",
            item: expect.objectContaining({ id: "other" }),
        }));
    });

    it("外部拖入卡组：回调 targetID=null（根行）与 zone", () => {
        const onItemDrop = vi.fn();
        const items = [item({ id: "__all__", name: "全部卡组", kind: "all" }), ...tree()];
        const { container } = render(DeckTreeList, { items, onItemDrop });
        fireDrag(
            rowById(container, "__all__"),
            "drop",
            makeTransfer({ [DECK_DRAG_MIME]: { kind: "deck", deckID: "x" } }),
        );
        expect(onItemDrop).toHaveBeenCalledWith(expect.objectContaining({
            kind: "deck",
            targetID: null,
            zone: "inside",
        }));
    });
});

describe("DeckTreeList · 加载 / 空态 / 390 sheet", () => {
    it("loading 渲染骨架并标记 aria-busy", () => {
        const { container } = render(DeckTreeList, { items: [], loading: true, loadingLabel: "正在加载卡组" });
        expect(container.querySelector(".lv-deck-tree")?.getAttribute("aria-busy")).toBe("true");
        expect(screen.getByRole("status", { name: "正在加载卡组" })).toBeTruthy();
        expect(container.querySelectorAll(".lv-deck-tree-skeleton-row")).toHaveLength(4);
    });

    it("空态文案与空态操作入口", async () => {
        const onEmptyAction = vi.fn();
        render(DeckTreeList, {
            items: [],
            emptyText: "还没有卡组",
            emptyActionLabel: "去卡组页新建",
            onEmptyAction,
        });
        expect(screen.getByText("还没有卡组")).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "去卡组页新建" }));
        expect(onEmptyAction).toHaveBeenCalledOnce();
    });

    it("mobileSheet 开关渲染 sheet 语义，关闭时不渲染", () => {
        const { container, rerender } = render(DeckTreeList, { items: tree(), mobileSheet: true });
        const root = container.querySelector(".lv-deck-tree") as HTMLElement;
        expect(root.getAttribute("data-mobile-sheet")).toBe("1");
        expect(root.classList.contains("lv-deck-tree--sheet")).toBe(true);

        rerender({ items: tree(), mobileSheet: false });
        const after = container.querySelector(".lv-deck-tree") as HTMLElement;
        expect(after.getAttribute("data-mobile-sheet")).toBeNull();
        expect(after.classList.contains("lv-deck-tree--sheet")).toBe(false);
    });
});

// ── WO-07 ③：hub「更多」收纳 + 钉回开关（本地偏好 lv-cards-hub-pinned-links）──
describe("hub · 低频入口收纳与钉回", () => {
    beforeEach(() => {
        mocks.getRiffCards.mockReset().mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
        mocks.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
        mocks.getBlockDOM.mockReset().mockResolvedValue("");
        localStorage.removeItem("lv-cards-hub-pinned-links");
    });
    afterEach(cleanup);

    it("「更多」默认折叠；钉回后入口进常用区并写入本地偏好", async () => {
        const host = context();
        const { container } = render(Hub, host.props);
        await screen.findByRole("button", { name: i18n.maintenance.editCard });

        const sidebar = container.querySelector(".lv-r54-sidebar") as HTMLElement;
        const more = sidebar.querySelector(".lv-r54-sidebar-more") as HTMLElement;
        expect(more.getAttribute("aria-expanded")).toBe("false");
        expect(sidebar.querySelector("#lv-r54-more-links")).toBeNull();
        expect(sidebar.textContent).not.toContain("上手");

        await fireEvent.click(more);
        expect(more.getAttribute("aria-expanded")).toBe("true");
        const pin = sidebar.querySelector(".lv-r54-more-pin") as HTMLElement;
        await fireEvent.click(pin);

        expect(JSON.parse(localStorage.getItem("lv-cards-hub-pinned-links") || "[]")).toContain("palette");
        expect(sidebar.querySelectorAll(".lv-r54-sidebar-link-pinned").length).toBe(1);
    });
});