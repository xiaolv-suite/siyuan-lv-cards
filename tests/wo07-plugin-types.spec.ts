import { describe, expect, it, vi } from "vitest";
import {
    LV_PLUGIN_NAMESPACE,
    LV_PLUGIN_TYPE_NAMES,
    PLUGIN_DATA_MAX_BYTES,
    PLUGIN_DATA_VERSION,
    PluginTypeContractError,
    buildPluginSourcePayload,
    createLvFlashcardTypeRegistrations,
    createPluginCardSource,
    isLvPluginSourceType,
    isReverseVariant,
    normalizeAttrQaData,
    normalizeExamQuizData,
    normalizeSequenceData,
    parsePluginSourceType,
    pluginDataByteSize,
    pluginSourceTypeOf,
    readPluginData,
    registerLvFlashcardTypes,
    renderAttrQa,
    renderExamQuiz,
    renderSequence,
    runSyncAnswerCheck,
    validatePluginData,
    type FlashcardPluginRenderContext,
    type FlashcardPluginRenderModel,
    type FlashcardPluginTransport,
} from "@/api/v2-plugin-types";

function model(sourceType: string, pluginData: Record<string, unknown>, variantKey?: string): FlashcardPluginRenderModel {
    return {
        card: { id: "card-1", sourceID: "source-1", variantKey, variantData: { mode: "static" } },
        source: {
            id: "source-1",
            sourceType,
            pluginNamespace: LV_PLUGIN_NAMESPACE,
            pluginDataVersion: PLUGIN_DATA_VERSION,
            pluginData,
        },
        template: { generationRule: { mode: "static", variantKey: variantKey ?? "main" } },
    };
}

function ctx(sourceType: string, pluginData: Record<string, unknown>, variantKey?: string): FlashcardPluginRenderContext & {
    frontElement: HTMLElement;
    backElement: HTMLElement;
} {
    const frontElement = document.createElement("div");
    const backElement = document.createElement("div");
    return { sourceType, model: model(sourceType, pluginData, variantKey), frontElement, backElement };
}

describe("WO-07 插件卡型契约：命名与源类型", () => {
    it("按 namespace 拼出原生 sourceType，并保持三类卡型名不变", () => {
        expect(pluginSourceTypeOf("attr-qa")).toBe("plugin:siyuan-lv-cards:attr-qa");
        expect(LV_PLUGIN_TYPE_NAMES).toEqual(["attr-qa", "exam-quiz", "sequence"]);
    });

    it("拒绝不符合内核正则的卡型名", () => {
        expect(() => pluginSourceTypeOf("attr qa")).toThrow(PluginTypeContractError);
        expect(() => pluginSourceTypeOf("attr/qa")).toThrow(PluginTypeContractError);
    });

    it("反解 plugin:<ns>:<type> 并只认小驴命名空间", () => {
        expect(parsePluginSourceType("plugin:siyuan-lv-cards:exam-quiz")).toEqual({
            namespace: "siyuan-lv-cards",
            typeName: "exam-quiz",
        });
        expect(parsePluginSourceType("block")).toBeNull();
        expect(parsePluginSourceType("plugin:other:sequence")).toEqual({ namespace: "other", typeName: "sequence" });
        expect(isLvPluginSourceType("plugin:siyuan-lv-cards:sequence")).toBe(true);
        expect(isLvPluginSourceType("plugin:other:sequence")).toBe(false);
        expect(isLvPluginSourceType("plugin:siyuan-lv-cards:unknown")).toBe(false);
    });
});

describe("WO-07 插件卡源载荷：实测校验全部前移", () => {
    const base = {
        typeName: "attr-qa",
        schemaID: "schema-1",
        primaryRefID: "ref-1",
        pluginData: { textFallback: "Q：问题 A：答案", question: "问题", answer: "答案" },
    };

    it("产出内核接受的 pluginNamespace / pluginDataVersion / generationConfig", () => {
        const payload = buildPluginSourcePayload(base);
        expect(payload.sourceType).toBe("plugin:siyuan-lv-cards:attr-qa");
        expect(payload.pluginNamespace).toBe(LV_PLUGIN_NAMESPACE);
        expect(payload.pluginDataVersion).toBe(PLUGIN_DATA_VERSION);
        expect(payload.generationConfig).toEqual({ mode: "auto" });
        expect(payload.status).toBe("active");
    });

    it("缺 textFallback 或空串直接拒绝（内核同一判据）", () => {
        expect(validatePluginData({ question: "Q" })).toContain(
            "pluginData.textFallback 必须是非空字符串（原生约束①，内核会直接拒绝该卡源）",
        );
        expect(validatePluginData({ textFallback: "   " }).length).toBeGreaterThan(0);
        expect(() => buildPluginSourcePayload({ ...base, pluginData: { question: "Q" } })).toThrow(/textFallback/);
    });

    it("pluginData 超 1 MiB 拒绝（原生约束①）", () => {
        const huge = { textFallback: "F", blob: "x".repeat(PLUGIN_DATA_MAX_BYTES) };
        expect(pluginDataByteSize(huge)).toBeGreaterThan(PLUGIN_DATA_MAX_BYTES);
        expect(() => buildPluginSourcePayload({ ...base, pluginData: huge })).toThrow(/1 MiB|1048576/);
    });

    it("缺 primaryRefID / generationConfig 为空时拒绝（≥1 条 CardSourceRef + 非空 config）", () => {
        expect(() => buildPluginSourcePayload({ ...base, primaryRefID: "" })).toThrow(/primaryRefID/);
        expect(() => buildPluginSourcePayload({ ...base, generationConfig: {} })).toThrow(/generationConfig/);
    });
});

describe("WO-07 check() 严格同步守卫", () => {
    it("同步返回值原样透传", () => {
        const result = runSyncAnswerCheck(() => ({ correct: true }));
        expect(result).toEqual({ correct: true });
    });

    it("返回 Promise 视为契约违约：不上报假结果，并回调错误", () => {
        const onError = vi.fn();
        const result = runSyncAnswerCheck((() => Promise.resolve({ correct: true })) as any, onError);
        expect(result).toBeUndefined();
        expect(onError).toHaveBeenCalled();
        expect((onError.mock.calls[0][0] as Error).message).toMatch(/同步/);
    });

    it("未提供 check 时返回 undefined，不抛错", () => {
        expect(runSyncAnswerCheck(undefined)).toBeUndefined();
    });
});

describe("WO-07 三类卡型 pluginData 规范化", () => {
    it("attr-qa 用题干+答案兜底 textFallback", () => {
        const data = normalizeAttrQaData({ question: "什么是间隔重复", answer: "按记忆规律安排复习" });
        expect(data.textFallback).toContain("什么是间隔重复");
        expect(data.textFallback).toContain("按记忆规律安排复习");
    });

    it("attr-qa 缺答案抛错（由原生 textFallback 兜底而不是渲染半残卡）", () => {
        expect(() => normalizeAttrQaData({ question: "只有题干" })).toThrow(/answer 为空/);
    });

    it("exam-quiz 从选项 correct 标记推导 answerKeys", () => {
        const data = normalizeExamQuizData({
            kind: "single",
            stem: "FSRS 的 R 指什么",
            options: [
                { key: "A", text: "可提取性" },
                { key: "B", text: "稳定性", correct: true },
                { key: "C", text: "难度" },
            ],
        });
        expect(data.answerKeys).toEqual(["B"]);
        expect(data.textFallback).toContain("答案：B");
    });

    it("exam-quiz 单选题多正确项 / 选项不足 / answerKeys 越界全部拒绝", () => {
        expect(() => normalizeExamQuizData({
            kind: "single", stem: "s",
            options: [{ key: "A", text: "a" }, { key: "B", text: "b" }],
            answerKeys: ["A", "B"],
        })).toThrow(/单选题只能有 1 个正确选项/);
        expect(() => normalizeExamQuizData({ kind: "single", stem: "s", options: [{ key: "A", text: "a" }], answerKeys: ["A"] }))
            .toThrow(/至少需要 2 个非空选项/);
        expect(() => normalizeExamQuizData({
            kind: "multiple", stem: "s",
            options: [{ key: "A", text: "a" }, { key: "B", text: "b" }],
            answerKeys: ["Z"],
        })).toThrow(/不在选项列表内/);
    });

    it("exam-quiz 判断题由 judgeAnswer 推导 answerKeys", () => {
        const data = normalizeExamQuizData({ kind: "judge", stem: "FSRS 是间隔重复算法", judgeAnswer: true });
        expect(data.answerKeys).toEqual(["true"]);
        expect(data.options).toBeUndefined();
    });

    it("sequence 至少两个要点，并把字符串数组规范化成带 id 的项", () => {
        const data = normalizeSequenceData({ items: ["第一步", "第二步"], title: "流程" });
        expect(data.items.map(item => item.text)).toEqual(["第一步", "第二步"]);
        expect(data.items.every(item => !!item.id)).toBe(true);
        expect(data.textFallback).toContain("1. 第一步");
        expect(() => normalizeSequenceData({ items: ["只有一条"] })).toThrow(/至少需要 2 个非空要点/);
    });

    it("readPluginData 拒绝类型错配的卡源", () => {
        const wrong = model("plugin:siyuan-lv-cards:sequence", { textFallback: "x", items: [{ id: "1", text: "a" }] });
        expect(() => readPluginData(wrong, "attr-qa")).toThrow(/卡源类型与渲染器不匹配/);
    });
});

describe("WO-07 attr-qa 双模板渲染（dual 独立双排期）", () => {
    const data = { textFallback: "Q：问题 A：答案", question: "问题文本", answer: "答案文本", hint: "提示文本" };

    it("正向卡正面问题、背面答案", () => {
        const c = ctx("plugin:siyuan-lv-cards:attr-qa", data, "attr-qa:forward");
        const result = renderAttrQa(c);
        expect(result.hasAnswer).toBe(true);
        expect(c.frontElement.textContent).toContain("问题文本");
        expect(c.frontElement.textContent).toContain("提示文本");
        expect(c.backElement.textContent).toContain("答案文本");
        expect(isReverseVariant(c.model)).toBe(false);
    });

    it("反向卡正面答案、背面问题", () => {
        const c = ctx("plugin:siyuan-lv-cards:attr-qa", data, "attr-qa:reverse");
        renderAttrQa(c);
        expect(isReverseVariant(c.model)).toBe(true);
        expect(c.frontElement.textContent).toContain("答案文本");
        expect(c.backElement.textContent).toContain("问题文本");
    });

    it("pluginData 缺少 textFallback 时抛错，交由原生 textFallback 兜底", () => {
        const c = ctx("plugin:siyuan-lv-cards:attr-qa", { question: "Q", answer: "A" });
        expect(() => renderAttrQa(c)).toThrow(/textFallback/);
    });
});

describe("WO-07 exam-quiz 同步判定与交互", () => {
    const single = {
        textFallback: "题干 A/B/C",
        kind: "single",
        stem: "哪项是稳定性",
        options: [
            { key: "A", text: "可提取性" },
            { key: "B", text: "稳定性", correct: true },
        ],
        analysis: "S 是稳定性",
    };

    it("单选选项互斥，check() 同步返回正确判定", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", single);
        const result = renderExamQuiz(c);
        const options = c.frontElement.querySelectorAll<HTMLButtonElement>("[data-lv-quiz-option]");
        expect(options.length).toBe(2);
        options[0].click();
        options[1].click();
        const pressed = [...c.frontElement.querySelectorAll<HTMLButtonElement>("[data-lv-quiz-option]")]
            .filter(btn => btn.getAttribute("aria-pressed") === "true")
            .map(btn => btn.dataset.lvQuizOption);
        expect(pressed).toEqual(["B"]);
        const checked = result.answerController!.check();
        expect(checked).toMatchObject({ correct: true, kind: "single", selectedKeys: ["B"], answerKeys: ["B"] });
        expect(c.backElement.textContent).toContain("✓ 对");
    });

    it("选错时返回 correct=false 且背面显示 ✗ 错", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", single);
        const result = renderExamQuiz(c);
        c.frontElement.querySelector<HTMLButtonElement>('[data-lv-quiz-option="A"]')!.click();
        expect(result.answerController!.check()).toMatchObject({ correct: false, selectedKeys: ["A"] });
        expect(c.backElement.textContent).toContain("✗ 错");
    });

    it("未作答返回 correct=null（绝不默认判对）", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", single);
        const result = renderExamQuiz(c);
        expect(result.answerController!.check()).toMatchObject({ correct: null, selectedKeys: [] });
        expect(c.backElement.textContent).toContain("未作答");
    });

    it("多选题可多选，集合相等才算正确", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", {
            textFallback: "多选",
            kind: "multiple",
            stem: "哪些属于 FSRS 参数",
            options: [
                { key: "A", text: "稳定性" },
                { key: "B", text: "难度" },
                { key: "C", text: "笔顺" },
            ],
            answerKeys: ["A", "B"],
        });
        const result = renderExamQuiz(c);
        c.frontElement.querySelector<HTMLButtonElement>('[data-lv-quiz-option="A"]')!.click();
        c.frontElement.querySelector<HTMLButtonElement>('[data-lv-quiz-option="B"]')!.click();
        expect(result.answerController!.check()).toMatchObject({ correct: true, selectedKeys: ["A", "B"] });
    });

    it("判断题渲染 ✓ 对 / ✗ 错 大按钮", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", {
            textFallback: "判断",
            kind: "judge",
            stem: "FSRS 是间隔重复算法",
            judgeAnswer: false,
        });
        const result = renderExamQuiz(c);
        expect(c.frontElement.textContent).toContain("✓ 对");
        expect(c.frontElement.textContent).toContain("✗ 错");
        c.frontElement.querySelector<HTMLButtonElement>('[data-lv-quiz-option="false"]')!.click();
        expect(result.answerController!.check()).toMatchObject({ correct: true, selectedKeys: ["false"] });
    });

    it("check() 必须是同步函数（不得返回 Promise）", () => {
        const c = ctx("plugin:siyuan-lv-cards:exam-quiz", single);
        const result = renderExamQuiz(c);
        const returned: any = result.answerController!.check();
        expect(returned && typeof returned.then).not.toBe("function");
    });
});

describe("WO-07 sequence 渐进揭晓", () => {
    const data = {
        textFallback: "1. 一 2. 二 3. 三",
        title: "三步法",
        items: [
            { id: "a", text: "第一步" },
            { id: "b", text: "第二步" },
            { id: "c", text: "第三步" },
        ],
    };

    it("首项可见，revealNext 逐项揭晓，耗尽返回 false", () => {
        const c = ctx("plugin:siyuan-lv-cards:sequence", data);
        const result = renderSequence(c);
        const reveal = result.revealController!;
        const states = () => [...c.frontElement.querySelectorAll<HTMLElement>("[data-lv-step-state]")]
            .map(el => el.dataset.lvStepState);
        expect(states()).toEqual(["revealed", "hidden", "hidden"]);
        expect(reveal.revealNext()).toBe(true);
        expect(states()).toEqual(["revealed", "revealed", "hidden"]);
        expect(reveal.revealNext()).toBe(true);
        expect(states()).toEqual(["revealed", "revealed", "revealed"]);
        expect(reveal.revealNext()).toBe(false);
    });

    it("concealedContent 是实时 getter，只报未揭晓项", () => {
        const c = ctx("plugin:siyuan-lv-cards:sequence", data);
        const reveal = renderSequence(c).revealController!;
        expect(reveal.concealedContent!.texts).toEqual(["第二步", "第三步"]);
        reveal.revealNext();
        expect(reveal.concealedContent!.texts).toEqual(["第三步"]);
    });

    it("revealMode=all 首次揭晓整段铺开，且返回 true 让内核展示背面", () => {
        const c = ctx("plugin:siyuan-lv-cards:sequence", { ...data, revealMode: "all" });
        const reveal = renderSequence(c).revealController!;
        // 渲染期只露首项（否则首次 reveal 返回 false，背面永远出不来）
        const states = () => [...c.frontElement.querySelectorAll<HTMLElement>("[data-lv-step-state]")]
            .map(el => el.dataset.lvStepState);
        expect(states()).toEqual(["revealed", "hidden", "hidden"]);
        expect(reveal.revealNext()).toBe(true);
        expect(states()).toEqual(["revealed", "revealed", "revealed"]);
        expect(reveal.revealNext()).toBe(false);
    });

    it("destroy 后不再保留旧卡引用（可重复挂载不泄漏）", () => {
        const c = ctx("plugin:siyuan-lv-cards:sequence", data);
        const reveal = renderSequence(c).revealController!;
        reveal.destroy!();
        expect(reveal.revealNext()).toBe(false);
    });
});

describe("WO-07 原生创建路径（V2 实体 + reconcileSource）", () => {
    function fakeTransport(options: { cards?: string[]; failReconcile?: boolean } = {}) {
        const calls: { mutate: any[]; reconcile: any[]; membership: any[] } = { mutate: [], reconcile: [], membership: [] };
        let seq = 0;
        const transport: FlashcardPluginTransport = {
            mutateEntities: vi.fn(async (payload: any) => {
                calls.mutate.push(payload);
                return {
                    revisions: payload.mutations.map((mutation: any) => ({
                        entityType: mutation.entityType,
                        entityID: mutation.entityID,
                        revisionID: `rev-${mutation.entityType}`,
                    })),
                };
            }),
            reconcileSource: vi.fn(async (payload: any) => {
                calls.reconcile.push(payload);
                if (options.failReconcile) return { batch: { changes: [] } };
                const cards = options.cards ?? ["card-a", "card-b"];
                return {
                    batch: {
                        changes: cards.map(id => ({ revision: { entityType: "card", entityID: id } })),
                    },
                };
            }),
            setReviewSetMemberships: vi.fn(async (payload: any) => {
                calls.membership.push(payload);
                return { ok: true };
            }),
        };
        const newID = () => `id-${++seq}`;
        return { transport, calls, newID };
    }

    it("attr-qa 落 dual 双 static 模板 + 卡源 + 引用，再 reconcile 生成 2 卡", async () => {
        const { transport, calls, newID } = fakeTransport();
        const result = await createPluginCardSource(transport, {
            typeName: "attr-qa",
            blockIDs: ["blk-1", "blk-2"],
            reviewSetIDs: ["set-1"],
            pluginData: { textFallback: "Q：问 A：答", question: "问", answer: "答" },
            newID,
            now: () => 1000,
        });

        const mutations = calls.mutate[0].mutations;
        const templates = mutations.filter((m: any) => m.entityType === "cardTemplate");
        expect(templates).toHaveLength(2);
        expect(templates.map((m: any) => m.payload.generationRule)).toEqual([
            { mode: "static", variantKey: "attr-qa:forward" },
            { mode: "static", variantKey: "attr-qa:reverse" },
        ]);
        const source = mutations.find((m: any) => m.entityType === "cardSource");
        expect(source.payload.sourceType).toBe("plugin:siyuan-lv-cards:attr-qa");
        expect(source.payload.pluginNamespace).toBe(LV_PLUGIN_NAMESPACE);
        expect(source.payload.pluginDataVersion).toBe(PLUGIN_DATA_VERSION);
        expect(source.payload.pluginData.textFallback).toBe("Q：问 A：答");
        expect(source.payload.generationConfig).toEqual({ mode: "auto" });
        const refs = mutations.filter((m: any) => m.entityType === "cardSourceRef");
        expect(refs).toHaveLength(2);
        expect(source.payload.primaryRefID).toBe(refs[0].payload.id);
        expect(refs[0].payload.required).toBe(true);
        expect(calls.reconcile[0].sourceID).toBe(result.sourceID);
        expect(calls.reconcile[0].expectedRevisionID).toBe("rev-cardSource");
        expect(result.cardIDs).toEqual(["card-a", "card-b"]);
        expect(calls.membership).toHaveLength(1);
        expect(calls.membership[0]).toMatchObject({ reviewSetID: "set-1", cardIDs: ["card-a", "card-b"], mode: "include" });
    });

    it("reconcile 生成 0 卡时抛错，绝不留下有源无卡", async () => {
        const { transport, newID } = fakeTransport({ failReconcile: true });
        await expect(createPluginCardSource(transport, {
            typeName: "exam-quiz",
            blockIDs: ["blk-1"],
            pluginData: { textFallback: "题", kind: "judge", stem: "题", judgeAnswer: true },
            newID,
        })).rejects.toThrow(/有源无卡/);
    });

    it("无块引用 / pluginData 缺 textFallback 时在落库前就拒绝", async () => {
        const { transport, calls, newID } = fakeTransport();
        await expect(createPluginCardSource(transport, {
            typeName: "sequence", blockIDs: [], pluginData: { textFallback: "x" }, newID,
        })).rejects.toThrow(/至少需要 1 个块引用/);
        await expect(createPluginCardSource(transport, {
            typeName: "sequence", blockIDs: ["blk-1"], pluginData: { items: [] }, newID,
        })).rejects.toThrow(/textFallback/);
        expect(calls.mutate).toHaveLength(0);
    });
});

describe("WO-07 宿主注册与卸载", () => {
    function fakeHost() {
        const registered: any[] = [];
        const disposed: string[] = [];
        const host = {
            name: "siyuan-lv-cards",
            registerFlashcardType: (registration: any) => {
                registered.push(registration);
                return () => disposed.push(registration.typeName);
            },
        };
        return { host, registered, disposed };
    }

    const deps = (transport: FlashcardPluginTransport) => ({ transport, openEditor: vi.fn() });

    it("注册三类卡型，disposer 逐个反注册（幂等）", () => {
        const { host, registered, disposed } = fakeHost();
        const dispose = registerLvFlashcardTypes(host, deps(fakeTransportish()));
        expect(registered.map(reg => reg.typeName)).toEqual(["attr-qa", "exam-quiz", "sequence"]);
        expect(registered.every(reg => typeof reg.render === "function" && typeof reg.edit === "function" && typeof reg.create === "function")).toBe(true);
        dispose();
        dispose();
        expect(disposed).toEqual(["attr-qa", "exam-quiz", "sequence"]);
    });

    it("宿主不支持 registerFlashcardType（<3.9）时返回 no-op，不假装注册成功", () => {
        const dispose = registerLvFlashcardTypes({ name: "x" } as any, deps(fakeTransportish()));
        expect(typeof dispose).toBe("function");
        expect(() => dispose()).not.toThrow();
    });

    it("单个卡型注册失败时先继续注册其余卡型，再统一回滚并抛出全部失败原因", () => {
        const disposed: string[] = [];
        const host = {
            name: "siyuan-lv-cards",
            registerFlashcardType: (registration: any) => {
                if (registration.typeName === "exam-quiz") throw new Error("duplicate plugin:siyuan-lv-cards:exam-quiz");
                return () => disposed.push(registration.typeName);
            },
        };
        expect(() => registerLvFlashcardTypes(host as any, deps(fakeTransportish())))
            .toThrow(/插件卡型注册失败.*exam-quiz.*duplicate/s);
        // 失败不中断其余卡型，但整体失败后必须把已成功的注册全部回收，不留半注册状态
        expect(disposed).toEqual(["attr-qa", "sequence"]);
    });

    it("注册对象只暴露内核真正读取的字段，绝不自造 templates/dual 字段", () => {
        const registrations = createLvFlashcardTypeRegistrations(deps(fakeTransportish()));
        for (const registration of registrations) {
            expect(Object.keys(registration).sort()).toEqual(["create", "displayName", "edit", "render", "typeName"]);
        }
    });
});

describe("WO-07 registration.create（原生高级卡对话框入口）", () => {
    function registrationHarness(overrides: Partial<Parameters<typeof createLvFlashcardTypeRegistrations>[0]> = {}) {
        const transport = fakeTransportish();
        const derivePayload = vi.fn(async () => ({ question: "推导问题", answer: "推导答案" }));
        const registrations = createLvFlashcardTypeRegistrations({ transport, derivePayload, ...overrides });
        const byType = Object.fromEntries(registrations.map(reg => [reg.typeName, reg]));
        return { transport, derivePayload, byType };
    }

    it("原生对话框只给 blockIDs/reviewSetIDs 时调用 derivePayload 推导后再落库", async () => {
        const { transport, derivePayload, byType } = registrationHarness();
        await byType["attr-qa"].create!({ blockIDs: ["blk-1"], reviewSetIDs: ["set-1"] });
        expect(derivePayload).toHaveBeenCalledWith("attr-qa", ["blk-1"]);
        const mutateCall = (transport.mutateEntities as any).mock.calls[0][0];
        const source = mutateCall.mutations.find((mutation: any) => mutation.entityType === "cardSource");
        expect(source.payload.pluginData).toMatchObject({ question: "推导问题", answer: "推导答案" });
        expect(source.payload.pluginData.textFallback).toContain("推导问题");
        expect((transport.setReviewSetMemberships as any).mock.calls[0][0]).toMatchObject({ reviewSetID: "set-1" });
    });

    it("调用方已附 pluginData 时不再推导（插件自有入口优先）", async () => {
        const { derivePayload, byType } = registrationHarness();
        await (byType["sequence"].create as any)({
            blockIDs: ["blk-1"],
            reviewSetIDs: [],
            pluginData: { items: [{ id: "a", text: "一" }, { id: "b", text: "二" }] },
        });
        expect(derivePayload).not.toHaveBeenCalled();
    });

    it("既无载荷又无 derivePayload 时给出可执行错误，绝不建空卡", async () => {
        const transport = fakeTransportish();
        const registrations = createLvFlashcardTypeRegistrations({ transport });
        const attrQa = registrations.find(reg => reg.typeName === "attr-qa")!;
        await expect(attrQa.create!({ blockIDs: ["blk-1"] })).rejects.toThrow(/缺少创建载荷/);
        expect(transport.mutateEntities).not.toHaveBeenCalled();
    });

    it("derivePayload 抛错时向上传递，不吞掉原因", async () => {
        const { byType } = registrationHarness({
            derivePayload: async () => { throw new Error("该块没有问答属性"); },
        });
        await expect(byType["attr-qa"].create!({ blockIDs: ["blk-1"] })).rejects.toThrow(/没有问答属性/);
    });

    it("edit() 走注入的编辑弹窗，未注入时明确报错（不静默改数据）", async () => {
        const openEditor = vi.fn(async () => {});
        const { byType } = registrationHarness({ openEditor });
        await byType["exam-quiz"].edit!({ sourceType: "plugin:siyuan-lv-cards:exam-quiz", model: model("plugin:siyuan-lv-cards:exam-quiz", { textFallback: "x", stem: "s" }) });
        expect(openEditor).toHaveBeenCalledWith(expect.objectContaining({ typeName: "exam-quiz" }));

        const bare = createLvFlashcardTypeRegistrations({ transport: fakeTransportish() }).find(reg => reg.typeName === "sequence")!;
        await expect(bare.edit!({ sourceType: "plugin:siyuan-lv-cards:sequence", model: {} })).rejects.toThrow(/未注册编辑入口/);
    });
});

function fakeTransportish(): FlashcardPluginTransport {
    return {
        mutateEntities: vi.fn(async () => ({ revisions: [] })),
        reconcileSource: vi.fn(async () => ({ batch: { changes: [{ revision: { entityType: "card", entityID: "c1" } }] } })),
        setReviewSetMemberships: vi.fn(async () => ({})),
    };
}
