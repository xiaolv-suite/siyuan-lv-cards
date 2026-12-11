import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    applyV2ClozeMaskToHtml,
    buildV2FacePlan,
    buildV2FallbackFaceHtml,
    matchesV2TypedAnswer,
    resolveV2Reference,
    resolveV2TypedAnswerSpec,
} from "@/core/v2-face-renderer";
import {
    buildOcclusionFromImageConfig,
    calculateOcclusionBox,
    findOcclusionTarget,
    resetOcclusionTargetAssetID,
} from "@/core/occlusion";
import { extractExpectedCardAnswer, extractV2AcceptedAnswers } from "@/core/card-face";
import ReviewOcclusionOverlay from "@/ui/review/ReviewOcclusionOverlay.svelte";
import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";

const ROOT = resolve(import.meta.dirname, "..");

afterEach(() => {
    cleanup();
    resetOcclusionTargetAssetID();
    vi.unstubAllGlobals();
});

describe("WO-02 ① 3.9 原生选择题：option:<id> / answer:<id> 前缀与 OptionOrder", () => {
    it("选项块全部留在背面，按 sessionCard.optionOrder 归一顺序，正面只有题干", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-choice", variantData: {} },
            source: { sourceType: "choice", generationConfig: { mode: "single" } },
            references: [
                { entityID: "blk-stem", entityType: "block", role: "question", sort: 0 },
                { entityID: "blk-opt-a", entityType: "block", role: "option:opt-a", sort: 1 },
                { entityID: "blk-opt-b", entityType: "block", role: "option:opt-b", sort: 2 },
                { entityID: "blk-opt-c", entityType: "block", role: "answer:opt-c", sort: 3 },
            ],
        }, { optionOrder: ["opt-c", "opt-a", "opt-b"] });

        expect(plan.sourceType).toBe("choice");
        expect(plan.frontRefIDs).toEqual(["blk-stem"]);
        // 正解块绝不能出现在正面（旧实现只看 role === "answer"，会把 option:/answer: 前缀漏判）
        expect(plan.frontRefIDs).not.toContain("blk-opt-c");
        expect(plan.frontRefIDs).not.toContain("blk-opt-a");
        expect(plan.backRefIDs).toEqual(["blk-opt-c", "blk-opt-a", "blk-opt-b"]);
        expect(plan.choiceOptionIDs).toEqual(["opt-c", "opt-a", "opt-b"]);
        expect(plan.choiceMode).toBe("single");
        expect(plan.isMultiBlock).toBe(true);
    });

    it("entityID 携带 option: 前缀时剥离前缀取真实块 ID，非块实体不会被当块去取 DOM", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-choice-2", variantData: {} },
            source: { sourceType: "choice" },
            references: [
                { entityID: "blk-stem", entityType: "block", role: "question", sort: 0 },
                { entityID: "option:blk-opt-a", entityType: "block", role: "option", sort: 1 },
                { entityID: "opt-b", entityType: "option", role: "option:opt-b", sort: 2 },
            ],
        });
        expect(plan.frontRefIDs).toEqual(["blk-stem"]);
        expect(plan.backRefIDs).toEqual(["blk-opt-a"]);
        expect(plan.backRefIDs).not.toContain("opt-b");
        expect(resolveV2Reference({ entityID: "option:blk-opt-a", entityType: "block" }).blockID).toBe("blk-opt-a");
        expect(resolveV2Reference({ entityID: "opt-b", entityType: "option" }).blockID).toBe("");
    });

    it("qa 正反向仍按 question/answer 分流（role 前缀不影响反向交换）", () => {
        const reverse = buildV2FacePlan({
            card: { id: "c-rev", variantKey: "reverse", variantData: { direction: "backward" } },
            source: { sourceType: "qa" },
            references: [
                { entityID: "blk-note", role: "answer:blk-note", sort: 0 },
                { entityID: "blk-prompt", role: "question:blk-prompt", sort: 1 },
            ],
        });
        expect(reverse.frontRefIDs).toEqual(["blk-note"]);
        expect(reverse.backRefIDs).toEqual(["blk-prompt"]);
    });
});

describe("WO-02 ① 3.9 原生多行/有序卡：answer:<id> 与 stepIDs", () => {
    it("多行卡答案行全部在背面，正面只保留题干", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-ml", variantData: {} },
            source: { sourceType: "multi-line", generationConfig: { revealMode: "all" } },
            references: [
                { entityID: "blk-q", role: "question", sort: 0 },
                { entityID: "blk-a1", role: "answer:blk-a1", sort: 1 },
                { entityID: "blk-a2", role: "answer:blk-a2", sort: 2 },
                { entityID: "blk-a3", role: "line", sort: 3 },
            ],
        });
        expect(plan.frontRefIDs).toEqual(["blk-q"]);
        expect(plan.backRefIDs).toEqual(["blk-a1", "blk-a2", "blk-a3"]);
        expect(plan.revealMode).toBe("all");
    });

    it("有序/逐空卡按 stepIDs 收当前步遮挡，contextStepIDs 只作上下文", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-step", variantData: { stepIDs: ["step-2"] } },
            source: {
                sourceType: "ordered",
                generationConfig: {
                    steps: [
                        { id: "step-1", occlusionIDs: ["occ-1"] },
                        { id: "step-2", occlusionIDs: ["occ-2"] },
                    ],
                    stepIDs: ["step-2"],
                    contextStepIDs: ["step-1"],
                },
            },
            references: [
                { entityID: "blk-q", role: "question", sort: 0 },
                { entityID: "blk-answer", role: "answer:blk-answer", sort: 1 },
            ],
        });
        expect(plan.activeStepID).toBe("step-2");
        expect(plan.activeStepIDs).toEqual(["step-2"]);
        expect(plan.contextStepIDs).toEqual(["step-1"]);
        expect(plan.activeOcclusionIDs).toEqual(["occ-2"]);
        expect(plan.activeOcclusionIDs).not.toContain("occ-1");
        expect(plan.frontRefIDs).toEqual(["blk-q"]);
        expect(plan.backRefIDs).toEqual(["blk-answer"]);
    });
});

describe("WO-02 ③ 复数分组协议：groupIDs / showGroups / occlusionIDs", () => {
    it("variantData.groupIDs + gen.showGroups 命中同一组，遮蔽范围取并集", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-cloze", variantData: { groupIDs: ["g2"] } },
            source: {
                sourceType: "cloze",
                generationConfig: {
                    showGroups: ["g3"],
                    occlusions: [
                        { id: "occ-1", groupIDs: ["g1"] },
                        { id: "occ-2", groupID: "g2" },
                        { id: "occ-3", groupIDs: ["g3"] },
                    ],
                },
            },
            references: [{ entityID: "blk-1", entityType: "block", role: "content", sort: 0 }],
        });
        expect(plan.activeGroupIDs).toEqual(["g2", "g3"]);
        expect(plan.activeOcclusionIDs.sort()).toEqual(["occ-2", "occ-3"]);
        expect(plan.activeOcclusionIDs).not.toContain("occ-1");
    });

    it("gen.occlusionIDs 直给当前组，groups[].occlusionIDs 也能命中", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-cloze-2", variantData: { groupID: "g1" } },
            source: {
                sourceType: "cloze",
                generationConfig: {
                    occlusionIDs: ["occ-direct"],
                    groups: [{ id: "g1", occlusionIDs: ["occ-group"] }],
                    occlusions: [{ id: "occ-other", groupIDs: ["g9"] }],
                },
            },
            references: [{ entityID: "blk-1", role: "content", sort: 0 }],
        });
        expect(plan.activeOcclusionIDs).toEqual(["occ-direct", "occ-group"]);
    });

    it("完全无分组/步骤线索时宁可全遮，也不留正面明文（防泄题兜底）", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-cloze-3", variantData: {} },
            source: {
                sourceType: "cloze",
                generationConfig: {
                    occlusions: [{ id: "occ-a" }, { id: "occ-b", groupIDs: ["g1"] }],
                },
            },
            references: [{ entityID: "blk-1", role: "content", sort: 0 }],
        });
        expect(plan.activeOcclusionIDs).toEqual(["occ-a", "occ-b"]);
    });
});

describe("WO-02 ④ 挖空脱敏改 <template> DOM 解析：嵌套标签不泄题", () => {
    it("嵌套标签内的答案被最外层命中元素整体挖空", () => {
        const html = '<p><span data-occlusion-id="a">外层 <strong>嵌套答案</strong><em>还有</em></span> 与 <span data-occlusion-id="b">上下文</span></p>';
        const masked = applyV2ClozeMaskToHtml(html, ["a"], false);
        expect(masked).not.toContain("嵌套答案");
        expect(masked).not.toContain("还有");
        expect(masked).toContain("上下文");
        expect(masked).toContain("lv-v2-cloze-blank");

        const revealed = applyV2ClozeMaskToHtml(html, ["a"], true);
        expect(revealed).toContain("嵌套答案");
        expect(revealed).toContain("上下文");
    });

    it("媒体/公式/输入框命中时整元素移除，图片 URL 与公式源码都不留在正面", () => {
        const html = '<p><img data-occlusion-id="img" src="/assets/answer-pic.png" alt="答案图"><span data-occlusion-id="math" data-type="inline-math" data-content="x^2">x^2</span></p>';
        const masked = applyV2ClozeMaskToHtml(html, ["img", "math"], false);
        expect(masked).not.toContain("answer-pic.png");
        expect(masked).not.toContain("x^2");
        expect(masked).not.toContain("data-content");
    });

    it("嵌套命中只挖最外层一次，内层不会重复包裹", () => {
        const masked = applyV2ClozeMaskToHtml(
            '<p><span data-occlusion-id="outer"><b data-occlusion-id="inner">深层答案</b></span></p>',
            ["outer", "inner"],
            false,
        );
        expect(masked).not.toContain("深层答案");
        expect((masked.match(/lv-v2-cloze-blank/g) ?? []).length).toBe(1);
    });

    it("无 DOM 环境下宁可返回空白也不返回原文（禁止正则回退泄题）", () => {
        vi.stubGlobal("document", undefined);
        try {
            const result = applyV2ClozeMaskToHtml('<span data-occlusion-id="a">机密答案</span>', ["a"], false);
            expect(result).toBe("");
            expect(result).not.toContain("机密答案");
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("WO-02 ② 3.9 typed-answer：TypedAnswerConfig 识别与正面零泄题", () => {
    const typedModel = {
        card: { id: "c-typed", variantData: {} },
        source: {
            sourceType: "typed-answer",
            generationConfig: {
                typedAnswer: {
                    answers: ["19", "十九"],
                    caseSensitive: false,
                    trimWhitespace: true,
                    fuzzy: false,
                },
            },
        },
        references: [
            { entityID: "blk-q", role: "question", sort: 0 },
            { entityID: "blk-a", role: "answer:blk-a", sort: 1 },
        ],
    };

    it("识别 TypedAnswerConfig 的多可接受答案，答案引用只进背面", () => {
        const plan = buildV2FacePlan(typedModel);
        expect(plan.sourceType).toBe("typed-answer");
        expect(plan.frontRefIDs).toEqual(["blk-q"]);
        expect(plan.backRefIDs).toEqual(["blk-a"]);
        expect(plan.typedAnswers).toEqual(["19", "十九"]);
        expect(plan.typedAnswerConfig?.caseSensitive).toBe(false);
    });

    it("判分按大小写/空白/标点/音调/模糊规则命中任一可接受答案", () => {
        const spec = resolveV2TypedAnswerSpec(typedModel)!;
        expect(matchesV2TypedAnswer("19", spec)).toBe(true);
        expect(matchesV2TypedAnswer("  十九  ", spec)).toBe(true);
        expect(matchesV2TypedAnswer("２０", spec)).toBe(false);

        const loose = resolveV2TypedAnswerSpec({
            source: {
                sourceType: "typed-answer",
                generationConfig: { typedAnswer: { answers: ["Café!", "don't stop"], ignorePunctuation: true, ignoreToneMarks: true } },
            },
            card: { variantData: {} },
        })!;
        expect(matchesV2TypedAnswer("cafe", loose)).toBe(true);
        expect(matchesV2TypedAnswer("dont stop", loose)).toBe(true);

        const fuzzy = resolveV2TypedAnswerSpec({
            source: { generationConfig: { answerConfig: { acceptedAnswers: ["photosynthesis"], fuzzy: true } } },
            card: { variantData: {} },
        })!;
        expect(matchesV2TypedAnswer("photosinthesis", fuzzy)).toBe(true);
        expect(matchesV2TypedAnswer("photo", fuzzy)).toBe(false);
    });

    it("无块独立卡 fallback：正面不含答案文本，答案与可接受答案只在背面", () => {
        const fallback = buildV2FallbackFaceHtml({
            source: { sourceType: "typed-answer", generationConfig: { typedAnswer: { answers: ["alpha", "阿尔法"] } } },
            card: { variantData: { front: "希腊字母 α 的英文名？", answer: "alpha" } },
        })!;
        expect(fallback).not.toBeNull();
        expect(fallback.frontHtml).toContain("希腊字母");
        expect(fallback.frontHtml).not.toContain("alpha");
        expect(fallback.backHtml).toContain("alpha");
        expect(fallback.backHtml).toContain("阿尔法");
        expect(extractV2AcceptedAnswers(fallback.backHtml)).toEqual(["alpha", "阿尔法"]);
        expect(extractExpectedCardAnswer(fallback.backHtml)).toBe("alpha / 阿尔法");
    });

    it("只有背面文本的独立卡不再把答案印在正面（用中性占位）", () => {
        const fallback = buildV2FallbackFaceHtml({ v2Back: "秘密答案文本" })!;
        expect(fallback.frontHtml).not.toContain("秘密答案文本");
        expect(fallback.frontHtml).toContain("本题无独立题干");
        expect(fallback.backHtml).toContain("秘密答案文本");
    });
});

describe("WO-02 ⑤ 原生遮挡：椭圆/多边形/visibleRegion/stepOrder/解析块/多图 assetID", () => {
    const multiImageConfig = {
        frontMode: "hideCurrent",
        images: [
            {
                assetID: "assets/first.png",
                shapes: [
                    { id: "s1", type: "rectangle", x: 0.1, y: 0.1, width: 0.2, height: 0.2, answer: "第一图答案" },
                ],
                groups: [{ id: "g1", shapeIDs: ["s1"], displayOrder: 0 }],
            },
            {
                assetID: "assets/second.png",
                frontMode: "hideCurrent",
                stepOrder: ["g2", "g1"],
                visibleRegion: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
                explanationBlockID: "20261210180153-explain",
                shapes: [
                    { id: "e1", type: "ellipse", x: 0.2, y: 0.2, width: 0.3, height: 0.2, answer: "椭圆答案" },
                    {
                        id: "p1",
                        type: "polygon",
                        points: [{ x: 0.1, y: 0.6 }, { x: 0.5, y: 0.6 }, { x: 0.3, y: 0.9 }],
                        answer: "多边形答案",
                    },
                ],
                groups: [
                    { id: "g1", shapeIDs: ["e1"], displayOrder: 0 },
                    { id: "g2", shapeIDs: ["p1"], displayOrder: 1 },
                ],
            },
        ],
    };

    it("多图按 assetID 选出本卡那图，椭圆/多边形形状与解析块完整保留", () => {
        const face = buildOcclusionFromImageConfig(multiImageConfig, {
            groupID: "g2",
            assetID: "assets/second.png",
        })!;
        expect(face).not.toBeNull();
        expect(face.assetID).toBe("assets/second.png");
        expect(face.images).toHaveLength(2);
        expect(face.data.mode).toBe("hide-one-guess-one");
        expect(face.explanationBlockID).toBe("20261210180153-explain");
        expect(face.data.explanationBlockID).toBe("20261210180153-explain");

        // stepOrder 决定组号：g2 是第一步 → 组 1，本卡 groupID=g2 → activeGroup=1
        expect(face.activeGroup).toBe(1);
        const polygon = face.data.rects.find(rect => rect.shape === "polygon")!;
        expect(polygon.points).toHaveLength(3);
        expect(polygon.label).toBe("多边形答案");
        const ellipse = face.data.rects.find(rect => rect.shape === "ellipse")!;
        // visibleRegion(.1/.1/.8/.8) 投影：(0.2-0.1)/0.8
        expect(ellipse.x).toBeCloseTo(0.125, 6);
        expect(ellipse.w).toBeCloseTo(0.375, 6);
        expect(face.data.visibleRegion).toEqual({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
    });

    it("多图块按记住的 assetID 定位目标图，不再无脑贴第一张", () => {
        const container = document.createElement("div");
        container.innerHTML = `
            <div class="lv-card-content">
                <img src="/assets/first.png" alt="第一图">
                <img src="/assets/second.png" alt="第二图">
            </div>`;
        buildOcclusionFromImageConfig(multiImageConfig, { groupID: "g2", assetID: "assets/second.png" });
        expect(findOcclusionTarget(container)?.getAttribute("alt")).toBe("第二图");
        expect(findOcclusionTarget(container, "assets/first.png")?.getAttribute("alt")).toBe("第一图");
        // 显式 assetID 优先于记忆值
        expect(findOcclusionTarget(container, "assets/first.png")?.getAttribute("alt")).toBe("第一图");
    });

    it("overlay 按形状渲染 ellipse/polygon，并把定位盒收缩到 visibleRegion", () => {
        const face = buildOcclusionFromImageConfig(multiImageConfig, {
            groupID: "g2",
            assetID: "assets/second.png",
        })!;
        const { getByTestId } = render(ReviewOcclusionOverlay, {
            props: { occl: face.data, occlBox: { l: 100, t: 50, w: 200, h: 100 }, showAnswer: false },
        });
        const svg = getByTestId("review-occl-overlay");
        expect(svg.getAttribute("style")).toContain("left: 120px");
        expect(svg.getAttribute("style")).toContain("top: 60px");
        expect(svg.getAttribute("style")).toContain("width: 160px");
        expect(svg.getAttribute("style")).toContain("height: 80px");

        const ellipse = face.data.rects.findIndex(rect => rect.shape === "ellipse");
        const polygon = face.data.rects.findIndex(rect => rect.shape === "polygon");
        const ellipseNode = getByTestId(`review-occl-rect-${ellipse}`);
        const polygonNode = getByTestId(`review-occl-rect-${polygon}`);
        expect(ellipseNode.tagName.toLowerCase()).toBe("ellipse");
        expect(ellipseNode.getAttribute("data-occl-shape")).toBe("ellipse");
        expect(polygonNode.tagName.toLowerCase()).toBe("polygon");
        expect((polygonNode.getAttribute("points") ?? "").split(" ").length).toBe(3);
        // 未揭晓的目标框仍然完全不透明（stepOrder 把 g2 排成组 1，目标形状是多边形）
        expect(polygonNode.getAttribute("data-occl-role")).toBe("target");
        expect(polygonNode.getAttribute("opacity")).toBe("1");
    });

    it("非法/未知形状与越界几何跳过，绝不猜坐标", () => {
        const face = buildOcclusionFromImageConfig({
            shapes: [
                { id: "ok", type: "rectangle", x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                { id: "unknown", type: "mystery", x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                { id: "bad-poly", type: "polygon", points: [{ x: 0.1, y: 0.1 }] },
                { id: "out", type: "rectangle", x: 0.95, y: 0.1, width: 0.2, height: 0.2 },
            ],
        }, {})!;
        expect(face.data.rects).toHaveLength(1);
        expect(face.data.rects[0].shape).toBeUndefined();
    });

    it("explanationBlockID 进入答案面引用，不会被当成正面遮挡图", () => {
        const plan = buildV2FacePlan({
            card: { id: "c-occl", variantData: { groupID: "group-1" } },
            source: {
                sourceType: "image-occlusion",
                generationConfig: {
                    imageConfig: {
                        assetID: "assets/pic.png",
                        explanationBlockID: "20261210180153-explain",
                        shapes: [{ id: "s1", type: "rectangle", x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
                        groups: [{ id: "group-1", shapeIDs: ["s1"] }],
                    },
                },
            },
            references: [
                { entityID: "blk-image", entityType: "block", role: "question", sort: 0 },
                { entityID: "20261210180153-explain", entityType: "block", role: "explanation", sort: 1 },
            ],
        });
        expect(plan.frontRefIDs).toEqual(["blk-image"]);
        expect(plan.backRefIDs).toEqual(["20261210180153-explain"]);
        expect(plan.explanationBlockID).toBe("20261210180153-explain");
    });
});

describe("WO-02 ⑦ ReviewOcclusionOverlay 切卡 activeGroup 复位", () => {
    const dataA = {
        v: 2 as const,
        mode: "hide-all-guess-one" as const,
        rects: [
            { x: 0.1, y: 0.1, w: 0.2, h: 0.2, group: 1, label: "A1" },
            { x: 0.5, y: 0.5, w: 0.2, h: 0.2, group: 2, label: "A2" },
        ],
    };
    const dataB = {
        v: 2 as const,
        mode: "hide-all-guess-one" as const,
        rects: [
            { x: 0.1, y: 0.1, w: 0.2, h: 0.2, group: 1, label: "B1" },
            { x: 0.5, y: 0.5, w: 0.2, h: 0.2, group: 2, label: "B2" },
        ],
    };

    it("新卡数据里仍存在的父级考核组必须保留（不被无条件清成 undefined 后错遮 G1）", async () => {
        const view = render(ReviewOcclusionOverlay, {
            props: { occl: dataA, occlBox: { l: 0, t: 0, w: 100, h: 100 }, activeGroup: 2, showAnswer: false },
        });
        expect(view.getByTestId("review-occl-group-2").className).toContain("is-active");

        await view.rerender({
            occl: dataB,
            occlBox: { l: 0, t: 0, w: 100, h: 100 },
            activeGroup: 2,
            showAnswer: false,
        });
        await tick();
        expect(view.getByTestId("review-occl-group-2").className).toContain("is-active");
        expect(view.getByTestId("review-occl-rect-1").getAttribute("data-occl-role")).toBe("target");
    });

    it("上一张卡残留的组号在新卡里不存在时清空，回落到新卡的第一组", async () => {
        const view = render(ReviewOcclusionOverlay, {
            props: { occl: dataA, occlBox: { l: 0, t: 0, w: 100, h: 100 }, activeGroup: 2, showAnswer: false },
        });
        expect(view.getByTestId("review-occl-group-2").className).toContain("is-active");

        const singleGroup = {
            v: 2 as const,
            mode: "hide-all-guess-one" as const,
            rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2, group: 1, label: "only" }],
        };
        await view.rerender({
            occl: singleGroup,
            occlBox: { l: 0, t: 0, w: 100, h: 100 },
            activeGroup: 2,
            showAnswer: false,
        });
        await tick();
        expect(view.getByTestId("review-occl-rect-0").getAttribute("data-occl-role")).toBe("target");
        expect(view.container.querySelector('[data-testid="review-occl-group-2"]')).toBeNull();
    });
});

describe("WO-02 ⑥ ReviewCardBody 超长图与 hover 缩放错位", () => {
    it("5:1 横向长图按方向标记，不再被 max-height 压成细条；hover 不再改变几何", async () => {
        const source = readFileSync(resolve(ROOT, "src/ui/review/ReviewCardBody.svelte"), "utf8");
        expect(source).not.toContain("transform: scale(1.01)");
        expect(source).toContain('data-lv-image-orientation="wide"');
        expect(source).toContain('data-lv-image-orientation="tall"');
        expect(source).toContain("markLongImages");

        const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth");
        const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalHeight");
        Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 1000 });
        Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 200 });
        try {
            const view = render(ReviewCardBody, {
                cardHtml: '<p>图示题</p><p><img src="/assets/panorama.png" alt="5:1 全景长图"></p>',
                maskedCardHtml: '<p>图示题</p><p><img src="/assets/panorama.png" alt="5:1 全景长图"></p>',
                currentCardID: "long-image",
                t: {},
            });
            await tick();
            const img = view.container.querySelector("img")!;
            expect(img.getAttribute("data-lv-image-orientation")).toBe("wide");
            expect(img.classList.contains("lv-long-image")).toBe(true);
        } finally {
            if (widthDescriptor) Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", widthDescriptor);
            if (heightDescriptor) Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", heightDescriptor);
        }
    });

    it("纵向长截图保持容器宽度、放开高度限制", async () => {
        const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth");
        const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalHeight");
        Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 300 });
        Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 3000 });
        try {
            const view = render(ReviewCardBody, {
                cardHtml: '<p>长截图</p><p><img src="/assets/long-capture.png" alt="长截图"></p>',
                maskedCardHtml: '<p>长截图</p><p><img src="/assets/long-capture.png" alt="长截图"></p>',
                currentCardID: "tall-image",
                t: {},
            });
            await tick();
            const img = view.container.querySelector("img")!;
            expect(img.getAttribute("data-lv-image-orientation")).toBe("tall");
        } finally {
            if (widthDescriptor) Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", widthDescriptor);
            if (heightDescriptor) Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", heightDescriptor);
        }
    });
});


