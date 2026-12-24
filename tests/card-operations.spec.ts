import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    checkDuplicateCards,
    executeQuickCardCreation,
    removeCardsFromDeckFlow,
} from "../src/core/card-operations";
import { extractMarkerCardItems } from "../src/core/marker-cards";
import type { CardRelationsData } from "../src/core/card-relations";
import type { KnowledgeObjectsData } from "../src/core/knowledge-objects";

const {
    getRiffCardsByBlockIDs,
    getRiffDecks,
    removeRiffCards,
    addRiffCards,
    invalidateDueCache,
    createDocWithMd,
    appendBlock,
    setBlockAttrs,
    deleteBlock,
} = vi.hoisted(() => ({
    getRiffCardsByBlockIDs: vi.fn(),
    getRiffDecks: vi.fn(),
    removeRiffCards: vi.fn(),
    addRiffCards: vi.fn(),
    invalidateDueCache: vi.fn(),
    createDocWithMd: vi.fn(),
    appendBlock: vi.fn(),
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    deleteBlock: vi.fn().mockResolvedValue(true),
}));

vi.mock("../src/api/riff", () => ({
    getRiffCardsByBlockIDs,
    getRiffDecks,
    removeRiffCards,
}));

vi.mock("../src/api/due-shared", () => ({
    addRiffCards,
    invalidateDueCache,
}));

vi.mock("../src/api/siyuan", () => ({
    createDocWithMd,
    appendBlock,
    setBlockAttrs,
    deleteBlock,
}));

describe("card-operations 卡片操作与制卡核心引擎", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe("checkDuplicateCards 查重", () => {
        it("正确统计已存在于 Riff 中的闪卡数量", async () => {
            getRiffCardsByBlockIDs.mockResolvedValueOnce({
                blocks: [{ id: "c1" }, { id: "" }, { id: "c2" }],
            });

            const dupes = await checkDuplicateCards(["b1", "b2", "b3"]);
            expect(dupes).toBe(2);
        });

        it("查询异常时安全返回 0", async () => {
            getRiffCardsByBlockIDs.mockRejectedValueOnce(new Error("Network fail"));
            const dupes = await checkDuplicateCards(["b1"]);
            expect(dupes).toBe(0);
        });
    });

    describe("removeCardsFromDeckFlow 批量移除与关系图清理", () => {
        it("待移除块不是闪卡时，直接返回 hadCards: false，不执行移除", async () => {
            getRiffCardsByBlockIDs.mockResolvedValueOnce({ blocks: [] });
            const mutateRelations = vi.fn();
            const relations: CardRelationsData = { version: 1, relations: [] };

            const result = await removeCardsFromDeckFlow(["b1"], relations, mutateRelations);

            expect(result.hadCards).toBe(false);
            expect(result.removedCount).toBe(0);
            expect(removeRiffCards).not.toHaveBeenCalled();
            expect(mutateRelations).not.toHaveBeenCalled();
        });

        it("待移除块是闪卡时，通过 getRiffDecks 安全移除，使缓存失效，并级联清理关系图端点", async () => {
            getRiffCardsByBlockIDs.mockResolvedValueOnce({
                blocks: [{ id: "card-1" }, { id: "card-2" }],
            });
            getRiffDecks.mockResolvedValueOnce([{ id: "deck-a", name: "Deck A", size: 2, created: "", updated: "" }]);
            removeRiffCards.mockResolvedValueOnce(undefined);
            // 删除后回读：确认已不在卡组
            getRiffCardsByBlockIDs.mockResolvedValueOnce({ blocks: [] });

            const relations: CardRelationsData = {
                version: 1,
                relations: [{ from: "card-1", to: "card-other", type: "prerequisite" }],
            };
            const mutateRelations = vi.fn().mockImplementation(async (cb) => {
                cb(relations);
            });

            const result = await removeCardsFromDeckFlow(["b1", "b2"], relations, mutateRelations);

            expect(result.hadCards).toBe(true);
            expect(result.verified).toBe(true);
            expect(result.removedCount).toBe(2);
            expect(removeRiffCards).toHaveBeenCalledWith("deck-a", ["card-1", "card-2"]);
            expect(invalidateDueCache).toHaveBeenCalledTimes(1);
            expect(mutateRelations).toHaveBeenCalledTimes(1);
            // 验证关系图中涉及 card-1 的端点已被 detach
            expect(relations.relations).toHaveLength(0);
        });

        it("删除后回读仍命中时：verified=false、removedCount=0，不清理关系图也不谎报成功", async () => {
            getRiffCardsByBlockIDs.mockResolvedValueOnce({ blocks: [{ id: "card-1" }] });
            getRiffDecks.mockResolvedValueOnce([{ id: "deck-a", name: "Deck A", size: 1, created: "", updated: "" }]);
            removeRiffCards.mockResolvedValueOnce(undefined);
            // 内核忽略了 removeRiffCards：回读仍返回同一张卡
            getRiffCardsByBlockIDs.mockResolvedValueOnce({ blocks: [{ id: "card-1" }] });

            const relations: CardRelationsData = {
                version: 1,
                relations: [{ from: "card-1", to: "card-other", type: "prerequisite" }],
            };
            const mutateRelations = vi.fn();

            const result = await removeCardsFromDeckFlow(["b1"], relations, mutateRelations);

            expect(result.hadCards).toBe(true);
            expect(result.verified).toBe(false);
            expect(result.removedCount).toBe(0);
            expect(result.cardIDs).toEqual([]);
            expect(mutateRelations).not.toHaveBeenCalled();
        });
    });

    describe("executeQuickCardCreation 快速制卡流程", () => {
        it("顺利落块入组并自动派生知识对象实例", async () => {
            createDocWithMd.mockResolvedValueOnce("doc-quick-1");
            appendBlock.mockResolvedValueOnce(["block-created-1"]);
            addRiffCards.mockResolvedValueOnce(undefined);
            getRiffCardsByBlockIDs.mockResolvedValueOnce({ blocks: [{ id: "card-new-1" }] });

            const koData: KnowledgeObjectsData = { version: 1, objects: [] };
            const mutateKO = vi.fn().mockImplementation(async (cb) => {
                cb(koData);
            });

            const res = await executeQuickCardCreation({
                nbId: "nb-1",
                markdown: "什么是光合作用？ ==植物将光能转化为化学能==",
                deckID: "deck-bio",
                q: "什么是光合作用？",
                a: "光合作用",
                mutateKnowledgeObjects: mutateKO,
            });

            expect(res).toEqual({ docID: "doc-quick-1", blockID: "block-created-1" });
            expect(createDocWithMd).toHaveBeenCalledWith("nb-1", "小驴闪卡/快速制卡", "");
            expect(appendBlock).toHaveBeenCalledWith("markdown", expect.any(String), "doc-quick-1");
            expect(addRiffCards).toHaveBeenCalledWith("deck-bio", ["block-created-1"]);
            expect(mutateKO).toHaveBeenCalledTimes(1);

            // 验证自动派生知识对象实例
            expect(koData.objects).toHaveLength(1);
            expect(koData.objects[0].fact).toBe("什么是光合作用？");
            expect(koData.objects[0].instances).toHaveLength(1);
            expect(koData.objects[0].instances[0].cardID).toBe("card-new-1");
            expect(koData.objects[0].instances[0].capability).toBe("fact");
        });

        it("双向卡第二面复用已创建文档，不重复创建固定路径", async () => {
            createDocWithMd.mockResolvedValueOnce("doc-quick-1");
            appendBlock.mockResolvedValueOnce(["block-created-1"]);
            addRiffCards.mockResolvedValueOnce(undefined);
            appendBlock.mockResolvedValueOnce(["block-created-2"]);
            addRiffCards.mockResolvedValueOnce(undefined);

            await executeQuickCardCreation({ nbId: "nb-1", markdown: "A ==B==", deckID: "d1" });
            await executeQuickCardCreation({ nbId: "nb-1", markdown: "B ==A==", deckID: "d1", docID: "doc-quick-1" });

            expect(createDocWithMd).toHaveBeenCalledOnce();
            expect(appendBlock).toHaveBeenNthCalledWith(2, "markdown", "B ==A==", "doc-quick-1");
        });

        it("文档创建或块写入失败时抛出异常", async () => {
            createDocWithMd.mockResolvedValueOnce(null);

            await expect(
                executeQuickCardCreation({
                    nbId: "nb-1",
                    markdown: "Q ==A==",
                    deckID: "d1",
                }),
            ).rejects.toThrow("quickCardFail");
        });

        it("没有有效挖空答案时在创建文档前拒绝", async () => {
            await expect(executeQuickCardCreation({ nbId: "nb-1", markdown: "只有题面", deckID: "d1" }))
                .rejects.toThrow("quickCardInvalid");
            expect(createDocWithMd).not.toHaveBeenCalled();
            expect(addRiffCards).not.toHaveBeenCalled();
        });

        it("题面为空时在写块前拒绝，避免留下孤儿块", async () => {
            await expect(executeQuickCardCreation({ nbId: "nb-1", markdown: "==答案==", deckID: "d1" }))
                .rejects.toThrow("quickCardInvalid");
            expect(createDocWithMd).not.toHaveBeenCalled();
            expect(appendBlock).not.toHaveBeenCalled();
        });

        it("附带来源文档反链与块属性同步", async () => {
            createDocWithMd.mockResolvedValueOnce("doc-quick-1");
            appendBlock.mockResolvedValueOnce(["block-created-src"]);
            addRiffCards.mockResolvedValueOnce(undefined);

            const res = await executeQuickCardCreation({
                nbId: "nb-1",
                markdown: "细胞核的作用是 ==遗传信息库==",
                deckID: "d1",
                sourceDocID: "20261031-doc-cell",
                sourceTitle: "细胞生物学",
            });

            expect(res.blockID).toBe("block-created-src");
            expect(appendBlock).toHaveBeenCalledWith(
                "markdown",
                expect.stringContaining('> 来源：(( 20261031-doc-cell "细胞生物学" ))'),
                "doc-quick-1",
            );
            expect(setBlockAttrs).toHaveBeenCalledWith("block-created-src", {
                "custom-lv-source-doc": "20261031-doc-cell",
            });
        });

        it("取消关联反链时只记录来源文档属性，不向卡片正文追加来源引用", async () => {
            createDocWithMd.mockResolvedValueOnce("doc-quick-1");
            appendBlock.mockResolvedValueOnce(["block-created-unlinked"]);
            addRiffCards.mockResolvedValueOnce(undefined);

            await executeQuickCardCreation({
                nbId: "nb-1",
                markdown: "细胞核的作用是 ==遗传信息库==",
                deckID: "d1",
                sourceDocID: "20261031-doc-cell",
                sourceTitle: "细胞生物学",
                backlink: false,
            });

            expect(appendBlock).toHaveBeenCalledWith(
                "markdown",
                "细胞核的作用是 ==遗传信息库==",
                "doc-quick-1",
            );
            expect(setBlockAttrs).toHaveBeenCalledWith("block-created-unlinked", {
                "custom-lv-source-doc": "20261031-doc-cell",
            });
        });

        it("支持直接在原笔记文档就地追加制卡", async () => {
            appendBlock.mockResolvedValueOnce(["block-created-inplace"]);
            addRiffCards.mockResolvedValueOnce(undefined);

            const res = await executeQuickCardCreation({
                nbId: "nb-1",
                markdown: "原位笔记知识点 ==就地复习==",
                deckID: "d1",
                inPlaceDocID: "20261031-doc-current",
            });

            expect(res.docID).toBe("20261031-doc-current");
            expect(createDocWithMd).not.toHaveBeenCalled();
            expect(appendBlock).toHaveBeenCalledWith(
                "markdown",
                "原位笔记知识点 ==就地复习==",
                "20261031-doc-current",
            );
            expect(setBlockAttrs).toHaveBeenCalledWith("block-created-inplace", {
                "custom-lv-source-doc": "20261031-doc-current",
            });
        });

        it("7 种快速制卡表达均先落块属性再调用 addRiffCards 入组，且清洗属性换行", async () => {
            const callOrder: string[] = [];
            createDocWithMd.mockResolvedValue("doc-quick-7");
            appendBlock.mockImplementation(async () => ["blk-7"]);
            setBlockAttrs.mockImplementation(async () => { callOrder.push("setBlockAttrs"); });
            addRiffCards.mockImplementation(async () => { callOrder.push("addRiffCards"); });

            // 1. 问答表达 / 2. 属性问答 (含多行问题清洗)
            await executeQuickCardCreation({
                nbId: "nb-1",
                deckID: "d1",
                markdown: "问答表达答案",
                examAttrs: { "custom-riff-title": "问答\n表达", "custom-lv-card-type": "qa" },
            });
            expect(setBlockAttrs).toHaveBeenCalledWith("blk-7", {
                "custom-riff-title": "问答 表达",
                "custom-lv-card-type": "qa",
            });
            expect(callOrder.slice(0, 2)).toEqual(["setBlockAttrs", "addRiffCards"]);

            // 4. 阶梯列表
            await executeQuickCardCreation({
                nbId: "nb-1",
                deckID: "d1",
                markdown: "* 要点一\n* 要点二",
                examAttrs: { "custom-lv-card-type": "sequence", "custom-riff-title": "列举要点" },
            });
            // 6. 选择题
            await executeQuickCardCreation({
                nbId: "nb-1",
                deckID: "d1",
                markdown: "选对的\nA. 1\nB. 2\n==正确答案：A==",
                examAttrs: { "custom-exam-type": "single", "custom-exam-answer": "A" },
            });
            // 3. 挖空 / 5. 超级块 / 7. 公式推导
            await executeQuickCardCreation({ nbId: "nb-1", deckID: "d1", markdown: "水是 ==H2O==" });
            await executeQuickCardCreation({ nbId: "nb-1", deckID: "d1", markdown: "{{{col\n问题\n\n答案\n}}}" });
            await executeQuickCardCreation({ nbId: "nb-1", deckID: "d1", markdown: "质能方程\n==$E=mc^2$==" });

            expect(addRiffCards).toHaveBeenCalledTimes(6);
        });

        it("属性写入失败时清理本次 append 的残块且不入组，避免重试产生重复半成品", async () => {
            createDocWithMd.mockResolvedValueOnce("doc-quick-fail");
            appendBlock.mockResolvedValueOnce(["blk-fail-1", "blk-fail-2"]);
            setBlockAttrs.mockRejectedValueOnce(new Error("attr write failed"));

            await expect(executeQuickCardCreation({
                nbId: "nb-1",
                deckID: "d1",
                markdown: "题干\nA. 1\nB. 2",
                examAttrs: { "custom-exam-type": "single", "custom-exam-answer": "A" },
            })).rejects.toThrow("quickCardFail");

            expect(deleteBlock).toHaveBeenCalledWith("blk-fail-1");
            expect(deleteBlock).toHaveBeenCalledWith("blk-fail-2");
            expect(addRiffCards).not.toHaveBeenCalled();
        });
    });

    describe("extractMarkerCardItems 标记符解析", () => {
        it("解析问答与有效挖空块，并把问号结尾段落识别为整块卡", () => {
            const rows = [
                { id: "b1", markdown: "光合作用::绿色植物吸收光能合成有机物的过程" },
                { id: "b2", markdown: "光合作用的场所是哪里？\n?\n叶绿体" },
                { id: "b3", markdown: "为什么植物叶片多为绿色？" },
                { id: "b4", markdown: "叶片为什么是绿色？ ==叶绿素==" },
                { id: "b5", markdown: "普通段落文本不带标记" },
            ];

            const { items, wholeIds } = extractMarkerCardItems(rows);

            expect(items).toHaveLength(4);
            expect(items[0]).toEqual({
                blockID: "b1",
                kind: "qa",
                front: "光合作用",
                back: "绿色植物吸收光能合成有机物的过程",
            });
            expect(items[1].kind).toBe("qa");
            // WO-04：「？结尾」以前被 missing-answer 挡死，是所有标记符里唯一的死逻辑
            expect(items[2]).toEqual({
                blockID: "b3",
                kind: "whole",
                front: "为什么植物叶片多为绿色？",
                back: "",
                reason: "question-mark",
            });
            expect(items[3]).toEqual({
                blockID: "b4",
                kind: "whole",
                front: "叶片为什么是绿色？ ==叶绿素==",
                back: "",
                reason: "cloze",
            });
            expect(wholeIds).toEqual(["b3", "b4"]);
        });

        it("半角 ?、强调包裹与列表/引述前缀都能识别（Obsidian/RemNote 迁移）", () => {
            const rows = [
                { id: "h1", markdown: "TCP 为什么需要三次握手?" },
                { id: "h2", markdown: "**OSI 有哪七层？**" },
                { id: "h3", markdown: "- HTTP 状态码 404 表示什么 :: 资源不存在" },
                { id: "h4", markdown: "> 引述里的问答::引述答案" },
            ];

            const { items } = extractMarkerCardItems(rows);

            expect(items.map(item => `${item.blockID}:${item.kind}`)).toEqual([
                "h1:whole",
                "h2:whole",
                "h3:qa",
                "h4:qa",
            ]);
        });

        it("单独一行的 ? / ?? 是 Obsidian 多行分隔符，不算问号结尾块", () => {
            const { items } = extractMarkerCardItems([
                { id: "s1", markdown: "问题一\n?\n答案一" },
                { id: "s2", markdown: "问题二\n??\n答案二" },
            ]);

            expect(items.every(item => item.kind === "qa")).toBe(true);
            expect(items).toHaveLength(2);
        });
    });
});
