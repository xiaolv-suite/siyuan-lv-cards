import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    addBlockMenuItems,
    BLOCK_MENU_ICON_CLASS,
    computeBlockMenuItems,
    groupBlockMenuItems,
    stripPluginMenuPrefix,
    type BlockMenuConfig,
} from "../src/bootstrap/block-menu";
import { createEditorMenuListeners } from "@/bootstrap/editor-menu-listeners";

/**
 * 块菜单三级化回归：
 * 宿主「插件」二级 → 小驴插件名（每个插件只出现一次）→ 具体动作。
 * 覆盖：归并分组、前缀去重、只展开一层、空分组不出现，
 * 以及 click-blockicon / open-menu-content 两条注入通道。
 */
describe("块菜单三级化（小驴插件子菜单）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = "";
    });

    const createConfig = (overrides: Partial<BlockMenuConfig> = {}): BlockMenuConfig => ({
        blockIDs: ["b-1"],
        modules: { inbox: true },
        i18n: {},
        isAlreadyCard: true,
        ...overrides,
        actions: {
            addToDeck: vi.fn(),
            addToInbox: vi.fn(),
            makeCloze: vi.fn(),
            makeOcclusion: vi.fn(),
            makeSuperblockCard: vi.fn(),
            mergeAttrQaCard: vi.fn(),
            setCardQuestion: vi.fn(),
            removeFromDeck: vi.fn(),
            openBlockActionCenter: vi.fn(),
            morphBlockType: vi.fn(),
            ...overrides.actions,
        },
    });

    const flushMenu = (items: ReturnType<typeof computeBlockMenuItems>, labels?: { flashcards?: string; blockAssistant?: string }) => {
        const addItem = vi.fn();
        addBlockMenuItems({ addItem }, items, labels);
        return addItem.mock.calls.map((call: any[]) => call[0]);
    };

    describe("stripPluginMenuPrefix 去掉父级已显示的插件名前缀", () => {
        it("中英文前缀与前置 emoji 均被剥离，动作措辞保持不变", () => {
            expect(stripPluginMenuPrefix("小驴闪卡：添加到卡组")).toBe("添加到卡组");
            expect(stripPluginMenuPrefix("小驴块助手：展开块操作中心")).toBe("展开块操作中心");
            expect(stripPluginMenuPrefix("XiaoLv Flashcards: Add to deck")).toBe("Add to deck");
            expect(stripPluginMenuPrefix("🏠 小驴管家：收录本块")).toBe("收录本块");
        });

        it("本身没有插件名前缀的文案原样返回，不会被清空", () => {
            expect(stripPluginMenuPrefix("添加卡组")).toBe("添加卡组");
            expect(stripPluginMenuPrefix("")).toBe("");
        });
    });

    describe("groupBlockMenuItems 归并", () => {
        it("单块：块助手动作与小驴闪卡动作分成两组，顺序稳定", () => {
            const groups = groupBlockMenuItems(computeBlockMenuItems(createConfig()));
            expect(groups.map(g => g.id)).toEqual(["lv-cards", "lv-block-assistant"]);
            expect(groups[0].items.some(i => i.id === "open-block-action-center")).toBe(false);
            expect(groups[1].items.map(i => i.id)).toEqual(["open-block-action-center", "morph-block-type"]);
        });

        it("没有块助手动作时只产出「小驴闪卡」一组，绝不出现空子菜单", () => {
            const config = createConfig();
            delete (config.actions as any).openBlockActionCenter;
            delete (config.actions as any).morphBlockType;
            const groups = groupBlockMenuItems(computeBlockMenuItems(config));
            expect(groups).toHaveLength(1);
            expect(groups[0].label).toBe("小驴闪卡");
        });

        it("空列表不产出任何分组", () => {
            expect(groupBlockMenuItems([])).toEqual([]);
        });
    });

    describe("addBlockMenuItems 只注入一层子菜单", () => {
        it("单块场景：宿主只收到两个子菜单入口（闪卡 / 块助手），三级条目不再嵌套", () => {
            const entries = flushMenu(computeBlockMenuItems(createConfig()));
            expect(entries).toHaveLength(2);
            const [cards, assistant] = entries;
            expect(cards.type).toBe("submenu");
            expect(assistant.type).toBe("submenu");
            expect(cards.label).toBe("小驴闪卡");
            expect(assistant.label).toBe("小驴块助手");
            expect(cards.iconClass).toBe(BLOCK_MENU_ICON_CLASS);
            for (const child of [...cards.submenu, ...assistant.submenu]) {
                expect(child.submenu).toBeUndefined();
                expect(child.type).toBeUndefined();
                expect(child.label).toBeTypeOf("string");
                expect(child.label.startsWith("小驴")).toBe(false);
            }
        });

        it("子菜单标题走 i18n，缺省回退中文名", () => {
            const entries = flushMenu(computeBlockMenuItems(createConfig()), { flashcards: "XiaoLv Flashcards" });
            expect(entries[0].label).toBe("XiaoLv Flashcards");
            expect(entries[1].label).toBe("小驴块助手");
        });

        it("多块合并：仍只有一个「小驴闪卡」入口，内含三条合并动作", () => {
            const entries = flushMenu(computeBlockMenuItems(createConfig({ blockIDs: ["b-1", "b-2"] })));
            expect(entries).toHaveLength(1);
            expect(entries[0].label).toBe("小驴闪卡");
            expect(entries[0].submenu.map((c: any) => c.label)).toEqual([
                "合并为超级块闪卡",
                "合并为属性问答闪卡",
                "合并为挖空闪卡",
            ]);
        });
    });

    describe("两条注入通道都只出现一个「小驴闪卡」入口", () => {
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
        });

        it("click-blockicon（块图标菜单）：单块只注入一个闪卡子菜单 + 一个块助手子菜单", () => {
            const el = document.createElement("div");
            el.setAttribute("data-node-id", "blk-single");
            document.body.appendChild(el);
            const added: any[] = [];
            const listeners = createEditorMenuListeners(createPlugin());
            listeners.onBlockIcon({ detail: { blockElements: [el], menu: { addItem: (i: any) => added.push(i) } } });

            expect(added.filter(i => i.type === "submenu" && /小驴闪卡/.test(i.label))).toHaveLength(1);
            expect(added.filter(i => i.type === "submenu" && /小驴块助手/.test(i.label))).toHaveLength(1);
            expect(added.filter(i => i.type !== "submenu")).toHaveLength(0);
        });

        it("open-menu-content（选区右键）：与块图标菜单同源（闪卡 / 块助手各一个子菜单）并保留原生快捷键提示", () => {
            const el = document.createElement("div");
            el.setAttribute("data-node-id", "blk-content");
            document.body.appendChild(el);
            const added: any[] = [];
            const plugin = createPlugin();
            const listeners = createEditorMenuListeners(plugin);
            listeners.onMenuContent({
                detail: {
                    menu: { addItem: (i: any) => added.push(i) },
                    element: el,
                    range: { toString: () => "这是选中文本" },
                },
            });

            // 右键与块图标菜单必须对称：两个插件子菜单，且闪卡组里不再只有 3 项
            expect(added.filter((i: any) => i.type === "submenu" && /小驴闪卡/.test(i.label))).toHaveLength(1);
            expect(added.filter((i: any) => i.type === "submenu" && /小驴块助手/.test(i.label))).toHaveLength(1);
            expect(added.filter((i: any) => i.type !== "submenu")).toHaveLength(0);

            const entry = added.find((i: any) => i.label === "小驴闪卡");
            expect(entry).toBeTruthy();
            const labels: string[] = entry.submenu.map((c: any) => c.label);
            expect(labels).toEqual(expect.arrayContaining([
                "设置闪卡问答 (问题·答案)",
                "用选中文本制卡",
                "添加到卡组",
                "挖空并制卡",
                "制作遮挡卡",
                "超级块制卡",
                "加入材料收件箱",
            ]));
            expect(entry.submenu.find((c: any) => c.label.includes("设置闪卡问答")).accelerator).toBe("⌥Q");
            entry.submenu.find((c: any) => c.label === "添加到卡组").click();
            expect(plugin.openDeckPicker).toHaveBeenCalledWith(["blk-content"]);
        });
    });

    /**
     * 宿主契约回归（3.9）：思源把插件 addItem 收进一个同步 subMenu，
     * 事件返回的同一帧就用 `subMenu.menus` 快照生成「插件」二级子菜单的 DOM
     * （common.js module 83757：`new MenuItem({submenu: b.menus})` 会立刻 forEach 建子项）。
     * 因此 click-blockicon 处理器一旦 await，条目就落在快照之后，整组「小驴闪卡」从菜单消失。
     * 图片段落（未入卡）正是这条回归暴露的现场。
     */
    describe("宿主同步快照契约（图片段落 / 未入卡块）", () => {
        const createPlugin = () => ({
            settings: { modules: { inbox: true } },
            i18n: {},
            v2SourceIndex: { hasBlock: () => false },
            flashcardV2: { state: "Active" },
            probeV2CardBlockByQuery: vi.fn(() => Promise.resolve(false)),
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
        });

        /** 与思源 subMenu 同构的宿主收集器：addItem 只 push 进 menus。 */
        const createSyncHost = () => {
            const menus: any[] = [];
            return { menus, menu: { menus, addItem(i: any) { menus.push(i); }, addSeparator() {} } };
        };

        const mountBlock = (id: string, html: string) => {
            const el = document.createElement("div");
            el.setAttribute("data-node-id", id);
            el.setAttribute("data-type", "NodeParagraph");
            el.className = "p";
            el.innerHTML = html;
            document.body.appendChild(el);
            return el;
        };

        it("图片段落未入卡：事件返回瞬间条目已就绪，并含「制作遮挡卡」（不再发 V2 探测）", () => {
            const el = mountBlock("img-only", '<div contenteditable="true"><span contenteditable="false" data-type="img" class="img"><img src="assets/demo.png"></span></div>');
            const plugin = createPlugin();
            const listeners = createEditorMenuListeners(plugin);
            const { menus, menu } = createSyncHost();

            const returned = listeners.onBlockIcon({ detail: { blockElements: [el], menu } });

            // 宿主在返回的同一帧快照 menus：必须已经是 Promise / 空数组之外的真实条目
            expect(returned).toBeUndefined();
            expect(menus.length).toBeGreaterThan(0);

            const cards = menus.filter(i => i.type === "submenu" && i.label === "小驴闪卡");
            expect(cards).toHaveLength(1);
            const labels = cards[0].submenu.map((c: any) => c.label);
            expect(labels).toContain("制作遮挡卡");
            expect(labels).toContain("添加到卡组");
            expect(labels).toContain("设置闪卡问答 (问题·答案)");
            expect(menus.some(i => i.type === "submenu" && i.label === "小驴块助手")).toBe(true);

            // V2 卡判定不得再走异步 queryCards（它会把 addItem 推到快照之后）
            expect(plugin.probeV2CardBlockByQuery).not.toHaveBeenCalled();
        });

        it("未入卡的文本段落同样在快照前拿到条目（V2 Active 不再吞掉整组菜单）", () => {
            const el = mountBlock("text-only", '<div contenteditable="true">普通文本段落，足够长。</div>');
            const plugin = createPlugin();
            const listeners = createEditorMenuListeners(plugin);
            const { menus, menu } = createSyncHost();

            listeners.onBlockIcon({ detail: { blockElements: [el], menu } });

            const cards = menus.find(i => i.type === "submenu" && i.label === "小驴闪卡");
            expect(cards).toBeTruthy();
            expect(cards.submenu.map((c: any) => c.label)).toContain("挖空并制卡");
            expect(plugin.probeV2CardBlockByQuery).not.toHaveBeenCalled();
        });
    });
});
