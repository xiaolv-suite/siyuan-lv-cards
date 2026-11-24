import { describe, expect, it } from "vitest";
import {
    concealUnmarkedText,
    hasImageContent,
    hasMarkedAnswer,
    hasMeaningfulPrompt,
    hasQuestionContent,
    parseSuperBlockMarkdown,
    serializeQaCard,
    validateFlashcardMarkdown,
    validateQaDraft,
} from "../src/core/flashcard-quality";

describe("flashcard-quality", () => {
    it("accepts SiYuan SuperBlock QA markdown ({{{row / {{{col) with >=2 child blocks and rejects malformed ones", () => {
        // 回归 W-06：超级块模板制卡（quick-card.svelte）与维护中心坏卡扫描不得将合法超级块问答卡误判为缺 ==答案==
        const validCol = "{{{col\n什么是细胞呼吸？\n\n有机物在细胞内氧化分解并释放能量的过程。\n}}}";
        const validRow = "{{{row\n近代史问题 1：第 1 次改革发生在哪一年？\n{: id=\"20261031000001-aaaaaaa\"}\n\n答案：1840 年。\n{: id=\"20261031000002-bbbbbbb\"}\n}}}\n{: id=\"20261031000000-ccccccc\"}";
        expect(parseSuperBlockMarkdown(validCol)).toEqual({
            question: "什么是细胞呼吸？",
            answers: ["有机物在细胞内氧化分解并释放能量的过程。"],
        });
        expect(validateFlashcardMarkdown(validCol)).toBeNull();
        expect(hasQuestionContent(validCol)).toBe(true);
        expect(validateFlashcardMarkdown(validRow)).toBeNull();
        expect(hasQuestionContent(validRow)).toBe(true);

        // 仅 1 个子块（无背面答案）或题干仅标点、或内部挖空未闭合，必须拦截
        expect(validateFlashcardMarkdown("{{{col\n只有题干没有答案子块\n}}}")).toBe("missing-answer");
        expect(hasQuestionContent("{{{col\n???\n\n有效答案\n}}}")).toBe(false);
        expect(validateFlashcardMarkdown("{{{col\n题干 ==未闭合\n\n有效答案\n}}}")).toBe("invalid-markup");
    });
    it("requires a non-empty prompt and answer and reserves == for serialization", () => {
        expect(validateQaDraft("", "answer")).toContain("empty-question");
        expect(validateQaDraft("question", " ")).toContain("empty-answer");
        expect(validateQaDraft("question ==x==", "answer")).toContain("reserved-markup");
        expect(serializeQaCard(" question ", " answer ")).toBe("question ==answer==");
    });

    it("rejects punctuation-only and placeholder prompts in validateQaDraft", () => {
        expect(validateQaDraft("???", "answer")).toContain("empty-question");
        expect(validateQaDraft("？？？", "answer")).toContain("empty-question");
        expect(validateQaDraft("...", "answer")).toContain("empty-question");
        expect(validateQaDraft("——", "answer")).toContain("empty-question");
        expect(validateQaDraft("，。！？", "answer")).toContain("empty-question");
        expect(validateQaDraft("&nbsp;", "answer")).toContain("empty-question");
        expect(validateQaDraft("   ", "answer")).toContain("empty-question");
        expect(validateQaDraft("`   `", "answer")).toContain("empty-question");
        expect(validateQaDraft("$$   $$", "answer")).toContain("empty-question");
        expect(validateQaDraft("![empty]()", "answer")).toContain("empty-question");
    });

    it("protects legitimate short terms, formulas, and code in validateQaDraft", () => {
        expect(validateQaDraft("DNA", "脱氧核糖核酸")).toEqual([]);
        expect(validateQaDraft("CPU", "中央处理器")).toEqual([]);
        expect(validateQaDraft("Go", "编程语言")).toEqual([]);
        expect(validateQaDraft("3", "数字三")).toEqual([]);
        expect(validateQaDraft("$E=mc^2$", "质能方程")).toEqual([]);
        expect(validateQaDraft("`a = 1;`", "变量赋值")).toEqual([]);
        expect(validateQaDraft("![图](assets/img.png)", "有效图片")).toEqual([]);
    });

    it("accepts only non-empty, balanced answer markers", () => {
        expect(hasMarkedAnswer("question ==answer==")).toBe(true);
        expect(validateFlashcardMarkdown("question ==answer==")).toBeNull();
        expect(validateFlashcardMarkdown("==answer==")).toBeNull();
        expect(validateFlashcardMarkdown("![diagram](diagram.png) ==label==")).toBeNull();
        expect(validateFlashcardMarkdown("question == ==")).toBe("invalid-markup");
        expect(validateFlashcardMarkdown("question ==answer")).toBe("invalid-markup");
        expect(hasMarkedAnswer("question ==answer===")).toBe(false);
        expect(validateFlashcardMarkdown("question ==answer===")).toBe("invalid-markup");
        expect(validateFlashcardMarkdown("question ===answer==")).toBe("invalid-markup");
        expect(validateFlashcardMarkdown("question ====answer====")).toBe("invalid-markup");
        // 保护合法代码中的 === 运算符
        expect(hasMarkedAnswer("JS 中 `===` 运算符：==类型与值均需相同==")).toBe(true);
        expect(hasMarkedAnswer("在 JS 中 a === b 的结果是 ==布尔值==")).toBe(true);
        expect(validateFlashcardMarkdown("代码题：\n```js\nif (a === b) return true;\n```\n==全等==")).toBeNull();
        expect(validateFlashcardMarkdown("ordinary text")).toBe("missing-answer");
        expect(validateFlashcardMarkdown("  ")).toBe("empty-card");
    });

    it("detects valid images and rejects invalid/empty image markup", () => {
        expect(hasImageContent("![valid](assets/arch.png)")).toBe(true);
        expect(hasImageContent('<img src="https://example.com/pic.jpg">')).toBe(true);
        expect(hasImageContent("![]()")).toBe(false);
        expect(hasImageContent("![](   )")).toBe(false);
        expect(hasImageContent("![](#)")).toBe(false);
        expect(hasImageContent('<img src="">')).toBe(false);
        expect(hasImageContent('<img src="   ">')).toBe(false);
        expect(hasImageContent("plain text without images")).toBe(false);
    });

    it("recognizes Excalidraw SVG canvas and inline SVG as valid media (Issue #14)", () => {
        // 内联 SVG
        expect(hasImageContent('<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>')).toBe(true);
        expect(hasImageContent('<svg class="excalidraw-svg" xmlns="http://www.w3.org/2000/svg"></svg>')).toBe(true);
        // Excalidraw 资源引用
        expect(hasImageContent("![excalidraw drawing](assets/draw-1.excalidraw.svg)")).toBe(true);
        expect(hasImageContent('<img src="assets/diagram.svg">')).toBe(true);
        // 挂件形式
        expect(hasImageContent('<div data-type="NodeWidget" data-subtype="widget" data-content="excalidraw"></div>')).toBe(true);
        // SVG 作为题面内容
        expect(hasQuestionContent('<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg> ==正方形==')).toBe(true);
    });

    it("distinguishes meaningful question content from placeholders and punctuation", () => {
        // Bad cards: punctuation only, whitespace or empty media
        expect(hasQuestionContent("??? ==答案==")).toBe(false);
        expect(hasQuestionContent("？？？ ==答案==")).toBe(false);
        expect(hasQuestionContent("... ==答案==")).toBe(false);
        expect(hasQuestionContent("—— ==答案==")).toBe(false);
        expect(hasQuestionContent("--- ==答案==")).toBe(false);
        expect(hasQuestionContent("*** ==答案==")).toBe(false);
        expect(hasQuestionContent("==纯答案==")).toBe(false);
        expect(hasQuestionContent("![]() ==空图片==")).toBe(false);

        // Good cards: short terms, formulas, code, and valid media
        expect(hasQuestionContent("DNA ==脱氧核糖核酸==")).toBe(true);
        expect(hasQuestionContent("CPU ==中央处理器==")).toBe(true);
        expect(hasQuestionContent("3 ==数字三==")).toBe(true);
        expect(hasQuestionContent("$E=mc^2$ ==质能方程==")).toBe(true);
        expect(hasQuestionContent("$$\\int_0^1 x dx$$ ==1/2==")).toBe(true);
        expect(hasQuestionContent("`i++` ==自增运算符==")).toBe(true);
        expect(hasQuestionContent("![架构图](assets/arch.png) ==系统架构==")).toBe(true);
        expect(hasQuestionContent("TCP 三次握手的作用是什么？ ==建立可靠连接==")).toBe(true);
    });

    it("preserves marked answers and hides every unmarked cloze answer fragment", () => {
        expect(concealUnmarkedText("==answer==\n\nExtra: detail")).toBe("==answer== ==Extra: detail==");
        expect(concealUnmarkedText("plain answer")).toBe("==plain answer==");
        expect(() => concealUnmarkedText("==broken")).toThrow("invalid cloze markup");
    });

    it("accepts single equals signs inside answers and conceals them completely", () => {
        const formula = "解方程 ==x=1==";
        expect(hasMarkedAnswer(formula)).toBe(true);
        expect(validateFlashcardMarkdown(formula)).toBeNull();
        expect(concealUnmarkedText("==x=1==\nExtra: y=2")).toBe("==x=1== ==Extra: y=2==");
        expect(hasQuestionContent("==x=1==")).toBe(false);
        expect(hasQuestionContent(formula)).toBe(true);
        expect(hasQuestionContent('==<img src="assets/answer.png"> x=1==')).toBe(false);
    });

    it("accepts attribute QA, sequence, exam choice, and delimited QA cards in validateFlashcardMarkdown while still rejecting blank/no-answer cards", () => {
        expect(validateFlashcardMarkdown("问答表达答案", { "custom-riff-title": "问答表达", "custom-lv-card-type": "qa" })).toBeNull();
        expect(validateFlashcardMarkdown("属性问答答案", { "custom-lv-question": "属性问题" })).toBeNull();
        expect(validateFlashcardMarkdown("* 要点 1\n* 要点 2", { "custom-lv-card-type": "sequence", "custom-riff-title": "列举要点" })).toBeNull();
        expect(validateFlashcardMarkdown("* 要点 1\n* 要点 2", { "custom-lv-card-type": "sequence" })).toBeNull();
        expect(validateFlashcardMarkdown("题干\nA. 选项1\nB. 选项2\n==正确答案：A==", { "custom-exam-type": "single", "custom-exam-answer": "A" })).toBeNull();
        expect(validateFlashcardMarkdown("概念 :: 释义")).toBeNull();
        expect(validateFlashcardMarkdown("Q: 什么是闭包？\nA: 函数与词法环境的组合")).toBeNull();

        // 真正空白或无答案废卡（含仅有 custom-exam-type 无答案属性/标记）仍必须拦截
        expect(validateFlashcardMarkdown("", { "custom-riff-title": "只有问题没有答案" })).toBe("empty-card");
        expect(validateFlashcardMarkdown("   ", {})).toBe("empty-card");
        expect(validateFlashcardMarkdown("普通无答案文本", {})).toBe("missing-answer");
        expect(validateFlashcardMarkdown("题干\nA. 选项1\nB. 选项2", { "custom-exam-type": "single" })).toBe("missing-answer");
        expect(validateFlashcardMarkdown("题干\nA. 选项1\nB. 选项2\n==正确答案：A==", { "custom-exam-type": "single" })).toBeNull();
    });

    it("accepts zero-markup attribute QA direct subtype (custom-lv-answer / custom-card-answer) and rejects without answer", () => {
        expect(validateFlashcardMarkdown("什么是 CAP 定理？", { "custom-lv-answer": "一致性、可用性、分区容错性不可兼得", "custom-lv-attr-subtype": "direct" })).toBeNull();
        expect(validateFlashcardMarkdown("Define polymorphism", { "custom-card-answer": "Same interface, different forms" })).toBeNull();
        expect(validateFlashcardMarkdown("没有答案的直接问答", { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "" })).toBe("missing-answer");
        expect(validateFlashcardMarkdown("畸形 ==标记", { "custom-lv-answer": "答案" })).toBe("invalid-markup");
        // 显式 direct + 存量 custom-riff-title 但无答案属性 -> 不可被存量 title 放行
        expect(validateFlashcardMarkdown("有效正文题干", { "custom-lv-attr-subtype": "direct", "custom-riff-title": "存量问题" })).toBe("missing-answer");
        // 显式 direct 同时带 custom-lv-answer=有效答案 与 custom-riff-answer=??? -> 按 direct 优先级放行
        expect(validateFlashcardMarkdown("有效正文题干", { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "有效答案", "custom-riff-answer": "???" })).toBeNull();
        // 未标子型存量旧卡仍兼容
        expect(validateFlashcardMarkdown("存量正文答案", { "custom-riff-title": "存量旧问题" })).toBeNull();
    });
});
