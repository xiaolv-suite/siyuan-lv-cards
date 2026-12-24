import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
    deckManagerTitle: "卡包管理",
    deckManagerSubtitle: "统筹思源笔记全生态卡包资产",
    deckManagerTotalDecks: "个卡包",
    deckManagerTotalCards: "张闪卡",
    deckManagerLegacyDiscovered: "待接入存量",
    deckManagerScanLegacy: "扫描存量与第三方卡包",
    deckManagerScanning: "正在扫描…",
    deckManagerSyncAll: "一键全部接入",
    deckManagerSyncSingle: "接入",
    deckManagerCleanEmpty: "清理空卡包",
    deckManagerNewDeck: "新建卡包",
    deckManagerFilterAll: "全部",
    deckManagerFilterActive: "活跃卡包",
    deckManagerFilterEmpty: "空卡包",
    deckManagerFilterLegacy: "待接入存量",
    deckManagerRename: "重命名",
    deckManagerMore: "更多",
    deckManagerDelete: "解散卡组（原笔记完整保留）",
    deckManagerDeletePrompt: "确定要解散卡组「${name}」吗？",
    deckManagerDeleteSafeNote: "仅解除卡组关联，原笔记中的卡片块完整保留在正文中。",
    deckManagerDeleteSourceAfterMerge: "合并后解散源卡组",
};

const initialDecks = () => [
    { id: "d1", name: "生物与医学", size: 30, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d2", name: "细胞生物学", size: 12, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d3", name: "语言学习", size: 20, created: "2026-01-01", updated: "2026-01-01" },
    { id: "d4", name: "未分类", size: 0, created: "2026-01-01", updated: "2026-01-01" },
];

function treeItemFor(name: string): HTMLElement {
    const item = screen.getByText(name).closest<HTMLElement>('[role="listitem"]');
    if (!item) throw new Error(`listitem not found: ${name}`);
    return item;
}

describe("deck-manager 目录树视图", () => {
    let deckData: ReturnType<typeof initialDecks>;

    beforeEach(() => {
        vi.clearAllMocks();
        deckData = initialDecks();
        getRiffDecks.mockImplementation(async () => deckData);
        dueCacheGet.mockResolvedValue(null);
        sqlQuery.mockResolvedValue([]);
        createRiffDeck.mockImplementation(async (name: string) => {
            const created = { id: "d-new", name, size: 0, created: "", updated: "" };
            deckData = [...deckData, created];
            return created;
        });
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

    it("默认展示目录树，父子层级、折叠与子树计数正确", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });

        await screen.findByText("生物与医学");
        const tree = screen.getByRole("list", { name: "卡组目录树" });
        // 真实 CSS calc 需要长度单位：`calc(0 + 9px)` 非法会让整条 padding 回退 0。
        // 隔离环境 Chrome 实测：unitless 时父/子名称 Δ9px；改成 0px 后 Δ18px。
        expect(tree.style.getPropertyValue("--lv-deck-tree-row-padding-left")).toBe("0px");
        expect(tree.style.getPropertyValue("--lv-deck-tree-row-padding-right")).toBe("0px");
        await waitFor(() => expect(within(tree).getAllByRole("listitem")).toHaveLength(4));

        const root = treeItemFor("生物与医学");
        expect(root.getAttribute("data-depth")).toBe("0");
        expect(root.style.getPropertyValue("--lv-deck-tree-indent")).toBe("0px");
        expect(screen.getByRole("button", { name: "折叠 生物与医学" }).getAttribute("aria-expanded")).toBe("true");
        await waitFor(() => expect(root.textContent).toContain("子树 42"));
        const child = treeItemFor("细胞生物学");
        expect(child.getAttribute("data-depth")).toBe("1");
        // 子卡组必须按 depth 产生可见缩进（外层 9px + 卡片内 padding 9px = 18px/层）。
        expect(child.style.getPropertyValue("--lv-deck-tree-indent")).toBe("9px");
        expect(Number.parseFloat(child.style.getPropertyValue("--lv-deck-tree-indent")))
            .toBeGreaterThan(Number.parseFloat(root.style.getPropertyValue("--lv-deck-tree-indent")));

        await fireEvent.click(screen.getByRole("button", { name: "折叠 生物与医学" }));
        expect(screen.queryByText("细胞生物学")).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: "展开 生物与医学" }));
        expect(await screen.findByText("细胞生物学")).toBeTruthy();
    });

    it("搜索/筛选保留祖先上下文并显示匹配分支", async () => {
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");

        const search = screen.getByLabelText("搜索卡组");
        await fireEvent.input(search, { target: { value: "细胞" } });
        await waitFor(() => {
            expect(screen.getByText("生物与医学")).toBeTruthy();
            expect(screen.getByText("细胞生物学")).toBeTruthy();
            expect(screen.queryByText("语言学习")).toBeNull();
        });

        await fireEvent.input(search, { target: { value: "" } });
        await fireEvent.click(screen.getByRole("button", { name: "空卡包" }));
        await waitFor(() => {
            expect(screen.getByText("未分类")).toBeTruthy();
            expect(screen.queryByText("生物与医学")).toBeNull();
        });
    });

    it("可切回卡片网格，且树行保留既有高频操作与更多菜单", async () => {
        const { container } = render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        const firstRow = container.querySelector(".lv-dm-deck-card") as HTMLElement;
        const actions = firstRow.querySelector(".lv-dm-card-actions") as HTMLElement;
        expect(within(actions).getByRole("button", { name: "复习" })).toBeTruthy();
        expect(within(actions).getByRole("button", { name: "突击" })).toBeTruthy();
        expect(within(actions).getByRole("button", { name: "查看闪卡" })).toBeTruthy();

        await fireEvent.click(within(actions).getByRole("button", { name: "更多操作 生物与医学" }));
        expect(await screen.findByRole("menuitem", { name: "新建子卡组" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "移动到分组" })).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "卡片网格" }));
        expect(container.querySelector(".lv-dm-grid")).toBeTruthy();
        expect(container.querySelector(".lv-dm-tree")).toBeNull();

        // 卡片网视图的行内「更多」也同时提供创建 + 移动，避免主界面只能建不能调关系。
        const gridRow = container.querySelector(".lv-dm-grid .lv-dm-deck-card") as HTMLElement;
        const gridActions = gridRow.querySelector(".lv-dm-card-actions") as HTMLElement;
        await fireEvent.click(within(gridActions).getByRole("button", { name: "更多操作 生物与医学" }));
        expect(await screen.findByRole("menuitem", { name: "新建子卡组" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "移动到分组" })).toBeTruthy();
        await fireEvent.click(screen.getByRole("menuitem", { name: "新建子卡组" }));
        expect(screen.getByLabelText("在 生物与医学 下新建子卡组名称")).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));

        await fireEvent.click(screen.getByRole("button", { name: "目录树" }));
        expect(container.querySelector(".lv-dm-tree")).toBeTruthy();
    });

    it("新建子卡组会创建卡组并把父组关系持久化", async () => {
        const saveDeckParentMap = vi.fn().mockResolvedValue(undefined);
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap,
        });
        await screen.findByText("生物与医学");

        await fireEvent.click(screen.getByRole("button", { name: "更多操作 生物与医学" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "新建子卡组" }));
        const input = screen.getByLabelText("在 生物与医学 下新建子卡组名称");
        await fireEvent.input(input, { target: { value: "免疫学" } });
        await fireEvent.click(screen.getByRole("button", { name: "创建" }));

        await waitFor(() => expect(createRiffDeck).toHaveBeenCalledWith("免疫学"));
        await waitFor(() => expect(saveDeckParentMap).toHaveBeenCalledWith({ d2: "d1", "d-new": "d1" }));
        expect(await screen.findByText("免疫学")).toBeTruthy();
        expect(treeItemFor("免疫学").getAttribute("data-depth")).toBe("1");
    });

    it("父组关系保存失败时提示明确错误且不落地父子映射", async () => {
        const saveDeckParentMap = vi.fn().mockRejectedValue(new Error("storage down"));
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap,
        });
        await screen.findByText("生物与医学");

        await fireEvent.click(screen.getByRole("button", { name: "更多操作 生物与医学" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "新建子卡组" }));
        await fireEvent.input(screen.getByLabelText("在 生物与医学 下新建子卡组名称"), {
            target: { value: "免疫学" },
        });
        await fireEvent.click(screen.getByRole("button", { name: "创建" }));

        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("分组保存失败");
        await waitFor(() => expect(treeItemFor("免疫学").getAttribute("data-depth")).toBe("0"));
    });

    it("无层级时展示建立层级的克制引导", async () => {
        render(DeckManager, { i18n: mockI18n, saveDeckParentMap: vi.fn() });
        await screen.findByText("生物与医学");
        expect(screen.getByRole("status").textContent).toContain("平铺目录");
    });

    it("移动到父组会更新并持久化父子映射", async () => {
        const saveDeckParentMap = vi.fn().mockResolvedValue(undefined);
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap,
        });
        await screen.findByText("生物与医学");

        await fireEvent.click(screen.getByRole("button", { name: "更多操作 细胞生物学" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "移动到分组" }));
        const select = screen.getByRole("combobox", { name: "选择父卡组" }) as HTMLSelectElement;
        const option = select.querySelector('option[value="d3"]') as HTMLOptionElement;
        select.value = "d3";
        option.selected = true;
        await fireEvent.change(select, { target: { value: "d3" } });
        await fireEvent.click(screen.getByRole("button", { name: "确认" }));

        await waitFor(() => expect(saveDeckParentMap).toHaveBeenCalledWith({ d2: "d3" }));
    });

    it("子树计数按 blockID 并集去重，跨组重复不重复累加", async () => {
        getRiffCards.mockImplementation(async (deckID: string) => {
            if (deckID === "d1") {
                return { blocks: [{ id: "b1", content: "" }, { id: "b2", content: "" }], total: 2, pageCount: 1 };
            }
            if (deckID === "d2") {
                return { blocks: [{ id: "b2", content: "" }, { id: "b3", content: "" }], total: 2, pageCount: 1 };
            }
            return { blocks: [], total: 0, pageCount: 1 };
        });
        render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        const root = treeItemFor("生物与医学");
        await waitFor(() => expect(root.querySelector(".lv-dm-tree-sub")?.textContent).toContain("子树 3"));
        expect(root.querySelector(".lv-dm-tree-own")?.textContent).toBe("2");
        expect(root.querySelector(".lv-dm-tree-sub")?.textContent).not.toContain("4");
    });

    it("移动端目录树保留 44px 触控热区并复用语义 token", () => {
        const source = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-manager.svelte"), "utf8");
        const engine = readFileSync(resolve(import.meta.dirname, "../src/ui/kit/DeckTreeList.svelte"), "utf8");
        expect(source).toContain("lv-dm-tree-row .lv-dm-card-actions .b3-button");
        expect(source).toContain("min-height: 44px");
        expect(source).toContain("lv-dm-tree-twisty");
        expect(source).toContain('role="list"');
        // 行 role 自 WO-07 起由共享引擎按 rowRole 渲染（原文手写 role="listitem" 已抽走）
        expect(source).toContain('rowRole="listitem"');
        expect(engine).toContain("role={effectiveRowRole}");
        expect(engine).toContain('role?: "tree" | "list"');
        expect(source).not.toContain('role="treeitem"');
        expect(source).not.toContain("aria-level");
        expect(source).toContain("var(--lv-color-surface)");
        expect(source).not.toMatch(/z-index:\s*9999/);
    });

    it("嵌套行只用统一缩进与展开箭头区分层级，不再铺重复竖条背景", () => {
        const source = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-manager.svelte"), "utf8");
        // 12.12 真机反馈：整行重复的 1px 竖线像底纹，已移除；层级交给统一缩进。
        expect(source).not.toContain("repeating-linear-gradient");
        expect(source).toContain("class:is-nested={item.depth > 0}");
        // 外层 9px + 卡片内部 9px，合计每层 18px；内层 padding 明确消费 depth 变量，避免只剩外层导致看不出层级。
        expect(source).toContain("indentPx={9}");
        expect(source).toMatch(/\.lv-dm-tree-row\s*\{[\s\S]*?padding:\s*6px 8px 6px calc\(8px \+ var\(--lv-deck-tree-indent/);
    });

    it("LV-UX-04：目录树与卡片网格「更多」菜单均 portal 到 body（不被 .lv-deck-tree overflow 裁剪）并钳制视口与 44px", async () => {
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
        const { container, unmount } = render(DeckManager, {
            i18n: mockI18n,
            deckParentMap: { d2: "d1" },
            saveDeckParentMap: vi.fn(),
        });
        await screen.findByText("生物与医学");
        const trigger = screen.getByRole("button", { name: "更多操作 生物与医学" });
        trigger.getBoundingClientRect = () => ({
            left: 310, top: 800, right: 380, bottom: 836, width: 70, height: 36, x: 310, y: 800, toJSON: () => ({}),
        }) as DOMRect;

        await fireEvent.click(trigger);
        const menu = await screen.findByRole("menu", { name: "生物与医学 更多操作" });
        const tree = container.querySelector(".lv-deck-tree")!;
        expect(tree.contains(menu)).toBe(false);
        expect(menu.closest(".lv-dtp-portal")).not.toBeNull();
        expect(menu.parentElement?.parentElement).toBe(document.body);
        const left = Number.parseFloat(menu.style.left);
        const top = Number.parseFloat(menu.style.top);
        expect(left).toBeGreaterThanOrEqual(8);
        expect(top).toBeGreaterThanOrEqual(8);
        expect(top).toBeLessThan(844);

        // 点击菜单外部关闭并回收 portal
        await fireEvent.click(document.body);
        await waitFor(() => expect(document.querySelector(".lv-dm-more-menu")).toBeNull());
        expect(document.querySelector('[data-dm-more-portal]')).toBeNull();

        // 卡片网格同样走 body portal
        await fireEvent.click(screen.getByRole("button", { name: "卡片网格" }));
        const gridTrigger = screen.getByRole("button", { name: "更多操作 生物与医学" });
        await fireEvent.click(gridTrigger);
        const gridMenu = await screen.findByRole("menu", { name: "生物与医学 更多操作" });
        expect(gridMenu.closest(".lv-dtp-portal")).not.toBeNull();
        expect(gridMenu.parentElement?.parentElement).toBe(document.body);

        // 卸载时回收 portal，不残留孤儿节点
        unmount();
        expect(document.querySelector('[data-dm-more-portal]')).toBeNull();

        // 移动/粗指针 44px 触控热区规则
        const source = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-manager.svelte"), "utf8");
        expect(source).toMatch(/@media\s*\(max-width:\s*680px\),\s*\(pointer:\s*coarse\)[\s\S]*?\.lv-dm-more-item[\s\S]*?min-height:\s*44px/);
    });
});
