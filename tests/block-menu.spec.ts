import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    addBlockMenuItems,
    BLOCK_MENU_ICON_CLASS,
    computeBlockMenuItems,
    extractBlockIDs,
    formatClozeText,
    type BlockMenuConfig,
} from "../src/bootstrap/block-menu";

describe("block-menu 块图标与选区制卡菜单", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe("extractBlockIDs 提取有效块 ID", () => {
        it("正确支持 getAttribute 与 dataset 两种提取方式并过滤空值", () => {
            const elements = [
                { getAttribute: (attr: string) => (attr === "data-node-id" ? "block-1" : null) },
                { dataset: { nodeId: "block-2" } },
                { getAttribute: () => null, dataset: {} },
                { getAttribute: () => "" },
            ];
            expect(extractBlockIDs(elements)).toEqual(["block-1", "block-2"]);
        });

        it("传入空数组或非数组时安全返回空数组", () => {
            expect(extractBlockIDs([])).toEqual([]);
            expect(extractBlockIDs(undefined)).toEqual([]);
        });
    });

    describe("computeBlockMenuItems 菜单项计算", () => {
        const mockI18n = {
            menuAddToDeck: "添加到卡组",
            menuAddToInbox: "加入材料收件箱",
            menuMakeCloze: "挖空并制卡",
            menuMakeOcclusion: "图片遮挡制卡",
            menuRemoveFromDeck: "从卡组移除",
        };

        const createConfig = (blockIDs: string[], inboxEnabled = true): BlockMenuConfig => ({
            blockIDs,
            modules: { inbox: inboxEnabled },
            i18n: mockI18n,
            actions: {
                addToDeck: vi.fn(),
                addToInbox: vi.fn(),
                makeCloze: vi.fn(),
                makeOcclusion: vi.fn(),
                removeFromDeck: vi.fn(),
            },
        });

        it("单块选中时：包含添加到卡组、收件箱、选区挖空、图片遮挡与移除", () => {
            const config = createConfig(["b-1"]);
            const items = computeBlockMenuItems(config);

            const ids = items.map(i => i.id);
            expect(ids).toEqual([
                "add-to-deck",
                "add-to-inbox",
                "make-cloze",
                "make-occlusion",
                "remove-from-deck",
            ]);

            // 单选无数量后缀
            const addToDeckItem = items.find(i => i.id === "add-to-deck");
            expect(addToDeckItem?.label).toBe("添加到卡组");

            // 点击回调测试
            addToDeckItem?.click();
            expect(config.actions.addToDeck).toHaveBeenCalledWith(["b-1"]);

            const makeClozeItem = items.find(i => i.id === "make-cloze");
            makeClozeItem?.click();
            expect(config.actions.makeCloze).toHaveBeenCalledWith("b-1");
        });

        it("单块且包含有效选区时：显示「用选中文本制卡」菜单项并传递参数", () => {
            const makeFromSelection = vi.fn();
            const config: BlockMenuConfig = {
                ...createConfig(["b-1"]),
                actions: {
                    ...createConfig(["b-1"]).actions,
                    makeFromSelection,
                },
                selectionText: "这是选中的重要概念",
            };
            const items = computeBlockMenuItems(config);

            const makeItem = items.find(i => i.id === "make-from-selection");
            expect(makeItem).toBeDefined();
            expect(makeItem?.label).toBe("小驴闪卡：用选中文本制卡");
            makeItem?.click();
            expect(makeFromSelection).toHaveBeenCalledWith("b-1", "这是选中的重要概念");
        });

        it("单块且提供 setCardQuestion 回调时：显示「设置闪卡问答 (问题·答案)」项", () => {
            const setCardQuestion = vi.fn();
            const config: BlockMenuConfig = {
                ...createConfig(["b-1"]),
                actions: {
                    ...createConfig(["b-1"]).actions,
                    setCardQuestion,
                },
            };
            const items = computeBlockMenuItems(config);
            const qItem = items.find(i => i.id === "set-card-question");
            expect(qItem).toBeDefined();
            expect(qItem?.label).toBe("小驴闪卡：设置闪卡问答 (问题·答案)");
            expect(qItem?.icon).toBe("iconEdit");
            qItem?.click();
            expect(setCardQuestion).toHaveBeenCalledWith("b-1");
        });

        it("多块选中时（如 3 块）：精简仅保留合并为超级块闪卡、合并为属性问答闪卡与合并为挖空闪卡三项，绝无 ×N 批量项", () => {
            const makeSuperblockCard = vi.fn();
            const mergeAttrQaCard = vi.fn();
            const makeCloze = vi.fn();
            const config: BlockMenuConfig = {
                ...createConfig(["b-1", "b-2", "b-3"]),
                actions: {
                    ...createConfig(["b-1", "b-2", "b-3"]).actions,
                    makeSuperblockCard,
                    mergeAttrQaCard,
                    makeCloze,
                },
            };
            const items = computeBlockMenuItems(config);

            const ids = items.map(i => i.id);
            expect(ids).toEqual([
                "make-superblock-card",
                "merge-attr-qa-card",
                "make-cloze",
            ]);
            expect(items.some(i => /×\d/.test(i.label))).toBe(false);

            items[0].click();
            expect(makeSuperblockCard).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);

            items[1].click();
            expect(mergeAttrQaCard).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);

            items[2].click();
            expect(makeCloze).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);
        });

        it("收件箱模块关闭时隐藏对应菜单项", () => {
            const config = createConfig(["b-1"], false);
            const items = computeBlockMenuItems(config);

            const ids = items.map(i => i.id);
            expect(ids).not.toContain("add-to-inbox");
        });

        it("块列表为空时返回空数组", () => {
            const config = createConfig([]);
            expect(computeBlockMenuItems(config)).toEqual([]);
        });

        it("将每项以原生图标 ID 与局部尺寸类交给宿主，保留文字与动作", () => {
            const config = createConfig(["b-1"]);
            const items = computeBlockMenuItems(config);
            const addItem = vi.fn();

            addBlockMenuItems({ addItem }, items);

            expect(addItem).toHaveBeenCalledTimes(5);
            for (const [option] of addItem.mock.calls) {
                expect(option.icon).toBe("iconLvCards");
                expect(option.iconClass).toBe(BLOCK_MENU_ICON_CLASS);
                expect(option.iconHTML).toBeUndefined();
                expect(option.label).toBeTypeOf("string");
            }
            const cloze = addItem.mock.calls[2][0];
            cloze.click();
            expect(config.actions.makeCloze).toHaveBeenCalledWith("b-1");
        });
    });

    describe("formatClozeText 挖空文本包装", () => {
        it("前后包裹 == 标记", () => {
            expect(formatClozeText("关键定义")).toBe("==关键定义==");
            expect(formatClozeText("  带空格内容  ")).toBe("==带空格内容==");
        });

        it("空字符串或纯空白返回空", () => {
            expect(formatClozeText("")).toBe("");
            expect(formatClozeText("   ")).toBe("");
        });
    });
});
