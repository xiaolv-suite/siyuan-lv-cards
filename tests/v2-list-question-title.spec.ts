import { afterEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { queryCardsDualTrack } from "../src/api/v2-adapter";

const BLOCK_ID = "20261211174732-g0ckzy3";
const CARD_ID = "01546d9d-fab7-5915-92c5-993c72b4e6c9";
const QUESTION = "移动端审计：水的沸点是多少？";

function v2Item(extra: Record<string, unknown> = {}) {
    return {
        card: {
            id: CARD_ID,
            sourceID: "ad9b8778-ae4b-5ee9-8b39-5b9052297fbe",
            templateID: "0e2ade93-c347-5a31-bb5d-b82307d9d7c5",
            variantKey: "legacy-quick",
            generationStatus: "active",
            createdAt: 1,
            updatedAt: 1,
        },
        reviewState: {
            cardID: CARD_ID,
            state: "new",
            due: 1,
            stability: 0,
            difficulty: 0,
            reps: 0,
            lapses: 0,
            suspended: false,
            stateRevisionID: "rev-1",
        },
        sourceType: "block",
        sourceBlockID: BLOCK_ID,
        sourceTitle: "100°C（标准大气压）",
        sourceAvailable: true,
        ...extra,
    };
}

describe("queryCardsDualTrack V2 行题干", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("原生块卡从源块批属性补 custom-riff-title，明细不再拿答案当标题", async () => {
        const calls: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            calls.push({ url, payload });
            if (url === "/api/flashcard/queryCards") {
                return { code: 0, data: { cards: [v2Item()], total: 1 } } as any;
            }
            if (url === "/api/attr/batchGetBlockAttrs") {
                expect(payload.ids).toContain(BLOCK_ID);
                return { code: 0, data: { [BLOCK_ID]: { "custom-riff-title": QUESTION } } } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const data = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(data.blocks).toHaveLength(1);
        expect(data.blocks[0]["custom-riff-title"]).toBe(QUESTION);
        expect(data.blocks[0].ial).toMatchObject({ "custom-riff-title": QUESTION });
        expect(data.blocks[0].content).toBe("100°C（标准大气压）");
        expect(calls.some(c => c.url === "/api/attr/batchGetBlockAttrs")).toBe(true);
    });

    it("列表已带 front / source.pluginData.front 时直接写入题干，不再多发属性请求", async () => {
        const calls: string[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            calls.push(url);
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        cards: [v2Item({
                            front: "V2 插件题干",
                            source: { pluginData: { question: "插件题干（pluginData）" } },
                        })],
                        total: 1,
                    },
                } as any;
            }
            if (url === "/api/attr/batchGetBlockAttrs") {
                return { code: 0, data: {} } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const data = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(data.blocks[0]["custom-riff-title"]).toBe("V2 插件题干");
        expect(data.blocks[0].v2Front).toBe("V2 插件题干");
        expect(calls).not.toContain("/api/attr/batchGetBlockAttrs");
    });

    it("仅 source.pluginData.question 时也能补题干", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        cards: [v2Item({ source: { pluginData: { question: "插件题干（pluginData）" } } })],
                        total: 1,
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const data = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(data.blocks[0]["custom-riff-title"]).toBe("插件题干（pluginData）");
    });

    it("选择题/序列卡从 card.variantData.stem/title 补题干", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            if (url === "/api/flashcard/queryCards") {
                const base = v2Item();
                return {
                    code: 0,
                    data: {
                        cards: [{
                            ...base,
                            card: { ...base.card, variantData: { stem: "审计选择题：地球的天然卫星是哪颗？" } },
                        }],
                        total: 1,
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const data = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(data.blocks[0]["custom-riff-title"]).toBe("审计选择题：地球的天然卫星是哪颗？");
    });

    it("属性读取失败时仍保留原文回退，不把答案强行改成空标题", async () => {
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            if (url === "/api/flashcard/queryCards") {
                return { code: 0, data: { cards: [v2Item()], total: 1 } } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const data = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
        expect(data.blocks[0]["custom-riff-title"]).toBeUndefined();
        expect(data.blocks[0].content).toBe("100°C（标准大气压）");
    });
});
