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

    it("supports all 7 quick-card templates and still rejects blank/missing-answer waste cards", () => {
        expect(validateCardEntries([
            // 1. 问答表达 (qa)
            { blockID: "qc-qa", markdown: "问答表达答案", attrs: { "custom-riff-title": "问答表达", "custom-lv-card-type": "qa" } },
            // 2. 属性问答 (attr-qa)
            { blockID: "qc-attr-qa", markdown: "O(1) 查找复杂度", attrs: { "custom-riff-title": "哈希表核心优势？", "custom-lv-card-type": "qa" } },
            // 3. 挖空表达 (cloze)
            { blockID: "qc-cloze", markdown: "细胞进行有氧呼吸的主要场所是==线粒体==。" },
            // 4. 阶梯列表 (sequence)
            { blockID: "qc-seq", markdown: "* 个体和互动\n* 工作的软件", attrs: { "custom-lv-card-type": "sequence", "custom-riff-title": "敏捷开发核心价值观" } },
            { blockID: "qc-seq-notitle", markdown: "* 条目一\n* 条目二", attrs: { "custom-lv-card-type": "sequence" } },
            // 5. 超级块表达 (superblock)
            { blockID: "qc-sb", markdown: "{{{col\n细胞呼吸分哪三个阶段？\n\n糖酵解、柠檬酸循环、氧化磷酸化。\n}}}" },
            // 6. 选择题 (choice)
            { blockID: "qc-choice", markdown: "地球公转周期？\nA. 1天\nB. 365天\n==正确答案：B==", attrs: { "custom-exam-type": "single", "custom-exam-answer": "B" } },
            // 7. 公式推导 (formula)
            { blockID: "qc-formula", markdown: "质能方程？\n==$E = mc^2$==" },
            // 废卡必须拦截（含仅有 custom-exam-type=single 但无答案的选择题）
            { blockID: "waste-empty", markdown: "   " },
            { blockID: "waste-no-answer", markdown: "只有一段普通文字没有任何答案标记" },
            { blockID: "waste-bad-cloze", markdown: "未闭合 ==答案" },
            { blockID: "waste-exam-no-answer", markdown: "哪项正确？\nA. 甲\nB. 乙", attrs: { "custom-exam-type": "single" } },
            // 已声明 custom-exam-type 但答案属性缺失：不得回退到 Markdown ==答案== 兜底放行
            { blockID: "exam-md-answer", markdown: "哪项正确？\nA. 甲\nB. 乙\n==正确答案：A==", attrs: { "custom-exam-type": "single" } },
        ])).toEqual([
            { blockID: "qc-qa", ok: true, kind: "attribute-qa" },
            { blockID: "qc-attr-qa", ok: true, kind: "attribute-qa" },
            { blockID: "qc-cloze", ok: true, kind: "markdown" },
            { blockID: "qc-seq", ok: true, kind: "attribute-qa" },
            { blockID: "qc-seq-notitle", ok: true, kind: "qa" },
            { blockID: "qc-sb", ok: true, kind: "markdown" },
            { blockID: "qc-choice", ok: true, kind: "qa" },
            { blockID: "qc-formula", ok: true, kind: "markdown" },
            { blockID: "waste-empty", ok: false, issue: "empty-card" },
            { blockID: "waste-no-answer", ok: false, issue: "missing-answer" },
            { blockID: "waste-bad-cloze", ok: false, issue: "invalid-markup" },
            { blockID: "waste-exam-no-answer", ok: false, issue: "missing-answer" },
            { blockID: "exam-md-answer", ok: false, issue: "missing-answer" },
        ]);
    });

    it("admits all 3 zero-markup attribute Q&A subtypes (direct / recite / dual) and rejects direct without answer", () => {
        expect(validateCardEntries([
            // 1. 直接问答型：正面=块正文题干，背面=custom-lv-answer / custom-card-answer
            {
                blockID: "attr-direct-lv",
                markdown: "什么是数据库事务的 ACID 特性？",
                attrs: { "custom-lv-answer": "原子性、一致性、隔离性、持久性", "custom-lv-attr-subtype": "direct" },
            },
            {
                blockID: "attr-direct-card",
                markdown: "What is idempotency?",
                attrs: { "custom-card-answer": "Repeating the operation produces the same result." },
            },
            // 2. 背诵自测型：正面=标题/关键词提示，背面=完整块正文或要点对照
            {
                blockID: "attr-recite",
                markdown: "1. 收集信息\n2. 整理归纳\n3. 输出验证",
                attrs: { "custom-riff-title": "费曼学习法步骤", "custom-lv-hint": "三步闭环", "custom-lv-attr-subtype": "recite" },
            },
            // 3. 双面对照型：概念/术语 ↔ 释义/例句/译文
            {
                blockID: "attr-dual",
                markdown: "短暂的；转瞬即逝的。例：ephemeral pleasures.",
                attrs: { "custom-riff-title": "ephemeral", "custom-lv-answer": "短暂的；转瞬即逝的", "custom-lv-attr-subtype": "dual", "custom-lv-bidi": "true" },
            },
            // 负例：直接问答型缺少答案属性 / 空白答案属性必须拦截
            {
                blockID: "attr-direct-missing-ans",
                markdown: "只有题干没有答案属性",
                attrs: { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "   " },
            },
            // 负例：畸形 == 标记即使带 custom-lv-answer 也不能绕过 invalid-markup
            {
                blockID: "attr-direct-bad-cloze",
                markdown: "未闭合 ==题干",
                attrs: { "custom-lv-answer": "答案" },
            },
        ])).toEqual([
            { blockID: "attr-direct-lv", ok: true, kind: "attribute-qa" },
            { blockID: "attr-direct-card", ok: true, kind: "attribute-qa" },
            { blockID: "attr-recite", ok: true, kind: "attribute-qa" },
            { blockID: "attr-dual", ok: true, kind: "attribute-qa" },
            { blockID: "attr-direct-missing-ans", ok: false, issue: "missing-answer" },
            { blockID: "attr-direct-bad-cloze", ok: false, issue: "invalid-markup" },
        ]);
    });

    it("guards explicit direct subtype against legacy custom-riff-title fallback and aligns answer priority with review", () => {
        expect(validateCardEntries([
            // 显式 direct + 有效正文题干 + 存量 custom-riff-title + 无答案 -> 必须拦截为 missing-answer
            {
                blockID: "direct-with-legacy-title-no-ans",
                markdown: "有效正文题干",
                attrs: { "custom-lv-attr-subtype": "direct", "custom-riff-title": "存量问题" },
            },
            // 显式 direct 同时带 custom-lv-answer=有效答案 与 custom-riff-answer=??? -> 以 custom-lv-answer 放行
            {
                blockID: "direct-lv-beats-riff-placeholder",
                markdown: "什么是事务隔离？",
                attrs: {
                    "custom-lv-attr-subtype": "direct",
                    "custom-lv-answer": "有效答案",
                    "custom-riff-answer": "???",
                },
            },
            // 显式 direct 仅带 custom-riff-answer=??? -> 仍须拦截
            {
                blockID: "direct-only-punct-riff-ans",
                markdown: "什么是事务隔离？",
                attrs: {
                    "custom-lv-attr-subtype": "direct",
                    "custom-riff-answer": "???",
                },
            },
            // 未标子型存量旧卡：仅有 custom-riff-title 仍向后兼容放行
            {
                blockID: "legacy-unmarked-recite",
                markdown: "存量正文答案",
                attrs: { "custom-riff-title": "存量旧问题" },
            },
        ])).toEqual([
            { blockID: "direct-with-legacy-title-no-ans", ok: false, issue: "missing-answer" },
            { blockID: "direct-lv-beats-riff-placeholder", ok: true, kind: "attribute-qa" },
            { blockID: "direct-only-punct-riff-ans", ok: false, issue: "missing-answer" },
            { blockID: "legacy-unmarked-recite", ok: true, kind: "attribute-qa" },
        ]);
    });
});
