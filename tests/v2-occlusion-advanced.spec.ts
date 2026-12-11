import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import * as siyuanApi from "../src/api/siyuan";
import { enrollCardsDualTrack, setDueV2StateProvider } from "../src/api/due-shared";
import {
    buildImageOcclusionConfig,
    buildImageOcclusionSourceID,
    extractOcclusionAssetID,
} from "../src/api/v2-occlusion";
import type { OcclusionData } from "../src/core/occlusion";

const occlusionData: OcclusionData = {
    v: 2,
    mode: "hide-all-guess-one",
    rects: [
        { x: 0.1, y: 0.1, w: 0.2, h: 0.2, group: 1 },
        { x: 0.5, y: 0.5, w: 0.2, h: 0.2, group: 1 },
        { x: 0.78, y: 0.1, w: 0.2, h: 0.2, group: 2, label: "答案A" },
    ],
};

const blockAttrs = { "custom-lv-occlusion": JSON.stringify(occlusionData) };

function mockBlockReads(markdown = "![图](assets/a-2026.png)") {
    vi.spyOn(siyuanApi, "sqlQuery").mockResolvedValue([
        { id: "blk-1", markdown, ial: '{: id="blk-1"}', type: "p" },
    ] as any);
    vi.spyOn(siyuanApi, "getBlockAttrs").mockResolvedValue(blockAttrs as any);
    vi.spyOn(siyuanApi, "getBlockMarkdown").mockResolvedValue(markdown);
}

interface CapturedCall {
    url: string;
    payload: any;
}

function mockKernel(
    captured: CapturedCall[],
    overrides: Partial<Record<string, (payload: any) => any>> = {},
) {
    return vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        const override = (overrides as any)[url];
        if (override) return override(payload);
        if (url === "/api/flashcard/queryCards") {
            return { code: 0, data: { cards: [], total: 0 } } as any;
        }
        if (url === "/api/flashcard/getEntity") {
            return { code: 0, data: { found: false } } as any;
        }
        if (url === "/api/flashcard/createAdvancedSource") {
            return {
                code: 0,
                data: {
                    sourceRevision: { entityID: payload.sourceID, revisionID: "rev-created" },
                    cards: { created: ["card-1", "card-2"], updated: [], unchanged: [] },
                    memberships: [],
                },
            } as any;
        }
        if (url === "/api/flashcard/setReviewSetMemberships") {
            return {
                code: 0,
                data: {
                    memberships: Object.fromEntries(
                        (payload.cardIDs ?? []).map((id: string) => [id, { id: `mem-${id}` }]),
                    ),
                    clearedCardIDs: [],
                },
            } as any;
        }
        return { code: 0, data: {} } as any;
    });
}

describe("v3.9 V2 图片遮挡卡：原生高级卡源入组", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        setDueV2StateProvider(null);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("遮挡几何 → 3.9 imageConfig：shape/group/frontMode 映射且坐标 clamp 到 [0,1]", () => {
        const config = buildImageOcclusionConfig(occlusionData, "assets/a-2026.png");
        expect(config.assetID).toBe("assets/a-2026.png");
        expect(config.frontMode).toBe("hideAllAnswerOne");
        expect(config.shapes).toHaveLength(3);
        expect(config.shapes[0]).toMatchObject({ id: "shape-1", type: "rectangle", x: 0.1, y: 0.1, width: 0.2, height: 0.2 });
        const last = config.shapes[2];
        expect(last.label).toBe("答案A");
        expect(last.answer).toBe("答案A");
        expect(last.x).toBe(0.78);
        expect(last.x + last.width).toBeLessThanOrEqual(1);
        expect(last.width).toBeGreaterThan(0);
        expect(config.groups).toEqual([
            { id: "group-1", shapeIDs: ["shape-1", "shape-2"], displayOrder: 0 },
            { id: "group-2", shapeIDs: ["shape-3"], displayOrder: 1 },
        ]);

        const hideCurrent = buildImageOcclusionConfig({ ...occlusionData, mode: "hide-one-guess-one" }, "assets/a.png");
        expect(hideCurrent.frontMode).toBe("hideCurrent");
        expect(() => buildImageOcclusionConfig(occlusionData, "")).toThrow(/assetID/);
        expect(() => buildImageOcclusionConfig({ v: 1, rects: [] }, "assets/a.png")).toThrow(/遮挡区域为空/);
    });

    it("从块 Markdown 提取图片资源路径，sourceID 稳定可复用", () => {
        expect(extractOcclusionAssetID("![图](assets/a-2026.png)")).toBe("assets/a-2026.png");
        expect(extractOcclusionAssetID('![图](<assets/b c.png> "标题")')).toBe("assets/b c.png");
        expect(extractOcclusionAssetID('<img src="assets/c.png" />')).toBe("assets/c.png");
        expect(extractOcclusionAssetID("纯文本")).toBe("");
        expect(buildImageOcclusionSourceID("blk-1")).toBe("lv-occlusion-blk-1");
    });

    it("V2 Active + mode occlusion 走 createAdvancedSource(imageOcclusion)，不再写 quick 块卡", async () => {
        mockBlockReads();
        const captured: CapturedCall[] = [];
        mockKernel(captured);

        const result: any = await enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
            mode: "occlusion",
        });

        expect(captured.some(c => c.url === "/api/flashcard/createQuickSources")).toBe(false);
        const createCall = captured.find(c => c.url === "/api/flashcard/createAdvancedSource");
        expect(createCall).toBeTruthy();
        expect(createCall!.payload).toMatchObject({
            sourceID: "lv-occlusion-blk-1",
            mode: "imageOcclusion",
            blockIDs: ["blk-1"],
        });
        expect(createCall!.payload.imageConfig.assetID).toBe("assets/a-2026.png");
        expect(createCall!.payload.imageConfig.frontMode).toBe("hideAllAnswerOne");
        expect(createCall!.payload.imageConfig.shapes).toHaveLength(3);
        expect(createCall!.payload.imageConfig.groups).toHaveLength(2);
        expect(createCall!.payload.createdAt).toBeGreaterThan(0);

        const membershipCall = captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships");
        expect(membershipCall!.payload).toMatchObject({
            reviewSetID: "rs-custom-1",
            cardIDs: ["card-1", "card-2"],
            mode: "include",
        });
        expect(result).toMatchObject({
            sourceIDs: ["lv-occlusion-blk-1"],
            cardIDs: ["card-1", "card-2"],
            sourceType: "image-occlusion",
        });
    });

    it("重复保存/原生已有遮挡卡：改为 updateAdvancedSource 并带 expectedRevisionID", async () => {
        mockBlockReads();
        const captured: CapturedCall[] = [];
        mockKernel(captured, {
            "/api/flashcard/queryCards": () => ({
                code: 0,
                data: {
                    cards: [{ sourceType: "image-occlusion", sourceStatus: "active", card: { sourceID: "native-src" } }],
                },
            }),
            "/api/flashcard/getEntity": () => ({
                code: 0,
                data: { found: true, revision: { entityID: "native-src", revisionID: "rev-9", deleted: false } },
            }),
            "/api/flashcard/updateAdvancedSource": () => ({
                code: 0,
                data: {
                    sourceRevision: { entityID: "native-src", revisionID: "rev-10" },
                    cards: { created: [], updated: [], unchanged: ["card-1"] },
                    memberships: [],
                },
            }),
        });

        const result: any = await enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
            mode: "occlusion",
        });

        expect(captured.some(c => c.url === "/api/flashcard/createAdvancedSource")).toBe(false);
        const updateCall = captured.find(c => c.url === "/api/flashcard/updateAdvancedSource");
        expect(updateCall!.payload).toMatchObject({
            sourceID: "native-src",
            expectedRevisionID: "rev-9",
            mode: "imageOcclusion",
            blockIDs: ["blk-1"],
        });
        expect(updateCall!.payload.updatedAt).toBeGreaterThan(0);
        expect(result.cardIDs).toEqual(["card-1"]);
        expect(captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships")!.payload.cardIDs)
            .toEqual(["card-1"]);
    });

    it("create 撞上并发已存在：兜底读取最新修订改走 update，不重复建卡源", async () => {
        mockBlockReads();
        const captured: CapturedCall[] = [];
        let entityReads = 0;
        mockKernel(captured, {
            "/api/flashcard/getEntity": () => {
                entityReads += 1;
                return entityReads === 1
                    ? { code: 0, data: { found: false } }
                    : { code: 0, data: { found: true, revision: { entityID: "lv-occlusion-blk-1", revisionID: "rev-race", deleted: false } } };
            },
            "/api/flashcard/createAdvancedSource": () => ({
                code: -1,
                msg: "flashcard entity revision conflict: entity [cardSource:lv-occlusion-blk-1] already exists",
            }),
            "/api/flashcard/updateAdvancedSource": () => ({
                code: 0,
                data: {
                    sourceRevision: { entityID: "lv-occlusion-blk-1", revisionID: "rev-race-2" },
                    cards: { created: [], updated: ["card-1"], unchanged: [] },
                    memberships: [],
                },
            }),
        });

        const result: any = await enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
            mode: "occlusion",
        });

        const updateCall = captured.find(c => c.url === "/api/flashcard/updateAdvancedSource");
        expect(updateCall!.payload.expectedRevisionID).toBe("rev-race");
        expect(result.cardIDs).toEqual(["card-1"]);
    });

    it("Legacy/Unknown 宿主：mode occlusion 仍走 addRiffCards，0 次 /api/flashcard/* 请求", async () => {
        const legacyAdd = vi.fn().mockResolvedValue({});
        const postSpy = vi.spyOn(siyuanMod, "fetchSyncPost");

        await enrollCardsDualTrack({
            v2State: null,
            deckID: "d-legacy",
            blockIDs: ["blk-1"],
            mode: "occlusion",
            legacyAddFn: legacyAdd,
        });
        expect(legacyAdd).toHaveBeenCalledWith("d-legacy", ["blk-1"]);
        expect(postSpy).not.toHaveBeenCalled();
    });

    it("createAdvancedSource 内核校验失败原样抛出，不静默回退 quick", async () => {
        mockBlockReads();
        const captured: CapturedCall[] = [];
        mockKernel(captured, {
            "/api/flashcard/createAdvancedSource": () => ({
                code: -1,
                msg: "image occlusion asset does not belong to the source block",
            }),
        });

        await expect(enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
            mode: "occlusion",
        })).rejects.toThrow(/image occlusion asset does not belong/);

        expect(captured.some(c => c.url === "/api/flashcard/createQuickSources")).toBe(false);
        expect(captured.some(c => c.url === "/api/flashcard/setReviewSetMemberships")).toBe(false);
    });

    it("块内找不到图片资源时给出可读错误，不制作降级卡", async () => {
        mockBlockReads();
        // 正文是图片（门禁放行），但读取图片资源失败 → 不能映射 assetID
        vi.mocked(siyuanApi.getBlockMarkdown).mockResolvedValue("");
        const captured: CapturedCall[] = [];
        mockKernel(captured);

        await expect(enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
            mode: "occlusion",
        })).rejects.toThrow(/assetID/);
        expect(captured.some(c => c.url === "/api/flashcard/createAdvancedSource")).toBe(false);
    });

    it("遮挡模式一次只接受一张图片块", async () => {
        mockBlockReads();
        const captured: CapturedCall[] = [];
        mockKernel(captured);
        await expect(enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1", "blk-2"],
            mode: "occlusion",
        })).rejects.toThrow(/一张图片块/);
    });
});
