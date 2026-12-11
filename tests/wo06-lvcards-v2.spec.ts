import { describe, expect, it, vi } from "vitest";
import {
    deckCardRowsFromRiffBlocks,
    exportLvCardsDeckPackage,
    readCardsForExport,
    readCardsForExportRows,
    readDeckCardsForExport,
    readDeckIDsForExport,
    LvCardsExportError,
} from "../src/core/lvcards-export";
import {
    applyPackageCardMetadata,
    LV_SOURCE_BLOCK_ATTR,
    LV_SOURCE_TYPE_ATTR,
    pairLvCardsBlocks,
    pairLvCardsRowsByCardMeta,
} from "../src/core/lvcards-import";
import { parseLvCardsPackage, type LvPackageCard } from "../src/core/lvcards-package";

const incompleteDeck = { name: "LvCardsExportError", code: "incomplete-deck" };

function makeQuery(blocks: Record<string, unknown>[]) {
    return vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes("ial")) return blocks;
        // 兼容缺 ial 列时的回退：同批返回去掉 ial 的行
        return blocks.map(({ ial: _ial, ...rest }) => rest);
    });
}

function rowPage(rows: { id: string; blockID: string; sourceType?: string }[], total: number, pageCount = 1) {
    return { rows, total, pageCount };
}

describe("WO-06 .lvcards V2 行身份导出", () => {
    it("1 个源块 3 张卡导出 3 条：id 互异（cardID）且 custom-lv-source-block 相同、正文共享", async () => {
        const readPage = vi.fn().mockResolvedValue(rowPage([
            { id: "card-a", blockID: "blk-src-1", sourceType: "block" },
            { id: "card-b", blockID: "blk-src-1", sourceType: "block" },
            { id: "card-c", blockID: "blk-src-1", sourceType: "block" },
        ], 3, 1));
        const query = makeQuery([
            { id: "blk-src-1", markdown: "==线粒体== 是细胞的能量工厂，产出 ATP。", memo: "生物" },
        ]);

        const { cards, pkgJson, skipped } = await exportLvCardsDeckPackage(
            { id: "deck-v2", name: "同源多卡" }, readPage, query,
        );

        expect(skipped).toBe(0);
        expect(cards).toHaveLength(3);
        expect(cards.map(card => card.id)).toEqual(["card-a", "card-b", "card-c"]);
        expect(new Set(cards.map(card => card.id)).size).toBe(3);
        for (const card of cards) {
            expect(card.markdown).toBe("==线粒体== 是细胞的能量工厂，产出 ATP。");
            expect(card.kind).toBe("cloze");
            expect(card.extraAttrs?.[LV_SOURCE_BLOCK_ATTR]).toBe("blk-src-1");
            expect(card.extraAttrs?.[LV_SOURCE_TYPE_ATTR]).toBe("block");
        }
        // 同源多卡共享正文：SQL 按 blockID 去重只回读一次
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0][0]).toContain("LIMIT 1");

        const parsed = parseLvCardsPackage(pkgJson);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.package.cards.map(card => card.id)).toEqual(["card-a", "card-b", "card-c"]);
        expect(parsed.package.cards.every(card => card.extraAttrs?.[LV_SOURCE_BLOCK_ATTR] === "blk-src-1")).toBe(true);
    });

    it("V1/无 cardID 时行为不变：id 仍为 blockID 且不写内部记账属性", async () => {
        const readPage = vi.fn().mockResolvedValue({
            blocks: [{ id: "b1" }, { id: "b2" }],
            total: 2,
            pageCount: 1,
        });
        const query = makeQuery([
            { id: "b1", markdown: "Q1\n\nA1" },
            { id: "b2", markdown: "```ts\nconst a = 1;\n```" },
        ]);
        const { cards } = await exportLvCardsDeckPackage({ id: "deck-v1", name: "V1" }, readPage, query);
        expect(cards.map(card => card.id)).toEqual(["b1", "b2"]);
        expect(cards[0].extraAttrs).toBeUndefined();
        expect(cards[1].extraAttrs).toBeUndefined();
    });

    it("deckCardRowsFromRiffBlocks：同源多卡按 cardID 成行、源块与卡源类型来自 riffCard", () => {
        const rows = deckCardRowsFromRiffBlocks([
            { id: "blk-1", riffCard: { cardID: "card-1", sourceID: "blk-1", sourceType: "block" } },
            { id: "blk-1", riffCard: { cardID: "card-2", sourceID: "blk-1", sourceType: "block" } },
            { id: "blk-2" },
        ]);
        expect(rows).toEqual([
            { id: "card-1", blockID: "blk-1", sourceType: "block" },
            { id: "card-2", blockID: "blk-1", sourceType: "block" },
            { id: "blk-2", blockID: "blk-2" },
        ]);
    });
});

describe("WO-06 全 custom-* 属性往返", () => {
    it("导出的 extraAttrs 覆盖源 ial 的全部 custom-* 键，direct 问答仍产出 question/answer", async () => {
        const ial = [
            '{: id="blk-attr" custom-lv-card-type="qa" custom-lv-attr-subtype="direct"',
            ' custom-lv-answer="稳定性是记忆保留率下降 10% 所需时间"',
            ' custom-lv-question="什么是 FSRS 稳定性？"',
            ' custom-lv-occlusion-mode="2.0" custom-lv-multi-select="true" custom-lv-ladder="3"',
            ' custom-exam-card-qid="exam-9" custom-riff-flag="2" custom-card-tags="记忆" }',
        ].join("\n");
        const readPage = vi.fn().mockResolvedValue({
            blocks: [{ id: "blk-attr" }], total: 1, pageCount: 1,
        });
        const query = makeQuery([{
            id: "blk-attr",
            markdown: "什么是 FSRS 稳定性？",
            memo: "记忆保留 90% 天数",
            ial,
        }]);

        const { cards } = await exportLvCardsDeckPackage({ id: "deck-attr", name: "属性往返" }, readPage, query);
        expect(cards).toHaveLength(1);
        const card = cards[0];
        expect(card.question).toBe("什么是 FSRS 稳定性？");
        expect(card.answer).toBe("稳定性是记忆保留率下降 10% 所需时间");
        const sourceKeys = [...ial.matchAll(/([a-zA-Z0-9_-]+)=(?:"[^"]*"|'[^']*')/g)]
            .map(match => match[1])
            .filter(key => key.startsWith("custom-"));
        expect(sourceKeys.length).toBeGreaterThanOrEqual(9);
        for (const key of sourceKeys) {
            expect(card.extraAttrs).toHaveProperty([key]);
        }
        expect(card.extraAttrs?.["custom-lv-question"]).toBe("什么是 FSRS 稳定性？");
        expect(card.extraAttrs?.["custom-riff-flag"]).toBe("2");
        expect(card.extraAttrs?.["custom-exam-card-qid"]).toBe("exam-9");
    });

    it("非 direct 属性卡也保留 custom-* 属性且不强行改判卡型", async () => {
        const readPage = vi.fn().mockResolvedValue({ blocks: [{ id: "blk-c" }], total: 1, pageCount: 1 });
        const query = makeQuery([{
            id: "blk-c",
            markdown: "==光合作用== 发生在叶绿体。",
            ial: '{: custom-lv-question="光合作用在哪发生？" custom-lv-occlusion="mask" }',
        }]);
        const { cards } = await exportLvCardsDeckPackage({ id: "deck-c", name: "属性" }, readPage, query);
        expect(cards[0].kind).toBe("cloze");
        expect(cards[0].question).toBeUndefined();
        expect(cards[0].answer).toBeUndefined();
        expect(cards[0].extraAttrs).toEqual({
            "custom-lv-question": "光合作用在哪发生？",
            "custom-lv-occlusion": "mask",
        });
    });

    it("旧 readCardsForExport 仍按 blockID 成卡并携带全部 custom-* 属性", async () => {
        const query = makeQuery([{
            id: "blk-old",
            markdown: "旧卡正文",
            ial: '{: custom-lv-card-type="cloze" custom-lv-occlusion-mode="1.0" }',
        }]);
        const cards = await readCardsForExport(["blk-old"], query);
        expect(cards).toHaveLength(1);
        expect(cards[0].id).toBe("blk-old");
        expect(cards[0].extraAttrs?.["custom-lv-occlusion-mode"]).toBe("1.0");
        expect(cards[0].extraAttrs?.[LV_SOURCE_BLOCK_ATTR]).toBeUndefined();
    });
});

describe("WO-06 空源正文跳过", () => {
    it("空 markdown 卡被跳过且 skipped===1，不再抛 incomplete-deck", async () => {
        const readPage = vi.fn().mockResolvedValue(rowPage([
            { id: "card-empty", blockID: "blk-media" },
            { id: "card-ok", blockID: "blk-text" },
        ], 2, 1));
        const query = makeQuery([
            { id: "blk-media", markdown: "   \n" },
            { id: "blk-text", markdown: "Q\n\nA" },
        ]);

        const { cards, skipped } = await exportLvCardsDeckPackage({ id: "deck-mixed", name: "空源" }, readPage, query);
        expect(skipped).toBe(1);
        expect(cards).toHaveLength(1);
        expect(cards[0].id).toBe("card-ok");
    });

    it("readCardsForExportRows 不因空正文抛错，而旧 readCardsForExport 语义保持不变", async () => {
        const query = makeQuery([{ id: "blk-empty", markdown: "  " }]);
        await expect(readCardsForExport(["blk-empty"], query)).rejects.toMatchObject(incompleteDeck);

        const rows = await readCardsForExportRows([{ id: "card-x", blockID: "blk-empty" }], query);
        expect(rows.cards).toEqual([]);
        expect(rows.skipped).toBe(1);
    });

    it("全部源块正文为空时按空卡组处理（empty-deck），不产出空分享包", async () => {
        const readPage = vi.fn().mockResolvedValue(rowPage([{ id: "card-empty", blockID: "blk-empty" }], 1, 1));
        const query = makeQuery([{ id: "blk-empty", markdown: "" }]);
        await expect(exportLvCardsDeckPackage({ id: "deck-empty", name: "空" }, readPage, query))
            .rejects.toMatchObject({ name: "LvCardsExportError", code: "empty-deck" });
    });
});

describe("WO-06 行式分页一致性", () => {
    it("total 漂移抛 incomplete-deck", async () => {
        const readPage = vi.fn()
            .mockResolvedValueOnce(rowPage([{ id: "c1", blockID: "b1" }], 2, 2))
            .mockResolvedValueOnce(rowPage([{ id: "c2", blockID: "b2" }], 3, 2));
        await expect(readDeckCardsForExport("deck", readPage, 1)).rejects.toMatchObject(incompleteDeck);
    });

    it("pageCount 漂移抛 incomplete-deck", async () => {
        const readPage = vi.fn()
            .mockResolvedValueOnce(rowPage([{ id: "c1", blockID: "b1" }], 2, 2))
            .mockResolvedValueOnce(rowPage([{ id: "c2", blockID: "b2" }], 2, 3));
        await expect(readDeckCardsForExport("deck", readPage, 1)).rejects.toMatchObject(incompleteDeck);
    });

    it("页内重复行 id 抛 incomplete-deck（同源多卡同 cardID 不可能合法）", async () => {
        const readPage = vi.fn().mockResolvedValue(rowPage([
            { id: "card-x", blockID: "b1" },
            { id: "card-x", blockID: "b1" },
        ], 2, 1));
        await expect(readDeckCardsForExport("deck", readPage, 500)).rejects.toMatchObject(incompleteDeck);
    });

    it("块式旧分页的 total 不一致仍抛 incomplete-deck，行式允许 rows ≤ total（按卡计数、按源去重）", async () => {
        const legacyPage = vi.fn().mockResolvedValue({ blocks: [{ id: "b1" }], total: 2, pageCount: 1 });
        await expect(readDeckCardsForExport("deck", legacyPage, 500)).rejects.toMatchObject(incompleteDeck);

        const rowPageFn = vi.fn().mockResolvedValue(rowPage([{ id: "card-a", blockID: "b1" }], 3, 1));
        await expect(readDeckCardsForExport("deck", rowPageFn, 500)).resolves.toEqual([
            { id: "card-a", blockID: "b1" },
        ]);
    });

    it("空行 id 或缺源块 blockID 抛 incomplete-deck", async () => {
        for (const rows of [[{ id: " ", blockID: "b1" }], [{ id: "card-a", blockID: "" }]]) {
            const readPage = vi.fn().mockResolvedValue({ rows, total: 1, pageCount: 1 });
            await expect(readDeckCardsForExport("deck", readPage, 500)).rejects.toMatchObject(incompleteDeck);
        }
    });

    it("旧 readDeckIDsForExport 的重复 ID 抛错语义未变", async () => {
        const readPage = vi.fn()
            .mockResolvedValueOnce({ blocks: [{ id: "dup" }], total: 2, pageCount: 2 })
            .mockResolvedValueOnce({ blocks: [{ id: "dup" }], total: 2, pageCount: 2 });
        await expect(readDeckIDsForExport("deck", readPage, 1)).rejects.toMatchObject(incompleteDeck);
        expect(readPage).toHaveBeenCalledTimes(2);
    });

    it("SQL 回读行缺失仍抛 incomplete-deck（query-failed 之外的数据完整性守门）", async () => {
        const readPage = vi.fn().mockResolvedValue(rowPage([
            { id: "card-a", blockID: "b1" },
            { id: "card-b", blockID: "b2" },
        ], 2, 1));
        const query = vi.fn().mockResolvedValue([{ id: "b1", markdown: "Q\n\nA" }]);
        await expect(readDeckCardsForExport("deck", readPage, 500)).resolves.toHaveLength(2);
        await expect(exportLvCardsDeckPackage({ id: "deck", name: "缺失" }, readPage, query))
            .rejects.toMatchObject(incompleteDeck);
    });
});

describe("WO-06 导入侧元数据与同源多卡降级", () => {
    it("applyPackageCardMetadata 禁止把内部记账键写回用户块", async () => {
        const card: LvPackageCard = {
            id: "card-a",
            markdown: "Q\n\nA",
            kind: "qa",
            memo: "便签",
            extraAttrs: {
                [LV_SOURCE_BLOCK_ATTR]: "blk-src-1",
                [LV_SOURCE_TYPE_ATTR]: "block",
                "custom-lv-answer": "A",
                "custom-exam-card-qid": "exam-1",
            },
        };
        const recorded: Record<string, Record<string, string>> = {};
        const setAttrs = vi.fn().mockImplementation(async (id: string, attrs: Record<string, string>) => {
            recorded[id] = attrs;
        });

        const applied = await applyPackageCardMetadata([card], ["new-block-1"], setAttrs);
        expect(applied).toBe(1);
        expect(recorded["new-block-1"]).toEqual({
            memo: "便签",
            "custom-lv-answer": "A",
            "custom-exam-card-qid": "exam-1",
        });
        expect(recorded["new-block-1"]).not.toHaveProperty(LV_SOURCE_BLOCK_ATTR);
        expect(recorded["new-block-1"]).not.toHaveProperty(LV_SOURCE_TYPE_ATTR);
    });

    it("pairLvCardsRowsByCardMeta：同源多卡按 1 张导入并报告合并数", () => {
        const cards: LvPackageCard[] = [
            { id: "card-a", markdown: "同源正文 ==答案==", kind: "cloze", extraAttrs: { [LV_SOURCE_BLOCK_ATTR]: "blk-src" } },
            { id: "card-b", markdown: "同源正文 ==答案==", kind: "cloze", extraAttrs: { [LV_SOURCE_BLOCK_ATTR]: "blk-src" } },
            { id: "card-c", markdown: "同源正文 ==答案==", kind: "cloze", extraAttrs: { [LV_SOURCE_BLOCK_ATTR]: "blk-src" } },
        ];
        const rows = [{ id: "new-block", markdown: "同源正文 ==答案==", root_id: "root", parent_id: "root", type: "p" }];

        const paired = pairLvCardsRowsByCardMeta(cards, rows, "root");
        expect(paired.blockIDs).toEqual(["new-block"]);
        expect(paired.cards).toHaveLength(1);
        expect(paired.cards[0].id).toBe("card-a");
        expect(paired.mergedCount).toBe(2);

        // 旧函数语义保持不变：同源同正文仍判定 block-mismatch
        expect(() => pairLvCardsBlocks(cards, rows, "root"))
            .toThrowError(expect.objectContaining({ name: "LvCardsImportError", code: "block-mismatch" }));
    });

    it("pairLvCardsRowsByCardMeta：优先按 cardID / sourceBlockID 配对，指纹兜底", () => {
        const cards: LvPackageCard[] = [
            { id: "card-1", markdown: "正文一", kind: "qa" },
            { id: "card-2", markdown: "正文二", kind: "qa" },
            { id: "card-3", markdown: "正文三", kind: "qa", extraAttrs: { [LV_SOURCE_BLOCK_ATTR]: "src-3" } },
        ];
        const rows = [
            { id: "block-3", markdown: "完全不同的正文", root_id: "r", parent_id: "r", type: "p", sourceBlockID: "src-3" },
            { id: "block-2", markdown: "正文二", root_id: "r", parent_id: "r", type: "p", cardID: "card-2" },
            { id: "block-1", markdown: "正文一", root_id: "r", parent_id: "r", type: "p" },
        ];
        const paired = pairLvCardsRowsByCardMeta(cards, rows, "r");
        expect(paired.blockIDs).toEqual(["block-1", "block-2", "block-3"]);
        expect(paired.mergedCount).toBe(0);
    });

    it("pairLvCardsRowsByCardMeta：行数不匹配或身份不一致仍抛 block-mismatch", () => {
        const cards: LvPackageCard[] = [{ id: "card-1", markdown: "正文一", kind: "qa" }];
        const rows = [
            { id: "block-1", markdown: "正文一", root_id: "r", parent_id: "r", type: "p" },
            { id: "block-2", markdown: "正文二", root_id: "r", parent_id: "r", type: "p" },
        ];
        expect(() => pairLvCardsRowsByCardMeta(cards, rows, "r"))
            .toThrowError(expect.objectContaining({ name: "LvCardsImportError", code: "block-mismatch" }));
        expect(() => pairLvCardsRowsByCardMeta(cards, [{ id: "b", markdown: "正文一", root_id: "other" }], "r"))
            .toThrowError(expect.objectContaining({ name: "LvCardsImportError", code: "block-mismatch" }));
    });
});
