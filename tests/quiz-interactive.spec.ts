import { describe, expect, it } from "vitest";
import {
    extractChoiceOptionsFromText,
    parseInteractiveQuiz,
    parseJudgeAnswer,
    cleanChoiceHtml,
    checkIsAnswer,
    toggleChoiceSelection,
    updateQuizScoreCounters,
    evaluateChoiceQuiz,
    evaluateJudgeQuiz,
    evaluateFillQuiz,
    createInitialEphemeralQuizState,
    shuffleInteractiveOptions,
} from "../src/core/quiz-interactive";

describe("quiz-interactive core parser", () => {
    it("extracts choice options from multiline list items", () => {
        const text = `
【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？
* A. 20%
* B. 25%
* C. 80%
* D. 125%
        `;
        const opts = extractChoiceOptionsFromText(text, "B");
        expect(opts).toHaveLength(4);
        expect(opts[0]).toEqual({ key: "A", text: "20%", isAnswer: false });
        expect(opts[1]).toEqual({ key: "B", text: "25%", isAnswer: true });
        expect(opts[2]).toEqual({ key: "C", text: "80%", isAnswer: false });
        expect(opts[3]).toEqual({ key: "D", text: "125%", isAnswer: false });
    });

    it("extracts choice options with Unicode bullet • prefix", () => {
        const text = `
【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？
• A. 20%
• B. 25%
• C. 80%
        `;
        const opts = extractChoiceOptionsFromText(text, "B");
        expect(opts).toHaveLength(3);
        expect(opts[0]).toEqual({ key: "A", text: "20%", isAnswer: false });
        expect(opts[1]).toEqual({ key: "B", text: "25%", isAnswer: true });
        expect(opts[2]).toEqual({ key: "C", text: "80%", isAnswer: false });
    });

    it("extracts choice options from SiYuan native HTML block DOM", () => {
        const dom = `
<div data-node-id="20261022-test" data-type="NodeSuperBlock">
    <div class="p" data-type="NodeParagraph">【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？</div>
    <div data-type="NodeList" class="list" data-subtype="u">
        <div data-type="NodeListItem" class="li"><div class="protyle-action"><svg></svg></div><div class="p" data-type="NodeParagraph">A. 20%</div></div>
        <div data-type="NodeListItem" class="li"><div class="protyle-action"><svg></svg></div><div class="p" data-type="NodeParagraph">B. 25%</div></div>
        <div data-type="NodeListItem" class="li"><div class="protyle-action"><svg></svg></div><div class="p" data-type="NodeParagraph">C. 80%</div></div>
        <div data-type="NodeListItem" class="li"><div class="protyle-action"><svg></svg></div><div class="p" data-type="NodeParagraph">D. 125%</div></div>
    </div>
</div>
        `;
        const opts = extractChoiceOptionsFromText(dom, "B");
        expect(opts).toHaveLength(4);
        expect(opts[0]).toEqual({ key: "A", text: "20%", isAnswer: false });
        expect(opts[1]).toEqual({ key: "B", text: "25%", isAnswer: true });
        expect(opts[2]).toEqual({ key: "C", text: "80%", isAnswer: false });
        expect(opts[3]).toEqual({ key: "D", text: "125%", isAnswer: false });
    });

    it("extracts inline options from a single line", () => {
        const text = "这是一道单选题 A. 选项一 B. 选项二 C. 选项三 D. 选项四";
        const opts = extractChoiceOptionsFromText(text, "C");
        expect(opts).toHaveLength(4);
        expect(opts[2]).toEqual({ key: "C", text: "选项三", isAnswer: true });
    });

    it("parses judge answer strings accurately", () => {
        expect(parseJudgeAnswer("T")).toBe(true);
        expect(parseJudgeAnswer("True")).toBe(true);
        expect(parseJudgeAnswer("对")).toBe(true);
        expect(parseJudgeAnswer("正确")).toBe(true);
        expect(parseJudgeAnswer("√")).toBe(true);

        expect(parseJudgeAnswer("F")).toBe(false);
        expect(parseJudgeAnswer("False")).toBe(false);
        expect(parseJudgeAnswer("错")).toBe(false);
        expect(parseJudgeAnswer("错误")).toBe(false);
        expect(parseJudgeAnswer("×")).toBe(false);

        expect(parseJudgeAnswer("")).toBeNull();
        expect(parseJudgeAnswer("也许")).toBeNull();
    });

    it("parses full quiz data for a single-choice question with custom-exam attrs", () => {
        const res = parseInteractiveQuiz({
            markdown: `【单选示例】测试题干\n- A. 选项A\n- B. 选项B\n- C. 选项C\n- D. 选项D`,
            attrs: {
                "custom-exam-type": "single",
                "custom-exam-answer": "B",
                "custom-exam-analysis": "解析说明",
            },
        });

        expect(res.kind).toBe("choice");
        expect(res.isMultiple).toBe(false);
        expect(res.options).toHaveLength(4);
        expect(res.options.find(o => o.key === "B")?.isAnswer).toBe(true);
        expect(res.analysis).toBe("解析说明");
        expect(res.hasInteractiveWidgets).toBe(true);
        expect(res.stem).toBe("【单选示例】测试题干");
    });

    it("cleanly extracts question stem by stripping options with Unicode bullet • prefix", () => {
        const res = parseInteractiveQuiz({
            markdown: `【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？\n• A. 20%\n• B. 25%\n• C. 80%`,
            expectedText: "B",
        });

        expect(res.kind).toBe("choice");
        expect(res.options).toHaveLength(3);
        expect(res.stem).toBe("【单选示例】上月销量为 80 件，本月为 100 件，环比增长率是多少？");
    });

    it("parses full quiz data for a judgment question", () => {
        const res = parseInteractiveQuiz({
            markdown: `【判断示例】地球是太阳系的行星之一。`,
            attrs: {
                "custom-exam-type": "judge",
                "custom-exam-answer": "T",
            },
        });

        expect(res.kind).toBe("judge");
        expect(res.judgeAnswer).toBe(true);
        expect(res.hasInteractiveWidgets).toBe(true);
    });

    it("parses fill-in-the-blank question with underscores", () => {
        const res = parseInteractiveQuiz({
            markdown: `增长率=(本期值－基期值)÷_____。`,
            expectedText: "基期值",
        });

        expect(res.kind).toBe("fill");
        expect(res.fillExpected).toBe("基期值");
        expect(res.hasInteractiveWidgets).toBe(true);
    });

    it("cleanChoiceHtml removes lists and option paragraphs from rendered HTML", () => {
        const dom = `
<div data-node-id="test-1" data-type="NodeSuperBlock">
    <div class="p" data-type="NodeParagraph">【单选题】测试题干内容</div>
    <div class="p" data-type="NodeParagraph">• A. 选项A</div>
    <div class="p" data-type="NodeParagraph">• B. 选项B</div>
    <div data-type="NodeList" class="list"><div class="li">C. 选项C</div></div>
</div>
        `;
        const options = [
            { key: "A", text: "选项A", isAnswer: false },
            { key: "B", text: "选项B", isAnswer: true },
        ];
        const cleaned = cleanChoiceHtml(dom, options);
        expect(cleaned).toContain("【单选题】测试题干内容");
        expect(cleaned).not.toContain("• A. 选项A");
        expect(cleaned).not.toContain("• B. 选项B");
        expect(cleaned).not.toContain("NodeList");
    });

    it("checkIsAnswer matches answer keys in various realistic formats", () => {
        expect(checkIsAnswer("B", "北京", "B")).toBe(true);
        expect(checkIsAnswer("B", "北京", "B. 北京")).toBe(true);
        expect(checkIsAnswer("B", "北京", "答案：B")).toBe(true);
        expect(checkIsAnswer("B", "北京", "北京")).toBe(true);
        expect(checkIsAnswer("A", "上海", "北京")).toBe(false);
        expect(checkIsAnswer("C", "广州", "AC")).toBe(true);
    });

    it("accurately detects choice option answers even when expectedText is full option text", () => {
        const text = `
中国的首都是哪里？
A. 上海
B. 北京
C. 广州
        `;
        const opts = extractChoiceOptionsFromText(text, "B. 北京");
        expect(opts[1].isAnswer).toBe(true);
        expect(opts[0].isAnswer).toBe(false);
        expect(opts[2].isAnswer).toBe(false);
    });

    describe("toggleChoiceSelection", () => {
        it("单选模式下替换选中国项并触发自动提交", () => {
            const res = toggleChoiceSelection(["A"], "B", false);
            expect(res.nextKeys).toEqual(["B"]);
            expect(res.shouldAutoSubmit).toBe(true);
            expect(res.hapticStrength).toBe(10);
        });

        it("多选模式下切换选中状态，不触发自动提交", () => {
            // 新增选中
            const r1 = toggleChoiceSelection(["A"], "B", true);
            expect(r1.nextKeys).toEqual(["A", "B"]);
            expect(r1.shouldAutoSubmit).toBe(false);
            expect(r1.hapticStrength).toBe(5);

            // 取消选中
            const r2 = toggleChoiceSelection(["A", "B"], "A", true);
            expect(r2.nextKeys).toEqual(["B"]);
            expect(r2.shouldAutoSubmit).toBe(false);
        });
    });

    describe("updateQuizScoreCounters & toastDuration", () => {
        it("答对时总数与正确数均递增，且包含预设 toastDuration", () => {
            const next = updateQuizScoreCounters({ total: 2, correct: 1 }, true);
            expect(next).toEqual({ total: 3, correct: 2 });

            const options = [
                { key: "A", text: "选项A", isAnswer: true },
                { key: "B", text: "选项B", isAnswer: false },
            ];
            const res = evaluateChoiceQuiz(options, ["A"], false);
            expect(res?.toastDuration).toBe(2000);
            expect(res?.isCorrect).toBe(true);
        });

        it("答错时仅总数递增，正确数保持不变", () => {
            const next = updateQuizScoreCounters({ total: 5, correct: 3 }, false);
            expect(next).toEqual({ total: 6, correct: 3 });

            const judgeRes = evaluateJudgeQuiz(true, false);
            expect(judgeRes?.toastDuration).toBe(1800);
            expect(judgeRes?.isCorrect).toBe(false);
        });
    });

    describe("createInitialEphemeralQuizState", () => {
        it("返回包含所有重置默认值的初始瞬态对象", () => {
            const state = createInitialEphemeralQuizState();
            expect(state.choices).toBeNull();
            expect(state.choiceLoading).toBe(false);
            expect(state.choiceFallbackMode).toBe("none");
            expect(state.typingGrade).toBeNull();
            expect(state.interactiveQuiz).toBeNull();
            expect(state.selectedChoiceKeys).toEqual([]);
            expect(state.userJudgeChoice).toBeNull();
            expect(state.suggestedRating).toBeNull();
        });
    });

    describe("shuffleInteractiveOptions (打乱选项乱序渲染)", () => {
        it("正确打乱选项顺序并重新分配 A/B/C/D 键，保留正确答案标记", () => {
            const raw = [
                { key: "A", text: "选项1", isAnswer: false },
                { key: "B", text: "选项2", isAnswer: true },
                { key: "C", text: "选项3", isAnswer: false },
            ];
            // 逆序打乱
            const shuffled = shuffleInteractiveOptions(raw, (arr) => [arr[2], arr[1], arr[0]]);
            expect(shuffled).toHaveLength(3);
            expect(shuffled[0]).toEqual({ key: "A", text: "选项3", isAnswer: false });
            expect(shuffled[1]).toEqual({ key: "B", text: "选项2", isAnswer: true });
            expect(shuffled[2]).toEqual({ key: "C", text: "选项1", isAnswer: false });
        });

        it("parseInteractiveQuiz 支持 shuffleOptions 参数且题干提取不受打乱影响", () => {
            const text = "【单选】哪个是对的？\nA. 错1\nB. 对的\nC. 错2";
            const res = parseInteractiveQuiz({
                markdown: text,
                expectedText: "B",
                shuffleOptions: true,
            });
            expect(res.kind).toBe("choice");
            expect(res.options).toHaveLength(3);
            const answerOpt = res.options.find((o) => o.isAnswer);
            expect(answerOpt).toBeDefined();
            expect(answerOpt?.text).toBe("对的");
        });

        it("维护原答案映射、原选项键与 keyMapping 双向索引", () => {
            const raw = [
                { key: "A", text: "选项A-错", isAnswer: false },
                { key: "B", text: "选项B-对", isAnswer: true },
                { key: "C", text: "选项C-错", isAnswer: false },
                { key: "D", text: "选项D-错", isAnswer: false },
            ];
            // 顺时针循环移动：[D, A, B, C]
            const shuffled = shuffleInteractiveOptions(raw, (arr) => [arr[3], arr[0], arr[1], arr[2]]);
            expect(shuffled).toHaveLength(4);
            expect(shuffled.isShuffled).toBe(true);
            expect(shuffled.keyMapping).toEqual({
                A: "D",
                B: "A",
                C: "B",
                D: "C",
            });
            // 原题正确答案是 B，乱序后落在 C
            expect(shuffled.originalAnswerKeys).toEqual(["B"]);
            expect(shuffled.shuffledAnswerKeys).toEqual(["C"]);
            expect(shuffled[2].key).toBe("C");
            expect(shuffled[2].originalKey).toBe("B");
            expect(shuffled[2].isAnswer).toBe(true);

            // 答题评测：用户选中新键 C 能够正确判为答对
            const evalResult = evaluateChoiceQuiz(shuffled, ["C"], false);
            expect(evalResult?.isCorrect).toBe(true);
            expect(evalResult?.suggestedRating).toBe(3);
        });

        it("支持多选题多个正确答案在乱序后的精准映射与评分", () => {
            const text = `
【多选题】以下属于我国直辖市的是？
A. 北京
B. 广州
C. 上海
D. 深圳
            `;
            const res = parseInteractiveQuiz({
                markdown: text,
                expectedText: "A, C",
                shuffleOptions: true,
            });
            expect(res.kind).toBe("choice");
            expect(res.isMultiple).toBe(true);
            expect(res.options).toHaveLength(4);
            expect(res.originalAnswerKeys?.sort()).toEqual(["A", "C"]);

            // 验证当前标记为 isAnswer 的选项内容必定是北京与上海
            const currentAnswers = res.options.filter(o => o.isAnswer);
            expect(currentAnswers).toHaveLength(2);
            const ansTexts = currentAnswers.map(o => o.text).sort();
            expect(ansTexts).toEqual(["上海", "北京"]);

            // 模拟用户提交全部正确选项
            const currentAnswerKeys = currentAnswers.map(o => o.key);
            const evalRes = evaluateChoiceQuiz(res.options, currentAnswerKeys, true);
            expect(evalRes?.isCorrect).toBe(true);
            expect(evalRes?.message).toContain("多选全部正确");
        });

        it("???????????????????????", () => {
            const text = "?????????\nA. ?\nB. ?\nC. ?\nD. ?";
            const prefix = "\u6b63\u786e\u7b54\u6848\uff1aA\u3001C";
            const parsed = parseInteractiveQuiz({markdown: text, expectedText: prefix, shuffleOptions: false});
            expect(parsed.kind).toBe("choice");
            expect(parsed.isMultiple).toBe(true);
            expect(parsed.options.filter((option) => option.isAnswer).map((option) => option.key)).toEqual(["A", "C"]);
        });

        it("shuffleOptions 为 false 时严格保留原选项顺序与原答案键", () => {
            const text = "【单选】中国首都是？\nA. 上海\nB. 北京\nC. 广州";
            const res = parseInteractiveQuiz({
                markdown: text,
                expectedText: "B",
                shuffleOptions: false,
            });
            expect(res.isShuffled).toBe(false);
            expect(res.options[0].key).toBe("A");
            expect(res.options[1].key).toBe("B");
            expect(res.options[1].isAnswer).toBe(true);
            expect(res.originalAnswerKeys).toEqual(["B"]);
            expect(res.shuffledAnswerKeys).toEqual(["B"]);
        });

        it("支持 (A) 【B】 [C] 等各种常见中英文选项格式解析与打乱", () => {
            const text = `
（A）选项一
（B）选项二
【C】选项三
【D】选项四
            `;
            const res = parseInteractiveQuiz({
                markdown: text,
                expectedText: "C",
                shuffleOptions: true,
            });
            expect(res.options).toHaveLength(4);
            const answer = res.options.find(o => o.text === "选项三");
            expect(answer?.isAnswer).toBe(true);
            expect(answer?.originalKey).toBe("C");
        });

        it("checkIsAnswer 在已知答案明确指定字母代号时，严格仅比对字母，绝不误判错项文本", () => {
            const answerWithExplanation = "正确答案：A。注意：30 天是月球绕地球的周期。";
            expect(checkIsAnswer("A", "365 天", answerWithExplanation)).toBe(true);
            expect(checkIsAnswer("B", "30 天", answerWithExplanation)).toBe(false);
            expect(checkIsAnswer("C", "1 天", answerWithExplanation)).toBe(false);
        });

        it("parseJudgeAnswer 兼容带前缀与开头的各种常见判断表达", () => {
            expect(parseJudgeAnswer("对")).toBe(true);
            expect(parseJudgeAnswer("正确答案：对")).toBe(true);
            expect(parseJudgeAnswer("【答案】错误。解析：说明省略")).toBe(false);
            expect(parseJudgeAnswer("正确。因为地球公转是一年")).toBe(true);
            expect(parseJudgeAnswer("错误，解析如下：")).toBe(false);
            expect(parseJudgeAnswer("对照组实验")).toBeNull();
        });

        it("evaluateFillQuiz 自动清洗正确答案前缀与外层挖空符号", () => {
            const res1 = evaluateFillQuiz("正确答案：SQLite", "SQLite");
            expect(res1?.isCorrect).toBe(true);
            expect(res1?.suggestedRating).toBe(3);

            const res2 = evaluateFillQuiz("==葡萄糖==", "葡萄糖");
            expect(res2?.isCorrect).toBe(true);
        });

        it("支持扩展选项（A 至 G/H，如考研七选五或多项匹配）", () => {
            const text = `
A. 选项A
B. 选项B
C. 选项C
D. 选项D
E. 选项E
F. 选项F
G. 选项G
`;
            const res = parseInteractiveQuiz({
                markdown: text,
                expectedText: "G",
            });
            expect(res.options).toHaveLength(7);
            expect(res.options[6].key).toBe("G");
            expect(res.options[6].isAnswer).toBe(true);
        });
    });

    describe("旧版考试联动/单行压平选项回归", () => {
        it("单行压平多选含长中文选项与 ==见题目解析== 尾标时 4 项齐全且 ABD 判分正确", () => {
            const text = "【多选示例】答错一道题后，哪些做法有助于复盘？ A. 记录具体错因 B. 重做一道相似题 C. 只抄答案，不思考原因 D. 过一段时间再次尝试独立作答 ==见题目解析==";
            const opts = extractChoiceOptionsFromText(text, "ABD");
            expect(opts.map(o => o.key)).toEqual(["A", "B", "C", "D"]);
            expect(opts[3].text).toBe("过一段时间再次尝试独立作答");
            expect(opts.filter(o => o.isAnswer).map(o => o.key)).toEqual(["A", "B", "D"]);
        });

        it("单行压平单选含小数点/英文单位选项不丢项", () => {
            const text = "【单选示例】将 3.14159 四舍五入保留两位小数，结果是？ A. 3.14 B. 3.15 C. 3.10 D. 3.20 ==见题目解析==";
            const opts = extractChoiceOptionsFromText(text, "A");
            expect(opts).toHaveLength(4);
            expect(opts[0].text).toBe("3.14");
            expect(opts[0].isAnswer).toBe(true);
            expect(opts[1].isAnswer).toBe(false);
        });

        it("parseInteractiveQuiz 从 DOM 单段内联选项 + custom-exam-* 属性恢复多选交互", () => {
            const dom = `<div class="p" data-type="NodeParagraph">【多选示例】答错一道题后，哪些做法有助于复盘？ A. 记录具体错因 B. 重做一道相似题 C. 只抄答案，不思考原因 D. 过一段时间再次尝试独立作答 <span data-type="mark">见题目解析</span></div>`;
            const res = parseInteractiveQuiz({
                domHtml: dom,
                attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "ABD", "custom-exam-analysis": "解析" },
            });
            expect(res.kind).toBe("choice");
            expect(res.isMultiple).toBe(true);
            expect(res.options).toHaveLength(4);
            expect(res.options.filter(o => o.isAnswer).map(o => o.key)).toEqual(["A", "B", "D"]);
            expect(res.stem).toContain("答错一道题后");
            expect(res.stem).not.toContain("记录具体错因");
        });

        it("cleanChoiceHtml 对单段内联选项只保留题干，不误删含英文的题干", () => {
            const dom = `<div class="p" data-type="NodeParagraph">关于 HTTP 协议与 A. 选项一 B. 选项二 C. 选项三 D. 选项四</div>`;
            const options = [
                { key: "A", text: "选项一", isAnswer: false },
                { key: "B", text: "选项二", isAnswer: true },
                { key: "C", text: "选项三", isAnswer: false },
                { key: "D", text: "选项四", isAnswer: false },
            ];
            const cleaned = cleanChoiceHtml(dom, options);
            expect(cleaned).toContain("关于 HTTP 协议与");
            expect(cleaned).not.toContain("选项一");
            expect(cleaned).not.toContain("选项四");
        });
    });
});
