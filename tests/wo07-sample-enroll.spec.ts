import { beforeEach, describe, expect, it, vi } from "vitest";

const v2 = vi.hoisted(() => ({
    entity: null as any,
    entities: new Map<string, any>(),
    presets: { entities: [] as any[], defaultPresetID: "" },
    preview: { cardIDs: [] as string[], total: 0 },
    cards: [] as any[],
    mutations: [] as any[],
    startSession: vi.fn(),
    startSessionImpl: null as null | (() => Promise<any>),
}));

vi.mock("@/api/v2-client", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("@/api/v2-client");
    return {
        ...actual,
        getFlashcardEntity: vi.fn(async (payload: any) => v2.entities.get(payload?.entityID) ?? v2.entity),
        previewFlashcardReviewSet: vi.fn(async () => v2.preview),
        queryFlashcards: vi.fn(async () => ({ cards: v2.cards })),
        listFlashcardEntities: vi.fn(async (payload: any) =>
            payload?.entityType === "schedulerPreset" ? v2.presets : { entities: [] }),
        mutateFlashcardEntities: vi.fn(async (payload: any) => {
            v2.mutations.push(payload);
            return { revisions: payload.mutations };
        }),
        startFlashcardSession: vi.fn(async () => {
            if (v2.startSessionImpl) return await v2.startSessionImpl();
            return { session: { id: "session-1" } };
        }),
        getFlashcardSessionQueue: vi.fn(async () => ({ cards: [] })),
    };
});

import {
    buildAttrQaSamplePayload,
    buildExamQuizSamplePayload,
    buildSequenceSamplePayload,
    enrollSampleBlocksByKind,
    resolveSampleEnrollRoute,
    type SampleBlockSnapshot,
    type SampleEnrollDeps,
} from "@/core/workspace-samples";
import { ensureV2ReviewSetPreset } from "@/api/v2-adapter";

describe("WO-07 示例卡按卡型路由（kind → 创建通道）", () => {
    it("普通块卡/双向/分隔符/代码/公式/表格/备注仍走 quick", () => {
        for (const kind of ["qa", "bidi-a", "bidi-b", "delimited", "delimited-triple", "code", "formula", "table", "memo"]) {
            expect(resolveSampleEnrollRoute(kind)).toEqual({ channel: "quick" });
        }
    });

    it("挖空族与填空题走 advanced(cloze)（单块 ==高亮== 就是唯一事实来源）", () => {
        for (const kind of ["cloze", "cloze-single", "cloze-group", "superblock-cloze", "fill"]) {
            expect(resolveSampleEnrollRoute(kind)).toEqual({ channel: "advanced", mode: "cloze" });
        }
    });

    it("超级块问答走 basic（绑子块，不动原文）", () => {
        expect(resolveSampleEnrollRoute("superblock")).toEqual({ channel: "basic", direction: "forward" });
        expect(resolveSampleEnrollRoute("superblock-row")).toEqual({ channel: "basic", direction: "forward" });
    });

    it("真题三型走 exam-quiz 插件卡型（单块零拷贝，不复制题库原文）", () => {
        for (const kind of ["choice-single", "choice-multi", "judge"]) {
            expect(resolveSampleEnrollRoute(kind)).toEqual({ channel: "plugin", typeName: "exam-quiz" });
        }
    });

    it("属性问答走 attr-qa；custom-lv-bidi=true 时带 dual 双模板", () => {
        expect(resolveSampleEnrollRoute("attr-direct")).toEqual({ channel: "plugin", typeName: "attr-qa", dual: false });
        expect(resolveSampleEnrollRoute("attr-dual", { "custom-lv-bidi": "true" }))
            .toEqual({ channel: "plugin", typeName: "attr-qa", dual: true });
    });

    it("阶梯列表走 sequence 插件卡型；遮挡走 occlusion 通道", () => {
        expect(resolveSampleEnrollRoute("sequence")).toEqual({ channel: "plugin", typeName: "sequence" });
        expect(resolveSampleEnrollRoute("occlusion-svg")).toEqual({ channel: "occlusion" });
    });

    it("无 kind 的存量块按属性兜底判定", () => {
        expect(resolveSampleEnrollRoute("", { "custom-exam-type": "multiple" })).toEqual({ channel: "plugin", typeName: "exam-quiz" });
        expect(resolveSampleEnrollRoute("", { "custom-lv-card-type": "cloze" })).toEqual({ channel: "advanced", mode: "cloze" });
        expect(resolveSampleEnrollRoute("", { "custom-lv-attr-subtype": "direct" })).toEqual({ channel: "plugin", typeName: "attr-qa", dual: false });
        expect(resolveSampleEnrollRoute("", { "custom-lv-card-type": "sequence" })).toEqual({ channel: "plugin", typeName: "sequence" });
        expect(resolveSampleEnrollRoute("", {})).toEqual({ channel: "quick" });
    });
});

function block(partial: Partial<SampleBlockSnapshot> & { id: string }): SampleBlockSnapshot {
    return { kind: "", markdown: "", type: "p", attrs: {}, childIDs: [], ...partial };
}

describe("WO-07 示例卡 pluginData 构造（单块零拷贝）", () => {
    it("attr-direct：题干取正文、答案取块属性", () => {
        const payload = buildAttrQaSamplePayload(block({
            id: "b1",
            kind: "attr-direct",
            markdown: "示例 · 属性问答（direct）：小驴闪卡把复习调度交给谁？",
            attrs: { "custom-lv-answer": "思源内核的 FSRS 调度器", "custom-lv-attr-subtype": "direct" },
        }));
        expect(payload.question).toBe("小驴闪卡把复习调度交给谁？");
        expect(payload.answer).toBe("思源内核的 FSRS 调度器");
        expect(payload.textFallback).toContain("小驴闪卡把复习调度交给谁？");
    });

    it("attr-recite：题干取 custom-riff-title、答案取正文全文", () => {
        const body = "FSRS 的四个核心状态是未学习、学习、复习、悬置。";
        const payload = buildAttrQaSamplePayload(block({
            id: "b2",
            kind: "attr-recite",
            markdown: body,
            attrs: { "custom-riff-title": "复述 FSRS 的四个核心状态", "custom-lv-hint": "四个状态" },
        }));
        expect(payload.question).toBe("复述 FSRS 的四个核心状态");
        expect(payload.answer).toContain("未学习");
        expect(payload.hint).toBe("四个状态");
    });

    it("exam-quiz 单选：解析出选项与正确项，且只存 blockID 引用", () => {
        const payload = buildExamQuizSamplePayload(block({
            id: "b3",
            kind: "choice-single",
            markdown: "示例 · 单选题：地球绕太阳一周需要多久？\nA. 1 天\nB. 30 天\nC. 365 天\n==正确答案：C==",
            attrs: { "custom-exam-type": "single", "custom-exam-answer": "C" },
        }));
        expect(payload.kind).toBe("single");
        expect(Array.isArray(payload.options)).toBe(true);
        expect((payload.options as any[]).length).toBeGreaterThanOrEqual(2);
        expect(payload.examRef).toEqual({ blockID: "b3" });
        expect(String(payload.stem)).toContain("地球绕太阳");
    });

    it("exam-quiz 判断题：judgeAnswer 由属性文本推导", () => {
        const payload = buildExamQuizSamplePayload(block({
            id: "b4",
            kind: "judge",
            markdown: "示例 · 判断题：FSRS 参数可自动拟合。\n==正确答案：对==",
            attrs: { "custom-exam-type": "judge", "custom-exam-answer": "对" },
        }));
        expect(payload.kind).toBe("judge");
        expect(payload.judgeAnswer).toBe(true);
    });

    it("sequence：要点来自列表块本身", () => {
        const payload = buildSequenceSamplePayload(block({
            id: "b5",
            kind: "sequence",
            type: "l",
            markdown: "* 建立 TCP 连接\n* 发送 HTTP 请求\n* 接收响应\n* 关闭连接",
            attrs: { "custom-riff-title": "HTTP 请求的四个阶段" },
        }));
        expect((payload.items as any[]).length).toBe(4);
        expect(payload.title).toBe("HTTP 请求的四个阶段");
    });
});

describe("WO-07 逐块入组（按通道落库 + 如实统计）", () => {
    function fakeDeps(overrides: Partial<SampleEnrollDeps> = {}) {
        const calls = { quick: [] as string[][], basic: [] as any[], advanced: [] as any[], plugin: [] as any[], occlusion: [] as string[] };
        const deps: SampleEnrollDeps = {
            readBlocks: vi.fn(async (ids: string[]) => ids.map(id => block({ id, kind: "qa" }))),
            existingBlocks: vi.fn(async () => new Set<string>()),
            ensureMembership: vi.fn(async () => undefined),
            quickEnroll: vi.fn(async (_deck: string, ids: string[]) => { calls.quick.push(ids); }),
            occlusionEnroll: vi.fn(async (blockID: string) => { calls.occlusion.push(blockID); return {}; }),
            createBasic: vi.fn(async (input: any) => { calls.basic.push(input); return { cardIDs: ["c-basic"] }; }),
            createAdvanced: vi.fn(async (input: any) => { calls.advanced.push(input); return { cardIDs: ["c-adv"] }; }),
            createPlugin: vi.fn(async (input: any) => { calls.plugin.push(input); return { cardIDs: ["c-p1", "c-p2"] }; }),
            newID: () => `id-${Math.random().toString(36).slice(2, 8)}`,
            ...overrides,
        };
        return { deps, calls };
    }

    it("混合 24 类：按通道分发，quick 合并一次提交，卡片数按实际生成累加", async () => {
        const ids = ["qa-1", "qa-2", "cloze-1", "sb-1", "choice-1", "attr-1", "seq-1", "occ-1"];
        const { deps, calls } = fakeDeps({
            readBlocks: vi.fn(async () => [
                block({ id: "qa-1", kind: "qa" }),
                block({ id: "qa-2", kind: "memo" }),
                block({ id: "cloze-1", kind: "cloze" }),
                block({ id: "sb-1", kind: "superblock", type: "s", childIDs: ["sb-c1", "sb-c2"] }),
                block({ id: "choice-1", kind: "choice-single", markdown: "示例 · 单选题：地球绕太阳公转一周大约需要多长时间？\nA. 1 天\nB. 30 天\nC. 365 天\nD. 10 年\n==正确答案：C==", attrs: { "custom-exam-type": "single", "custom-exam-answer": "C" } }),
                block({ id: "attr-1", kind: "attr-direct", markdown: "题干", attrs: { "custom-lv-answer": "答案" } }),
                block({ id: "seq-1", kind: "sequence", type: "l", markdown: "* 一\n* 二" }),
                block({ id: "occ-1", kind: "occlusion-svg" }),
            ]),
        });

        const result = await enrollSampleBlocksByKind("deck-1", ids, deps);

        expect(result.joined).toBe(8);
        expect(result.failed).toBe(0);
        expect(calls.quick).toEqual([["qa-1", "qa-2"]]);
        expect(calls.basic[0].blockIDs).toEqual(["sb-c1", "sb-c2"]);
        expect(calls.advanced[0]).toMatchObject({ blockIDs: ["cloze-1"], mode: "cloze", reviewSetIDs: ["deck-1"] });
        expect(calls.occlusion).toEqual(["occ-1"]);
        expect(calls.plugin.map((item: any) => item.typeName)).toEqual(["exam-quiz", "attr-qa", "sequence"]);
        expect(result.byChannel).toMatchObject({ existing: 0, quick: 2, basic: 1, advanced: 1, plugin: 3, occlusion: 1 });
        // quick 2 + basic 1 + advanced 1 + plugin 3×2 = 10
        expect(result.cards).toBe(10);
    });

    it("遮挡无图片资源时如实记为不可建，而不是静默成功", async () => {
        const { deps } = fakeDeps({
            readBlocks: vi.fn(async () => [block({ id: "occ-1", kind: "occlusion-svg" })]),
            occlusionEnroll: vi.fn(async () => { throw new Error("未找到图片资源（assetID）"); }),
        });
        const result = await enrollSampleBlocksByKind("deck-1", ["occ-1"], deps);
        expect(result.joined).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.skipped[0]).toMatchObject({ blockID: "occ-1", kind: "occlusion-svg" });
        expect(result.skipped[0].reason).toContain("assetID");
        expect(result.byChannel.unsupported).toBe(1);
    });

    it("单块建源失败只影响该块，其余继续（不整组回滚）", async () => {
        const { deps } = fakeDeps({
            readBlocks: vi.fn(async () => [
                block({ id: "attr-1", kind: "attr-direct", markdown: "题干", attrs: { "custom-lv-answer": "答案" } }),
                block({ id: "qa-1", kind: "qa" }),
                block({ id: "choice-1", kind: "choice-single", markdown: "无选项题面" }),
            ]),
        });
        const result = await enrollSampleBlocksByKind("deck-1", ["attr-1", "qa-1", "choice-1"], deps);
        expect(result.joined).toBe(2);
        expect(result.failed).toBe(1);
        expect(result.skipped[0].blockID).toBe("choice-1");
        expect(result.byChannel.quick).toBe(1);
    });

    it("quick 批量提交失败时把已计成功回滚成失败（不虚报）", async () => {
        const { deps } = fakeDeps({
            readBlocks: vi.fn(async () => [block({ id: "qa-1", kind: "qa" }), block({ id: "qa-2", kind: "qa" })]),
            quickEnroll: vi.fn(async () => { throw new Error("V2 createQuickSources returned 0 sources"); }),
        });
        const result = await enrollSampleBlocksByKind("deck-1", ["qa-1", "qa-2"], deps);
        expect(result.joined).toBe(0);
        expect(result.failed).toBe(2);
        expect(result.byChannel.quick).toBe(0);
        expect(result.skipped.map(item => item.blockID)).toEqual(["qa-1", "qa-2"]);
    });

    it("块已被删除时计入失败而非静默跳过", async () => {
        const { deps } = fakeDeps({ readBlocks: vi.fn(async () => []) });
        const result = await enrollSampleBlocksByKind("deck-1", ["gone-1"], deps);
        expect(result.failed).toBe(1);
        expect(result.skipped[0].reason).toContain("块不存在");
    });

    it("已有 V2 卡的块只补成员关系，不重复建源（重跑幂等）", async () => {
        const { deps, calls } = fakeDeps({
            readBlocks: vi.fn(async () => [
                block({ id: "qa-1", kind: "qa" }),
                block({ id: "choice-1", kind: "choice-single" }),
            ]),
            existingBlocks: vi.fn(async () => new Set(["qa-1", "choice-1"])),
        });
        const result = await enrollSampleBlocksByKind("deck-1", ["qa-1", "choice-1"], deps);
        expect(result.byChannel.existing).toBe(2);
        expect(result.joined).toBe(2);
        expect(result.cards).toBe(0);
        expect(calls.quick).toHaveLength(0);
        expect(calls.plugin).toHaveLength(0);
        expect(deps.ensureMembership).toHaveBeenCalledTimes(2);
    });

    it("空输入与空卡组直接返回空结果", async () => {
        const { deps } = fakeDeps();
        expect((await enrollSampleBlocksByKind("deck-1", [], deps)).joined).toBe(0);
        expect((await enrollSampleBlocksByKind("", ["a"], deps)).joined).toBe(0);
    });
});

describe("WO-07 空排期预设兜底（scheduler preset []）", () => {
    beforeEach(() => {
        v2.mutations.length = 0;
        v2.presets = { entities: [], defaultPresetID: "" };
        v2.preview = { cardIDs: [], total: 0 };
        v2.cards = [];
        v2.entities = new Map();
        v2.startSessionImpl = null;
    });

    it("给卡组内「预设为空」的卡源补默认预设（reviewSet 本身不接受该字段）", async () => {
        v2.presets = { entities: [{ entityID: "preset-default", deleted: false, payload: { name: "Default" } }], defaultPresetID: "" };
        v2.preview = { cardIDs: ["card-1", "card-2"], total: 2 };
        v2.cards = [
            { card: { id: "card-1", sourceID: "src-a" } },
            { card: { id: "card-2", sourceID: "src-b" } },
        ];
        v2.entities.set("src-a", { found: true, revision: { entityID: "src-a", revisionID: "rev-a", deleted: false, payload: { id: "src-a", sourceType: "block", defaultPresetID: "" } } });
        v2.entities.set("src-b", { found: true, revision: { entityID: "src-b", revisionID: "rev-b", deleted: false, payload: { id: "src-b", sourceType: "plugin:siyuan-lv-cards:sequence", defaultPresetID: "preset-existing" } } });

        const presetID = await ensureV2ReviewSetPreset("rs-1");

        expect(presetID).toBe("preset-default");
        expect(v2.mutations).toHaveLength(1);
        expect(v2.mutations[0].mutations[0]).toMatchObject({
            entityType: "cardSource",
            entityID: "src-a",
            expectedRevisionID: "rev-a",
            payload: { defaultPresetID: "preset-default" },
        });
    });

    it("卡组内所有源都已有预设时不写库（幂等）", async () => {
        v2.presets = { entities: [{ entityID: "preset-default", deleted: false, payload: { name: "Default" } }], defaultPresetID: "" };
        v2.preview = { cardIDs: ["card-1"], total: 1 };
        v2.cards = [{ card: { id: "card-1", sourceID: "src-a" } }];
        v2.entities.set("src-a", { found: true, revision: { entityID: "src-a", revisionID: "rev-a", deleted: false, payload: { defaultPresetID: "preset-x" } } });
        expect(await ensureV2ReviewSetPreset("rs-1")).toBe("");
        expect(v2.mutations).toHaveLength(0);
    });

    it("空卡组或无预设实体时返回空串且不写库", async () => {
        v2.presets = { entities: [], defaultPresetID: "" };
        expect(await ensureV2ReviewSetPreset("rs-1")).toBe("");
        v2.presets = { entities: [{ entityID: "preset-default", deleted: false, payload: { name: "Default" } }], defaultPresetID: "" };
        v2.preview = { cardIDs: [], total: 0 };
        expect(await ensureV2ReviewSetPreset("rs-1")).toBe("");
        expect(v2.mutations).toHaveLength(0);
    });
});