/**
 * WO-13 轨 D：听写 / 手写 / 代码填空三类领域卡型。
 *
 * 覆盖重点（brief 硬要求）：
 * - 三型 normalize：textFallback 自动派生非空、异常输入抛 PluginTypeContractError；
 * - render 正面绝不泄漏答案（含 input.value 与元素属性）；
 * - check() 严格同步、判定口径正确（听写/代码填空对错、手写 pending→null 与自评、笔画数不符 false）；
 * - create 走假 transport：载荷符合 3.9 契约、reconcileSource 被调、reconcile 无卡时报错；
 * - 注册失败回滚并抛错、<3.9 宿主 no-op、edit 无入口抛错；
 * - derivePayload 推导不出时抛错（绝不造空卡）；渲染/推导不改用户数据。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    LV_PLUGIN_NAMESPACE,
    PLUGIN_DATA_VERSION,
    PluginTypeContractError,
    validatePluginData,
    type FlashcardPluginRenderContext,
    type FlashcardPluginRenderModel,
    type FlashcardPluginTransport,
} from "@/api/v2-plugin-types";
import {
    DOMAIN_CARD_TYPE_NAMES,
    createDomainCardTypeRegistrations,
    createDomainPluginSource,
    normalizeCodeFillData,
    normalizeDictationData,
    normalizeHandwritingData,
    registerDomainCardTypes,
    renderCodeFill,
    renderDictation,
    renderHandwriting,
    type DomainCardTypeDeps,
} from "@/core/domain-card-types";
import { deriveDomainPayload } from "@/bootstrap/domain-card-types-setup";

const siyuanApi = vi.hoisted(() => ({
    getBlockAttrs: vi.fn(async (_id: string): Promise<Record<string, string>> => ({})),
    getBlockMarkdown: vi.fn(async (_id: string): Promise<string> => ""),
}));
vi.mock("@/api/siyuan", () => siyuanApi);

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function sourceTypeOf(typeName: string): string {
    return `plugin:${LV_PLUGIN_NAMESPACE}:${typeName}`;
}

function model(typeName: string, pluginData: Record<string, unknown>): FlashcardPluginRenderModel {
    return {
        card: { id: "card-1", sourceID: "source-1", variantKey: `${typeName}:main` },
        source: {
            id: "source-1",
            sourceType: sourceTypeOf(typeName),
            pluginNamespace: LV_PLUGIN_NAMESPACE,
            pluginDataVersion: PLUGIN_DATA_VERSION,
            pluginData,
        },
        template: { generationRule: { mode: "static", variantKey: `${typeName}:main` } },
    };
}

function renderCtx(typeName: string, pluginData: Record<string, unknown>): FlashcardPluginRenderContext {
    return {
        sourceType: sourceTypeOf(typeName),
        model: model(typeName, pluginData),
        frontElement: document.createElement("div"),
        backElement: document.createElement("div"),
    };
}

function deepFreeze<T>(value: T): T {
    if (value && typeof value === "object") {
        for (const key of Object.keys(value as Record<string, unknown>)) {
            deepFreeze((value as Record<string, unknown>)[key]);
        }
        Object.freeze(value);
    }
    return value;
}

/** 正面泄漏检查：正文、输入框值、任何元素属性都不得出现答案 */
function expectNoLeak(front: HTMLElement, secrets: string[]): void {
    const text = front.textContent ?? "";
    const values = [...front.querySelectorAll("input,textarea")].map(node => (node as HTMLInputElement).value).join("\n");
    const attrs = [...front.querySelectorAll("*")]
        .flatMap(node => [...node.attributes].map(attr => attr.value))
        .join("\n");
    for (const secret of secrets) {
        expect(text).not.toContain(secret);
        expect(values).not.toContain(secret);
        expect(attrs).not.toContain(secret);
    }
}

function expectSyncResult(result: any): void {
    expect(result === null || typeof result?.then !== "function").toBe(true);
}

function fakeTransport(options: { cards?: string[] } = {}) {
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
            return {
                batch: {
                    changes: (options.cards ?? ["card-a"]).map(id => ({ revision: { entityType: "card", entityID: id } })),
                },
            };
        }),
        setReviewSetMemberships: vi.fn(async (payload: any) => {
            calls.membership.push(payload);
            return { ok: true };
        }),
    };
    return { transport, calls, newID: () => `id-${++seq}` };
}

function depsFor(transport: FlashcardPluginTransport, extra: Partial<DomainCardTypeDeps> = {}): DomainCardTypeDeps {
    return { transport, ...extra };
}

function registrationHarness(extra: Partial<DomainCardTypeDeps> = {}) {
    const { transport, calls, newID } = fakeTransport();
    const derivePayload = vi.fn(async (typeName: string) => {
        if (typeName === "dictation") return { prompt: "推导提示", answer: "推导答案" };
        if (typeName === "handwriting") return { prompt: "写：永" };
        return { code: "const x = {{b1}};", blanks: [{ id: "b1", answer: "1" }] };
    });
    const registrations = createDomainCardTypeRegistrations({
        transport,
        derivePayload,
        newID,
        now: () => 1000,
        ...extra,
    });
    const byType = Object.fromEntries(registrations.map(registration => [registration.typeName, registration]));
    return { transport, calls, derivePayload, registrations, byType };
}

beforeEach(() => {
    siyuanApi.getBlockAttrs.mockReset();
    siyuanApi.getBlockAttrs.mockResolvedValue({});
    siyuanApi.getBlockMarkdown.mockReset();
    siyuanApi.getBlockMarkdown.mockResolvedValue("");
});

// ---------------------------------------------------------------------------
// normalize
// ---------------------------------------------------------------------------

describe("WO-13 域卡型 normalize：textFallback 必填、异常输入抛错", () => {
    it("听写缺 answer / 非对象载荷直接抛错", () => {
        expect(() => normalizeDictationData({ prompt: "apple" })).toThrow(/answer 为空/);
        expect(() => normalizeDictationData({ prompt: "apple" })).toThrow(PluginTypeContractError);
        expect(() => normalizeDictationData(null as any)).toThrow(/必须是对象/);
        expect(() => normalizeDictationData([] as any)).toThrow(PluginTypeContractError);
    });

    it("听写 textFallback 由 prompt/answer 自动派生且非空，validatePluginData 通过", () => {
        const data = normalizeDictationData({ prompt: "苹果", answer: "apple" });
        expect(data.textFallback).toContain("苹果");
        expect(data.textFallback).toContain("apple");
        expect(validatePluginData(data)).toEqual([]);
        // 用户自带 textFallback 时保留，但仍必须非空
        expect(normalizeDictationData({ prompt: "p", answer: "a", textFallback: "自定义兜底" }).textFallback)
            .toBe("自定义兜底");
        expect(normalizeDictationData({ prompt: "p", answer: "a", textFallback: "   " }).textFallback)
            .not.toBe("   ");
    });

    it("听写 rate 非法值回落而不是写入脏值（0.1 → 0.5，3 → 2）", () => {
        expect(normalizeDictationData({ prompt: "p", answer: "a", rate: 0.1 }).rate).toBe(0.5);
        expect(normalizeDictationData({ prompt: "p", answer: "a", rate: 3 }).rate).toBe(2);
        expect(normalizeDictationData({ prompt: "p", answer: "a", rate: "abc" }).rate).toBeUndefined();
        expect(normalizeDictationData({ prompt: "p", answer: "a", rate: "1.25" }).rate).toBe(1.25);
    });

    it("听写超长输入拒绝，不静默截断", () => {
        expect(() => normalizeDictationData({ prompt: "p", answer: "a".repeat(20_001) })).toThrow(/字符上限/);
    });

    it("手写 judgement 缺省 self；strokeCount 必须正整数", () => {
        const self = normalizeHandwritingData({ prompt: "写：永" });
        expect(self.judgement).toBe("self");
        expect(self.textFallback).toContain("（自评）");
        expect(validatePluginData(self)).toEqual([]);

        const counted = normalizeHandwritingData({ prompt: "写：永", judgement: "strokeCount", strokeCount: 5 });
        expect(counted.strokeCount).toBe(5);
        expect(counted.textFallback).toContain("写：永");

        expect(() => normalizeHandwritingData({ prompt: "写：永", judgement: "strokeCount" })).toThrow(/正整数 strokeCount/);
        expect(() => normalizeHandwritingData({ prompt: "写：永", judgement: "strokeCount", strokeCount: 0 }))
            .toThrow(/正整数 strokeCount/);
        expect(() => normalizeHandwritingData({ prompt: "写：永", judgement: "strokeCount", strokeCount: 2.5 }))
            .toThrow(/正整数 strokeCount/);
        expect(() => normalizeHandwritingData({ prompt: "写：永", judgement: "magic" })).toThrow(/judgement 只能是/);
        expect(() => normalizeHandwritingData({ reference: "只有参考" })).toThrow(/prompt 为空/);
    });

    it("代码填空 textFallback 是已填代码 + 语言，validatePluginData 通过", () => {
        const data = normalizeCodeFillData({
            language: "ts",
            code: "const n = {{b1}};\nconsole.log({{b2}});",
            blanks: [{ id: "b1", answer: "42" }, { id: "b2", answer: "n" }],
        });
        expect(data.textFallback).toContain("ts");
        expect(data.textFallback).toContain("const n = 42;");
        expect(data.textFallback).toContain("console.log(n);");
        expect(validatePluginData(data)).toEqual([]);
    });

    it("代码填空拒绝：无空 / 无占位 / 占位与空不一一对应 / 重复空 ID / 空答案", () => {
        expect(() => normalizeCodeFillData({ code: "const x = 1;", blanks: [{ id: "b1", answer: "1" }] }))
            .toThrow(/没有任何 \{\{空ID\}\} 占位/);
        expect(() => normalizeCodeFillData({ code: "const x = {{b1}};" })).toThrow(/至少需要 1 个空/);
        expect(() => normalizeCodeFillData({
            code: "const x = {{b1}};",
            blanks: [{ id: "b2", answer: "1" }],
        })).toThrow(/没有对应的空定义|没有 \{\{b2\}\} 占位/);
        expect(() => normalizeCodeFillData({
            code: "const x = {{b1}}; const y = {{b1}};",
            blanks: [{ id: "b1", answer: "1" }],
        })).toThrow(/出现了多次/);
        expect(() => normalizeCodeFillData({
            code: "const x = {{b1}};",
            blanks: [{ id: "b1", answer: "  " }],
        })).toThrow(/缺少答案/);
        expect(() => normalizeCodeFillData({ code: "   ", blanks: [{ id: "b1", answer: "1" }] }))
            .toThrow(/code 为空/);
    });
});

// ---------------------------------------------------------------------------
// render：正面不泄答案
// ---------------------------------------------------------------------------

describe("WO-13 域卡型 render：正面绝不泄漏答案", () => {
    it("听写正面只有题干/输入框，提示默认隐藏，答案只在背面", () => {
        const ctx = renderCtx("dictation", {
            textFallback: "x",
            prompt: "听写这个水果（英文）",
            answer: "pineapple",
            hint: "以 p 开头",
        });
        const result = renderDictation(ctx);
        expect(result.hasAnswer).toBe(true);
        expectNoLeak(ctx.frontElement, ["pineapple"]);
        const input = ctx.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-input]")!;
        expect(input).toBeTruthy();
        expect(input.value).toBe("");
        // 提示默认隐藏，点击后才显示
        const hintText = ctx.frontElement.querySelector<HTMLElement>(".lv-dct-hint__text")!;
        expect(hintText.hidden).toBe(true);
        ctx.frontElement.querySelector<HTMLButtonElement>(".lv-dct-hint-toggle")!.click();
        expect(hintText.hidden).toBe(false);
        expect(ctx.backElement.textContent).toContain("pineapple");
        expect(document.getElementById("lv-domain-card-styles")).toBeTruthy();
    });

    it("手写正面无参考文本与参考图，背面才给参考", () => {
        const ctx = renderCtx("handwriting", {
            textFallback: "x",
            prompt: "写一遍：永",
            reference: "参考写法：点横竖钩提撇捺",
            guide: "assets/guide.png",
        });
        renderHandwriting(ctx);
        expectNoLeak(ctx.frontElement, ["参考写法", "assets/guide.png"]);
        expect(ctx.frontElement.querySelector("[data-lv-dct-canvas]")).toBeTruthy();
        expect(ctx.backElement.textContent).toContain("参考写法");
        expect(ctx.backElement.querySelector("img")?.getAttribute("src")).toBe("assets/guide.png");
    });

    it("代码填空正面只有占位输入框（无答案、无值），背面才给完整代码", () => {
        const ctx = renderCtx("code-fill", {
            textFallback: "x",
            language: "ts",
            code: "const token = {{b1}};",
            blanks: [{ id: "b1", answer: "SECRET_VALUE" }],
        });
        renderCodeFill(ctx);
        expectNoLeak(ctx.frontElement, ["SECRET_VALUE"]);
        const inputs = ctx.frontElement.querySelectorAll<HTMLInputElement>("[data-lv-dct-blank]");
        expect(inputs.length).toBe(1);
        expect(inputs[0].value).toBe("");
        expect(ctx.frontElement.querySelector("pre.lv-dct-code")).toBeTruthy();
        expect(ctx.backElement.textContent).toContain("const token = SECRET_VALUE;");
    });

    it("卡源类型错配直接抛错，不拿别的卡型数据渲染", () => {
        const ctx = renderCtx("dictation", { textFallback: "x", prompt: "p", answer: "a" });
        expect(() => renderCodeFill(ctx)).toThrow(/卡源类型与渲染器不匹配/);
        const noFallback = renderCtx("dictation", { prompt: "p", answer: "a" });
        expect(() => renderDictation(noFallback)).toThrow(/卡源类型与渲染器不匹配|textFallback/);
    });

    it("渲染只读 pluginData：深冻结后仍可渲染且数据不变（不改用户 Markdown/属性）", () => {
        const data = deepFreeze({
            textFallback: "x",
            code: "const a = {{b1}};",
            blanks: [{ id: "b1", answer: "1", caseSensitive: true }],
        });
        const snapshot = JSON.stringify(data);
        const ctx = renderCtx("code-fill", data as unknown as Record<string, unknown>);
        expect(() => renderCodeFill(ctx)).not.toThrow();
        expect(JSON.stringify(data)).toBe(snapshot);
    });
});

// ---------------------------------------------------------------------------
// check：严格同步与判定
// ---------------------------------------------------------------------------

describe("WO-13 域卡型 answerController.check()：严格同步、无依据返回 null", () => {
    it("听写：未作答 null、答对 true、答错 false，且返回值不可 thenable", () => {
        const ctx = renderCtx("dictation", {
            textFallback: "x",
            prompt: "听写",
            answer: "Pineapple",
        });
        const check = renderDictation(ctx).answerController!.check;
        const input = ctx.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-input]")!;

        const empty: any = check();
        expectSyncResult(empty);
        expect(empty.correct).toBeNull();
        expect(empty.pending).toBe(true);

        // 默认忽略大小写 + 首尾空白
        input.value = "  pineapple  ";
        const right = check() as any;
        expectSyncResult(right);
        expect(right.correct).toBe(true);
        expect(right.typed).toBe("  pineapple  ");

        input.value = "zzz";
        expect((check() as any).correct).toBe(false);
        // 逐字 diff 渲染到背面（不泄漏到正面）：多出的错字被标出、缺的正确字也被标出
        const diff = ctx.backElement.querySelector("[data-lv-dct-diff]")!;
        expect(diff.textContent).not.toContain("作答后显示");
        expect(diff.textContent).toContain("Pineapple");
    });

    it("听写：caseSensitive / ignorePunctuation 生效", () => {
        const sensitive = renderCtx("dictation", {
            textFallback: "x", prompt: "p", answer: "Apple", caseSensitive: true,
        });
        const sensitiveCheck = renderDictation(sensitive).answerController!.check;
        sensitive.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-input]")!.value = "apple";
        expect((sensitiveCheck() as any).correct).toBe(false);

        const punct = renderCtx("dictation", {
            textFallback: "x", prompt: "p", answer: "苹果。", ignorePunctuation: true,
        });
        const punctCheck = renderDictation(punct).answerController!.check;
        punct.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-input]")!.value = "苹果";
        expect((punctCheck() as any).correct).toBe(true);
    });

    it("手写自评：未点过返回 null，点「对」返回 true，点「错」返回 false", () => {
        const ctx = renderCtx("handwriting", { textFallback: "x", prompt: "写：永" });
        const check = renderHandwriting(ctx).answerController!.check;

        const pending: any = check();
        expectSyncResult(pending);
        expect(pending).toMatchObject({ correct: null, pending: true, judgement: "self" });

        ctx.backElement.querySelector<HTMLButtonElement>('[data-lv-dct-self="correct"]')!.click();
        expect((check() as any).correct).toBe(true);
        ctx.backElement.querySelector<HTMLButtonElement>('[data-lv-dct-self="wrong"]')!.click();
        expect((check() as any).correct).toBe(false);
        expect(ctx.backElement.textContent).toContain("✗ 错");
    });

    it("手写笔画数：笔数相等才 true，不符返回 false 并回传 drawn/expected", () => {
        const ctx = renderCtx("handwriting", {
            textFallback: "x",
            prompt: "写：永",
            judgement: "strokeCount",
            strokeCount: 2,
        });
        const check = renderHandwriting(ctx).answerController!.check;
        // 笔画数模式下没有自评按钮
        expect(ctx.backElement.querySelector("[data-lv-dct-self]")).toBeNull();

        const canvas = ctx.frontElement.querySelector<HTMLElement>("[data-lv-dct-canvas]")!;
        expect((check() as any)).toMatchObject({ correct: false, drawn: 0, expected: 2 });

        canvas.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        expect((check() as any)).toMatchObject({ correct: false, drawn: 1, expected: 2 });

        canvas.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        expect((check() as any)).toMatchObject({ correct: true, drawn: 2, expected: 2 });

        // 清空后笔数归零，仍不得判对
        ctx.frontElement.querySelector<HTMLButtonElement>(".lv-dct-clear")!.click();
        expect((check() as any)).toMatchObject({ correct: false, drawn: 0, expected: 2 });
        expect(ctx.frontElement.querySelector("[data-lv-dct-strokes]")!.textContent).toContain("0");
    });

    it("代码填空：全空未填 null；逐空比较，全对才 true；一空错则 false", () => {
        const ctx = renderCtx("code-fill", {
            textFallback: "x",
            code: "const a = {{b1}};\nconst b = {{b2}};",
            blanks: [{ id: "b1", answer: "1" }, { id: "b2", answer: "Two" }],
        });
        const check = renderCodeFill(ctx).answerController!.check;
        const inputs = [...ctx.frontElement.querySelectorAll<HTMLInputElement>("[data-lv-dct-blank]")];
        expect(inputs.length).toBe(2);

        const pending: any = check();
        expectSyncResult(pending);
        expect(pending.correct).toBeNull();
        expect(pending.pending).toBe(true);

        inputs[0].value = "1";
        expect((check() as any).correct).toBe(false); // b2 还没填

        inputs[1].value = " two "; // 默认忽略大小写与单空内空白
        expect((check() as any).correct).toBe(true);
        expect(ctx.backElement.textContent).toContain("const a = 1;");

        inputs[0].value = "2";
        expect((check() as any).correct).toBe(false);
        expect(ctx.backElement.querySelector('[data-lv-dct-result-id="b1"]')!.getAttribute("data-lv-dct-result"))
            .toBe("wrong");
    });

    it("代码填空：caseSensitive 空必须大小写一致", () => {
        const ctx = renderCtx("code-fill", {
            textFallback: "x",
            code: "let x = {{b1}};",
            blanks: [{ id: "b1", answer: "Foo", caseSensitive: true }],
        });
        const check = renderCodeFill(ctx).answerController!.check;
        ctx.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-blank]")!.value = "foo";
        expect((check() as any).correct).toBe(false);
        ctx.frontElement.querySelector<HTMLInputElement>("[data-lv-dct-blank]")!.value = "Foo";
        expect((check() as any).correct).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// create：假 transport + 3.9 载荷契约
// ---------------------------------------------------------------------------

describe("WO-13 域卡型 create：V2 实体 + reconcileSource", () => {
    it("显式 pluginData：一次 mutate 建 schema/模板/卡源/引用，再 reconcile 并入组", async () => {
        const { calls, byType } = registrationHarness();
        await byType["dictation"].create!({
            blockIDs: ["blk-1", "blk-1", " blk-2 "],
            reviewSetIDs: ["set-1"],
            pluginData: { prompt: "苹果", answer: "apple" },
        } as any);

        expect(calls.mutate).toHaveLength(1);
        const mutations = calls.mutate[0].mutations;
        const schema = mutations.find((mutation: any) => mutation.entityType === "cardSchema");
        const template = mutations.find((mutation: any) => mutation.entityType === "cardTemplate");
        const source = mutations.find((mutation: any) => mutation.entityType === "cardSource");
        const refs = mutations.filter((mutation: any) => mutation.entityType === "cardSourceRef");
        expect(schema).toBeTruthy();
        expect(template).toBeTruthy();
        expect(source).toBeTruthy();

        // 3.9 卡源必填字段
        expect(source.payload).toMatchObject({
            sourceType: `plugin:${LV_PLUGIN_NAMESPACE}:dictation`,
            pluginNamespace: LV_PLUGIN_NAMESPACE,
            pluginDataVersion: PLUGIN_DATA_VERSION,
            status: "active",
        });
        expect(source.payload.id).toBe(source.entityID);
        expect(source.payload.pluginData.textFallback).toBeTruthy();
        expect(validatePluginData(source.payload.pluginData)).toEqual([]);
        expect(Object.keys(source.payload.generationConfig ?? {}).length).toBeGreaterThan(0);
        expect(schema.payload.templateIDs).toEqual([template.entityID]);

        // 单条 static 模板，variantKey 固定 `<type>:main`
        expect(template.payload.generationRule).toEqual({ mode: "static", variantKey: "dictation:main" });
        expect(template.payload.frontSpec).toEqual({ side: "front", type: "block" });
        expect(template.payload.backSpec).toEqual({ side: "back", type: "block" });
        expect(template.payload.enabled).toBe(true);

        // ≥1 条引用，第一条是 primaryRefID
        expect(refs).toHaveLength(2);
        expect(refs.map((ref: any) => ref.payload.entityID)).toEqual(["blk-1", "blk-2"]);
        expect(source.payload.primaryRefID).toBe(refs[0].payload.id);
        expect(refs[0].payload.required).toBe(true);

        // reconcile 被调且带乐观锁 revision
        expect(calls.reconcile).toHaveLength(1);
        expect(calls.reconcile[0]).toMatchObject({ sourceID: source.entityID, expectedRevisionID: "rev-cardSource" });
        expect(calls.membership).toHaveLength(1);
        expect(calls.membership[0]).toMatchObject({ reviewSetID: "set-1", cardIDs: ["card-a"], mode: "include" });
    });

    it("缺 pluginData 时走 derivePayload 推导后再落库", async () => {
        const { calls, derivePayload, byType } = registrationHarness();
        await byType["code-fill"].create!({ blockIDs: ["blk-9"], reviewSetIDs: [] });
        expect(derivePayload).toHaveBeenCalledWith("code-fill", ["blk-9"]);
        const source = calls.mutate[0].mutations.find((mutation: any) => mutation.entityType === "cardSource");
        expect(source.payload.sourceType).toBe(`plugin:${LV_PLUGIN_NAMESPACE}:code-fill`);
        expect(validatePluginData(source.payload.pluginData)).toEqual([]);
    });

    it("既无载荷又无 derivePayload：抛错且不写任何实体（绝不建空卡）", async () => {
        const { transport } = fakeTransport();
        const registrations = createDomainCardTypeRegistrations({ transport });
        const dictation = registrations.find(registration => registration.typeName === "dictation")!;
        await expect(dictation.create!({ blockIDs: ["blk-1"] })).rejects.toThrow(/缺少创建载荷/);
        expect(transport.mutateEntities).not.toHaveBeenCalled();
        expect(transport.reconcileSource).not.toHaveBeenCalled();
    });

    it("derivePayload 推导失败时向上传递，不留半成品", async () => {
        const { transport, calls } = fakeTransport();
        const registrations = createDomainCardTypeRegistrations({
            transport,
            derivePayload: async () => {
                throw new PluginTypeContractError("该块没有可听写的问答内容");
            },
        });
        const dictation = registrations.find(registration => registration.typeName === "dictation")!;
        await expect(dictation.create!({ blockIDs: ["blk-1"] })).rejects.toThrow(/没有可听写的问答内容/);
        expect(calls.mutate).toHaveLength(0);
    });

    it("reconcile 生成 0 卡时抛错（有源无卡不可接受）", async () => {
        const { transport, newID } = fakeTransport({ cards: [] });
        await expect(createDomainPluginSource(transport, {
            typeName: "handwriting",
            blockIDs: ["blk-1"],
            pluginData: normalizeHandwritingData({ prompt: "写：永" }) as unknown as Record<string, unknown>,
            newID,
            now: () => 1,
        })).rejects.toThrow(/有源无卡/);
    });

    it("无块引用 / 未知卡型 / 非法 pluginData 在落库前拒绝", async () => {
        const { transport, calls, newID } = fakeTransport();
        await expect(createDomainPluginSource(transport, {
            typeName: "dictation", blockIDs: [], pluginData: { prompt: "p", answer: "a" }, newID,
        })).rejects.toThrow(/至少需要 1 个块引用/);
        await expect(createDomainPluginSource(transport, {
            typeName: "attr-qa" as any, blockIDs: ["blk-1"], pluginData: { prompt: "p", answer: "a" }, newID,
        })).rejects.toThrow(/未知域卡型/);
        await expect(createDomainPluginSource(transport, {
            typeName: "dictation", blockIDs: ["blk-1"], pluginData: { prompt: "p" }, newID,
        })).rejects.toThrow(/textFallback/);
        expect(calls.mutate).toHaveLength(0);
    });

    it("edit() 未注入弹窗时抛错；注入后按卡型转发", async () => {
        const { byType } = registrationHarness();
        await expect(byType["dictation"].edit!({
            sourceType: sourceTypeOf("dictation"),
            model: model("dictation", { textFallback: "x", prompt: "p", answer: "a" }),
        })).rejects.toThrow(/未注册编辑入口/);

        const openEditor = vi.fn(async () => {});
        const withEditor = registrationHarness({ openEditor });
        await withEditor.byType["handwriting"].edit!({
            sourceType: sourceTypeOf("handwriting"),
            model: model("handwriting", { textFallback: "x", prompt: "p" }),
        });
        expect(openEditor).toHaveBeenCalledWith(expect.objectContaining({ typeName: "handwriting" }));

        await expect(withEditor.byType["handwriting"].edit!({
            sourceType: sourceTypeOf("dictation"),
            model: model("dictation", { textFallback: "x", prompt: "p", answer: "a" }),
        })).rejects.toThrow(/卡源类型不匹配/);
    });
});

// ---------------------------------------------------------------------------
// 宿主注册
// ---------------------------------------------------------------------------

describe("WO-13 域卡型注册：结构自检、no-op、失败回滚", () => {
    const transport = fakeTransport().transport;
    const deps = depsFor(transport);

    function fakeHost() {
        const registered: any[] = [];
        const disposed: string[] = [];
        return {
            host: {
                name: "siyuan-lv-cards",
                registerFlashcardType: (registration: any) => {
                    registered.push(registration);
                    return () => disposed.push(registration.typeName);
                },
            },
            registered,
            disposed,
        };
    }

    it("注册三类域卡型，disposer 幂等反注册", () => {
        const { host, registered, disposed } = fakeHost();
        const { dispose, registered: names } = registerDomainCardTypes(host as any, deps);
        expect(names).toEqual([...DOMAIN_CARD_TYPE_NAMES]);
        expect(registered.every(registration =>
            typeof registration.render === "function"
            && typeof registration.create === "function"
            && typeof registration.edit === "function"
            && typeof registration.displayName === "string")).toBe(true);
        // 内核只读这五个字段，不自造 templates/dual
        for (const registration of registered) {
            expect(Object.keys(registration).sort()).toEqual(["create", "displayName", "edit", "render", "typeName"]);
        }
        dispose();
        dispose();
        expect(disposed).toEqual([...DOMAIN_CARD_TYPE_NAMES]);
    });

    it("宿主缺 registerFlashcardType（<3.9）时 no-op，不假装注册成功", () => {
        const { dispose, registered } = registerDomainCardTypes({ name: "x" } as any, deps);
        expect(registered).toEqual([]);
        expect(typeof dispose).toBe("function");
        expect(() => dispose()).not.toThrow();
    });

    it("第二个卡型注册失败：回收已成功的注册并汇总抛出", () => {
        const disposed: string[] = [];
        const host = {
            name: "siyuan-lv-cards",
            registerFlashcardType: (registration: any) => {
                if (registration.typeName === "handwriting") {
                    throw new Error("duplicate plugin:siyuan-lv-cards:handwriting");
                }
                return () => disposed.push(registration.typeName);
            },
        };
        expect(() => registerDomainCardTypes(host as any, deps))
            .toThrow(/域卡型注册失败.*handwriting.*duplicate/s);
        // dictation 与 code-fill 注册成功过，必须全部回收，不留半注册状态
        expect(disposed).toEqual(["dictation", "code-fill"]);
    });
});

// ---------------------------------------------------------------------------
// derivePayload：从块属性/正文推导（推导不出就抛）
// ---------------------------------------------------------------------------

describe("WO-13 域卡型 derivePayload：块属性/正文推导", () => {
    it("听写优先问答属性", async () => {
        siyuanApi.getBlockAttrs.mockResolvedValue({
            "custom-lv-question": "苹果（英文）",
            "custom-lv-answer": "apple",
            "custom-lv-hint": "以 a 开头",
        });
        await expect(deriveDomainPayload("dictation", ["blk-1"])).resolves.toMatchObject({
            prompt: "苹果（英文）",
            answer: "apple",
            hint: "以 a 开头",
        });
        expect(siyuanApi.getBlockAttrs).toHaveBeenCalledWith("blk-1");
        // 属性齐全时不必读正文
        expect(siyuanApi.getBlockMarkdown).not.toHaveBeenCalled();
    });

    it("听写回退到正文里的「问题 :: 答案」行", async () => {
        siyuanApi.getBlockMarkdown.mockResolvedValue("apple :: 苹果\n");
        await expect(deriveDomainPayload("dictation", ["blk-1"])).resolves.toMatchObject({
            prompt: "apple",
            answer: "苹果",
        });
    });

    it("听写推导不出时抛错（绝不造空卡）", async () => {
        siyuanApi.getBlockMarkdown.mockResolvedValue("一段普通笔记，没有任何分隔符");
        await expect(deriveDomainPayload("dictation", ["blk-1"])).rejects.toThrow(/没有可听写的问答内容/);
        await expect(deriveDomainPayload("dictation", [])).rejects.toThrow(/缺少块引用/);
    });

    it("手写取题干 + 可选参考；无属性时用正文", async () => {
        siyuanApi.getBlockAttrs.mockResolvedValue({ "custom-lv-question": "写：永" });
        await expect(deriveDomainPayload("handwriting", ["blk-1"])).resolves.toMatchObject({
            prompt: "写：永",
            judgement: "self",
        });

        siyuanApi.getBlockAttrs.mockResolvedValue({});
        siyuanApi.getBlockMarkdown.mockResolvedValue("永字八法\n");
        await expect(deriveDomainPayload("handwriting", ["blk-1"])).resolves.toMatchObject({ prompt: "永字八法" });
    });

    it("代码填空解析围栏代码块 + {{...}} 占位（无属性时占位内容即答案）", async () => {
        siyuanApi.getBlockMarkdown.mockResolvedValue("```ts\nconst n = {{42}};\n```\n");
        const payload = await deriveDomainPayload("code-fill", ["blk-1"]);
        expect(payload).toMatchObject({ language: "ts", code: "const n = {{b1}};" });
        expect((payload.blanks as any[])).toEqual([
            { id: "b1", answer: "42", caseSensitive: true, ignoreWhitespace: false },
        ]);
        // 推导结果能被 normalize 接受（不会在 create 阶段才炸）
        expect(() => normalizeCodeFillData(payload)).not.toThrow();
    });

    it("代码填空从 custom-lv-code-blanks / custom-lv-answer 取答案", async () => {
        siyuanApi.getBlockMarkdown.mockResolvedValue("```js\nlet a = {{b1}};\nlet b = {{b2}};\n```");
        siyuanApi.getBlockAttrs.mockResolvedValue({
            "custom-lv-code-blanks": JSON.stringify({ b1: "1", b2: "2" }),
        });
        await expect(deriveDomainPayload("code-fill", ["blk-1"])).resolves.toMatchObject({
            code: "let a = {{b1}};\nlet b = {{b2}};",
            blanks: [
                { id: "b1", answer: "1" },
                { id: "b2", answer: "2" },
            ],
        });

        siyuanApi.getBlockAttrs.mockResolvedValue({ "custom-lv-answer": "10 | 20" });
        const ordered = await deriveDomainPayload("code-fill", ["blk-1"]);
        expect((ordered.blanks as any[]).map(blank => blank.answer)).toEqual(["10", "20"]);
    });

    it("代码填空拒绝：无围栏、无占位、属性 JSON 非法", async () => {
        siyuanApi.getBlockMarkdown.mockResolvedValue("没有代码块");
        await expect(deriveDomainPayload("code-fill", ["blk-1"])).rejects.toThrow(/没有围栏代码块/);

        siyuanApi.getBlockMarkdown.mockResolvedValue("```ts\nconst n = 1;\n```");
        await expect(deriveDomainPayload("code-fill", ["blk-1"])).rejects.toThrow(/没有 \{\{\.\.\.\}\} 占位/);

        siyuanApi.getBlockMarkdown.mockResolvedValue("```ts\nconst n = {{2}};\n```");
        siyuanApi.getBlockAttrs.mockResolvedValue({ "custom-lv-code-blanks": "not-json" });
        await expect(deriveDomainPayload("code-fill", ["blk-1"])).rejects.toThrow(/不是合法 JSON/);
    });

    it("推导只读不写：只调 getBlockAttrs/getBlockMarkdown，不产生任何写入", async () => {
        siyuanApi.getBlockAttrs.mockResolvedValue({});
        siyuanApi.getBlockMarkdown.mockResolvedValue("apple :: 苹果");
        await deriveDomainPayload("dictation", ["blk-1"]);
        expect(siyuanApi.getBlockAttrs).toHaveBeenCalledTimes(1);
        expect(siyuanApi.getBlockMarkdown).toHaveBeenCalledTimes(1);
        // 值本身未被改写
        expect(await siyuanApi.getBlockMarkdown("blk-1")).toBe("apple :: 苹果");
    });
});
