import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditorMenuListeners } from "@/bootstrap/editor-menu-listeners";

/**
 * W1 真机验收 P1 修复回归：3.9 图片 `<img>` 右键（open-menu-image）菜单组缺失。
 *
 * 宿主契约（main.js，图片内联菜单构建处）：
 *   `(0,Ee.Z)({type:"open-menu-image", detail:{protyle, element}, separatorPosition:"top"})`
 *   → 紧接着同一帧 `window.siyuan.menus.menu.popup(...)`。
 * 即：detail 只有 protyle / element（element 为图片所在块节点），没有 menu 实例；
 * 目标菜单是全局单例 window.siyuan.menus.menu，且处理器必须同步注入。
 *
 * 覆盖：blockID 解析（块元素 / 裸 <img> 冒泡）、菜单项注入与点击、加密本拦截、
 * 空 element 不抛错、同步快照契约。
 */
describe("图片右键菜单（open-menu-image）插件组注入", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = "";
        delete (window as any).siyuan;
    });

    afterEach(() => {
        delete (window as any).siyuan;
        document.body.innerHTML = "";
    });

    const createPlugin = () => ({
        settings: { modules: { inbox: true } },
        i18n: {},
        v2SourceIndex: { hasBlock: () => false },
        openDeckPicker: vi.fn(),
        openBlockActionCenter: vi.fn(),
        openCardQuestionDialog: vi.fn(),
        openQuickCardFromSelection: vi.fn(),
        addInboxItems: vi.fn(),
        makeClozeCard: vi.fn(),
        openOcclusionEditor: vi.fn(),
        makeSuperblockCard: vi.fn(),
        mergeAttrQaCard: vi.fn(),
        removeCardsFromDeck: vi.fn(),
        showNotice: vi.fn(),
        isBlockInEncryptedNotebook: () => false,
    });

    /** 与宿主 Menu 同构的最小收集器（window.siyuan.menus.menu）。 */
    const installHostMenu = () => {
        const added: any[] = [];
        const menu = { addItem: (item: any) => { added.push(item); } };
        (window as any).siyuan = { menus: { menu } };
        return { added, menu };
    };

    const mountImageBlock = (id: string, { withOuterId = true } = {}) => {
        const block = document.createElement("div");
        if (withOuterId) block.setAttribute("data-node-id", id);
        block.setAttribute("data-type", "NodeImage");
        block.className = "img";
        block.innerHTML = '<img src="assets/demo.png" alt="demo">';
        document.body.appendChild(block);
        return { block, img: block.querySelector("img") as HTMLImageElement };
    };

    it("element 为图片块元素：解析 blockID 并把两组合并子菜单注入 window.siyuan.menus.menu", () => {
        const { added } = installHostMenu();
        const { block } = mountImageBlock("img-block-1");
        const plugin = createPlugin();

        const returned = createEditorMenuListeners(plugin).onMenuImage({
            detail: { protyle: { wysiwyg: { element: document.body } }, element: block },
        });

        // 同步注入（宿主 dispatch 后同一帧 popup，await 就会丢整组菜单）
        expect(returned).toBeUndefined();
        expect(added).toHaveLength(2);
        expect(added.map(i => i.label)).toEqual(["小驴闪卡", "小驴块助手"]);
        expect(added.every(i => i.type === "submenu")).toBe(true);

        const cards = added[0];
        expect(cards.submenu.map((c: any) => c.label)).toEqual([
            "添加到卡组",
            "设置闪卡问答 (问题·答案)",
            "加入文档温故排期",
            "加入材料收件箱",
            "挖空并制卡",
            "制作遮挡卡",
            "超级块制卡",
        ]);
        // 图片右键没有文本选区：不产出「用选中文本制卡」
        expect(cards.submenu.some((c: any) => c.label === "用选中文本制卡")).toBe(false);
        expect(added[1].submenu.map((c: any) => c.label)).toEqual([
            "展开块操作中心",
            "快捷转换块类型 (标题/列表/待办/引述...)",
        ]);

        cards.submenu.find((c: any) => c.label === "添加到卡组").click();
        expect(plugin.openDeckPicker).toHaveBeenCalledWith(["img-block-1"]);
    });

    it("element 为裸 <img>（无 data-node-id）：向上 closest 解析出图片所在块 ID", () => {
        const { added } = installHostMenu();
        const { img } = mountImageBlock("img-block-2");
        const plugin = createPlugin();

        createEditorMenuListeners(plugin).onMenuImage({
            detail: { protyle: { wysiwyg: { element: document.body } }, element: img },
        });

        const cards = added.find(i => i.label === "小驴闪卡");
        expect(cards).toBeTruthy();
        cards.submenu.find((c: any) => c.label === "添加到卡组").click();
        expect(plugin.openDeckPicker).toHaveBeenCalledWith(["img-block-2"]);
    });

    it("加密笔记本：只注入一条禁用提示，不注入任何插件子菜单", () => {
        const { added } = installHostMenu();
        const { block } = mountImageBlock("img-block-3");
        const plugin = { ...createPlugin(), isBlockInEncryptedNotebook: () => true };

        createEditorMenuListeners(plugin).onMenuImage({
            detail: { protyle: { wysiwyg: { element: document.body } }, element: block },
        });

        expect(added).toHaveLength(1);
        expect(added[0].id).toBe("lv-encrypted-notebook-blocked");
        expect(added[0].disabled).toBe(true);
        expect(added.some(i => i.type === "submenu")).toBe(false);
    });

    it("空 element / 空 detail：不抛错，也不注入任何条目", () => {
        const { added } = installHostMenu();
        const listeners = createEditorMenuListeners(createPlugin());

        expect(() => listeners.onMenuImage({ detail: {} })).not.toThrow();
        expect(() => listeners.onMenuImage({ detail: { element: null } })).not.toThrow();
        expect(() => listeners.onMenuImage({})).not.toThrow();
        expect(added).toHaveLength(0);
    });

    it("宿主菜单缺失时静默返回（不抛错、不误写到事件 detail）", () => {
        const { block } = mountImageBlock("img-block-4");
        const detail: any = { protyle: { wysiwyg: { element: document.body } }, element: block };
        const listeners = createEditorMenuListeners(createPlugin());

        expect(() => listeners.onMenuImage({ detail })).not.toThrow();
        expect(detail.menu).toBeUndefined();
    });
});
