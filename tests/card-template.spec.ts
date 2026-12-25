import { describe, expect, it } from "vitest";
import {
    MAX_CHOICE_OPTIONS,
    MIN_CHOICE_OPTIONS,
    cleanStructuredExamOptions,
    isStructuredExamType,
    prepareStructuredExamCard,
} from "../src/core/structured-exam-card";
import { buildCardTemplateDraft, cleanFormulaCloze } from "../src/core/card-template";
import { findCandidateDuplicates } from "../src/core/card-duplicate-check";

function expectFailure(result: ReturnType<typeof buildCardTemplateDraft>, code: string) {
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
}

describe("结构化考试卡（前端纯 core 抽取）", () => {
    it("单选规范化：Answer: B / 小写 / 括号 / 选B 归一，选项去前缀，补题干后选项行", () => {
        for (const raw of ["b", "B", "Answer: B", "答案：B", "选B", "（B）", '"B"']) {
            const prepared = prepareStructuredExamCard({
                front: "测试题干",
                examType: "single",
                options: ["A. 甲", "B、乙", "C：丙"],
                answerKeys: raw,
            });
            expect(prepared.structured).toBe(true);
            expect(prepared.extraAttrs).toMatchObject({ "custom-exam-type": "single", "custom-exam-answer": "B" });
            expect(prepared.content).toBe("测试题干\nA. 甲\nB. 乙\nC. 丙");
            expect(prepared.normalized).toMatchObject({ examType: "single", options: ["甲", "乙", "丙"], answer: "B" });
        }
        const alreadyHasOptions = prepareStructuredExamCard({
            front: "测试题干\nA. 甲\nB. 乙",
            examType: "single",
            options: ["甲", "乙"],
            answerKeys: "A",
        });
        expect(alreadyHasOptions.content).toBe("测试题干\nA. 甲\nB. 乙");
    });

    it("选项边界严格 2–10：1 个/11 个拒绝，2 个/10 个通过", () => {
        expect(MIN_CHOICE_OPTIONS).toBe(2);
        expect(MAX_CHOICE_OPTIONS).toBe(10);
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲"], answerKeys: "A" }).error).toBe("choice-options-required");
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲", " "], answerKeys: "A" }).error).toBe("choice-options-required");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: Array.from({ length: 11 }, (_, i) => `选项${i}`), answerKeys: "A,B" }).error).toBe("choice-options-too-many");
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲", "乙"], answerKeys: "A" }).structured).toBe(true);
        const ten = prepareStructuredExamCard({
            front: "十选项",
            examType: "single",
            options: Array.from({ length: 10 }, (_, i) => `选项${i}`),
            answerKeys: "J",
        });
        expect(ten.structured).toBe(true);
        expect(ten.extraAttrs["custom-exam-answer"]).toBe("J");
        expect(cleanStructuredExamOptions([" A. x ", "B、y", "", "C：z"])).toEqual(["x", "y", "z"]);
    });

    it("单选/多选答案边界：单选多键/重复键/越界拒绝；多选排序去重且至少 2 个正确项", () => {
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲", "乙"], answerKeys: "AB" }).error).toBe("single-choice-needs-one-key");
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲", "乙"], answerKeys: "AA" }).error).toBe("invalid-choice-answer");
        expect(prepareStructuredExamCard({ front: "题", examType: "single", options: ["甲", "乙"], answerKeys: "C" }).error).toBe("answer-key-out-of-range");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: ["甲", "乙", "丙"], answerKeys: "c, a, a" }).extraAttrs["custom-exam-answer"]).toBe("AC");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: ["甲", "乙", "丙"], answerKeys: "C" }).error).toBe("multiple-choice-needs-two-keys");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: ["甲", "乙", "丙"], answerKeys: "A,A" }).error).toBe("multiple-choice-needs-two-keys");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: ["甲", "乙"], answerKeys: "A,C" }).error).toBe("answer-key-out-of-range");
        expect(prepareStructuredExamCard({ front: "题", examType: "multiple", options: ["甲", "乙", "丙"], answerKeys: "A,B,D" }).error).toBe("answer-key-out-of-range");
    });

    it("判断/填空/缺题干规范化", () => {
        for (const [raw, expected] of [["true", "对"], [true, "对"], ["√", "对"], ["yes", "对"], ["1", "对"], ["false", "错"], [false, "错"], ["×", "错"], ["no", "错"], ["错", "错"]] as const) {
            const prepared = prepareStructuredExamCard({ front: "判断题", examType: "judge", judgeAnswer: raw as any });
            expect(prepared.structured).toBe(true);
            expect(prepared.extraAttrs["custom-exam-answer"]).toBe(expected);
        }
        expect(prepareStructuredExamCard({ front: "判断题", examType: "judge", judgeAnswer: "maybe" }).error).toBe("invalid-judge-answer");
        expect(prepareStructuredExamCard({ front: "判断题", examType: "judge" }).error).toBe("missing-answer");
        const fill = prepareStructuredExamCard({ front: "填空", examType: "fill", answerKeys: "  80;;100  ", analysis: "解析\n换行" });
        expect(fill.extraAttrs).toMatchObject({ "custom-exam-type": "fill", "custom-exam-answer": "80;;100", "custom-exam-analysis": "解析 换行" });
        expect(prepareStructuredExamCard({ front: "填空", examType: "fill", answerKeys: "   " }).error).toBe("missing-answer");
        expect(prepareStructuredExamCard({ front: "  ", examType: "single", options: ["甲", "乙"], answerKeys: "A" }).error).toBe("missing-stem");
        expect(isStructuredExamType(" SINGLE ")).toBe(true);
        expect(isStructuredExamType("essay")).toBe(false);
        expect(prepareStructuredExamCard({ front: "问答", examType: "qa" })).toMatchObject({ structured: false, content: "问答", extraAttrs: {} });
    });
});

describe("create_card 模板草稿（与快速制卡同口径）", () => {
    it("auto：保留现有 Markdown 规则并先过入组门禁", () => {
        const ok = buildCardTemplateDraft({ content: "弗洛伊德是什么？:: 精神分析学派创始人" });
        expect(ok.ok).toBe(true);
        expect(ok.draft).toMatchObject({ template: "auto", kind: "single", blocks: [{ markdown: "弗洛伊德是什么？:: 精神分析学派创始人", attrs: {} }] });

        expectFailure(buildCardTemplateDraft({ content: "只有问题没有答案" }), "invalid_card");
        expectFailure(buildCardTemplateDraft({ content: "" }), "missing_content");
        expectFailure(buildCardTemplateDraft({ content: "q ==a==", back: "a" }), "invalid_arguments");
        const inferredChoice = buildCardTemplateDraft({ content: "题干", examType: "single", options: ["甲", "乙"], answerKeys: "A" });
        expect(inferredChoice.ok).toBe(true);
        expect(inferredChoice.draft!.template).toBe("choice");
    });

    it("qa：validateQaDraft 拦截空题/空答/保留标记，序列化为属性问答（标题+背面正文）", () => {
        const ok = buildCardTemplateDraft({ template: "qa", content: "问题甲", back: "答案甲" });
        expect(ok.ok).toBe(true);
        expect(ok.draft!.blocks[0]).toMatchObject({
            markdown: "答案甲",
            attrs: { "custom-riff-title": "问题甲", "custom-lv-card-type": "qa" },
        });
        expectFailure(buildCardTemplateDraft({ template: "qa", content: "", back: "答案" }), "missing_content");
        expectFailure(buildCardTemplateDraft({ template: "qa", content: "问题", back: "  " }), "missing_answer");
        expectFailure(buildCardTemplateDraft({ template: "qa", content: "问题 ==挖空==", back: "答案" }), "reserved_markup");
        expectFailure(buildCardTemplateDraft({ template: "qa", content: "问题", back: "答案 ==" }), "reserved_markup");
    });

    it("cloze：____ 替换为 ==答案==，已有 == 时保留并附提示；无标记拒绝", () => {
        const filled = buildCardTemplateDraft({ template: "cloze", content: "细胞有氧呼吸场所是____。", back: "线粒体" });
        expect(filled.ok).toBe(true);
        expect(filled.draft!.blocks[0].markdown).toBe("细胞有氧呼吸场所是==线粒体==。");

        const already = buildCardTemplateDraft({ template: "cloze", content: "细胞有氧呼吸场所是==线粒体==。", back: "补充说明" });
        expect(already.ok).toBe(true);
        expect(already.draft!.blocks[0].markdown).toContain("==线粒体==");
        expect(already.draft!.blocks[0].markdown).toContain("> 💡 补充说明");

        const invalid = buildCardTemplateDraft({ template: "cloze", content: "细胞有氧呼吸场所是==线粒体==" });
        expect(invalid.ok).toBe(true);
        expectFailure(buildCardTemplateDraft({ template: "cloze", content: "没有空位", back: "答案" }), "missing_cloze_marker");
        expectFailure(buildCardTemplateDraft({ template: "cloze", content: "空位____", back: "" }), "missing_answer");
    });

    it("formula / superblock / sequence 按前端模板序列化", () => {
        expect(cleanFormulaCloze("E = mc^2")).toBe("$E = mc^2$");
        expect(cleanFormulaCloze("$$E = mc^2$$")).toBe("$E = mc^2$");
        const formula = buildCardTemplateDraft({ template: "formula", content: "质能方程是什么？", back: "E = mc^2" });
        expect(formula.ok).toBe(true);
        expect(formula.draft!.blocks[0].markdown).toBe("质能方程是什么？\n==$E = mc^2$==");

        const superblock = buildCardTemplateDraft({ template: "superblock", content: "细胞呼吸阶段？", back: "糖酵解\n\n柠檬酸循环" });
        expect(superblock.ok).toBe(true);
        expect(superblock.draft!.blocks[0].markdown).toBe("{{{col\n细胞呼吸阶段？\n\n糖酵解\n\n柠檬酸循环\n}}}");
        expectFailure(buildCardTemplateDraft({ template: "superblock", content: "q {{{ bad", back: "a" }), "invalid_card");

        const sequence = buildCardTemplateDraft({ template: "sequence", content: "敏捷价值观", back: "个体和互动\n- 工作的软件\n\n响应变化" });
        expect(sequence.ok).toBe(true);
        expect(sequence.draft!.blocks[0].markdown).toBe("* 个体和互动\n* 工作的软件\n* 响应变化");
        expect(sequence.draft!.blocks[0].attrs).toEqual({ "custom-lv-card-type": "sequence", "custom-riff-title": "敏捷价值观" });
        expectFailure(buildCardTemplateDraft({ template: "sequence", content: "标题", back: "\n  \n" }), "missing_answer");
    });

    it("attr-qa：direct/recite/dual 三子型属性与正文对齐前端", () => {
        const direct = buildCardTemplateDraft({ template: "attr-qa", attrSubtype: "direct", content: "题干正文", back: "答案属性" });
        expect(direct.ok).toBe(true);
        expect(direct.draft!.blocks[0]).toMatchObject({
            markdown: "题干正文",
            attrs: { "custom-lv-answer": "答案属性", "custom-lv-card-type": "qa", "custom-lv-attr-subtype": "direct" },
        });
        const recite = buildCardTemplateDraft({ template: "attr-qa", attrSubtype: "recite", content: "背诵标题", back: "完整正文", hint: "提示一\n提示二" });
        expect(recite.ok).toBe(true);
        expect(recite.draft!.blocks[0]).toMatchObject({
            markdown: "完整正文",
            attrs: {
                "custom-riff-title": "背诵标题",
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "recite",
                "custom-lv-hint": "提示一 提示二",
            },
        });
        const dual = buildCardTemplateDraft({ template: "attr-qa", attrSubtype: "dual", content: "术语", back: "释义" });
        expect(dual.ok).toBe(true);
        expect(dual.draft!.blocks[0]).toMatchObject({
            markdown: "释义",
            attrs: {
                "custom-riff-title": "术语",
                "custom-lv-answer": "释义",
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "dual",
                "custom-lv-bidi": "true",
            },
        });
        expectFailure(buildCardTemplateDraft({ template: "attr-qa", attrSubtype: "bogus", content: "q", back: "a" }), "invalid_arguments");
    });

    it("choice：examType 统一走结构化校验并输出 custom-exam-* 属性", () => {
        const single = buildCardTemplateDraft({
            template: "choice",
            examType: "single",
            content: "地球绕太阳一周约多久？",
            options: ["A. 1 天", "B. 365 天", "C. 10 年"],
            answerKeys: "答案：b",
            analysis: "公转周期",
        });
        expect(single.ok).toBe(true);
        expect(single.draft).toMatchObject({ template: "choice", examType: "single", normalized: { answer: "B" } });
        expect(single.draft!.blocks[0].markdown).toContain("A. 1 天\nB. 365 天\nC. 10 年");
        expect(single.draft!.blocks[0].attrs).toEqual({
            "custom-exam-type": "single",
            "custom-exam-answer": "B",
            "custom-exam-analysis": "公转周期",
        });
        const inferred = buildCardTemplateDraft({ examType: "judge", content: "地球是圆的", judgeAnswer: "√" });
        expect(inferred.ok).toBe(true);
        expect(inferred.draft!.template).toBe("choice");
        expect(inferred.draft!.blocks[0].attrs).toEqual({ "custom-exam-type": "judge", "custom-exam-answer": "对" });
        expect(buildCardTemplateDraft({ examType: "fill", content: "1+1=____", answerKeys: "2" }).ok).toBe(true);
        expect(buildCardTemplateDraft({ examType: "fill", content: "题干", answerKeys: "2", options: [] }).ok).toBe(true);
        expectFailure(buildCardTemplateDraft({ examType: "judge", content: "判断", judgeAnswer: true, options: ["甲"] }), "options_not_allowed");
        expectFailure(buildCardTemplateDraft({ template: "choice", content: "题干" }), "exam_type_required");
        expectFailure(buildCardTemplateDraft({ template: "qa", content: "题干", back: "答案", examType: "single" }), "exam_type_template_mismatch");
        expectFailure(buildCardTemplateDraft({ template: "nope", content: "题干" }), "invalid_arguments");
        expectFailure(buildCardTemplateDraft({ examType: "essay", content: "题干" }), "invalid_arguments");
        expectFailure(buildCardTemplateDraft({ examType: "single", content: "题干", options: ["仅一个"], answerKeys: "A" }), "choice_options_required");
        expectFailure(buildCardTemplateDraft({ examType: "multiple", content: "题干", options: ["甲", "乙"], answerKeys: "A" }), "multiple_choice_needs_two_keys");
    });

    it("dual：生成正反两张独立卡（属性/结构/隔离校验）", () => {
        const parsed = buildCardTemplateDraft({ template: "dual", content: "HTTP ::: 超文本传输协议" });
        expect(parsed.ok).toBe(true);
        expect(parsed.draft!.kind).toBe("dual");
        expect(parsed.draft!.blocks).toHaveLength(2);
        expect(parsed.draft!.blocks[0]).toMatchObject({
            markdown: "HTTP ==超文本传输协议==",
            attrs: { "custom-lv-dual-card": "true", "custom-lv-dual-direction": "forward", "custom-lv-dual-variant": "lv-dual:forward" },
        });
        expect(parsed.draft!.blocks[1]).toMatchObject({
            markdown: "超文本传输协议 ==HTTP==",
            attrs: { "custom-lv-dual-card": "true", "custom-lv-dual-direction": "reverse", "custom-lv-dual-variant": "lv-dual:reverse" },
        });
        const sides = buildCardTemplateDraft({ template: "dual", content: "正面甲", back: "背面乙" });
        expect(sides.ok).toBe(true);
        expect(sides.draft!.blocks.map((b) => b.preview)).toEqual(["正面甲 → 背面乙", "背面乙 → 正面甲"]);
        const doubleQ = buildCardTemplateDraft({ template: "dual", content: "正面甲\n??\n背面乙" });
        expect(doubleQ.ok).toBe(true);
        expect(doubleQ.draft!.blocks).toHaveLength(2);
        expectFailure(buildCardTemplateDraft({ template: "dual", content: "相同内容 ::: 相同内容" }), "invalid_dual_card");
        expectFailure(buildCardTemplateDraft({ template: "dual", content: "# 标题 ::: 答案" }), "invalid_dual_card");
    });
});

describe("候选卡重复/近似重复检查（复用维护队列口径）", () => {
    it("识别归一化全文重复与题面近似重复，不误报无关卡", () => {
        const existing = [
            { cardID: "card-1", blockID: "blk-1", markdown: "弗洛伊德提出的精神分析学派核心观点是什么？:: 潜意识与人格结构理论" },
            { cardID: "card-2", blockID: "blk-2", markdown: "牛顿第一定律的内容是什么？:: 惯性定律" },
        ];
        const exact = findCandidateDuplicates("弗洛伊德提出的精神分析学派核心观点是什么？ :: 潜意识与人格结构理论！", existing);
        expect(exact.exact).toHaveLength(1);
        expect(exact.exact[0]).toMatchObject({ cardID: "card-1", method: "exact", similarity: 1 });
        expect(exact.near).toHaveLength(0);

        const near = findCandidateDuplicates("弗洛伊德提出的精神分析学派核心观点是什么？:: 潜意识、人格结构与心理防御理论", existing);
        expect(near.exact).toHaveLength(0);
        expect(near.near.some((item) => item.cardID === "card-1" && (item.method === "containment" || item.method === "ngram"))).toBe(true);

        const distinct = findCandidateDuplicates("熵增原理适用于什么系统？:: 孤立系统", existing);
        expect(distinct.exact).toEqual([]);
        expect(distinct.near).toEqual([]);
    });
});
