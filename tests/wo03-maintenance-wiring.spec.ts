/**
 * WO-03：维护页可选入口真正接线（不是只改类型）。
 * - getMisconceptionClusters：错误归因 → buildMisconceptionClusters → 维护页误解簇/错题训练营面板；
 * - aiDiagnose：未配置 AI 时返回可读配置引导，零外部请求；空归因返回空簇，不伪造面板数据。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHubMountProps } from "@/bootstrap/tab-registrars";
import { defaultSettings } from "@/core/settings";

function makePlugin(overrides: Record<string, unknown> = {}) {
    return {
        i18n: {},
        app: {},
        settings: {
            ...defaultSettings(),
            modules: { exam: false, inbox: false, stats: true, create: true, manager: true, dataHealth: true },
            aiMode: "custom",
            aiEndpoint: "",
            aiKey: "",
            aiKeyConfigured: false,
        },
        inbox: { items: [] },
        suspendToday: { cardIDs: [] },
        sourceHealth: { entries: [] },
        aiBatches: { batches: [] },
        examPlans: { plans: [] },
        learningGoals: { goals: [] },
        knowledgeObjects: { objects: [] },
        errorTags: { tags: [] },
        contentLifecycles: { lifecycles: [] },
        aiJobs: { jobs: [] },
        revlog: { entries: [] },
        ...overrides,
    } as any;
}

const dummyDeps = {
    loadHubMount: vi.fn(),
    loadReviewMount: vi.fn(),
    mountChunkFallback: vi.fn(),
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe("WO-03 维护页接线：误解簇通道", () => {
    it("注入 getMisconceptionClusters：错误归因聚类可见（positive）", async () => {
        const tags = Array.from({ length: 5 }, (_, index) => ({
            cardID: `card-${index % 2}`,
            reason: "concept-confusion",
            date: "2026-12-10",
        }));
        const props = buildHubMountProps(makePlugin({ errorTags: { tags } }), dummyDeps as any) as any;

        expect(typeof props.maintenance.getMisconceptionClusters).toBe("function");
        const clusters = await props.maintenance.getMisconceptionClusters();
        expect(clusters.length).toBeGreaterThan(0);
        expect(clusters[0].totalOccurrences).toBe(5);
        expect(clusters[0].affectedCardIDs.sort()).toEqual(["card-0", "card-1"]);
    });

    it("没有错误归因时不伪造空面板数据（negative）", async () => {
        const props = buildHubMountProps(makePlugin(), dummyDeps as any) as any;
        await expect(props.maintenance.getMisconceptionClusters()).resolves.toEqual([]);
    });
});

describe("WO-03 维护页接线：3 项 AI 诊断", () => {
    it("未配置 AI：返回可读配置引导，且零外部请求、不改卡片", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch" as any).mockRejectedValue(new Error("must not fetch"));
        const props = buildHubMountProps(makePlugin(), dummyDeps as any) as any;

        const text = await props.maintenance.aiDiagnose("leech-split");
        expect(text).toContain("尚未配置可用的 AI");
        expect(text).toContain("设置 → AI 配置");
        expect(text).toContain("没有发起任何外部请求");
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("本地摘要如实反映水蛭卡数量（positive，不依赖外部模型）", async () => {
        const revlog = {
            entries: [
                { cardID: "c1", blockID: "b1", rating: 1, ts: 1, dur: 1 },
                { cardID: "c1", blockID: "b1", rating: 1, ts: 2, dur: 1 },
                { cardID: "c1", blockID: "b1", rating: 1, ts: 3, dur: 1 },
            ],
        };
        const plugin = makePlugin({ revlog });
        plugin.settings.leechThreshold = 2;
        const props = buildHubMountProps(plugin, dummyDeps as any) as any;

        const text = await props.maintenance.aiDiagnose("leech-split");
        expect(text).toContain("1 张水蛭卡");
        expect(text).toContain("最高遗忘 3 次");
    });
});
