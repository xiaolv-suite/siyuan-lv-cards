import { beforeEach, describe, expect, it, vi } from "vitest";

const riffMock = vi.hoisted(() => ({
    getRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
}));
const siyuanMock = vi.hoisted(() => ({
    sqlQuery: vi.fn(),
    getBlockKramdown: vi.fn(),
}));

vi.mock("@/api/riff", async (importOriginal) => ({ ...(await importOriginal<any>()), ...riffMock }));
vi.mock("@/api/siyuan", async (importOriginal) => ({ ...(await importOriginal<any>()), ...siyuanMock }));

import { buildHubMountProps } from "@/bootstrap/tab-registrars";
import { detectDebts } from "@/core/maintenance-queue";

function makePlugin() {
    return {
        i18n: { maintenance: { scanEmptyPage: "", scanRepeatedPage: "" } },
        app: {},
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

describe("maintenance scan wiring", () => {
    beforeEach(() => {
        riffMock.getRiffCards.mockReset();
        riffMock.getRiffCardsByBlockIDs.mockReset();
        siyuanMock.sqlQuery.mockReset();
        siyuanMock.getBlockKramdown.mockReset();
    });

    it("feeds IAL attrs and raw superblock kramdown from buildHubMountProps scan", async () => {
        riffMock.getRiffCards.mockResolvedValue({ blocks: [{ id: "sb-1" }], total: 1, pageCount: 1 });
        siyuanMock.sqlQuery.mockResolvedValue([{
            id: "sb-1",
            type: "s",
            markdown: "细胞呼吸分哪三个阶段？\n\n糖酵解、柠檬酸循环、氧化磷酸化。",
            root_id: "doc-1",
            ial: '{: custom-riff-title="细胞呼吸分哪三个阶段？"}',
            memo: "",
        }]);
        siyuanMock.getBlockKramdown.mockResolvedValue("{{{col\n细胞呼吸分哪三个阶段？\n\n糖酵解、柠檬酸循环、氧化磷酸化。\n}}}");

        const props = buildHubMountProps(makePlugin() as any, {
            loadHubMount: vi.fn(),
            loadReviewMount: vi.fn(),
            mountChunkFallback: vi.fn(),
        } as any) as any;
        const result = await props.maintenance.scan();

        expect(siyuanMock.getBlockKramdown).toHaveBeenCalledWith("sb-1");
        expect(result.items[0].md).toContain("{{{col");
        expect(result.items[0].attrs).toMatchObject({ "custom-riff-title": "细胞呼吸分哪三个阶段？" });
        expect(detectDebts(result.items).filter((x: any) => x.kind === "invalidCard")).toEqual([]);
    });

    it("accepts object-shaped IAL from SQL without JSON string damage", async () => {
        riffMock.getRiffCards.mockResolvedValue({ blocks: [{ id: "qa-1" }], total: 1, pageCount: 1 });
        siyuanMock.sqlQuery.mockResolvedValue([{
            id: "qa-1",
            type: "p",
            markdown: "闭包是函数及其词法环境的组合。",
            root_id: "doc-1",
            ial: { "custom-riff-title": "什么是闭包？" },
            memo: "",
        }]);

        const props = buildHubMountProps(makePlugin() as any, {
            loadHubMount: vi.fn(),
            loadReviewMount: vi.fn(),
            mountChunkFallback: vi.fn(),
        } as any) as any;
        const result = await props.maintenance.scan();

        expect(result.items[0].attrs).toEqual({ "custom-riff-title": "什么是闭包？" });
        expect(detectDebts(result.items).filter((x: any) => x.kind === "invalidCard")).toEqual([]);
    });
});
