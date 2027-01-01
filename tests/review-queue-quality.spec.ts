import { describe, expect, it } from "vitest";
import {
    partitionReviewCardsByQuality,
    filterReviewQueueByQuality,
    type ReviewQualityCard,
    type ReviewQualityRow,
} from "@/core/review-queue-quality";

describe("review-queue-quality 出题队列卡片质量过滤", () => {
    const cards: ReviewQualityCard[] = [
        { cardID: "c1", blockID: "b1" },
        { cardID: "c2", blockID: "b2" },
        { cardID: "c3", blockID: "b3" }, // missing from DB
    ];

    const rows: ReviewQualityRow[] = [
        { id: "b1", markdown: "这是合法内容 ==答案==" },
        { id: "b2", markdown: "" }, // 空白块
    ];

    it("partitionReviewCardsByQuality 准确隔离丢失块与空内容块", () => {
        const res = partitionReviewCardsByQuality(cards, rows);
        expect(res.valid.map(c => c.cardID)).toEqual(["c1"]);
        expect(res.invalid.length).toBe(2);
        expect(res.invalid.map(i => i.cardID)).toEqual(["c2", "c3"]);
    });

    it("filterReviewQueueByQuality 异步完成块查询与遮挡校验分区", async () => {
        const queryBlocks = async (sql: string) => {
            return [
                { id: "b1", markdown: "这是合法内容 ==答案==" },
                { id: "b2", markdown: "这是图片缺失答案 ![](image.png)" },
            ];
        };

        const getBlockAttrs = async (id: string) => {
            if (id === "b2") {
                return { "lv-occlusion": JSON.stringify({ v: 1, rects: [{ x: 0, y: 0, w: 1, h: 1 }] }) };
            }
            return {};
        };

        const parseOccl = (attrs: Record<string, string>) => {
            if (attrs["lv-occlusion"]) return { rects: [1] };
            return null;
        };

        const res = await filterReviewQueueByQuality(cards, queryBlocks, getBlockAttrs, parseOccl);
        // c1 (cloze) 和 c2 (valid occlusion) 都通过，c3 (missing block) 被隔离
        expect(res.valid.map(c => c.cardID)).toEqual(["c1", "c2"]);
        expect(res.invalid.map(i => i.cardID)).toEqual(["c3"]);
    });

    it("空卡片队列直接返回空结果", async () => {
        const res = await filterReviewQueueByQuality([], async () => [], async () => ({}), () => null);
        expect(res.valid).toEqual([]);
        expect(res.invalid).toEqual([]);
    });

    it("已解散归档（custom-lv-dismissed=true）的卡片自动从复习队列过滤且不计入结构坏卡", async () => {
        const cardsWithDismissed: ReviewQualityCard[] = [
            { cardID: "c1", blockID: "b1" },
            { cardID: "c2", blockID: "b2" },
        ];
        const queryBlocks = async () => [
            { id: "b1", markdown: "正常卡片 ==答案==", ial: '{: id="b1"}' },
            { id: "b2", markdown: "已归档卡片 ==答案==", ial: '{: id="b2" custom-lv-dismissed="true"}' },
        ];
        const res = await filterReviewQueueByQuality(cardsWithDismissed, queryBlocks, async () => ({}), () => null);
        expect(res.valid.map(c => c.cardID)).toEqual(["c1"]);
        expect(res.invalid).toEqual([]);
        expect(res.dismissedBlockIDs).toEqual(["b2"]);
    });

    it("正确放行 IAL 属性中带有 custom-riff-title 的免侵入问答卡与客观题卡", () => {
        const testCards: ReviewQualityCard[] = [
            { cardID: "c-qa", blockID: "b-qa" },
            { cardID: "c-exam", blockID: "b-exam" },
        ];
        const testRows: ReviewQualityRow[] = [
            { id: "b-qa", markdown: "闭包是指有权访问另一个函数作用域变量的函数。", ial: '{: id="b-qa" custom-riff-title="什么是闭包？"}' },
            { id: "b-exam", markdown: "地球绕太阳公转一周大约需要 365 天。", ial: '{: id="b-exam" custom-exam-type="judge" custom-exam-answer="对"}' },
        ];
        const res = partitionReviewCardsByQuality(testCards, testRows);
        expect(res.valid.map(c => c.cardID)).toEqual(["c-qa", "c-exam"]);
        expect(res.invalid).toHaveLength(0);
    });

    it("SiYuan 3.9.0-beta.2 V2 sourceID 为 UUID 且 SQLite blocks 无匹配行时不被误判为结构异常，且 3.8.x Riff 坏卡检测零退化", async () => {
        const mixedCards: ReviewQualityCard[] = [
            {
                cardID: "v2-uuid-card",
                blockID: "550e8400-e29b-41d4-a716-446655440000",
                v2SourceID: "550e8400-e29b-41d4-a716-446655440000",
                isV2Card: true,
            },
            {
                cardID: "v2-anki-card",
                blockID: "anki-uuid-001",
                v2SourceID: "anki-src-001",
                v2SourceType: "anki",
                v2Front: "V2 独立正面",
                v2Back: "V2 独立背面",
                isV2Card: true,
            },
            {
                cardID: "v2-excluded-card",
                blockID: "20261203120000-ex00001",
                v2SourceID: "src-excluded-1",
                v2HasBlockRef: true,
                isV2Card: true,
            },
            { cardID: "riff-missing", blockID: "20261203120000-lost001" },
            { cardID: "riff-empty", blockID: "20261203120000-emp0001" },
        ];

        const queryBlocks = async () => [
            {
                id: "20261203120000-ex00001",
                markdown: "排除 ==块==",
                ial: '{: id="20261203120000-ex00001" data-flashcard-source="false"}',
            },
            {
                id: "20261203120000-emp0001",
                markdown: "",
                ial: '{: id="20261203120000-emp0001"}',
            },
        ];

        const res = await filterReviewQueueByQuality(mixedCards, queryBlocks, async () => ({}), () => null);
        expect(res.valid.map(c => c.cardID)).toEqual(["v2-uuid-card", "v2-anki-card"]);
        expect(res.invalid).toEqual([
            { blockID: "20261203120000-ex00001", cardID: "v2-excluded-card", issue: "excluded-source" },
            { blockID: "20261203120000-lost001", cardID: "riff-missing", issue: "missing-block" },
            { blockID: "20261203120000-emp0001", cardID: "riff-empty", issue: "empty-card" },
        ]);
    });

    it("大卡组按 ≤64 分片查源块并带显式 LIMIT（规避内核默认 64 行截断）", async () => {
        const bigCards: ReviewQualityCard[] = Array.from({ length: 120 }, (_, i) => ({
            cardID: `card-${i}`,
            blockID: `block-${i}`,
        }));
        const sqlCalls: string[] = [];
        const queryBlocks = async (sql: string) => {
            sqlCalls.push(sql);
            return [{ id: "block-0", markdown: "问题 ==答案==", ial: '{: id="block-0"}' }];
        };
        const res = await filterReviewQueueByQuality(bigCards, queryBlocks, async () => ({}), () => null);
        expect(res.invalid.length).toBe(119);
        expect(sqlCalls).toHaveLength(3);
        for (const sql of sqlCalls) {
            const count = sql.match(/IN \(([^)]+)\)/)![1].split(",").length;
            expect(count).toBeLessThanOrEqual(64);
            expect(sql).toContain(`LIMIT ${count}`);
        }
    });
});
