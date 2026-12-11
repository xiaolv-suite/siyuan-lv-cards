import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import ReviewOcclusionOverlay from "@/ui/review/ReviewOcclusionOverlay.svelte";
import { buildOcclusionFromImageConfig, parseOcclusion, resolveReviewOcclusion, type OcclusionData } from "@/core/occlusion";

/**
 * 3.9 原生 / V2 advanced 图片遮挡卡的复习面回归：
 * 遮挡几何只存在于 getRenderModel 的 source.generationConfig（imageConfig），
 * 块上没有 custom-lv-occlusion 属性。这里锁定「映射成插件遮挡数据 → 正面全遮」这条链路，
 * 防止再次出现「画框可见、无覆盖层、正面泄题」。
 */
describe("V2 原生图片遮挡卡：generationConfig(imageConfig) → 复习蒙版", () => {
    afterEach(() => {
        cleanup();
    });

    // 取自 3.9.0 真机 getRenderModel：原生卡的 shapeID/groupID 是 UUID，不是插件的 shape-1/group-1。
    const nativeConfig = {
        assetID: "assets/walk-cards-exam-long-20261210180153-p617jh4.png",
        frontMode: "hideAllAnswerOne",
        shapes: [
            {
                id: "adf6e596-0797-4355-b92d-a13b5807e936",
                type: "rectangle",
                x: 0.0625,
                y: 0.04717881944444444,
                width: 0.8721804511278195,
                height: 0.05555555555555556,
            },
            {
                id: "b2c3d4e5-0000-1111-2222-333344445555",
                type: "rectangle",
                x: 0.1,
                y: 0.5,
                width: 0.2,
                height: 0.1,
                answer: "第二组答案",
            },
        ],
        groups: [
            { id: "d61ba1e6-b243-4190-886d-7cdfcb6cc111", displayOrder: 0, shapeIDs: ["adf6e596-0797-4355-b92d-a13b5807e936"] },
            { id: "f00dfeed-0000-1111-2222-333344445555", displayOrder: 1, shapeIDs: ["b2c3d4e5-0000-1111-2222-333344445555"] },
        ],
    };

    const nativeVariantData = {
        frontMode: "hideAllAnswerOne",
        groupID: "f00dfeed-0000-1111-2222-333344445555",
        shapeIDs: ["b2c3d4e5-0000-1111-2222-333344445555"],
    };

    it("原生 imageConfig 映射为遮挡 2.0：组号按 displayOrder、考核组来自 variantData.groupID", () => {
        const face = buildOcclusionFromImageConfig(nativeConfig, nativeVariantData);
        expect(face).not.toBeNull();
        const data = face!.data;
        expect(data.v).toBe(2);
        expect(data.mode).toBe("hide-all-guess-one");
        expect(data.rects).toHaveLength(2);
        expect(data.rects[0]).toMatchObject({ x: 0.0625, y: 0.04717881944444444, w: 0.8721804511278195, group: 1 });
        expect(data.rects[1]).toMatchObject({ group: 2, label: "第二组答案" });
        // 卡是第二组：activeGroup 必须是 2，否则会把第一组当考核组提前揭晓。
        expect(face!.activeGroup).toBe(2);
        expect(face!.assetID).toContain("walk-cards-exam-long");

        // groups 数组顺序与 displayOrder 无关：显式乱序也按 displayOrder 归一。
        const shuffled = buildOcclusionFromImageConfig(
            { ...nativeConfig, groups: [nativeConfig.groups[1], nativeConfig.groups[0]] },
            nativeVariantData,
        );
        expect(shuffled!.data.rects.map(r => r.group)).toEqual([1, 2]);
        expect(shuffled!.activeGroup).toBe(2);
    });

    it("hideCurrent → 仅遮当前组；未知 groupID/缺 groups 时退化为独立分组，不并组", () => {
        const hideCurrent = buildOcclusionFromImageConfig(
            { ...nativeConfig, frontMode: "hideCurrent" },
            { ...nativeVariantData, frontMode: "hideCurrent" },
        );
        expect(hideCurrent!.data.mode).toBe("hide-one-guess-one");

        const noGroups = buildOcclusionFromImageConfig(
            { shapes: nativeConfig.shapes },
            { groupID: "not-exist" },
        );
        expect(noGroups!.data.rects.map(r => r.group)).toEqual([1, 2]);
        expect(noGroups!.activeGroup).toBeUndefined();

        // 无 groupID 但有 shapeIDs（少数宿主形态）时按形状反查组号。
        const byShape = buildOcclusionFromImageConfig(
            nativeConfig,
            { shapeIDs: ["b2c3d4e5-0000-1111-2222-333344445555"] },
        );
        expect(byShape!.activeGroup).toBe(2);
    });

    it("非法几何单条跳过、空配置返回 null（保持无遮挡原行为）", () => {
        const partial = buildOcclusionFromImageConfig({
            shapes: [
                { id: "ok", x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                { id: "nan", x: Number.NaN, y: 0.1, width: 0.2, height: 0.2 },
                { id: "out", x: 0.95, y: 0.1, width: 0.2, height: 0.2 },
                { id: "zero", x: 0.1, y: 0.1, width: 0, height: 0.2 },
            ],
        }, null);
        expect(partial!.data.rects).toHaveLength(1);
        expect(buildOcclusionFromImageConfig({ shapes: [] }, null)).toBeNull();
        expect(buildOcclusionFromImageConfig(null, nativeVariantData)).toBeNull();
        expect(buildOcclusionFromImageConfig({}, nativeVariantData)).toBeNull();
    });

    it("复习正面：原生遮挡卡全框不透明，显示答案后才揭示", () => {
        const face = buildOcclusionFromImageConfig(nativeConfig, nativeVariantData)!;
        const box = { l: 12, t: 40, w: 600, h: 320 };

        const { getByTestId, container } = render(ReviewOcclusionOverlay, {
            props: { occl: face.data, occlBox: box, activeGroup: face.activeGroup, showAnswer: false },
        });
        const svg = getByTestId("review-occl-overlay");
        expect(svg.getAttribute("data-occl-mode")).toBe("hide-all-guess-one");

        const target = getByTestId("review-occl-rect-1");
        expect(target.getAttribute("data-occl-role")).toBe("target");
        expect(target.getAttribute("data-revealed")).toBe("false");
        // 未揭晓的遮挡框必须完全不透明，否则框下答案文字会透出来。
        expect(target.getAttribute("opacity")).toBe("1");

        const other = getByTestId("review-occl-rect-0");
        expect(other.getAttribute("data-occl-role")).toBe("other");
        expect(other.getAttribute("data-revealed")).toBe("false");
        expect(other.getAttribute("opacity")).toBe("1");

        // 原生卡也必须有组别自检 HUD，且当前考核组正确。
        expect(getByTestId("review-occl-recall-bar")).toBeTruthy();
        expect(getByTestId("review-occl-group-2").className).toContain("is-active");
        expect(container.textContent).toContain("全遮猜一");

        cleanup();

        const answered = render(ReviewOcclusionOverlay, {
            props: { occl: face.data, occlBox: box, activeGroup: face.activeGroup, showAnswer: true },
        });
        const revealedTarget = answered.getByTestId("review-occl-rect-1");
        const revealedOther = answered.getByTestId("review-occl-rect-0");
        expect(revealedTarget.getAttribute("data-revealed")).toBe("true");
        expect(revealedTarget.getAttribute("opacity")).toBe("0.12");
        expect(revealedOther.getAttribute("data-revealed")).toBe("true");
        expect(revealedOther.getAttribute("opacity")).toBe("0.04");
        expect(answered.queryByTestId("review-occl-type-input")).toBeNull();
    });

    it("复习面取值优先级：块属性旧卡优先，其次原生 imageConfig，都没有则不遮", () => {
        const face = buildOcclusionFromImageConfig(nativeConfig, nativeVariantData)!;
        const legacy: OcclusionData = { v: 1, rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1 }] };

        // 旧卡：属性数据原样生效，不注入原生考核组（行为不变）。
        const legacyResolved = resolveReviewOcclusion(legacy, face);
        expect(legacyResolved.data).toBe(legacy);
        expect(legacyResolved.activeGroup).toBeUndefined();

        // 原生卡：无属性时回退 imageConfig，并带出本卡考核组。
        const nativeResolved = resolveReviewOcclusion(null, face);
        expect(nativeResolved.data).toBe(face.data);
        expect(nativeResolved.activeGroup).toBe(2);

        // 普通卡：仍然无遮罩。
        const plain = resolveReviewOcclusion(null, null);
        expect(plain.data).toBeNull();
        expect(plain.activeGroup).toBeUndefined();
    });

    it("插件旧卡（custom-lv-occlusion 属性）行为不变：legacy 模式、无 V2 HUD", () => {
        const legacy: OcclusionData = {
            v: 1,
            rects: [
                { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
                { x: 0.4, y: 0.3, w: 0.3, h: 0.15 },
            ],
        };
        const parsed = parseOcclusion({ "custom-lv-occlusion": JSON.stringify(legacy) });
        expect(parsed).toEqual(legacy);

        const { getByTestId, queryByTestId } = render(ReviewOcclusionOverlay, {
            props: { occl: parsed, occlBox: { l: 0, t: 0, w: 100, h: 100 }, showAnswer: false },
        });
        expect(getByTestId("review-occl-overlay").getAttribute("data-occl-mode")).toBe("legacy");
        expect(getByTestId("review-occl-rect-0").getAttribute("opacity")).toBe("1");
        expect(getByTestId("review-occl-rect-1").getAttribute("opacity")).toBe("1");
        expect(queryByTestId("review-occl-recall-bar")).toBeNull();
    });
});
