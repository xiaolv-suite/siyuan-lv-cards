import { describe, expect, it } from "vitest";
import { readBlockQuestionTitle } from "../src/core/block-attributes";

describe("闪卡明细题干读取", () => {
    it("优先 custom-riff-title，其次 custom-lv-question", () => {
        expect(readBlockQuestionTitle({ "custom-riff-title": " 什么是间隔重复？ ", content: "按记忆规律安排复习" })).toBe("什么是间隔重复？");
        expect(readBlockQuestionTitle({ "custom-lv-question": "HTTP 200 表示什么？", content: "请求成功" })).toBe("HTTP 200 表示什么？");
    });

    it("从 ial 字符串/对象与 content 属性片段读取题干", () => {
        expect(readBlockQuestionTitle({ ial: 'custom-riff-title="问题 A"', content: "答案 A" })).toBe("问题 A");
        expect(readBlockQuestionTitle({ ial: { "custom-lv-question": "问题 B" }, content: "答案 B" })).toBe("问题 B");
        expect(readBlockQuestionTitle({ content: '答案 C{: custom-lv-question="问题 C"}' })).toBe("问题 C");
    });

    it("没有题干属性时返回空串，由调用方回退正文", () => {
        expect(readBlockQuestionTitle({ content: "只有答案正文" })).toBe("");
        expect(readBlockQuestionTitle(null)).toBe("");
        expect(readBlockQuestionTitle({ "custom-riff-title": "   " })).toBe("");
    });
});
