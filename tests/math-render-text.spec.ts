import { describe, expect, it } from "vitest";
import { mathTextToHtml, splitMathText } from "../src/libs/math-render";

const fakeKatex = {
    renderToString: (source: string, options?: { displayMode?: boolean }) =>
        `<span class="katex" data-display="${options?.displayMode ? "1" : "0"}">${source}</span>`,
};

describe("math-render 文本公式预览", () => {
    it("拆分行内/块级公式并保留普通文本", () => {
        expect(splitMathText("质能 $E=mc^2$ 与 $$a^2+b^2=c^2$$ 完")).toEqual([
            { type: "text", value: "质能 ", display: false },
            { type: "math", value: "E=mc^2", display: false },
            { type: "text", value: " 与 ", display: false },
            { type: "math", value: "a^2+b^2=c^2", display: true },
            { type: "text", value: " 完", display: false },
        ]);
    });

    it("转义 \\$ 不被当作公式，转义 HTML 防止注入", () => {
        expect(splitMathText("价格 \\$5 <b>")).toEqual([
            { type: "text", value: "价格 ", display: false },
            { type: "text", value: "$", display: false },
            { type: "text", value: "5 <b>", display: false },
        ]);
        expect(mathTextToHtml("价格 \\$5 <b>", fakeKatex)).toBe("价格 $5 &lt;b&gt;");
    });

    it("有 KaTeX 时输出 katex DOM，且不残留原始 $...$", () => {
        const html = mathTextToHtml("质能 $E=mc^2$", fakeKatex);
        expect(html).toContain('class="katex"');
        expect(html).toContain("E=mc^2");
        expect(html).not.toContain("$E=mc^2$");
    });

    it("KaTeX 不可用时退化为转义原文，不抛错", () => {
        const html = mathTextToHtml("质能 $E=mc^2$", null);
        expect(html).toBe("质能 $E=mc^2$");
    });
});
