import { describe, expect, it, vi } from "vitest";
import { parseRoutedCards } from "../src/core/ai/workflow/card-type-router";
import {
    buildRoutedCardMarker,
    commitRoutedCards,
    describeCommitOutcome,
    routedSourceID,
    withMarker,
    type NativeCommitIO,
} from "../src/core/ai/workflow/native-commit";

function draftsOf(items: unknown[]) {
    const parsed = parseRoutedCards(JSON.stringify(items));
    expect(parsed.rejected).toEqual([]);
    return parsed.cards;
}

interface Harness {
    io: NativeCommitIO;
    blocks: { id: string; markdown: string; attrs: Record<string, string> }[];
    calls: string[];
    removedSources: string[];
    removedBlocks: string[];
    enroll: { cardIDs: string[]; deckID: string }[];
    pluginInputs: any[];
}

function makeHarness(options: {
    failAdvancedAt?: number;
    failEnroll?: boolean;
    hasSource?: boolean;
} = {}): Harness {
    const blocks: Harness["blocks"] = [];
    const calls: string[] = [];
    const removedSources: string[] = [];
    const removedBlocks: string[] = [];
    const enroll: Harness["enroll"] = [];
    const pluginInputs: any[] = [];
    let seq = 0;
    let advancedCount = 0;
    const io: NativeCommitIO = {
        ensureDoc: async () => "doc-1",
        appendBlock: async (markdown: string) => {
            const id = `block-${++seq}`;
            blocks.push({ id, markdown, attrs: {} });
            calls.push(`append:${id}`);
            return id;
        },
        setBlockAttrs: async (id, attrs) => {
            const target = blocks.find(block => block.id === id);
            if (target) target.attrs = { ...target.attrs, ...attrs };
            calls.push(`attrs:${id}`);
        },
        findBlockByMarker: async (marker: string) => {
            const hit = blocks.find(block => block.markdown.includes(marker));
            return hit?.id ?? "";
        },
        hasCardSource: async () => options.hasSource === true,
        createBasic: async ({ sourceID, blockIDs }) => {
            calls.push(`basic:${sourceID}`);
            return { sourceID, cardIDs: [`card-basic-${blockIDs.length}`] };
        },
        createAdvanced: async ({ sourceID, blockIDs, mode }) => {
            advancedCount += 1;
            calls.push(`advanced:${mode}`);
            if (options.failAdvancedAt === advancedCount) throw new Error("建源失败");
            return { sourceID, cardIDs: [`card-adv-${mode}-${blockIDs.length}`] };
        },
        createPlugin: async (input) => {
            pluginInputs.push(input);
            calls.push(`plugin:${input.typeName}`);
            return { sourceID: `src-${input.typeName}`, cardIDs: [`card-${input.typeName}`] };
        },
        enrollCards: async (cardIDs, deckID) => {
            if (options.failEnroll) throw new Error("入组失败");
            enroll.push({ cardIDs: [...cardIDs], deckID });
            calls.push(`enroll:${deckID}`);
        },
        enrollQuick: async (blockIDs, deckID) => {
            calls.push(`quick:${blockIDs.join(",")}:${deckID}`);
            enroll.push({ cardIDs: [`quick-${blockIDs[0]}`], deckID });
        },
        removeSource: async (sourceID) => { removedSources.push(sourceID); },
        removeBlock: async (blockID) => { removedBlocks.push(blockID); },
    };
    return { io, blocks, calls, removedSources, removedBlocks, enroll, pluginInputs };
}

const mixedDrafts = () => draftsOf([
    { type: "qa", q: "什么是间隔重复？", a: "在遗忘临界点复习" },
    { type: "cloze", text: "思源原生挖空用 ==双等号== 标记" },
    { type: "choice", stem: "3.9 原生高级卡包含？", options: ["挖空", "选择", "有序", "表格"], correctOptionIndexes: [0, 1, 2] },
    { type: "ordered", items: ["先摘录", "再确认", "最后转卡"] },
    { type: "superblock", blocks: ["题面块", "答案块"] },
    { type: "attr-qa", q: "当前调度器？", a: "FSRS" },
]);

describe("WO-08 卡片入库：多卡型直出原生卡源", () => {
    it("六种卡型分别走原生创建通道（basic/advanced/plugin）并保留标记", async () => {
        const harness = makeHarness();
        const drafts = mixedDrafts();
        const outcome = await commitRoutedCards(drafts, harness.io, { jobId: "job-1", deckID: "deck-1" });

        expect(outcome.failed).toEqual([]);
        expect(outcome.created.map(item => item.type)).toEqual(["qa", "cloze", "choice", "ordered", "superblock", "attr-qa"]);
        expect(outcome.cardKeys).toEqual(drafts.map(draft => draft.key));

        // 每个首块都带作业标记（续跑幂等的唯一依据）
        for (const draft of drafts) {
            const marker = buildRoutedCardMarker("job-1", draft.key);
            const block = harness.blocks.find(item => item.markdown.startsWith(marker));
            expect(block).toBeTruthy();
        }
        // 问答走既有双轨网关（幂等复用），其余按卡型
        expect(harness.calls.filter(call => call.startsWith("quick:"))).toHaveLength(1);
        expect(harness.calls).toContain("advanced:cloze");
        expect(harness.calls).toContain("advanced:choiceMultiple");
        expect(harness.calls).toContain("advanced:orderedSingle");
        expect(harness.calls).toContain("basic:" + routedSourceID("job-1", drafts[4].key));
        expect(harness.pluginInputs).toHaveLength(1);
        expect(harness.pluginInputs[0]).toMatchObject({ typeName: "attr-qa", reviewSetIDs: ["deck-1"] });
        expect(harness.pluginInputs[0].pluginData.question).toBe("当前调度器？");
        // attr-qa 的块属性写入（原生卡源渲染只读 pluginData，块属性供编辑入口推导）
        const attrBlock = harness.blocks.find(block => block.id === outcome.created[5].blockIDs[0]);
        expect(attrBlock?.attrs["custom-lv-question"]).toBe("当前调度器？");
        expect(attrBlock?.attrs["custom-lv-ai-card"]).toBe("true");
        // 选择题的选项块数 = 题干 + 4 个选项
        const choice = outcome.created.find(item => item.type === "choice")!;
        expect(choice.blockIDs).toHaveLength(5);
        expect(outcome.created.find(item => item.type === "ordered")!.blockIDs).toHaveLength(3);
    });

    it("续跑幂等：已有块 + 已有卡源时跳过，不重复落块/建源", async () => {
        const first = makeHarness();
        const drafts = draftsOf([
            { type: "qa", q: "问题一", a: "答案一" },
            { type: "cloze", text: "题干 ==答案== 收尾" },
        ]);
        const initial = await commitRoutedCards(drafts, first.io, { jobId: "job-2", deckID: "deck-2" });
        expect(initial.created).toHaveLength(2);

        // 第二次用同一份块（标记命中）+ hasCardSource=true 的 IO
        const blocksSnapshot: typeof first.blocks = [];
        const second: NativeCommitIO = {
            ...first.io,
            findBlockByMarker: async (marker: string) => first.blocks.find(block => block.markdown.includes(marker))?.id ?? "",
            hasCardSource: async () => true,
            appendBlock: async () => {
                throw new Error("不应再次落块");
            },
            createAdvanced: async () => {
                throw new Error("不应再次建源");
            },
            createBasic: async () => {
                throw new Error("不应再次建源");
            },
            createPlugin: async () => {
                throw new Error("不应再次建源");
            },
        };
        const repeat = await commitRoutedCards(drafts, second, { jobId: "job-2", deckID: "deck-2", skipKeys: initial.cardKeys });
        expect(repeat.created).toHaveLength(0);
        expect(repeat.failed).toHaveLength(0);
        expect(repeat.skipped.map(item => item.key).sort()).toEqual(drafts.map(draft => draft.key).sort());
        expect(blocksSnapshot).toHaveLength(0);
    });

    it("块已存在但卡源缺失时只补建源（不重复落块）", async () => {
        const harness = makeHarness();
        const drafts = draftsOf([{ type: "cloze", text: "题干 ==答案== 收尾" }]);
        const initial = await commitRoutedCards(drafts, harness.io, { jobId: "job-3", deckID: "deck-3" });
        const blockCount = harness.blocks.length;
        const repaired = await commitRoutedCards(drafts, { ...harness.io, hasCardSource: async () => false }, { jobId: "job-3", deckID: "deck-3" });
        expect(harness.blocks.length).toBe(blockCount);
        expect(repaired.created).toHaveLength(1);
        expect(repaired.created[0].blockIDs).toEqual(initial.created[0].blockIDs);
    });

    it("建源失败时回滚本次新建的块并计入 failed（不中断其余卡）", async () => {
        const harness = makeHarness({ failAdvancedAt: 1 });
        const drafts = draftsOf([
            { type: "cloze", text: "第一张 ==甲== 卡" },
            { type: "qa", q: "第二张问题", a: "第二张答案" },
        ]);
        const outcome = await commitRoutedCards(drafts, harness.io, { jobId: "job-4", deckID: "deck-4" });
        expect(outcome.failed).toHaveLength(1);
        expect(outcome.failed[0].type).toBe("cloze");
        expect(harness.removedBlocks).toEqual(outcome.failed[0].blockIDs);
        expect(outcome.created).toHaveLength(1);
        expect(outcome.created[0].type).toBe("qa");
        expect(outcome.cardKeys).toEqual([drafts[1].key]);
    });

    it("入组失败时回滚已建卡源（不留有源无组半成品）", async () => {
        const harness = makeHarness({ failEnroll: true });
        const drafts = draftsOf([{ type: "superblock", blocks: ["题面", "答案"] }]);
        const outcome = await commitRoutedCards(drafts, harness.io, { jobId: "job-5", deckID: "deck-5" });
        expect(outcome.failed).toHaveLength(1);
        expect(harness.removedSources).toHaveLength(1);
        expect(harness.removedSources[0]).toBe(routedSourceID("job-5", drafts[0].key));
        expect(harness.removedBlocks).toEqual(outcome.failed[0].blockIDs);
    });

    it("onlyKeys 只入库指定卡；取消信号立即停手", async () => {
        const harness = makeHarness();
        const drafts = mixedDrafts();
        const only = [drafts[0].key, drafts[3].key];
        const outcome = await commitRoutedCards(drafts, harness.io, { jobId: "job-6", deckID: "deck-6", onlyKeys: only });
        expect(outcome.created.map(item => item.key)).toEqual(only);

        const controller = new AbortController();
        controller.abort();
        const second = makeHarness();
        const after = await commitRoutedCards(drafts, second.io, { jobId: "job-8", deckID: "deck-8", signal: controller.signal });
        expect(after.created).toEqual([]);
        expect(after.failed).toEqual([]);
        expect(second.blocks).toEqual([]);
    });

    it("标记与源 ID 生成规则稳定（重试不漂移）", () => {
        expect(buildRoutedCardMarker("job-1", "abc")).toBe("<!-- lv-ai:job-1:abc -->");
        expect(buildRoutedCardMarker("job 带 空格/符号", "abc")).toBe("<!-- lv-ai:job:abc -->");
        expect(withMarker("正文", "<!-- x -->")).toBe("<!-- x -->\n正文");
        expect(withMarker("<!-- x -->\n正文", "<!-- x -->")).toBe("<!-- x -->\n正文");
        expect(routedSourceID("job-1", "k")).toBe(routedSourceID("job-1", "k"));
        expect(routedSourceID("job-1", "k")).not.toBe(routedSourceID("job-1", "k2"));
        expect(describeCommitOutcome({ docID: "d", created: [{}, {}] as any, skipped: [{}] as any, failed: [], cardKeys: [] })).toContain("已建 2 张");
    });
});
