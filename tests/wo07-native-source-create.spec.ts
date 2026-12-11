import { describe, expect, it } from "vitest";
import {
    NativeSourceCreateError,
    applyNativeMarkReview,
    buildAdvancedSourcePayload,
    buildBasicSourcePayload,
    canCreateBasicSourceForBlocks,
    extractCreatedCardIDs,
    previewNativeMarkReview,
    resolveAdvancedModeForSource,
    validateAdvancedInput,
} from "@/api/native-source-create";

describe("WO-07 原生基础卡 createBasicSource 载荷", () => {
    it("默认双向、去重块与卡组，字段与 3.9 原生对话框一致", () => {
        const payload = buildBasicSourcePayload({
            sourceID: "src-1",
            blockIDs: ["blk-1", "blk-1", " blk-2 "],
            reviewSetIDs: ["set-1", "set-1"],
            operationID: "op-1",
            createdAt: 42,
        });
        expect(payload).toEqual({
            sourceID: "src-1",
            blockIDs: ["blk-1", "blk-2"],
            direction: "bidirectional",
            reviewSetIDs: ["set-1"],
            operationID: "op-1",
            createdAt: 42,
        });
    });

    it("支持 forward/reverse/closed 三种原生方向", () => {
        for (const direction of ["forward", "reverse", "closed"] as const) {
            expect(buildBasicSourcePayload({ sourceID: "s", blockIDs: ["b"], direction }).direction).toBe(direction);
        }
    });

    it("拒绝非法方向与空块（原生枚举之外一律不猜）", () => {
        expect(() => buildBasicSourcePayload({ sourceID: "s", blockIDs: ["b"], direction: "both" as any }))
            .toThrow(NativeSourceCreateError);
        expect(() => buildBasicSourcePayload({ sourceID: "s", blockIDs: [] })).toThrow(/blockIDs 不能为空/);
        expect(() => buildBasicSourcePayload({ sourceID: "", blockIDs: ["b"] })).toThrow(/sourceID/);
    });

    it("多块合并可直接走基础卡（连超级块都免改原文）", () => {
        expect(canCreateBasicSourceForBlocks(["a", "b", "c"])).toBe(true);
        expect(canCreateBasicSourceForBlocks(["  ", ""])).toBe(false);
    });
});

describe("WO-07 原生高级卡 createAdvancedSource 载荷", () => {
    it("cloze 只需块与模式，不带无关字段", () => {
        const payload = buildAdvancedSourcePayload({
            sourceID: "src-2",
            blockIDs: ["blk-1"],
            mode: "cloze",
            operationID: "op-2",
            createdAt: 7,
        });
        expect(payload).toMatchObject({ sourceID: "src-2", mode: "cloze", blockIDs: ["blk-1"], operationID: "op-2", createdAt: 7 });
        expect(payload).not.toHaveProperty("correctOptionIndexes");
        expect(payload).not.toHaveProperty("typedConfig");
        expect(payload).not.toHaveProperty("imageConfig");
    });

    it("单选题带正确选项下标与默认乱序", () => {
        const payload = buildAdvancedSourcePayload({
            sourceID: "s",
            blockIDs: ["stem", "a", "b", "c"],
            mode: "choiceSingle",
            correctOptionIndexes: [1],
        });
        expect(payload.correctOptionIndexes).toEqual([1]);
        expect(payload.randomizeOptions).toBe(true);
    });

    it("选择题缺正确项 / 单选题多项 / 块不足全部拒绝", () => {
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a", "b", "c"], mode: "choiceSingle" }))
            .toContain("选择题必须指定至少 1 个正确选项下标");
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a", "b", "c"], mode: "choiceSingle", correctOptionIndexes: [0, 1] }))
            .toContain("单选题只能有 1 个正确选项下标");
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a", "b"], mode: "choiceMultiple", correctOptionIndexes: [0] }))
            .toContain("选择题至少需要 3 个块（题干 + 多个选项）");
    });

    it("打字卡填入与原生死值一致的 typedConfig 默认值", () => {
        const payload = buildAdvancedSourcePayload({
            sourceID: "s",
            blockIDs: ["q", "a"],
            mode: "typedAnswer",
        });
        expect(payload.typedConfig).toEqual({
            caseSensitive: false,
            ignoreDiacritics: false,
            fuzzyMaxDistance: undefined,
            fuzzyMaxRatio: 0.1,
            trimWhitespace: true,
            collapseWhitespace: true,
        });
    });

    it("多行卡要求 ≥2 块，图片遮挡卡要求单块 + imageConfig", () => {
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a"], mode: "multiLineAll" }))
            .toContain("多行卡至少需要 2 个块");
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a", "b"], mode: "imageOcclusion" }))
            .toEqual(expect.arrayContaining(["图片遮挡卡只能绑定 1 张图片块", "图片遮挡卡必须提供 imageConfig"]));
    });

    it("有序卡单块/多块两种模式都接受", () => {
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a"], mode: "orderedSingle" })).toEqual([]);
        expect(validateAdvancedInput({ sourceID: "s", blockIDs: ["a", "b"], mode: "orderedCards" })).toEqual([]);
    });

    it("编辑已有卡源时带 expectedRevisionID", () => {
        const payload = buildAdvancedSourcePayload({
            sourceID: "s", blockIDs: ["a"], mode: "cloze", expectedRevisionID: "rev-9",
        });
        expect(payload.expectedRevisionID).toBe("rev-9");
    });

    it("动态干扰项数量夹在 1..50", () => {
        const payload = buildAdvancedSourcePayload({
            sourceID: "s",
            blockIDs: ["stem", "a", "b", "c"],
            mode: "choiceMultiple",
            correctOptionIndexes: [0, 2],
            distractorQuery: { version: 1, root: { operator: "matchAll" } },
            dynamicDistractors: 999,
        });
        expect(payload.dynamicDistractors).toBe(50);
    });
});

describe("WO-07 已有原生卡源 → 编辑模式映射（与内核 md() 一致）", () => {
    it("逐类型映射", () => {
        expect(resolveAdvancedModeForSource({ sourceType: "ordered", modeHint: "orderedCards" })).toBe("orderedCards");
        expect(resolveAdvancedModeForSource({ sourceType: "ordered" })).toBe("orderedSingle");
        expect(resolveAdvancedModeForSource({ sourceType: "choice", generationConfig: { mode: "multiple" } })).toBe("choiceMultiple");
        expect(resolveAdvancedModeForSource({ sourceType: "choice", generationConfig: { mode: "single" } })).toBe("choiceSingle");
        expect(resolveAdvancedModeForSource({ sourceType: "multi-line", generationConfig: { revealMode: "steps" } })).toBe("multiLineSteps");
        expect(resolveAdvancedModeForSource({ sourceType: "multi-line" })).toBe("multiLineAll");
        expect(resolveAdvancedModeForSource({ sourceType: "typed-answer" })).toBe("typedAnswer");
        expect(resolveAdvancedModeForSource({ sourceType: "image-occlusion" })).toBe("imageOcclusion");
        expect(resolveAdvancedModeForSource({ sourceType: "cloze" })).toBe("cloze");
        expect(resolveAdvancedModeForSource(null)).toBe("cloze");
    });
});

describe("WO-07 标记复习切换（cloze/ordered 的 ==高亮== 是卡面唯一事实来源）", () => {
    it("非法模式与缺 confirmation 在发请求前就拒绝", async () => {
        await expect(previewNativeMarkReview({ sourceID: "s", blockID: "b", mode: "both" as any }))
            .rejects.toThrow(/未知标记复习模式/);
        await expect(previewNativeMarkReview({ sourceID: "", blockID: "b", mode: "together" }))
            .rejects.toThrow(/缺少 sourceID/);
        await expect(applyNativeMarkReview({ sourceID: "s", blockID: "b", mode: "individual", confirmation: "" }))
            .rejects.toThrow(/缺少 confirmation/);
    });
});

describe("WO-07 创建响应卡片 ID 抽取", () => {
    it("兼容 cards.created / cards.updated / cardIDs / revision 批三种返回", () => {
        expect(extractCreatedCardIDs({ cards: { created: ["c1", "c2"], updated: "bad" as any } })).toEqual(["c1", "c2"]);
        expect(extractCreatedCardIDs({ cardIDs: ["c3", "c3"] })).toEqual(["c3"]);
        expect(extractCreatedCardIDs({
            batch: { changes: [
                { revision: { entityType: "card", entityID: "c4" } },
                { revision: { entityType: "cardSource", entityID: "s1" } },
            ] },
        })).toEqual(["c4"]);
        expect(extractCreatedCardIDs(null)).toEqual([]);
    });
});
