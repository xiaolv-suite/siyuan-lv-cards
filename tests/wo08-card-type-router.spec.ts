import { describe, expect, it } from "vitest";
import {
    ROUTED_CARDS_INSTRUCTION,
    applyClozeMarks,
    inferRoutedType,
    normalizeChoiceOptions,
    normalizeRoutedType,
    parseRoutedCards,
    routedCardKey,
    routedTypeLabel,
    summarizeRoutedCards,
} from "../src/core/ai/workflow/card-type-router";

describe("WO-08 多卡型路由：解析与校验", () => {
    it("一次输入解析出 3.9 原生六种卡型并给出正确的原生创建目标", () => {
        const raw = JSON.stringify([
            { type: "qa", q: "什么是 FSRS？", a: "一种基于记忆稳定性的调度算法" },
            { type: "cloze", text: "思源 3.9 的原生挖空用 ==双等号== 标记答案" },
            { type: "cloze-group", blocks: ["第一组 ==甲== 是前提", "第二组 ==乙== 是结论"] },
            { type: "choice", stem: "以下哪个是原生卡型？", options: ["问答", "选择", "有序", "表格"], correctOptionIndexes: [1] },
            { type: "ordered", items: ["先打开文档", "再选中块", "最后建卡"] },
            { type: "superblock", blocks: ["题面：三种调度状态", "答案：New / Learn / Review"] },
            { type: "typed-answer", q: "FSRS 的英文全称？", a: "Free Spaced Repetition Scheduler" },
            { type: "multi-line", q: "渐进阅读三步", items: ["摘录", "确认", "转卡"] },
            { type: "attr-qa", q: "当前复习引擎？", a: "3.9 原生 V2", hint: "看设置" },
        ]);
        const result = parseRoutedCards(raw);
        expect(result.rejected).toEqual([]);
        expect(result.cards.map(card => card.type)).toEqual([
            "qa", "cloze", "cloze-group", "choice", "ordered", "superblock", "typed-answer", "multi-line", "attr-qa",
        ]);
        const byType = new Map(result.cards.map(card => [card.type, card]));
        expect(byType.get("qa")!.blocks).toEqual(["什么是 FSRS？ ==一种基于记忆稳定性的调度算法=="]);
        expect(byType.get("qa")!.native).toEqual({ kind: "basic", direction: "forward" });
        expect(byType.get("cloze")!.native).toEqual({ kind: "advanced", mode: "cloze" });
        expect(byType.get("cloze-group")!.blocks).toHaveLength(2);
        expect(byType.get("choice")!.native).toEqual({ kind: "advanced", mode: "choiceSingle" });
        expect(byType.get("choice")!.correctOptionIndexes).toEqual([1]);
        expect(byType.get("choice")!.blocks).toHaveLength(5);
        expect(byType.get("ordered")!.native).toEqual({ kind: "advanced", mode: "orderedSingle" });
        expect(byType.get("ordered")!.blocks).toEqual(["先打开文档", "再选中块", "最后建卡"]);
        expect(byType.get("superblock")!.blocks).toHaveLength(2);
        expect(byType.get("typed-answer")!.native).toEqual({ kind: "advanced", mode: "typedAnswer" });
        expect(byType.get("multi-line")!.native).toEqual({ kind: "advanced", mode: "multiLineAll" });
        expect(byType.get("attr-qa")!.native).toEqual({ kind: "plugin", typeName: "attr-qa" });
        expect(byType.get("attr-qa")!.pluginData).toMatchObject({ question: "当前复习引擎？", answer: "3.9 原生 V2", hint: "看设置" });
        expect(byType.get("attr-qa")!.textFallback).toContain("当前复习引擎？");
        expect(summarizeRoutedCards(result.cards)).toEqual({
            qa: 1, cloze: 1, "cloze-group": 1, choice: 1, ordered: 1, superblock: 1, "typed-answer": 1, "multi-line": 1, "attr-qa": 1,
        });
        for (const card of result.cards) expect(card.textFallback.trim().length).toBeGreaterThan(0);
    });

    it("模型没标卡型时按内容推断（挖空/选择/有序/超级块/问答）", () => {
        expect(inferRoutedType({ text: "题干 ==答案== 其余" })).toBe("cloze");
        expect(inferRoutedType({ options: ["A", "B"], correctOptionIndexes: [0] })).toBe("choice");
        expect(inferRoutedType({ items: ["一", "二"] })).toBe("ordered");
        expect(inferRoutedType({ blocks: ["题面", "答案"] })).toBe("superblock");
        expect(inferRoutedType({ q: "问", a: "答" })).toBe("qa");
        const result = parseRoutedCards(JSON.stringify([
            { text: "TCP 三次握手的第一步是 ==SYN==，之后才交换确认" },
            { options: ["红", "绿", "蓝"], correct: 1, stem: "哪个是绿色？" },
        ]));
        expect(result.cards.map(card => card.type)).toEqual(["cloze", "choice"]);
        expect(result.cards.every(card => card.routedBy === "inferred")).toBe(true);
    });

    it("中文卡型别名与字母答案都能归一", () => {
        expect(normalizeRoutedType("分组挖空")).toBe("cloze-group");
        expect(normalizeRoutedType("属性问答")).toBe("attr-qa");
        expect(normalizeRoutedType("多行卡")).toBe("multi-line");
        const { options, correctIndexes } = normalizeChoiceOptions({ options: ["甲", "乙", "丙"], answer: "C" });
        expect(options.map(option => option.key)).toEqual(["A", "B", "C"]);
        expect(correctIndexes).toEqual([2]);
        expect(options.filter(option => option.correct)).toHaveLength(1);
    });

    it("不合格条目被逐条拒绝（不整体失败、不静默降级）", () => {
        const result = parseRoutedCards(JSON.stringify([
            { type: "choice", stem: "只有一个选项", options: ["甲"], correctOptionIndexes: [0] },
            { type: "choice", stem: "没有正确答案", options: ["甲", "乙"] },
            { type: "cloze", text: "没有任何标记的正文" },
            { type: "ordered", items: ["只有一步"] },
            { type: "superblock", blocks: ["只有一个块"] },
            { type: "typed-answer", q: "只有题面", a: "" },
            { type: "qa", q: "正常", a: "正常答案" },
        ]));
        expect(result.cards).toHaveLength(1);
        expect(result.cards[0].type).toBe("qa");
        expect(result.rejected.map(item => item.index)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(result.rejected.every(item => item.reason.length > 0)).toBe(true);
    });

    it("同内容重复条目自动合并，且内容键与排版无关", () => {
        const a = parseRoutedCards(JSON.stringify([
            { type: "qa", q: "同一个问题", a: "同一个答案" },
            { type: "qa", q: "  同一个问题 ", a: "同一个答案 " },
        ]));
        expect(a.cards).toHaveLength(1);
        expect(a.warnings.join("")).toContain("已合并");
        const first = routedCardKey({ type: "qa", blocks: ["题面 ==答案=="] });
        const second = routedCardKey({ type: "qa", blocks: ["题面  ==答案== "] });
        expect(first).toBe(second);
        // 不同类型同文本不合并（问答卡与挖空卡的语义不同）
        expect(routedCardKey({ type: "qa", blocks: ["题面 ==答案=="] }))
            .not.toBe(routedCardKey({ type: "cloze", blocks: ["题面 ==答案=="] }));
    });

    it("限制单批张数并给出可读原因", () => {
        const items = Array.from({ length: 40 }, (_, i) => ({ type: "qa", q: `问题${i}`, a: `答案${i}` }));
        const result = parseRoutedCards(JSON.stringify(items), { limit: 5 });
        expect(result.cards).toHaveLength(5);
        // 解析只读前 limit*2 条：超出的条目不会拖垮整批，且明确记为「超出上限」
        expect(result.rejected).toHaveLength(5);
        expect(result.rejected.every(item => item.reason.includes("上限"))).toBe(true);
    });

    it("模型没吐 JSON 时给出明确失败而不是空结果假成功", () => {
        const result = parseRoutedCards("抱歉，我无法完成该请求。");
        expect(result.cards).toEqual([]);
        expect(result.rejected[0].reason).toContain("JSON");
    });

    it("挖空标记归一与卡型短标签可用", () => {
        expect(applyClozeMarks("光能 {{转化为}} 化学能")).toBe("光能 ==转化为== 化学能");
        expect(applyClozeMarks("**ATP** 是直接能源")).toBe("==ATP== 是直接能源");
        expect(applyClozeMarks("已有 ==标记== 不再改")).toBe("已有 ==标记== 不再改");
        expect(routedTypeLabel("cloze-group")).toBe("分组挖空");
        expect(ROUTED_CARDS_INSTRUCTION).toContain("只输出 JSON 数组");
        expect(ROUTED_CARDS_INSTRUCTION).toContain("不得编造");
    });
});
