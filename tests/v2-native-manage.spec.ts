import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    assignV2CardTags,
    listV2CardTags,
    listV2SchedulerPresets,
    probeV2CardBlock,
    saveV2CardTag,
    saveV2NotebookStudyPolicy,
    setV2CardFlag,
    setV2CardPreset,
} from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

describe("SiYuan 3.9 原生管理适配（M3）", () => {
    let captured: Captured[] = [];

    beforeEach(() => {
        captured = [];
        vi.restoreAllMocks();
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/queryCards") {
                const field = payload?.query?.root?.field;
                if (field === "primaryBlockID") {
                    return { code: 0, data: { cards: [{ card: { id: "card-1", sourceID: "blk-primary" } }], total: 1 } } as any;
                }
                return { code: 0, data: { cards: [], total: 0 } } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                if (payload?.entityType === "schedulerPreset") {
                    return { code: 0, data: { entities: [], total: 0, defaultPresetID: "builtin-preset" } } as any;
                }
                return {
                    code: 0,
                    data: {
                        entities: [
                            { entityID: "tag-1", payload: { id: "tag-1", name: "重点" } },
                            { entityID: "tag-2", payload: { id: "tag-2", name: "易错", parentID: "tag-1" } },
                        ],
                        total: 2,
                    },
                } as any;
            }
            if (url === "/api/flashcard/saveTag") {
                return { code: 0, data: { entityType: "tag", entityID: "lv-tag-new", revisionID: "r1", payload: { name: "新标签" } } } as any;
            }
            if (url === "/api/flashcard/getStudyPolicy") {
                return { code: 0, data: { found: false } } as any;
            }
            return { code: 0, data: { batch: {}, states: {}, cards: {}, events: [] } } as any;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("probeV2CardBlock 先 blockID 后 primaryBlockID 精确命中，不把空结果当失败", async () => {
        await expect(probeV2CardBlock("blk-primary")).resolves.toBe(true);
        const queries = captured.filter(c => c.url === "/api/flashcard/queryCards");
        expect(queries.map(c => c.payload.query.root.field)).toEqual(["blockID", "primaryBlockID"]);
    });

    it("旗标/预设走 manageCards，标签走 saveTag + setTagAssignments(targetType=card)", async () => {
        await setV2CardFlag(["card-1"], 3);
        await setV2CardPreset(["card-1"], "preset-9");
        const tag = await saveV2CardTag("新标签");
        expect(tag.id).toBe("lv-tag-new");
        await assignV2CardTags(["card-1"], ["tag-1", tag.id]);

        const manageCalls = captured.filter(c => c.url === "/api/flashcard/manageCards");
        expect(manageCalls.map(c => c.payload.action)).toEqual(["setFlag", "setPreset"]);
        expect(manageCalls[0].payload.flag).toBe(3);
        expect(manageCalls[1].payload.presetID).toBe("preset-9");
        const saveTag = captured.find(c => c.url === "/api/flashcard/saveTag");
        expect(saveTag?.payload.name).toBe("新标签");
        const assign = captured.find(c => c.url === "/api/flashcard/setTagAssignments");
        expect(assign?.payload).toMatchObject({
            targetType: "card",
            targetIDs: ["card-1"],
            tagIDs: ["tag-1", "lv-tag-new"],
        });
    });

    it("列出原生预设/标签：预设缺失时回填 defaultPresetID，标签保留父级", async () => {
        await expect(listV2SchedulerPresets("Active")).resolves.toEqual([{ id: "builtin-preset", name: "默认预设" }]);
        await expect(listV2CardTags("Active")).resolves.toEqual([
            { id: "tag-1", name: "重点" },
            { id: "tag-2", name: "易错", parentID: "tag-1" },
        ]);
    });

    it("笔记本学习策略首次创建：不传 expectedRevisionID，保留默认预设", async () => {
        await saveV2NotebookStudyPolicy("Active", "notebook-1", "preset-9");
        const save = captured.find(c => c.url === "/api/flashcard/saveStudyPolicy");
        expect(save?.payload).toMatchObject({
            scopeType: "notebook",
            scopeID: "notebook-1",
            defaultPresetID: "preset-9",
        });
        expect(save?.payload.expectedRevisionID).toBeUndefined();
    });
});
