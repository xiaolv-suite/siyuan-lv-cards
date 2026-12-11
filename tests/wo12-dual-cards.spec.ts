import { describe, expect, it } from "vitest";
import {
    DualCardError,
    assertDualCardIsolation,
    buildDualMarkerBlocks,
    commitDualCards,
    describeDualCardPlan,
    dualCardSourceID,
    parseDualCardMarkdown,
    planDualCards,
    planDualCardsFromSides,
    validateDualSides,
    verifyDualCardIsolation,
    type DualCardCommitIO,
} from "@/core/dual-cards";

interface FakeIO extends DualCardCommitIO {
    blocks: Array<{ blockID: string; markdown: string; parentID: string }>;
    sources: Array<{ blockID: string; direction: string; variantKey: string; sourceID: string; reviewSetIDs: string[] }>;
    removedBlocks: string[];
    removedSources: string[];
    failOnDirection?: string;
}

function makeIO(options: { failOnDirection?: string; abortAfterFirstBlock?: { signal: { aborted: boolean } } } = {}): FakeIO {
    let blockSeq = 0;
    let sourceSeq = 0;
    const io: FakeIO = {
        blocks: [],
        sources: [],
        removedBlocks: [],
        removedSources: [],
        failOnDirection: options.failOnDirection,
        async appendBlock(markdown: string, parentID: string) {
            blockSeq += 1;
            const blockID = `blk-${blockSeq}`;
            io.blocks.push({ blockID, markdown, parentID });
            if (options.abortAfterFirstBlock && blockSeq === 1) options.abortAfterFirstBlock.signal.aborted = true;
            return blockID;
        },
        async createSource(input) {
            if (io.failOnDirection === input.direction) throw new Error(`建源失败：${input.direction}`);
            io.sources.push({ ...input });
            sourceSeq += 1;
            return { sourceID: `src-${sourceSeq}`, cardIDs: [`card-${sourceSeq}`] };
        },
        async setBlockAttrs() {
            /* 属性写入不影响排期，测试只看块/源 */
        },
        async removeBlock(blockID) {
            io.removedBlocks.push(blockID);
        },
        async removeSource(sourceID) {
            io.removedSources.push(sourceID);
        },
        async enrollCards() {
            /* 入组由内核负责，测试不关心 */
        },
    };
    return io;
}

describe("WO-12 双向语法解析：:::/?? 严格识别，不误伤代码与三元表达式", () => {
    it("单行 `正面 ::: 背面` 识别为三重冒号双向卡", () => {
        expect(parseDualCardMarkdown("扩容 ::: 增加副本数")).toEqual({
            format: "triple-colon",
            front: "扩容",
            back: "增加副本数",
        });
    });

    it("`??` 独占一行时识别为多行双向卡，两侧各成段", () => {
        const md = "什么是闭包？\n??\n函数与其词法环境的组合";
        expect(parseDualCardMarkdown(md)).toEqual({
            format: "double-question",
            front: "什么是闭包？",
            back: "函数与其词法环境的组合",
        });
    });

    it("`std::vector`、`a ? b : c`、代码块里的分隔符一律不解析", () => {
        expect(parseDualCardMarkdown("std::vector 是动态数组")).toBeNull();
        expect(parseDualCardMarkdown("const x = a ? b : c;")).toBeNull();
        expect(parseDualCardMarkdown("```\nA ::: B\n```")).toBeNull();
        expect(parseDualCardMarkdown("`A ::: B`")).toBeNull();
    });

    it("任一侧为空、两处 `:::`、`?` 单向都不算双向卡", () => {
        expect(parseDualCardMarkdown("A ::: ")).toBeNull();
        expect(parseDualCardMarkdown("::: B")).toBeNull();
        expect(parseDualCardMarkdown("A ::: B ::: C")).toBeNull();
        expect(parseDualCardMarkdown("A\n?\nB")).toBeNull();
    });
});

describe("WO-12 正反双卡计划：互为镜像、排期独立", () => {
    const plan = planDualCards("扩容 ::: 增加副本数");

    it("两张卡内容互为镜像，方向键互不相同", () => {
        expect(plan.cards).toHaveLength(2);
        const [forward, reverse] = plan.cards;
        expect(forward.direction).toBe("forward");
        expect(reverse.direction).toBe("reverse");
        expect(forward.variantKey).toBe("lv-dual:forward");
        expect(reverse.variantKey).toBe("lv-dual:reverse");
        expect(forward.front).toBe("扩容");
        expect(forward.answer).toBe("增加副本数");
        expect(reverse.front).toBe("增加副本数");
        expect(reverse.answer).toBe("扩容");
    });

    it("正向卡只遮蔽背面、反向卡只遮蔽正面（互不串答案）", () => {
        const [forward, reverse] = plan.cards;
        expect(forward.questionMarkdown).toBe("扩容 ==增加副本数==");
        expect(reverse.questionMarkdown).toBe("增加副本数 ==扩容==");
        expect(forward.questionMarkdown).not.toBe(reverse.questionMarkdown);
        expect(verifyDualCardIsolation(plan)).toEqual({ ok: true, issues: [] });
    });

    it("多行 `??` 卡逐行遮蔽背面，正面保持整段可读", () => {
        const multi = planDualCards("什么是闭包？\n??\n函数与其词法环境的组合\n可以捕获外部变量");
        const [forward, reverse] = multi.cards;
        expect(forward.questionMarkdown).toBe(
            "什么是闭包？\n==函数与其词法环境的组合==\n==可以捕获外部变量==",
        );
        expect(reverse.questionMarkdown.startsWith("函数与其词法环境的组合")).toBe(true);
        expect(verifyDualCardIsolation(multi).ok).toBe(true);
    });

    it("正反面内容相同会被拒绝（否则两张卡互为泄题）", () => {
        expect(() => planDualCards("同一个概念 ::: 同一个概念")).toThrow(DualCardError);
        expect(() => planDualCards("同一个概念 ::: 同一个概念")).toThrow(/正反面内容相同/);
    });

    it("列表/标题/块级公式等块级内容被拒绝并说明原因", () => {
        expect(validateDualSides("- 第一条", "答案")).toContain("正面含列表/标题/引述/表格/代码块标记：双向卡暂只支持行内内容");
        expect(() => planDualCards("## 标题 ::: 答案")).toThrow(/双向卡暂只支持行内内容/);
        expect(() => planDualCards("概念 ::: $$a=b$$")).toThrow(/块级公式/);
    });

    it("正面里出现背面明文时防串答案校验失败", () => {
        const leaky = planDualCards("扩容增加副本数 ::: 增加副本数");
        const verdict = verifyDualCardIsolation(leaky);
        expect(verdict.ok).toBe(false);
        expect(verdict.issues.join("")).toContain("正向卡正面出现答案明文");
        expect(() => assertDualCardIsolation(leaky)).toThrow(DualCardError);
    });

    it("不是双向语法时抛错而不是静默制卡", () => {
        expect(() => planDualCards("普通一句话")).toThrow(/不是双向卡语法/);
        expect(() => planDualCards("")).toThrow(DualCardError);
    });
});

describe("WO-12 双卡落库：两张独立卡源", () => {
    const plan = planDualCards("扩容 ::: 增加副本数");

    it("一次制卡 → 2 个派生块 + 2 个独立卡源 + 2 张卡", async () => {
        const io = makeIO();
        const result = await commitDualCards(io, plan, { parentID: "doc-1", deckID: "deck-1" });
        expect(result.created).toBe(true);
        expect(result.cards).toHaveLength(2);
        expect(result.blockIDs).toEqual(["blk-1", "blk-2"]);
        expect(io.blocks.map((b) => b.markdown)).toEqual([
            plan.cards[0].questionMarkdown,
            plan.cards[1].questionMarkdown,
        ]);
        expect(io.sources.map((s) => s.direction)).toEqual(["forward", "reverse"]);
        expect(io.sources[0].blockID).not.toBe(io.sources[1].blockID);
        expect(result.cards[0].cardIDs).toEqual(["card-1"]);
        expect(result.cards[1].cardIDs).toEqual(["card-2"]);
        expect(result.cards[0].sourceID).not.toBe(result.cards[1].sourceID);
        expect(io.sources.every((s) => s.reviewSetIDs.join() === "deck-1")).toBe(true);
    });

    it("卡源 ID 由派生块 + 方向确定（重跑不漂移、两张卡不会撞键）", () => {
        expect(dualCardSourceID("blk-1", "forward")).toBe("lv-dual-f-blk-1");
        expect(dualCardSourceID("blk-1", "reverse")).toBe("lv-dual-r-blk-1");
        expect(dualCardSourceID("blk-1", "forward")).not.toBe(dualCardSourceID("blk-1", "reverse"));
        expect(dualCardSourceID("", "forward")).toBe("");
    });

    it("第二张卡建源失败 → 删掉已建卡源与两个派生块，绝不留半成品", async () => {
        const io = makeIO({ failOnDirection: "reverse" });
        const result = await commitDualCards(io, plan, { parentID: "doc-1" });
        expect(result.created).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toContain("建源失败：reverse");
        expect(io.removedSources).toEqual(["src-1"]);
        expect(io.removedBlocks).toEqual(["blk-2", "blk-1"]);
    });

    it("取消（未开始）→ 0 写入、0 残留", async () => {
        const io = makeIO();
        const result = await commitDualCards(io, plan, { parentID: "doc-1", signal: { aborted: true } });
        expect(result).toMatchObject({ created: false, cards: [], blockIDs: [], rolledBack: false });
        expect(io.blocks).toEqual([]);
        expect(io.sources).toEqual([]);
    });

    it("中途取消 → 回滚已落块", async () => {
        const signal = { aborted: false };
        const io = makeIO({ abortAfterFirstBlock: { signal } });
        const result = await commitDualCards(io, plan, { parentID: "doc-1", signal });
        expect(result.created).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(io.removedBlocks).toEqual(["blk-1"]);
    });

    it("缺少落块文档时拒绝执行", async () => {
        const io = makeIO();
        const result = await commitDualCards(io, plan, { parentID: "" });
        expect(result.created).toBe(false);
        expect(result.error).toContain("parentID 不能为空");
        expect(io.blocks).toEqual([]);
    });

    it("describeDualCardPlan 标出双向语法与两张独立卡", () => {
        expect(describeDualCardPlan(plan)).toContain("`:::` 双向卡");
        expect(describeDualCardPlan(plan)).toContain("正反 2 张独立排期");
    });
});

describe("WO-12 收口：标记符扫描命中 ::: / ?? 时直接产出两块计划", () => {
    it("planDualCardsFromSides 不经解析也能出镜像两张（多行内容同样成立）", () => {
        const plan = planDualCardsFromSides("什么是闭包？\n可以捕获外部变量", "函数与其词法环境的组合", "double-question");
        expect(plan.format).toBe("double-question");
        expect(plan.cards[0].front).toBe("什么是闭包？\n可以捕获外部变量");
        expect(plan.cards[1].front).toBe("函数与其词法环境的组合");
        // 多行内容时遮蔽答案另起一行（`==` 是行内标记，不能横跨换行）
        expect(plan.cards[0].questionMarkdown).toBe("什么是闭包？\n可以捕获外部变量\n==函数与其词法环境的组合==");
        expect(plan.cards[1].questionMarkdown).toBe("函数与其词法环境的组合\n==什么是闭包？==\n==可以捕获外部变量==");
        expect(verifyDualCardIsolation(plan).ok).toBe(true);
    });

    it("buildDualMarkerBlocks 返回两个互不相同、各自遮蔽一侧的派生块", () => {
        const built = buildDualMarkerBlocks("扩容", "增加副本数");
        expect(built).not.toBeNull();
        expect(built!.blocks).toEqual(["扩容 ==增加副本数==", "增加副本数 ==扩容=="]);
        expect(built!.directions).toEqual(["forward", "reverse"]);
        expect(built!.variantKeys).toEqual(["lv-dual:forward", "lv-dual:reverse"]);
        expect(built!.blocks[0]).not.toBe(built!.blocks[1]);
    });

    it("不适用时返回 null（让标记扫描退回单卡，而不是整批失败）", () => {
        expect(buildDualMarkerBlocks("同一个概念", "同一个概念")).toBeNull();
        expect(buildDualMarkerBlocks("- 列表项", "答案")).toBeNull();
        expect(buildDualMarkerBlocks("概念", "$$a=b$$")).toBeNull();
        expect(buildDualMarkerBlocks("扩容增加副本数", "增加副本数")).toBeNull();
        expect(buildDualMarkerBlocks("", "答案")).toBeNull();
    });
});
