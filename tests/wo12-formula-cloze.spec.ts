import { describe, expect, it } from "vitest";
import {
    FormulaClozeError,
    assertFormulaClozeAntiLeak,
    commitFormulaCloze,
    describeFormulaCloze,
    endsWithIncompleteCommand,
    estimateHoleEm,
    findFormulaSpans,
    isBracesBalanced,
    isDelimiterBalanced,
    planFormulaCloze,
    startsWithDanglingToken,
    stripFormulaClozeMarks,
    validateFormulaFragment,
    verifyFormulaClozeAntiLeak,
    type FormulaClozeCommitIO,
    type FormulaClozePlan,
} from "@/core/formula-cloze";

/** 取子串在原文中的偏移区间（测试里手写选区用，避免数字漂移） */
function select(markdown: string, fragment: string, occurrence = 0): { start: number; end: number } {
    let from = 0;
    for (let i = 0; i <= occurrence; i += 1) {
        from = markdown.indexOf(fragment, from);
    }
    if (from < 0) throw new Error(`fragment not found: ${fragment}`);
    return { start: from, end: from + fragment.length };
}

interface FakeIO extends FormulaClozeCommitIO {
    calls: string[];
    blocks: Array<{ blockID: string; markdown: string }>;
    sources: Array<{ blockIDs: string[]; mode: string; sourceID?: string; reviewSetIDs?: string[] }>;
    removedBlocks: string[];
    removedSources: string[];
}

function makeIO(options: { failSourceOnce?: boolean; abortAfterFirstBlock?: { signal: { aborted: boolean } } } = {}): FakeIO {
    let blockSeq = 0;
    let sourceSeq = 0;
    const io: FakeIO = {
        calls: [],
        blocks: [],
        sources: [],
        removedBlocks: [],
        removedSources: [],
        async appendBlock(markdown: string, parentID: string) {
            blockSeq += 1;
            const blockID = `blk-${blockSeq}`;
            io.calls.push(`append:${parentID}:${markdown}`);
            io.blocks.push({ blockID, markdown });
            if (options.abortAfterFirstBlock && blockSeq === 1) options.abortAfterFirstBlock.signal.aborted = true;
            return blockID;
        },
        async createSource(input) {
            io.calls.push(`source:${input.mode}:${input.blockIDs.join("+")}`);
            io.sources.push({ ...input });
            if (options.failSourceOnce) throw new Error("内核拒绝建源");
            sourceSeq += 1;
            return { sourceID: `src-${sourceSeq}`, cardIDs: [`card-${sourceSeq}`] };
        },
        async setBlockAttrs(blockID, attrs) {
            io.calls.push(`attrs:${blockID}:${Object.keys(attrs).join(",")}`);
        },
        async removeBlock(blockID) {
            io.removedBlocks.push(blockID);
        },
        async removeSource(sourceID) {
            io.removedSources.push(sourceID);
        },
        async enrollCards(cardIDs, deckID) {
            io.calls.push(`enroll:${deckID}:${cardIDs.join(",")}`);
        },
    };
    return io;
}

describe("WO-12 公式定位：只认公式体，不误伤代码/货币", () => {
    it("识别行内公式与块级公式，且互不重叠", () => {
        const md = "能量 $E = mc^2$ 与\n$$\n\\frac{a}{b} = c\n$$\n结束";
        const spans = findFormulaSpans(md);
        expect(spans).toHaveLength(2);
        expect(spans[0].kind).toBe("inline");
        expect(spans[0].body).toBe("E = mc^2");
        expect(spans[1].kind).toBe("block");
        expect(spans[1].body.trim()).toBe("\\frac{a}{b} = c");
        expect(spans[0].end).toBeLessThan(spans[1].start);
    });

    it("围栏代码块与行内代码里的 $ 不算公式", () => {
        const md = "```\n$a+b$\n```\n行内 `$x$` 也不是公式\n真公式 $y^2$";
        const spans = findFormulaSpans(md);
        expect(spans).toHaveLength(1);
        expect(spans[0].body).toBe("y^2");
    });

    it("转义 \\$ 与空白紧贴的伪公式被跳过", () => {
        expect(findFormulaSpans("价格 \\$100 与 $x$")).toHaveLength(1);
        expect(findFormulaSpans("价格 $ 100 元 $ 不是公式")).toHaveLength(0);
    });
});

describe("WO-12 LaTeX 片段安全校验", () => {
    it("花括号/\\left\\right/环境 配平判定", () => {
        expect(isBracesBalanced("\\frac{a}{b}")).toBe(true);
        expect(isBracesBalanced("\\frac{a}{b")).toBe(false);
        expect(isDelimiterBalanced("\\left(x\\right)")).toBe(true);
        expect(isDelimiterBalanced("\\left(x")).toBe(false);
        expect(endsWithIncompleteCommand("\\frac{a}")).toBe(true);
        expect(endsWithIncompleteCommand("\\frac{a}{b}")).toBe(false);
        expect(endsWithIncompleteCommand("x^")).toBe(true);
        expect(startsWithDanglingToken("^2")).toBe(true);
        expect(startsWithDanglingToken("x^2")).toBe(false);
    });

    it("片段越界/不完整时逐条报错（中文可读）", () => {
        expect(validateFormulaFragment("mc^2")).toEqual([]);
        expect(validateFormulaFragment("")).toContain("选区为空：请先在公式里选中要挖空的片段");
        expect(validateFormulaFragment("$mc$")).toContain("选区包含公式定界符 `$`：请只选公式内部的片段");
        expect(validateFormulaFragment("\\frac{a}{b")).toContain("选区花括号不配对（`{` / `}`）：请把选区扩到完整项");
        expect(validateFormulaFragment("\\frac{a}")).toContain("选区以半条 LaTeX 命令结尾（如 `\\frac{a}`）：请扩大选区");
    });
});

describe("WO-12 行内公式局部挖空（原生 cloze）", () => {
    const md = "能量方程 $E = mc^2$ 描述了质能关系";
    const plan = planFormulaCloze(md, select(md, "mc^2"));

    it("只挖选中片段：公式被切段、片段包进 == ==，且保留同一行上下文", () => {
        expect(plan.mode).toBe("cloze");
        expect(plan.answer).toBe("mc^2");
        expect(plan.before).toBe("E =");
        expect(plan.after).toBe("");
        // 同一行的题干文字要保留，否则公式卡会失去语义
        expect(plan.questionMarkdown).toBe("能量方程 $E =$ ==$mc^2$== 描述了质能关系");
        // cloze 同一份卡面：正反面共用同一 Markdown，由内核遮蔽/揭晓
        expect(plan.answerMarkdown).toBe(plan.questionMarkdown);
        expect(plan.warnings).toEqual([]);
    });

    it("正面（揭晓前）不出现答案明文，背后揭晓才出现", () => {
        expect(plan.frontText).toContain("［空］");
        expect(plan.frontText).toContain("能量方程");
        expect(plan.frontText).not.toContain("mc^2");
        expect(plan.backText).toContain("mc^2");
        expect(verifyFormulaClozeAntiLeak(plan)).toEqual({ ok: true, leaks: [] });
    });

    it("同一个片段在公式里重复出现时会判定泄题并中止", () => {
        const dup = "恒等式 $mc^2 + mc^2 = 2mc^2$";
        const leaky = planFormulaCloze(dup, select(dup, "mc^2"));
        const verdict = verifyFormulaClozeAntiLeak(leaky);
        expect(verdict.ok).toBe(false);
        expect(verdict.leaks.join("")).toContain("正面会重复泄露答案");
        expect(() => assertFormulaClozeAntiLeak(leaky)).toThrow(FormulaClozeError);
    });

    it("同一输入两次规划完全一致（可复现）", () => {
        expect(planFormulaCloze(md, select(md, "mc^2"))).toEqual(plan);
    });
});

describe("WO-12 跨数学项选区退回原生 typed-answer", () => {
    it("`^2` 悬空的选区自动改用打字卡，问题块源码不含答案", () => {
        const md = "$E = mc^2$";
        const plan = planFormulaCloze(md, select(md, "mc"));
        expect(plan.mode).toBe("typedAnswer");
        expect(plan.warnings.join("")).toContain("已自动改用原生打字卡");
        expect(plan.questionMarkdown).toContain("\\underline{\\hspace{");
        expect(plan.questionMarkdown).not.toContain("mc");
        expect(plan.answerMarkdown).toBe("$mc$");
        expect(verifyFormulaClozeAntiLeak(plan).ok).toBe(true);
    });

    it("块级公式只能打字卡：问题块保留整条公式 + 定宽空孔", () => {
        const md = "推导：\n$$\n\\frac{a}{b} = \\frac{c}{d}\n$$\n完毕";
        const plan = planFormulaCloze(md, select(md, "\\frac{c}{d}"));
        expect(plan.mode).toBe("typedAnswer");
        expect(plan.questionMarkdown.startsWith("$$")).toBe(true);
        expect(plan.questionMarkdown.endsWith("$$")).toBe(true);
        expect(plan.questionMarkdown).toContain("\\frac{a}{b} =");
        expect(plan.questionMarkdown).not.toContain("\\frac{c}{d}");
        expect(plan.answerMarkdown).toBe("$$\\frac{c}{d}$$");
        expect(verifyFormulaClozeAntiLeak(plan).ok).toBe(true);
    });

    it("强制 cloze 遇到不可安全拆分时报错并给出可操作原因", () => {
        const md = "$E = mc^2$";
        let error: unknown = null;
        try {
            planFormulaCloze(md, select(md, "mc"), { prefer: "cloze" });
        } catch (err) {
            error = err;
        }
        expect(error).toBeInstanceOf(FormulaClozeError);
        expect((error as FormulaClozeError).issues.join("")).toContain("悬空上下标");
    });

    it("空孔宽度按片段长度估算并 clamp 在 1–8em", () => {
        expect(estimateHoleEm("x")).toBeGreaterThanOrEqual(1);
        expect(estimateHoleEm("\\frac{a}{b}{c}{d}{e}{f}{g}{h}{i}{j}")).toBeLessThanOrEqual(8);
        expect(estimateHoleEm("\\frac{a}{b}")).toBe(4); // 命令折叠成 1 个字符后再算长度
    });
});

describe("WO-12 选区非法：明确拒绝而不是猜", () => {
    it("选区不在公式内部时报错", () => {
        const md = "普通文本 $x^2$ 尾巴";
        expect(() => planFormulaCloze(md, select(md, "普通文本"))).toThrow(FormulaClozeError);
        expect(() => planFormulaCloze(md, { start: 0, end: 1 })).toThrow(/只接受落在/);
    });

    it("选区把定界符一起选进来时报错", () => {
        const md = "$x^2$";
        expect(() => planFormulaCloze(md, { start: 0, end: md.length })).toThrow(/只接受落在/);
        expect(() => planFormulaCloze("$x^2$", { start: 1, end: 2 })).not.toThrow();
    });

    it("空内容/反向选区/越界都拒绝", () => {
        expect(() => planFormulaCloze("", { start: 0, end: 1 })).toThrow(/没有可挖空/);
        expect(() => planFormulaCloze("$x$", { start: 3, end: 2 })).toThrow(/选区不合法/);
        expect(() => planFormulaCloze("$x$", { start: 1, end: 99 })).toThrow(/选区不合法/);
    });
});

describe("WO-12 制卡落库：取消 0 残留与失败回滚", () => {
    const md = "$E = mc^2$";
    const plan: FormulaClozePlan = planFormulaCloze(md, select(md, "mc^2"));

    it("正常落库：1 个派生块 + 1 个原生 cloze 源 + 入组", async () => {
        const io = makeIO();
        const result = await commitFormulaCloze(io, plan, { parentID: "doc-1", deckID: "deck-1" });
        expect(result).toMatchObject({ created: true, rolledBack: false, cardIDs: ["card-1"] });
        expect(result.blockIDs).toEqual(["blk-1"]);
        expect(io.blocks[0].markdown).toBe(plan.questionMarkdown);
        expect(io.sources[0]).toMatchObject({ mode: "cloze", blockIDs: ["blk-1"], reviewSetIDs: ["deck-1"] });
        expect(io.calls).toContain("enroll:deck-1:card-1");
        expect(io.removedBlocks).toEqual([]);
    });

    it("打字卡落库：问题块 + 答案块 2 个块，1 个 typedAnswer 源", async () => {
        const typed = planFormulaCloze("$E = mc^2$", select("$E = mc^2$", "mc"), { prefer: "typed" });
        const io = makeIO();
        const result = await commitFormulaCloze(io, typed, { parentID: "doc-2" });
        expect(result.created).toBe(true);
        expect(result.blockIDs).toEqual(["blk-1", "blk-2"]);
        expect(io.blocks.map((b) => b.markdown)).toEqual([typed.questionMarkdown, typed.answerMarkdown]);
        expect(io.sources[0]).toMatchObject({ mode: "typedAnswer", blockIDs: ["blk-1", "blk-2"], reviewSetIDs: [] });
    });

    it("取消（未开始）→ 一次写入都不发生（0 残留）", async () => {
        const io = makeIO();
        const result = await commitFormulaCloze(io, plan, { parentID: "doc-1", signal: { aborted: true } });
        expect(result).toMatchObject({ created: false, rolledBack: false, cardIDs: [], blockIDs: [] });
        expect(io.calls).toEqual([]);
        expect(io.blocks).toEqual([]);
    });

    it("中途取消 → 已落块被删回，rolledBack 为 true", async () => {
        const signal = { aborted: false };
        const io = makeIO({ abortAfterFirstBlock: { signal } });
        const result = await commitFormulaCloze(io, plan, { parentID: "doc-1", signal });
        expect(result.created).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toBe("已取消");
        expect(io.removedBlocks).toEqual(["blk-1"]);
    });

    it("建源失败 → 先删卡源再删块，绝不留下孤儿块", async () => {
        const io = makeIO({ failSourceOnce: true });
        const result = await commitFormulaCloze(io, plan, { parentID: "doc-1" });
        expect(result.created).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toContain("内核拒绝建源");
        expect(io.removedBlocks).toEqual(["blk-1"]);
        expect(io.removedSources).toHaveLength(1);
        expect(io.removedSources[0]).toContain("lv-fcloze-c-blk-1");
    });

    it("缺少落块文档时拒绝执行（不会写到用户原文文档）", async () => {
        const io = makeIO();
        const result = await commitFormulaCloze(io, plan, { parentID: "  " });
        expect(result.created).toBe(false);
        expect(result.error).toContain("parentID 不能为空");
        expect(io.blocks).toEqual([]);
    });

    it("卡源 ID 由派生块确定（重跑不漂移）", async () => {
        const firstIO = makeIO();
        const secondIO = makeIO();
        await commitFormulaCloze(firstIO, plan, { parentID: "doc-1" });
        await commitFormulaCloze(secondIO, plan, { parentID: "doc-1" });
        expect(firstIO.sources[0].sourceID).toBe("lv-fcloze-c-blk-1");
        expect(secondIO.sources[0].sourceID).toBe(firstIO.sources[0].sourceID);
        expect(describeFormulaCloze(plan)).toContain("原生挖空");
    });
});

describe("WO-12 展示辅助", () => {
    it("stripFormulaClozeMarks 只抹遮蔽不改其他文本", () => {
        expect(stripFormulaClozeMarks("$E =$ ==$mc^2$==")).toBe("E = ［空］");
        expect(stripFormulaClozeMarks("$a + b$")).toBe("a + b");
    });

    it("describeFormulaCloze 区分公式层级与卡型", () => {
        const md = "$$\na = b\n$$";
        const typed = planFormulaCloze(md, select(md, "a"));
        expect(describeFormulaCloze(typed)).toContain("块级公式");
        expect(describeFormulaCloze(typed)).toContain("原生打字卡");
    });
});
