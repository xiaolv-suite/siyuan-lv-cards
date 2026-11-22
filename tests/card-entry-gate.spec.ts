import { describe, expect, it } from "vitest";
import { validateCardEntry, validateCardEntries } from "../src/core/card-entry-gate";
import { partitionReviewCardsByQuality } from "../src/core/review-queue-quality";

describe("card-entry-gate", () => {
    it("accepts cloze cards only when question text or media remains visible", () => {
        expect(validateCardEntries([
            { blockID: "qa", markdown: "What? ==Answer==" },
            { blockID: "image", markdown: "![diagram](diagram.png) ==label==" },
            { blockID: "answer-only", markdown: "==Answer==" },
        ])).toEqual([
            { blockID: "qa", ok: true, kind: "markdown" },
            { blockID: "image", ok: true, kind: "markdown" },
            { blockID: "answer-only", ok: false, issue: "missing-question" },
        ]);
    });

    it("accepts image occlusion only with a visible image and at least one valid rectangle", () => {
        const attrs = { "lv-occlusion": JSON.stringify({ v: 1, rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] }) };
        expect(validateCardEntries([
            { blockID: "valid", markdown: "![diagram](diagram.png)", attrs },
            { blockID: "empty", markdown: "![diagram](diagram.png)", attrs: { "lv-occlusion": JSON.stringify({ v: 1, rects: [] }) } },
            { blockID: "image-hidden-in-answer", markdown: "==![diagram](diagram.png)==", attrs },
        ])).toEqual([
            { blockID: "valid", ok: true, kind: "image-occlusion" },
            { blockID: "empty", ok: false, issue: "missing-answer" },
            { blockID: "image-hidden-in-answer", ok: false, issue: "missing-question" },
        ]);
    });

    it("does not let image occlusion bypass malformed answer markup", () => {
        const attrs = { "lv-occlusion": JSON.stringify({ v: 1, rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] }) };
        expect(validateCardEntries([
            { blockID: "bad-markup", markdown: "![diagram](diagram.png) ==answer=", attrs },
        ])).toEqual([{ blockID: "bad-markup", ok: false, issue: "invalid-markup" }]);
    });

    it("rejects extra equals signs instead of extracting an inner marker", () => {
        expect(validateCardEntries([
            { blockID: "trailing", markdown: "题面 ==答案===" },
            { blockID: "leading", markdown: "题面 ===答案==" },
        ])).toEqual([
            { blockID: "trailing", ok: false, issue: "invalid-markup" },
            { blockID: "leading", ok: false, issue: "invalid-markup" },
        ]);
    });

    it("rejects entity-only, zero-width, punctuation-only, and invalid image placeholders", () => {
        expect(validateCardEntries([
            { blockID: "nbsp", markdown: "&nbsp; ==答案==" },
            { blockID: "zero-width", markdown: "\u200b\u200d ==答案==" },
            { blockID: "question-marks", markdown: "??? ==答案==" },
            { blockID: "fullwidth-marks", markdown: "？？？ ==答案==" },
            { blockID: "dots", markdown: "... ==答案==" },
            { blockID: "dashes", markdown: "—— ==答案==" },
            { blockID: "empty-img-md", markdown: "![]() ==答案==" },
            { blockID: "empty-img-html", markdown: '<img src=""> ==答案==' },
        ])).toEqual([
            { blockID: "nbsp", ok: false, issue: "missing-question" },
            { blockID: "zero-width", ok: false, issue: "missing-question" },
            { blockID: "question-marks", ok: false, issue: "missing-question" },
            { blockID: "fullwidth-marks", ok: false, issue: "missing-question" },
            { blockID: "dots", ok: false, issue: "missing-question" },
            { blockID: "dashes", ok: false, issue: "missing-question" },
            { blockID: "empty-img-md", ok: false, issue: "missing-question" },
            { blockID: "empty-img-html", ok: false, issue: "missing-question" },
        ]);
    });

    it("protects legitimate short terms, formulas, and code in card entry", () => {
        expect(validateCardEntries([
            { blockID: "short-term", markdown: "DNA ==脱氧核糖核酸==" },
            { blockID: "single-number", markdown: "3 ==数字三==" },
            { blockID: "latex-formula", markdown: "$E=mc^2$ ==质能方程==" },
            { blockID: "code-snippet", markdown: "`i++` ==自增运算符==" },
            { blockID: "valid-image", markdown: "![架构](assets/arch.png) ==系统架构==" },
        ])).toEqual([
            { blockID: "short-term", ok: true, kind: "markdown" },
            { blockID: "single-number", ok: true, kind: "markdown" },
            { blockID: "latex-formula", ok: true, kind: "markdown" },
            { blockID: "code-snippet", ok: true, kind: "markdown" },
            { blockID: "valid-image", ok: true, kind: "markdown" },
        ]);
    });

    it("supports legacy cards with block memos or delimited QA syntax", () => {
        expect(validateCardEntries([
            { blockID: "colon", markdown: "TCP 三次握手 :: 确认连接" },
            { blockID: "qa-prefix", markdown: "Q: 什么是闭包？\nA: 访问外部作用域的函数" },
            { blockID: "memo", markdown: "光合作用的产物", attrs: { memo: "葡萄糖和氧气" } },
            { blockID: "superblock", markdown: "{{{row\n什么是突触？\n\n神经元之间传递信息的结构。\n}}}" },
            { blockID: "superblock-single", markdown: "{{{col\n只有正面块\n}}}" },
        ])).toEqual([
            { blockID: "colon", ok: true, kind: "markdown" },
            { blockID: "qa-prefix", ok: true, kind: "markdown" },
            { blockID: "memo", ok: true, kind: "memo-qa" },
            { blockID: "superblock", ok: true, kind: "markdown" },
            { blockID: "superblock-single", ok: false, issue: "missing-answer" },
        ]);
    });

    it("filters invalid legacy cards without changing the original card objects", () => {
        const cards = [{ blockID: "good", cardID: "c1" }, { blockID: "bad", cardID: "c2" }, { blockID: "lost", cardID: "c3" }];
        const result = partitionReviewCardsByQuality(cards, [
            { id: "good", markdown: "Question ==Answer==" },
            { id: "bad", markdown: "plain text without answer" },
        ]);
        expect(result.valid).toEqual([cards[0]]);
        expect(result.invalid).toEqual([
            { blockID: "bad", cardID: "c2", issue: "missing-answer" },
            { blockID: "lost", cardID: "c3", issue: "missing-block" },
        ]);
        expect(cards).toHaveLength(3);
    });

    it("admits plain legacy cards in review when allowLegacyFormat is active", () => {
        const cards = [{ blockID: "good", cardID: "c1" }, { blockID: "legacy", cardID: "c2" }, { blockID: "lost", cardID: "c3" }];
        const result = partitionReviewCardsByQuality(cards, [
            { id: "good", markdown: "Question ==Answer==" },
            { id: "legacy", markdown: "plain concept prompt for free recall" },
        ], new Set(), { allowLegacyFormat: true });
        expect(result.valid).toEqual([cards[0], cards[1]]);
        expect(result.invalid).toEqual([
            { blockID: "lost", cardID: "c3", issue: "missing-block" },
        ]);
    });

    it("decouples QA cards from cloze: admits attribute QA and structured QA with zero cloze == markup", () => {
        expect(validateCardEntries([
            {
                blockID: "attr-qa-riff",
                markdown: "闭包是指有权访问另一个函数作用域变量的函数。",
                attrs: { "custom-riff-title": "什么是闭包？" },
            },
            {
                blockID: "attr-qa-lv",
                markdown: "Deoxyribonucleic acid",
                attrs: { "custom-lv-question": "What is DNA?" },
            },
            {
                blockID: "delimited-bracket",
                markdown: "【问】什么是哈希表？\n【答】哈希表通过散列函数实现 O(1) 极速查找。",
            },
            {
                blockID: "delimited-bold",
                markdown: "**问**：什么是递归算法？\n**答**：函数自身调用自身并设有终止条件。",
            },
            {
                blockID: "pure-text-no-qa",
                markdown: "这是一段普通的笔记正文，没有任何问答标记和属性题干，也没有挖空。",
            },
        ])).toEqual([
            { blockID: "attr-qa-riff", ok: true, kind: "attribute-qa" },
            { blockID: "attr-qa-lv", ok: true, kind: "attribute-qa" },
            { blockID: "delimited-bracket", ok: true, kind: "markdown" },
            { blockID: "delimited-bold", ok: true, kind: "markdown" },
            { blockID: "pure-text-no-qa", ok: false, issue: "missing-answer" },
        ]);
    });

    it("supports exam question cards defined via block attributes without cloze marks", () => {
        const decision = validateCardEntry({
            blockID: "exam-q1",
            markdown: "地球绕太阳公转一周大约需要多长时间？\nA. 1 天\nB. 30 天\nC. 365 天\nD. 10 年",
            attrs: {
                "custom-exam-type": "single",
                "custom-exam-answer": "C",
            },
        });
        expect(decision).toEqual({
            blockID: "exam-q1",
            ok: true,
            kind: "qa",
        });
    });
});
