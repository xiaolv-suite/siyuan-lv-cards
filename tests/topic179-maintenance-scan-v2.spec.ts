/**
 * 12.41 Phase 3 剩余 riff 迁移：维护扫描在 V2 Active 下走 queryCardsDualTrack（分页/冲突卡可见），
 * Legacy 由 queryCardsDualTrack 自行回退 riff（既有 maintenance-scan-wiring 测试守护）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    queryCardsDualTrack: vi.fn(),
    getRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    getBlockKramdown: vi.fn(),
}));

vi.mock("@/api/v2-adapter", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, queryCardsDualTrack: mocks.queryCardsDualTrack };
});

vi.mock("@/api/riff", async (importOriginal) => ({
    ...(await importOriginal<any>()),
    getRiffCards: mocks.getRiffCards,
}));

vi.mock("@/api/siyuan", async (importOriginal) => ({
    ...(await importOriginal<any>()),
    sqlQuery: mocks.sqlQuery,
    getBlockKramdown: mocks.getBlockKramdown,
}));

import { buildHubMountProps } from "@/bootstrap/tab-registrars";

function makePlugin() {
    return {
        i18n: { maintenance: { scanEmptyPage: "", scanRepeatedPage: "" } },
        app: {},
        flashcardV2: { state: "Active" },
        settings: { uiMode: "advanced", modules: {}, leechThreshold: 4 },
        inbox: { items: [] },
        suspendToday: { cardIDs: [] },
        sourceHealth: { entries: [] },
        aiBatches: { batches: [] },
        examPlans: { plans: [] },
        learningGoals: { goals: [] },
        knowledgeObjects: { objects: [] },
        errorTags: { tags: {} },
        contentLifecycles: { lifecycles: [] },
        aiJobs: { jobs: [] },
        revlog: {},
        reconcileSourceHealthForScan: vi.fn(async () => undefined),
        openTabOf: vi.fn(),
        openSiYuanTarget: vi.fn(),
        saveSettingsSoon: vi.fn(),
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("12.41 Phase 3 · 维护扫描 V2-first", () => {
    it("V2 Active：scan 走 queryCardsDualTrack（includeConflicts 归 adapter）而非直接 getRiffCards", async () => {
        mocks.queryCardsDualTrack.mockResolvedValue({ blocks: [{ id: "sb-v2-1" }], total: 1, pageCount: 1 });
        mocks.sqlQuery.mockResolvedValue([{
            id: "sb-v2-1",
            type: "p",
            markdown: "什么是幂等性？ ==多次执行结果一致==",
            root_id: "doc-1",
            ial: '{: custom-riff-title="什么是幂等性？"}',
            memo: "",
        }]);
        const props = buildHubMountProps(makePlugin() as any, {
            loadHubMount: vi.fn(),
            loadReviewMount: vi.fn(),
            mountChunkFallback: vi.fn(),
        } as any) as any;
        const result = await props.maintenance.scan();
        expect(mocks.queryCardsDualTrack).toHaveBeenCalledWith(expect.objectContaining({
            v2State: "Active",
            page: 1,
            pageSize: 100,
            latestKey: "v2:maintenance:scan",
        }));
        expect(mocks.getRiffCards).not.toHaveBeenCalled();
        expect(result.items.some((item: any) => item.blockID === "sb-v2-1")).toBe(true);
    });
});
