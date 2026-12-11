import { describe, expect, it } from "vitest";
import {
    buildPrintSheet,
    escapeSheetHtml,
    stripToPlainForSheet,
    type PrintSheetCard,
} from "../src/core/print-sheet-export";

/**
 * WO-13 轨 A2：打印复习卷（Markdown + 自带 @media print 的 HTML）。
 * 重点：题号连续、答案与题号一一对应、不泄答案、HTML 转义、截断记账、主题/打印 CSS 变量。
 */

const CARDS: PrintSheetCard[] = [
    { id: "c1", question: "光合作用的产物是什么？", answer: "葡萄糖与氧气", tags: ["生物"] },
    { id: "c2", question: "「三」的平方？", answer: "九" },
    { id: "c3", question: "emoji 🀄 与 CJK 保留", answer: "汉字答案 🀄" },
];

describe("buildPrintSheet 题号与答案对应", () => {
    it("题号连续，答案区与题号一一对应", () => {
        const result = buildPrintSheet(CARDS, { date: "2026-12-11", deckName: "生物::细胞", title: "期中复习" });
        expect(result.questionCount).toBe(3);
        expect(result.answerCount).toBe(3);
        expect(result.markdown).toContain("期中复习");
        expect(result.markdown).toContain("生物::细胞");
        expect(result.markdown).toContain("2026-12-11");

        for (const no of [1, 2, 3]) {
            expect(result.markdown).toContain(`**${no}.**`);
            expect(result.html).toContain(`id="lv-print-q-${no}"`);
            expect(result.html).toContain(`id="lv-print-a-${no}"`);
        }
        // 题目区先于答案区（附录）
        expect(result.markdown.indexOf("## 题目")).toBeLessThan(result.markdown.indexOf("## 答案"));
        expect(result.html.indexOf("lv-print-q-1")).toBeLessThan(result.html.indexOf("lv-print-a-1"));
        // 答案文本只在答案区出现一次（题目区不泄答案）
        const firstAnswerAt = result.markdown.indexOf("葡萄糖与氧气");
        expect(firstAnswerAt).toBeGreaterThan(result.markdown.indexOf("## 答案"));
    });

    it("answerAppendix:false 时答案紧跟每题（无附录标题）", () => {
        const result = buildPrintSheet(CARDS, { answerAppendix: false, date: "2026-12-11" });
        expect(result.markdown).not.toContain("## 答案");
        expect(result.markdown).toContain("葡萄糖与氧气");
        expect(result.html).not.toContain("lv-print-a-1");
        expect(result.html).toContain("lv-print-inline-answer");
        expect(result.answerCount).toBe(3);
    });

    it("HTML 结构可被解析：题目/答案各 3 条 li，且没有 script 节点", () => {
        const { html } = buildPrintSheet(CARDS, { date: "2026-12-11" });
        const doc = new DOMParser().parseFromString(html, "text/html");
        expect(doc.querySelectorAll("script")).toHaveLength(0);
        expect(doc.querySelectorAll(".lv-print-list > li")).toHaveLength(6);
        expect(doc.querySelectorAll("#lv-print-q-3")).toHaveLength(1);
        expect(doc.querySelectorAll("#lv-print-a-3")).toHaveLength(1);
        expect(doc.title).toBe("复习卷");
    });

    it("includeAnswers:false 时答案文本（含附录）绝不出现", () => {
        const secret = "SECRET-ANSWER-不该出现";
        const cards: PrintSheetCard[] = [
            { id: "a", question: "问题一", answer: secret },
            { id: "b", question: "问题二", answer: secret },
        ];
        const result = buildPrintSheet(cards, { includeAnswers: false });
        expect(result.markdown).not.toContain(secret);
        expect(result.html).not.toContain(secret);
        expect(result.markdown).not.toContain("## 答案");
        expect(result.html).not.toContain("lv-print-a-1");
        expect(result.answerCount).toBe(0);
        expect(result.questionCount).toBe(2);
    });

    it("空题干跳过但题号保持连续（不留空号）", () => {
        const result = buildPrintSheet([
            { id: "a", question: "第一题", answer: "甲" },
            { id: "b", question: "   ", answer: "乙" },
            { id: "c", question: "第三题", answer: "丙" },
        ]);
        expect(result.questionCount).toBe(2);
        expect(result.markdown).toContain("**1.** 第一题");
        expect(result.markdown).toContain("**2.** 第三题");
        expect(result.markdown).not.toContain("**3.**");
        expect(result.issues.some((issue) => issue.includes("正面为空"))).toBe(true);
    });

    it("缺少答案时用占位符保持对应，并记 issue", () => {
        const result = buildPrintSheet([{ id: "a", question: "只有问题", answer: "" }]);
        expect(result.answerCount).toBe(1);
        expect(result.html).toContain("（本题未提供答案）");
        expect(result.issues.some((issue) => issue.includes("缺少答案"))).toBe(true);
    });

    it("空输入不抛错，输出空卷占位", () => {
        const result = buildPrintSheet([]);
        expect(result.questionCount).toBe(0);
        expect(result.answerCount).toBe(0);
        expect(result.markdown).toContain("（没有可打印的卡片）");
        expect(result.html).toContain("lv-print-empty");
        expect(result.html).toContain("<!DOCTYPE html>");
    });

    it("只读：不修改传入的卡片对象", () => {
        const input: PrintSheetCard[] = [
            { id: "a", question: "<b>原样</b>", answer: "答案", tags: ["t"] },
        ];
        const snapshot = JSON.stringify(input);
        buildPrintSheet(input);
        expect(JSON.stringify(input)).toBe(snapshot);
    });

    it("非数组入参直接抛错（不静默产出空卷）", () => {
        expect(() => buildPrintSheet(null as never)).toThrow(/数组/);
    });
});

describe("buildPrintSheet 截断与选项", () => {
    it("maxCards 截断并记 issue", () => {
        const result = buildPrintSheet(CARDS, { maxCards: 2 });
        expect(result.questionCount).toBe(2);
        expect(result.markdown).not.toContain("emoji 🀄");
        expect(result.issues.some((issue) => issue.includes("上限") && issue.includes("截断"))).toBe(true);
    });

    it("maxCards 非法（0/负数/NaN）时忽略并记 issue", () => {
        const zero = buildPrintSheet(CARDS, { maxCards: 0 });
        expect(zero.questionCount).toBe(3);
        expect(zero.issues.some((issue) => issue.includes("maxCards"))).toBe(true);
        expect(buildPrintSheet(CARDS, { maxCards: Number.NaN }).questionCount).toBe(3);
    });

    it("pageBreakBetweenCards：HTML 打出分页类，Markdown 用分隔线", () => {
        const result = buildPrintSheet(CARDS, { pageBreakBetweenCards: true, date: "2026-12-11" });
        expect(result.html).toContain('class="lv-print-sheet lv-print-sheet--break"');
        expect(result.markdown).toContain("\n\n---\n\n");
        const plain = buildPrintSheet(CARDS, { date: "2026-12-11" });
        expect(plain.html).toContain('class="lv-print-sheet"');
    });

    it("locale:en 使用英文标签", () => {
        const result = buildPrintSheet(CARDS, { locale: "en", date: "2026-12-11" });
        expect(result.markdown).toContain("## Questions");
        expect(result.markdown).toContain("## Answers");
        expect(result.html).toContain('<html lang="en">');
        expect(result.html).toContain("Questions");
    });

    it("默认标题按卡组派生，未给日期时用当天日期", () => {
        const result = buildPrintSheet(CARDS, { deckName: "日语::N2" });
        expect(result.markdown.startsWith("# 复习卷 · 日语::N2")).toBe(true);
        expect(result.markdown).toMatch(/日期：\d{4}-\d{2}-\d{2}/);
    });
});

describe("buildPrintSheet 安全与样式", () => {
    it("正文 HTML 转义：<script> 不会成为真标签", () => {
        const result = buildPrintSheet([
            { id: "x", question: "函数 <script>alert(1)</script> 与 a & b", answer: "<script>alert(2)</script>" },
        ]);
        expect(result.html).not.toContain("<script>");
        expect(result.html).toContain("&lt;script&gt;");
        expect(result.html).toContain("&amp; b");
        expect(result.markdown).toContain("&lt;script&gt;");
        expect(result.markdown).not.toContain("<script>");
    });

    it("媒体标签被替换成占位符（带 onerror 的 img 不会进卷面）", () => {
        const result = buildPrintSheet([
            { id: "x", question: "看图", answer: '<img src=x onerror="alert(2)">' },
        ]);
        expect(result.html).toContain("[图片]");
        expect(result.html).not.toContain("<img");
        expect(result.html).not.toContain("onerror");
    });

    it("排版标签被剥掉（不把样式残渣打进卷面）", () => {
        const result = buildPrintSheet([
            { id: "x", question: '<span style="color:red">红色</span><br>第二行', answer: "<b>粗体</b>" },
        ]);
        expect(result.html).toContain("红色");
        expect(result.html).not.toContain("style=");
        expect(result.html).toContain("第二行");
        expect(result.html).toContain("粗体");
        expect(result.html).not.toContain("<b>");
    });

    it("公式与挖空保留原文标记；emoji/CJK 不被破坏", () => {
        const result = buildPrintSheet([
            { id: "x", question: "公式 $x^2$ 与 ==挖空==", answer: "答案 :: 概念" },
        ]);
        expect(result.markdown).toContain("$x^2$");
        expect(result.markdown).toContain("==挖空==");
        expect(result.markdown).toContain("答案 :: 概念");
        expect(result.html).toContain("$x^2$");
        expect(result.html).toContain("==挖空==");
        const emoji = buildPrintSheet([{ id: "e", question: "🀄 汉字", answer: "🀄" }]);
        expect(emoji.markdown).toContain("🀄 汉字");
        expect(emoji.html).toContain("🀄 汉字");
    });

    it("HTML 自带 @media print（A4/分页/页码）与深浅主题变量", () => {
        const { html } = buildPrintSheet(CARDS);
        expect(html).toContain("@media print");
        expect(html).toContain("@page");
        expect(html).toContain("size: A4");
        expect(html).toContain("counter(page)");
        expect(html).toContain("prefers-color-scheme");
        expect(html).toContain("color-scheme: light dark");
        expect(html).toContain("--lv-print-fg");
        expect(html).toContain("var(--lv-print-fg)");
        expect(html).toContain("max-width: 780px");
        // 不写死色值（颜色全部走 CSS 变量/系统色）
        expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    });
});

describe("stripToPlainForSheet / escapeSheetHtml", () => {
    it("剥标签、媒体占位、实体解码，保留公式与挖空", () => {
        expect(stripToPlainForSheet("<span>你好</span><br>世界")).toBe("你好\n世界");
        expect(stripToPlainForSheet('<img src="assets/a.png" alt="图">')).toBe("[图片]");
        expect(stripToPlainForSheet("![示意图](assets/a.png)")).toBe("[图片：示意图]");
        expect(stripToPlainForSheet("[sound:a.mp3]")).toBe("[音频]");
        expect(stripToPlainForSheet("a &amp; b &lt; c")).toBe("a & b < c");
        expect(stripToPlainForSheet("$x < y$ ==答案==")).toBe("$x < y$ ==答案==");
        // 未知/危险标签保留成字面文本，交给输出层转义
        expect(stripToPlainForSheet("<script>x</script>")).toBe("<script>x</script>");
        expect(stripToPlainForSheet("   ")).toBe("");
    });

    it("escapeSheetHtml 覆盖五种元字符", () => {
        expect(escapeSheetHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    });
});
